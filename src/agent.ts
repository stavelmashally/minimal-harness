import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { createDeepAgent, registerHarnessProfile } from "deepagents";
import type { CodeRuntime } from "./code-runtime.ts";
import { MAX_OUTPUT_CHARS } from "./eval-output.ts";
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
}) {
  registerHarnessProfile(options.model.profileKey, {
    excludedTools: HIDDEN_TOOLS,
    generalPurposeSubagent: { enabled: false },
  });
  return createDeepAgent({
    model: options.model.chat,
    backend: options.backend,
    checkpointer: options.checkpointer,
    systemPrompt: `${SYSTEM_PROMPT} ${yieldPrompt(options.yieldSeconds)}`,
    tools: [options.codeRuntime.evalTool],
  });
}
