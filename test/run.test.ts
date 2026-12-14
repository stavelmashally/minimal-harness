import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { startSandboxProxy } from "./helpers/sandbox-proxy.ts";
import { runCli, type CliResult } from "./helpers/cli.ts";
import {
  createFreshDatabase,
  destroyTrackedSandboxes,
  readSandboxFile,
  withCleanup,
} from "./helpers/services.ts";

afterEach(destroyTrackedSandboxes);

describe("run", () => {
  test("a command runs in the workspace and the run completes", async () => {
    const result = await runCli(["run", "make a file"], {
      script: [
        {
          text: "I make a file.",
          toolCalls: [{ name: "execute", args: { command: "pwd && echo hello > hello.txt" } }],
          expectTools: ["execute", "eval"],
        },
        { text: "The file is ready." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.threadId, "the CLI prints the thread ID");
    assert.match(result.stdout, /I make a file\./);
    assert.match(result.stdout, /^\$ pwd && echo hello > hello\.txt$/m);
    assert.match(result.stdout, /^\/workspace$/m);
    assert.match(result.stdout, /The file is ready\./);
    assert.match(result.stdout, /^state: completed$/m);
    assert.equal(result.stdout.match(/^\$ pwd/gm)?.length, 1, "each event is printed once");
    assert.equal(result.stdout.match(/The file is ready\./g)?.length, 1);
    assert.equal(await readSandboxFile(result.threadId, "/workspace/hello.txt"), "hello\n");
  });

  test("the example of the README runs without a model key", async () => {
    const result = await runCli(["run", "make a file"], {
      env: { HARNESS_CONFIG: new URL("../examples/scripted.config.ts", import.meta.url).pathname },
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^state: completed$/m);
    assert.ok(result.threadId, "the CLI prints the thread ID");
    assert.equal(await readSandboxFile(result.threadId, "/workspace/hello.txt"), "hello\n");
  });

  test("the exit code of a command goes back to the model", async () => {
    const result = await runCli(["run", "fail a command"], {
      script: [
        { toolCalls: [{ name: "execute", args: { command: "echo oops >&2; exit 7" } }] },
        { text: "The command failed." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /oops/);
    assert.match(result.stdout, /exit code 7/);
  });

  test("the model has no other tools than execute and eval", async () => {
    const result = await runCli(["run", "check the tools"], {
      script: [{ text: "Done.", expectTools: ["execute", "read_file"] }],
    });

    assert.equal(result.exitCode, 1);
    assert.match(
      result.stderr,
      /expected the model tools \[execute, read_file\] but got \[eval, execute\]/,
    );
    assert.match(result.stdout, /^state: failed$/m);
  });

  test("a failed run has exit code 1", async () => {
    const result = await runCli(["run", "run out of script"], {
      script: [{ toolCalls: [{ name: "execute", args: { command: "true" } }] }],
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /The script has no step 1/);
    assert.match(result.stdout, /^state: failed$/m);
  });
});

const evalStep = (code: string) => ({ toolCalls: [{ name: "eval", args: { code } }] });

describe("eval", () => {
  test("the returned value goes back to the model", async () => {
    const result = await runCli(["run", "compute"], {
      script: [evalStep("const xs = [1, 2, 3]; xs.map((x) => x * 2)"), { text: "Done." }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^js> const xs = \[1, 2, 3\]; xs\.map\(\(x\) => x \* 2\)$/m);
    assert.match(result.stdout, /^\[2,4,6\]$/m);
    assert.match(result.stdout, /^state: completed$/m);
  });

  test("an error that the code throws is a tool error and the run continues", async () => {
    const result = await runCli(["run", "throw"], {
      script: [evalStep('throw new Error("boom")'), { text: "I saw the error." }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^Error: boom$/m);
    assert.match(result.stdout, /I saw the error\./);
    assert.match(result.stdout, /^state: completed$/m);
  });

  test("code that loops stops at the time limit and the run continues", async () => {
    const started = Date.now();
    const result = await runCli(["run", "loop"], {
      script: [evalStep("while (true) {}"), { text: "It stopped." }],
      evalTimeoutSeconds: 1,
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /longer than the limit of 1 seconds/);
    assert.match(result.stdout, /It stopped\./);
    assert.ok(Date.now() - started < 30_000);
  });

  test("variables last between eval calls in one run", async () => {
    const result = await runCli(["run", "keep"], {
      script: [evalStep("globalThis.kept = 41"), evalStep("kept + 1"), { text: "Done." }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^42$/m);
  });

  test("the code has no network, filesystem, process or environment", async () => {
    const probe = `({
      fetch: typeof fetch,
      xhr: typeof XMLHttpRequest,
      webSocket: typeof WebSocket,
      process: typeof process,
      env: typeof process === "undefined" ? "none" : typeof process.env,
      require: typeof require,
      tools: typeof tools,
      timers: typeof setTimeout,
    })`;
    const result = await runCli(["run", "probe"], {
      script: [
        evalStep(probe),
        evalStep('await import("node:fs")'),
        evalStep("process.env.DATABASE_URL"),
        evalStep('await fetch("http://localhost:28090/health")'),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(
      result.stdout,
      /^\{"fetch":"undefined","xhr":"undefined","webSocket":"undefined","process":"undefined","env":"none","require":"undefined","tools":"object","timers":"undefined"\}$/m,
    );
    assert.match(result.stdout, /could not load module/);
    assert.match(result.stdout, /^ReferenceError: .*process/m);
    assert.match(result.stdout, /^ReferenceError: .*fetch/m);
  });
});

/**
 * Eval code that hurts the code runtime. The run must go on: a later eval call
 * returns a value, and the run completes. The time bound makes a hang fail at once.
 */
async function assertRunContinues(bad: string, evalTimeoutSeconds = 5): Promise<CliResult> {
  const result = await runCli(["run", "break the code runtime"], {
    script: [evalStep(bad), evalStep("21 * 2"), { text: "Done." }],
    evalTimeoutSeconds,
    timeoutMs: 60_000,
  });

  assert.equal(result.timedOut, false, `the run hung. ${result.stdout}`);
  assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /^42$/m, "a later eval call returns its value");
  assert.match(result.stdout, /^state: completed$/m);
  return result;
}

describe("eval code that hurts the code runtime", () => {
  test("a native hang is stopped at the time limit, and the variables are lost", async () => {
    const result = await runCli(["run", "hang"], {
      script: [
        evalStep("globalThis.kept = 1"),
        evalStep("new Array(4e9)"),
        evalStep("const a = []; a.length = 4e9; a.toString()"),
        evalStep("typeof kept"),
        evalStep("21 * 2"),
        { text: "Done." },
      ],
      evalTimeoutSeconds: 2,
      timeoutMs: 60_000,
    });

    assert.equal(result.timedOut, false, `the run hung. ${result.stdout}`);
    assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /ran longer than the limit of 2 seconds/);
    assert.match(result.stdout, /variables of earlier eval calls are lost/);
    assert.match(result.stdout, /^undefined$/m);
    assert.match(result.stdout, /^42$/m);
    assert.match(result.stdout, /^state: completed$/m);
  });

  const overflows = {
    "sync recursion": "(function f(n) { return f(n + 1) + 1 })(0)",
    "async recursion": "(async function f(n) { return (await f(n + 1)) + 1 })(0)",
    "deep JSON.parse": 'JSON.parse("[".repeat(1e6) + "]".repeat(1e6))',
    "deep JSON.stringify": "let o = []; for (let i = 0; i < 1e6; i++) o = [o]; JSON.stringify(o)",
    "a deep returned value": "let o = []; for (let i = 0; i < 1e4; i++) o = [o]; o",
  };
  for (const [name, code] of Object.entries(overflows)) {
    test(`a stack overflow from ${name} is a tool error and the run continues`, async () => {
      await assertRunContinues(code);
    });
  }

  test("code that fills the memory is a tool error and the run continues", async () => {
    const result = await assertRunContinues(
      "const a = []; while (true) a.push(new Array(1e6).fill(1))",
      30,
    );
    assert.match(result.stdout, /out of memory/i);
  });

  test("three eval calls in one model step on first use all run", async () => {
    const counter = "globalThis.n = (globalThis.n ?? 0) + 1; n";
    const result = await runCli(["run", "parallel"], {
      script: [
        {
          toolCalls: [
            { name: "eval", args: { code: counter } },
            { name: "eval", args: { code: counter } },
            { name: "eval", args: { code: counter } },
          ],
        },
        { text: "Done." },
      ],
      timeoutMs: 60_000,
    });

    assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
    for (const n of [1, 2, 3]) assert.match(result.stdout, new RegExp(`^${n}$`, "m"));
    assert.match(result.stdout, /^state: completed$/m);
  });

  test("a BigInt result is text", async () => {
    const result = await assertRunContinues("1n");
    assert.match(result.stdout, /^1n$/m);
  });

  test("a function, a symbol and a cyclic object are results, not crashes", async () => {
    const result = await runCli(["run", "odd values"], {
      script: [
        evalStep("(function named() {})"),
        evalStep('Symbol("s")'),
        evalStep('throw Symbol("t")'),
        evalStep("const a = {}; a.self = a; a"),
        evalStep("21 * 2"),
        { text: "Done." },
      ],
      timeoutMs: 60_000,
    });

    assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /^function named\(\) \{\}$/m);
    assert.match(result.stdout, /^js> Symbol\("s"\)\nSymbol\(s\)$/m);
    assert.match(result.stdout, /^js> throw Symbol\("t"\)\nSymbol\(t\)$/m);
    assert.match(result.stdout, /^42$/m);
    assert.match(result.stdout, /^state: completed$/m);
  });

  test("a thrown value that is not an Error gives its text", async () => {
    const result = await runCli(["run", "throw values"], {
      script: [
        evalStep('throw "str"'),
        evalStep("throw { a: 1 }"),
        evalStep("throw null"),
        evalStep('Promise.reject("x")'),
        { text: "Done." },
      ],
      timeoutMs: 60_000,
    });

    assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /^js> throw "str"\nstr$/m);
    assert.match(result.stdout, /^js> throw \{ a: 1 \}\n\{"a":1\}$/m);
    assert.match(result.stdout, /^js> throw null\nnull$/m);
    assert.match(result.stdout, /^js> Promise\.reject\("x"\)\nx$/m);
  });

  test("console methods do nothing", async () => {
    const result = await runCli(["run", "log"], {
      script: [
        evalStep('console.log("hi", { a: 1 }); console.warn("w"); console.error("e"); 7'),
        { text: "Done." },
      ],
      timeoutMs: 60_000,
    });

    assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /^7$/m);
    assert.doesNotMatch(result.stdout, /^hi/m);
  });

  test("a result over the limit is cut and the output says so", async () => {
    const result = await runCli(["run", "big"], {
      script: [
        evalStep('"x".repeat(100000)'),
        evalStep("Array.from({ length: 50000 }, (_, i) => i)"),
        { text: "Done." },
      ],
      timeoutMs: 60_000,
    });

    assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
    assert.equal(result.stdout.match(/The output is cut at 20000 characters/g)?.length, 2);
    assert.ok(result.stdout.length < 50_000, `the output has ${result.stdout.length} characters`);
    assert.match(result.stdout, /^\[0,1,2,3,/m);
  });
});

describe("concurrent starts", () => {
  test("two runs that start together on a fresh database both complete", async () => {
    const database = await createFreshDatabase();
    await withCleanup(
      async () => {
        const options = {
          env: { DATABASE_URL: database.url },
          script: [{ text: "Done." }],
        };
        // Both CLIs initialize the fresh schema together. Only sandbox creation waits.
        const first = runCli(["run", "first"], options);
        const proxy = await startSandboxProxy(first.then(destroyTrackedSandboxes));
        const results = await Promise.all([
          first,
          runCli(["run", "second"], { ...options, env: { ...options.env, ...proxy.env } }),
        ]).finally(() => proxy.close());

        for (const result of results) {
          assert.equal(result.exitCode, 0, result.stderr);
          assert.match(result.stdout, /^state: completed$/m);
        }
      },
      destroyTrackedSandboxes,
      () => database.drop(),
    );
  });
});

describe("start-up errors", () => {
  test("a missing prompt is a usage error", async () => {
    const result = await runCli(["run"]);

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Usage: run/);
  });

  test("an eval time limit above one day is a configuration error", async () => {
    const result = await runCli(["run", "hello"], {
      script: [{ text: "Done." }],
      evalTimeoutSeconds: 1e9,
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /limits\.evalTimeoutSeconds/);
  });

  test("a missing model key is a configuration error", async () => {
    const result = await runCli(["run", "hello"], { env: { OPENROUTER_API_KEY: "" } });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /OPENROUTER_API_KEY is not set/);
  });
});
