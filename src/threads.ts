import pg from "pg";
import type { ThreadId } from "./types.ts";

/** The thread-to-sandbox mapping. One thread owns one sandbox. */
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
  }

  async bind(threadId: ThreadId, sandboxId: string): Promise<void> {
    await this.pool.query("insert into thread_sandboxes (thread_id, sandbox_id) values ($1, $2)", [
      threadId,
      sandboxId,
    ]);
  }
}
