import type { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { setupTrajectory } from "../trajectory/store.ts";
import pg from "pg";
import { CallRecords } from "../tool-gateway/call-records.ts";
import { IntentRecords } from "./interruption-guard.ts";
import type { RunSpanRef } from "../telemetry.ts";
import { UsageError, type ThreadId } from "../types.ts";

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
    await this.pool.query(`
      create table if not exists run_spans (
        thread_id text primary key,
        trace_id text,
        span_id text
      )`);
  }

  /** The run span of the latest run of a thread. `undefined` when that run sent no trace. */
  async lastRunSpan(threadId: ThreadId): Promise<RunSpanRef | undefined> {
    const { rows } = await this.pool.query<{ trace_id: string | null; span_id: string | null }>(
      "select trace_id, span_id from run_spans where thread_id = $1",
      [threadId],
    );
    const row = rows[0];
    return row?.trace_id && row.span_id
      ? { traceId: row.trace_id, spanId: row.span_id }
      : undefined;
  }

  /**
   * Keep the run span of a run that starts, so that a resume after a crash can link to it. Each
   * run writes it, also with no trace, so that a resume never links to an older run.
   */
  async recordRunSpan(threadId: ThreadId, span: RunSpanRef | undefined): Promise<void> {
    await this.pool.query(
      `insert into run_spans (thread_id, trace_id, span_id) values ($1, $2, $3)
       on conflict (thread_id) do update set trace_id = $2, span_id = $3`,
      [threadId, span?.traceId ?? null, span?.spanId ?? null],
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
    await setupTrajectory(pool);
    await new CallRecords(pool).setup();
    await new IntentRecords(pool).setup();
  } finally {
    // Closing the connection also drops the lock, so a failed unlock is harmless.
    lock.release(true);
  }
}
