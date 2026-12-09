import { parentPort, workerData } from "node:worker_threads";
import { ReplSession } from "@langchain/quickjs";
import { tool } from "langchain";
import { z } from "zod";
import {
  MAX_HOST_CALLS_PER_EVAL,
  type FromWorker,
  type Shape,
  type ToWorker,
  type WireResult,
  type WorkerInit,
} from "./code-runtime-protocol.ts";

/**
 * The worker thread owns the QuickJS session and runs the eval code. The host
 * ends this thread when the code runs too long, so nothing that the code does
 * can stop the host.
 */

const port = parentPort;
if (!port) throw new Error("code-runtime-worker.ts must run as a worker thread.");
const send = (message: FromWorker): void => port.postMessage(message);
const init = workerData as WorkerInit;

const errorText = (error: unknown): string => {
  const named = error as { name?: unknown; message?: unknown } | null;
  return typeof named?.message === "string"
    ? `${named.name ?? "Error"}: ${named.message}`
    : String(error);
};

/** A host call ends with a reply text: `{ ok: true, value }` or `{ ok: false, message }`. The tool wrapper of QuickJS would put its own prefix on a thrown error, so a failure travels as a value. */
const waiting = new Map<number, { resolve: (reply: string) => void }>();
const failureReply = (message: string): string => JSON.stringify({ ok: false, message });
let lastCallId = 0;
/** The host calls of the eval call that runs now. */
let callsThisEval = 0;

/** The one function that the VM can use to reach the host. The prelude hides it from the eval code. */
const hostCall = tool(
  ({ path, args }) =>
    new Promise<string>((resolve) => {
      if (++callsThisEval > MAX_HOST_CALLS_PER_EVAL) {
        return resolve(
          failureReply(
            `One eval call can make at most ${MAX_HOST_CALLS_PER_EVAL} calls to tools and the other bindings, so ${path.join(".")} was not called. Start a new eval call to make more.`,
          ),
        );
      }
      let argsJson: string;
      try {
        argsJson = JSON.stringify(args ?? null) ?? "null";
      } catch (error) {
        return resolve(
          failureReply(
            `The argument of ${path.join(".")} cannot be sent to the host. ${errorText(error)}`,
          ),
        );
      }
      const id = ++lastCallId;
      waiting.set(id, { resolve });
      send({ type: "host_call", id, path, argsJson });
    }),
  {
    name: "host_call",
    description: "Call a host function.",
    schema: z.object({ path: z.array(z.string()), args: z.unknown() }),
  },
);

/**
 * Runs once before the eval code. It builds one frozen global per top-level
 * binding, with every level frozen, and then removes the raw dispatcher.
 */
function preludeFor(shape: Shape): string {
  return `(() => {
  const host = globalThis.tools.hostCall;
  delete globalThis.tools;
  delete globalThis.__sessionId__;
  const build = (node, path) => {
    if (node === true) {
      return Object.freeze(async (...args) => {
        const reply = JSON.parse(await host({ path, args: args.length > 1 ? args : (args[0] ?? null) }));
        if (!reply.ok) throw new Error(reply.message);
        return reply.value;
      });
    }
    const object = {};
    for (const name of Object.keys(node)) {
      Object.defineProperty(object, name, {
        value: build(node[name], [...path, name]),
        enumerable: true,
      });
    }
    return Object.freeze(object);
  };
  const shape = ${JSON.stringify(shape)};
  for (const name of Object.keys(shape)) {
    Object.defineProperty(globalThis, name, { value: build(shape[name], [name]), enumerable: true });
  }
  const quiet = () => undefined;
  const console = {};
  for (const method of ["log", "info", "warn", "error", "debug"]) console[method] = quiet;
  Object.defineProperty(globalThis, "console", { value: Object.freeze(console) });
})();
undefined`;
}

const session = new ReplSession("code-runtime", {
  tools: [hostCall],
  captureConsole: false,
  // The limit is counted above, so that its error names no internals of the code runtime.
  maxPtcCalls: null,
  memoryLimitBytes: init.memoryLimitBytes,
  maxStackSizeBytes: init.maxStackSizeBytes,
});

/** A symbol cannot cross the thread boundary, so a top-level symbol becomes its text. */
const crossable = (value: unknown): unknown =>
  typeof value === "symbol" ? value.toString() : value;

async function evaluate(code: string): Promise<WireResult> {
  try {
    // The host ends this thread at the time limit, so the session needs no limit of its own.
    const result = await session.eval(code, -1);
    return result.ok
      ? { kind: "returned", value: crossable(result.value) }
      : { kind: "threw", error: crossable(result.error) };
  } catch (error) {
    return { kind: "failed", message: errorText(error) };
  }
}

async function reportEval(code: string): Promise<void> {
  const result = await evaluate(code);
  try {
    send({ type: "eval_done", result });
  } catch (error) {
    send({
      type: "eval_done",
      result: {
        kind: "failed",
        message: `The result cannot be sent out of the code runtime. ${errorText(error)}`,
      },
    });
  }
}

port.on("message", (message: ToWorker) => {
  if (message.type === "eval") {
    callsThisEval = 0;
    void reportEval(message.code);
    return;
  }
  const call = waiting.get(message.id);
  waiting.delete(message.id);
  call?.resolve(message.ok ? `{"ok":true,"value":${message.json}}` : failureReply(message.message));
});

try {
  const prelude = await session.eval(preludeFor(init.shape), -1);
  if (!prelude.ok) throw new Error(errorText(prelude.error));
  send({ type: "ready" });
} catch (error) {
  send({ type: "start_failed", message: errorText(error) });
}
