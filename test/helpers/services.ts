import { ConnectionConfig, Sandbox } from "@alibaba-group/opensandbox";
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

/** The threads that this test run started, each with the database that holds its sandbox ID. */
const threads = new Map<string, string>();

export const trackThread = (threadId: string, databaseUrl: string): void => {
  threads.set(threadId, databaseUrl);
};

async function connectSandbox(
  threadId: string,
  databaseUrl: string = serviceEnv.DATABASE_URL,
): Promise<Sandbox> {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const { rows } = await pool.query<{ sandbox_id: string }>(
      "select sandbox_id from thread_sandboxes where thread_id = $1",
      [threadId],
    );
    if (rows[0] === undefined) throw new Error(`No sandbox is bound to thread ${threadId}`);
    return await Sandbox.connect({
      sandboxId: rows[0].sandbox_id,
      connectionConfig: new ConnectionConfig({
        domain: serviceEnv.OPENSANDBOX_DOMAIN,
        apiKey: serviceEnv.OPENSANDBOX_API_KEY,
        useServerProxy: true,
      }),
    });
  } finally {
    await pool.end();
  }
}

export async function readSandboxFile(threadId: string, path: string): Promise<string> {
  return (await connectSandbox(threadId)).files.readFile(path);
}

/** Destroy the sandboxes of the threads that this test run started. */
export async function destroyTrackedSandboxes(): Promise<void> {
  for (const [threadId, databaseUrl] of threads) {
    await (await connectSandbox(threadId, databaseUrl)).kill().catch(() => undefined);
  }
  threads.clear();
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
