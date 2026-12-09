import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type AnyValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values: AnyValue[] };
};

interface JsonSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  status?: { code?: number; message?: string };
  attributes?: { key: string; value: AnyValue }[];
  events?: { name: string }[];
  links?: { traceId: string; spanId: string }[];
  startTimeUnixNano: Nanos;
  endTimeUnixNano: Nanos;
}

type Nanos = string | number | { low: number; high: number };

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId: string | undefined;
  name: string;
  kind: "INTERNAL" | "CLIENT";
  error: boolean;
  /** The message of the status. A span with no message has `undefined`. */
  statusMessage: string | undefined;
  /** The names of the span events. */
  events: string[];
  links: { traceId: string; spanId: string }[];
  startNanos: bigint;
  endNanos: bigint;
  attributes: Record<string, string | number | boolean | string[]>;
}

export interface Metric {
  name: string;
  unit: string;
  points: { attributes: Record<string, string | number>; count: number; sum: number }[];
}

export interface Request {
  path: string;
  contentType: string;
}

const KINDS: Record<number, Span["kind"]> = { 1: "INTERNAL", 3: "CLIENT" };

const nanosOf = (value: Nanos): bigint =>
  typeof value === "object"
    ? (BigInt(value.high >>> 0) << 32n) + BigInt(value.low >>> 0)
    : BigInt(value);

const valueOf = (value: AnyValue): string | number | boolean | string[] =>
  value.stringValue ??
  value.boolValue ??
  value.doubleValue ??
  (value.intValue === undefined ? undefined : Number(value.intValue)) ??
  (value.arrayValue?.values.map((item) => String(item.stringValue)) as string[]);

const attributesOf = (list: { key: string; value: AnyValue }[] | undefined) =>
  Object.fromEntries((list ?? []).map(({ key, value }) => [key, valueOf(value)]));

/** A local OTLP/HTTP receiver. The CLI sends JSON to it, and the test reads what arrived. */
export class OtlpReceiver {
  readonly spans: Span[] = [];
  readonly metrics: Metric[] = [];
  readonly requests: Request[] = [];
  /** The body of every request, as text. A test that looks for a leak searches all of it. */
  readonly payloads: string[] = [];
  private readonly server: Server;

  private constructor(server: Server) {
    this.server = server;
  }

  /**
   * With no port, a free port on 127.0.0.1. With a port, that port on every interface, which
   * includes `localhost`, so a test can listen where the exporters send by default (4318).
   */
  static async start(port?: number): Promise<OtlpReceiver> {
    let receiver: OtlpReceiver;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const contentType = request.headers["content-type"] ?? "";
        receiver.requests.push({ path: request.url ?? "", contentType });
        const body = Buffer.concat(chunks).toString("utf8");
        receiver.payloads.push(body);
        if (contentType.includes("json")) receiver.accept(request.url ?? "", JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    receiver = new OtlpReceiver(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      if (port === undefined) server.listen(0, "127.0.0.1", resolve);
      else server.listen(port, resolve);
    });
    return receiver;
  }

  get endpoint(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private accept(path: string, body: any): void {
    if (path === "/v1/traces") {
      for (const resource of body.resourceSpans ?? []) {
        for (const scope of resource.scopeSpans ?? []) {
          for (const span of scope.spans as JsonSpan[]) {
            this.spans.push({
              traceId: span.traceId,
              spanId: span.spanId,
              parentSpanId: span.parentSpanId || undefined,
              name: span.name,
              kind: KINDS[span.kind] ?? "INTERNAL",
              error: span.status?.code === 2,
              statusMessage: span.status?.message || undefined,
              events: (span.events ?? []).map((event) => event.name),
              links: (span.links ?? []).map(({ traceId, spanId }) => ({ traceId, spanId })),
              startNanos: nanosOf(span.startTimeUnixNano),
              endNanos: nanosOf(span.endTimeUnixNano),
              attributes: attributesOf(span.attributes),
            });
          }
        }
      }
    } else if (path === "/v1/metrics") {
      for (const resource of body.resourceMetrics ?? []) {
        for (const scope of resource.scopeMetrics ?? []) {
          for (const metric of scope.metrics) {
            this.metrics.push({
              name: metric.name,
              unit: metric.unit,
              points: (metric.histogram?.dataPoints ?? []).map((point: any) => ({
                attributes: attributesOf(point.attributes),
                count: Number(point.count),
                sum: point.sum,
              })),
            });
          }
        }
      }
    }
  }
}
