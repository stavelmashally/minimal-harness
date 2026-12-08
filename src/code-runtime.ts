import { ReplSession } from "@langchain/quickjs";
import { ToolMessage } from "@langchain/core/messages";
import { tool } from "langchain";
import { z } from "zod";

/** One async host function. Its argument and result are JSON values. */
export type HostFunction = (args: never) => Promise<unknown>;

/**
 * A named object of async host functions. The eval code sees it as a frozen
 * global with the same name, for example `sandbox.readFile(...)`.
 */
export interface Binding {
  readonly name: string;
  readonly functions: Readonly<Record<string, HostFunction>>;
}

export type EvalResult =
  | { kind: "returned"; value: unknown }
  | { kind: "threw"; message: string }
  | { kind: "timed_out"; limitSeconds: number };

export const EVAL_TOOL_NAME = "eval";

export interface EvalOutput {
  readonly text: string;
  readonly isError: boolean;
}

/** The one place where an eval result becomes tool output. */
export function renderEvalResult(result: EvalResult): EvalOutput {
  switch (result.kind) {
    case "returned":
      return {
        text:
          typeof result.value === "string"
            ? result.value
            : (JSON.stringify(result.value) ?? "undefined"),
        isError: false,
      };
    case "threw":
      return { text: result.message, isError: true };
    case "timed_out":
      return {
        text:
          `The code ran longer than the limit of ${result.limitSeconds} seconds and was stopped. ` +
          `The variables of earlier eval calls are lost.`,
        isError: true,
      };
  }
}

const hostCallSchema = z.object({
  binding: z.string(),
  fn: z.string(),
  args: z.unknown(),
});

const bindingNamePattern = /^[A-Za-z_$][\w$]*$/;

/**
 * The prelude runs once per session, before the model code. It wraps the flat
 * host function in one frozen object per binding and then removes the flat one.
 */
function preludeFor(bindings: readonly Binding[]): string {
  const shape = Object.fromEntries(bindings.map((b) => [b.name, Object.keys(b.functions)]));
  return `(() => {
  const host = globalThis.tools.hostCall;
  delete globalThis.tools;
  for (const [binding, names] of Object.entries(${JSON.stringify(shape)})) {
    const object = {};
    for (const fn of names) {
      object[fn] = async (args) => JSON.parse(await host({ binding, fn, args: args ?? null }));
    }
    Object.defineProperty(globalThis, binding, { value: Object.freeze(object), enumerable: true });
  }
})();
undefined`;
}

export class CodeRuntime {
  private readonly sessionId: string;
  private readonly bindings: ReadonlyMap<string, Binding>;
  private readonly limitSeconds: number;
  private readonly hostTools;
  private readonly prelude: string;
  private session: ReplSession | undefined;

  constructor(options: { sessionId: string; limitSeconds: number; bindings?: readonly Binding[] }) {
    const bindings = options.bindings ?? [];
    for (const binding of bindings) {
      if (!bindingNamePattern.test(binding.name)) {
        throw new Error(`The binding name ${binding.name} is not a valid identifier.`);
      }
    }
    this.sessionId = `${options.sessionId}:eval`;
    this.limitSeconds = options.limitSeconds;
    this.bindings = new Map(bindings.map((binding) => [binding.name, binding]));
    this.prelude = preludeFor(bindings);
    this.hostTools = [
      tool(
        async ({ binding, fn, args }) => {
          const target = this.bindings.get(binding)?.functions[fn];
          if (!target) throw new Error(`${binding}.${fn} does not exist.`);
          const result = await target(args as never);
          return JSON.stringify(result ?? null);
        },
        { name: "host_call", description: "Call a host function.", schema: hostCallSchema },
      ),
    ];
  }

  /** The `eval` tool for the agent. */
  readonly evalTool = tool(
    async ({ code }, config) => {
      const { text, isError } = renderEvalResult(await this.run(code));
      return new ToolMessage({
        content: text,
        name: EVAL_TOOL_NAME,
        tool_call_id: config.toolCall?.id ?? "",
        status: isError ? "error" : "success",
      });
    },
    {
      name: EVAL_TOOL_NAME,
      description:
        "Run JavaScript in an isolated code runtime. Top-level await works. " +
        "Only the value of the last expression, or the value that the code returns, comes back. " +
        "Variables last for the whole run. The code has no network, files or environment.",
      schema: z.object({ code: z.string().describe("The JavaScript to run.") }),
    },
  );

  async run(code: string): Promise<EvalResult> {
    const limitMs = this.limitSeconds * 1000;
    const session = await this.start();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"deadline">((resolve) => {
      timer = setTimeout(() => resolve("deadline"), limitMs);
    });
    try {
      const outcome = await Promise.race([session.eval(code, limitMs), deadline]);
      if (outcome === "deadline") {
        this.discard();
        return { kind: "timed_out", limitSeconds: this.limitSeconds };
      }
      if (outcome.ok) return { kind: "returned", value: outcome.value };
      // A loop with no host call is stopped by the interrupt of the session at the same limit.
      if (/interrupted/i.test(outcome.error?.message ?? "")) {
        this.discard();
        return { kind: "timed_out", limitSeconds: this.limitSeconds };
      }
      const { name, message } = outcome.error ?? {};
      return { kind: "threw", message: name && message ? `${name}: ${message}` : (message ?? "") };
    } finally {
      clearTimeout(timer);
    }
  }

  /** End the session. The variables of the run are gone. */
  dispose(): void {
    this.discard();
  }

  private discard(): void {
    ReplSession.deleteSession(this.sessionId);
    this.session = undefined;
  }

  private async start(): Promise<ReplSession> {
    if (this.session) return this.session;
    const session = ReplSession.getOrCreate(this.sessionId, {
      tools: this.hostTools,
      captureConsole: false,
    });
    const result = await session.eval(this.prelude, 10_000);
    if (!result.ok) throw new Error(`The code runtime prelude failed. ${result.error?.message}`);
    this.session = session;
    return session;
  }
}
