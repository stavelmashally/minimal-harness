import { ConfigError, loadConfig } from "./config.ts";
import { run } from "./runner.ts";
import type { RunEvent, RunOutcome } from "./types.ts";

const USAGE_ERROR = 2;

const EXIT_CODES = {
  completed: 0,
  failed: 1,
  stopped_at_limit: 3,
} as const satisfies Record<RunOutcome, number>;

const USAGE = `Usage: run "<prompt>"`;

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
    case "run_ended":
      if (event.error) console.error(`error: ${event.error}`);
      console.log(`thread: ${event.threadId}`);
      console.log(`state: ${event.outcome}`);
      break;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, prompt, ...rest] = argv;
  if (command !== "run" || !prompt || rest.length > 0) {
    console.error(USAGE);
    return USAGE_ERROR;
  }
  const config = await loadConfig();
  let exitCode: number = EXIT_CODES.failed;
  for await (const event of run(config, prompt)) {
    render(event);
    if (event.type === "run_ended") exitCode = EXIT_CODES[event.outcome];
  }
  return exitCode;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = error instanceof ConfigError ? USAGE_ERROR : EXIT_CODES.failed;
  },
);
