import { captureCommand } from "../trajectory/observation.ts";
import type { Sandbox } from "@alibaba-group/opensandbox";
import type { ExecuteResponse } from "deepagents";
import { HELPER_NAME, waitSeconds } from "./command-helper.ts";

/** Deep Agents moves tool output over 80,000 characters out of the workspace, so stay far below. */
const MAX_OUTPUT_CHARS = 24_000;
const HEAD_CHARS = 8_000;
const TAIL_CHARS = 16_000;
const POLL_MS = 250;

/** execd writes the output of each command to this file, so it is the log that survives a harness crash. */
export const logPathOf = (commandId: string): string =>
  `/tmp/opensandbox-execd/${commandId}.output`;

export type CommandResult =
  | { kind: "completed"; output: string; exitCode: number | null; logPath: string }
  | { kind: "background"; commandId: string; outputSoFar: string; logPath: string };

type Commands = Pick<Sandbox["commands"], "run" | "getCommandStatus" | "getBackgroundCommandLogs">;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts every command as an OpenSandbox background command and polls it for the yield window.
 * It keeps nothing between calls: the command ID, the status and the log are all in the sandbox.
 */
export class ProcessManager {
  private readonly commands: Commands;
  private readonly workingDirectory: string;
  private readonly yieldSeconds: number;

  constructor(commands: Commands, options: { workingDirectory: string; yieldSeconds: number }) {
    this.commands = commands;
    this.workingDirectory = options.workingDirectory;
    this.yieldSeconds = options.yieldSeconds;
  }

  async run(command: string): Promise<CommandResult> {
    const started = await this.commands.run(command, {
      background: true,
      workingDirectory: this.workingDirectory,
    });
    const commandId = started.id;
    // The event stream ended before its first event. execd runs the command apart from the
    // stream, so it can run now, and a second start would run it twice.
    if (!commandId) {
      throw new Error(
        "The command possibly started, but OpenSandbox did not return its command ID, so its state is not known. Look for it in the sandbox (for example with `ps aux`) before you start it again.",
      );
    }
    const logPath = logPathOf(commandId);

    const deadline = Date.now() + this.yieldSeconds * 1000;
    for (;;) {
      const status = await this.commands.getCommandStatus(commandId);
      const overdue = Date.now() >= deadline;
      if (status.running === false || overdue) {
        const { content } = await this.commands.getBackgroundCommandLogs(commandId, 0);
        return status.running === false
          ? { kind: "completed", output: content, exitCode: status.exitCode ?? null, logPath }
          : { kind: "background", commandId, outputSoFar: content, logPath };
      }
      await sleep(POLL_MS);
    }
  }
}

/** Keep the head and the tail of a long output, and say how much is cut. */
function cut(output: string, logPath: string): string {
  if (output.length <= MAX_OUTPUT_CHARS) return output;
  const removed = output.length - HEAD_CHARS - TAIL_CHARS;
  return [
    output.slice(0, HEAD_CHARS),
    `\n[${removed} characters cut from the middle. The whole output is in ${logPath}.]\n`,
    output.slice(-TAIL_CHARS),
  ].join("");
}

/** The one place that turns a result into the text that the model reads. */
export function render(result: CommandResult, yieldSeconds: number): ExecuteResponse {
  captureCommand(
    result,
    (result.kind === "completed" ? result.output : result.outputSoFar).length > MAX_OUTPUT_CHARS,
  );
  if (result.kind === "completed") {
    return {
      output: cut(result.output, result.logPath),
      exitCode: result.exitCode,
      truncated: false,
    };
  }
  const { commandId: id, logPath } = result;
  const lines = [
    `The command is still running after ${yieldSeconds} seconds. It continues in the background.`,
    `Command ID: ${id}`,
    `Log file: ${logPath} (all output; read it with cat, tail or grep)`,
    "Output so far:",
    cut(result.outputSoFar, logPath),
    "",
    "Follow the command with execute:",
    `  ${HELPER_NAME} wait ${id}    wait up to ${waitSeconds(yieldSeconds)} seconds for it to end`,
    `  ${HELPER_NAME} output ${id}  show the output so far and the exit code`,
    `  ${HELPER_NAME} kill ${id}    stop it`,
  ];
  return { output: lines.join("\n"), exitCode: null, truncated: false };
}

/**
 * What the text that the model reads says about an `execute` call, for telemetry. A command
 * that ended has the exit-code line that Deep Agents adds. A background command has the
 * notice of `render` and no exit code. This is the one place that reads the text back, so a
 * change in either format fails the telemetry test and not a dashboard.
 */
export function executeStateOf(text: string): { exitCode?: number; background: boolean } {
  const exit =
    /\n\[Command (?:succeeded|failed) with exit code (-?\d+)\](?:\n\[Output was truncated due to size limits\])?$/.exec(
      text,
    );
  if (exit) return { exitCode: Number(exit[1]), background: false };
  const background =
    /^The command is still running after \d+ seconds\. It continues in the background\.\nCommand ID: \w+\n/.test(
      text,
    );
  return { background };
}

export const yieldPrompt = (yieldSeconds: number): string =>
  `A command that ends within ${yieldSeconds} seconds returns its output and exit code. A command that runs longer keeps running in the background, and execute returns a command ID, the output so far and a log file. The log file holds all output of the command, so read it with cat, tail or grep. Follow a background command with the command helper through execute: \`${HELPER_NAME} wait <id>\` waits up to ${waitSeconds(yieldSeconds)} seconds and says if the command is still running, \`${HELPER_NAME} output <id>\` shows the output so far and the exit code, \`${HELPER_NAME} kill <id>\` stops the command, and \`${HELPER_NAME} list\` shows the ID, the start time and the state of each command in the sandbox. Long output is cut in the middle. The log file has the whole output.`;
