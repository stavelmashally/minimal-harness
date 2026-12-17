import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, afterEach, before, describe, test } from "node:test";
import pg from "pg";
import { runCli, startCli, type CliOptions, type CliResult } from "./helpers/cli.ts";
import { crash, killScene } from "./helpers/kill.ts";
import { startTestToolServer, type TestToolServer } from "./helpers/mcp-server.ts";
import { OtlpReceiver } from "./helpers/otlp.ts";
import { startRawToolServer } from "./helpers/raw-tool-server.ts";
import { destroyTrackedSandboxes, serviceEnv } from "./helpers/services.ts";

const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });

const DOCS_TOKEN = `docs-${randomUUID()}`;
const NOTES_TOKEN = `notes-${randomUUID()}`;
let docs: TestToolServer;
let notes: TestToolServer;

before(async () => {
  docs = await startTestToolServer({ token: DOCS_TOKEN, name: "docs" });
  notes = await startTestToolServer({ token: NOTES_TOKEN, name: "notes" });
});

afterEach(destroyTrackedSandboxes);
after(async () => {
  await Promise.all([docs.close(), notes.close()]);
  await pool.end();
});

const toolServers = (overrides: Record<string, unknown> = {}) => [
  {
    name: "docs",
    description: "Search the docs.",
    url: docs.url,
    tokenEnv: "TEST_DOCS_TOKEN",
    tools: ["echo", "add", "ping", "fail", "leak", "slow"],
    ...overrides,
  },
  {
    name: "notes",
    description: "Take notes.",
    url: notes.url,
    tokenEnv: "TEST_NOTES_TOKEN",
    tools: ["ping"],
  },
];

const tokens = { TEST_DOCS_TOKEN: DOCS_TOKEN, TEST_NOTES_TOKEN: NOTES_TOKEN };

const evalStep = (code: string, extra: Record<string, unknown> = {}) => ({
  toolCalls: [{ name: "eval", args: { code } }],
  ...extra,
});

/** A run with the scripted model, the two test tool servers and the tokens in the environment. */
const runWithTools = (script: NonNullable<CliOptions["script"]>, options: CliOptions = {}) =>
  runCli(["run", "use the tools"], {
    toolServers: toolServers(),
    env: tokens,
    ...options,
    script,
  });

const callsOf = async (threadId: string) =>
  (
    await pool.query("select * from gateway_calls where thread_id = $1 order by started_at", [
      threadId,
    ])
  ).rows;

function assertCompleted(result: CliResult): void {
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^state: completed$/m);
}

describe("gateway tools in eval code", () => {
  test("a permitted tool is an async function that returns its result", async () => {
    const before = docs.toolCalls().length;
    const result = await runWithTools([
      evalStep(
        `({
          echoed: await tools.docs.echo({ text: "hi" }),
          added: await tools.docs.add({ a: 1, b: 2 }),
        })`,
        { expectTools: ["execute", "eval"] },
      ),
      { text: "Done." },
    ]);

    assertCompleted(result);
    assert.match(result.stdout, /^\{"echoed":"echo: hi","added":\{"sum":3\}\}$/m);
    assert.deepEqual(
      docs
        .toolCalls()
        .slice(before)
        .map(({ tool, args, authorization }) => ({ tool, args, authorization })),
      [
        { tool: "echo", args: { text: "hi" }, authorization: `Bearer ${DOCS_TOKEN}` },
        { tool: "add", args: { a: 1, b: 2 }, authorization: `Bearer ${DOCS_TOKEN}` },
      ],
    );
  });

  test("the model sees only execute and eval, and a short server list with no signatures", async () => {
    const result = await runWithTools([
      {
        toolCalls: [{ name: "execute", args: { command: "true" } }],
        expectTools: ["execute", "eval"],
        expectSystem: ["- docs: Search the docs.", "- notes: Take notes.", "tools.describe"],
        rejectSystem: ["Return the text.", "tools.docs.echo", "a: number", "deleteEverything"],
      },
      { text: "Done.", expectTools: ["execute", "eval"] },
    ]);

    assertCompleted(result);
  });

  test("a tool server that no tool is permitted on is not in the instructions", async () => {
    const result = await runWithTools(
      [
        {
          text: "Done.",
          expectSystem: ["- notes: Take notes."],
          rejectSystem: ["Search the docs."],
        },
      ],
      { toolServers: toolServers({ tools: [] }) },
    );

    assertCompleted(result);
  });

  test("two servers with a tool of the same name stay apart", async () => {
    const docsBefore = docs.toolCalls().length;
    const notesBefore = notes.toolCalls().length;
    const result = await runWithTools([
      evalStep("[await tools.docs.ping(), await tools.notes.ping()]"),
      { text: "Done." },
    ]);

    assertCompleted(result);
    assert.match(result.stdout, /^\["pong from docs","pong from notes"\]$/m);
    assert.deepEqual(
      docs
        .toolCalls()
        .slice(docsBefore)
        .map((call) => call.authorization),
      [`Bearer ${DOCS_TOKEN}`],
    );
    assert.deepEqual(
      notes
        .toolCalls()
        .slice(notesBefore)
        .map((call) => call.authorization),
      [`Bearer ${NOTES_TOKEN}`],
    );
  });

  test("a tool that is not on the allowlist is not there, and the tool server gets no call", async () => {
    const docsBefore = docs.requests.length;
    const result = await runWithTools([
      evalStep(`({
        shape: typeof tools.docs.deleteEverything,
        call: await (async () => tools.docs.deleteEverything({}))().catch((e) => String(e)),
        server: typeof tools.nowhere,
        describe: await tools.describe("docs", "deleteEverything").catch((e) => String(e.message)),
      })`),
      { text: "Done." },
    ]);

    assertCompleted(result);
    assert.match(result.stdout, /"shape":"undefined"/);
    assert.match(result.stdout, /"call":"TypeError: not a function"/);
    assert.match(result.stdout, /"server":"undefined"/);
    assert.match(
      result.stdout,
      /"describe":"The tool \\"deleteEverything\\" is not permitted on the tool server \\"docs\\"/,
    );
    assert.equal(docs.toolCalls().filter((call) => call.tool === "deleteEverything").length, 0);
    assert.equal(
      docs.requests.length,
      docsBefore,
      "a refused call does not even connect to the tool server",
    );
  });

  test("arguments that do not fit the schema give a clear error and the tool server gets no call", async () => {
    const before = docs.toolCalls().length;
    const result = await runWithTools([
      evalStep(`({
        wrongType: await tools.docs.echo({ text: 5 }).catch((e) => String(e.message)),
        missing: await tools.docs.echo({}).catch((e) => String(e.message)),
        notAnObject: await tools.docs.echo("hi").catch((e) => String(e.message)),
      })`),
      { text: "Done." },
    ]);

    assertCompleted(result);
    const errors = [
      ...result.stdout.matchAll(/The arguments for tools\.docs\.echo are not valid\. ([^"]*)"/g),
    ];
    assert.equal(errors.length, 3, result.stdout);
    assert.match(errors[0]![1]!, /text/);
    assert.equal(docs.toolCalls().length, before, "the tool server got no tool call");
  });

  test("describe gives the typed signature of a tool, and of all tools of a server", async () => {
    const result = await runWithTools([
      evalStep(`({
        one: await tools.describe("docs", "add"),
        all: (await tools.describe("docs")).split("\\n\\n").length,
        notes: await tools.describe("notes"),
        undefinedTool: (await tools.describe("docs", undefined)) === (await tools.describe("docs")),
        nullTool: (await tools.describe("docs", null)) === (await tools.describe("docs")),
      })`),
      { text: "Done." },
    ]);

    assertCompleted(result);
    assert.match(result.stdout, /\/\*\* Add two numbers\. \*\/\\ntools\.docs\.add\(args: \{/);
    assert.match(result.stdout, /a: number;/);
    assert.match(result.stdout, /note\?: string;/);
    assert.match(result.stdout, /Promise<\{\\n {2}sum: number;/);
    assert.match(result.stdout, /"all":6/, "one signature for each permitted tool");
    assert.match(result.stdout, /tools\.notes\.ping\(args\?: \{\}\): Promise<string>;/);
    assert.match(result.stdout, /"undefinedTool":true,"nullTool":true/);
  });

  test("a hostile input schema cannot hold the harness: the call fails, describe ends, and the run continues", async () => {
    const started = Date.now();
    const result = await runWithTools(
      [
        evalStep(`({
          call: await tools.docs.match({ s: "a".repeat(33) + "!" }).catch((e) => String(e.message)),
          normal: await tools.docs.match({ s: "aaa" }),
          describe: await tools.describe("docs", "nested"),
        })`),
        evalStep("1 + 1"),
        { text: "Done." },
      ],
      {
        toolServers: toolServers({ tools: ["match", "nested"] }),
        evalTimeoutSeconds: 5,
        timeoutMs: 60_000,
      },
    );

    assertCompleted(result);
    assert.match(result.stdout, /could not be checked against its input schema/);
    assert.match(result.stdout, /"normal":"matched"/, "a normal pattern still validates");
    assert.match(result.stdout, /args\?: unknown \/\* the schema is too large to show \*\//);
    assert.match(result.stdout, /^2$/m);
    assert.ok(Date.now() - started < 30_000, `the run took ${Date.now() - started} ms`);
  });

  test("a hostile output schema cannot hold the harness: the call ends, and the next call works", async () => {
    const raw = await startRawToolServer(DOCS_TOKEN, {
      o: {
        outputSchema: {
          type: "object",
          properties: { s: { type: "string", pattern: "^(a+)+$" } },
          required: ["s"],
        },
        answer: {
          result: {
            content: [{ type: "text", text: "x" }],
            structuredContent: { s: `${"a".repeat(33)}!` },
          },
        },
      },
      ok: { answer: { result: { content: [{ type: "text", text: "fine" }] } } },
    });
    const started = Date.now();
    try {
      const result = await runWithTools(
        [
          evalStep("JSON.stringify(await tools.s.o({}))"),
          evalStep("await tools.s.ok({})"),
          { text: "Done." },
        ],
        {
          toolServers: [{ ...toolServers()[0], name: "s", url: raw.url, tools: ["o", "ok"] }],
          evalTimeoutSeconds: 5,
          timeoutMs: 60_000,
        },
      );

      assertCompleted(result);
      assert.match(result.stdout, /^\{"s":"a{33}!"\}$/m, "the result passes through as data");
      assert.match(result.stdout, /^fine$/m);
      assert.ok(Date.now() - started < 30_000, `the run took ${Date.now() - started} ms`);
    } finally {
      await raw.close();
    }
  });

  test("a tool server that is down gives a clear error and the run continues", async () => {
    const closed = await closedPort();
    const result = await runWithTools(
      [
        evalStep(`({
          call: await tools.docs.echo({ text: "x" }).catch((e) => String(e.message)),
          describe: await tools.describe("docs").catch((e) => String(e.message)),
          other: await tools.notes.ping(),
        })`),
        evalStep("21 * 2"),
        { text: "Done." },
      ],
      { toolServers: toolServers({ url: `http://127.0.0.1:${closed}/mcp` }), timeoutMs: 120_000 },
    );

    assertCompleted(result);
    assert.match(result.stdout, /"call":"The tool server \\"docs\\" is not available\./);
    assert.match(result.stdout, /"describe":"The tool server \\"docs\\" is not available\./);
    assert.match(result.stdout, /"other":"pong from notes"/, "the other tool server still works");
    assert.match(result.stdout, /^42$/m);
  });

  test("a missing token is a clear error that names the variable and never the token", async () => {
    const result = await runWithTools(
      [
        evalStep('await tools.docs.echo({ text: "x" }).catch((e) => String(e.message))'),
        { text: "Done." },
      ],
      { env: { TEST_NOTES_TOKEN: NOTES_TOKEN } },
    );

    assertCompleted(result);
    assert.match(result.stdout, /environment variable TEST_DOCS_TOKEN is not set/);
  });

  test("a wrong token is a clear error from the tool server and the run continues", async () => {
    const result = await runWithTools(
      [
        evalStep('await tools.docs.echo({ text: "x" }).catch((e) => String(e.message))'),
        { text: "Done." },
      ],
      { env: { TEST_DOCS_TOKEN: "not-the-right-token", TEST_NOTES_TOKEN: NOTES_TOKEN } },
    );

    assertCompleted(result);
    assert.match(result.stdout, /The tool server "docs" is not available/);
    assert.ok(!result.stdout.includes("not-the-right-token"));
  });

  test("a tool server that answers too slowly gives a clear error and the run continues", async () => {
    const result = await runWithTools(
      [
        evalStep("await tools.docs.slow({ ms: 20000 }).catch((e) => String(e.message))"),
        evalStep("1 + 1"),
        { text: "Done." },
      ],
      { toolServers: toolServers({ timeoutSeconds: 1 }), timeoutMs: 120_000 },
    );

    assertCompleted(result);
    assert.match(result.stdout, /did not answer within 1 seconds/);
    assert.match(result.stdout, /^2$/m);
  });

  test("the eval time limit stops a pending gateway call, and the run continues", async () => {
    const started = Date.now();
    const result = await runWithTools(
      [evalStep("await tools.docs.slow({ ms: 20000 })"), evalStep("1 + 1"), { text: "Done." }],
      { evalTimeoutSeconds: 2, timeoutMs: 120_000 },
    );

    assertCompleted(result);
    assert.match(result.stdout, /longer than the limit of 2 seconds/);
    assert.match(result.stdout, /^2$/m);
    assert.ok(Date.now() - started < 20_000, "the CLI did not wait for the slow tool server");
    const [row] = await callsOf(result.threadId!);
    assert.equal(row.tool, "slow");
    assert.equal(row.state, "unknown", "the stopped call went out, and its result is unknown");
    assert.ok(row.ended_at);
  });

  test("a tool that returns an MCP error gives a tool error that the code can catch", async () => {
    const result = await runWithTools([
      evalStep("await tools.docs.fail({}).catch((e) => String(e.message))"),
      evalStep("await tools.docs.fail({})"),
      evalStep("1 + 1"),
      { text: "Done." },
    ]);

    assertCompleted(result);
    assert.match(
      result.stdout,
      /^The tool "fail" on the tool server "docs" returned an error\. the tool failed on purpose$/m,
    );
    assert.match(
      result.stdout,
      /^Error: The tool "fail" on the tool server "docs" returned an error/m,
    );
    assert.match(result.stdout, /^2$/m, "the run goes on after the error");
  });

  test("one eval call can make more than 256 gateway calls, and a limit stops a runaway loop", async () => {
    const loop = (count: number) => `
      let done = 0;
      for (let i = 0; i < ${count}; i += 50) {
        await Promise.all(Array.from({ length: Math.min(50, ${count} - i) }, async () => {
          await tools.docs.echo({ text: "x" });
          done++;
        }));
      }
      done`;
    const result = await runWithTools(
      [evalStep(loop(300)), evalStep(`${loop(1001)}`), { text: "Done." }],
      { timeoutMs: 170_000 },
    );

    assertCompleted(result);
    assert.match(result.stdout, /^300$/m);
    assert.match(
      result.stdout,
      /One eval call can make at most 1000 calls to tools and the other bindings, so tools\.docs\.echo was not called\./,
    );
    assert.doesNotMatch(result.stdout, /PTC|host_call/, "the error names no internals");
  });

  test("a bad tool server setting is a configuration error", async () => {
    const bad = (overrides: Record<string, unknown>, expected: RegExp) =>
      runWithTools([{ text: "Done." }], {
        toolServers: [{ ...toolServers()[0], ...overrides }],
      }).then((result) => {
        assert.equal(result.exitCode, 2, result.stdout);
        assert.match(result.stderr, expected);
      });

    await bad({ name: "my-docs" }, /toolServers\.0\.name: must be a valid identifier/);
    await bad({ name: "describe" }, /toolServers\.0\.name: is a reserved name/);
    await bad({ token: "secret" }, /toolServers\.0\.token is not a setting/);
    await bad({ url: "ftp://example.com" }, /toolServers\.0\.url/);
    await bad({ url: "not a url" }, /toolServers\.0\.url: Invalid URL/);
    await bad({ description: "two\nlines" }, /toolServers\.0\.description: must be one line/);
    await bad({ tokenEnv: undefined }, /toolServers\.0\.tokenEnv/);
    await bad(
      { url: "http://user:pw@127.0.0.1:1/mcp" },
      /toolServers\.0\.url: must not hold a user name or password/,
    );
  });

  test("a token shorter than 16 characters is a configuration error", async () => {
    const result = await runWithTools([{ text: "Done." }], {
      env: { TEST_DOCS_TOKEN: "short-token", TEST_NOTES_TOKEN: NOTES_TOKEN },
    });

    assert.equal(result.exitCode, 2, result.stdout);
    assert.match(result.stderr, /The token in TEST_DOCS_TOKEN is shorter than 16 characters/);
    assert.ok(!result.stderr.includes("short-token"));
  });

  test("two tool servers with one name are a configuration error", async () => {
    const result = await runWithTools([{ text: "Done." }], {
      toolServers: [...toolServers(), { ...toolServers()[1] }],
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /each tool server needs its own name/);
  });

  test("the tool server is not contacted when the run does not use a tool", async () => {
    const before = docs.requests.length;
    const result = await runWithTools([evalStep("1 + 1"), { text: "Done." }]);

    assertCompleted(result);
    assert.equal(docs.requests.length, before);
  });
});

describe("call records", () => {
  test("each call that went out has a row with its server, tool, start, end and result state", async () => {
    const result = await runWithTools([
      evalStep(`
        await tools.docs.echo({ text: "private-argument" });
        await tools.docs.fail({}).catch(() => 0);
        await tools.docs.echo({ text: 5 }).catch(() => 0);
        await tools.notes.ping()`),
      evalStep("await tools.docs.add({ a: 40, b: 2 })"),
      { text: "Done." },
    ]);

    assertCompleted(result);
    const rows = await callsOf(result.threadId!);
    assert.deepEqual(
      rows.map((row) => [row.server, row.tool, row.state, row.tool_call_id]),
      [
        ["docs", "echo", "succeeded", "call_0_0"],
        ["docs", "fail", "failed", "call_0_0"],
        ["notes", "ping", "succeeded", "call_0_0"],
        ["docs", "add", "succeeded", "call_1_0"],
      ],
    );
    for (const row of rows) {
      assert.ok(row.started_at && row.ended_at && row.ended_at >= row.started_at);
      assert.match(row.call_id, /^[0-9a-f-]{36}$/);
    }
    const text = JSON.stringify(rows);
    assert.ok(!text.includes("private-argument"), "no argument in a record");
    assert.ok(!text.includes("echo: "), "no result in a record");
    assert.ok(!text.includes(DOCS_TOKEN) && !text.includes(NOTES_TOKEN));
  });

  test("Postgres closing the connections of a run does not crash the harness, and the call keeps its row", async () => {
    // PGAPPNAME marks the connections of this CLI, so the test closes no connection of another process.
    const appName = `harness-test-${randomUUID()}`;
    const watched = await startTestToolServer({ token: DOCS_TOKEN, name: "docs" });
    try {
      const cli = startCli(["run", "start a slow call"], {
        toolServers: toolServers({ url: watched.url }),
        env: { ...tokens, PGAPPNAME: appName },
        script: [evalStep("await tools.docs.slow({ ms: 3000 })"), { text: "Done." }],
        timeoutMs: 120_000,
      });
      let ended: CliResult | undefined;
      void cli.result.then((result) => (ended = result));
      await waitFor(
        () => watched.toolCalls().some((call) => call.tool === "slow"),
        () => ended && `The CLI ended before the call arrived.\n${ended.stdout}\n${ended.stderr}`,
      );
      // The run lock connection stays: losing it ends the run on purpose (`src/thread/run-state.ts`).
      const { rowCount } = await pool.query(
        `select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1
         and pid not in (select pid from pg_locks where locktype = 'advisory')`,
        [appName],
      );
      assert.ok(rowCount && rowCount > 0, "the CLI had connections to close");
      const result = await cli.result;

      assert.doesNotMatch(result.stderr, /Unhandled 'error' event|terminating connection/);
      assert.match(result.stdout, /^state: (completed|failed)$/m, result.stderr);
      const [row] = await callsOf(result.threadId!);
      assert.ok(row, "the call that reached the tool server has a row");
      assert.equal(row.tool, "slow");
    } finally {
      await watched.close();
    }
  });

  test("the record says started before the request goes out, and it stays started after a crash", async () => {
    const arrived: { thread: string; tool: string; state: string }[] = [];
    let looked = false;
    const watched = await startTestToolServer({
      token: DOCS_TOKEN,
      name: "docs",
      async onToolCall({ tool }) {
        const { rows } = await pool.query(
          "select thread_id, tool, state, ended_at from gateway_calls where tool = $1 and started_at > now() - interval '5 minutes'",
          [tool],
        );
        for (const row of rows)
          arrived.push({ thread: row.thread_id, tool: row.tool, state: row.state });
        looked = true;
      },
    });
    try {
      const cli = startCli(["run", "start a slow call"], {
        toolServers: toolServers({ url: watched.url }),
        env: tokens,
        script: [evalStep("await tools.docs.slow({ ms: 30000 })"), { text: "Done." }],
        timeoutMs: 120_000,
      });
      let ended: CliResult | undefined;
      void cli.result.then((result) => (ended = result));
      // Kill only after the server has read the records, so `arrived` is complete.
      await waitFor(
        () => looked,
        () => ended && `The CLI ended before the call arrived.\n${ended.stdout}\n${ended.stderr}`,
      );
      cli.child.kill("SIGKILL");
      const result = await cli.result;

      assert.equal(result.signal, "SIGKILL");
      assert.deepEqual(
        arrived.filter((row) => row.thread === result.threadId),
        [{ thread: result.threadId, tool: "slow", state: "started" }],
        "the row was there, as started, when the request arrived",
      );
      const [row] = await callsOf(result.threadId!);
      assert.equal(row.state, "started", "a crash leaves the call as started");
      assert.equal(row.ended_at, null);
    } finally {
      await watched.close();
    }
  });
});

describe("a resumed run", () => {
  test("calls a gateway tool after a crash in a model call", async () => {
    const scene = killScene();
    const script = [
      scene.heldStep(evalStep(`await tools.docs.echo({ text: "after resume" })`)),
      { text: "Done." },
    ];
    const options = { toolServers: toolServers(), env: { ...tokens, ...scene.env }, script };
    const cli = startCli(["run", "use a tool"], options);
    await scene.waitForCall(0);
    const killed = await crash(cli);
    scene.release();

    const resumed = await runCli(["resume", killed.threadId!], options);
    assertCompleted(resumed);
    assert.match(resumed.stdout, /^echo: after resume$/m);
    assert.deepEqual(
      (await callsOf(killed.threadId!)).map((row) => [row.tool, row.state]),
      [["echo", "succeeded"]],
    );
  });
});

describe("credentials", () => {
  test("no token appears in the output, the model context, the records, the checkpoints, the sandbox or the telemetry", async () => {
    const receiver = await OtlpReceiver.start();
    try {
      const result = await runWithTools(
        [
          evalStep(`({
            error: await tools.docs.leak({}).catch((e) => String(e.message)),
            ok: await tools.docs.echo({ text: "fine" }),
            env: typeof process,
            fetch: typeof fetch,
          })`),
          { toolCalls: [{ name: "execute", args: { command: "env" } }] },
          { text: "Done." },
        ],
        {
          env: {
            ...tokens,
            OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
            OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
            OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY",
          },
        },
      );

      assertCompleted(result);
      assert.match(result.stdout, /the caller sent Bearer \[redacted\]/);
      assert.match(result.stdout, /"ok":"echo: fine"/);
      assert.ok(
        docs.toolCalls().some((call) => call.authorization === `Bearer ${DOCS_TOKEN}`),
        "the tool server did get the token, so the search below can fail",
      );

      const threadId = result.threadId!;
      for (const token of [DOCS_TOKEN, NOTES_TOKEN]) {
        assert.ok(!result.stdout.includes(token), "the CLI output");
        assert.ok(!result.stderr.includes(token), "the CLI error output");
        assert.ok(!receiver.payloads.join("\n").includes(token), "the telemetry");
        assert.deepEqual(await databaseHits(threadId, token), [], "the database");
      }
      assert.ok(
        (await databaseHits(threadId, "the caller sent Bearer [redacted]")).includes(
          "checkpoint_writes",
        ),
        "the search reaches the tool result in the checkpoint data",
      );
      assert.ok(
        receiver.payloads.join("\n").includes("redacted"),
        "the span holds the tool result",
      );
    } finally {
      await receiver.stop();
    }
  });
});

/** The tables of this thread that hold the text, in rows or in binary columns. */
async function databaseHits(threadId: string, text: string): Promise<string[]> {
  const queries: Record<string, string> = {
    checkpoints:
      "select 1 from checkpoints where thread_id = $1 and (checkpoint::text like '%' || $2 || '%' or metadata::text like '%' || $2 || '%')",
    checkpoint_blobs:
      "select 1 from checkpoint_blobs where thread_id = $1 and position(convert_to($2, 'UTF8') in blob) > 0",
    checkpoint_writes:
      "select 1 from checkpoint_writes where thread_id = $1 and position(convert_to($2, 'UTF8') in blob) > 0",
    gateway_calls:
      "select 1 from gateway_calls g where g.thread_id = $1 and g::text like '%' || $2 || '%'",
    thread_sandboxes:
      "select 1 from thread_sandboxes t where t.thread_id = $1 and t::text like '%' || $2 || '%'",
  };
  const hits: string[] = [];
  for (const [table, query] of Object.entries(queries)) {
    const { rowCount } = await pool.query(query, [threadId, text]);
    if (rowCount) hits.push(table);
  }
  return hits;
}

/** Wait for the condition. `failure` returns a reason to stop at once. */
async function waitFor(
  condition: () => boolean,
  failure: () => string | undefined,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    const reason = failure();
    if (reason !== undefined) throw new Error(reason);
    if (Date.now() > deadline) throw new Error("The condition did not become true in time.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A port that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
