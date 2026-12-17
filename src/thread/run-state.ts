import pg from "pg";
import { UsageError, type ThreadId } from "../types.ts";

/** The name that Postgres hashes into the advisory lock key of a thread. */
export const runLockName = (threadId: ThreadId): string => `minimal-harness:run:${threadId}`;

/**
 * Holds the run lock of one thread: a Postgres advisory lock on a connection of its own.
 * Postgres drops the lock when that connection ends, also when the process is killed. So a
 * crash leaves no lock behind, and no flag has to be cleaned up.
 */
export class RunLock {
  private readonly client: pg.Client;

  private constructor(client: pg.Client) {
    this.client = client;
  }

  /** The lock, or `undefined` when another process holds it. */
  static async tryAcquire(databaseUrl: string, threadId: ThreadId): Promise<RunLock | undefined> {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked",
        [runLockName(threadId)],
      );
      if (!rows[0]?.locked) {
        await client.end();
        return undefined;
      }
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    // Without the connection the lock is gone, and a second process could take the thread.
    // The run stops here, and the thread is interrupted, so the operator can resume it.
    client.on("error", (error) => {
      console.error(`error: the run lock was lost. ${error.message}`);
      process.exit(1);
    });
    return new RunLock(client);
  }

  async release(): Promise<void> {
    // Ending the connection drops the lock.
    await this.client.end().catch(() => undefined);
  }
}

/** What the harness can see of the graph state of a thread. */
export interface ThreadSnapshot {
  /**
   * The tasks of the step after the latest checkpoint. Empty when the last run reached its end.
   * A task that threw has an `error`. A task that finished before its checkpoint was saved has
   * a result, and the graph does not list it in `next`.
   */
  readonly tasks: readonly { readonly error?: unknown }[];
}

/**
 * A task is left, and no task threw. A run that fails or stops at the limit leaves a task too,
 * but that task has an error, and the process that ran it ended on its own terms. Only a
 * process that died leaves tasks with no error.
 */
const isInterrupted = ({ tasks }: ThreadSnapshot): boolean =>
  tasks.length > 0 && tasks.every((task) => task.error === undefined);

/**
 * The run state of a thread, from the run lock and the checkpoint. Nothing stores it, because
 * a process that dies cannot write a flag.
 *
 * `idle` and `interrupted` hold the run lock. The caller owns it, and releases it.
 */
export type ThreadRunState =
  | { readonly state: "running" }
  | { readonly state: "idle"; readonly lock: RunLock }
  | { readonly state: "interrupted"; readonly lock: RunLock };

export async function claimThread(
  databaseUrl: string,
  threadId: ThreadId,
  readSnapshot: () => Promise<ThreadSnapshot>,
): Promise<ThreadRunState> {
  const lock = await RunLock.tryAcquire(databaseUrl, threadId);
  if (lock === undefined) return { state: "running" };
  try {
    return { state: isInterrupted(await readSnapshot()) ? "interrupted" : "idle", lock };
  } catch (error) {
    await lock.release();
    throw error;
  }
}

export const busyError = (threadId: ThreadId): UsageError =>
  new UsageError(
    `Thread ${threadId} is in use. Another run, resume, export or end holds it. Try again when that process ends.`,
  );
