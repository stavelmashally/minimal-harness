import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { startSandboxProxy } from "./helpers/sandbox-proxy.ts";
import { dirname, join } from "node:path";
import { startTestToolServer } from "./helpers/mcp-server.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { setupSchema } from "../src/thread/threads.ts";
import { runCli } from "./helpers/cli.ts";
import { createFreshDatabase, destroyTrackedSandboxes, withCleanup } from "./helpers/services.ts";
import { exported } from "./helpers/trajectory.ts";

afterEach(destroyTrackedSandboxes);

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
      "user_message",
      "sandbox_setup",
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
  for (const file of ["events.jsonl", "summary.json", "trajectory.json", "final/files.tsv"])
    assert.equal(again.read(file), read(file));
  assert.equal((await runCli(["run", "again", "--task", "two", "--thread", id])).exitCode, 2);
});

test("the prompt survives a failure to create the sandbox", async () => {
  const proxy = await startSandboxProxy();
  try {
    void proxy.fail((r) => r.method === "POST" && r.path === "/v1/sandboxes");
    const result = await runCli(["run", "save this prompt"], {
      script: [{ text: "unused" }],
      env: proxy.env,
    });
    assert.equal(result.exitCode, 1, result.stderr);
    const out = mkdtempSync(join(tmpdir(), "failed-setup-"));
    const id = result.threadId!;
    const missing = await runCli(["export", id, "--out", out]);
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /final\/MISSING/);
    const doc = JSON.parse(readFileSync(join(out, id, "trajectory.json"), "utf8"));
    assert.equal(doc.steps[0].message, "save this prompt");
    assert.equal(doc.final_metrics.extra.last_outcome, "failed");
  } finally {
    await proxy.close();
  }
});

for (const kind of ["run_started", "model_call", "action", "observation", "gateway_call"]) {
  test(`a failed ${kind} write stops the run`, async () => {
    const token = "trajectory-test-credential";
    const db = await createFreshDatabase();
    const pool = new pg.Pool({ connectionString: db.url });
    const server = await startTestToolServer({ token, name: "docs" });
    await withCleanup(
      async () => {
        await setupSchema(pool, new PostgresSaver(pool));
        await pool.query(
          `alter table trajectory_events add constraint reject_event check (kind <> '${kind}')`,
        );
        const result = await runCli(["run", "answer"], {
          script: [
            {
              toolCalls: [{ name: "eval", args: { code: 'await tools.docs.echo({text:"once"})' } }],
            },
            { text: "unexpected continuation" },
          ],
          toolServers: [
            {
              name: "docs",
              url: server.url,
              tools: ["echo"],
              tokenEnv: "TEST_TOKEN",
              description: "Docs",
            },
          ],
          env: { DATABASE_URL: db.url, TEST_TOKEN: token },
        });
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stdout, /state: failed/);
        assert.doesNotMatch(result.stdout, /unexpected continuation/);
        assert.match(result.stderr, new RegExp(`Cannot write the trajectory event ${kind}`));
        assert.equal(
          server.toolCalls().length,
          ["observation", "gateway_call"].includes(kind) ? 1 : 0,
        );
        if (kind === "run_started") {
          const out = mkdtempSync(join(tmpdir(), "partial-"));
          const id = result.threadId!;
          const missing = await runCli(["export", id, "--out", out], {
            env: { DATABASE_URL: db.url },
          });
          assert.equal(missing.exitCode, 1);
          assert.match(missing.stderr, /final\/MISSING/);
          const doc = JSON.parse(readFileSync(join(out, id, "trajectory.json"), "utf8"));
          assert.equal(doc.agent.version, "unknown");
          assert.equal(doc.final_metrics.extra.runs, 0);
        }
      },
      () => server.close(),
      destroyTrackedSandboxes,
      () => pool.end(),
      db.drop,
    );
  });
}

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

test("parallel gateway calls belong to their eval and share elapsed time", async () => {
  const token = "trajectory-test-credential";
  const server = await startTestToolServer({ token, name: "docs" });
  try {
    const result = await runCli(["run", "work"], {
      script: [
        {
          toolCalls: [
            {
              name: "eval",
              args: { code: 'await Promise.all(["a","b"].map(text=>tools.docs.echo({text})))' },
            },
          ],
        },
        { text: "done" },
      ],
      toolServers: [
        {
          name: "docs",
          url: server.url,
          tools: ["echo"],
          tokenEnv: "TEST_TOKEN",
          description: "Docs",
        },
      ],
      env: { TEST_TOKEN: token },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const { events, summary, atif } = await exported(result.threadId!);
    assert.equal(atif.steps[1].extra.gateway_calls.length, 2);
    assert.equal(atif.steps[1].observation.results[0].source_call_id, "call_0_0");
    const calls = events.filter((e) => e.kind === "gateway_call");
    assert.equal(server.toolCalls().length, 2);
    assert.equal(summary.counts.gateway_calls, 2);
    assert.deepEqual(calls.map((e) => e.payload.result).sort(), ["echo: a", "echo: b"]);
    for (const e of calls) {
      assert.equal(e.tool_call_id, "call_0_0");
      assert.deepEqual(e.payload.arguments, { text: String(e.payload.result).slice(-1) });
    }
    assert.ok(summary.latency_ms.gateway <= summary.latency_ms.eval);
  } finally {
    await server.close();
  }
});

test("export restores the prompt, tool definitions and one MiB of output", async () => {
  const run = await runCli(["run", "read"], {
    script: [
      {
        toolCalls: [
          { name: "execute", args: { command: "head -c 1048576 /dev/zero | tr '\\0' x" } },
        ],
      },
      { text: "done" },
    ],
  });
  assert.equal(run.exitCode, 0, run.stderr);
  const { events, summary } = await exported(run.threadId!);
  const start = events.find((e) => e.kind === "run_started")!.payload;
  assert.equal(start.tool_definitions.length, 2);
  assert.match(start.package_versions.pg!, /^\d+\.\d+\.\d+$/);
  assert.equal(start.package_versions.deepagents, "1.17.1");
  assert.equal(start.sandbox_image, "ubuntu:24.04");
  assert.match(start.config_hash, /^[a-f0-9]{64}$/);
  const calls = events.filter((e) => e.kind === "model_call");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.payload.input.length, call.payload.input_refs?.length);
    assert.ok(JSON.stringify(call.payload.input[0]).includes("You work on a computer"));
  }
  assert.match(JSON.stringify(calls[1]!.payload.input), /characters cut from the middle/);
  const observation = events.find((e) => e.kind === "observation")!.payload;
  assert.ok(observation.truncated);
  assert.ok(observation.output === "x".repeat(1048576), String(observation.output.length));
  assert.equal(summary.counts.compactions, 0);
});

test("known credentials are absent from events and message blobs", async () => {
  const token = "test-gateway-secret-1234",
    key = "test-model-key-1234";
  const result = await runCli(["run", "read"], {
    script: [
      { toolCalls: [{ name: "execute", args: { command: `printf ${token}` } }] },
      { text: "a".repeat(70000) + key },
    ],
    toolServers: [
      {
        name: "docs",
        url: "http://localhost:1",
        tools: [],
        tokenEnv: "TEST_TOKEN",
        description: "Docs",
      },
    ],
    env: { TEST_TOKEN: token, OPENROUTER_API_KEY: key },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const { read, dir } = await exported(result.threadId!);
  const workspace = gunzipSync(readFileSync(join(dir, "final/workspace.tar.gz")));
  assert.ok(!workspace.includes(token) && !workspace.includes(key));
  for (const file of ["events.jsonl", "summary.json", "trajectory.json", "final/files.tsv"]) {
    assert.ok(!read(file).includes(token));
    assert.ok(!read(file).includes(key));
  }
  assert.ok(read("events.jsonl").includes("[REDACTED:TEST_TOKEN]"));
  assert.ok(read("events.jsonl").includes("[REDACTED:OPENROUTER_API_KEY]"));
});

test("Deep Agents summarization changes the input and records compaction", async () => {
  const toolCalls = [{ name: "eval", args: { code: "1" } }];
  const run = await runCli(["run", "summarize"], {
    maxModelCalls: 6,
    script: [
      { text: "small", toolCalls },
      { toolCalls },
      { text: "x".repeat(750000), toolCalls },
      { text: "done" },
    ],
  });
  assert.equal(run.exitCode, 0, run.stderr.slice(0, 500));
  const { events, summary } = await exported(run.threadId!);
  assert.ok(summary.counts.compactions > 0);
  const index = events.findIndex((e) => e.kind === "compaction");
  assert.equal(events[index + 1]?.kind, "model_call");
  const models = events.filter((e) => e.kind === "model_call");
  assert.ok(models.every((e) => e.payload.attempt === 1));
  const last = models.at(-1)!;
  assert.ok(JSON.stringify(last.payload.input).includes("summarization"));
});

test("cost includes billed failures, provider charges and dated fallback prices", async () => {
  const result = await runCli(["run", "sum"], {
    script: [
      {
        failTimes: 1,
        failureCost: 0.01,
        usage: { inputTokens: 5, outputTokens: 4, cost: 0.02, reasoningTokens: 3 },
        toolCalls: [{ name: "eval", args: { code: "2" } }],
      },
      {
        text: "ok",
        usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 30, cacheWriteTokens: 20 },
      },
    ],
    priceTable: { date: "2026-12-01", input: 2, output: 4, cachedInput: 1, cacheWrite: 3 },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const { events, summary, atif } = await exported(result.threadId!);
  assert.equal(atif.steps[1].metrics.cost_usd, 0.01);
  assert.equal(atif.final_metrics.total_cost_usd, summary.cost_usd.total);
  assert.deepEqual(
    events.filter((e) => e.kind === "model_call").map((e) => e.payload.cost),
    [
      { source: "provider", usd: 0.01 },
      { source: "provider", usd: 0.02 },
      { source: "computed", price_table_date: "2026-12-01", usd: 0.00023 },
    ],
  );
  assert.equal(summary.cost_usd.total, 0.03 + 0.00023);
  assert.deepEqual(summary.tokens, {
    input: 105,
    output: 14,
    cached_input: 30,
    cache_write: 20,
    reasoning: 3,
  });
});
test("missing prices keep the task cost unknown", async () => {
  const result = await runCli(["run", "sum"], { script: [{ text: "ok" }] });
  assert.equal(result.exitCode, 0, result.stderr);
  const { summary } = await exported(result.threadId!);
  assert.equal(summary.cost_usd.model_calls_without_cost, 1);
  assert.equal(summary.cost_usd.total, null);
});

test("export hashes each archived file and keeps the trajectory after end", async () => {
  const result = await runCli(["run", "save"], {
    script: [
      {
        toolCalls: [
          { name: "execute", args: { command: "printf hello > 'two words'; printf abc > .first" } },
        ],
      },
      { text: "ok" },
    ],
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const id = result.threadId!;
  const { dir, read } = await exported(id);
  const original = ["events.jsonl", "summary.json", "trajectory.json"].map(
    (file) => [file, read(file)] as const,
  );
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  assert.equal(
    read("final/files.tsv"),
    `.first\t3\t${hash("abc")}\ntwo words\t5\t${hash("hello")}\n`,
  );
  assert.equal(
    execFileSync("tar", ["-xOzf", join(dir, "final/workspace.tar.gz"), "./two words"], {
      encoding: "utf8",
    }),
    "hello",
  );
  const offline = mkdtempSync(join(tmpdir(), "offline-"));
  const unavailable = await runCli(["export", id, "--out", offline], {
    env: { OPENSANDBOX_DOMAIN: "localhost:1" },
  });
  assert.equal(unavailable.exitCode, 1);
  assert.match(unavailable.stderr, /could not connect to the sandbox/);
  for (const [file, contents] of original)
    assert.equal(readFileSync(join(offline, id, file), "utf8"), contents);
  const end = await runCli(["end", id]);
  assert.equal(end.exitCode, 0, end.stderr);
  const out = dirname(dir);
  const missing = await runCli(["export", id, "--out", out]);
  assert.equal(missing.exitCode, 1);
  assert.ok(!existsSync(join(dir, "final/workspace.tar.gz")));
  assert.ok(!existsSync(join(dir, "final/files.tsv")));
  const previous = /Saved the previous workspace in (.+)/.exec(missing.stderr)?.[1];
  assert.ok(previous);
  assert.ok(existsSync(join(previous, "workspace.tar.gz")));
  assert.ok(existsSync(join(previous, "files.tsv")));
  assert.match(readFileSync(join(out, id, "final/MISSING"), "utf8"), /sandbox/);
  for (const [file, contents] of original) assert.equal(read(file), contents);
});
