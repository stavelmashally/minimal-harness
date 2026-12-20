import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Script } from "../../src/agent/index.ts";
import { serviceEnv, trackThread } from "./services.ts";

const CLI = new URL("../../src/cli.ts", import.meta.url).pathname;
const CONFIG_MODULE = new URL("../../src/config.ts", import.meta.url).pathname;

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  threadId: string | undefined;
  /** The child was killed because it ran past `timeoutMs`. */
  timedOut: boolean;
}

export interface CliOptions {
  /** Replace the model with a scripted model that replays these steps. */
  script?: Script;
  priceTable?: import("../../src/config.ts").Config["priceTable"];
  maxModelCalls?: number;
  /** Attempts for one model call. The default is 3. */
  modelAttempts?: number;
  /** Raw text for the script file, to test a file that cannot be parsed. */
  scriptText?: string;
  /** Seconds of the yield window. The default is 2. */
  yieldSeconds?: number;
  /** The sandbox lifetime in the configuration. The default is one hour. */
  lifetimeSeconds?: number;
  evalTimeoutSeconds?: number;
  /** Use the AIO image and turn on the desktop. The value is `sandbox.desktop`. */
  desktop?: { maxScreenshots?: number };
  /** The `toolServers` of the configuration. Each `tokenEnv` must be set in `env`. */
  toolServers?: readonly Record<string, unknown>[];
  /** Kill the process after this many milliseconds, so that a hang fails the test at once. */
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface RunningCli {
  child: ChildProcess;
  output(): string;
  result: Promise<CliResult>;
}

/** The backoff is short, so that a test of the retry is fast. */
const RETRY_BACKOFF_MS = 10;

function writeScriptedConfig(
  options: CliOptions & { script: Script },
  yieldSeconds: number,
  lifetimeSeconds: number,
  evalTimeoutSeconds: number,
): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
  writeFileSync(join(dir, "script.json"), options.scriptText ?? JSON.stringify(options.script));
  const configPath = join(dir, "harness.config.ts");
  writeFileSync(
    configPath,
    `import { defineConfig } from ${JSON.stringify(CONFIG_MODULE)};
export default defineConfig({
  model: { provider: "scripted", script: "script.json" },
  sandbox: ${JSON.stringify({
    ...(options.desktop
      ? {
          image: "minimal-harness-sandbox:latest",
          entrypoint: ["/opt/gem/run.sh"],
          desktop: options.desktop,
        }
      : { image: "ubuntu:24.04" }),
    lifetimeSeconds,
    yieldSeconds,
    requestTimeoutSeconds: 300,
  })},
  limits: { maxModelCalls: ${options.maxModelCalls ?? 200}, modelAttempts: ${options.modelAttempts ?? 3}, retryBackoffMs: ${RETRY_BACKOFF_MS}, evalTimeoutSeconds: ${evalTimeoutSeconds} },
  priceTable:${JSON.stringify(options.priceTable)},
  toolServers: ${JSON.stringify(options.toolServers ?? [])},
});
`,
  );
  return configPath;
}

/** Start the CLI as a child process against the services of the Compose file. */
export function startCli(args: string[], options: CliOptions = {}): RunningCli {
  const env: NodeJS.ProcessEnv = { ...process.env, ...serviceEnv };
  delete env.HARNESS_CONFIG;
  // The tests check the defaults of the harness, so the telemetry settings of .env do not apply.
  // A test sets the ones that it needs in `options.env`.
  for (const name of Object.keys(env)) if (name.startsWith("OTEL_")) delete env[name];
  Object.assign(env, options.env);
  if (options.script) {
    env.HARNESS_CONFIG = writeScriptedConfig(
      { ...options, script: options.script },
      options.yieldSeconds ?? 2,
      options.lifetimeSeconds ?? 3600,
      options.evalTimeoutSeconds ?? 60,
    );
  }

  const child = spawn(process.execPath, [CLI, ...args], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

  let timedOut = false;
  const killer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, options.timeoutMs);

  const result = new Promise<CliResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      clearTimeout(killer);
      const threadId = /^thread: (\S+)$/m.exec(stdout)?.[1];
      if (threadId) trackThread(threadId, env.DATABASE_URL ?? serviceEnv.DATABASE_URL);
      resolve({ stdout, stderr, exitCode, signal, threadId, timedOut });
    });
  });
  return { child, output: () => stdout, result };
}

export const runCli = (args: string[], options?: CliOptions): Promise<CliResult> =>
  startCli(args, options).result;
