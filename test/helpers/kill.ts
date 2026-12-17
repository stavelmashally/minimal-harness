import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ToolMessage, type BaseMessage } from "@langchain/core/messages";
import assert from "node:assert/strict";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { buildStateReader } from "../../src/agent/agent.ts";
import { CodeRuntime } from "../../src/code-runtime/code-runtime.ts";
import { createModel } from "../../src/agent/model.ts";
import { CALL_LOG_ENV, type Script } from "../../src/agent/scripted-model.ts";
import type { CliResult, RunningCli } from "./cli.ts";
import { readSandboxFile, serviceEnv } from "./services.ts";

/**
 * The tools of a kill test. A kill test stops the CLI with `kill -9` at a chosen moment, runs
 * `resume`, and then checks what an operator can see.
 *
 *   const scene = killScene();
 *   const script = [execute(countEffect("counter.txt")), scene.heldStep({ text: "Done." })];
 *   const cli = startCli(["run", "work"], { script, env: scene.env });
 *   await scene.waitForCall(1);          // the model call of step 1 is open
 *   const killed = await crash(cli);     // SIGKILL
 *   scene.release();                     // the held step answers from now on
 *   const resumed = await runCli(["resume", threadId], { script, env: scene.env });
 *   scene.calls();                       // [0, 1, 1]: step 1 was called again
 *
 * The scripted model picks its step from the conversation, so after the restart it picks the
 * same held step again. It answers when the gate file exists.
 */
export interface KillScene {
  /** Environment for `startCli` and `runCli`. It makes the scripted model log each call. */
  readonly env: Record<string, string>;
  /** A scripted step that holds its model call open until `release`. */
  heldStep(step: Script[number]): Script[number];
  /** Let the held calls answer. */
  release(): void;
  /** The step of each model call so far, over all processes of the scene, oldest first. */
  calls(): number[];
  /** Wait until the model has started a call for this step. */
  waitForCall(step: number): Promise<void>;
}

export function killScene(): KillScene {
  const dir = mkdtempSync(join(tmpdir(), "harness-kill-"));
  const gate = join(dir, "gate");
  const callLog = join(dir, "calls");
  writeFileSync(callLog, "");
  const calls = (): number[] =>
    readFileSync(callLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => Number(line.replace("call ", "")));
  return {
    env: { [CALL_LOG_ENV]: callLog },
    heldStep: (step) => ({ ...step, holdUntilFile: gate }),
    release: () => appendFileSync(gate, ""),
    calls,
    waitForCall: (step) =>
      waitUntil(() => calls().includes(step), `the model call of step ${step} to start`),
  };
}

/** Poll until `done` is true. A test that waits for something that never comes fails with a message. */
export async function waitUntil(
  done: () => boolean | Promise<boolean>,
  waitingFor: string,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${waitingFor}.`);
    await sleep(50);
  }
}

/** Wait until the CLI has printed a line that matches, for a marker that is output. */
export const waitForOutput = (cli: RunningCli, marker: RegExp): Promise<void> =>
  waitUntil(() => marker.test(cli.output()), `the output ${marker} from the CLI`);

/** Stop the CLI with SIGKILL, as a crash or a power loss does. It cannot clean up. */
export async function crash(cli: RunningCli): Promise<CliResult> {
  cli.child.kill("SIGKILL");
  const result = await cli.result;
  if (result.signal !== "SIGKILL") {
    throw new Error(`The CLI ended before the kill. ${result.stdout}${result.stderr}`);
  }
  return result;
}

/**
 * Put a thread back into the state that a kill leaves when it falls after the tool calls of a
 * step saved their results, and before the checkpoint of that step was saved. The latest tool
 * step keeps its results, and the checkpoints after it are deleted. With `dropResults`, the
 * results go too: that is the state after a kill when the calls ended and before their results
 * were saved.
 *
 * The window is a few milliseconds wide, so a test that kills on a marker hits it only by luck.
 */
export async function rollBackToUnsavedToolStep(
  threadId: string,
  { dropResults = false } = {},
): Promise<void> {
  const client = new pg.Client({ connectionString: serviceEnv.DATABASE_URL });
  await client.connect();
  try {
    // Each tool call is a push task. Its results are saved under the checkpoint before it.
    const { rows } = await client.query<{ id: string }>(
      `select max(checkpoint_id) as id from checkpoint_writes
       where thread_id = $1 and task_path like '~__pregel_push%'`,
      [threadId],
    );
    const toolStep = rows[0]?.id;
    if (!toolStep) throw new Error(`Thread ${threadId} has no tool step.`);
    await client.query("delete from checkpoints where thread_id = $1 and checkpoint_id > $2", [
      threadId,
      toolStep,
    ]);
    await client.query(
      `delete from checkpoint_writes where thread_id = $1 and checkpoint_id ${dropResults ? ">=" : ">"} $2`,
      [threadId, toolStep],
    );
  } finally {
    await client.end();
  }
}

/** How many tool calls of a thread saved their results. */
export async function savedToolResults(threadId: string): Promise<number> {
  const client = new pg.Client({ connectionString: serviceEnv.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ n: number }>(
      `select count(distinct task_id)::int as n from checkpoint_writes
       where thread_id = $1 and task_path like '~__pregel_push%'`,
      [threadId],
    );
    return rows[0]?.n ?? 0;
  } finally {
    await client.end();
  }
}

/**
 * The messages in the latest checkpoint of a thread. The checkpoint saves the messages as
 * changes, so only the graph can put them together.
 */
export async function checkpointMessages(threadId: string): Promise<BaseMessage[]> {
  const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });
  const codeRuntime = new CodeRuntime({ limitSeconds: 1 });
  try {
    const reader = buildStateReader({
      model: createModel({ provider: "scripted", script: [{ text: "unused" }] }),
      checkpointer: new PostgresSaver(pool),
      codeRuntime,
      limits: { maxModelCalls: 1, modelAttempts: 1, retryBackoffMs: 0, evalTimeoutSeconds: 1 },
    });
    const state: { values: { messages: BaseMessage[] } } = await reader.getState({
      configurable: { thread_id: threadId },
    });
    return state.values.messages;
  } finally {
    codeRuntime.dispose();
    await pool.end();
  }
}

/** A command that adds one line to a file in the workspace. The lines count how often it ran. */
export const countEffect = (file: string): string => `echo ran >> ${file}`;

/** How often a command with `countEffect` ran in the sandbox of a thread. */
export async function effectCount(threadId: string, file: string): Promise<number> {
  const path = file.startsWith("/") ? file : `/workspace/${file}`;
  const text = await readSandboxFile(threadId, path).catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

/** The tool results of a thread, by tool call ID. */
export async function toolResults(threadId: string): Promise<Map<string, ToolMessage[]>> {
  const results = new Map<string, ToolMessage[]>();
  for (const message of await checkpointMessages(threadId)) {
    if (!ToolMessage.isInstance(message)) continue;
    results.set(message.tool_call_id, [...(results.get(message.tool_call_id) ?? []), message]);
  }
  return results;
}

/** The one tool result of a call, which must be there exactly once. */
export function onlyResult(results: Map<string, ToolMessage[]>, toolCallId: string): ToolMessage {
  const found = results.get(toolCallId) ?? [];
  assert.equal(found.length, 1, `tool results of ${toolCallId}`);
  return found[0]!;
}

/** The thread ID that a running CLI prints first. */
export async function threadOf(cli: RunningCli): Promise<string> {
  await waitForOutput(cli, /^thread: \S+$/m);
  return /^thread: (\S+)$/m.exec(cli.output())![1]!;
}

/** How many rows a table has for a thread, or for one tool call of it. */
export async function rowsOf(
  table: "tool_call_intents" | "gateway_calls",
  threadId: string,
  toolCallId?: string,
): Promise<number> {
  const client = new pg.Client({ connectionString: serviceEnv.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ n: number }>(
      `select count(*)::int as n from ${table}
       where thread_id = $1 and ($2::text is null or tool_call_id = $2)`,
      [threadId, toolCallId ?? null],
    );
    return rows[0]?.n ?? 0;
  } finally {
    await client.end();
  }
}
