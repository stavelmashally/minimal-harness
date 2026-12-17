import {
  diag,
  DiagLogLevel,
  ROOT_CONTEXT,
  SpanKind,
  TraceFlags,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Histogram,
  type Span,
  type SpanStatus,
  type Tracer,
} from "@opentelemetry/api";
import { OTLPMetricExporter as JsonMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter as ProtoMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter as JsonTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as ProtoTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { Serialized } from "@langchain/core/load/serializable";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatGeneration, LLMResult } from "@langchain/core/outputs";
import type { RawUsage } from "./trajectory/cost.ts";
import type { CallEnd } from "./tool-gateway/call-records.ts";
import { ConfigError } from "./config.ts";
import { executeStateOf } from "./sandbox/process-manager.ts";
import type { RunOutcome, ThreadId } from "./types.ts";

/**
 * Every name that the OpenTelemetry GenAI conventions give us. The conventions are
 * `open-telemetry/semantic-conventions-genai` at tag v0.1.0 (status Development). The npm
 * package `@opentelemetry/semantic-conventions` still has the old names, so we do not use it.
 * When the conventions change, this table is the only place to edit.
 */
export const GENAI = {
  version: "0.1.0",
  operation: { chat: "chat", invokeAgent: "invoke_agent", executeTool: "execute_tool" },
  attr: {
    operationName: "gen_ai.operation.name",
    providerName: "gen_ai.provider.name",
    agentName: "gen_ai.agent.name",
    reasoningTokens: "gen_ai.usage.reasoning.output_tokens",
    responseId: "gen_ai.response.id",
    toolDefinitions: "gen_ai.tool.definitions",
    toolDescription: "gen_ai.tool.description",
    outputType: "gen_ai.output.type",
    stopSequences: "gen_ai.request.stop_sequences",
    numericRequest: {
      temperature: "gen_ai.request.temperature",
      max_tokens: "gen_ai.request.max_tokens",
      top_p: "gen_ai.request.top_p",
      top_k: "gen_ai.request.top_k",
      frequency_penalty: "gen_ai.request.frequency_penalty",
      presence_penalty: "gen_ai.request.presence_penalty",
      seed: "gen_ai.request.seed",
      n: "gen_ai.request.choice.count",
    },
    conversationId: "gen_ai.conversation.id",
    requestModel: "gen_ai.request.model",
    responseModel: "gen_ai.response.model",
    inputTokens: "gen_ai.usage.input_tokens",
    outputTokens: "gen_ai.usage.output_tokens",
    cacheReadInputTokens: "gen_ai.usage.cache_read.input_tokens",
    cacheWriteInputTokens: "gen_ai.usage.cache_write.input_tokens",
    finishReasons: "gen_ai.response.finish_reasons",
    toolName: "gen_ai.tool.name",
    toolCallId: "gen_ai.tool.call.id",
    toolType: "gen_ai.tool.type",
    errorType: "error.type",
    mcpMethodName: "mcp.method.name",
    // Opt-in content.
    inputMessages: "gen_ai.input.messages",
    outputMessages: "gen_ai.output.messages",
    systemInstructions: "gen_ai.system_instructions",
    toolCallArguments: "gen_ai.tool.call.arguments",
    toolCallResult: "gen_ai.tool.call.result",
    // Not in the conventions. The state of a run and of an `execute` call, for a reader who
    // filters on them. None of them holds content.
    runOutcome: "minimal_harness.run.outcome",
    executeExitCode: "minimal_harness.execute.exit_code",
    executeBackground: "minimal_harness.execute.background",
    // A gateway tool call: the tool server name from the configuration, and the ID and the
    // end state of its call record, which join the span to its row in `gateway_calls`.
    toolServer: "minimal_harness.tool_server.name",
    gatewayCallId: "minimal_harness.gateway.call_id",
    gatewayCallState: "minimal_harness.gateway.call_state",
  },
  metric: {
    inputTokens: "gen_ai.client.inference.operation.input_tokens",
    outputTokens: "gen_ai.client.inference.operation.output_tokens",
    inferenceDuration: "gen_ai.client.inference.duration",
    toolDuration: "gen_ai.execute_tool.duration",
    runDuration: "gen_ai.invoke_agent.duration",
  },
  unit: { token: "{token}", seconds: "s" },
  captureContentEnv: "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT",
  toolTypeFunction: "function",
  /** A tool that calls an external API from the agent side: a gateway tool. */
  toolTypeExtension: "extension",
  mcpToolsCall: "tools/call",
  tokenBuckets: [
    1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
  ],
  inferenceBuckets: [
    0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92,
  ],
  runBuckets: [
    0.1, 0.2, 0.4, 0.8, 1.6, 3.2, 6.4, 12.8, 25.6, 51.2, 102.4, 204.8, 409.6, 900, 1800, 3600, 7200,
    14400, 43200, 86400,
  ],
} as const;

const SERVICE_NAME = "minimal-harness";
const SCOPE = "minimal-harness";
/** The time that the CLI waits for the last export before it exits. */
const FLUSH_BOUND_MS = 3000;
/**
 * Ended spans go out within this time. A process that `kill -9` stops loses only the spans of
 * its last half second, so the trace that a resumed run links to has data.
 */
const EXPORT_DELAY_MS = 500;
const METRIC_INTERVAL_MS = 10_000;

type Protocol = "http/protobuf" | "http/json";

export interface TelemetryConfig {
  readonly traces: { readonly protocol: Protocol } | null;
  readonly metrics: { readonly protocol: Protocol } | null;
  readonly captureContent: boolean;
}

/** An endpoint for a signal turns that signal on. The standard variables name the endpoint. */
export function readTelemetryConfig(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const signal = (name: "TRACES" | "METRICS"): { protocol: Protocol } | null => {
    const endpoint = env[`OTEL_EXPORTER_OTLP_${name}_ENDPOINT`] || env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (!endpoint || env.OTEL_SDK_DISABLED === "true" || env[`OTEL_${name}_EXPORTER`] === "none") {
      return null;
    }
    const protocol = env[`OTEL_EXPORTER_OTLP_${name}_PROTOCOL`] || env.OTEL_EXPORTER_OTLP_PROTOCOL;
    if (!protocol || protocol === "http/protobuf") return { protocol: "http/protobuf" };
    if (protocol === "http/json") return { protocol: "http/json" };
    throw new ConfigError(
      `OTEL_EXPORTER_OTLP_PROTOCOL is "${protocol}". The harness supports http/protobuf and http/json.`,
    );
  };

  const mode = env[GENAI.captureContentEnv] || "NO_CONTENT";
  if (mode !== "NO_CONTENT" && mode !== "SPAN_ONLY") {
    throw new ConfigError(
      `${GENAI.captureContentEnv} is "${mode}". The harness supports NO_CONTENT and SPAN_ONLY. It does not send content as events.`,
    );
  }
  return {
    traces: signal("TRACES"),
    metrics: signal("METRICS"),
    captureContent: mode === "SPAN_ONLY",
  };
}

interface Instruments {
  readonly tracer: Tracer;
  readonly inputTokens: Histogram;
  readonly outputTokens: Histogram;
  readonly inferenceDuration: Histogram;
  readonly toolDuration: Histogram;
  readonly runDuration: Histogram;
}

interface Active {
  readonly instruments: Instruments;
  readonly captureContent: boolean;
  shutdown(): Promise<boolean>;
}

let active: Active | undefined;

const SIGNALS = ["SIGINT", "SIGTERM"] as const;
const signalHandlers = new Map<NodeJS.Signals, () => void>();

const seconds = (startedAt: number): number => (performance.now() - startedAt) / 1000;

const errorTypeOf = (error: unknown): string =>
  error instanceof Error && error.constructor.name !== "Error" ? error.constructor.name : "_OTHER";

/**
 * The status of a failed span. The text of an error can hold command output, prompt text and
 * internal addresses, so it goes into the span only when content capture is on. Otherwise the
 * status says "error" and `error.type` names the class.
 */
const errorStatus = (captureContent: boolean, message: string): SpanStatus =>
  captureContent ? { code: SpanStatusCode.ERROR, message } : { code: SpanStatusCode.ERROR };

/** The error of a run that a signal ended. */
class RunInterrupted extends Error {
  constructor(signal: NodeJS.Signals) {
    super(`The run was interrupted by ${signal}.`);
  }
}

function warnOnce(): () => void {
  let warned = false;
  return () => {
    if (warned) return;
    warned = true;
    console.error("warning: telemetry export failed. The run is not affected.");
  };
}

/** Turn telemetry on from the environment. With no endpoint set, nothing starts and nothing is sent. */
export function startTelemetry(env: NodeJS.ProcessEnv = process.env): void {
  const config = readTelemetryConfig(env);
  if (!config.traces && !config.metrics) return;
  endOnSignals();

  const warn = warnOnce();
  diag.setLogger(
    { error: warn, warn: () => {}, info: () => {}, debug: () => {}, verbose: () => {} },
    DiagLogLevel.ERROR,
  );

  const resource = resourceFromAttributes({
    "service.name": env.OTEL_SERVICE_NAME || SERVICE_NAME,
  });
  const timeoutMillis = env.OTEL_EXPORTER_OTLP_TIMEOUT ? undefined : FLUSH_BOUND_MS;

  const tracerProvider = new BasicTracerProvider({
    resource,
    spanProcessors: config.traces
      ? [
          new BatchSpanProcessor(
            config.traces.protocol === "http/json"
              ? new JsonTraceExporter({ timeoutMillis })
              : new ProtoTraceExporter({ timeoutMillis }),
            env.OTEL_BSP_SCHEDULE_DELAY ? {} : { scheduledDelayMillis: EXPORT_DELAY_MS },
          ),
        ]
      : [],
  });
  const meterProvider = new MeterProvider({
    resource,
    readers: config.metrics
      ? [
          new PeriodicExportingMetricReader({
            exporter:
              config.metrics.protocol === "http/json"
                ? new JsonMetricExporter({ timeoutMillis })
                : new ProtoMetricExporter({ timeoutMillis }),
            exportIntervalMillis: METRIC_INTERVAL_MS,
            exportTimeoutMillis: timeoutMillis,
          }),
        ]
      : [],
  });
  const meter = meterProvider.getMeter(SCOPE);
  const histogram = (name: string, unit: string, buckets: readonly number[]): Histogram =>
    meter.createHistogram(name, { unit, advice: { explicitBucketBoundaries: [...buckets] } });

  active = {
    captureContent: config.captureContent,
    instruments: {
      tracer: tracerProvider.getTracer(SCOPE),
      inputTokens: histogram(GENAI.metric.inputTokens, GENAI.unit.token, GENAI.tokenBuckets),
      outputTokens: histogram(GENAI.metric.outputTokens, GENAI.unit.token, GENAI.tokenBuckets),
      inferenceDuration: histogram(
        GENAI.metric.inferenceDuration,
        GENAI.unit.seconds,
        GENAI.inferenceBuckets,
      ),
      toolDuration: histogram(
        GENAI.metric.toolDuration,
        GENAI.unit.seconds,
        GENAI.inferenceBuckets,
      ),
      runDuration: histogram(GENAI.metric.runDuration, GENAI.unit.seconds, GENAI.runBuckets),
    },
    async shutdown() {
      removeSignalHandlers();
      const flushed = Promise.all([tracerProvider.shutdown(), meterProvider.shutdown()]).then(
        () => true,
        () => true,
      );
      const bound = new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), FLUSH_BOUND_MS).unref();
      });
      return Promise.race([flushed, bound]);
    },
  };
}

function removeSignalHandlers(): void {
  for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  signalHandlers.clear();
}

/**
 * Ctrl-C or SIGTERM ends the process before the run ends, and the trace would be lost. Close
 * the open runs as errors, send them within the usual bound, then give the signal back to
 * the process, so that it ends as it would have without telemetry.
 */
function endOnSignals(): void {
  for (const signal of SIGNALS) {
    const handler = (): void => {
      for (const runTrace of openTraces) runTrace.end("failed", new RunInterrupted(signal));
      void shutdownTelemetry().then(() => process.kill(process.pid, signal));
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
}

/**
 * Send what is still queued, within a short bound. It returns false when the endpoint did not
 * answer in time. An export that hangs can keep the process open, so the caller then exits.
 */
export async function shutdownTelemetry(): Promise<boolean> {
  const current = active;
  active = undefined;
  return current ? current.shutdown() : true;
}

/** The trace ID and the span ID of the run span of one run, as W3C hex text. */
export interface RunSpanRef {
  readonly traceId: string;
  readonly spanId: string;
}

/** One gateway tool call, from the `eval` call that made it. */
export interface GatewayCall {
  /** The tool call ID of the `eval` call. */
  readonly toolCallId: string;
  readonly server: string;
  readonly tool: string;
}

/** The span of one gateway tool call. The content functions run only when content capture is on. */
export interface GatewayCallSpan {
  describe(description: () => string): void;
  /** The call record of the call and the state that it ended with. */
  recorded(callId: string, state: CallEnd): void;
  succeeded(result: () => string): void;
  failed(errorType: string, message: () => string): void;
}

/** Opens the span of a gateway tool call, as a child of the span of its `eval` call. */
export type GatewayTracer = (call: GatewayCall, args: () => string) => GatewayCallSpan;

export interface RunTrace {
  /** Callbacks for the agent. They make the model call spans and the tool call spans. */
  readonly callbacks: BaseCallbackHandler[];
  /** The run span, for the link of a later resume. `undefined` when no trace is sent. */
  readonly ref: RunSpanRef | undefined;
  readonly gatewayCall: GatewayTracer;
  /** Close the trace. A second call does nothing. */
  end(outcome: RunOutcome, error?: unknown, answer?: string): void;
}

const NO_GATEWAY_SPAN: GatewayCallSpan = {
  describe: () => {},
  recorded: () => {},
  succeeded: () => {},
  failed: () => {},
};

export const noGatewayTracer: GatewayTracer = () => NO_GATEWAY_SPAN;

const NO_TRACE: RunTrace = {
  callbacks: [],
  ref: undefined,
  gatewayCall: noGatewayTracer,
  end: () => {},
};

/** The run traces that are still open, so a signal can end them. */
const openTraces = new Set<RunTrace>();

/**
 * Open the trace of one run. The thread ID is the conversation ID on every span. A resumed run
 * gives the run span of the interrupted run, and its run span links to it.
 */
export function startRunTrace(
  threadId: ThreadId,
  resumes: RunSpanRef | undefined,
  prompt: string | undefined,
  tools: readonly FunctionTool[],
): RunTrace {
  if (!active) return NO_TRACE;
  const { instruments, captureContent } = active;
  const base: Attributes = { [GENAI.attr.conversationId]: threadId };
  const startedAt = performance.now();
  const span = instruments.tracer.startSpan(`${GENAI.operation.invokeAgent} ${SERVICE_NAME}`, {
    kind: SpanKind.INTERNAL,
    attributes: {
      ...base,
      [GENAI.attr.operationName]: GENAI.operation.invokeAgent,
      [GENAI.attr.agentName]: SERVICE_NAME,
    },
    ...(resumes && { links: [{ context: { ...resumes, traceFlags: TraceFlags.SAMPLED } }] }),
  });
  if (captureContent) {
    span.setAttribute(GENAI.attr.toolDefinitions, toolDefinitions(tools));
    if (prompt !== undefined) {
      span.setAttribute(GENAI.attr.inputMessages, textMessage("user", prompt));
    }
  }
  const handler = new GenAiCallbackHandler(
    instruments,
    captureContent,
    base,
    trace.setSpan(ROOT_CONTEXT, span),
    tools,
  );
  let ended = false;
  const { traceId, spanId } = span.spanContext();
  const runTrace: RunTrace = {
    callbacks: [handler],
    ref: { traceId, spanId },
    gatewayCall: (call, args) => handler.startGatewayCall(call, args),
    end(outcome, error, answer) {
      if (ended) return;
      ended = true;
      openTraces.delete(runTrace);
      // A call that was still going when the run ended (a signal) closes as an error too.
      handler.endPending(error ?? new Error(outcome));
      const failed = outcome !== "completed";
      const errorType = failed ? errorTypeOf(error) : undefined;
      if (captureContent && !failed && answer !== undefined) {
        span.setAttribute(GENAI.attr.outputMessages, textMessage("assistant", answer));
      }
      span.setAttribute(GENAI.attr.runOutcome, outcome);
      if (errorType) span.setAttribute(GENAI.attr.errorType, errorType);
      if (failed) {
        span.setStatus(
          errorStatus(captureContent, error instanceof Error ? error.message : outcome),
        );
      }
      span.end();
      instruments.runDuration.record(seconds(startedAt), {
        [GENAI.attr.operationName]: GENAI.operation.invokeAgent,
        ...(errorType && { [GENAI.attr.errorType]: errorType }),
      });
    },
  };
  openTraces.add(runTrace);
  return runTrace;
}

interface Pending {
  readonly span: Span;
  readonly toolName?: string;
  readonly startedAt: number;
  readonly metricAttributes: Attributes;
}

function textMessage(role: "user" | "assistant", content: string): string {
  return JSON.stringify([{ role, parts: [{ type: "text", content }] }]);
}

const textOf = (message: BaseMessage): string => message.text;

/** The content shape that the conventions give for messages: a role and a list of parts. */
function messagePart(message: BaseMessage): { role: string; parts: unknown[] } {
  const type = message.type;
  if (type === "tool") {
    return {
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: (message as { tool_call_id?: string }).tool_call_id,
          response: textOf(message),
        },
      ],
    };
  }
  const parts: unknown[] = textOf(message) ? [{ type: "text", content: textOf(message) }] : [];
  for (const call of (message as { tool_calls?: { id?: string; name: string; args: unknown }[] })
    .tool_calls ?? []) {
    parts.push({ type: "tool_call", id: call.id, name: call.name, arguments: call.args });
  }
  return { role: type === "human" ? "user" : type === "ai" ? "assistant" : type, parts };
}

interface FunctionTool {
  type: string;
  function: { name: string; description?: string };
}

function toolDefinitions(tools: readonly FunctionTool[]): string {
  return JSON.stringify(tools.map((t) => ({ type: t.type, ...t.function })));
}

/** Only export known inference settings. Invocation parameters can include credentials. */
export function requestAttributes(params: Record<string, unknown>): Attributes {
  const attributes: Attributes = {};
  for (const [key, name] of Object.entries(GENAI.attr.numericRequest)) {
    const value = params[key];
    if (typeof value === "number" && Number.isFinite(value) && !(key === "n" && value === 1)) {
      attributes[name] = value;
    }
  }
  const stop = typeof params.stop === "string" ? [params.stop] : params.stop;
  if (Array.isArray(stop) && stop.length && stop.every((item) => typeof item === "string")) {
    attributes[GENAI.attr.stopSequences] = stop;
  }
  const format = (params.response_format as { type?: string } | undefined)?.type;
  if (format === "json_schema" || format === "json_object")
    attributes[GENAI.attr.outputType] = "json";
  if (format === "text") attributes[GENAI.attr.outputType] = "text";
  return attributes;
}

class GenAiCallbackHandler extends BaseCallbackHandler {
  name = "minimal-harness-genai";
  override awaitHandlers = true;
  private readonly instruments: Instruments;
  private readonly captureContent: boolean;
  private readonly base: Attributes;
  private readonly parent: Context;
  private readonly tools: readonly FunctionTool[];
  private readonly pending = new Map<string, Pending>();
  /** The context of each tool call span by tool call ID, for the gateway calls of an `eval` call. */
  private readonly toolContexts = new Map<string, Context>();
  private gatewayCalls = 0;

  constructor(
    instruments: Instruments,
    captureContent: boolean,
    base: Attributes,
    parent: Context,
    tools: readonly FunctionTool[],
  ) {
    super();
    this.instruments = instruments;
    this.captureContent = captureContent;
    this.base = base;
    this.parent = parent;
    this.tools = tools;
  }

  override handleChatModelStart(
    llm: Serialized,
    messages: BaseMessage[][],
    runId: string,
    _parentRunId?: string,
    extraParams?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const invocation = (extraParams?.invocation_params ?? {}) as Record<string, unknown>;
    const model = String(metadata?.ls_model_name ?? invocation.model ?? "");
    const provider = String(metadata?.ls_provider ?? llm.id.at(-1) ?? "unknown");
    const attributes: Attributes = {
      ...this.base,
      ...requestAttributes(invocation),
      [GENAI.attr.operationName]: GENAI.operation.chat,
      [GENAI.attr.providerName]: provider,
      ...(model && { [GENAI.attr.requestModel]: model }),
    };
    const span = this.instruments.tracer.startSpan(
      model ? `${GENAI.operation.chat} ${model}` : GENAI.operation.chat,
      { kind: SpanKind.CLIENT, attributes },
      this.parent,
    );
    if (this.captureContent) {
      // The scripted model binds the harness tools without reporting invocation parameters.
      const tools = Array.isArray(invocation.tools)
        ? invocation.tools.filter(
            (t) => t?.type === "function" && typeof t.function?.name === "string",
          )
        : provider === "scripted"
          ? this.tools
          : [];
      if (tools.length) span.setAttribute(GENAI.attr.toolDefinitions, toolDefinitions(tools));
      const [input = []] = messages;
      const system = input.filter((message) => message.type === "system");
      if (system.length > 0) {
        span.setAttribute(
          GENAI.attr.systemInstructions,
          JSON.stringify(system.map((message) => ({ type: "text", content: textOf(message) }))),
        );
      }
      span.setAttribute(
        GENAI.attr.inputMessages,
        JSON.stringify(input.filter((message) => message.type !== "system").map(messagePart)),
      );
    }
    this.pending.set(runId, {
      span,
      startedAt: performance.now(),
      metricAttributes: {
        [GENAI.attr.operationName]: GENAI.operation.chat,
        [GENAI.attr.providerName]: provider,
        ...(model && { [GENAI.attr.requestModel]: model }),
      },
    });
  }

  override handleLLMEnd(output: LLMResult, runId: string): void {
    const entry = this.take(runId);
    if (!entry) return;
    const generation = output.generations[0]?.[0] as ChatGeneration | undefined;
    const message = generation?.message;
    const usage = AIMessage.isInstance(message) ? message.usage_metadata : undefined;
    const meta = (message?.response_metadata ?? {}) as Record<string, unknown>;
    const responseModel = meta.model_name ?? meta.model;
    const finishReason =
      meta.finish_reason ?? meta.stop_reason ?? generation?.generationInfo?.finish_reason;
    if (message?.id && !message.id.startsWith("run-")) {
      entry.span.setAttribute(GENAI.attr.responseId, message.id);
    }

    if (typeof responseModel === "string") {
      entry.span.setAttribute(GENAI.attr.responseModel, responseModel);
    }
    if (typeof finishReason === "string") {
      entry.span.setAttribute(GENAI.attr.finishReasons, [finishReason]);
    }
    if (usage) {
      entry.span.setAttributes({
        [GENAI.attr.inputTokens]: usage.input_tokens,
        [GENAI.attr.outputTokens]: usage.output_tokens,
      });
      // LangChain can omit provider details such as OpenRouter cache writes.
      const raw: RawUsage | undefined = output.llmOutput?.tokenUsage;
      const reasoning =
        usage.output_token_details?.reasoning ?? raw?.completion_tokens_details?.reasoning_tokens;
      const read =
        usage.input_token_details?.cache_read ?? raw?.prompt_tokens_details?.cached_tokens;
      const write =
        usage.input_token_details?.cache_creation ?? raw?.prompt_tokens_details?.cache_write_tokens;
      if (reasoning !== undefined) entry.span.setAttribute(GENAI.attr.reasoningTokens, reasoning);
      if (read !== undefined) entry.span.setAttribute(GENAI.attr.cacheReadInputTokens, read);
      if (write !== undefined) entry.span.setAttribute(GENAI.attr.cacheWriteInputTokens, write);
      const attributes = {
        ...entry.metricAttributes,
        ...(typeof responseModel === "string" && { [GENAI.attr.responseModel]: responseModel }),
      };
      this.instruments.inputTokens.record(usage.input_tokens, attributes);
      this.instruments.outputTokens.record(usage.output_tokens, attributes);
    }
    if (this.captureContent && message) {
      const result = messagePart(message);
      entry.span.setAttribute(GENAI.attr.outputMessages, JSON.stringify([result]));
    }
    this.finish(entry, this.instruments.inferenceDuration);
  }

  override handleLLMError(error: Error, runId: string): void {
    const entry = this.take(runId);
    if (!entry) return;
    // A call that failed used no tokens that we know of. The conventions say to record 0.
    const attributes = { ...entry.metricAttributes, [GENAI.attr.errorType]: errorTypeOf(error) };
    this.instruments.inputTokens.record(0, attributes);
    this.instruments.outputTokens.record(0, attributes);
    this.fail(entry, error, this.instruments.inferenceDuration);
  }

  /** Close the calls that never ended. Only a signal leaves any. */
  endPending(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const [runId, entry] of this.pending) {
      this.pending.delete(runId);
      this.fail(
        entry,
        failure,
        entry.toolName ? this.instruments.toolDuration : this.instruments.inferenceDuration,
      );
    }
  }

  override handleToolStart(
    tool: Serialized,
    input: string,
    runId: string,
    _parentRunId?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): void {
    const name = runName ?? tool.id.at(-1) ?? "unknown";
    const attributes: Attributes = {
      ...this.base,
      [GENAI.attr.operationName]: GENAI.operation.executeTool,
      [GENAI.attr.agentName]: SERVICE_NAME,
      [GENAI.attr.toolName]: name,
      [GENAI.attr.toolType]: GENAI.toolTypeFunction,
      ...(toolCallId && { [GENAI.attr.toolCallId]: toolCallId }),
    };
    const span = this.instruments.tracer.startSpan(
      `${GENAI.operation.executeTool} ${name}`,
      { kind: SpanKind.INTERNAL, attributes },
      this.parent,
    );
    if (toolCallId) this.toolContexts.set(toolCallId, trace.setSpan(this.parent, span));
    if (this.captureContent) {
      span.setAttribute(GENAI.attr.toolCallArguments, input);
      const description = this.tools.find((t) => t.function.name === name)?.function.description;
      if (description) span.setAttribute(GENAI.attr.toolDescription, description);
    }
    this.pending.set(runId, {
      span,
      toolName: name,
      startedAt: performance.now(),
      metricAttributes: {
        [GENAI.attr.operationName]: GENAI.operation.executeTool,
        [GENAI.attr.toolName]: name,
      },
    });
  }

  override handleToolEnd(output: unknown, runId: string): void {
    const entry = this.take(runId);
    if (!entry) return;
    const text = typeof output === "string" ? output : ((output as BaseMessage)?.text ?? "");
    if (this.captureContent) entry.span.setAttribute(GENAI.attr.toolCallResult, text);
    if (entry.toolName === "execute") {
      // The result state of a command, with no content. A non-zero exit code is a normal result.
      const { exitCode, background } = executeStateOf(text);
      if (exitCode !== undefined) entry.span.setAttribute(GENAI.attr.executeExitCode, exitCode);
      entry.span.setAttribute(GENAI.attr.executeBackground, background);
    }
    this.finish(entry, this.instruments.toolDuration);
  }

  override handleToolError(error: Error, runId: string): void {
    const entry = this.take(runId);
    if (entry) this.fail(entry, error, this.instruments.toolDuration);
  }

  /**
   * The parent is found by the tool call ID of the `eval` call, not by the active context: the
   * host call comes from a worker thread message, which carries no context. The context stays
   * after the `eval` span ends, so a call that ends later (for example after the eval time
   * limit) still gets its parent.
   */
  startGatewayCall(call: GatewayCall, args: () => string): GatewayCallSpan {
    const attributes: Attributes = {
      ...this.base,
      [GENAI.attr.operationName]: GENAI.operation.executeTool,
      [GENAI.attr.agentName]: SERVICE_NAME,
      [GENAI.attr.toolName]: call.tool,
      [GENAI.attr.toolType]: GENAI.toolTypeExtension,
      [GENAI.attr.mcpMethodName]: GENAI.mcpToolsCall,
      [GENAI.attr.toolServer]: call.server,
    };
    const span = this.instruments.tracer.startSpan(
      `${GENAI.operation.executeTool} ${call.tool}`,
      { kind: SpanKind.CLIENT, attributes },
      this.toolContexts.get(call.toolCallId) ?? this.parent,
    );
    if (this.captureContent) span.setAttribute(GENAI.attr.toolCallArguments, args());
    // A key of its own in `pending`, so that a signal also ends a gateway call that is in flight.
    const key = `gateway:${++this.gatewayCalls}`;
    this.pending.set(key, {
      span,
      toolName: call.tool,
      startedAt: performance.now(),
      metricAttributes: {
        [GENAI.attr.operationName]: GENAI.operation.executeTool,
        [GENAI.attr.toolName]: call.tool,
      },
    });
    return {
      describe: (description) => {
        if (this.captureContent) span.setAttribute(GENAI.attr.toolDescription, description());
      },
      recorded: (callId, state) => {
        span.setAttributes({
          [GENAI.attr.gatewayCallId]: callId,
          [GENAI.attr.gatewayCallState]: state,
        });
      },
      succeeded: (result) => {
        const entry = this.take(key);
        if (!entry) return;
        if (this.captureContent) span.setAttribute(GENAI.attr.toolCallResult, result());
        this.finish(entry, this.instruments.toolDuration);
      },
      failed: (errorType, message) => {
        const entry = this.take(key);
        if (!entry) return;
        this.failWith(
          entry,
          errorType,
          this.captureContent ? message() : "",
          this.instruments.toolDuration,
        );
      },
    };
  }

  private take(runId: string): Pending | undefined {
    const entry = this.pending.get(runId);
    this.pending.delete(runId);
    return entry;
  }

  private finish(entry: Pending, duration: Histogram): void {
    entry.span.end();
    duration.record(seconds(entry.startedAt), entry.metricAttributes);
  }

  private fail(entry: Pending, error: Error, duration: Histogram): void {
    this.failWith(entry, errorTypeOf(error), error.message, duration);
  }

  private failWith(entry: Pending, errorType: string, message: string, duration: Histogram): void {
    entry.span.setAttribute(GENAI.attr.errorType, errorType);
    entry.span.setStatus(errorStatus(this.captureContent, message));
    entry.span.end();
    duration.record(seconds(entry.startedAt), {
      ...entry.metricAttributes,
      [GENAI.attr.errorType]: errorType,
    });
  }
}
