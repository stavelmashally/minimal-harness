import http from "node:http";
import type { AddressInfo } from "node:net";
import { serviceEnv } from "./services.ts";

/** A request that the CLI sent to OpenSandbox. A request to execd has the path that execd sees. */
export interface SandboxRequest {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

/** The path that execd sees, from a path of the server proxy: `/v1/sandboxes/<id>/proxy/44772/<path>`. */
const execdPath = (path: string): string =>
  /^\/v1\/sandboxes\/[^/]+\/proxy\/\d+(\/.*)$/.exec(path)?.[1] ?? path;

/** Start of a command (`commands.run`) whose text contains `text`. */
export const commandStart =
  (text: string) =>
  (request: SandboxRequest): boolean =>
    request.method === "POST" && request.path === "/command" && request.body.includes(text);

/** Read of the output of a command, which the process manager does after the command ended. */
export const commandLogs = (request: SandboxRequest): boolean =>
  request.method === "GET" && /^\/command\/[^/]+\/logs/.test(request.path);

/** Poll of the status of a command. */
export const commandStatus = (request: SandboxRequest): boolean =>
  request.method === "GET" && request.path.startsWith("/command/status/");

interface Rule {
  readonly match: (request: SandboxRequest) => boolean;
  readonly action: "hold" | "fail";
  readonly arrived: () => void;
}

/**
 * An HTTP proxy in front of the OpenSandbox server. The server builds the execd endpoints from
 * the Host header, so all execd traffic of a CLI that uses `env` also goes through the proxy.
 * A test can hold one request, so that it never reaches the sandbox, or make it fail.
 */
export interface SandboxProxy {
  /** Environment for `startCli` and `runCli`. */
  readonly env: Record<string, string>;
  /** Each request so far, oldest first. */
  requests(): SandboxRequest[];
  /** Hold the next request that matches. It resolves when that request arrives. */
  hold(match: Rule["match"]): Promise<void>;
  /** Answer the next request that matches with HTTP 500. It resolves when that request arrives. */
  fail(match: Rule["match"]): Promise<void>;
  close(): Promise<void>;
}

export async function startSandboxProxy(): Promise<SandboxProxy> {
  const target = new URL(`http://${serviceEnv.OPENSANDBOX_DOMAIN}`);
  const seen: SandboxRequest[] = [];
  const rules: Rule[] = [];
  const held: http.ServerResponse[] = [];

  const server = http.createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const request = {
      method: incoming.method ?? "",
      path: execdPath(incoming.url ?? ""),
      body: body.toString("utf8"),
    };
    seen.push(request);
    const index = rules.findIndex((rule) => rule.match(request));
    const rule = index < 0 ? undefined : rules.splice(index, 1)[0];
    rule?.arrived();
    if (rule?.action === "hold") {
      held.push(outgoing);
      return;
    }
    if (rule?.action === "fail") {
      outgoing.writeHead(500, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ code: "PROXY_FAULT", message: "The test proxy failed it." }));
      return;
    }
    const forwarded = http.request(
      {
        host: target.hostname,
        port: target.port,
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    forwarded.on("error", () => outgoing.destroy());
    outgoing.on("close", () => forwarded.destroy());
    forwarded.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  const add = (match: Rule["match"], action: Rule["action"]): Promise<void> =>
    new Promise((arrived) => rules.push({ match, action, arrived }));

  return {
    env: { OPENSANDBOX_DOMAIN: `localhost:${port}` },
    requests: () => [...seen],
    hold: (match) => add(match, "hold"),
    fail: (match) => add(match, "fail"),
    close: () => {
      for (const response of held) response.destroy();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
