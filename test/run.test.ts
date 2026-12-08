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
          expectTools: ["execute"],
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

  test("the model has no other tool than execute", async () => {
    const result = await runCli(["run", "check the tools"], {
      script: [{ text: "Done.", expectTools: ["execute", "read_file"] }],
    });

    assert.equal(result.exitCode, 1);
    assert.match(
      result.stderr,
      /expected the model tools \[execute, read_file\] but got \[execute\]/,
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
