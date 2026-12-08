import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { createDeepAgent, registerHarnessProfile } from "deepagents";
import type { CodeRuntime } from "./code-runtime.ts";
import { MAX_OUTPUT_CHARS } from "./eval-output.ts";
import { modelCallLimitMiddleware, modelRetryMiddleware, toolErrorMiddleware } from "langchain";
import type { Config } from "./config.ts";
import type { HarnessModel } from "./model.ts";
import { yieldPrompt } from "./process-manager.ts";
import { WORKSPACE, type SandboxBackend } from "./sandbox.ts";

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

eval runs JavaScript in a code runtime inside the harness. Use it to compute, filter and reshape data. Only the value that the code returns comes back to you, so return a small result. Variables last for the whole run, unless the code runtime stops. A call that runs longer than the time limit is stopped, and then the variables are lost. A result longer than ${MAX_OUTPUT_CHARS} characters is cut. eval is not the sandbox. It has no network, no files, no shell and no environment variables.`;

export function buildAgent(options: {
  model: HarnessModel;
  backend: SandboxBackend;
  yieldSeconds: number;
  checkpointer: BaseCheckpointSaver;
  codeRuntime: CodeRuntime;
  limits: Config["limits"];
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
    ],
    systemPrompt: `${SYSTEM_PROMPT} ${yieldPrompt(options.yieldSeconds)}`,
    tools: [options.codeRuntime.evalTool],
  });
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
    yieldSeconds: 0,
  });

/** The error that the model-call limit middleware throws. The package does not export the class. */
export const isModelCallLimitError = (error: unknown): boolean =>
  error instanceof Error && error.name === "ModelCallLimitMiddlewareError";
