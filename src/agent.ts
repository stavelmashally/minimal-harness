import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { createDeepAgent, registerHarnessProfile } from "deepagents";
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

const SYSTEM_PROMPT = `You work on a computer through one tool, execute. It runs a shell command in your sandbox. Each command starts in ${WORKSPACE}. Keep your files there.`;

export function buildAgent(options: {
  model: HarnessModel;
  backend: SandboxBackend;
  yieldSeconds: number;
  checkpointer: BaseCheckpointSaver;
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
  });
}
