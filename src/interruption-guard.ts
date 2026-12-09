import { ToolMessage } from "@langchain/core/messages";
import { createMiddleware, tool } from "langchain";
import type pg from "pg";
import { z } from "zod";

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

  constructor(pool: pg.Pool) {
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
  async record(call: ToolCallKey, tool: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `insert into tool_call_intents (thread_id, tool_call_id, tool) values ($1, $2, $3)
       on conflict do nothing`,
      [call.threadId, call.toolCallId, tool],
    );
    return rowCount === 1;
  }
}

/** The tool error for an interrupted call of one guarded tool. */
export type InterruptedError = (call: ToolCallKey) => string | Promise<string>;

export const INTERRUPTED_COMMAND = `The harness stopped while this command ran. The harness did not run the command again. The result of the command is not known: the command possibly did not start, or it completed partly or fully, and it can still run in the sandbox. Examine the sandbox, for example its files and processes, before you decide what to do. If the command may have started, run \`bgcmd list\` to find it by its command line, and then follow it with \`bgcmd wait <id>\`, \`bgcmd output <id>\` or \`bgcmd kill <id>\`.`;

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
      const firstRun = await intents.record(call, name).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`The harness could not record the call, so it did not run. ${reason}`);
      });
      if (firstRun) return handler(request);
      const content = await interrupted(call);
      try {
        await handler({ ...request, tool: interruptedStandIn(name, content) });
      } catch (error) {
        if (!(error instanceof ToolCallInterrupted)) throw error;
      }
      return new ToolMessage({ content, tool_call_id: id, name, status: "error" });
    },
  });
