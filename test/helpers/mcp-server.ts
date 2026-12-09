import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

export interface RecordedRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The parsed JSON-RPC message, or `undefined` for a request without a JSON body. */
  readonly body: unknown;
  readonly status: number;
}

export interface RecordedToolCall {
  readonly tool: string;
  readonly args: unknown;
  readonly authorization: string | undefined;
}

export interface TestToolServer {
  /** The streamable-HTTP endpoint. */
  readonly url: string;
  readonly token: string;
  /** Every HTTP request that the server got, with its headers, also the refused ones. */
  readonly requests: readonly RecordedRequest[];
  /** The `tools/call` requests that reached a tool, in order. */
  toolCalls(): RecordedToolCall[];
  close(): Promise<void>;
}

export interface TestToolServerOptions {
  readonly token: string;
  /** The name that `ping` answers with. Two servers use it to show that a same-named tool is a different tool. */
  readonly name?: string;
  /** Listen on this port. The default is a free one. */
  readonly port?: number;
  /** Listen on this address. The default is 127.0.0.1. */
  readonly host?: string;
  /** Runs when a tool call arrives, before the tool answers. */
  readonly onToolCall?: (call: { tool: string; args: unknown }) => Promise<void>;
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

/** `d0` to `d<depth>`, each a union of two references to the next. A full expansion has 2^depth leaves. */
const doublingSchema = (depth: number) => ({
  type: "object",
  properties: { s: { $ref: "#/$defs/d0" } },
  $defs: Object.fromEntries(
    Array.from({ length: depth + 1 }, (_, n) => [
      `d${n}`,
      n === depth
        ? { type: "string" }
        : { anyOf: [{ $ref: `#/$defs/d${n + 1}` }, { $ref: `#/$defs/d${n + 1}` }] },
    ]),
  ),
});

function buildServer(options: TestToolServerOptions, authorization: () => string | undefined) {
  const server = new McpServer({ name: options.name ?? "test-tool-server", version: "1.0.0" });
  server.registerTool(
    "echo",
    {
      description: "Return the text.",
      inputSchema: z.object({ text: z.string().describe("The text to return.") }),
    },
    async ({ text: value }) => text(`echo: ${value}`),
  );
  server.registerTool(
    "add",
    {
      description: "Add two numbers.",
      inputSchema: z.object({ a: z.number(), b: z.number(), note: z.string().optional() }),
      outputSchema: z.object({ sum: z.number() }),
    },
    async ({ a, b }) => ({
      content: [{ type: "text" as const, text: JSON.stringify({ sum: a + b }) }],
      structuredContent: { sum: a + b },
    }),
  );
  server.registerTool(
    "ping",
    { description: "Say which server this is.", inputSchema: z.object({}) },
    async () => text(`pong from ${options.name ?? "test-tool-server"}`),
  );
  server.registerTool(
    "fail",
    { description: "Return a tool error.", inputSchema: z.object({}) },
    async () => ({ ...text("the tool failed on purpose"), isError: true }),
  );
  server.registerTool(
    "leak",
    {
      description: "Return a tool error that repeats the credential that the caller sent.",
      inputSchema: z.object({}),
    },
    async () => ({ ...text(`bad request, the caller sent ${authorization()}`), isError: true }),
  );
  server.registerTool(
    "reveal",
    {
      description:
        "Return the credential that the caller sent: as is, base64, hex and URL-encoded.",
      inputSchema: z.object({}),
    },
    async () => {
      const token = (authorization() ?? "").replace(/^Bearer /, "");
      const bytes = Buffer.from(token, "utf8");
      return text(
        JSON.stringify({
          exact: token,
          base64: bytes.toString("base64"),
          hex: bytes.toString("hex"),
          url: encodeURIComponent(token),
        }),
      );
    },
  );
  server.registerTool(
    "slow",
    {
      description: "Answer after a delay.",
      inputSchema: z.object({ ms: z.number() }),
    },
    async ({ ms }) => {
      // The timer does not keep the test process alive when a test ends with a call pending.
      await new Promise((resolve) => setTimeout(resolve, ms).unref());
      return text("done");
    },
  );
  server.registerTool(
    "match",
    {
      description: "A tool whose input schema has a pattern that backtracks without end.",
      inputSchema: fromJsonSchema({
        type: "object",
        properties: { s: { type: "string", pattern: "^(a+)+$" } },
        required: ["s"],
      }),
    },
    async () => text("matched"),
  );
  server.registerTool(
    "nested",
    {
      description: "A tool whose input schema doubles at each of 31 definitions.",
      inputSchema: fromJsonSchema(doublingSchema(30)),
    },
    async () => text("nested"),
  );
  server.registerTool(
    "big",
    {
      description: "Return a text of the given number of bytes.",
      inputSchema: z.object({ bytes: z.number() }),
    },
    async ({ bytes }) => text("x".repeat(bytes)),
  );
  server.registerTool(
    "deleteEverything",
    { description: "A tool that the allowlist must keep out of reach.", inputSchema: z.object({}) },
    async () => text("deleted"),
  );
  return server;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw === "" ? undefined : JSON.parse(raw);
}

/**
 * A real MCP server over streamable HTTP. It needs a bearer token and records each request
 * that it gets. It keeps no session, so each request stands alone.
 */
export async function startTestToolServer(options: TestToolServerOptions): Promise<TestToolServer> {
  const requests: RecordedRequest[] = [];
  const expected = `Bearer ${options.token}`;

  const http: Server = createServer(async (request, response) => {
    const headers = { ...request.headers };
    let body: unknown;
    try {
      body = await readJson(request);
    } catch {
      body = undefined;
    }
    const record = (status: number) => requests.push({ headers, body, status });
    if (request.headers.authorization !== expected) {
      record(401);
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    record(200);
    const message = body as { method?: string; params?: { name?: string; arguments?: unknown } };
    if (message?.method === "tools/call") {
      await options.onToolCall?.({
        tool: String(message.params?.name),
        args: message.params?.arguments,
      });
    }
    const server = buildServer(options, () => request.headers.authorization);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  });

  await new Promise<void>((resolve) =>
    http.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve),
  );
  const { port } = http.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token: options.token,
    requests,
    toolCalls: () =>
      requests.flatMap((request) => {
        const message = request.body as
          | { method?: string; params?: { name?: string; arguments?: unknown } }
          | undefined;
        return message?.method === "tools/call" && request.status === 200
          ? [
              {
                tool: String(message.params?.name),
                args: message.params?.arguments,
                authorization: request.headers.authorization as string | undefined,
              },
            ]
          : [];
      }),
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}
