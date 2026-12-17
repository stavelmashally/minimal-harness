import { exportThread } from "./trajectory/export.ts";
import { parseArgs } from "node:util";
import { checksFor, runStartChecks } from "./checks.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { endThread, resume, run } from "./thread/runner.ts";
import { shutdownTelemetry, startTelemetry } from "./telemetry.ts";
import { UsageError, type RunEvent, type RunOutcome, type ThreadId } from "./types.ts";

/** Bad arguments, bad configuration, or a service that a run needs and cannot reach. None of these is a failed run. */
const USAGE_ERROR = 2;

const EXIT_CODES = {
  completed: 0,
  failed: 1,
  stopped_at_limit: 3,
} as const satisfies Record<RunOutcome, number>;

const USAGE = `Usage: run "<prompt>" [--thread <id> | --task <id>]
       export <thread> [--out <dir>]
       resume <thread>
       end <thread>`;

type Command =
  | { kind: "run"; prompt: string; threadId?: ThreadId; taskId?: string }
  | { kind: "export"; threadId: ThreadId; out?: string }
  | { kind: "resume"; threadId: ThreadId }
  | { kind: "end"; threadId: ThreadId };

function parseCommand(argv: string[]): Command {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { thread: { type: "string" }, task: { type: "string" }, out: { type: "string" } },
      allowPositionals: true,
    });
    const [name, argument, ...rest] = positionals;
    if (argument && rest.length === 0) {
      if (name === "export" && values.thread === undefined && values.task === undefined)
        return { kind: name, threadId: argument as ThreadId, out: values.out };
      if (values.out !== undefined) throw new UsageError(USAGE);
      if (name === "run" && values.task !== "" && !(values.task && values.thread !== undefined)) {
        return {
          kind: "run",
          prompt: argument,
          taskId: values.task,
          threadId: values.thread as ThreadId | undefined,
        };
      }
      if (
        (name === "end" || name === "resume") &&
        values.thread === undefined &&
        values.task === undefined
      ) {
        return { kind: name, threadId: argument as ThreadId };
      }
    }
  } catch {
    // Unknown options and missing option values are usage errors too.
  }
  throw new UsageError(USAGE);
}

function render(event: RunEvent): void {
  switch (event.type) {
    case "run_started":
      console.log(`thread: ${event.threadId}`);
      break;
    case "nothing_to_resume":
      console.log(`Nothing to resume. Thread ${event.threadId} has no interrupted run.`);
      console.log(`thread: ${event.threadId}`);
      console.log("state: idle");
      break;
    case "text":
      console.log(event.text);
      break;
    case "command_started":
      console.log(`$ ${event.command}`);
      break;
    case "command_output":
      console.log(event.output);
      break;
    case "eval_started":
      console.log(`js> ${event.code}`);
      break;
    case "eval_output":
      console.log(event.output);
      break;
    case "run_ended":
      if (event.error) console.error(`error: ${event.error}`);
      console.log(`thread: ${event.threadId}`);
      console.log(`state: ${event.outcome}`);
      break;
  }
}

async function main(argv: string[]): Promise<number> {
  const command = parseCommand(argv);
  const config = await loadConfig();
  const problems = await runStartChecks(config, checksFor(command.kind));
  for (const { service, problem, fix } of problems)
    console.error(`error: ${service}: ${problem} ${fix}`);
  if (problems.length > 0) return USAGE_ERROR;
  if (command.kind === "export") {
    console.log(await exportThread(config, command.threadId, command.out));
    return 0;
  }
  if (command.kind === "end") {
    await endThread(config, command.threadId);
    console.log(`thread: ${command.threadId}`);
    console.log("state: ended");
    return 0;
  }
  startTelemetry();
  let exitCode: number = EXIT_CODES.failed;
  let flushed = true;
  const events =
    command.kind === "resume"
      ? resume(config, command.threadId)
      : run(config, command.prompt, command.threadId, command.taskId);
  try {
    for await (const event of events) {
      render(event);
      if (event.type === "nothing_to_resume") exitCode = 0;
      if (event.type === "run_ended") {
        exitCode = EXIT_CODES[event.outcome];
        // The generator releases the thread and the database next. Send the trace first.
        flushed = await shutdownTelemetry();
      }
    }
  } finally {
    flushed = (await shutdownTelemetry()) && flushed;
  }
  if (!flushed) process.exit(exitCode);
  return exitCode;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(
      error instanceof UsageError
        ? error.message
        : `error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode =
      error instanceof ConfigError || error instanceof UsageError ? USAGE_ERROR : EXIT_CODES.failed;
  },
);
