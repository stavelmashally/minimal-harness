import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runCli, startCli } from "./helpers/cli.ts";
import { destroyTrackedSandboxes, destroySandboxOf } from "./helpers/services.ts";

after(destroyTrackedSandboxes);

const execute = (...commands: string[]) => ({
  toolCalls: commands.map((command) => ({ name: "execute", args: { command } })),
});

describe("model retry", () => {
  test("a model call that fails twice is tried again and the run completes", async () => {
    const result = await runCli(["run", "survive a short fault"], {
      script: [{ text: "Done.", failTimes: 2 }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^state: completed$/m);
  });

  test("a model call that fails on all 3 attempts fails the run", async () => {
    const result = await runCli(["run", "lose the provider"], {
      script: [{ text: "Done.", failTimes: 3 }],
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /fails on purpose \(attempt 3\)/);
    assert.doesNotMatch(result.stderr, /attempt 4/);
    assert.match(result.stdout, /^state: failed$/m);
  });

  test("the number of attempts is a configuration value", async () => {
    const result = await runCli(["run", "try once"], {
      script: [{ text: "Done.", failTimes: 1 }],
      modelAttempts: 1,
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /attempt 1\)/);
    assert.match(result.stdout, /^state: failed$/m);
  });

  test("a fault that is not transient is not tried again", async () => {
    const result = await runCli(["run", "hit a permanent fault"], {
      script: [{ text: "Done.", failTimes: 1, failPermanently: true }],
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.stdout, /^state: failed$/m);
  });
});

describe("model-call limit", () => {
  test("a limit of N allows exactly N model calls", async () => {
    const result = await runCli(["run", "never stop"], {
      script: [...[0, 1, 2, 3, 4].map((n) => execute(`echo step-${n}`)), { text: "unreachable" }],
      maxModelCalls: 3,
    });

    assert.equal(result.exitCode, 3, result.stderr);
    for (const n of [0, 1, 2]) assert.match(result.stdout, new RegExp(`^step-${n}$`, "m"));
    assert.doesNotMatch(result.stdout, /^step-3$/m);
    assert.match(result.stdout, /^state: stopped_at_limit$/m);
  });

  test("one model call with several tool calls counts once", async () => {
    const result = await runCli(["run", "call several tools"], {
      script: [
        execute("echo a", "echo b", "echo c"),
        execute("echo d"),
        execute("echo e"),
        { text: "unreachable" },
      ],
      maxModelCalls: 2,
    });

    assert.equal(result.exitCode, 3, result.stderr);
    for (const name of ["a", "b", "c", "d"]) {
      assert.match(result.stdout, new RegExp(`^${name}$`, "m"));
    }
    assert.doesNotMatch(result.stdout, /^e$/m);
    assert.match(result.stdout, /^state: stopped_at_limit$/m);
  });

  test("a run that ends within the limit completes", async () => {
    const result = await runCli(["run", "end in time"], {
      script: [execute("echo one"), { text: "Done." }],
      maxModelCalls: 2,
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^state: completed$/m);
  });
});

describe("tool errors", () => {
  test("a sandbox that disappears in the middle of a command goes back to the model", async () => {
    const cli = startCli(["run", "lose the sandbox"], {
      script: [execute("sleep 20"), { text: "The command failed." }],
    });
    while (!/^\$ sleep 20$/m.test(cli.output())) await sleep(100);
    const threadId = /^thread: (\S+)$/m.exec(cli.output())![1]!;
    await destroySandboxOf(threadId);
    const result = await cli.result;

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /execute failed: /);
    assert.match(result.stdout, /The command failed\./);
    assert.match(result.stdout, /^state: completed$/m);
  });
});
