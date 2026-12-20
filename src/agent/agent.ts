import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { createDeepAgent, registerHarnessProfile } from "deepagents";
import {
  EVAL_TOOL_NAME,
  type CodeRuntime,
  MAX_OUTPUT_CHARS,
  toolServersPrompt,
} from "../code-runtime/index.ts";
import { HumanMessage } from "@langchain/core/messages";
import type { CallRecords, ToolServerSummary } from "../tool-gateway/index.ts";
import {
  INTERRUPTED_COMMAND,
  interruptedEvalError,
  interruptionGuard,
  type IntentRecords,
} from "../thread/index.ts";
import {
  createMiddleware,
  modelCallLimitMiddleware,
  modelRetryMiddleware,
  toolErrorMiddleware,
} from "langchain";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { HarnessModel } from "./model.ts";
import { screenshotMiddleware } from "./screenshots.ts";
import {
  desktopPrompt,
  yieldPrompt,
  WORKSPACE,
  WORKSPACE_FILE_LIMIT_BYTES,
  WORKSPACE_RESET_NOTICE,
  type SandboxBackend,
} from "../sandbox/index.ts";

const HIDDEN_TOOLS = [
  "ls",
  "read_file",
  "write_file",
  "edit_file",
  "delete",
  "glob",
  "grep",
  "task",
];

const SYSTEM_PROMPT = `You work on a computer through two tools.

execute runs a shell command in your sandbox. Each command starts in ${WORKSPACE}. Keep your files there.

eval runs JavaScript in a code runtime inside the harness. Use it to compute, filter and reshape data. Only the value that the code returns comes back to you, so return a small result. Variables last for the whole run, unless the code runtime stops. A call that runs longer than the time limit is stopped, and then the variables are lost. A result longer than ${MAX_OUTPUT_CHARS} characters is cut. eval is not the sandbox. It has no network, no shell and no environment variables.

The sandbox binding moves text between eval and the workspace. \`await sandbox.readFile({ path })\` returns the text of a file, and \`await sandbox.writeFile({ path, content })\` writes a file and makes its missing folders. Use it to keep a large result out of your context: write the data to a file, then read the file with a command or in a later eval call. A relative path starts in ${WORKSPACE}. Only ${WORKSPACE} is reachable, a file can hold at most ${WORKSPACE_FILE_LIMIT_BYTES} bytes, and the binding cannot run commands. Commands stay in execute.`;

/**
 * Adds the workspace reset notice before the next model call, when `workspaceReset` is set.
 * The hook adds the notice and clears the flag in one write, so the model sees it once.
 */
const workspaceResetMiddleware = createMiddleware({
  name: "WorkspaceResetMiddleware",
  stateSchema: z.object({ workspaceReset: z.boolean().default(false) }),
  beforeModel: (state) =>
    state.workspaceReset
      ? { messages: [new HumanMessage(WORKSPACE_RESET_NOTICE)], workspaceReset: false }
      : undefined,
});

export const systemPrompt = (
  sandbox: Pick<Config["sandbox"], "yieldSeconds" | "desktop">,
  servers: readonly ToolServerSummary[],
) =>
  [
    SYSTEM_PROMPT,
    yieldPrompt(sandbox.yieldSeconds),
    sandbox.desktop ? desktopPrompt() : "",
    toolServersPrompt(servers),
  ]
    .filter(Boolean)
    .join(" ");

export function buildAgent(options: {
  model: HarnessModel;
  backend: SandboxBackend;
  sandbox: Pick<Config["sandbox"], "yieldSeconds" | "desktop">;
  checkpointer: BaseCheckpointSaver;
  codeRuntime: CodeRuntime;
  intents: IntentRecords;
  callRecords: CallRecords;
  limits: Config["limits"];
  toolServers: readonly ToolServerSummary[];
}) {
  registerHarnessProfile(options.model.profileKey, {
    excludedTools: HIDDEN_TOOLS,
    generalPurposeSubagent: { enabled: false },
  });
  return createDeepAgent({
    model: options.model.chat,
    backend: options.backend,
    checkpointer: options.checkpointer,
    middleware: [
      // A tool error goes back to the model as a tool result. Without this, an error
      // inside execute passes through the middleware of Deep Agents and fails the run.
      toolErrorMiddleware({
        onError: (error, { toolCall }) =>
          `${toolCall.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
      // Only model calls are tried again. A fault that the provider client marks as
      // permanent (for example an authentication error) is not.
      modelRetryMiddleware({
        maxRetries: options.limits.modelAttempts - 1,
        initialDelayMs: options.limits.retryBackoffMs,
        onFailure: "error",
      }),
      modelCallLimitMiddleware({ runLimit: options.limits.maxModelCalls, exitBehavior: "error" }),
      workspaceResetMiddleware,
      ...(options.sandbox.desktop
        ? [screenshotMiddleware(options.backend, options.sandbox.desktop.maxScreenshots)]
        : []),
      interruptionGuard(options.intents, {
        execute: () => INTERRUPTED_COMMAND,
        [EVAL_TOOL_NAME]: async ({ threadId, toolCallId }) =>
          interruptedEvalError(
            // The model must learn of the interruption also when the records cannot be read.
            await options.callRecords.ofEvalCall(threadId, toolCallId).catch(() => undefined),
          ),
      }),
    ],
    systemPrompt: systemPrompt(options.sandbox, options.toolServers),
    tools: [options.codeRuntime.evalTool],
  });
}

/**
 * The task ID under which LangGraph saves an input that is not the output of a node. A run that
 * resumes with no input applies these writes before any node runs.
 */
const NULL_TASK_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Save in the checkpoint that the model of a resumed run must be told that the workspace is
 * reset.
 *
 * A message between a tool call and its result makes the conversation invalid, so the notice
 * waits for the hook before the next model call. The one exception is a run that resumes in its
 * model call: the hook ran before the crash, so the notice goes in now. LangGraph applies this
 * write two times, so the notice has an ID: the second copy replaces the first. The ID comes from
 * the checkpoint, so a resume that runs again after a kill saves the same notice.
 *
 * The update is saved as an input of the latest checkpoint, not with `updateState`. That makes
 * a new checkpoint, and it routes from a guessed node: after a kill between the save of a
 * step's results and the save of its checkpoint, the run then ends with no model call.
 */
export async function saveWorkspaceReset(
  agent: ReturnType<typeof buildAgent>,
  checkpointer: BaseCheckpointSaver,
  config: { configurable: { thread_id: string } },
): Promise<void> {
  const { next, config: latest } = await agent.graph.getState(config);
  const write: [string, unknown] = next.includes("model_request")
    ? [
        "messages",
        [
          new HumanMessage({
            content: WORKSPACE_RESET_NOTICE,
            id: `workspace-reset-${latest.configurable?.checkpoint_id}`,
          }),
        ],
      ]
    : ["workspaceReset", true];
  await checkpointer.putWrites(latest, [write], NULL_TASK_ID);
}

/**
 * An agent graph that only reads the state of a thread. It has the nodes of the real agent,
 * so `getState` can tell which node runs next. It never calls the model or the sandbox.
 */
export const buildStateReader = (options: {
  model: HarnessModel;
  checkpointer: BaseCheckpointSaver;
  codeRuntime: CodeRuntime;
  limits: Config["limits"];
}) =>
  buildAgent({
    ...options,
    backend: undefined as unknown as SandboxBackend,
    intents: undefined as unknown as IntentRecords,
    callRecords: undefined as unknown as CallRecords,
    sandbox: { yieldSeconds: 0 },
    toolServers: [],
  });

/** The error that the model-call limit middleware throws. The package does not export the class. */
export const isModelCallLimitError = (error: unknown): boolean =>
  error instanceof Error && error.name === "ModelCallLimitMiddlewareError";
