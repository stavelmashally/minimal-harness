import { ConnectionConfig, Sandbox } from "@alibaba-group/opensandbox";
import pg from "pg";

/** The endpoints of the Compose services, as the host sees them. */
export const serviceEnv = {
  DATABASE_URL:
    process.env.DATABASE_URL ??
    `postgres://harness:${process.env.POSTGRES_PASSWORD || "harness"}@localhost:25432/harness`,
  OPENSANDBOX_DOMAIN: process.env.OPENSANDBOX_DOMAIN ?? "localhost:28090",
  OPENSANDBOX_API_KEY: process.env.OPENSANDBOX_API_KEY || "local-dev-key",
};

const threads = new Set<string>();

export const trackThread = (threadId: string): void => {
  threads.add(threadId);
};

async function connectSandbox(threadId: string): Promise<Sandbox> {
  const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });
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
  for (const threadId of threads) {
    await (await connectSandbox(threadId)).kill().catch(() => undefined);
  }
  threads.clear();
}
