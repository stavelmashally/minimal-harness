import { GraphRecursionError } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import pg from "pg";
import { buildAgent } from "./agent.ts";
import type { Config } from "./config.ts";
import { createModel } from "./model.ts";
import { createSandbox } from "./sandbox.ts";
import { ThreadStore } from "./threads.ts";
import { newThreadId, type RunEvent, type RunOutcome, type ThreadId } from "./types.ts";

/** One agent loop step is a model call plus a tool call, plus the start. */
const recursionLimit = (maxModelCalls: number): number => 2 * maxModelCalls + 1;

function* eventsOf(update: unknown): Generator<RunEvent> {
  for (const nodeUpdate of Object.values(update as Record<string, unknown>)) {
    const messages = (nodeUpdate as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (AIMessage.isInstance(message)) {
        if (message.text) yield { type: "text", text: message.text };
        for (const call of message.tool_calls ?? []) {
          if (call.name === "execute") {
            yield {
              type: "command_started",
              toolCallId: call.id ?? "",
              command: String(call.args.command),
            };
          }
        }
      } else if (ToolMessage.isInstance(message) && message.name === "execute") {
        yield { type: "command_output", toolCallId: message.tool_call_id, output: message.text };
      }
    }
  }
}

const outcomeOf = (error: unknown): RunOutcome =>
  error instanceof GraphRecursionError ? "stopped_at_limit" : "failed";

/** An arbitrary key. All processes that set up the schema take this one lock. */
const SCHEMA_LOCK_KEY = 7_283_419;

/** Create the tables. Processes that start together take turns, so a fresh database is safe. */
async function setupSchema(pool: pg.Pool, checkpointer: PostgresSaver): Promise<void> {
  const lock = await pool.connect();
  try {
    await lock.query("select pg_advisory_lock($1)", [SCHEMA_LOCK_KEY]);
    await checkpointer.setup();
    await new ThreadStore(pool).setup();
  } finally {
    // Closing the connection also drops the lock, so a failed unlock is harmless.
    lock.release(true);
  }
}

export async function* run(config: Config, prompt: string): AsyncGenerator<RunEvent> {
  const threadId: ThreadId = newThreadId();
  yield { type: "run_started", threadId };

  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const checkpointer = new PostgresSaver(pool);
  try {
    await setupSchema(pool, checkpointer);
    const threads = new ThreadStore(pool);

    const backend = await createSandbox(config.sandbox);
    await threads.bind(threadId, backend.id);

    const agent = buildAgent({
      model: createModel(config.model),
      backend,
      yieldSeconds: config.sandbox.yieldSeconds,
      checkpointer,
    });
    const updates = await agent.stream(
      { messages: [{ role: "user", content: prompt }] },
      {
        configurable: { thread_id: threadId },
        streamMode: "updates",
        recursionLimit: recursionLimit(config.limits.maxModelCalls),
      },
    );
    for await (const update of updates) yield* eventsOf(update);
    yield { type: "run_ended", threadId, outcome: "completed" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    yield { type: "run_ended", threadId, outcome: outcomeOf(error), error: message };
  } finally {
    await pool.end();
  }
}
