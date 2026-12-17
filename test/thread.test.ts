import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";
import { runCli, startCli } from "./helpers/cli.ts";
import {
  destroySandboxOf,
  destroyTrackedSandboxes,
  readSandboxFile,
  sandboxExpiryOf,
  sandboxIdOf,
  sandboxIsGone,
} from "./helpers/services.ts";
import type { Script } from "../src/agent/index.ts";

afterEach(destroyTrackedSandboxes);

/** The end command does not call the model, but the configuration needs one. */
const noScript: Script = [{ text: "unused" }];

const execute = (command: string) => ({ toolCalls: [{ name: "execute", args: { command } }] });

/** A thread with one finished run that wrote note.txt. Its script is the start of every later script. */
async function startThread(): Promise<{ threadId: string; first: Script }> {
  const first: Script = [execute("echo first > note.txt"), { text: "The note is ready." }];
  const result = await runCli(["run", "make a note"], { script: first });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.threadId);
  return { threadId: result.threadId, first };
}

describe("run --thread", () => {
  test("a second run uses the same sandbox, finds the file and sees the history", async () => {
    const { threadId, first } = await startThread();
    const sandboxId = await sandboxIdOf(threadId);

    const second = await runCli(["run", "read the note", "--thread", threadId], {
      script: [
        ...first,
        {
          ...execute("cat note.txt"),
          expectInput: "make a note",
          rejectInput: "workspace is reset",
        },
        { text: "The note says first." },
      ],
    });

    assert.equal(second.exitCode, 0, second.stderr);
    assert.equal(second.threadId, threadId);
    assert.match(second.stdout, /^first$/m);
    assert.match(second.stdout, /^state: completed$/m);
    assert.equal(await sandboxIdOf(threadId), sandboxId);
  });

  test("two threads have different sandboxes", async () => {
    const one = await startThread();
    await destroySandboxOf(one.threadId);
    const two = await startThread();

    assert.notEqual(one.threadId, two.threadId);
    assert.notEqual(await sandboxIdOf(one.threadId), await sandboxIdOf(two.threadId));
  });

  test("an empty thread ID is a usage error and no thread is made", async () => {
    const result = await runCli(["run", "hello", "--thread", ""], {
      script: [{ text: "unreachable" }],
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Thread  does not exist/);
    assert.doesNotMatch(result.stdout, /thread:/);
  });

  test("an unknown thread is a usage error and no thread is made", async () => {
    const result = await runCli(["run", "hello", "--thread", "no-such-thread"], {
      script: [{ text: "unreachable" }],
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Thread no-such-thread does not exist/);
    assert.equal(result.threadId, undefined);
    await assert.rejects(sandboxIdOf("no-such-thread"), /No sandbox is bound/);
  });
});

describe("a lost sandbox", () => {
  test("is replaced, and the model is told that the workspace is reset", async () => {
    const { threadId, first } = await startThread();
    const oldSandboxId = await sandboxIdOf(threadId);
    await destroySandboxOf(threadId);

    const second = await runCli(["run", "look around", "--thread", threadId], {
      script: [
        ...first,
        {
          ...execute("ls; echo second > second.txt"),
          expectInput: "The workspace is reset.",
        },
        { text: "The workspace is new." },
      ],
    });

    assert.equal(second.exitCode, 0, second.stderr);
    assert.doesNotMatch(second.stdout, /note\.txt/);
    const newSandboxId = await sandboxIdOf(threadId);
    assert.notEqual(newSandboxId, oldSandboxId);
    assert.equal(await readSandboxFile(threadId, "/workspace/second.txt"), "second\n");

    const third = await runCli(["run", "read again", "--thread", threadId], {
      script: [
        ...first,
        { ...execute("ls"), expectInput: "The workspace is reset." },
        { text: "The workspace is new." },
        execute("cat second.txt"),
        { text: "Same sandbox." },
      ],
    });
    assert.equal(third.exitCode, 0, third.stderr);
    assert.match(third.stdout, /^second$/m);
    assert.equal(await sandboxIdOf(threadId), newSandboxId);
  });
});

describe("sandbox lifetime", () => {
  const HOUR = 3600 * 1000;

  test("is renewed at the start and at the end of a run", async () => {
    const { threadId, first } = await startThread();
    const startedAt = Date.now();

    const running = startCli(["run", "wait", "--thread", threadId], {
      lifetimeSeconds: 2 * 3600,
      yieldSeconds: 30,
      script: [...first, execute("sleep 12"), { text: "Waited." }],
    });
    while (!running.output().includes("$ sleep 12")) await sleep(100);
    const duringRun = await sandboxExpiryOf(threadId);
    assert.ok(duringRun.getTime() >= startedAt + 2 * HOUR, "renewed at the start");

    const result = await running.result;
    assert.equal(result.exitCode, 0, result.stderr);
    const afterRun = await sandboxExpiryOf(threadId);
    assert.ok(afterRun.getTime() >= startedAt + 10_000 + 2 * HOUR, "renewed at the end");
  });

  test("is renewed at the end of a failed run", async () => {
    const { threadId, first } = await startThread();
    const startedAt = Date.now();

    const result = await runCli(["run", "fail", "--thread", threadId], {
      lifetimeSeconds: 2 * 3600,
      yieldSeconds: 30,
      script: [...first, execute("sleep 12")],
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.stdout, /^state: failed$/m);
    const expiry = await sandboxExpiryOf(threadId);
    assert.ok(expiry.getTime() >= startedAt + 10_000 + 2 * HOUR, "renewed at the end");
  });
});

describe("end", () => {
  test("destroys the sandbox, can run twice and closes the thread", async () => {
    const { threadId, first } = await startThread();
    const sandboxId = await sandboxIdOf(threadId);

    // No script, so the configuration is the default one, with the OpenRouter model and no key.
    // The end command does not need the model key.
    const ended = await runCli(["end", threadId], { env: { OPENROUTER_API_KEY: "" } });
    assert.equal(ended.exitCode, 0, ended.stderr);
    assert.match(ended.stdout, /^state: ended$/m);
    assert.equal(await sandboxIsGone(sandboxId), true);

    const again = await runCli(["end", threadId], { script: noScript });
    assert.equal(again.exitCode, 0, again.stderr);
    assert.match(again.stdout, /^state: ended$/m);

    const rerun = await runCli(["run", "more", "--thread", threadId], {
      script: [...first, { text: "unreachable" }],
    });
    assert.equal(rerun.exitCode, 2);
    assert.match(rerun.stderr, /has ended/);
    assert.equal(await sandboxIdOf(threadId), sandboxId, "no new sandbox is bound");
  });

  test("ends a thread whose sandbox is already gone", async () => {
    const { threadId } = await startThread();
    await destroySandboxOf(threadId);

    const result = await runCli(["end", threadId], { script: noScript });

    assert.equal(result.exitCode, 0, result.stderr);
  });

  test("an unknown thread is a usage error", async () => {
    const result = await runCli(["end", "no-such-thread"], { script: noScript });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Thread no-such-thread does not exist/);
  });
});

describe("usage", () => {
  test("a command without its thread or prompt is a usage error that shows the usage", async () => {
    assert.equal((await runCli(["end"])).exitCode, 2);
    assert.equal((await runCli(["run", "--thread", "x"])).exitCode, 2);

    const noPrompt = await runCli(["run"]);
    assert.equal(noPrompt.exitCode, 2);
    assert.match(noPrompt.stderr, /Usage: run/);

    const noThread = await runCli(["resume"], { script: [{ text: "unused" }] });
    assert.equal(noThread.exitCode, 2);
    assert.match(noThread.stderr, /resume <thread>/);
  });
});
