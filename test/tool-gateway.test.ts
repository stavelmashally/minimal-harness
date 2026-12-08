import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { CallRecords } from "../src/call-records.ts";
import type { ToolServerConfig } from "../src/config.ts";
import { createToolGateway } from "../src/mcp-tool-gateway.ts";
import { GatewayError, type CallContext, type ToolGateway } from "../src/tool-gateway.ts";
import { setupSchema } from "../src/threads.ts";
import { startTestToolServer, type TestToolServer } from "./helpers/mcp-server.ts";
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
  tools: ["echo", "add", "fail", "leak"],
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
    const rows = await recordsOf(context);
    assert.equal(rows.length, 5);
    assert.ok(rows.every((row) => row.state === "failed" && row.ended_at !== null));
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
      assert.deepEqual(all.map((tool) => tool.name).sort(), ["add", "echo", "fail", "leak"]);
    } finally {
      await gateway.close();
    }
  });
});
