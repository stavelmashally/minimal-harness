import {
  Client,
  fromJsonSchema,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import type { CallRecords } from "./call-records.ts";
import type { ToolServerConfig } from "./config.ts";
import {
  GatewayError,
  type CallContext,
  type JsonValue,
  type ToolDescription,
  type ToolGateway,
  type ToolServerSummary,
} from "./tool-gateway.ts";
import { signatureOf } from "./tool-signature.ts";

/** Connect and list the tools within this time. A tool server that is down must not hold up eval code. */
const CONNECT_TIMEOUT_MS = 5_000;

/** After a failed connection, calls fail at once for this long, so a loop does not wait for each call. */
const DOWN_COOLDOWN_MS = 10_000;

const REDACTED = "[redacted]";

interface ToolInfo {
  readonly description: string | undefined;
  readonly inputSchema: JsonValue;
  readonly outputSchema: JsonValue | undefined;
  readonly validate: ((value: unknown) => string | undefined) | undefined;
}

interface Connection {
  readonly client: Client;
  readonly tools: ReadonlyMap<string, ToolInfo>;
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
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(options: McpToolGatewayOptions) {
    this.env = options.env;
    this.records = options.records;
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
    const state = this.permittedServer(server);
    this.permittedTool(state, tool);
    const running = this.record({ ...context, server, tool }, () =>
      this.callPermitted(state, tool, args ?? {}, signal),
    );
    this.inFlight.add(running);
    try {
      return await running;
    } finally {
      this.inFlight.delete(running);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.inFlight);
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

  /** Write `started` before the work, and the end state after it. */
  private async record<T>(
    call: { threadId: string; toolCallId: string; server: string; tool: string },
    work: () => Promise<T>,
  ): Promise<T> {
    const callId = randomUUID();
    try {
      await this.records.start({ callId, ...call });
    } catch {
      throw new GatewayError(
        "unavailable",
        "The call record could not be written, so the call was not made.",
      );
    }
    let state: "succeeded" | "failed" = "failed";
    try {
      const result = await work();
      state = "succeeded";
      return result;
    } finally {
      // A row that stays `started` is the safe reading: the call may have had an effect.
      await this.records.end(callId, state).catch(() => undefined);
    }
  }

  private async callPermitted(
    state: ServerState,
    tool: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    const { client, tools } = await this.connected(state, signal);
    const info = tools.get(tool);
    if (info === undefined) throw this.missingTool(state, tool);
    if (info.validate === undefined) {
      throw new GatewayError(
        "tool_error",
        `The tool server "${state.config.name}" gave the tool "${tool}" an input schema that the gateway cannot check, so the call was not made.`,
      );
    }
    const problem = info.validate(args);
    if (problem !== undefined) {
      throw new GatewayError(
        "invalid_arguments",
        `The arguments for tools.${state.config.name}.${tool} are not valid. ${problem}`,
      );
    }
    try {
      const result = await client.callTool(
        { name: tool, arguments: args as Record<string, unknown> },
        { signal, timeout: state.config.timeoutSeconds * 1000 },
      );
      return this.resultOf(state, tool, result);
    } catch (error) {
      throw this.failure(state, error, signal, state.config.timeoutSeconds);
    }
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
    const client = new Client({ name: "minimal-harness", version: "0.0.0" });
    const connection = this.connectClient(client, url, token);
    return connection.catch(async (error: unknown) => {
      await client.close().catch(() => undefined);
      throw error;
    });
  }

  private async connectClient(client: Client, url: string, token: string): Promise<Connection> {
    const signal = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
    const options = { signal, timeout: CONNECT_TIMEOUT_MS };
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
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
          validate: validatorOf(tool.inputSchema),
        });
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return { client, tools };
  }

  private scrub(text: string): string {
    let clean = text;
    for (const { config } of this.byName.values()) {
      const token = this.env[config.tokenEnv];
      if (token) clean = clean.replaceAll(token, REDACTED);
    }
    return clean;
  }

  private scrubValue(value: JsonValue): JsonValue {
    if (typeof value === "string") return this.scrub(value);
    if (Array.isArray(value)) return value.map((item) => this.scrubValue(item));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [this.scrub(key), this.scrubValue(item)]),
      );
    }
    return value;
  }
}

/** A function that returns the problems of a value, or `undefined` when it fits. `undefined` when the schema cannot be compiled. */
function validatorOf(schema: unknown): ((value: unknown) => string | undefined) | undefined {
  try {
    const standard = fromJsonSchema(schema as Parameters<typeof fromJsonSchema>[0])["~standard"];
    return (value) => {
      const result = standard.validate(value);
      if (result instanceof Promise) throw new Error("The schema validator is not synchronous.");
      if (result.issues === undefined) return undefined;
      return result.issues
        .map((issue) => {
          const path = (issue.path ?? [])
            .map((part) => String(typeof part === "object" ? part.key : part))
            .join(".");
          return path === "" ? issue.message : `${path}: ${issue.message}`;
        })
        .join("; ");
    };
  } catch {
    return undefined;
  }
}

export const createToolGateway = (options: McpToolGatewayOptions): ToolGateway =>
  new McpToolGateway(options);
