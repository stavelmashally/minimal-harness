import type pg from "pg";

export type CallState = "started" | "succeeded" | "failed";

export interface CallStart {
  readonly callId: string;
  readonly threadId: string;
  /** The tool call ID of the `eval` call that made the gateway call. */
  readonly toolCallId: string;
  readonly server: string;
  readonly tool: string;
}

/**
 * One row for each gateway tool call, in a table that the tool gateway owns. A row holds no
 * arguments, no result and no credential. `started` is written before the request goes out,
 * so a row that stays `started` is a call that may have had an effect (ADR 0004).
 */
export class CallRecords {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async setup(): Promise<void> {
    await this.pool.query(`
      create table if not exists gateway_calls (
        call_id uuid primary key,
        thread_id text not null,
        tool_call_id text not null,
        server text not null,
        tool text not null,
        started_at timestamptz not null default now(),
        ended_at timestamptz,
        state text not null check (state in ('started', 'succeeded', 'failed'))
      )`);
    await this.pool.query(
      "create index if not exists gateway_calls_by_eval on gateway_calls (thread_id, tool_call_id)",
    );
  }

  async start(call: CallStart): Promise<void> {
    await this.insert(call, "started");
  }

  /** A call that was refused before any request went out. It starts and ends at once. */
  async refuse(call: CallStart): Promise<void> {
    await this.insert(call, "failed");
  }

  async end(callId: string, state: Exclude<CallState, "started">): Promise<void> {
    await this.pool.query(
      "update gateway_calls set state = $2, ended_at = now() where call_id = $1",
      [callId, state],
    );
  }

  private async insert(call: CallStart, state: CallState): Promise<void> {
    await this.pool.query(
      `insert into gateway_calls (call_id, thread_id, tool_call_id, server, tool, state, ended_at)
       values ($1, $2, $3, $4, $5, $6::text, case when $6::text = 'started' then null else now() end)`,
      [call.callId, call.threadId, call.toolCallId, call.server, call.tool, state],
    );
  }
}
