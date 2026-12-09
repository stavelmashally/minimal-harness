import { ConnectionConfig, Sandbox, SandboxException } from "@alibaba-group/opensandbox";
import { randomUUID } from "node:crypto";
import pg from "pg";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run scripts/setup.sh to create .env.`);
  return value;
};

/** The endpoints of the Compose services, as the host sees them. The secrets come from .env. */
export const serviceEnv = {
  DATABASE_URL: `postgres://harness:${required("POSTGRES_PASSWORD")}@localhost:25432/harness`,
  OPENSANDBOX_DOMAIN: "localhost:28090",
  OPENSANDBOX_API_KEY: required("OPENSANDBOX_API_KEY"),
};

const sandboxConnection = new ConnectionConfig({
  domain: serviceEnv.OPENSANDBOX_DOMAIN,
  apiKey: serviceEnv.OPENSANDBOX_API_KEY,
  useServerProxy: true,
});

/** The threads that this test run started, each with the database that holds its sandbox ID. */
const threads = new Map<string, string>();

export const trackThread = (threadId: string, databaseUrl: string): void => {
  threads.set(threadId, databaseUrl);
};

/** The sandbox ID of a thread as the database records it, or `undefined` before the run bound one. */
async function findSandboxId(threadId: string, databaseUrl: string): Promise<string | undefined> {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const { rows } = await pool.query<{ sandbox_id: string }>(
      "select sandbox_id from thread_sandboxes where thread_id = $1",
      [threadId],
    );
    return rows[0]?.sandbox_id;
  } finally {
    await pool.end();
  }
}

/** The sandbox ID of a thread, as the database records it. */
export async function sandboxIdOf(
  threadId: string,
  databaseUrl: string = serviceEnv.DATABASE_URL,
): Promise<string> {
  const sandboxId = await findSandboxId(threadId, databaseUrl);
  if (sandboxId === undefined) throw new Error(`No sandbox is bound to thread ${threadId}`);
  return sandboxId;
}

const isSandboxNotFound = (error: unknown): boolean =>
  error instanceof SandboxException && (error.error.code?.endsWith("SANDBOX_NOT_FOUND") ?? false);

async function connectSandbox(
  threadId: string,
  databaseUrl: string = serviceEnv.DATABASE_URL,
): Promise<Sandbox> {
  return Sandbox.connect({
    sandboxId: await sandboxIdOf(threadId, databaseUrl),
    connectionConfig: sandboxConnection,
  });
}

export async function readSandboxFile(threadId: string, path: string): Promise<string> {
  return (await connectSandbox(threadId)).files.readFile(path);
}

/** Destroy the sandbox of a thread, as if it expired or crashed. */
export async function destroySandboxOf(threadId: string): Promise<void> {
  await (await connectSandbox(threadId)).kill();
}

/** True when OpenSandbox no longer knows the sandbox. */
export async function sandboxIsGone(sandboxId: string): Promise<boolean> {
  try {
    await Sandbox.connect({ sandboxId, connectionConfig: sandboxConnection });
    return false;
  } catch (error) {
    if (isSandboxNotFound(error)) return true;
    throw error;
  }
}

/** The time at which OpenSandbox expires the sandbox of a thread. */
export async function sandboxExpiryOf(threadId: string): Promise<Date> {
  const info = await (await connectSandbox(threadId)).getInfo();
  if (!info.expiresAt) throw new Error(`The sandbox of thread ${threadId} has no expiry`);
  return new Date(info.expiresAt);
}

/**
 * Destroy the sandboxes of the threads that this test run started. A sandbox that is
 * already gone, or a thread that never bound one, is fine. Any other error does not stop
 * the loop, so the later sandboxes are still destroyed. Then the first such error is thrown.
 */
export async function destroyTrackedSandboxes(): Promise<void> {
  const failures: unknown[] = [];
  for (const [threadId, databaseUrl] of threads) {
    try {
      const sandboxId = await findSandboxId(threadId, databaseUrl);
      if (sandboxId === undefined) continue;
      await (await Sandbox.connect({ sandboxId, connectionConfig: sandboxConnection })).kill();
    } catch (error) {
      if (!isSandboxNotFound(error)) failures.push(error);
    }
  }
  threads.clear();
  if (failures.length > 0) {
    throw new Error(
      `Cleanup left ${failures.length} sandbox(es) alive. First error: ${String(failures[0])}`,
      { cause: failures[0] },
    );
  }
}

/**
 * Run a test body, then every cleanup step, even when one fails. The error of the body wins,
 * so a failed cleanup never hides the failed assertion. With a passing body, the first
 * cleanup error is thrown.
 */
export async function withCleanup(
  body: () => Promise<void>,
  ...cleanups: Array<() => Promise<void>>
): Promise<void> {
  let bodyError: { error: unknown } | undefined;
  try {
    await body();
  } catch (error) {
    bodyError = { error };
  }
  let firstCleanupError: { error: unknown } | undefined;
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      firstCleanupError ??= { error };
      if (bodyError) console.error("Cleanup failed after the test failed:", error);
    }
  }
  const failure = bodyError ?? firstCleanupError;
  if (failure) throw failure.error;
}

/** Make an empty database in the Compose Postgres. Return its URL and a function that drops it. */
export async function createFreshDatabase(): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `fresh_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(serviceEnv.DATABASE_URL);
  url.pathname = `/${name}`;
  return {
    url: url.href,
    async drop() {
      const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });
      try {
        await pool.query(`drop database if exists ${name} with (force)`);
      } finally {
        await pool.end();
      }
    },
  };
}

/** Run a command in the sandbox of a thread, after the run ended, and return its output. */
export async function commandInSandbox(threadId: string, command: string): Promise<string> {
  const sandbox = await connectSandbox(threadId);
  const run = await sandbox.commands.run(command);
  return run.logs.stdout.map((message) => message.text).join("");
}
