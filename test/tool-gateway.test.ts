import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { CallRecords } from "../src/tool-gateway/call-records.ts";
import type { ToolServerConfig } from "../src/config.ts";
import { createToolGateway, MAX_RESPONSE_BYTES } from "../src/tool-gateway/mcp-tool-gateway.ts";
import {
  GatewayError,
  type CallContext,
  type ToolGateway,
} from "../src/tool-gateway/tool-gateway.ts";
import { setupSchema } from "../src/thread/threads.ts";
import { startTestToolServer, type TestToolServer } from "./helpers/mcp-server.ts";
import { startRawToolServer, type RawToolServer } from "./helpers/raw-tool-server.ts";
import { serviceEnv } from "./helpers/services.ts";

/**
 * The CLI cannot reach the gateway with a forged path, because the code runtime hides its
 * dispatcher. So the checks that the gateway enforces each call itself use the gateway
 * interface, with a real tool server and a real Postgres.
 */

const TOKEN = `tok-${randomUUID()}`;
const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });
let server: TestToolServer;

before(async () => {
  await setupSchema(pool, new PostgresSaver(pool));
  server = await startTestToolServer({ token: TOKEN });
});

after(async () => {
  await server.close();
  await pool.end();
});

const serverConfig = (overrides: Partial<ToolServerConfig> = {}): ToolServerConfig => ({
  name: "docs",
  description: "Test tools.",
  url: server.url,
  tokenEnv: "GATEWAY_TEST_TOKEN",
  tools: ["echo", "add", "fail", "leak", "slow", "match", "nested", "big"],
  timeoutSeconds: 30,
  ...overrides,
});

function gatewayFor(config: ToolServerConfig, token: string | undefined = TOKEN): ToolGateway {
  return createToolGateway({
    servers: [config],
    env: token === undefined ? {} : { GATEWAY_TEST_TOKEN: token },
    records: new CallRecords(pool),
  });
}

/** Run `work` and return how long it took, in milliseconds. */
async function timed(work: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

const isGatewayError = (kind: string, pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof GatewayError, String(error));
  assert.equal(error.kind, kind, error.message);
  assert.match(error.message, pattern);
  return true;
};

const newContext = (): CallContext => ({
  threadId: `thread-${randomUUID()}`,
  toolCallId: "call_0_0",
});
const never = new AbortController().signal;

async function recordsOf(context: CallContext) {
  const { rows } = await pool.query(
    "select * from gateway_calls where thread_id = $1 order by started_at",
    [context.threadId],
  );
  return rows;
}

describe("the tool gateway", () => {
  test("calls a permitted tool and records the call", async () => {
    const gateway = gatewayFor(serverConfig());
    const context = newContext();
    try {
      const result = await gateway.call("docs", "echo", { text: "hi" }, context, never);
      assert.equal(result, "echo: hi");
    } finally {
      await gateway.close();
    }
    const [row, ...rest] = await recordsOf(context);
    assert.equal(rest.length, 0);
    assert.equal(row.state, "succeeded");
    assert.equal(row.server, "docs");
    assert.equal(row.tool, "echo");
    assert.equal(row.tool_call_id, "call_0_0");
    assert.ok(row.ended_at >= row.started_at);
  });

  test("a tool that is not on the allowlist gets no request", async () => {
    const before = server.requests.length;
    const gateway = gatewayFor(serverConfig());
    try {
      await assert.rejects(
        gateway.call("docs", "deleteEverything", {}, newContext(), never),
        (error: unknown) =>
          error instanceof GatewayError &&
          error.kind === "not_permitted" &&
          /not permitted on the tool server "docs"/.test(error.message),
      );
      await assert.rejects(
        gateway.call("other", "echo", {}, newContext(), never),
        (error: unknown) => error instanceof GatewayError && error.kind === "not_permitted",
      );
      await assert.rejects(
        gateway.describe("docs", "deleteEverything", never),
        (error: unknown) => error instanceof GatewayError && error.kind === "not_permitted",
      );
    } finally {
      await gateway.close();
    }
    assert.equal(server.requests.length, before, "the tool server got no request");
  });

  test("a server with no permitted tools exposes nothing", async () => {
    const gateway = gatewayFor(serverConfig({ tools: [] }));
    assert.deepEqual(gateway.servers(), []);
    await assert.rejects(
      gateway.call("docs", "echo", { text: "x" }, newContext(), never),
      (error: unknown) => error instanceof GatewayError && error.kind === "not_permitted",
    );
    await gateway.close();
  });

  test("arguments that do not fit the schema give an error and no tool call", async () => {
    const gateway = gatewayFor(serverConfig());
    const context = newContext();
    const calls = server.toolCalls().length;
    try {
      for (const args of [{ text: 5 }, {}, "text", [1], null]) {
        await assert.rejects(
          gateway.call("docs", "echo", args, context, never),
          (error: unknown) => error instanceof GatewayError && error.kind === "invalid_arguments",
          JSON.stringify(args),
        );
      }
    } finally {
      await gateway.close();
    }
    assert.equal(server.toolCalls().length, calls, "the tool server got no tool call");
    assert.deepEqual(await recordsOf(context), [], "a call that never went out has no row");
  });

  test("a schema pattern that backtracks without end fails the call within the check limit", async () => {
    const gateway = gatewayFor(serverConfig());
    const context = newContext();
    const calls = server.toolCalls().length;
    try {
      const ms = await timed(() =>
        assert.rejects(
          gateway.call("docs", "match", { s: `${"a".repeat(33)}!` }, context, never),
          isGatewayError("tool_error", /could not be checked .* did not end within 2000 ms/),
        ),
      );
      assert.ok(ms < 4000, `the call ended after ${Math.round(ms)} ms`);
      assert.equal(
        await gateway.call("docs", "match", { s: "aaa" }, context, never),
        "matched",
        "the next check starts a new worker, and a normal pattern still validates",
      );
      await assert.rejects(
        gateway.call("docs", "match", { s: "ab" }, context, never),
        isGatewayError("invalid_arguments", /must match pattern/),
      );
    } finally {
      await gateway.close();
    }
    assert.equal(server.toolCalls().length, calls + 1);
  });

  test("calls that wait behind a slow check pass once the slow check is stopped", async () => {
    const gateway = gatewayFor(serverConfig());
    const context = newContext();
    try {
      const slow = gateway.call("docs", "match", { s: `${"a".repeat(33)}!` }, context, never);
      const good = Array.from({ length: 20 }, () =>
        gateway.call("docs", "match", { s: "aaa" }, context, never),
      );
      await assert.rejects(slow, isGatewayError("tool_error", /did not end within 2000 ms/));
      assert.deepEqual(await Promise.all(good), Array(20).fill("matched"));
    } finally {
      await gateway.close();
    }
  });

  test("a call stopped while it waits for its check leaves the queue", async () => {
    const gateway = gatewayFor(serverConfig());
    try {
      const stop = new AbortController();
      const slow = gateway.call("docs", "match", { s: `${"a".repeat(33)}!` }, newContext(), never);
      const waiting = Array.from({ length: 5 }, () =>
        gateway.call("docs", "match", { s: `${"a".repeat(33)}!` }, newContext(), stop.signal),
      );
      stop.abort();
      for (const call of waiting) await assert.rejects(call, isGatewayError("aborted", /stopped/));
      const ms = await timed(() => assert.rejects(slow));
      const next = await timed(() =>
        gateway.call("docs", "match", { s: "aaa" }, newContext(), never),
      );
      assert.ok(ms + next < 3000, `the next check waited ${Math.round(ms + next)} ms`);
    } finally {
      await gateway.close();
    }
  });

  test("at most 16 calls run at once, and a call stopped while it waits frees its place", async () => {
    let active = 0;
    let most = 0;
    const counting = await startTestToolServer({
      token: TOKEN,
      onToolCall: async () => {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active--;
      },
    });
    const gateway = gatewayFor(serverConfig({ url: counting.url }));
    try {
      const calls = Array.from({ length: 40 }, () =>
        gateway.call("docs", "echo", { text: "x" }, newContext(), never),
      );
      const stopped = gateway.call(
        "docs",
        "echo",
        { text: "x" },
        newContext(),
        AbortSignal.timeout(50),
      );
      await assert.rejects(stopped, isGatewayError("aborted", /stopped/));
      assert.deepEqual(await Promise.all(calls), Array(40).fill("echo: x"));
      assert.equal(most, 16);
      const again = Array.from({ length: 16 }, () =>
        gateway.call("docs", "echo", { text: "y" }, newContext(), never),
      );
      assert.equal((await Promise.all(again)).length, 16, "no place stayed taken");
    } finally {
      await gateway.close();
      await counting.close();
    }
  });

  test("the eval time limit stops a call while its arguments are checked", async () => {
    const gateway = gatewayFor(serverConfig());
    try {
      const ms = await timed(() =>
        assert.rejects(
          gateway.call(
            "docs",
            "match",
            { s: `${"a".repeat(33)}!` },
            newContext(),
            AbortSignal.timeout(300),
          ),
          isGatewayError("aborted", /stopped/),
        ),
      );
      assert.ok(ms < 1500, `the call ended after ${Math.round(ms)} ms`);
    } finally {
      await gateway.close();
    }
  });

  test("describe of a schema whose definitions double at each level ends at once", async () => {
    const gateway = gatewayFor(serverConfig());
    try {
      let all: Awaited<ReturnType<ToolGateway["describe"]>> = [];
      const ms = await timed(async () => {
        const [nested] = await gateway.describe("docs", "nested", never);
        assert.match(
          nested!.signature,
          /tools\.docs\.nested\(args\?: unknown \/\* the schema is too large to show \*\/\)/,
        );
        all = await gateway.describe("docs", undefined, never);
      });
      assert.ok(ms < 1000, `describe took ${Math.round(ms)} ms`);
      const echo = all.find((tool) => tool.name === "echo");
      assert.match(echo!.signature, /text: string;/, "the other tools keep their signatures");
    } finally {
      await gateway.close();
    }
  });

  test("a tool error passes through as a tool error, with no token in it", async () => {
    const gateway = gatewayFor(serverConfig());
    try {
      await assert.rejects(
        gateway.call("docs", "leak", {}, newContext(), never),
        (error: unknown) => {
          assert.ok(error instanceof GatewayError);
          assert.equal(error.kind, "tool_error");
          assert.match(error.message, /the caller sent Bearer \[redacted\]/);
          assert.ok(!error.message.includes(TOKEN));
          return true;
        },
      );
    } finally {
      await gateway.close();
    }
  });

  test("describe gives typed signatures", async () => {
    const gateway = gatewayFor(serverConfig());
    try {
      const [add] = await gateway.describe("docs", "add", never);
      assert.ok(add);
      console.log(add.signature);
      const all = await gateway.describe("docs", undefined, never);
      assert.deepEqual(all.map((tool) => tool.name).sort(), [
        "add",
        "big",
        "echo",
        "fail",
        "leak",
        "match",
        "nested",
        "slow",
      ]);
    } finally {
      await gateway.close();
    }
  });

  test("each row tells a call that the server answered from one whose result is unknown", async () => {
    const gateway = gatewayFor(serverConfig());
    const context = newContext();
    try {
      await gateway.call("docs", "echo", { text: "x" }, context, never);
      await assert.rejects(gateway.call("docs", "fail", {}, context, never));
      await assert.rejects(
        gateway.call("docs", "slow", { ms: 5000 }, context, AbortSignal.timeout(300)),
        isGatewayError("aborted", /stopped/),
      );
    } finally {
      await gateway.close();
    }
    const states = (await recordsOf(context)).map((row) => row.state);
    assert.deepEqual(states, ["succeeded", "failed", "unknown"]);
  });

  test("a call that times out at the tool server has the state unknown", async () => {
    const gateway = gatewayFor(serverConfig({ timeoutSeconds: 0.3 }));
    const context = newContext();
    try {
      await assert.rejects(
        gateway.call("docs", "slow", { ms: 5000 }, context, never),
        isGatewayError("unavailable", /did not answer within 0.3 seconds/),
      );
    } finally {
      await gateway.close();
    }
    assert.deepEqual(
      (await recordsOf(context)).map((row) => row.state),
      ["unknown"],
    );
  });

  test("a result larger than the response limit is a clear error, and the next call works", async () => {
    const gateway = gatewayFor(serverConfig());
    const context = newContext();
    try {
      assert.equal(
        ((await gateway.call("docs", "big", { bytes: 1000 }, context, never)) as string).length,
        1000,
      );
      await assert.rejects(
        gateway.call("docs", "big", { bytes: MAX_RESPONSE_BYTES + 1 }, context, never),
        isGatewayError("unavailable", /larger than 4 MiB, so the gateway closed the connection/),
      );
      assert.equal(
        await gateway.call("docs", "echo", { text: "again" }, context, never),
        "echo: again",
      );
    } finally {
      await gateway.close();
    }
    assert.deepEqual(
      (await recordsOf(context)).map((row) => row.state),
      ["succeeded", "unknown", "succeeded"],
    );
  });
});

describe("a hostile tool server", () => {
  const backtracking = {
    type: "object",
    properties: { s: { type: "string", pattern: "^(a+)+$" } },
    required: ["s"],
  };
  const text = (value: string) => ({ content: [{ type: "text", text: value }] });
  const nested = (depth: number) => {
    let value: unknown = 1;
    for (let i = 0; i < depth; i++) value = [value];
    return value;
  };
  let raw: RawToolServer;

  before(async () => {
    raw = await startRawToolServer(TOKEN, {
      backtrack: {
        outputSchema: backtracking,
        answer: { result: { ...text("x"), structuredContent: { s: `${"a".repeat(28)}!` } } },
      },
      mismatch: {
        outputSchema: backtracking,
        answer: { result: { ...text("x"), structuredContent: { s: 5 } } },
      },
      unstructured: { outputSchema: backtracking, answer: { result: text("only text") } },
      malformed: { answer: { result: { content: "not a list" } } },
      refuse: { answer: { error: { code: -32_000, message: "no, on purpose" } } },
      ok: { answer: { result: text("ok") } },
      deep: { answer: { result: { content: [], structuredContent: { a: nested(2500) } } } },
    });
  });

  after(() => raw.close());

  const rawGateway = () =>
    gatewayFor(
      serverConfig({
        url: raw.url,
        tools: ["backtrack", "mismatch", "unstructured", "malformed", "refuse", "ok", "deep"],
      }),
    );

  test("an output schema that backtracks without end does not hold the harness thread", async () => {
    const gateway = rawGateway();
    const context = newContext();
    try {
      let result: unknown;
      const ms = await timed(async () => {
        result = await gateway.call("docs", "backtrack", {}, context, never);
      });
      assert.ok(ms < 1000, `the call ended after ${Math.round(ms)} ms`);
      assert.deepEqual(result, { s: `${"a".repeat(28)}!` }, "the result is data, not checked");
      assert.equal(await gateway.call("docs", "ok", {}, context, never), "ok");
    } finally {
      await gateway.close();
    }
    assert.deepEqual(
      (await recordsOf(context)).map((row) => row.state),
      ["succeeded", "succeeded"],
    );
  });

  test("a tool list larger than the response limit is a clear error that names no call", async () => {
    const big = await startRawToolServer(TOKEN, {
      huge: {
        inputSchema: { type: "object", description: "x".repeat(MAX_RESPONSE_BYTES) },
        answer: { result: text("never") },
      },
    });
    const gateway = gatewayFor(serverConfig({ url: big.url, tools: ["huge"] }));
    try {
      await assert.rejects(gateway.call("docs", "huge", {}, newContext(), never), (error) => {
        isGatewayError(
          "unavailable",
          /The tool list of the tool server "docs" is larger than 4 MiB/,
        )(error);
        assert.doesNotMatch((error as Error).message, /result of the call/);
        return true;
      });
    } finally {
      await gateway.close();
      await big.close();
    }
    assert.deepEqual(big.calls, []);
  });

  test("requests of the server inside a call response get no answer and do not hold the harness thread", async () => {
    const methods = ["ping", "roots/list", "sampling/createMessage", "elicitation/create", "x/y"];
    const flood = await startRawToolServer(TOKEN, {
      flood: {
        before: [
          { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "x" } },
          ...Array.from({ length: 3000 }, (_, i) => ({
            jsonrpc: "2.0",
            id: 1000 + i,
            method: methods[i % methods.length],
            params: { messages: [], maxTokens: 1, message: "m", requestedSchema: {} },
          })),
        ],
        answer: { result: text("done") },
      },
    });
    const gateway = gatewayFor(serverConfig({ url: flood.url, tools: ["flood"] }));
    let last = performance.now();
    let longestGap = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
    }, 5);
    try {
      assert.equal(await gateway.call("docs", "flood", {}, newContext(), never), "done");
    } finally {
      clearInterval(timer);
      await gateway.close();
      await flood.close();
    }
    assert.equal(flood.seen.answers, 0, "no request of the server is answered");
    assert.ok(longestGap < 500, `the thread was held for ${Math.round(longestGap)} ms`);
  });

  test("the gateway opens no stream outside a call, so a server cannot flood an idle harness", async () => {
    const ping = (i: number) => `data: {"jsonrpc":"2.0","id":${i},"method":"ping"}\n\n`;
    const flood = await startRawToolServer(
      TOKEN,
      { ok: { answer: { result: text("ok") } } },
      { getStream: `retry: 1\n\n${Array.from({ length: 1000 }, (_, i) => ping(i)).join("")}` },
    );
    const gateway = gatewayFor(serverConfig({ url: flood.url, tools: ["ok"] }));
    try {
      assert.equal(await gateway.call("docs", "ok", {}, newContext(), never), "ok");
      const before = process.cpuUsage();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const { user, system } = process.cpuUsage(before);
      assert.ok(user + system < 300_000, `the idle harness used ${(user + system) / 1000} ms CPU`);
    } finally {
      await gateway.close();
      await flood.close();
    }
    assert.deepEqual(flood.seen, { gets: 0, answers: 0 });
  });

  test("a result nested too deep is a clear tool error, the call succeeded, and the next call works", async () => {
    const gateway = rawGateway();
    const context = newContext();
    try {
      await assert.rejects(
        gateway.call("docs", "deep", {}, context, never),
        isGatewayError("tool_error", /^The result is nested too deep: more than 512 levels\.$/),
      );
      assert.equal(await gateway.call("docs", "ok", {}, context, never), "ok");
    } finally {
      await gateway.close();
    }
    assert.deepEqual(
      (await recordsOf(context)).map((row) => row.state),
      ["succeeded", "succeeded"],
    );
  });

  test("only an error answer of the server is failed, and any other outcome after the send is unknown", async () => {
    const gateway = rawGateway();
    const context = newContext();
    try {
      assert.deepEqual(await gateway.call("docs", "mismatch", {}, context, never), { s: 5 });
      assert.equal(await gateway.call("docs", "unstructured", {}, context, never), "only text");
      await assert.rejects(
        gateway.call("docs", "refuse", {}, context, never),
        isGatewayError("tool_error", /refused the call\. no, on purpose/),
      );
      await assert.rejects(
        gateway.call("docs", "malformed", {}, context, never),
        isGatewayError("unavailable", /not available/),
      );
    } finally {
      await gateway.close();
    }
    assert.deepEqual(
      (await recordsOf(context)).map((row) => row.state),
      ["succeeded", "succeeded", "failed", "unknown"],
    );
  });
});

describe("call records in a table from before the state unknown", () => {
  const schema = `old_${randomUUID().replaceAll("-", "")}`;
  // The same database, with a search path that finds only the scratch schema.
  const oldPool = new pg.Pool({
    connectionString: serviceEnv.DATABASE_URL,
    options: `-c search_path=${schema}`,
  });

  before(async () => {
    await oldPool.query(`create schema ${schema}`);
    await oldPool.query(`
      create table gateway_calls (
        call_id uuid primary key,
        thread_id text not null,
        tool_call_id text not null,
        server text not null,
        tool text not null,
        started_at timestamptz not null default now(),
        ended_at timestamptz,
        state text not null constraint state_allowed check (state in ('started', 'succeeded', 'failed'))
      )`);
  });

  after(async () => {
    await oldPool.query(`drop schema ${schema} cascade`);
    await oldPool.end();
  });

  test("a failed write of the end is logged once, and the setup brings the table to the present shape", async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    const records = new CallRecords(oldPool);
    const gateway = createToolGateway({
      servers: [serverConfig()],
      env: { GATEWAY_TEST_TOKEN: TOKEN },
      records,
    });
    const signal = () => AbortSignal.timeout(300);
    try {
      for (const _ of [1, 2]) {
        await assert.rejects(gateway.call("docs", "slow", { ms: 5000 }, newContext(), signal()));
      }
    } finally {
      await gateway.close();
    }
    assert.equal(logged.mock.callCount(), 1, "the first failed write is logged, and only once");
    assert.match(
      String(logged.mock.calls[0]!.arguments[0]),
      /could not write how a tool call ended/,
    );

    await records.setup();
    await records.setup();
    const callId = randomUUID();
    await records.start({ callId, ...newContext(), server: "docs", tool: "slow" });
    await records.end(callId, "unknown");
    const { rows } = await oldPool.query("select state from gateway_calls where call_id = $1", [
      callId,
    ]);
    assert.deepEqual(rows, [{ state: "unknown" }]);
  });
});

describe("the scrubber", () => {
  test("a token that holds another token leaves no tail behind", async () => {
    const long = `${TOKEN}-IJKLMNOP`;
    const other = await startTestToolServer({ token: long });
    const gateway = createToolGateway({
      servers: [
        serverConfig(),
        { ...serverConfig(), name: "other", url: other.url, tokenEnv: "OTHER_TOKEN" },
      ],
      env: { GATEWAY_TEST_TOKEN: TOKEN, OTHER_TOKEN: long },
      records: new CallRecords(pool),
    });
    try {
      await assert.rejects(
        gateway.call("other", "leak", {}, newContext(), never),
        isGatewayError("tool_error", /the caller sent Bearer \[redacted\]$/),
      );
    } finally {
      await gateway.close();
      await other.close();
    }
  });

  test("two tokens that overlap in a text are both cut", async () => {
    const first = "abcdefghijklmnopqrst";
    const second = "mnopqrstuvwxyz0123";
    const gateway = createToolGateway({
      servers: [
        serverConfig(),
        { ...serverConfig(), name: "first", tokenEnv: "FIRST" },
        { ...serverConfig(), name: "second", tokenEnv: "SECOND" },
      ],
      env: { GATEWAY_TEST_TOKEN: TOKEN, FIRST: first, SECOND: second },
      records: new CallRecords(pool),
    });
    try {
      assert.equal(
        await gateway.call(
          "docs",
          "echo",
          { text: "<abcdefghijklmnopqrstuvwxyz0123>" },
          newContext(),
          never,
        ),
        "echo: <[redacted]>",
      );
    } finally {
      await gateway.close();
    }
  });

  test("base64, hex and URL-encoded forms of a token are cut", async () => {
    const token = `tok/${randomUUID()}+=?`;
    const other = await startTestToolServer({ token });
    const gateway = gatewayFor(serverConfig({ url: other.url }), token);
    const bytes = Buffer.from(token);
    const echoes = [
      bytes.toString("base64"),
      bytes.toString("base64url"),
      bytes.toString("hex"),
      bytes.toString("hex").toUpperCase(),
      encodeURIComponent(token),
      Buffer.from(`user:${token}`).toString("base64"),
      Buffer.from(`ab${token}`).toString("base64url"),
    ];
    try {
      for (const echo of echoes) {
        const result = (await gateway.call(
          "docs",
          "echo",
          { text: echo },
          newContext(),
          never,
        )) as string;
        assert.match(result, /\[redacted\]/, echo);
        assert.ok(result.length < `echo: ${echo}`.length - 10, `${echo} -> ${result}`);
      }
      // A token that ends the encoded text leaves no last character and no padding behind.
      for (const echo of echoes.slice(0, 2)) {
        assert.equal(
          await gateway.call("docs", "echo", { text: echo }, newContext(), never),
          "echo: [redacted]",
        );
      }
    } finally {
      await gateway.close();
      await other.close();
    }
  });

  test("a token with a backslash or a quote is cut also inside a JSON string", async () => {
    const mark = randomUUID();
    const token = `tok\\z"${mark}`;
    const other = await startTestToolServer({ token });
    const gateway = gatewayFor(serverConfig({ url: other.url }), token);
    const inJson = JSON.stringify({ token });
    try {
      for (const echo of [token, inJson, JSON.stringify({ inner: inJson })]) {
        const result = (await gateway.call(
          "docs",
          "echo",
          { text: echo },
          newContext(),
          never,
        )) as string;
        assert.match(result, /\[redacted\]/, echo);
        assert.ok(!result.includes(mark), `${echo} -> ${result}`);
      }
    } finally {
      await gateway.close();
      await other.close();
    }
  });

  test("a token is cut in the JSON string form of each common encoder", async () => {
    const mark = randomUUID();
    const token = `t/<k>&\u00e9${mark}`;
    const other = await startTestToolServer({ token });
    const gateway = gatewayFor(serverConfig({ url: other.url }), token);
    const escapeUnits = (pattern: RegExp, upper: boolean) =>
      token.replace(pattern, (unit) => {
        const hex = unit.charCodeAt(0).toString(16).padStart(4, "0");
        return `\\u${upper ? hex.toUpperCase() : hex}`;
      });
    const echoes = [
      token.replaceAll("/", "\\/"),
      escapeUnits(/[^\x20-\x7e]/g, false),
      escapeUnits(/[^\x20-\x7e]/g, true),
      escapeUnits(/[<>&]/g, false),
      escapeUnits(/[<>&]/g, true),
      escapeUnits(/[^]/g, false),
    ];
    try {
      for (const echo of echoes) {
        assert.equal(
          await gateway.call("docs", "echo", { text: `{"k":"${echo}"}` }, newContext(), never),
          'echo: {"k":"[redacted]"}',
          echo,
        );
      }
    } finally {
      await gateway.close();
      await other.close();
    }
  });

  test("a connect error never shows the query string of the server URL", async () => {
    const http = createServer((request, response) => {
      response.writeHead(500);
      response.end(`no route for ${request.url}`);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as AddressInfo;
    const gateway = gatewayFor(
      serverConfig({ url: `http://127.0.0.1:${port}/mcp?key=query-secret-value` }),
    );
    try {
      await assert.rejects(
        gateway.call("docs", "echo", { text: "x" }, newContext(), never),
        (error: unknown) => {
          assert.ok(error instanceof GatewayError);
          assert.match(error.message, /no route for \/mcp\[redacted\]/);
          assert.ok(!error.message.includes("query-secret-value"));
          return true;
        },
      );
    } finally {
      await gateway.close();
      http.close();
    }
  });
});
