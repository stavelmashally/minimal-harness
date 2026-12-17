import { AsyncLocalStorage } from "node:async_hooks";
import type { CommandResult } from "../sandbox/process-manager.ts";
import type { Observation } from "./events.ts";

// Parallel calls can finish in any order. Capture the full result before the tool cuts it for the model.
export const capturedResult = new AsyncLocalStorage<Partial<Observation>>();

export function captureCommand(result: CommandResult, truncated: boolean) {
  const observation = capturedResult.getStore();
  if (!observation) return;
  observation.truncated = truncated;
  if (result.kind === "completed") {
    observation.output = result.output;
    observation.exit_code = result.exitCode;
  } else {
    observation.output = result.outputSoFar;
    observation.background = { command_id: result.commandId, log_path: result.logPath };
  }
}
