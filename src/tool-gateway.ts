/**
 * The narrow interface of the tool gateway. The code runtime and the runner know only
 * these types. The MCP client, the credentials and the call records are behind it, so the
 * gateway can become a separate service later. No MCP type crosses this interface.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface ToolServerSummary {
  readonly name: string;
  /** One line. It goes in the system prompt. */
  readonly description: string;
  /** The tools that eval code may call, from the allowlist. */
  readonly tools: readonly string[];
}

export interface ToolDescription {
  readonly server: string;
  readonly name: string;
  readonly description: string;
  /** A TypeScript declaration of the call, as eval code writes it. */
  readonly signature: string;
  readonly inputSchema: JsonValue;
}

/** Where a call comes from. The gateway keeps it in the call record. */
export interface CallContext {
  readonly threadId: string;
  /** The ID of the `eval` tool call that made the gateway call. */
  readonly toolCallId: string;
}

export type GatewayErrorKind =
  /** The server or the tool is not on the allowlist. The tool server got no request. */
  | "not_permitted"
  /** The arguments do not fit the input schema. The tool server got no call. */
  | "invalid_arguments"
  /** The tool server cannot be reached, or it did not answer in time. */
  | "unavailable"
  /** The tool server answered with an error for this call. */
  | "tool_error"
  /** The caller stopped the call. */
  | "aborted";

export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;

  constructor(kind: GatewayErrorKind, message: string) {
    super(message);
    this.name = "GatewayError";
    this.kind = kind;
  }
}

export interface ToolGateway {
  /** The tool servers that have at least one permitted tool. */
  servers(): readonly ToolServerSummary[];

  /**
   * Describe the permitted tools of one server, or one tool. It asks the tool server for the
   * schemas. It throws a `GatewayError` for a server or tool that is not permitted.
   */
  describe(
    server: string,
    tool: string | undefined,
    signal: AbortSignal,
  ): Promise<ToolDescription[]>;

  /**
   * Call a permitted tool. The gateway checks the allowlist and the arguments on each call,
   * and writes the call record. It throws a `GatewayError` for a call that fails, and the
   * error text never holds a credential.
   */
  call(
    server: string,
    tool: string,
    args: unknown,
    context: CallContext,
    signal: AbortSignal,
  ): Promise<JsonValue>;

  /** Wait for the calls in flight to write their records, then close the connections. */
  close(): Promise<void>;
}
