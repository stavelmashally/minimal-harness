import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { setupSchema } from "../src/threads.ts";
import { runCli } from "./helpers/cli.ts";
import { createFreshDatabase, destroyTrackedSandboxes, withCleanup } from "./helpers/services.ts";
import { exported } from "./helpers/trajectory.ts";

after(destroyTrackedSandboxes);

test("export keeps each attempt, the task and the run times", async () => {
  const result = await runCli(["run", "answer", "--task", "one"], {
    script: [{ text: "ok", failTimes: 1 }],
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const id = result.threadId!;
  const { events, summary, read } = await exported(id);
  assert.deepEqual(
    events.map((e) => e.kind),
    [
      "thread_started",
      "run_started",
      "sandbox_setup",
      "user_message",
      "model_call",
      "model_call",
      "final_answer",
      "run_ended",
    ],
  );
  assert.deepEqual(
    events.filter((e) => e.kind === "model_call").map((e) => [e.payload.attempt, e.payload.status]),
    [
      [1, "error"],
      [2, "ok"],
    ],
  );
  assert.equal(summary.task_id, "one");
  assert.equal(summary.counts.failed_model_calls, 1);
  assert.equal(summary.tokens.input, 10);
  assert.ok(Object.values(summary.latency_ms).every((t) => t >= 0));
  assert.ok(summary.latency_ms.working <= summary.latency_ms.wall);
  const again = await exported(id);
  for (const file of ["events.jsonl", "summary.json"]) assert.equal(again.read(file), read(file));
  assert.equal((await runCli(["run", "again", "--task", "two", "--thread", id])).exitCode, 2);
});

test("a failed model event write stops the run", async () => {
  const db = await createFreshDatabase();
  const pool = new pg.Pool({ connectionString: db.url });
  await withCleanup(
    async () => {
      await setupSchema(pool, new PostgresSaver(pool));
      await pool.query(
        "alter table trajectory_events add constraint reject_model check (kind <> 'model_call')",
      );
      const result = await runCli(["run", "answer"], {
        script: [{ text: "ok" }],
        env: { DATABASE_URL: db.url },
      });
      assert.equal(result.exitCode, 1, result.stderr);
      assert.match(result.stdout, /state: failed/);
      assert.match(result.stderr, /Cannot write the trajectory event model_call/);
    },
    destroyTrackedSandboxes,
    () => pool.end(),
    db.drop,
  );
});

test("actions and observations share tool call IDs", async () => {
  const run = await runCli(["run", "work"], {
    script: [
      { toolCalls: [{ name: "execute", args: { command: "printf result; exit 7" } }] },
      { toolCalls: [{ name: "eval", args: { code: "2+3" } }] },
      { text: "end" },
    ],
  });
  assert.equal(run.exitCode, 0, run.stderr);
  const { events, summary } = await exported(run.threadId!);
  const calls = events.filter((e) => e.tool_call_id);
  assert.deepEqual(
    calls.map((e) => [e.kind, e.tool_call_id]),
    [
      ["action", "call_0_0"],
      ["observation", "call_0_0"],
      ["action", "call_1_0"],
      ["observation", "call_1_0"],
    ],
  );
  assert.deepEqual(
    calls
      .filter((e) => e.kind === "observation")
      .map((e) => [e.payload.output, e.payload.exit_code]),
    [
      ["result", 7],
      ["5", null],
    ],
  );
  assert.equal(summary.counts.execute, 1);
  assert.equal(summary.counts.eval, 1);
});
