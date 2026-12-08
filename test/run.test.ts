import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { runCli } from "./helpers/cli.ts";
import {
  createFreshDatabase,
  destroyTrackedSandboxes,
  readSandboxFile,
} from "./helpers/services.ts";

after(destroyTrackedSandboxes);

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

  test("a run that reaches the model-call limit has exit code 3", async () => {
    const step = { toolCalls: [{ name: "execute", args: { command: "true" } }] };
    const result = await runCli(["run", "never stop"], {
      script: [step, step, step, step, step, { text: "unreachable" }],
      maxModelCalls: 2,
    });

    assert.equal(result.exitCode, 3, result.stderr);
    assert.match(result.stdout, /^state: stopped_at_limit$/m);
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

  test("variables last in the run and not in the next run", async () => {
    const first = await runCli(["run", "keep"], {
      script: [evalStep("globalThis.kept = 41"), evalStep("kept + 1"), { text: "Done." }],
    });
    assert.equal(first.exitCode, 0, first.stderr);
    assert.match(first.stdout, /^42$/m);

    const second = await runCli(["run", "look"], {
      script: [evalStep("typeof kept"), { text: "Done." }],
    });
    assert.equal(second.exitCode, 0, second.stderr);
    assert.match(second.stdout, /^undefined$/m);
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
      /^\{"fetch":"undefined","xhr":"undefined","webSocket":"undefined","process":"undefined","env":"none","require":"undefined","tools":"undefined","timers":"undefined"\}$/m,
    );
    assert.match(result.stdout, /could not load module/);
    assert.match(result.stdout, /^ReferenceError: .*process/m);
    assert.match(result.stdout, /^ReferenceError: .*fetch/m);
  });
});

describe("concurrent starts", () => {
  test("two runs that start together on a fresh database both complete", async () => {
    const database = await createFreshDatabase();
    try {
      const options = {
        env: { DATABASE_URL: database.url },
        script: [{ text: "Done." }],
      };
      const results = await Promise.all([
        runCli(["run", "first"], options),
        runCli(["run", "second"], options),
      ]);

      for (const result of results) {
        assert.equal(result.exitCode, 0, result.stderr);
        assert.match(result.stdout, /^state: completed$/m);
      }
    } finally {
      await destroyTrackedSandboxes();
      await database.drop();
    }
  });
});

describe("start-up errors", () => {
  test("a missing prompt is a usage error", async () => {
    const result = await runCli(["run"]);

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Usage: run/);
  });

  test("a missing model key is a configuration error", async () => {
    const result = await runCli(["run", "hello"], { env: { ANTHROPIC_API_KEY: "" } });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /ANTHROPIC_API_KEY is not set/);
  });
});
