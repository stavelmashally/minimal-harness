/** The longest eval output that goes to the model. Deep Agents moves tool output over 80,000 characters to a file. */
export const MAX_OUTPUT_CHARS = 20_000;

/** Nesting that the renderer follows. Deeper values show as a marker. */
const MAX_DEPTH = 64;

export type EvalResult =
  | { kind: "returned"; value: unknown }
  | { kind: "threw"; error: unknown }
  | { kind: "timed_out"; limitSeconds: number }
  | { kind: "runtime_lost"; reason: string };

export interface EvalOutput {
  readonly text: string;
  readonly isError: boolean;
}

class OutputFull extends Error {}

/** A compact JSON-like text of a value. Stops when the text passes `limit`. Never follows a cycle or a deep value. */
function writeValue(value: unknown, limit: number): { text: string; cut: boolean } {
  let out = "";
  const ancestors = new Set<object>();
  const push = (piece: string): void => {
    out += piece;
    if (out.length > limit) throw new OutputFull();
  };
  const walk = (node: unknown, depth: number): void => {
    switch (typeof node) {
      case "string":
        return push(JSON.stringify(node));
      case "number":
        return push(Number.isFinite(node) ? String(node) : "null");
      case "boolean":
        return push(String(node));
      case "bigint":
        return push(`${node}n`);
      case "undefined":
        return push("null");
      case "function":
        return push('"[function]"');
      case "symbol":
        return push('"[symbol]"');
    }
    if (node === null) return push("null");
    const object = node as object;
    if (ancestors.has(object)) return push('"[circular]"');
    if (depth >= MAX_DEPTH) return push('"[too deep]"');
    ancestors.add(object);
    if (Array.isArray(object)) {
      push("[");
      object.forEach((item, index) => {
        if (index > 0) push(",");
        walk(item, depth + 1);
      });
      push("]");
    } else {
      push("{");
      let first = true;
      for (const [key, item] of Object.entries(object)) {
        if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
        if (!first) push(",");
        first = false;
        push(`${JSON.stringify(key)}:`);
        walk(item, depth + 1);
      }
      push("}");
    }
    ancestors.delete(object);
  };
  try {
    walk(value, 0);
    return { text: out, cut: false };
  } catch (error) {
    if (!(error instanceof OutputFull)) throw error;
    return { text: out.slice(0, limit), cut: true };
  }
}

const withCutNotice = (text: string, cut: boolean): string =>
  cut
    ? `${text}\n[The output is cut at ${MAX_OUTPUT_CHARS} characters. Return less data or a summary.]`
    : text;

function describeValue(value: unknown, limit = MAX_OUTPUT_CHARS): string {
  if (typeof value === "string") {
    return withCutNotice(value.slice(0, limit), value.length > limit);
  }
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return `${value}n`;
  const { text, cut } = writeValue(value, limit);
  return withCutNotice(text, cut);
}

function describeThrown(error: unknown, limit: number): string {
  const named = error as { name?: unknown; message?: unknown } | null;
  const text =
    typeof error === "object" && error !== null && typeof named?.message === "string"
      ? typeof named.name === "string" && named.name && named.message
        ? `${named.name}: ${named.message}`
        : named.message || String(named.name ?? "")
      : describeValue(error, limit);
  return text.length > 0 ? text : "The code threw a value with no text.";
}

/** The one place where an eval result becomes tool output. It does not throw. */
export function renderEvalResult(result: EvalResult, limit = MAX_OUTPUT_CHARS): EvalOutput {
  try {
    switch (result.kind) {
      case "returned":
        return { text: describeValue(result.value, limit), isError: false };
      case "threw":
        return { text: describeThrown(result.error, limit), isError: true };
      case "timed_out":
        return {
          text:
            `The code ran longer than the limit of ${result.limitSeconds} seconds and was stopped. ` +
            `The variables of earlier eval calls are lost.`,
          isError: true,
        };
      case "runtime_lost":
        return {
          text:
            `The code runtime stopped: ${result.reason}. ` +
            `The variables of earlier eval calls are lost. The next eval call starts a new code runtime.`,
          isError: true,
        };
    }
  } catch {
    return { text: "The result of the code cannot be shown as text.", isError: true };
  }
}
