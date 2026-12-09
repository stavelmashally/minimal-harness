import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface RawTool {
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  /** The JSON-RPC answer to `tools/call`: a `result` or an `error`. */
  readonly answer: { result: unknown } | { error: { code: number; message: string } };
}

export interface RawToolServer {
  readonly url: string;
  /** The names of the tools that got a `tools/call`, in order. */
  readonly calls: string[];
  close(): Promise<void>;
}

/**
 * A stateless MCP server that answers with exactly the JSON it is given. Unlike the SDK
 * server, it can list any schema and send any result, as a hostile tool server can.
 */
export async function startRawToolServer(
  token: string,
  tools: Readonly<Record<string, RawTool>>,
): Promise<RawToolServer> {
  const calls: string[] = [];
  const http = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const message = (raw === "" ? {} : JSON.parse(raw)) as {
      id?: number;
      method?: string;
      params?: { name?: string; protocolVersion?: string };
    };
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const answer = (body: { result: unknown } | { error: unknown }) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
    };
    switch (message.method) {
      case "initialize":
        return answer({
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "raw", version: "1.0.0" },
          },
        });
      case "tools/list":
        return answer({
          result: {
            tools: Object.entries(tools).map(([name, tool]) => ({
              name,
              inputSchema: tool.inputSchema ?? { type: "object" },
              ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
            })),
          },
        });
      case "tools/call": {
        const name = String(message.params?.name);
        calls.push(name);
        return answer(tools[name]!.answer);
      }
      default:
        return answer({ result: {} });
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}
