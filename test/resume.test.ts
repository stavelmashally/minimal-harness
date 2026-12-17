import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import pg from "pg";
import { runCli, startCli } from "./helpers/cli.ts";
import {
  countEffect,
  checkpointMessages,
  crash,
  effectCount,
  killScene,
  rollBackToUnsavedToolStep,
  savedToolResults,
  waitForOutput,
  waitUntil,
  type KillScene,
} from "./helpers/kill.ts";
import { OtlpReceiver } from "./helpers/otlp.ts";
import {
  destroySandboxOf,
  destroyTrackedSandboxes,
  readSandboxFile,
  sandboxIdOf,
  serviceEnv,
} from "./helpers/services.ts";
import { runLockName } from "../src/thread/run-state.ts";
import type { Script } from "../src/agent/scripted-model.ts";
import type { ThreadId } from "../src/types.ts";

afterEach(destroyTrackedSandboxes);

/** A child that should end at once, or stay held, is killed after this time, so that a fault fails the test and does not hang it. */
const HANG_LIMIT_MS = 240_000;
const HANG_LIMIT = { timeoutMs: HANG_LIMIT_MS };

const execute = (command: string) => ({ toolCalls: [{ name: "execute", args: { command } }] });

const NOTICE = "The workspace is reset.";
const INTERRUPTED = "The harness stopped while this command ran.";

/** The number of reset notices in the saved conversation of a thread. */
const noticesIn = (messages: BaseMessage[]): number =>
  messages.filter((message) => message.type === "human" && message.text.includes(NOTICE)).length;

/** Start a run, kill it during its held model call, and return its thread. */
async function crashDuringHeldCall(
  scene: KillScene,
  script: Script,
  heldStep: number,
  options: { maxModelCalls?: number } = {},
): Promise<string> {
  const cli = startCli(["run", "work"], { script, env: scene.env, ...options });
  await scene.waitForCall(heldStep);
  const killed = await crash(cli);
  assert.ok(killed.threadId, killed.stdout);
  return killed.threadId;
}

/** Start a run and leave it in its held model call. */
async function startHeldRun(scene: KillScene, script: Script, heldStep: number) {
  const cli = startCli(["run", "work"], { script, env: scene.env, timeoutMs: HANG_LIMIT_MS });
  await scene.waitForCall(heldStep);
  await waitForOutput(cli, /^thread: \S+$/m);
  return { cli, threadId: /^thread: (\S+)$/m.exec(cli.output())![1]! };
}

describe("resume after a crash during a model call (kill test 1)", () => {
  test("the run completes, and neither the finished commands nor the finished model calls are done again", async () => {
    const scene = killScene();
    const script: Script = [
      execute(countEffect("counter.txt")),
      execute("echo second"),
      scene.heldStep({ text: "All done.", rejectInput: "workspace is reset" }),
    ];
    const threadId = await crashDuringHeldCall(scene, script, 2);
    assert.deepEqual(scene.calls(), [0, 1, 2]);
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.equal(resumed.threadId, threadId);
    assert.match(resumed.stdout, /^All done\.$/m);
    assert.match(resumed.stdout, /^state: completed$/m);
    // The feed shows what happens after the resume, not the messages from before it.
    assert.doesNotMatch(resumed.stdout, /echo second/);
    assert.equal(await effectCount(threadId, "counter.txt"), 1);
    // Steps 0 and 1 were made once. The held step 2 was made again.
    assert.deepEqual(scene.calls(), [0, 1, 2, 2]);
  });

  test("a crash after a tool step finished and before its checkpoint was saved can be resumed", async () => {
    const scene = killScene();
    const script: Script = [execute(countEffect("counter.txt")), { text: "All done." }];
    const finished = await runCli(["run", "work"], { script, env: scene.env });
    assert.equal(finished.exitCode, 0, finished.stderr);
    assert.ok(finished.threadId);
    await rollBackToUnsavedToolStep(finished.threadId);

    const resumed = await runCli(["resume", finished.threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.doesNotMatch(resumed.stdout, /Nothing to resume/);
    assert.match(resumed.stdout, /^All done\.$/m);
    assert.match(resumed.stdout, /^state: completed$/m);
    assert.equal(await effectCount(finished.threadId, "counter.txt"), 1, "the command ran once");
    assert.deepEqual(scene.calls(), [0, 1, 1], "the final model call was made again");
  });

  test("a crash during the first model call of a new thread can be resumed", async () => {
    const scene = killScene();
    const script: Script = [scene.heldStep({ text: "Hello." })];
    const threadId = await crashDuringHeldCall(scene, script, 0);
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Hello\.$/m);
    assert.match(resumed.stdout, /^state: completed$/m);
    assert.deepEqual(scene.calls(), [0, 0]);
  });

  test("the model-call limit covers the interrupted run and its continuation together", async () => {
    const scene = killScene();
    const script: Script = [
      execute("echo step-0"),
      execute("echo step-1"),
      scene.heldStep(execute("echo step-2")),
      execute("echo step-3"),
      { text: "unreachable" },
    ];
    const threadId = await crashDuringHeldCall(scene, script, 2, { maxModelCalls: 3 });
    scene.release();

    const resumed = await runCli(["resume", threadId], {
      script,
      env: scene.env,
      maxModelCalls: 3,
    });

    assert.equal(resumed.exitCode, 3, resumed.stderr);
    assert.match(resumed.stdout, /^step-2$/m);
    assert.doesNotMatch(resumed.stdout, /^step-3$/m);
    assert.match(resumed.stdout, /^state: stopped_at_limit$/m);
  });

  test("a sandbox that was lost during the outage is replaced, and the model learns that the workspace is reset once per loss", async () => {
    const scene = killScene();
    const script: Script = [
      execute(countEffect("counter.txt")),
      scene.heldStep({ text: "Told.", expectInput: NOTICE }),
      { text: "Again." },
      { text: "Told again.", expectInput: NOTICE },
    ];
    const threadId = await crashDuringHeldCall(scene, script, 1);
    const lost = await sandboxIdOf(threadId);
    await destroySandboxOf(threadId);
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Told\.$/m);
    assert.notEqual(await sandboxIdOf(threadId), lost);
    assert.equal(await effectCount(threadId, "counter.txt"), 0, "the workspace is new");
    assert.equal(noticesIn(await checkpointMessages(threadId)), 1);

    const later = await runCli(["run", "--thread", threadId, "again"], { script, env: scene.env });
    assert.equal(later.exitCode, 0, later.stderr);
    assert.equal(
      noticesIn(await checkpointMessages(threadId)),
      1,
      "the sandbox was not lost again",
    );

    await destroySandboxOf(threadId);
    const afterSecondLoss = await runCli(["run", "--thread", threadId, "third"], {
      script,
      env: scene.env,
    });
    assert.equal(afterSecondLoss.exitCode, 0, afterSecondLoss.stderr);
    assert.equal(noticesIn(await checkpointMessages(threadId)), 2, "one notice for each loss");
  });

  test("a resume that is killed after it saved the notice, and is run again, leaves one notice", async () => {
    const scene = killScene();
    const script: Script = [
      execute(countEffect("counter.txt")),
      scene.heldStep({ text: "Told.", expectInput: NOTICE }),
    ];
    const threadId = await crashDuringHeldCall(scene, script, 1);
    const lost = await sandboxIdOf(threadId);
    await destroySandboxOf(threadId);
    const killedResume = startCli(["resume", threadId], { script, env: scene.env, ...HANG_LIMIT });
    await waitUntil(() => scene.calls().length === 3, "the held call of the resume");
    await crash(killedResume);
    // The checkpoint is as a kill before the rebind leaves it: the notice is saved, and the
    // thread is bound to the lost sandbox. The sandbox of the killed resume is left unbound.
    await destroySandboxOf(threadId);
    const admin = new pg.Client({ connectionString: serviceEnv.DATABASE_URL });
    await admin.connect();
    await admin.query("update thread_sandboxes set sandbox_id = $2 where thread_id = $1", [
      threadId,
      lost,
    ]);
    await admin.end();
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Told\.$/m);
    assert.equal(noticesIn(await checkpointMessages(threadId)), 1);
  });
});

describe("resume after a crash during a tool call, with the sandbox lost", () => {
  /** A command that marks that it started, then runs until the yield window ends. */
  const longCommand = execute("touch started; sleep 600");
  const YIELD_SECONDS = 10;

  /**
   * Each tool call of an assistant message has its tool result right after that message, and
   * the notice is in the conversation once. Anthropic rejects a conversation where a message
   * comes between a tool call and its result.
   */
  function assertValidConversation(messages: BaseMessage[], interruptedCallId: string): void {
    const order = messages.map((message) => message.type).join(",");
    messages.forEach((message, index) => {
      if (!AIMessage.isInstance(message) || !message.tool_calls?.length) return;
      const callIds = message.tool_calls.map((call) => call.id).toSorted();
      const results = messages.slice(index + 1, index + 1 + callIds.length);
      assert.ok(
        results.every((result) => ToolMessage.isInstance(result)),
        order,
      );
      const resultIds = results.map((result) => (result as ToolMessage).tool_call_id).toSorted();
      assert.deepEqual(resultIds, callIds, order);
    });
    assert.equal(noticesIn(messages), 1, order);
    const interrupted = messages.filter(
      (message) =>
        ToolMessage.isInstance(message) &&
        message.tool_call_id === interruptedCallId &&
        message.text.startsWith(INTERRUPTED),
    );
    assert.equal(interrupted.length, 1, "the pending call got the interrupted error once");
  }

  async function crashDuringTool(scene: KillScene, script: Script, finishedCalls: number) {
    const cli = startCli(["run", "work"], { script, env: scene.env, yieldSeconds: YIELD_SECONDS });
    await waitForOutput(cli, /^thread: \S+$/m);
    const threadId = /^thread: (\S+)$/m.exec(cli.output())![1]!;
    await waitUntil(
      () =>
        readSandboxFile(threadId, "/workspace/started").then(
          () => true,
          () => false,
        ),
      "the long command to start",
    );
    await waitUntil(
      async () => (await savedToolResults(threadId)) === finishedCalls,
      `${finishedCalls} saved tool results`,
    );
    await crash(cli);
    await destroySandboxOf(threadId);
    return threadId;
  }

  test("one pending tool call gets the interrupted error before the notice", async () => {
    const scene = killScene();
    const script: Script = [longCommand, { text: "Told.", expectInput: NOTICE }];
    const threadId = await crashDuringTool(scene, script, 0);

    const resumed = await runCli(["resume", threadId], {
      script,
      env: scene.env,
      yieldSeconds: YIELD_SECONDS,
    });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Told\.$/m);
    assertValidConversation(await checkpointMessages(threadId), "call_0_0");
  });

  test("parallel tool calls, one finished and one pending, get their results before the notice", async () => {
    const scene = killScene();
    const script: Script = [
      { toolCalls: [...execute(countEffect("a.txt")).toolCalls, ...longCommand.toolCalls] },
      { text: "Told.", expectInput: NOTICE },
    ];
    const threadId = await crashDuringTool(scene, script, 1);

    const resumed = await runCli(["resume", threadId], {
      script,
      env: scene.env,
      yieldSeconds: YIELD_SECONDS,
    });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Told\.$/m);
    assertValidConversation(await checkpointMessages(threadId), "call_0_1");
    assert.equal(await effectCount(threadId, "a.txt"), 0, "the finished call did not run again");
  });
});

describe("resume on a thread with no interrupted run", () => {
  test("a thread whose run completed has nothing to resume, and no run starts", async () => {
    const scene = killScene();
    const script: Script = [{ text: "Done." }];
    const first = await runCli(["run", "work"], { script, env: scene.env });
    assert.equal(first.exitCode, 0, first.stderr);
    assert.ok(first.threadId);
    const sandboxId = await sandboxIdOf(first.threadId);

    const resumed = await runCli(["resume", first.threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /Nothing to resume/);
    assert.match(resumed.stdout, /^state: idle$/m);
    assert.deepEqual(scene.calls(), [0], "no model call");
    assert.equal(await sandboxIdOf(first.threadId), sandboxId);
  });

  test("a second resume has nothing to resume", async () => {
    const scene = killScene();
    const script: Script = [scene.heldStep({ text: "Hello." })];
    const threadId = await crashDuringHeldCall(scene, script, 0);
    scene.release();
    const first = await runCli(["resume", threadId], { script, env: scene.env });
    assert.equal(first.exitCode, 0, first.stderr);

    const second = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(second.exitCode, 0, second.stderr);
    assert.match(second.stdout, /Nothing to resume/);
    assert.deepEqual(scene.calls(), [0, 0]);
  });

  test("a run that failed on its own is not interrupted", async () => {
    const scene = killScene();
    const script: Script = [{ text: "Never.", failTimes: 1, failPermanently: true }];
    const failed = await runCli(["run", "fail"], { script, env: scene.env });
    assert.equal(failed.exitCode, 1, failed.stderr);
    assert.ok(failed.threadId);

    const resumed = await runCli(["resume", failed.threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /Nothing to resume/);
  });

  test("an unknown thread is a usage error", async () => {
    const result = await runCli(["resume", "no-such-thread"], { script: [{ text: "unused" }] });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Thread no-such-thread does not exist/);
  });

  test("a resume with no thread is a usage error that names the command", async () => {
    const result = await runCli(["resume"], { script: [{ text: "unused" }] });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /resume <thread>/);
  });
});

describe("a thread with an interrupted run", () => {
  test("run --thread fails with an error that points to resume, and the run can still be resumed", async () => {
    const scene = killScene();
    const script: Script = [scene.heldStep({ text: "Hello." })];
    const threadId = await crashDuringHeldCall(scene, script, 0);

    const refused = await runCli(["run", "new input", "--thread", threadId], {
      script,
      env: scene.env,
      ...HANG_LIMIT,
    });

    assert.equal(refused.exitCode, 2);
    assert.match(refused.stderr, new RegExp(`interrupted run. Use .resume ${threadId}. `));
    assert.doesNotMatch(refused.stdout, /^thread:/m, "no run started");
    assert.deepEqual(scene.calls(), [0], "no model call");

    scene.release();
    const resumed = await runCli(["resume", threadId], { script, env: scene.env });
    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Hello\.$/m);
  });

  test("end is allowed, and the run cannot be resumed after it", async () => {
    const scene = killScene();
    const script: Script = [scene.heldStep({ text: "Hello." })];
    const threadId = await crashDuringHeldCall(scene, script, 0);

    const ended = await runCli(["end", threadId], { script });
    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(ended.exitCode, 0, ended.stderr);
    assert.match(ended.stdout, /^state: ended$/m);
    assert.equal(resumed.exitCode, 2);
    assert.match(resumed.stderr, new RegExp(`Thread ${threadId} has ended`));
  });
});

describe("a thread with a run in progress", () => {
  test("run --thread, resume, export and end are refused, and the run is not harmed", async () => {
    const scene = killScene();
    const script: Script = [execute(countEffect("counter.txt")), scene.heldStep({ text: "Done." })];
    const { cli: running, threadId } = await startHeldRun(scene, script, 1);

    const refusals = await Promise.all([
      runCli(["run", "more", "--thread", threadId], { script, env: scene.env, ...HANG_LIMIT }),
      runCli(["resume", threadId], { script, env: scene.env, ...HANG_LIMIT }),
      runCli(["end", threadId], { script, ...HANG_LIMIT }),
      runCli(["export", threadId], { script, ...HANG_LIMIT }),
    ]);

    for (const refusal of refusals) {
      assert.equal(refusal.exitCode, 2, refusal.stderr);
      assert.match(refusal.stderr, /is in use/);
    }
    assert.deepEqual(scene.calls(), [0, 1], "the refused commands made no model call");
    scene.release();
    const result = await running.result;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^state: completed$/m);
    assert.equal(await effectCount(threadId, "counter.txt"), 1);
  });

  test("two resume commands that start at the same time run once", async () => {
    const scene = killScene();
    const script: Script = [execute(countEffect("counter.txt")), scene.heldStep({ text: "Done." })];
    const threadId = await crashDuringHeldCall(scene, script, 1);

    const first = startCli(["resume", threadId], {
      script,
      env: scene.env,
      timeoutMs: HANG_LIMIT_MS,
    });
    const second = startCli(["resume", threadId], {
      script,
      env: scene.env,
      timeoutMs: HANG_LIMIT_MS,
    });
    // The held call keeps the winner busy, so the first command that ends is the loser.
    const loser = await Promise.race([first.result, second.result]);
    scene.release();
    const [a, b] = await Promise.all([first.result, second.result]);
    const winner = loser === a ? b : a;

    assert.equal(loser.exitCode, 2, loser.stderr);
    assert.match(loser.stderr, /is in use/);
    assert.equal(winner.exitCode, 0, winner.stderr);
    assert.match(winner.stdout, /^state: completed$/m);
    assert.deepEqual(scene.calls(), [0, 1, 1], "one resume made the held call again");
    assert.equal(await effectCount(threadId, "counter.txt"), 1);
  });

  test("a run that loses its lock connection stops, and the thread can be resumed", async () => {
    const scene = killScene();
    const script: Script = [scene.heldStep({ text: "Hello." })];
    const { cli: running, threadId } = await startHeldRun(scene, script, 0);

    const admin = new pg.Client({ connectionString: serviceEnv.DATABASE_URL });
    await admin.connect();
    try {
      // The lock key is the hash of the lock name. Postgres splits it into classid and objid.
      const holder = `select pid from pg_locks where locktype = 'advisory'
        and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`;
      const name = runLockName(threadId as ThreadId);
      await waitUntil(async () => (await admin.query(holder, [name])).rowCount === 1, "the lock");
      const { rows } = await admin.query<{ pid: number }>(holder, [name]);
      await admin.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
    } finally {
      await admin.end();
    }
    const stopped = await running.result;

    assert.equal(stopped.exitCode, 1);
    assert.match(stopped.stderr, /the run lock was lost/);
    scene.release();
    const resumed = await runCli(["resume", threadId], { script, env: scene.env });
    assert.equal(resumed.exitCode, 0, resumed.stderr);
  });
});

describe("telemetry of a resume", () => {
  test("a resume sends its own trace with the conversation ID of the thread", async () => {
    const receiver = await OtlpReceiver.start();
    try {
      const scene = killScene();
      const script: Script = [scene.heldStep({ text: "Hello." })];
      const threadId = await crashDuringHeldCall(scene, script, 0);
      scene.release();

      const resumed = await runCli(["resume", threadId], {
        script,
        env: {
          ...scene.env,
          OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        },
      });

      assert.equal(resumed.exitCode, 0, resumed.stderr);
      const runs = receiver.spans.filter((span) => span.name.startsWith("invoke_agent"));
      assert.equal(runs.length, 1, `${resumed.stderr}${receiver.requests.length} requests`);
      assert.equal(runs[0]!.attributes["gen_ai.conversation.id"], threadId);
      assert.equal(runs[0]!.attributes["minimal_harness.run.outcome"], "completed");
      assert.equal(receiver.spans.filter((span) => span.name.startsWith("chat")).length, 1);
      assert.doesNotMatch(resumed.stderr, /warning: telemetry/);
    } finally {
      await receiver.stop();
    }
  });
});
