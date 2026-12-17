import { transaction, type Recorder } from "../trajectory/store.ts";
import type pg from "pg";

/**
 * `started`: written before the request goes out. A row that stays `started` is a call that
 * was in flight when the harness stopped.
 * `succeeded`: the tool server answered with a result.
 * `failed`: the tool server answered with an error: a JSON-RPC error or `isError: true`.
 * `unknown`: any other end after the request went out: the eval time limit, the call
 * timeout, a lost connection, a malformed result or a response over the size limit.
 * A call with no row did not go out (not permitted, bad arguments, server down). A row that is
 * `started` or `unknown` may have reached the server; the eval time limit can stop a call just
 * after its row is written and before the send.
 */
export type CallState = "started" | CallEnd;

export type CallEnd = "succeeded" | "failed" | "unknown";

export interface CallStart {
  readonly callId: string;
  readonly threadId: string;
  /** The tool call ID of the `eval` call that made the gateway call. */
  readonly toolCallId: string;
  readonly server: string;
  readonly tool: string;
}

/** A call record as the interrupted error of its `eval` call shows it. */
export interface RecordedCall {
  readonly server: string;
  readonly tool: string;
  readonly state: CallState;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
}

/**
 * One row for each gateway tool call that may have reached its tool server, in a table that
 * the tool gateway owns. A row holds no arguments, no result and no credential. Each row that
 * is not `succeeded` or `failed` is a call that may have had an effect (ADR 0004).
 */
export class CallRecords {
  private readonly pool: pg.Pool;

  private readonly recorder?: Recorder;
  constructor(pool: pg.Pool, recorder?: Recorder) {
    this.recorder = recorder;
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
        state text not null check (state in ('started', 'succeeded', 'failed', 'unknown'))
      )`);
    // A table from before the state `unknown` keeps its old CHECK through `if not exists`.
    // Each CHECK on `state` without `unknown` goes, whatever its name.
    await this.pool.query(`
      do $$
      declare old record;
      begin
        for old in
          select conname from pg_constraint
          where conrelid = 'gateway_calls'::regclass and contype = 'c'
            and conkey = array[(select attnum from pg_attribute
              where attrelid = 'gateway_calls'::regclass and attname = 'state')]
            and pg_get_constraintdef(oid) not like '%unknown%'
        loop
          execute format('alter table gateway_calls drop constraint %I', old.conname);
        end loop;
        if not exists (
          select from pg_constraint
          where conrelid = 'gateway_calls'::regclass and contype = 'c'
            and pg_get_constraintdef(oid) like '%unknown%'
        ) then
          alter table gateway_calls add constraint gateway_calls_state_check
            check (state in ('started', 'succeeded', 'failed', 'unknown'));
        end if;
      end $$`);
    await this.pool.query(
      "create index if not exists gateway_calls_by_eval on gateway_calls (thread_id, tool_call_id)",
    );
  }

  async start(call: CallStart): Promise<void> {
    await this.pool.query(
      `insert into gateway_calls (call_id, thread_id, tool_call_id, server, tool, state)
       values ($1, $2, $3, $4, $5, 'started')`,
      [call.callId, call.threadId, call.toolCallId, call.server, call.tool],
    );
  }

  /** The call records of one `eval` call, in start order. */
  async ofEvalCall(threadId: string, toolCallId: string): Promise<RecordedCall[]> {
    const { rows } = await this.pool.query<RecordedCall>(
      `select server, tool, state, started_at as "startedAt", ended_at as "endedAt"
       from gateway_calls where thread_id = $1 and tool_call_id = $2
       order by started_at, call_id`,
      [threadId, toolCallId],
    );
    return rows;
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.pool.query("delete from gateway_calls where thread_id = $1", [threadId]);
  }

  async end(
    callId: string,
    state: CallEnd,
    detail?: { started: Date; args: unknown; result?: unknown; error?: string },
  ): Promise<void> {
    const ended = new Date();
    try {
      await transaction(this.pool, async (client) => {
        const { rows } = await client.query<{ server: string; tool: string; tool_call_id: string }>(
          "update gateway_calls set state = $2, ended_at = now() where call_id = $1 returning server,tool,tool_call_id",
          [callId, state],
        );
        if (!this.recorder || !detail) return;
        const { server, tool, tool_call_id } = rows[0]!;
        await this.recorder.write(
          {
            kind: "gateway_call",
            source: "environment",
            payload: {
              call_id: callId,
              server,
              tool,
              arguments: detail.args,
              state,
              result: detail.result,
              error: detail.error,
            },
          },
          detail.started,
          ended,
          { client, toolCallId: tool_call_id },
        );
      });
    } catch (cause) {
      this.recorder?.abort.abort(
        new Error("Cannot write the gateway call to the trajectory.", { cause }),
      );
      throw cause;
    }
  }
}
