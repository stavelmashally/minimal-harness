import type { Config } from "../config.ts";
import { Content, inlineContent } from "./content.ts";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Event, EventData } from "./events.ts";

export async function setupTrajectory(pool: pg.Pool) {
  await pool.query(`
    create table if not exists trajectory_blobs (sha256 text primary key,bytes bytea not null,media_type text not null);
    create table if not exists trajectory_events (
      event_id bigint generated always as identity primary key,
      thread_id text not null,
      run_id uuid,
      kind text not null,
      source text not null check (source in ('user','agent','environment','harness')),
      tool_call_id text,
      started_at timestamptz not null,
      ended_at timestamptz,
      payload jsonb not null
    );
    create index if not exists trajectory_thread on trajectory_events(thread_id,event_id)`);
}

export async function readEvents(pool: pg.Pool, threadId: string): Promise<Event[]> {
  const { rows } = await pool.query<Event>(
    "select * from trajectory_events where thread_id=$1 order by event_id",
    [threadId],
  );
  await inlineContent(pool, rows);
  return rows;
}

export async function transaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export class Recorder {
  readonly runId = randomUUID();
  readonly abort = new AbortController();
  readonly pool: pg.Pool;
  readonly threadId: string;

  private readonly content: Content;
  private previous?: string[];
  constructor(pool: pg.Pool, threadId: string, config: Config) {
    this.content = new Content(config);
    this.pool = pool;
    this.threadId = threadId;
  }

  async hasHistory() {
    const { rowCount } = await this.pool.query(
      "select 1 from trajectory_events where thread_id=$1 limit 1",
      [this.threadId],
    );
    return rowCount === 1;
  }

  private async compareInput(refs: string[], started: Date) {
    if (!this.previous) {
      const { rows } = await this.pool.query<{ refs: string[] }>(
        "select payload->'input_refs' as refs from trajectory_events where thread_id=$1 and kind='model_call' order by event_id desc limit 1",
        [this.threadId],
      );
      this.previous = rows[0]?.refs ?? [];
    }
    const old = this.previous;
    if (!old.every((hash, i) => refs[i] === hash)) {
      const before = new Set(old),
        after = new Set(refs);
      await this.write(
        {
          kind: "compaction",
          source: "harness",
          payload: {
            removed_refs: old.filter((h) => !after.has(h)),
            added_refs: refs.filter((h) => !before.has(h)),
          },
        },
        started,
      );
    }
    this.previous = refs;
  }

  async write(
    event: EventData,
    started = new Date(),
    ended?: Date,
    options: { client?: pg.PoolClient; toolCallId?: string; runId?: string } = {},
  ) {
    try {
      const db = options.client ?? this.pool;
      const { json, inputRefs } = await this.content.encode(db, event);
      if (inputRefs) await this.compareInput(inputRefs, started);
      await db.query(
        `insert into trajectory_events
        (thread_id,run_id,kind,source,started_at,ended_at,payload,tool_call_id)
        values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          this.threadId,
          event.kind === "thread_started" ? null : (options.runId ?? this.runId),
          event.kind,
          event.source,
          started,
          ended,
          json,
          options.toolCallId && this.content.redact(options.toolCallId),
        ],
      );
    } catch (cause) {
      const error = new Error(`Cannot write the trajectory event ${event.kind}. ${String(cause)}`, {
        cause,
      });
      this.abort.abort(error);
      throw error;
    }
  }
}
