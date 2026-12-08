import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CodeRuntime, type Binding } from "../src/code-runtime.ts";

const slow: Binding = {
  name: "slow",
  functions: {
    echo: async (args: { text: string }) => ({ echoed: args.text }),
    wait: async (args: { ms: number }) => {
      await new Promise((resolve) => setTimeout(resolve, args.ms));
      return "late";
    },
    fail: async () => {
      throw new Error("host failure");
    },
  },
};

const newRuntime = (limitSeconds = 60) =>
  new CodeRuntime({ sessionId: `test-${Math.random()}`, limitSeconds, bindings: [slow] });

describe("a binding", () => {
  test("gives the code frozen async host functions", async () => {
    const runtime = newRuntime();
    try {
      const result = await runtime.run(`
        const r = await slow.echo({ text: "hi" });
        slow.echo = 1;
        ({ r, frozen: typeof slow.echo, flat: typeof tools })`);
      assert.deepEqual(result, {
        kind: "returned",
        value: { r: { echoed: "hi" }, frozen: "function", flat: "undefined" },
      });
    } finally {
      runtime.dispose();
    }
  });

  test("passes a host error to the code as a rejected promise", async () => {
    const runtime = newRuntime();
    try {
      const result = await runtime.run(
        `let m = "no"; try { await slow.fail({}) } catch (e) { m = "caught: " + e.message } m`,
      );
      assert.equal(result.kind, "returned");
      assert.match(String((result as { value: unknown }).value), /caught: .*host failure/);
    } finally {
      runtime.dispose();
    }
  });

  test("a wait on a host call stops at the wall-clock limit, and the runtime recovers", async () => {
    const runtime = newRuntime(1);
    try {
      const started = Date.now();
      const result = await runtime.run("await slow.wait({ ms: 5000 })");
      assert.deepEqual(result, { kind: "timed_out", limitSeconds: 1 });
      assert.ok(Date.now() - started < 3000);

      const again = await runtime.run("await slow.echo({ text: 'back' })");
      assert.deepEqual(again, { kind: "returned", value: { echoed: "back" } });
    } finally {
      runtime.dispose();
    }
  });
});
