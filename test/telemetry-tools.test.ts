import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Script } from "../src/agent/scripted-model.ts";
import { runCli, startCli } from "./helpers/cli.ts";
import { crash, killScene, waitForOutput } from "./helpers/kill.ts";
import { startTestToolServer, type TestToolServer } from "./helpers/mcp-server.ts";
import { OtlpReceiver, type Span } from "./helpers/otlp.ts";
import { destroyTrackedSandboxes, serviceEnv } from "./helpers/services.ts";

const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });

// The characters `+`, `/` and `=` make the URL-encoded form differ from the token.
const TOKEN = `tok+${randomUUID()}/key=`;
const QUERY_SECRET = `q-${randomUUID()}`;
let docs: TestToolServer;
let receiver: OtlpReceiver;

before(async () => {
  docs = await startTestToolServer({ token: TOKEN, name: "docs" });
});
afterEach(destroyTrackedSandboxes);
after(async () => {
  await docs.close();
  await pool.end();
});
beforeEach(async () => {
  receiver = await OtlpReceiver.start();
});
afterEach(() => receiver.stop());

const toolServers = () => [
  {
    name: "docs",
    description: "Search the docs.",
    url: `${docs.url}?key=${QUERY_SECRET}`,
    tokenEnv: "TEST_DOCS_TOKEN",
    tools: ["echo", "add", "fail", "leak", "slow", "reveal", "big"],
  },
];

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  TEST_DOCS_TOKEN: TOKEN,
  OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  ...extra,
});

const evalCall = (code: string) => ({ name: "eval", args: { code } });

const isGateway = (span: Span): boolean => span.attributes["gen_ai.tool.type"] === "extension";
const named = (name: string) => (span: Span) => span.name === name;
const childrenOf = (parent: Span | undefined) =>
  receiver.spans.filter((span) => span.parentSpanId === parent?.spanId);

const CONTENT_KEYS = ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result"];

describe("telemetry of eval and gateway tools", () => {
  test("each eval call and each gateway call has a span, and a gateway span is a child of its eval span", async () => {
    const result = await runCli(["run", "use the tools"], {
      toolServers: toolServers(),
      env: env(),
      script: [
        {
          toolCalls: [
            evalCall(`await Promise.all(Array.from({ length: 40 }, (_, i) => tools.docs.echo({ text: String(i) })));
              await tools.docs.add({ a: 1, b: 2 })`),
            // The time limit ends this eval call while the slow call is in flight.
            evalCall(`await tools.docs.fail({}).catch(() => "failed");
              await tools.docs.slow({ ms: 30000 })`),
          ],
        },
        { text: "Done." },
      ],
      evalTimeoutSeconds: 3,
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const [run] = receiver.spans.filter(named("invoke_agent minimal-harness"));
    const evals = receiver.spans.filter(named("execute_tool eval"));
    assert.equal(new Set(receiver.spans.map((span) => span.traceId)).size, 1);
    assert.deepEqual(evals.map((span) => span.attributes["gen_ai.tool.call.id"]).sort(), [
      "call_0_0",
      "call_0_1",
    ]);
    for (const span of evals) assert.equal(span.parentSpanId, run?.spanId);

    const many = evals.find((span) => span.attributes["gen_ai.tool.call.id"] === "call_0_0");
    const other = evals.find((span) => span.attributes["gen_ai.tool.call.id"] === "call_0_1");
    assert.deepEqual(
      childrenOf(many)
        .map((span) => span.name)
        .sort(),
      ["execute_tool add", ...Array.from({ length: 40 }, () => "execute_tool echo")],
    );
    assert.deepEqual(
      childrenOf(other)
        .map((span) => span.name)
        .sort(),
      ["execute_tool fail", "execute_tool slow"],
    );

    const gateway = receiver.spans.filter(isGateway);
    assert.equal(gateway.length, 43);
    for (const span of gateway) {
      assert.equal(span.kind, "CLIENT");
      assert.equal(span.attributes["gen_ai.operation.name"], "execute_tool");
      assert.equal(span.attributes["gen_ai.tool.name"], span.name.replace("execute_tool ", ""));
      assert.equal(span.attributes["mcp.method.name"], "tools/call");
      assert.equal(span.attributes["minimal_harness.tool_server.name"], "docs");
      assert.equal(span.attributes["gen_ai.conversation.id"], result.threadId);
      assert.equal(span.attributes["gen_ai.tool.call.id"], undefined, "the model gave no ID");
    }

    const { rows } = await pool.query<{ call_id: string; state: string }>(
      "select call_id, state from gateway_calls where thread_id = $1",
      [result.threadId],
    );
    assert.deepEqual(
      gateway
        .map((span) => [
          span.attributes["minimal_harness.gateway.call_id"],
          span.attributes["minimal_harness.gateway.call_state"],
        ])
        .sort(),
      rows.map((row) => [row.call_id, row.state]).sort(),
    );

    const [failed] = gateway.filter(named("execute_tool fail"));
    assert.equal(failed?.error, true);
    assert.equal(failed?.attributes["error.type"], "tool_error");
    assert.equal(failed?.attributes["minimal_harness.gateway.call_state"], "failed");
    assert.equal(failed?.statusMessage, undefined);

    const [slow] = gateway.filter(named("execute_tool slow"));
    assert.equal(slow?.error, true);
    assert.equal(slow?.attributes["minimal_harness.gateway.call_state"], "unknown");
    assert.ok(
      slow && other && slow.endNanos > other.endNanos,
      "the slow call ended after its eval call",
    );
  });

  for (const capture of [false, true]) {
    test(`no credential and no tool server URL is in a span, with content capture ${capture ? "on" : "off"}`, async () => {
      const result = await runCli(["run", "use the tools"], {
        toolServers: toolServers(),
        env: env({
          OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: "16384",
          OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: capture ? "SPAN_ONLY" : "NO_CONTENT",
        }),
        script: [
          {
            toolCalls: [
              evalCall(`({
                revealed: await tools.docs.reveal({}),
                leaked: await tools.docs.leak({}).catch((e) => e.message),
                echoed: await tools.docs.echo({ text: "visible-argument" }),
                big: (await tools.docs.big({ bytes: 1000000 })).length,
              })`),
            ],
          },
          { text: "Done." },
        ],
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(
        docs.toolCalls().some((call) => call.authorization === `Bearer ${TOKEN}`),
        "the tool server got the token, so the search below can fail",
      );

      const everything = receiver.payloads.join("\n");
      const bytes = Buffer.from(TOKEN, "utf8");
      for (const form of [
        TOKEN,
        bytes.toString("base64"),
        bytes.toString("hex"),
        encodeURIComponent(TOKEN),
        QUERY_SECRET,
      ]) {
        assert.ok(!everything.includes(form), `${form} is in the telemetry`);
      }

      const gateway = receiver.spans.filter(isGateway);
      assert.equal(gateway.length, 4);
      const [reveal] = gateway.filter(named("execute_tool reveal"));
      const [leak] = gateway.filter(named("execute_tool leak"));
      const [echo] = gateway.filter(named("execute_tool echo"));
      const [big] = gateway.filter(named("execute_tool big"));
      if (!capture) {
        assert.ok(!everything.includes(docs.url.replace("/mcp", "")), "the tool server URL");
        assert.ok(!everything.includes("visible-argument"));
        for (const span of gateway) {
          for (const key of CONTENT_KEYS) assert.equal(span.attributes[key], undefined, key);
          assert.equal(span.statusMessage, undefined);
        }
        return;
      }
      assert.equal(echo?.attributes["gen_ai.tool.call.arguments"], '{"text":"visible-argument"}');
      assert.equal(echo?.attributes["gen_ai.tool.call.result"], '"echo: visible-argument"');
      assert.match(String(reveal?.attributes["gen_ai.tool.call.result"]), /\[redacted\]/);
      assert.match(String(leak?.statusMessage), /Bearer \[redacted\]/);
      assert.equal(String(big?.attributes["gen_ai.tool.call.result"]).length, 16_384);
    });
  }

  test("a resumed run links to the interrupted run, and each interrupted call is an error span", async () => {
    const scene = killScene();
    const script: Script = [
      {
        toolCalls: [
          { name: "execute", args: { command: "sleep 60" } },
          evalCall(`await tools.docs.slow({ ms: 60000 })`),
        ],
      },
      scene.heldStep({ text: "Done." }),
    ];
    const options = {
      script,
      yieldSeconds: 30,
      toolServers: toolServers(),
      env: { ...scene.env, ...env() },
    };

    const first = startCli(["run", "work"], options);
    await waitForOutput(first, /^\$ sleep 60$/m);
    // The spans that ended go out within half a second.
    await sleep(1500);
    const { threadId } = await crash(first);
    assert.ok(threadId);

    const second = startCli(["resume", threadId], options);
    await scene.waitForCall(1);
    await sleep(1500);
    await crash(second);

    scene.release();
    const third = await runCli(["resume", threadId], options);
    assert.equal(third.exitCode, 0, third.stderr);

    // The run spans of the killed runs never ended. Their ended spans are in the backend.
    const roots = receiver.spans.filter(named("invoke_agent minimal-harness"));
    assert.equal(roots.length, 1);
    const [firstChat] = receiver.spans.filter(
      (span) => span.name.startsWith("chat") && span.traceId !== roots[0]?.traceId,
    );
    const [interrupted] = receiver.spans.filter(named("execute_tool execute"));
    assert.ok(firstChat && interrupted);
    assert.notEqual(firstChat.traceId, interrupted.traceId, "each run has its own trace");

    assert.equal(interrupted.error, true);
    assert.equal(interrupted.attributes["error.type"], "ToolCallInterrupted");
    assert.equal(interrupted.attributes["gen_ai.tool.call.id"], "call_0_0");
    assert.equal(interrupted.statusMessage, undefined);
    const [interruptedEval] = receiver.spans.filter(named("execute_tool eval"));
    assert.ok(interruptedEval);
    assert.equal(interruptedEval.traceId, interrupted.traceId);
    assert.equal(interruptedEval.error, true);
    assert.equal(interruptedEval.attributes["error.type"], "ToolCallInterrupted");
    assert.equal(interruptedEval.attributes["gen_ai.tool.call.id"], "call_0_1");
    assert.equal(interruptedEval.statusMessage, undefined);
    for (const key of CONTENT_KEYS) assert.equal(interruptedEval.attributes[key], undefined, key);

    // Each resume links to the run before it, not to the first run.
    assert.deepEqual(roots[0]?.links, [
      { traceId: interrupted.traceId, spanId: interrupted.parentSpanId },
    ]);
    for (const span of receiver.spans) {
      assert.equal(span.attributes["gen_ai.conversation.id"], threadId);
    }
  });
});
