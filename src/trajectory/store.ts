import { randomUUID, createHash } from "node:crypto";
import type pg from "pg";
import type { Event, EventData } from "./events.ts";

export async function setupTrajectory(pool: pg.Pool) {
  await pool.query(`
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

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

export async function readEvents(pool: pg.Pool, threadId: string): Promise<Event[]> {
  const { rows } = await pool.query<Event>(
    "select * from trajectory_events where thread_id=$1 order by event_id",
    [threadId],
  );
  return rows;
}

export class Recorder {
  readonly runId = randomUUID();
  readonly abort = new AbortController();
  readonly pool: pg.Pool;
  readonly threadId: string;

  constructor(pool: pg.Pool, threadId: string) {
    this.pool = pool;
    this.threadId = threadId;
  }

  async write(event: EventData, started = new Date(), ended?: Date) {
    try {
      await this.pool.query(
        `insert into trajectory_events
        (thread_id,run_id,kind,source,started_at,ended_at,payload)
        values ($1,$2,$3,$4,$5,$6,$7)`,
        [
          this.threadId,
          event.kind === "thread_started" ? null : this.runId,
          event.kind,
          event.source,
          started,
          ended,
          event.payload,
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
