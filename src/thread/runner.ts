import { createFilesystemMiddleware } from "deepagents";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { ModelRecorder } from "../trajectory/callback.ts";
import { Recorder } from "../trajectory/store.ts";
import { runMetadata } from "../trajectory/metadata.ts";
import pg from "pg";
import {
  buildAgent,
  systemPrompt,
  buildStateReader,
  isModelCallLimitError,
  saveWorkspaceReset,
} from "../agent/agent.ts";
import type { Config } from "../config.ts";
import { CallRecords } from "../tool-gateway/call-records.ts";
import { CodeRuntime } from "../code-runtime/code-runtime.ts";
import { IntentRecords } from "./interruption-guard.ts";
import { createToolGateway } from "../tool-gateway/mcp-tool-gateway.ts";
import { createModel } from "../agent/model.ts";
import {
  acquireSandbox,
  destroySandbox,
  WORKSPACE_RESET_NOTICE,
  type SandboxBackend,
} from "../sandbox/sandbox.ts";
import { busyError, claimThread, RunLock } from "./run-state.ts";
import { sandboxBinding } from "../code-runtime/sandbox-binding.ts";
import { startRunTrace } from "../telemetry.ts";
import { setupSchema, ThreadStore } from "./threads.ts";
import type { ToolGateway } from "../tool-gateway/tool-gateway.ts";
import { toolsBinding } from "../code-runtime/tools-binding.ts";
import {
  newThreadId,
  UsageError,
  type RunEvent,
  type RunOutcome,
  type ThreadId,
} from "../types.ts";

/**
 * The nodes that make messages. A middleware node can return the whole state, so its
 * update would show each earlier message again.
 */
const MESSAGE_NODES = new Set(["model_request", "tools"]);

function* eventsOf(update: unknown): Generator<RunEvent> {
  for (const [node, nodeUpdate] of Object.entries(update as Record<string, unknown>)) {
    if (!MESSAGE_NODES.has(node)) continue;
    const messages = (nodeUpdate as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (AIMessage.isInstance(message)) {
        if (message.text) yield { type: "text", text: message.text };
        for (const call of message.tool_calls ?? []) {
          if (call.name === "eval") {
            yield {
              type: "eval_started",
              toolCallId: call.id ?? "",
              code: String(call.args.code),
            };
          } else if (call.name === "execute") {
            yield {
              type: "command_started",
              toolCallId: call.id ?? "",
              command: String(call.args.command),
            };
          }
        }
      } else if (ToolMessage.isInstance(message)) {
        if (message.name === "execute") {
          yield { type: "command_output", toolCallId: message.tool_call_id, output: message.text };
        } else if (message.name === "eval") {
          yield { type: "eval_output", toolCallId: message.tool_call_id, output: message.text };
        }
      }
    }
  }
}

/**
 * The graph input of a new run: the prompt, and a per-run model-call count of zero.
 *
 * The count lives in the graph state, and the model-call limit middleware resets it only
 * after a run that ends well. A run that stopped at the limit or failed would leave the
 * count behind, and the next run on the thread would stop at once. So each new run sets it.
 *
 * A resume invokes the graph with no input, to continue the run that stopped. It must not use
 * this function, so that the count carries over and the limit holds for the whole run.
 */
const inputOfNewRun = (content: string) => ({
  messages: [{ role: "user", content }],
  runModelCallCount: 0,
});

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const outcomeOf = (error: unknown): RunOutcome =>
  isModelCallLimitError(error) ? "stopped_at_limit" : "failed";

/**
 * An idle connection that Postgres closes emits `error` on the pool. Without a listener it
 * crashes the process. The pool drops that connection, and a query that needs Postgres and
 * cannot reach it fails.
 */
function openPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  pool.on("error", () => undefined);
  return pool;
}

/** What the operator asked for: a new run on a new or an existing thread, or the continuation of an interrupted run. */
type Intent =
  | {
      readonly kind: "new";
      readonly prompt: string;
      readonly taskId?: string;
      readonly threadId?: ThreadId;
    }
  | { readonly kind: "resume"; readonly threadId: ThreadId };

export const run = (
  config: Config,
  prompt: string,
  continuing?: ThreadId,
  taskId?: string,
): AsyncGenerator<RunEvent> =>
  drive(config, {
    kind: "new",
    prompt,
    taskId,
    ...(continuing === undefined ? {} : { threadId: continuing }),
  });

/** Continue the interrupted run of a thread. A thread with no interrupted run is left as it is. */
export const resume = (config: Config, threadId: ThreadId): AsyncGenerator<RunEvent> =>
  drive(config, { kind: "resume", threadId });

async function* drive(config: Config, intent: Intent): AsyncGenerator<RunEvent> {
  const pool = openPool(config.databaseUrl);
  const checkpointer = new PostgresSaver(pool);
  let codeRuntime: CodeRuntime | undefined;
  let gateway: ToolGateway | undefined;
  let lock: RunLock | undefined;
  try {
    await setupSchema(pool, checkpointer);
    const threads = new ThreadStore(pool);
    const threadId = intent.threadId ?? newThreadId();
    // The reader runs no code, so its code runtime has no bindings and never starts a worker.
    const readerRuntime = new CodeRuntime({ limitSeconds: config.limits.evalTimeoutSeconds });
    const reader = buildStateReader({
      model: createModel(config.model),
      checkpointer,
      codeRuntime: readerRuntime,
      limits: config.limits,
    });
    const claim = await claimThread(config.databaseUrl, threadId, () =>
      reader.getState({ configurable: { thread_id: threadId } }),
    );
    if (claim.state === "running") throw busyError(threadId);
    lock = claim.lock;
    const thread = intent.threadId === undefined ? undefined : await threads.findOpen(threadId);
    if (claim.state === "interrupted" && intent.kind === "new") {
      throw new UsageError(
        `Thread ${threadId} has an interrupted run. Use \`resume ${threadId}\` to continue it, or \`end ${threadId}\` to give it up.`,
      );
    }
    if (claim.state === "idle" && intent.kind === "resume") {
      yield { type: "nothing_to_resume", threadId };
      return;
    }

    const interrupted = intent.kind === "resume" ? await threads.lastRunSpan(threadId) : undefined;
    yield { type: "run_started", threadId };
    const toolDefinitions = [
      readerRuntime.evalTool,
      ...(createFilesystemMiddleware({ tools: ["read_file", "execute"] }).tools ?? []).filter(
        (t) => t.name === "execute",
      ),
    ].map((t) => convertToOpenAITool(t));
    const runTrace = startRunTrace(
      threadId,
      interrupted,
      intent.kind === "new" ? intent.prompt : undefined,
      toolDefinitions,
    );
    const recorder = new Recorder(pool, threadId, config);
    const models = new ModelRecorder(recorder, config.priceTable);
    const intents = new IntentRecords(pool, recorder);
    const callRecords = new CallRecords(pool, recorder);
    gateway = createToolGateway({
      servers: config.toolServers,
      env: process.env,
      records: callRecords,
      trace: runTrace.gatewayCall,
    });

    let backend: SandboxBackend | undefined;
    let outcome: RunOutcome = "completed";
    let error: string | undefined;
    let failure: unknown;
    try {
      if (thread) await intents.recordInterruptions(callRecords);
      if (!thread || !(await recorder.hasHistory()))
        await recorder.write({
          kind: "thread_started",
          source: "harness",
          payload: {
            schema_version: "trajectory-v1",
            task_id: intent.kind === "new" ? intent.taskId : undefined,
          },
        });
      await recorder.write({
        kind: "run_started",
        source: "harness",
        payload: {
          ...runMetadata(config, intent.kind, runTrace.ref),
          system_prompt: systemPrompt(config.sandbox.yieldSeconds, gateway.servers()),
          tool_definitions: toolDefinitions,
        },
      });
      // Written when the run starts: a run that `kill -9` stops never reaches its end.
      await threads.recordRunSpan(threadId, runTrace.ref);
      if (intent.kind === "new")
        await recorder.write({
          kind: "user_message",
          source: "user",
          payload: { text: intent.prompt },
        });
      const setupStart = new Date();
      const acquired = await acquireSandbox(config.sandbox, thread?.sandboxId);
      backend = acquired.backend;
      if (acquired.kind === "created") await threads.bind(threadId, backend.id);
      await recorder.write(
        {
          kind: "sandbox_setup",
          source: "harness",
          payload: {
            sandbox_id: backend.id,
            created: acquired.kind !== "existing",
            workspace_reset: acquired.kind === "replaced",
          },
        },
        setupStart,
        new Date(),
      );
      codeRuntime = new CodeRuntime({
        limitSeconds: config.limits.evalTimeoutSeconds,
        bindings: { tools: toolsBinding(gateway), ...sandboxBinding(backend) },
      });
      const agent = buildAgent({
        model: createModel(config.model),
        backend,
        yieldSeconds: config.sandbox.yieldSeconds,
        checkpointer,
        codeRuntime,
        intents,
        callRecords,
        limits: config.limits,
        toolServers: gateway.servers(),
      });
      const graphConfig = { configurable: { thread_id: threadId } };
      if (acquired.kind === "replaced") {
        // A resume has no new user message to carry the notice, so the notice goes into the
        // checkpoint first. The thread is rebound after that: a crash in between makes the
        // next resume replace the sandbox again and save the same notice again.
        if (intent.kind === "resume") await saveWorkspaceReset(agent, checkpointer, graphConfig);
        await threads.rebind(threadId, backend.id);
      }
      await backend.renew();

      const input =
        intent.kind === "resume"
          ? null
          : inputOfNewRun(
              acquired.kind === "replaced"
                ? `${WORKSPACE_RESET_NOTICE}\n\n${intent.prompt}`
                : intent.prompt,
            );
      const updates = await agent.stream(input, {
        ...graphConfig,
        streamMode: "updates",
        // The default saves the checkpoint of a step while the next step runs. A crash then
        // loses the finished step, and a resume does it again.
        durability: "sync",
        recursionLimit: Number.MAX_SAFE_INTEGER,
        callbacks: [...runTrace.callbacks, models],
        signal: recorder.abort.signal,
      });
      for await (const update of updates) yield* eventsOf(update);
      recorder.abort.signal.throwIfAborted();
      if (models.finalAnswer !== undefined)
        await recorder.write({
          kind: "final_answer",
          source: "agent",
          payload: { text: models.finalAnswer },
        });
    } catch (caught) {
      outcome = outcomeOf(caught);
      error = messageOf(caught);
      failure = caught;
    }
    try {
      await backend?.renew();
    } catch (caught) {
      if (outcome === "completed") {
        outcome = "failed";
        error = messageOf(caught);
        failure = caught;
      }
    }
    // A gateway call that the eval time limit stopped can still be writing its call record.
    // It ends here, so that its span goes in the trace.
    await gateway.close();
    if (recorder.abort.signal.aborted) {
      outcome = "failed";
      failure = recorder.abort.signal.reason;
      error = messageOf(failure);
    }
    try {
      await recorder.write({
        kind: "run_ended",
        source: "harness",
        payload: { outcome, error: error ?? null, model_calls: models.count },
      });
    } catch (caught) {
      outcome = "failed";
      error = messageOf(failure ?? caught);
      failure ??= caught;
    }
    runTrace.end(outcome, failure, models.finalAnswer);
    yield { type: "run_ended", threadId, outcome, ...(error === undefined ? {} : { error }) };
  } finally {
    codeRuntime?.dispose();
    await gateway?.close();
    await lock?.release();
    await pool.end();
  }
}

/**
 * Destroy the sandbox of a thread, delete its intent records and call records, and mark the
 * thread as ended. A second call does nothing.
 */
export async function endThread(config: Config, threadId: ThreadId): Promise<void> {
  const pool = openPool(config.databaseUrl);
  let lock: RunLock | undefined;
  try {
    await setupSchema(pool, new PostgresSaver(pool));
    const threads = new ThreadStore(pool);
    const thread = await threads.find(threadId);
    if (thread === undefined) throw new UsageError(`Thread ${threadId} does not exist.`);
    if (thread.ended) return;
    // An interrupted thread has no lock holder, so an operator can give up its run.
    lock = await RunLock.tryAcquire(config.databaseUrl, threadId);
    if (lock === undefined) throw busyError(threadId);
    await destroySandbox(config.sandbox, thread.sandboxId);
    await new IntentRecords(pool).deleteThread(threadId);
    await new CallRecords(pool).deleteThread(threadId);
    await threads.markEnded(threadId);
  } finally {
    await lock?.release();
    await pool.end();
  }
}
