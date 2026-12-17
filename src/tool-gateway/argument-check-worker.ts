import { parentPort } from "node:worker_threads";
import { fromJsonSchema } from "@modelcontextprotocol/client";
import type { CheckReply, CheckRequest, CheckResult } from "./argument-check.ts";

const port = parentPort;
if (!port) throw new Error("argument-check-worker.ts must run as a worker thread.");

type Check = (value: unknown) => CheckResult;

const compiled = new Map<string, Check | undefined>();

function compile(schema: unknown): Check | undefined {
  try {
    const standard = fromJsonSchema(schema as Parameters<typeof fromJsonSchema>[0])["~standard"];
    return (value) => {
      const result = standard.validate(value);
      if (result instanceof Promise) return { kind: "uncheckable" };
      if (result.issues === undefined) return { kind: "valid" };
      const problem = result.issues
        .map((issue) => {
          const path = (issue.path ?? [])
            .map((part) => String(typeof part === "object" ? part.key : part))
            .join(".");
          return path === "" ? issue.message : `${path}: ${issue.message}`;
        })
        .join("; ");
      return { kind: "invalid", problem };
    };
  } catch {
    return undefined;
  }
}

port.on("message", ({ id, key, schema, value }: CheckRequest) => {
  if (!compiled.has(key)) compiled.set(key, compile(schema));
  let result: CheckResult;
  try {
    result = compiled.get(key)?.(value) ?? { kind: "uncheckable" };
  } catch {
    result = { kind: "uncheckable" };
  }
  port.postMessage({ id, ...result } satisfies CheckReply);
});

port.postMessage("ready");
