import { capturedResult } from "../trajectory/observation.ts";
import type { Action, Observation } from "../trajectory/events.ts";
import { transaction, type Recorder } from "../trajectory/store.ts";
import type { CallRecords } from "../tool-gateway/call-records.ts";
import { ToolMessage } from "@langchain/core/messages";
import { createMiddleware, tool } from "langchain";
import type pg from "pg";
import { z } from "zod";
import type { CallState, RecordedCall } from "../tool-gateway/call-records.ts";

/** One agent tool call of a thread. The model gives the tool call ID, and the checkpoint keeps it. */
export interface ToolCallKey {
  readonly threadId: string;
  readonly toolCallId: string;
}

/**
 * The intent records: one row for each call of a guarded tool, written before the call runs.
 *
 * The result record of a call is the tool result that LangGraph saves in the checkpoint when the
 * call returns. LangGraph runs a call again only when the checkpoint has no result for it, so a
 * call that finds its own intent record has started before and has no saved result.
 */
export class IntentRecords {
  private readonly pool: pg.Pool;

  readonly recorder?: Recorder;
  constructor(pool: pg.Pool, recorder?: Recorder) {
    this.recorder = recorder;
    this.pool = pool;
  }

  async setup(): Promise<void> {
    await this.pool.query(`
      create table if not exists tool_call_intents (
        thread_id text not null,
        tool_call_id text not null,
        tool text not null,
        recorded_at timestamptz not null default now(),
        primary key (thread_id, tool_call_id)
      )`);
  }

  /** Write the intent record of a call. False when the call already has one. */
  async record(call: ToolCallKey, action: Action): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rowCount } = await client.query(
        `insert into tool_call_intents (thread_id, tool_call_id, tool) values ($1, $2, $3)
       on conflict do nothing`,
        [call.threadId, call.toolCallId, action.tool],
      );
      if (!rowCount) return false;
      await this.recorder?.write(
        { kind: "action", source: "agent", payload: action },
        new Date(),
        undefined,
        { client, toolCallId: call.toolCallId },
      );
      return true;
    });
  }

  async recordInterruptions(records: CallRecords) {
    const recorder = this.recorder;
    if (!recorder) return;
    const { rows } = await this.pool.query<{
      run_id: string;
      tool_call_id: string;
      tool: Action["tool"];
    }>(
      `
      select a.run_id,a.tool_call_id,a.payload->>'tool' as tool
      from trajectory_events a
      where a.thread_id=$1 and a.kind='action'
        and not exists (select from trajectory_events r where r.thread_id=a.thread_id
          and r.tool_call_id=a.tool_call_id and r.kind in ('observation','action_interrupted'))
      order by a.event_id`,
      [recorder.threadId],
    );
    for (const row of rows) {
      const calls =
        row.tool === "eval" ? await records.ofEvalCall(recorder.threadId, row.tool_call_id) : [];
      await recorder.write(
        {
          kind: "action_interrupted",
          source: "harness",
          payload: { tool: row.tool, gateway_calls: calls },
        },
        new Date(),
        undefined,
        { runId: row.run_id, toolCallId: row.tool_call_id },
      );
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.pool.query("delete from tool_call_intents where thread_id = $1", [threadId]);
  }
}

/** The tool error for an interrupted call of one guarded tool. */
export type InterruptedError = (call: ToolCallKey) => string | Promise<string>;

export const INTERRUPTED_COMMAND = `The harness stopped while this command ran. The harness did not run the command again. The result of the command is not known: the command possibly did not start, or it completed partly or fully, and it can still run in the sandbox. Examine the sandbox, for example its files and processes, before you decide what to do. If the command may have started, run \`bgcmd list\` to find it by its command line, and then follow it with \`bgcmd wait <id>\`, \`bgcmd output <id>\` or \`bgcmd kill <id>\`.`;

const INTERRUPTED_EVAL = `The harness stopped while this eval call ran or waited to run. The harness did not run the code again. The code possibly did not start, or it ran partly or fully. Its return value is lost. The variables of the code runtime are lost, because a new code runtime started. Files that the code wrote with \`sandbox.writeFile\` can be in the workspace, and the harness has no record of them.`;

const NO_GATEWAY_CALLS = "No gateway tool call was started.";

const GATEWAY_CALLS_NOTE = `The results of these calls are lost. The list does not show the arguments of the calls, and calls that ran at the same time can be in a different order than in your code. A gateway tool call that is not in the list did not go out. Before you call a tool again, examine the external system for the effect of each call whose result is unknown.`;

const UNKNOWN_RESULT = "result unknown: the call possibly reached the tool server";

const STATE_TEXT: Record<CallState, string> = {
  succeeded: "completed",
  failed: "the tool server returned an error",
  started: UNKNOWN_RESULT,
  unknown: UNKNOWN_RESULT,
};

const STATE_COUNT_TEXT: Record<CallState, string> = {
  succeeded: "completed",
  failed: "returned an error",
  started: "result unknown",
  unknown: "result unknown",
};

/** A long list shows this many calls at its start and at its end, so the error stays short. */
const LISTED_AT_EACH_END = 20;

const callLine = (call: RecordedCall, index: number): string =>
  `${index + 1}. ${call.server}.${call.tool}: ${STATE_TEXT[call.state]}. Started ${call.startedAt.toISOString()}, ${call.endedAt ? `ended ${call.endedAt.toISOString()}` : "no end recorded"}.`;

const CALL_RECORDS_NOT_READ =
  "The harness could not read the records of the gateway tool calls of this code, so it cannot list them. The code possibly made gateway tool calls. Before you call a tool again, examine the external system for the effect of each call that the code makes.";

/**
 * The interrupted error of an eval call, with the call records of its gateway tool calls.
 * `undefined` means that the records could not be read.
 */
export function interruptedEvalError(calls: readonly RecordedCall[] | undefined): string {
  if (calls === undefined) return `${INTERRUPTED_EVAL}\n${CALL_RECORDS_NOT_READ}`;
  if (calls.length === 0) return `${INTERRUPTED_EVAL} ${NO_GATEWAY_CALLS}`;
  const counts = new Map<string, number>();
  for (const call of calls) {
    const text = STATE_COUNT_TEXT[call.state];
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const lines = calls.map(callLine);
  const hidden = lines.length - 2 * LISTED_AT_EACH_END;
  const shown =
    hidden <= 0
      ? lines
      : [
          ...lines.slice(0, LISTED_AT_EACH_END),
          `... ${hidden} calls are not shown. ...`,
          ...lines.slice(-LISTED_AT_EACH_END),
        ];
  const total = calls.length === 1 ? "1 gateway tool call" : `${calls.length} gateway tool calls`;
  const summary = [...counts].map(([text, count]) => `${count} ${text}`).join(", ");
  return [
    INTERRUPTED_EVAL,
    `The tool gateway recorded ${total} of this code (${summary}), in start order:`,
    ...shown,
    GATEWAY_CALLS_NOTE,
  ].join("\n");
}

/**
 * The error of a guarded call that was interrupted. Its class name is the `error.type` of the
 * tool call span.
 */
export class ToolCallInterrupted extends Error {
  override name = "ToolCallInterrupted";
}

/**
 * A tool in place of the guarded one, with its name, that only throws the interrupted error.
 * The agent runs it as it runs any tool, so the call gets its tool call span.
 */
const interruptedStandIn = (name: string, message: string) =>
  tool(
    () => {
      throw new ToolCallInterrupted(message);
    },
    { name, description: message, schema: z.looseObject({}) },
  );

/**
 * Runs each call of a guarded tool at most once (ADR 0004). Before a call runs, it writes the
 * intent record. A call that already has one gets the interrupted error of its tool, and does
 * not run.
 *
 * It must be the innermost tool middleware that can run a call, so that no wrapper inside it can
 * run the call a second time. The tool error middleware must be outside it, so that a failed
 * intent write reaches the model as a tool error and not as a failed run.
 */
export const interruptionGuard = (
  intents: IntentRecords,
  guarded: Readonly<Record<string, InterruptedError>>,
) =>
  createMiddleware({
    name: "InterruptionGuardMiddleware",
    wrapToolCall: async (request, handler) => {
      const { name, id } = request.toolCall;
      const interrupted = Object.hasOwn(guarded, name) ? guarded[name] : undefined;
      if (interrupted === undefined) return handler(request);
      const threadId: unknown = request.runtime.configurable?.thread_id;
      if (typeof threadId !== "string" || id === undefined) {
        throw new Error("The call has no thread ID or no tool call ID, so it did not run.");
      }
      const call = { threadId, toolCallId: id };
      const action: Action =
        name === "execute"
          ? { tool: "execute", command: String(request.toolCall.args.command) }
          : { tool: "eval", code: String(request.toolCall.args.code) };
      const firstRun = await intents.record(call, action).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`The harness could not record the call, so it did not run. ${reason}`);
      });
      if (firstRun) {
        const started = new Date();
        const observation: Observation = {
          output: "",
          exit_code: null,
          background: null,
          truncated: false,
          error: null,
        };
        try {
          const result = await capturedResult.run(observation, () => handler(request));
          if (ToolMessage.isInstance(result)) {
            if (!observation.output && result.status === "error") observation.output = result.text;
            if (result.status === "error") observation.error = result.text;
          }
          return result;
        } catch (error) {
          observation.error = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          await intents.recorder?.write(
            { kind: "observation", source: "environment", payload: observation },
            started,
            new Date(),
            { toolCallId: id },
          );
        }
      }
      const content = await interrupted(call);
      try {
        await handler({ ...request, tool: interruptedStandIn(name, content) });
      } catch (error) {
        if (!(error instanceof ToolCallInterrupted)) throw error;
      }
      return new ToolMessage({ content, tool_call_id: id, name, status: "error" });
    },
  });
