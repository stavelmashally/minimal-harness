import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CodeRuntime, type BindingTree } from "../src/code-runtime/index.ts";

/** No real binding exists yet, so these trees stand in for `tools` and `sandbox`. */
const aborted: AbortSignal[] = [];

const bindings: BindingTree = {
  tools: {
    github: { search: async (args) => ({ found: (args as { q: string }).q }) },
    describe: async () => "signature",
  },
  sandbox: {
    readFile: async (args) => `contents of ${(args as { path: string }).path}`,
  },
  slow: {
    wait: async (args, signal) => {
      aborted.push(signal);
      await new Promise((resolve) => setTimeout(resolve, (args as { ms: number }).ms));
      return "late";
    },
    fail: async () => {
      throw new Error("host failure");
    },
  },
};

async function withRuntime(
  limitSeconds: number,
  body: (runtime: CodeRuntime) => Promise<void>,
): Promise<void> {
  const runtime = new CodeRuntime({ limitSeconds, bindings });
  try {
    await body(runtime);
  } finally {
    runtime.dispose();
  }
}

describe("a binding tree", () => {
  test("gives the code nested async host functions", async () => {
    await withRuntime(60, async (runtime) => {
      const result = await runtime.run(`({
        nested: await tools.github.search({ q: "mcp" }),
        direct: await tools.describe(),
        sandbox: await sandbox.readFile({ path: "a.txt" }),
      })`);
      assert.deepEqual(result, {
        kind: "returned",
        value: {
          nested: { found: "mcp" },
          direct: "signature",
          sandbox: "contents of a.txt",
        },
      });
    });
  });

  test("is frozen at every level", async () => {
    await withRuntime(60, async (runtime) => {
      const result = await runtime.run(`
        const levels = [tools, tools.github, tools.github.search, tools.describe, sandbox];
        const frozen = levels.map((level) => Object.isFrozen(level));
        try { tools.github.search = 1; } catch {}
        try { tools.extra = 1; } catch {}
        try { tools.github.extra = 1; } catch {}
        ({
          frozen,
          kept: typeof tools.github.search,
          extra: [typeof tools.extra, typeof tools.github.extra],
          reassignedGlobal: (() => { try { globalThis.sandbox = 1; } catch {} return typeof sandbox; })(),
        })`);
      assert.deepEqual(result, {
        kind: "returned",
        value: {
          frozen: [true, true, true, true, true],
          kept: "function",
          extra: ["undefined", "undefined"],
          reassignedGlobal: "object",
        },
      });
    });
  });

  test("does not give the code the raw dispatcher", async () => {
    await withRuntime(60, async (runtime) => {
      const result = await runtime.run(`
        const found = [];
        const seen = new Set();
        const visit = (value, path, depth) => {
          if (depth > 4 || value === null || (typeof value !== "object" && typeof value !== "function")) return;
          if (seen.has(value)) return;
          seen.add(value);
          if (typeof value === "function" && /host|dispatch/i.test(value.name)) found.push(path + " is " + value.name);
          for (const name of Object.getOwnPropertyNames(value)) {
            if (/host|dispatch|__sessionId__/i.test(name)) found.push(path + "." + name);
            let child;
            try { child = value[name]; } catch { continue; }
            visit(child, path + "." + name, depth + 1);
          }
        };
        visit(globalThis, "globalThis", 0);
        ({
          found,
          toolsKeys: Object.keys(tools),
          flat: typeof globalThis.hostCall,
          viaConstructor: await (async () => { try { return await tools.github.search.constructor("return typeof hostCall")(); } catch (e) { return "blocked"; } })(),
        })`);
      assert.deepEqual(result, {
        kind: "returned",
        value: {
          found: [],
          toolsKeys: ["github", "describe"],
          flat: "undefined",
          viaConstructor: "undefined",
        },
      });
    });
  });

  test("passes a host error to the code as a rejected promise", async () => {
    await withRuntime(60, async (runtime) => {
      const result = await runtime.run(
        `let m = "no"; try { await slow.fail({}) } catch (e) { m = "caught: " + e.message } m`,
      );
      assert.equal(result.kind, "returned");
      assert.match(String((result as { value: unknown }).value), /caught: .*host failure/);
    });
  });

  test("aborts the host call when the call times out, and the runtime recovers", async () => {
    await withRuntime(1, async (runtime) => {
      const started = Date.now();
      const result = await runtime.run("await slow.wait({ ms: 5000 })");
      assert.deepEqual(result, { kind: "timed_out", limitSeconds: 1 });
      assert.ok(Date.now() - started < 3000);
      assert.equal(aborted.at(-1)?.aborted, true);

      const again = await runtime.run("await sandbox.readFile({ path: 'b' })");
      assert.deepEqual(again, { kind: "returned", value: "contents of b" });
    });
  });

  test("runs parallel calls one at a time on one session", async () => {
    await withRuntime(60, async (runtime) => {
      const results = await Promise.all(
        [1, 2, 3].map(() => runtime.run("globalThis.n = (globalThis.n ?? 0) + 1; n")),
      );
      assert.deepEqual(
        results.map((result) => (result as { value: unknown }).value),
        [1, 2, 3],
      );
    });
  });

  test("a deeply nested argument reaches the host and leaves no eval call pending", async () => {
    // Before the fix, V8 dropped the message, the call stayed pending, and the next call
    // waited out the whole time limit and came back as timed_out.
    await withRuntime(10, async (runtime) => {
      const nested = "let o = []; for (let i = 0; i < 5e3; i++) o = [o]; await tools.describe(o)";

      assert.deepEqual(await runtime.run(nested), { kind: "returned", value: "signature" });
      assert.deepEqual(await runtime.run("21 * 2"), { kind: "returned", value: 42 });
    });
  });

  test("a top-level symbol, returned or thrown, is text", async () => {
    await withRuntime(60, async (runtime) => {
      assert.deepEqual(await runtime.run('Symbol("s")'), { kind: "returned", value: "Symbol(s)" });
      assert.deepEqual(await runtime.run('throw Symbol("t")'), {
        kind: "threw",
        error: "Symbol(t)",
      });
      assert.deepEqual(await runtime.run("21 * 2"), { kind: "returned", value: 42 });
    });
  });

  test("a binding named __proto__ is refused at any level", () => {
    const top = JSON.parse('{"__proto__": {}}') as BindingTree;
    const nested = JSON.parse('{"tools": {"__proto__": {}}}') as BindingTree;
    for (const bindings of [top, nested]) {
      assert.throws(() => new CodeRuntime({ limitSeconds: 1, bindings }), /__proto__/);
    }
  });

  test("a name that is not an identifier is refused", () => {
    assert.throws(
      () => new CodeRuntime({ limitSeconds: 1, bindings: { "not valid": {} } }),
      /not a valid identifier/,
    );
  });
});

describe("host calls", () => {
  const tree: BindingTree = {
    probe: {
      context: async (_args, _signal, context) => context,
      args: async (args) => args,
      count: async () => 1,
    },
  };

  test("a host function gets the context of the eval call", async () => {
    const runtime = new CodeRuntime({ limitSeconds: 60, bindings: tree });
    try {
      const result = await runtime.run("await probe.context()", {
        threadId: "thread-1",
        toolCallId: "call-7",
      });
      assert.deepEqual(result, {
        kind: "returned",
        value: { threadId: "thread-1", toolCallId: "call-7" },
      });
    } finally {
      runtime.dispose();
    }
  });

  test("several arguments reach the host function as one array", async () => {
    const runtime = new CodeRuntime({ limitSeconds: 60, bindings: tree });
    try {
      const result = await runtime.run(
        "[await probe.args(), await probe.args(1), await probe.args(1, 2), await probe.args([1, 2])]",
      );
      assert.deepEqual(result, { kind: "returned", value: [null, 1, [1, 2], [1, 2]] });
    } finally {
      runtime.dispose();
    }
  });

  test("an eval call can make 1000 host calls, and the next call fails with the limit", async () => {
    const runtime = new CodeRuntime({ limitSeconds: 60, bindings: tree });
    try {
      const counted = async (calls: number) =>
        runtime.run(`
          let done = 0;
          for (let i = 0; i < ${calls}; i++) { await probe.count(); done++; }
          done`);
      assert.deepEqual(await counted(1000), { kind: "returned", value: 1000 });
      const over = await runtime.run(
        "let done = 0; try { for (let i = 0; i < 1001; i++) { await probe.count(); done++; } } catch (e) { done = [done, String(e.message)]; } done",
      );
      assert.equal(over.kind, "returned");
      const [done, message] = (over as { value: [number, string] }).value;
      assert.equal(done, 1000);
      assert.match(
        message,
        /One eval call can make at most 1000 calls to tools and the other bindings, so probe\.count was not called\./,
      );
      assert.doesNotMatch(message, /PTC|host_call/, "the error names no internals");
      assert.deepEqual(
        await counted(5),
        { kind: "returned", value: 5 },
        "a new eval call has a new budget",
      );
    } finally {
      runtime.dispose();
    }
  });
});
