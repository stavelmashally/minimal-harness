import type { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { CallRecords } from "./call-records.ts";
import { IntentRecords } from "./interruption-guard.ts";
import { UsageError, type ThreadId } from "./types.ts";

export interface ThreadRecord {
  readonly id: ThreadId;
  readonly sandboxId: string;
  readonly ended: boolean;
}

/** The thread records. One thread owns one sandbox at a time. */
export class ThreadStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async setup(): Promise<void> {
    await this.pool.query(`
      create table if not exists thread_sandboxes (
        thread_id text primary key,
        sandbox_id text not null,
        created_at timestamptz not null default now()
      )`);
    await this.pool.query(
      "alter table thread_sandboxes add column if not exists ended_at timestamptz",
    );
  }

  async bind(threadId: ThreadId, sandboxId: string): Promise<void> {
    await this.pool.query("insert into thread_sandboxes (thread_id, sandbox_id) values ($1, $2)", [
      threadId,
      sandboxId,
    ]);
  }

  async rebind(threadId: ThreadId, sandboxId: string): Promise<void> {
    await this.pool.query("update thread_sandboxes set sandbox_id = $2 where thread_id = $1", [
      threadId,
      sandboxId,
    ]);
  }

  async markEnded(threadId: ThreadId): Promise<void> {
    await this.pool.query(
      "update thread_sandboxes set ended_at = coalesce(ended_at, now()) where thread_id = $1",
      [threadId],
    );
  }

  async find(threadId: ThreadId): Promise<ThreadRecord | undefined> {
    const { rows } = await this.pool.query<{ sandbox_id: string; ended: boolean }>(
      "select sandbox_id, ended_at is not null as ended from thread_sandboxes where thread_id = $1",
      [threadId],
    );
    const row = rows[0];
    return row && { id: threadId, sandboxId: row.sandbox_id, ended: row.ended };
  }

  /** The record of a thread that an operator can continue. */
  async findOpen(threadId: ThreadId): Promise<ThreadRecord> {
    const thread = await this.find(threadId);
    if (thread === undefined) throw new UsageError(`Thread ${threadId} does not exist.`);
    if (thread.ended) throw new UsageError(`Thread ${threadId} has ended.`);
    return thread;
  }
}

/** An arbitrary key. All processes that set up the schema take this one lock. */
const SCHEMA_LOCK_KEY = 7_283_419;

/** Create the tables. Processes that start together take turns, so a fresh database is safe. */
export async function setupSchema(pool: pg.Pool, checkpointer: PostgresSaver): Promise<void> {
  const lock = await pool.connect();
  try {
    await lock.query("select pg_advisory_lock($1)", [SCHEMA_LOCK_KEY]);
    await checkpointer.setup();
    await new ThreadStore(pool).setup();
    await new CallRecords(pool).setup();
    await new IntentRecords(pool).setup();
  } finally {
    // Closing the connection also drops the lock, so a failed unlock is harmless.
    lock.release(true);
  }
}
