import http from "node:http";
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

/** The text of an error. Node gives a refused connection to `localhost` as an `AggregateError` with no message. */
const reason = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const parts =
    error.message === "" && error instanceof AggregateError
      ? error.errors.map((inner) => (inner instanceof Error ? inner.message : String(inner)))
      : [error.message];
  const text = [...new Set(parts.filter((part) => part !== ""))].join("; ");
  return text || (error as { code?: string }).code || error.name;
};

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
        problem: `Postgres is not reachable. ${reason(error)}.`,
        fix: "Start the services with `docker compose up -d --wait`, or correct DATABASE_URL.",
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  },
};

/**
 * One GET with `node:http`. When the time is up, `destroy` ends the socket at once, also while
 * it still connects. The `fetch` of Node leaves a pending connect open for its own 10 s limit
 * after an abort, and that keeps the process alive after the error is printed.
 */
function get(
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        if (body.length < 1000) body += chunk;
      });
      response.on("end", () => {
        clearTimeout(timer);
        resolve({ status: response.statusCode ?? 0, body });
      });
      response.on("error", reject);
    });
    const timer = setTimeout(
      () => request.destroy(new Error(`No answer after ${timeoutMs / 1000} seconds`)),
      timeoutMs,
    );
    request.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const openSandbox: Check = {
  service: "OpenSandbox",
  async run(config) {
    // The health endpoint needs no key, so it cannot show a wrong key. Listing needs the key.
    const url = new URL(`http://${config.sandbox.domain}/v1/sandboxes?pageSize=1`);
    try {
      const { status, body } = await get(
        url,
        { "OPEN-SANDBOX-API-KEY": config.sandbox.apiKey },
        CONNECT_TIMEOUT_MS,
      );
      if (status === 401 || status === 403) {
        return {
          ok: false,
          problem: `OpenSandbox at ${config.sandbox.domain} refused OPENSANDBOX_API_KEY (status ${status}).`,
          fix: "Set OPENSANDBOX_API_KEY in .env to the key that the OpenSandbox server uses.",
        };
      }
      if (status < 200 || status >= 300) {
        throw new Error(`${url.origin} answered with status ${status}. ${body.slice(0, 200)}`);
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        problem: `OpenSandbox is not reachable at ${config.sandbox.domain}. ${reason(error)}.`,
        fix: "Start the services with `docker compose up -d --wait`, or correct OPENSANDBOX_DOMAIN.",
      };
    }
  },
};

const modelKey: Check = {
  service: "Model key",
  async run(config) {
    if (config.model.provider !== "openrouter" || config.model.apiKey) return { ok: true };
    return {
      ok: false,
      problem: "OPENROUTER_API_KEY is not set.",
      fix: "Set it in .env, or set HARNESS_CONFIG to a config that uses a scripted model.",
    };
  },
};

/**
 * The checks of each command. `end` talks to Postgres and OpenSandbox, and never to the
 * model, so a missing model key must not stop an operator from ending a thread.
 */
const RUN_CHECKS = [postgres, openSandbox, modelKey] as const;

const CHECKS_BY_COMMAND = {
  run: RUN_CHECKS,
  resume: RUN_CHECKS,
  export: [postgres],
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
