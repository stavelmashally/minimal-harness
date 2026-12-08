import { parseArgs } from "node:util";
import { checksFor, runStartChecks } from "./checks.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { endThread, run } from "./runner.ts";
import { shutdownTelemetry, startTelemetry } from "./telemetry.ts";
import { UsageError, type RunEvent, type RunOutcome, type ThreadId } from "./types.ts";

/** Bad arguments, bad configuration, or a service that a run needs and cannot reach. None of these is a failed run. */
const USAGE_ERROR = 2;

const EXIT_CODES = {
  completed: 0,
  failed: 1,
  stopped_at_limit: 3,
} as const satisfies Record<RunOutcome, number>;

const USAGE = `Usage: run "<prompt>" [--thread <id>]
       end <thread>`;

type Command =
  | { kind: "run"; prompt: string; threadId?: ThreadId }
  | { kind: "end"; threadId: ThreadId };

function parseCommand(argv: string[]): Command {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { thread: { type: "string" } },
      allowPositionals: true,
    });
    const [name, argument, ...rest] = positionals;
    if (argument && rest.length === 0) {
      if (name === "run") {
        return { kind: "run", prompt: argument, threadId: values.thread as ThreadId | undefined };
      }
      if (name === "end" && values.thread === undefined) {
        return { kind: "end", threadId: argument as ThreadId };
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
  if (command.kind === "end") {
    await endThread(config, command.threadId);
    console.log(`thread: ${command.threadId}`);
    console.log("state: ended");
    return 0;
  }
  startTelemetry();
  let exitCode: number = EXIT_CODES.failed;
  let flushed = true;
  try {
    for await (const event of run(config, command.prompt, command.threadId)) {
      render(event);
      if (event.type === "run_ended") exitCode = EXIT_CODES[event.outcome];
    }
  } finally {
    flushed = await shutdownTelemetry();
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
