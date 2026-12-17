import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { readTelemetryConfig, requestAttributes } from "../src/telemetry.ts";
import { runCli, startCli, type CliOptions } from "./helpers/cli.ts";
import { OtlpReceiver, type Span } from "./helpers/otlp.ts";
import { destroyTrackedSandboxes, destroySandboxOf, sandboxIdOf } from "./helpers/services.ts";

afterEach(destroyTrackedSandboxes);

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
    usage: {
      inputTokens: 120,
      outputTokens: 30,
      cachedInputTokens: 42,
      cacheWriteTokens: 13,
      reasoningTokens: 7,
    },
  },
  { text: "The command ended.", usage: { inputTokens: 200, outputTokens: 12 } },
];

const only = (spans: Span[], prefix: string): Span[] =>
  spans.filter((span) => span.name === prefix || span.name.startsWith(`${prefix} `));

/**
 * A run with a failing tool call and a failing model call. The sandbox is destroyed during
 * `sleep 60`, so the tool call throws. Then the model call fails on all 3 attempts.
 */
async function runWithFailures(env: Record<string, string>) {
  const cli = startCli(["run", "a private prompt"], {
    script: [
      { toolCalls: [{ name: "execute", args: { command: "sleep 60" } }] },
      { text: "Unreachable.", failTimes: 3 },
    ],
    yieldSeconds: 30,
    env,
  });
  for (let waited = 0; !/^\$ sleep 60$/m.test(cli.output()); waited += 100) {
    assert.ok(waited < 240_000, "the command did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const threadId = /^thread: (\S+)$/m.exec(cli.output())?.[1];
  assert.ok(threadId);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const sandboxId = await sandboxIdOf(threadId);
  await destroySandboxOf(threadId);
  const result = await cli.result;
  assert.equal(result.exitCode, 1, result.stderr);
  assert.match(result.stderr, /fails on purpose/, "the model call failed");
  return { threadId, sandboxId };
}

describe("telemetry", () => {
  test("only standard inference settings go into request attributes", () => {
    assert.deepEqual(
      requestAttributes({
        temperature: 0,
        max_tokens: 512,
        top_k: 10,
        top_p: 0.9,
        seed: 0,
        frequency_penalty: 0.2,
        presence_penalty: 0.1,
        n: 2,
        stop: "END",
        response_format: { type: "json_schema" },
        apiKey: "secret",
        user: "private",
      }),
      {
        "gen_ai.request.temperature": 0,
        "gen_ai.request.max_tokens": 512,
        "gen_ai.request.top_k": 10,
        "gen_ai.request.top_p": 0.9,
        "gen_ai.request.seed": 0,
        "gen_ai.request.frequency_penalty": 0.2,
        "gen_ai.request.presence_penalty": 0.1,
        "gen_ai.request.choice.count": 2,
        "gen_ai.request.stop_sequences": ["END"],
        "gen_ai.output.type": "json",
      },
    );
    assert.deepEqual(requestAttributes({ n: 1, stop: [], tools: [], temperature: undefined }), {});
  });

  test("the endpoint does not select the content policy", () => {
    for (const endpoint of ["http://phoenix:6006", receiver.endpoint]) {
      const env = { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint };
      assert.equal(readTelemetryConfig(env).captureContent, false);
      for (const mode of ["", "NO_CONTENT", "SPAN_ONLY"]) {
        assert.equal(
          readTelemetryConfig({ ...env, OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: mode })
            .captureContent,
          mode === "SPAN_ONLY",
        );
      }
    }
  });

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
    assert.equal(run?.name, "invoke_agent minimal-harness");
    assert.equal(run?.attributes["gen_ai.agent.name"], "minimal-harness");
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
    assert.equal(chats[0]?.attributes["gen_ai.usage.cache_read.input_tokens"], 42);
    assert.equal(chats[0]?.attributes["gen_ai.usage.cache_write.input_tokens"], 13);
    assert.equal(chats[0]?.attributes["gen_ai.usage.reasoning.output_tokens"], 7);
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

  test("an execute span has the exit code and whether the command went to the background", async () => {
    const result = await runCli(["run", "three commands"], {
      script: [
        { toolCalls: [{ name: "execute", args: { command: COMMAND } }] },
        { toolCalls: [{ name: "execute", args: { command: "true" } }] },
        { toolCalls: [{ name: "execute", args: { command: "sleep 30" } }] },
        { text: "Done." },
      ],
      yieldSeconds: 2,
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const callId = (span: Span): string => String(span.attributes["gen_ai.tool.call.id"]);
    const tools = only(receiver.spans, "execute_tool").sort((a, b) =>
      callId(a).localeCompare(callId(b)),
    );
    assert.equal(tools.length, 3);
    assert.deepEqual(
      tools.map((tool) => [
        tool.attributes["minimal_harness.execute.exit_code"],
        tool.attributes["minimal_harness.execute.background"],
        tool.error,
      ]),
      [
        [7, false, false],
        [0, false, false],
        [undefined, true, false],
      ],
    );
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

    const everything = receiver.payloads.join("\n");
    assert.ok(everything.includes("minimal-harness"), "the receiver kept the whole payload");
    for (const secret of ["a private prompt", "secret-output", COMMAND, "I run a command."]) {
      assert.ok(!everything.includes(secret), `${secret} is in the payload`);
    }
    for (const span of receiver.spans) {
      for (const key of Object.keys(span.attributes)) {
        assert.doesNotMatch(
          key,
          /input\.messages|output\.messages|system_instructions|tool\.(definitions|description)|tool\.call\.(arguments|result)/,
        );
      }
    }
  });

  test("errors carry no text by default: not in a status, an event or any other field", async () => {
    const { sandboxId } = await runWithFailures(toTelemetry());

    const everything = receiver.payloads.join("\n");
    for (const leak of [
      "a private prompt",
      "sleep 60",
      "fails on purpose",
      "execute failed",
      sandboxId,
      "not found",
      "localhost",
    ]) {
      assert.ok(
        !everything.toLowerCase().includes(leak.toLowerCase()),
        `${leak} is in the payload`,
      );
    }
    const failed = receiver.spans.filter((span) => span.error);
    for (const name of ["invoke_agent", "chat", "execute_tool"]) {
      assert.ok(
        failed.some((span) => only([span], name).length === 1),
        `a failed ${name} span exists`,
      );
    }
    for (const span of receiver.spans) {
      assert.equal(span.statusMessage, undefined, `${span.name} has a status message`);
      assert.deepEqual(span.events, [], `${span.name} has events`);
    }
    for (const span of failed) assert.ok(span.attributes["error.type"], `${span.name}: error.type`);
  });

  test("SPAN_ONLY puts the error text in the status", async () => {
    await runWithFailures(toTelemetry({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" }));

    const messages = receiver.spans.filter((span) => span.error).map((span) => span.statusMessage);
    assert.ok(messages.length >= 3);
    assert.ok(
      messages.every((message) => message),
      "every failed span has a message",
    );
    assert.ok(messages.some((message) => /fails on purpose/.test(message ?? "")));
  });

  test("a model call that fails records 0 tokens, with the error type", async () => {
    await runWithFailures(toTelemetry());

    for (const name of [
      "gen_ai.client.inference.operation.input_tokens",
      "gen_ai.client.inference.operation.output_tokens",
    ]) {
      const failed = receiver.metrics
        .filter((metric) => metric.name === name)
        .flatMap((metric) => metric.points)
        .filter((point) => point.attributes["error.type"]);
      assert.equal(
        failed.reduce((sum, point) => sum + point.count, 0),
        3,
        `${name}: one point for each failed attempt`,
      );
      assert.equal(
        failed.reduce((sum, point) => sum + point.sum, 0),
        0,
        name,
      );
    }
  });

  test("SPAN_ONLY adds the prompts, the command, the output and the system instructions", async () => {
    const result = await runCli(["run", "a private prompt"], {
      script: twoStepScript,
      env: toTelemetry({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" }),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const [run] = only(receiver.spans, "invoke_agent");
    assert.deepEqual(JSON.parse(String(run?.attributes["gen_ai.input.messages"])), [
      { role: "user", parts: [{ type: "text", content: "a private prompt" }] },
    ]);
    assert.deepEqual(JSON.parse(String(run?.attributes["gen_ai.output.messages"])), [
      { role: "assistant", parts: [{ type: "text", content: "The command ended." }] },
    ]);
    const tools = JSON.parse(String(run?.attributes["gen_ai.tool.definitions"]));
    assert.deepEqual(
      tools.map((t: { name: string }) => t.name),
      ["eval", "execute"],
    );
    for (const span of receiver.spans) {
      assert.equal(span.attributes["input.value"], undefined);
      assert.equal(span.attributes["output.value"], undefined);
    }
    const [first] = only(receiver.spans, "chat");
    assert.equal(
      first?.attributes["gen_ai.tool.definitions"],
      run?.attributes["gen_ai.tool.definitions"],
    );
    assert.match(String(first?.attributes["gen_ai.input.messages"]), /a private prompt/);
    assert.match(String(first?.attributes["gen_ai.system_instructions"]), /execute/);
    assert.match(String(first?.attributes["gen_ai.output.messages"]), /I run a command\./);
    const [tool] = only(receiver.spans, "execute_tool");
    assert.ok(tool?.attributes["gen_ai.tool.description"]);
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
    assert.equal(run?.attributes["error.type"], "ModelCallLimitMiddlewareError");
    assert.equal(run?.attributes["minimal_harness.run.outcome"], "stopped_at_limit");
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`${signal} ends the run span and sends the trace`, async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const startedAt = Date.now();
      cli.child.kill(signal);
      const result = await cli.result;

      assert.equal(result.signal, signal, "the signal still ends the process");
      assert.ok(Date.now() - startedAt < 10_000);
      assert.equal(new Set(receiver.spans.map((span) => span.traceId)).size, 1);
      const [run] = only(receiver.spans, "invoke_agent");
      assert.equal(run?.error, true);
      assert.equal(run?.attributes["minimal_harness.run.outcome"], "failed");
      assert.equal(run?.attributes["error.type"], "RunInterrupted");
      assert.equal(run?.attributes["gen_ai.conversation.id"], result.threadId);
      const [tool] = only(receiver.spans, "execute_tool");
      assert.equal(tool?.error, true, "the call in progress ends as an error");
      assert.equal(only(receiver.spans, "chat").length, 1);
    });
  }

  test("a run on a continued thread is its own trace with the same conversation ID", async () => {
    const first = await runCli(["run", "run a command"], {
      script: twoStepScript,
      env: toTelemetry(),
    });
    assert.equal(first.exitCode, 0, first.stderr);
    assert.ok(first.threadId);
    const firstTrace = new Set(receiver.spans.map((span) => span.traceId));

    const second = await runCli(["run", "again", "--thread", first.threadId], {
      script: [...twoStepScript, { text: "Done again." }],
      env: toTelemetry(),
    });
    assert.equal(second.exitCode, 0, second.stderr);
    assert.equal(second.threadId, first.threadId);

    const later = receiver.spans.filter((span) => !firstTrace.has(span.traceId));
    assert.equal(firstTrace.size, 1);
    assert.equal(new Set(later.map((span) => span.traceId)).size, 1);
    assert.equal(only(later, "invoke_agent").length, 1);
    assert.equal(only(later, "chat").length, 1);
    for (const span of receiver.spans) {
      assert.equal(span.attributes["gen_ai.conversation.id"], first.threadId);
    }
  });

  test("a model call that is tried again has one chat span for each attempt", async () => {
    const result = await runCli(["run", "survive a fault"], {
      script: [{ text: "Done.", failTimes: 2 }],
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const chats = only(receiver.spans, "chat");
    assert.deepEqual(
      chats.map((span) => span.error),
      [true, true, false],
    );
    assert.equal(only(receiver.spans, "invoke_agent")[0]?.error, false);
  });

  test("an eval call is an execute_tool eval span", async () => {
    const result = await runCli(["run", "compute"], {
      script: [{ toolCalls: [{ name: "eval", args: { code: "21 * 2" } }] }, { text: "Done." }],
      env: toTelemetry(),
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const [tool] = only(receiver.spans, "execute_tool");
    assert.equal(tool?.name, "execute_tool eval");
    assert.equal(tool?.attributes["gen_ai.tool.name"], "eval");
    assert.equal(tool?.error, false);
    assert.ok(!receiver.payloads.join("\n").includes("21 * 2"), "the code is not in the spans");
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

  test("with no endpoint nothing is sent, not even to the default OTLP address", async (t) => {
    // The exporters send to localhost:4318 when nothing else is set. Listen there, so that a
    // harness that turned telemetry on without an endpoint would be caught.
    const standard = await OtlpReceiver.start(4318).catch(() => undefined);
    if (!standard) return t.skip("port 4318 is in use on this host");
    try {
      const result = await runCli(["run", "run a command"], { script: twoStepScript });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.deepEqual(standard.requests, []);
    } finally {
      await standard.stop();
    }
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
