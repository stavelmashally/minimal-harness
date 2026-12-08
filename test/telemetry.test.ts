import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { runCli, startCli, type CliOptions } from "./helpers/cli.ts";
import { OtlpReceiver, type Span } from "./helpers/otlp.ts";
import { destroyTrackedSandboxes, destroySandboxOf } from "./helpers/services.ts";

after(destroyTrackedSandboxes);

let receiver: OtlpReceiver;
beforeEach(async () => {
  receiver = await OtlpReceiver.start();
});
afterEach(() => receiver.stop());

const toTelemetry = (extra: Record<string, string> = {}): Record<string, string> => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  ...extra,
});

const COMMAND = "echo secret-output; exit 7";
const twoStepScript: CliOptions["script"] = [
  {
    text: "I run a command.",
    toolCalls: [{ name: "execute", args: { command: COMMAND } }],
    usage: { inputTokens: 120, outputTokens: 30 },
  },
  { text: "The command ended.", usage: { inputTokens: 200, outputTokens: 12 } },
];

const only = (spans: Span[], prefix: string): Span[] =>
  spans.filter((span) => span.name === prefix || span.name.startsWith(`${prefix} `));

describe("telemetry", () => {
  test("a run is one trace with a span for the run, each model call and each execute call", async () => {
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.threadId);

    assert.equal(new Set(receiver.spans.map((span) => span.traceId)).size, 1);
    const [run] = only(receiver.spans, "invoke_agent");
    const chats = only(receiver.spans, "chat");
    const tools = only(receiver.spans, "execute_tool");
    assert.equal(receiver.spans.length, 4);
    assert.equal(chats.length, 2);
    assert.equal(tools.length, 1);

    assert.equal(run?.parentSpanId, undefined);
    assert.equal(run?.kind, "INTERNAL");
    assert.equal(run?.attributes["gen_ai.operation.name"], "invoke_agent");
    for (const child of [...chats, ...tools]) assert.equal(child.parentSpanId, run?.spanId);
    for (const span of receiver.spans) {
      assert.equal(span.attributes["gen_ai.conversation.id"], result.threadId);
      assert.equal(span.error, false);
    }
  });

  test("a model call span has the model, the provider, the token counts and the finish reason", async () => {
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const chats = only(receiver.spans, "chat");
    assert.equal(chats[0]?.kind, "CLIENT");
    assert.equal(chats[0]?.name, "chat scripted:v1");
    assert.equal(chats[0]?.attributes["gen_ai.operation.name"], "chat");
    assert.equal(chats[0]?.attributes["gen_ai.provider.name"], "scripted");
    assert.equal(chats[0]?.attributes["gen_ai.request.model"], "scripted:v1");
    assert.equal(chats[0]?.attributes["gen_ai.response.model"], "scripted:v1");
    assert.equal(chats[0]?.attributes["gen_ai.usage.input_tokens"], 120);
    assert.equal(chats[0]?.attributes["gen_ai.usage.output_tokens"], 30);
    assert.deepEqual(chats[0]?.attributes["gen_ai.response.finish_reasons"], ["tool_calls"]);
    assert.equal(chats[1]?.attributes["gen_ai.usage.input_tokens"], 200);
    assert.equal(chats[1]?.attributes["gen_ai.usage.output_tokens"], 12);
    assert.deepEqual(chats[1]?.attributes["gen_ai.response.finish_reasons"], ["stop"]);
  });

  test("an execute span names the tool and the call, and a failing command is a normal result", async () => {
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const [tool] = only(receiver.spans, "execute_tool");
    assert.equal(tool?.name, "execute_tool execute");
    assert.equal(tool?.kind, "INTERNAL");
    assert.equal(tool?.attributes["gen_ai.operation.name"], "execute_tool");
    assert.equal(tool?.attributes["gen_ai.tool.name"], "execute");
    assert.equal(tool?.attributes["gen_ai.tool.call.id"], "call_0_0");
    assert.equal(tool?.error, false);
  });

  test("the metrics have the token counts and the durations", async () => {
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const metric = (name: string) => receiver.metrics.find((item) => item.name === name);
    const input = metric("gen_ai.client.inference.operation.input_tokens");
    const output = metric("gen_ai.client.inference.operation.output_tokens");
    assert.equal(input?.unit, "{token}");
    assert.equal(
      input?.points.reduce((sum, point) => sum + point.count, 0),
      2,
    );
    assert.equal(
      input?.points.reduce((sum, point) => sum + point.sum, 0),
      320,
    );
    assert.equal(
      output?.points.reduce((sum, point) => sum + point.sum, 0),
      42,
    );
    assert.equal(input?.points[0]?.attributes["gen_ai.provider.name"], "scripted");

    for (const [name, count] of [
      ["gen_ai.client.inference.duration", 2],
      ["gen_ai.execute_tool.duration", 1],
      ["gen_ai.invoke_agent.duration", 1],
    ] as const) {
      assert.equal(metric(name)?.unit, "s", name);
      assert.equal(
        metric(name)?.points.reduce((sum, point) => sum + point.count, 0),
        count,
        name,
      );
    }
    assert.equal(
      metric("gen_ai.execute_tool.duration")?.points[0]?.attributes["gen_ai.tool.name"],
      "execute",
    );
    assert.equal(
      receiver.metrics.some((item) => item.name === "gen_ai.client.token.usage"),
      false,
    );
  });

  test("prompts, commands and output are absent from spans by default", async () => {
    const result = await runCli(["run", "a private prompt"], {
      script: twoStepScript,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const everything = JSON.stringify(receiver.spans);
    for (const secret of ["a private prompt", "secret-output", COMMAND, "I run a command."]) {
      assert.ok(!everything.includes(secret), `${secret} is in the spans`);
    }
    for (const span of receiver.spans) {
      for (const key of Object.keys(span.attributes)) {
        assert.doesNotMatch(
          key,
          /input\.messages|output\.messages|system_instructions|tool\.call\.(arguments|result)/,
        );
      }
    }
  });

  test("SPAN_ONLY adds the prompts, the command, the output and the system instructions", async () => {
    const result = await runCli(["run", "a private prompt"], {
      script: twoStepScript,
      env: toTelemetry({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" }),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const [first] = only(receiver.spans, "chat");
    assert.match(String(first?.attributes["gen_ai.input.messages"]), /a private prompt/);
    assert.match(String(first?.attributes["gen_ai.system_instructions"]), /execute/);
    assert.match(String(first?.attributes["gen_ai.output.messages"]), /I run a command\./);
    const [tool] = only(receiver.spans, "execute_tool");
    assert.match(String(tool?.attributes["gen_ai.tool.call.arguments"]), /secret-output/);
    assert.match(String(tool?.attributes["gen_ai.tool.call.result"]), /secret-output/);
  });

  test("a content mode that the harness does not support is a configuration error", async () => {
    const result = await runCli(["run", "x"], {
      script: twoStepScript,
      env: toTelemetry({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "EVENT_ONLY" }),
    });
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT is "EVENT_ONLY"/);
    assert.equal(receiver.requests.length, 0);
  });

  test("a tool call that fails is an error on its span and its duration metric", async () => {
    const cli = startCli(["run", "run a long command"], {
      script: [
        { toolCalls: [{ name: "execute", args: { command: "sleep 60" } }] },
        { text: "Unreachable." },
      ],
      yieldSeconds: 30,
      env: toTelemetry(),
    });
    for (let waited = 0; !/^\$ sleep 60$/m.test(cli.output()); waited += 100) {
      assert.ok(waited < 240_000, "the command did not start");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const threadId = /^thread: (\S+)$/m.exec(cli.output())?.[1];
    assert.ok(threadId);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await destroySandboxOf(threadId);
    const result = await cli.result;
    assert.equal(result.exitCode, 1);

    const [tool] = only(receiver.spans, "execute_tool");
    assert.equal(tool?.error, true);
    assert.ok(tool?.attributes["error.type"]);
    const [run] = only(receiver.spans, "invoke_agent");
    assert.equal(run?.error, true);
    const duration = receiver.metrics.find((item) => item.name === "gen_ai.execute_tool.duration");
    assert.ok(duration?.points.some((point) => point.attributes["error.type"]));
  });

  test("a failed run has an error on the run span", async () => {
    const result = await runCli(["run", "run out of script"], {
      script: [{ toolCalls: [{ name: "execute", args: { command: "true" } }] }],
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 1);

    const [run] = only(receiver.spans, "invoke_agent");
    assert.equal(run?.error, true);
    assert.equal(run?.attributes["error.type"], "_OTHER");
    assert.equal(run?.attributes["minimal_harness.run.outcome"], "failed");
    assert.equal(run?.attributes["gen_ai.conversation.id"], result.threadId);
  });

  test("a run that stops at the limit has an error on the run span", async () => {
    const step = { toolCalls: [{ name: "execute", args: { command: "true" } }] };
    const result = await runCli(["run", "never stop"], {
      script: [step, step, step, step, step, { text: "unreachable" }],
      maxModelCalls: 2,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 3, result.stderr);

    const [run] = only(receiver.spans, "invoke_agent");
    assert.equal(run?.error, true);
    assert.equal(run?.attributes["error.type"], "GraphRecursionError");
    assert.equal(run?.attributes["minimal_harness.run.outcome"], "stopped_at_limit");
  });

  test("the default protocol is protobuf", async () => {
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual([...new Set(receiver.requests.map((request) => request.path))].sort(), [
      "/v1/metrics",
      "/v1/traces",
    ]);
    for (const request of receiver.requests) {
      assert.equal(request.contentType, "application/x-protobuf");
    }
  });

  test("a trace endpoint alone sends traces and no metrics", async () => {
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${receiver.endpoint}/v1/traces`,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(receiver.spans.length, 4);
    assert.equal(receiver.metrics.length, 0);
    assert.equal(result.stderr, "");
  });

  test("with no endpoint nothing is sent and the run completes", async () => {
    const result = await runCli(["run", "run a command"], { script: twoStepScript });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(receiver.requests.length, 0);
  });

  test("an endpoint that is not reachable does not fail the run or delay the exit", async () => {
    const dead = await OtlpReceiver.start();
    const endpoint = dead.endpoint;
    await dead.stop();

    const startedAt = Date.now();
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
    });
    const exitDelay = Date.now() - startedAt;

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^state: completed$/m);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
    const lines = result.stderr.split("\n").filter(Boolean);
    assert.ok(lines.length <= 1, result.stderr);
    assert.ok(exitDelay < 60_000, `exit took ${exitDelay} ms`);
  });

  test("an endpoint that does not answer does not hold the exit", async () => {
    const startedAt = Date.now();
    const result = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://10.255.255.1:4318" },
    });
    const total = Date.now() - startedAt;

    assert.equal(result.exitCode, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
    assert.ok(total < 30_000, `the run and the exit took ${total} ms`);
  });
});
