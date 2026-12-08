import pg from "pg";
import type { Config } from "./config.ts";

const CONNECT_TIMEOUT_MS = 5_000;

export type CheckResult = { ok: true } | { ok: false; problem: string; fix: string };

export interface Check {
  /** The name that the operator sees in the error. */
  readonly service: string;
  run(config: Config): Promise<CheckResult>;
}

export interface StartProblem {
  readonly service: string;
  readonly problem: string;
  readonly fix: string;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const postgres: Check = {
  service: "Postgres",
  async run(config) {
    const client = new pg.Client({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    try {
      await client.connect();
      await client.query("select 1");
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        problem: `Postgres is not reachable. ${reason(error)}`,
        fix: "Start the services with `docker compose up -d --wait`, or correct DATABASE_URL.",
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  },
};

const openSandbox: Check = {
  service: "OpenSandbox",
  async run(config) {
    const url = `http://${config.sandbox.domain}/health`;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`${url} answered with status ${response.status}.`);
      return { ok: true };
    } catch (error) {
      const cause = error instanceof Error && error.cause ? ` ${reason(error.cause)}` : "";
      return {
        ok: false,
        problem: `OpenSandbox is not reachable at ${config.sandbox.domain}. ${reason(error)}${cause}`,
        fix: "Start the services with `docker compose up -d --wait`, or correct OPENSANDBOX_DOMAIN.",
      };
    }
  },
};

const modelKey: Check = {
  service: "Model key",
  async run(config) {
    if (config.model.provider !== "anthropic" || config.model.apiKey) return { ok: true };
    return {
      ok: false,
      problem: "ANTHROPIC_API_KEY is not set.",
      fix: "Set it in .env, or set HARNESS_CONFIG to a config that uses a scripted model.",
    };
  },
};

/**
 * The checks of each command. `end` talks to Postgres and OpenSandbox, and never to the
 * model, so a missing model key must not stop an operator from ending a thread.
 */
const CHECKS_BY_COMMAND = {
  run: [postgres, openSandbox, modelKey],
  end: [postgres, openSandbox],
} as const satisfies Record<string, readonly Check[]>;

export const checksFor = (command: keyof typeof CHECKS_BY_COMMAND): readonly Check[] =>
  CHECKS_BY_COMMAND[command];

/** Run the checks. Return the problems, all at once, so the operator fixes them in one pass. */
export async function runStartChecks(
  config: Config,
  checks: readonly Check[],
): Promise<StartProblem[]> {
  const results = await Promise.all(checks.map((check) => check.run(config)));
  return checks.flatMap((check, i) => {
    const result = results[i]!;
    return result.ok ? [] : [{ service: check.service, problem: result.problem, fix: result.fix }];
  });
}
