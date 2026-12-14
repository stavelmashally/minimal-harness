import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runCli, startCli } from "./helpers/cli.ts";
import { destroyTrackedSandboxes, destroySandboxOf } from "./helpers/services.ts";

afterEach(destroyTrackedSandboxes);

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

describe("the model-call limit belongs to one run", () => {
  test("a thread continues after a run that stopped at the limit", async () => {
    const stopped = [execute("echo one"), execute("echo two")];
    const first = await runCli(["run", "stop at the limit"], {
      script: [...stopped, { text: "unreachable" }],
      maxModelCalls: 2,
    });
    assert.equal(first.exitCode, 3, first.stderr);
    assert.ok(first.threadId);

    const second = await runCli(["run", "carry on", "--thread", first.threadId], {
      script: [...stopped, execute("echo three"), { text: "Done." }],
      maxModelCalls: 2,
    });

    assert.equal(second.exitCode, 0, second.stderr);
    assert.match(second.stdout, /^three$/m);
    assert.match(second.stdout, /^state: completed$/m);
  });

  test("a thread continues after a failed run", async () => {
    const first = await runCli(["run", "fail after one call"], {
      script: [execute("echo one"), { text: "unreachable", failTimes: 1, failPermanently: true }],
      maxModelCalls: 2,
    });
    assert.equal(first.exitCode, 1, first.stderr);
    assert.ok(first.threadId);

    const second = await runCli(["run", "try again", "--thread", first.threadId], {
      script: [execute("echo one"), execute("echo two"), { text: "Done." }],
      maxModelCalls: 2,
    });

    assert.equal(second.exitCode, 0, second.stderr);
    assert.match(second.stdout, /^two$/m);
    assert.match(second.stdout, /^state: completed$/m);
  });

  test("a continued run is still held to the limit", async () => {
    const first = await runCli(["run", "finish"], {
      script: [execute("echo one"), { text: "Done." }],
      maxModelCalls: 2,
    });
    assert.equal(first.exitCode, 0, first.stderr);
    assert.ok(first.threadId);

    const second = await runCli(["run", "never stop", "--thread", first.threadId], {
      script: [
        execute("echo one"),
        { text: "Done." },
        execute("echo two"),
        execute("echo three"),
        execute("echo four"),
        { text: "unreachable" },
      ],
      maxModelCalls: 2,
    });

    assert.equal(second.exitCode, 3, second.stderr);
    assert.match(second.stdout, /^two$/m);
    assert.match(second.stdout, /^three$/m);
    assert.doesNotMatch(second.stdout, /^four$/m);
    assert.match(second.stdout, /^state: stopped_at_limit$/m);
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

    // The tool error goes back to the model, and the run goes on. At its end the run cannot
    // renew the sandbox that is gone, and a failed renewal fails the run (thread life).
    assert.match(result.stdout, /execute failed: /);
    assert.match(result.stdout, /The command failed\./);
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stderr, /Sandbox .* not found/);
    assert.match(result.stdout, /^state: failed$/m);
  });
});
