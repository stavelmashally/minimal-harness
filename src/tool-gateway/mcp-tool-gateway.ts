import {
  Client,
  isJSONRPCRequest,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type jsonSchemaValidator,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import { ArgumentChecker } from "./argument-check.ts";
import type { CallEnd, CallRecords } from "./call-records.ts";
import type { ToolServerConfig } from "../config.ts";
import {
  GatewayError,
  type CallContext,
  type JsonValue,
  type ToolDescription,
  type ToolGateway,
  type ToolServerSummary,
} from "./tool-gateway.ts";
import { noGatewayTracer, type GatewayCallSpan, type GatewayTracer } from "../telemetry.ts";
import { signatureOf } from "./tool-signature.ts";

/** Connect and list the tools within this time. A tool server that is down must not hold up eval code. */
const CONNECT_TIMEOUT_MS = 5_000;

/** After a failed connection, calls fail at once for this long, so a loop does not wait for each call. */
const DOWN_COOLDOWN_MS = 10_000;

/** An argument check that runs longer fails. A sane schema checks in microseconds. */
const CHECK_TIMEOUT_MS = 2_000;

/** One response of a tool server, a tool list or a tool result, can have this many bytes. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * At most this many calls run at once, and the others wait. A large result costs the harness
 * several MB while the gateway reads it, so the bound keeps that memory flat however many
 * calls eval code starts.
 */
const MAX_PARALLEL_CALLS = 16;

const REDACTED = "[redacted]";

/** A result nested deeper than this is refused, so the scrubber stays far from the end of the stack. */
const MAX_RESULT_DEPTH = 512;

/**
 * The client compiles and runs each `outputSchema` of a tool server on this thread, and a
 * schema `pattern` can backtrack for hours. The gateway does not check results: a result goes
 * to eval code, which trusts it no more than the server. So the client gets a validator that
 * compiles nothing and accepts each value.
 */
const NO_VALIDATION: jsonSchemaValidator = {
  getValidator: () => (input) => ({ valid: true, data: input as never, errorMessage: undefined }),
};

interface ToolInfo {
  readonly description: string | undefined;
  readonly inputSchema: JsonValue;
  readonly outputSchema: JsonValue | undefined;
  /** The key of the input schema in the argument checker. A new connection gives new keys. */
  readonly schemaKey: string;
}

interface Connection {
  readonly client: Client;
  readonly tools: ReadonlyMap<string, ToolInfo>;
  /** A response was larger than `MAX_RESPONSE_BYTES`, so the gateway closed the connection. */
  readonly tooLarge: () => boolean;
}

interface ServerState {
  readonly config: ToolServerConfig;
  readonly permitted: ReadonlySet<string>;
  connection: Promise<Connection> | undefined;
  down: { readonly until: number; readonly error: GatewayError } | undefined;
}

export interface McpToolGatewayOptions {
  readonly servers: readonly ToolServerConfig[];
  /** The environment that holds the tokens. Only the gateway reads it. */
  readonly env: NodeJS.ProcessEnv;
  readonly records: CallRecords;
  /** Makes a span for each call. The default makes none. */
  readonly trace?: GatewayTracer;
}

const causeText = (error: unknown): string => {
  const parts: string[] = [];
  for (let e: unknown = error, depth = 0; e !== undefined && depth < 4; depth++) {
    if (e instanceof Error) {
      parts.push(e.message || (e as { code?: string }).code || e.name);
      e = e.cause;
    } else {
      parts.push(String(e));
      break;
    }
  }
  return [...new Set(parts.filter((part) => part !== ""))].join(": ");
};

/** Wait for a promise, but give up when the signal aborts. */
const abortable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const stop = () => reject(new GatewayError("aborted", "The call was stopped."));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });

export class McpToolGateway implements ToolGateway {
  private readonly byName = new Map<string, ServerState>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly records: CallRecords;
  private readonly trace: GatewayTracer;
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly checker = new ArgumentChecker(CHECK_TIMEOUT_MS);
  private readonly secrets: RegExp | undefined;
  private endWriteFailed = false;
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(options: McpToolGatewayOptions) {
    this.env = options.env;
    this.records = options.records;
    this.trace = options.trace ?? noGatewayTracer;
    this.secrets = secretPattern(options.servers, options.env);
    for (const config of options.servers) {
      if (config.tools.length === 0) continue;
      this.byName.set(config.name, {
        config,
        permitted: new Set(config.tools),
        connection: undefined,
        down: undefined,
      });
    }
  }

  servers(): readonly ToolServerSummary[] {
    return [...this.byName.values()].map(({ config }) => ({
      name: config.name,
      description: config.description,
      tools: config.tools,
    }));
  }

  async describe(
    server: string,
    tool: string | undefined,
    signal: AbortSignal,
  ): Promise<ToolDescription[]> {
    const state = this.permittedServer(server);
    if (tool !== undefined) this.permittedTool(state, tool);
    const { tools } = await this.connected(state, signal);
    const names = tool === undefined ? state.config.tools : [tool];
    return names.flatMap((name) => {
      const info = tools.get(name);
      if (info === undefined) {
        if (tool !== undefined) throw this.missingTool(state, name);
        return [];
      }
      return [
        {
          server,
          name,
          description: this.scrub(info.description ?? ""),
          signature: this.scrub(signatureOf({ server, tool: name, ...info })),
          inputSchema: info.inputSchema,
        },
      ];
    });
  }

  async call(
    server: string,
    tool: string,
    args: unknown,
    context: CallContext,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    const span = this.trace({ toolCallId: context.toolCallId, server, tool }, () =>
      this.scrub(JSON.stringify(args ?? {})),
    );
    // The span ends inside the tracked promise, so `close` also waits for it.
    const running = this.callChecked(server, tool, args ?? {}, context, signal, span).then(
      (result) => {
        span.succeeded(() => this.scrub(JSON.stringify(result)));
        return result;
      },
      (error: unknown) => {
        span.failed(error instanceof GatewayError ? error.kind : "_OTHER", () =>
          this.scrub(causeText(error)),
        );
        throw error;
      },
    );
    this.inFlight.add(running);
    try {
      return await running;
    } finally {
      this.inFlight.delete(running);
    }
  }

  private async callChecked(
    server: string,
    tool: string,
    args: unknown,
    context: CallContext,
    signal: AbortSignal,
    span: GatewayCallSpan,
  ): Promise<JsonValue> {
    const state = this.permittedServer(server);
    this.permittedTool(state, tool);
    await this.takePlace(signal);
    try {
      return await this.callPermitted(
        state,
        tool,
        args,
        { ...context, server, tool },
        signal,
        span,
      );
    } finally {
      this.leavePlace();
    }
  }

  /** Wait for one of the `MAX_PARALLEL_CALLS` places. A call stopped while it waits takes none. */
  private takePlace(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new GatewayError("aborted", "The call was stopped."));
    if (this.running < MAX_PARALLEL_CALLS) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiting.splice(this.waiting.indexOf(enter), 1);
        reject(new GatewayError("aborted", "The call was stopped."));
      };
      // The place passes from the call that leaves to this one, so `running` stays the same.
      const enter = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(enter);
    });
  }

  private leavePlace(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.inFlight);
    this.checker.close();
    const closing = [...this.byName.values()].map(async (state) => {
      const connection = await state.connection?.catch(() => undefined);
      await connection?.client.close().catch(() => undefined);
    });
    await Promise.allSettled(closing);
  }

  private permittedServer(server: string): ServerState {
    const state = this.byName.get(server);
    if (state === undefined) {
      const known = [...this.byName.keys()].join(", ") || "none";
      throw new GatewayError(
        "not_permitted",
        `The tool server "${server}" is not available to eval code. Tool servers: ${known}.`,
      );
    }
    return state;
  }

  private permittedTool(state: ServerState, tool: string): void {
    if (!state.permitted.has(tool)) {
      throw new GatewayError(
        "not_permitted",
        `The tool "${tool}" is not permitted on the tool server "${state.config.name}". Permitted tools: ${state.config.tools.join(", ")}.`,
      );
    }
  }

  private missingTool(state: ServerState, tool: string): GatewayError {
    return new GatewayError(
      "tool_error",
      `The tool server "${state.config.name}" has no tool "${tool}".`,
    );
  }

  /**
   * Check the call, then write `started`, send the request, and write how it ended. A call
   * with no row never went out. A row that is `started` or `unknown` may have reached the
   * server, and a call that the eval limit stops just before the send also has one.
   */
  private async callPermitted(
    state: ServerState,
    tool: string,
    args: unknown,
    call: { threadId: string; toolCallId: string; server: string; tool: string },
    signal: AbortSignal,
    span: GatewayCallSpan,
  ): Promise<JsonValue> {
    const connection = await this.connected(state, signal);
    const info = connection.tools.get(tool);
    if (info === undefined) throw this.missingTool(state, tool);
    const description = info.description;
    if (description) span.describe(() => this.scrub(description));
    await this.checkArguments(state, tool, info, args, signal);

    const callId = randomUUID();
    try {
      await this.records.start({ callId, ...call });
    } catch {
      throw new GatewayError(
        "unavailable",
        "The call record could not be written, so the call was not made.",
      );
    }
    let end: CallEnd = "unknown";
    const started = new Date();
    let value: JsonValue | undefined;
    let failure: GatewayError | undefined;
    try {
      const result = await connection.client.callTool(
        { name: tool, arguments: args as Record<string, unknown> },
        {
          signal,
          timeout: state.config.timeoutSeconds * 1000,
          // A definition with no `outputSchema`: the client then applies no output contract
          // and passes each result through, with or without `structuredContent`.
          toolDefinition: { name: tool, inputSchema: info.inputSchema } as Tool,
        },
      );
      end = result.isError ? "failed" : "succeeded";
      value = this.resultOf(state, tool, result);
      return value;
    } catch (error) {
      // `failed` is only an error answer of the server. With no output contract, the client
      // throws a `ProtocolError` after the send only for a JSON-RPC error response. Any other
      // error (a malformed result, a lost connection, a timeout) leaves the result unknown.
      if (error instanceof ProtocolError) end = "failed";
      if (connection.tooLarge()) {
        this.reset(state);
        failure = this.tooLarge(state);
      } else {
        failure = this.failure(state, error, signal, state.config.timeoutSeconds);
      }
      throw failure;
    } finally {
      // If this write fails, the row stays `started`: the safe reading, since the call went out.
      await this.records
        .end(callId, end, { started, args, result: value, error: failure?.message })
        .catch((error: unknown) => this.endWriteFailure(error));
      span.recorded(callId, end);
    }
  }

  /** Log the first failed write of a call end. One failure tells the operator enough. */
  private endWriteFailure(error: unknown): void {
    if (this.endWriteFailed) return;
    this.endWriteFailed = true;
    console.error(
      `The tool gateway could not write how a tool call ended, so its call record stays started. ${causeText(error)}`,
    );
  }

  private async checkArguments(
    state: ServerState,
    tool: string,
    info: ToolInfo,
    args: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    const name = `tools.${state.config.name}.${tool}`;
    const result = await abortable(
      this.checker.check(info.schemaKey, info.inputSchema, args, signal),
      signal,
    );
    switch (result.kind) {
      case "valid":
        return;
      case "invalid":
        throw new GatewayError(
          "invalid_arguments",
          `The arguments for ${name} are not valid. ${this.scrub(result.problem)}`,
        );
      case "uncheckable":
        throw new GatewayError(
          "tool_error",
          `The tool server "${state.config.name}" gave the tool "${tool}" an input schema that the gateway cannot check, so the call was not made.`,
        );
      case "stopped":
        throw new GatewayError(
          "tool_error",
          `The arguments for ${name} could not be checked against its input schema, so the call was not made. ${result.reason}`,
        );
    }
  }

  private tooLarge(state: ServerState): GatewayError {
    return new GatewayError(
      "unavailable",
      `A response of the tool server "${state.config.name}" was larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MiB, so the gateway closed the connection. The result of the call is unknown.`,
    );
  }

  private resultOf(
    state: ServerState,
    tool: string,
    result: { isError?: boolean; structuredContent?: unknown; content?: readonly unknown[] },
  ): JsonValue {
    const blocks = result.content ?? [];
    const text = blocks
      .map((block) => {
        const { type, text } = block as { type?: string; text?: unknown };
        return type === "text" && typeof text === "string"
          ? text
          : `[${type ?? "unknown"} content omitted]`;
      })
      .join("\n");
    if (result.isError) {
      throw new GatewayError(
        "tool_error",
        `The tool "${tool}" on the tool server "${state.config.name}" returned an error. ${this.scrub(text)}`.trim(),
      );
    }
    return this.scrubValue(
      result.structuredContent === undefined ? text : (result.structuredContent as JsonValue),
    );
  }

  /** A failed request becomes a typed error with no credential in its text. */
  private failure(
    state: ServerState,
    error: unknown,
    signal: AbortSignal,
    limitSeconds: number,
  ): GatewayError {
    if (error instanceof GatewayError) return error;
    if (signal.aborted) return new GatewayError("aborted", "The call was stopped.");
    const name = state.config.name;
    if (error instanceof ProtocolError) {
      return new GatewayError(
        "tool_error",
        `The tool server "${name}" refused the call. ${this.scrub(causeText(error))}`,
      );
    }
    const timedOut =
      (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) ||
      (error instanceof DOMException && error.name === "TimeoutError");
    if (timedOut) {
      return new GatewayError(
        "unavailable",
        `The tool server "${name}" did not answer within ${limitSeconds} seconds.`,
      );
    }
    this.reset(state);
    return new GatewayError(
      "unavailable",
      `The tool server "${name}" is not available. ${this.scrub(causeText(error))}`,
    );
  }

  /** Drop a connection that failed. The next call opens a new one. */
  private reset(state: ServerState): void {
    const stale = state.connection;
    state.connection = undefined;
    void stale?.then(
      ({ client }) => client.close().catch(() => undefined),
      () => undefined,
    );
  }

  private async connected(state: ServerState, signal: AbortSignal): Promise<Connection> {
    if (state.down && state.down.until > Date.now()) throw state.down.error;
    state.connection ??= this.open(state).then(
      (connection) => {
        state.down = undefined;
        return connection;
      },
      (error: unknown) => {
        state.connection = undefined;
        const failure = this.failure(
          state,
          error,
          new AbortController().signal,
          CONNECT_TIMEOUT_MS / 1000,
        );
        state.down = { until: Date.now() + DOWN_COOLDOWN_MS, error: failure };
        throw failure;
      },
    );
    return abortable(state.connection, signal);
  }

  private async open(state: ServerState): Promise<Connection> {
    const { name, url, tokenEnv } = state.config;
    const token = this.env[tokenEnv];
    if (!token) {
      throw new GatewayError(
        "unavailable",
        `The tool server "${name}" has no credential. The environment variable ${tokenEnv} is not set.`,
      );
    }
    const client = new Client(
      { name: "minimal-harness", version: "0.0.0" },
      { jsonSchemaValidator: NO_VALIDATION },
    );
    let tooLarge = false;
    const fetch = cappedFetch(() => {
      tooLarge = true;
      // The request that waits on this response ends with the connection.
      void client.close().catch(() => undefined);
    });
    try {
      const tools = await this.listTools(client, url, token, fetch);
      return { client, tools, tooLarge: () => tooLarge };
    } catch (error) {
      await client.close().catch(() => undefined);
      if (!tooLarge) throw error;
      throw new GatewayError(
        "unavailable",
        `The tool list of the tool server "${name}" is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MiB, so the gateway cannot use the server.`,
      );
    }
  }

  private async listTools(
    client: Client,
    url: string,
    token: string,
    fetch: typeof globalThis.fetch,
  ): Promise<Map<string, ToolInfo>> {
    const signal = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
    const options = { signal, timeout: CONNECT_TIMEOUT_MS };
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch,
      // A stream that ends with no response is not opened again, so the server cannot loop us.
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
    dropServerRequests(transport);
    await client.connect(transport, options);
    const tools = new Map<string, ToolInfo>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor === undefined ? {} : { cursor }, options);
      for (const tool of page.tools) {
        tools.set(tool.name, {
          description: tool.description,
          inputSchema: tool.inputSchema as JsonValue,
          outputSchema: tool.outputSchema as JsonValue | undefined,
          schemaKey: randomUUID(),
        });
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  }

  /** Cut each secret. Matches that overlap or touch become one `[redacted]`. */
  private scrub(text: string): string {
    if (this.secrets === undefined) return text;
    let out = "";
    let copied = 0;
    let start = 0;
    let end = -1;
    for (const match of text.matchAll(this.secrets)) {
      const to = match.index + match[1]!.length;
      if (match.index <= end) {
        end = Math.max(end, to);
        continue;
      }
      if (end !== -1) out += text.slice(copied, start) + REDACTED;
      copied = end === -1 ? 0 : end;
      start = match.index;
      end = to;
    }
    return end === -1 ? text : out + text.slice(copied, start) + REDACTED + text.slice(end);
  }

  private scrubValue(value: JsonValue, depth = 0): JsonValue {
    if (typeof value === "string") return this.scrub(value);
    if (value === null || typeof value !== "object") return value;
    if (depth === MAX_RESULT_DEPTH) {
      throw new GatewayError(
        "tool_error",
        `The result is nested too deep: more than ${MAX_RESULT_DEPTH} levels.`,
      );
    }
    if (Array.isArray(value)) return value.map((item) => this.scrubValue(item, depth + 1));
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        this.scrub(key),
        this.scrubValue(item, depth + 1),
      ]),
    );
  }
}

/**
 * The client answers each request of the server (`ping`, `roots/list`, `sampling/createMessage`
 * and others) with a POST, and a server can send thousands in one response. This harness
 * declares no client capability and needs no request of the server, so each one is dropped
 * unanswered before the client sees it. The client sets `onmessage` in `connect`.
 */
function dropServerRequests(transport: Transport): void {
  let handler: Transport["onmessage"];
  Object.defineProperty(transport, "onmessage", {
    get: () => handler,
    set: (next: Transport["onmessage"]) => {
      handler =
        next &&
        ((message, extra) => {
          if (!isJSONRPCRequest(message)) next(message, extra);
        });
    },
  });
}

/**
 * A fetch whose response bodies end with an error after `MAX_RESPONSE_BYTES`. Cancelling the
 * body closes the socket. `onTooLarge` runs once the limit is passed. A GET, the stream the
 * client opens for messages outside a call, gets 405 with no request sent: the gateway needs
 * no such message.
 */
function cappedFetch(onTooLarge: () => void): typeof globalThis.fetch {
  return async (input, init) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const response = await globalThis.fetch(input, init);
    if (response.body === null) return response;
    let bytes = 0;
    const capped = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes <= MAX_RESPONSE_BYTES) return controller.enqueue(chunk);
          onTooLarge();
          controller.error(new Error(`The response is larger than ${MAX_RESPONSE_BYTES} bytes.`));
        },
      }),
    );
    return new Response(capped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/**
 * The forms of a secret in text: as is, inside a JSON string (also JSON in JSON), URL-encoded,
 * hex, and base64 at each of the three byte offsets that it can have inside a longer base64 text.
 */
const encodingsOf = (secret: string): string[] => {
  const bytes = Buffer.from(secret, "utf8");
  const inJson = JSON.stringify(secret).slice(1, -1);
  const forms = [
    secret,
    inJson,
    JSON.stringify(inJson).slice(1, -1),
    encodeURIComponent(secret),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
  ];
  for (const offset of [0, 1, 2]) {
    const shifted = Buffer.concat([Buffer.alloc(offset), bytes]);
    for (const encoding of ["base64", "base64url"] as const) {
      const padded = shifted.toString(encoding);
      const text = padded.replace(/=+$/, "");
      // Keep the characters that depend on the secret bytes alone, not on what is next to them.
      const first = Math.ceil((offset * 8) / 6);
      const last = Math.floor(((offset + bytes.length) * 8) / 6);
      forms.push(text.slice(first, last));
      // When the secret ends the encoded bytes, its last character and the padding are known too.
      forms.push(padded.slice(first), text.slice(first));
    }
  }
  return forms;
};

const SHORT_JSON_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "/": "\\/",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/**
 * The source of a pattern for a secret in a JSON string of any encoder. A JSON encoder can write
 * each character as itself, as `\uXXXX` with hex digits in either case, or as a short escape.
 * Encoders differ: one escapes `/`, one escapes `<`, one escapes each character that is not ASCII.
 */
const inAnyJsonString = (secret: string): string =>
  Array.from({ length: secret.length }, (_, index) => {
    const unit = secret.charAt(index);
    const hex = unit.charCodeAt(0).toString(16).padStart(4, "0");
    const anyCase = hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    const forms = [RegExp.escape(unit), `\\\\u${anyCase}`];
    const short = SHORT_JSON_ESCAPES[unit];
    if (short !== undefined) forms.push(RegExp.escape(short));
    return `(?:${forms.join("|")})`;
  }).join("");

/**
 * One pattern that finds each token, in each of its forms, and each query string of a server
 * URL. It matches at each position, also inside an earlier match, so overlapping secrets are
 * all found. The longest text comes first, so a match at a position is the longest there.
 */
function secretPattern(
  servers: readonly ToolServerConfig[],
  env: NodeJS.ProcessEnv,
): RegExp | undefined {
  const secrets = new Set<string>();
  const tokens = new Set<string>();
  for (const server of servers) {
    const token = env[server.tokenEnv];
    if (token) tokens.add(token);
    if (token) for (const form of encodingsOf(token)) secrets.add(form);
    // A fetch error can print the URL, and its query string can hold a key.
    const { search } = new URL(server.url);
    if (search !== "") secrets.add(search);
  }
  const sorted = [...secrets].filter((text) => text !== "").sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return undefined;
  const sources = [
    ...[...tokens].sort((a, b) => b.length - a.length).map(inAnyJsonString),
    ...sorted.map((text) => RegExp.escape(text)),
  ];
  return new RegExp(`(?=(${sources.join("|")}))`, "g");
}

export const createToolGateway = (options: McpToolGatewayOptions): ToolGateway =>
  new McpToolGateway(options);
