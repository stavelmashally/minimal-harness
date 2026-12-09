import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { ToolMessage } from "@langchain/core/messages";
import pg from "pg";
import { runCli, startCli, type RunningCli } from "./helpers/cli.ts";
import {
  checkpointMessages,
  countEffect,
  crash,
  effectCount,
  killScene,
  savedToolResults,
  waitForOutput,
  waitUntil,
} from "./helpers/kill.ts";
import {
  commandLogs,
  commandStart,
  commandStatus,
  startSandboxProxy,
  type SandboxProxy,
  type SandboxRequest,
} from "./helpers/sandbox-proxy.ts";
import { createFreshDatabase, destroyTrackedSandboxes, serviceEnv } from "./helpers/services.ts";
import type { Script } from "../src/scripted-model.ts";

after(destroyTrackedSandboxes);

/** Long enough that each command of these tests ends inside the yield window, or is killed there. */
const YIELD_SECONDS = 60;
const HANG_LIMIT = { timeoutMs: 240_000 };

const INTERRUPTED = "The harness stopped while this command ran.";

const execute = (command: string) => ({ name: "execute", args: { command } });
const step = (...commands: string[]): Script[number] => ({ toolCalls: commands.map(execute) });

/** A command that counts its run in `file` and then runs on, so that a kill falls inside it. */
const countThenSleep = (file: string): string => `${countEffect(file)}; sleep 20`;

/** The tool results of a thread, by tool call ID. */
async function toolResults(threadId: string): Promise<Map<string, ToolMessage[]>> {
  const results = new Map<string, ToolMessage[]>();
  for (const message of await checkpointMessages(threadId)) {
    if (!ToolMessage.isInstance(message)) continue;
    results.set(message.tool_call_id, [...(results.get(message.tool_call_id) ?? []), message]);
  }
  return results;
}

/** The one tool result of a call, which must be there exactly once. */
function onlyResult(results: Map<string, ToolMessage[]>, toolCallId: string): ToolMessage {
  const found = results.get(toolCallId) ?? [];
  assert.equal(found.length, 1, `tool results of ${toolCallId}`);
  return found[0]!;
}

function assertInterrupted(result: ToolMessage): void {
  assert.equal(result.status, "error");
  assert.ok(result.text.startsWith(INTERRUPTED), result.text);
}

/** Wait for a request that the proxy holds. A CLI that ends first fails the test. */
async function arrival(request: Promise<void>, cli: RunningCli): Promise<void> {
  const ended = cli.result.then((result) => {
    throw new Error(`The CLI ended first. ${result.stdout}${result.stderr}`);
  });
  await Promise.race([request, ended]);
}

async function threadOf(cli: RunningCli): Promise<string> {
  await waitForOutput(cli, /^thread: \S+$/m);
  return /^thread: (\S+)$/m.exec(cli.output())![1]!;
}

async function hasIntentRecord(threadId: string, toolCallId: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: serviceEnv.DATABASE_URL });
  await client.connect();
  try {
    const { rowCount } = await client.query(
      "select 1 from tool_call_intents where thread_id = $1 and tool_call_id = $2",
      [threadId, toolCallId],
    );
    return rowCount === 1;
  } finally {
    await client.end();
  }
}

/** Resume a thread with no proxy, and check that the run completed. */
async function resumeToEnd(threadId: string, script: Script, env: Record<string, string> = {}) {
  const resumed = await runCli(["resume", threadId], {
    script,
    env,
    yieldSeconds: YIELD_SECONDS,
    ...HANG_LIMIT,
  });
  assert.equal(resumed.exitCode, 0, resumed.stderr);
  assert.match(resumed.stdout, /^state: completed$/m);
  return resumed;
}

/** Run with all sandbox traffic through a proxy, which `body` may hold or fail. */
async function withProxy(body: (proxy: SandboxProxy) => Promise<void>): Promise<void> {
  const proxy = await startSandboxProxy();
  try {
    await body(proxy);
  } finally {
    await proxy.close();
  }
}

describe("an execute call that the harness stopped in is not run again (kill test 2)", () => {
  test("a kill during the command: the counter stays at 1, and the model gets the interrupted error", async () => {
    const script: Script = [step(countThenSleep("counter.txt")), { text: "Checked." }];
    const cli = startCli(["run", "work"], { script, yieldSeconds: YIELD_SECONDS, ...HANG_LIMIT });
    const threadId = await threadOf(cli);
    await waitUntil(async () => (await effectCount(threadId, "counter.txt")) === 1, "the command");
    await crash(cli);

    const resumed = await resumeToEnd(threadId, script);

    assert.match(resumed.stdout, /^Checked\.$/m);
    assert.ok(resumed.stdout.includes(INTERRUPTED), resumed.stdout);
    assert.equal(await effectCount(threadId, "counter.txt"), 1);
    assertInterrupted(onlyResult(await toolResults(threadId), "call_0_0"));
  });

  test("a kill after the command ended and before its result was saved: no second run", async () => {
    await withProxy(async (proxy) => {
      const script: Script = [step(countEffect("counter.txt")), { text: "Checked." }];
      const outputRead = proxy.hold(commandLogs);
      const cli = startCli(["run", "work"], {
        script,
        env: proxy.env,
        yieldSeconds: YIELD_SECONDS,
        ...HANG_LIMIT,
      });
      const threadId = await threadOf(cli);
      await arrival(outputRead, cli);
      assert.equal(await effectCount(threadId, "counter.txt"), 1, "the command ended");
      await crash(cli);

      await resumeToEnd(threadId, script);

      assert.equal(await effectCount(threadId, "counter.txt"), 1);
      assertInterrupted(onlyResult(await toolResults(threadId), "call_0_0"));
    });
  });

  test("a kill after the intent record was saved and before the command started: the command never runs", async () => {
    await withProxy(async (proxy) => {
      const script: Script = [step(countEffect("counter.txt")), { text: "Checked." }];
      const start = proxy.hold(commandStart("counter.txt"));
      const cli = startCli(["run", "work"], {
        script,
        env: proxy.env,
        yieldSeconds: YIELD_SECONDS,
        ...HANG_LIMIT,
      });
      const threadId = await threadOf(cli);
      await arrival(start, cli);
      assert.ok(await hasIntentRecord(threadId, "call_0_0"));
      await crash(cli);

      await resumeToEnd(threadId, script);

      assert.equal(await effectCount(threadId, "counter.txt"), 0, "the command never started");
      assertInterrupted(onlyResult(await toolResults(threadId), "call_0_0"));
    });
  });

  test("parallel calls: the finished call keeps its saved result, and the other one is interrupted", async () => {
    const script: Script = [
      step(`${countEffect("a.txt")}; echo a-done`, countThenSleep("b.txt")),
      { text: "Checked." },
    ];
    const cli = startCli(["run", "work"], { script, yieldSeconds: YIELD_SECONDS, ...HANG_LIMIT });
    const threadId = await threadOf(cli);
    await waitUntil(
      async () =>
        (await savedToolResults(threadId)) === 1 && (await effectCount(threadId, "b.txt")) === 1,
      "the first call to finish and the second to run",
    );
    await crash(cli);

    await resumeToEnd(threadId, script);

    assert.equal(await effectCount(threadId, "a.txt"), 1);
    assert.equal(await effectCount(threadId, "b.txt"), 1);
    const results = await toolResults(threadId);
    const finished = onlyResult(results, "call_0_0");
    assert.equal(finished.text, "a-done\n\n[Command succeeded with exit code 0]");
    assert.notEqual(finished.status, "error");
    assertInterrupted(onlyResult(results, "call_0_1"));
  });

  test("a second kill during the resume, then a resume again: still one run, and one interrupted error", async () => {
    const scene = killScene();
    const script: Script = [
      step(countThenSleep("counter.txt")),
      scene.heldStep({ text: "Checked." }),
    ];
    const cli = startCli(["run", "work"], {
      script,
      env: scene.env,
      yieldSeconds: YIELD_SECONDS,
      ...HANG_LIMIT,
    });
    const threadId = await threadOf(cli);
    await waitUntil(async () => (await effectCount(threadId, "counter.txt")) === 1, "the command");
    await crash(cli);
    const firstResume = startCli(["resume", threadId], {
      script,
      env: scene.env,
      yieldSeconds: YIELD_SECONDS,
      ...HANG_LIMIT,
    });
    await scene.waitForCall(1);
    await crash(firstResume);
    scene.release();

    await resumeToEnd(threadId, script, scene.env);

    assert.equal(await effectCount(threadId, "counter.txt"), 1);
    assertInterrupted(onlyResult(await toolResults(threadId), "call_0_0"));
    assert.deepEqual(scene.calls(), [0, 1, 1]);
  });
});

describe("no automatic second attempt of execute", () => {
  test("an execute call that fails after its command started is not tried again", async () => {
    await withProxy(async (proxy) => {
      const command = countEffect("counter.txt");
      const script: Script = [step(command), { text: "Seen." }];
      const started = (request: SandboxRequest) =>
        commandStatus(request) && proxy.requests().some(commandStart(command));
      void proxy.fail(started);

      const result = await runCli(["run", "work"], {
        script,
        env: proxy.env,
        yieldSeconds: YIELD_SECONDS,
        ...HANG_LIMIT,
      });

      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /^execute failed: /m);
      assert.match(result.stdout, /^Seen\.$/m);
      assert.equal(proxy.requests().filter(commandStart(command)).length, 1, "one start");
      assert.ok(result.threadId);
      assert.equal(await effectCount(result.threadId, "counter.txt"), 1);
    });
  });

  test("a start whose event stream ends before the command ID: the model is told that the command possibly started, and it is not run again", async () => {
    await withProxy(async (proxy) => {
      const command = countEffect("counter.txt");
      const script: Script = [step(command), { text: "Seen." }];
      void proxy.cut(commandStart(command), 0);

      const result = await runCli(["run", "work"], {
        script,
        env: proxy.env,
        yieldSeconds: YIELD_SECONDS,
        ...HANG_LIMIT,
      });

      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /^execute failed: The command possibly started/m);
      assert.match(result.stdout, /^Seen\.$/m);
      assert.equal(proxy.requests().filter(commandStart(command)).length, 1, "one start");
      assert.ok(result.threadId);
      assert.equal(await effectCount(result.threadId, "counter.txt"), 1);
    });
  });

  test("a start whose event stream ends after the command ID: the command is followed by its ID", async () => {
    await withProxy(async (proxy) => {
      const command = `${countEffect("counter.txt")}; echo counted`;
      const script: Script = [step(command), { text: "Seen." }];
      void proxy.cut(commandStart(command), 1);

      const result = await runCli(["run", "work"], {
        script,
        env: proxy.env,
        yieldSeconds: YIELD_SECONDS,
        ...HANG_LIMIT,
      });

      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /^counted\n\n\[Command succeeded with exit code 0\]$/m);
      assert.equal(proxy.requests().filter(commandStart(command)).length, 1, "one start");
      assert.ok(result.threadId);
      assert.equal(await effectCount(result.threadId, "counter.txt"), 1);
    });
  });

  test("a failed write of the intent record gives the model an error that says the command did not run, and the run continues", async () => {
    const database = await createFreshDatabase();
    try {
      const admin = new pg.Client({ connectionString: database.url });
      await admin.connect();
      await admin.query(`
        create table tool_call_intents (
          thread_id text not null,
          tool_call_id text not null,
          tool text not null,
          recorded_at timestamptz not null default now(),
          primary key (thread_id, tool_call_id)
        );
        create function refuse() returns trigger language plpgsql as
          $$ begin raise exception 'intent writes are refused by the test'; end $$;
        create trigger refuse before insert on tool_call_intents
          for each row when (new.tool_call_id = 'call_0_0') execute function refuse();`);
      await admin.end();
      const script: Script = [
        step(countEffect("counter.txt")),
        step("cat counter.txt 2>/dev/null || echo no-counter"),
        { text: "Done." },
      ];

      const result = await runCli(["run", "work"], {
        script,
        env: { DATABASE_URL: database.url },
        ...HANG_LIMIT,
      });

      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(
        result.stdout,
        /^execute failed: The harness could not record the call, so it did not run\. intent writes are refused by the test$/m,
      );
      assert.match(result.stdout, /^Done\.$/m);
      assert.match(result.stdout, /^no-counter$/m);
    } finally {
      await destroyTrackedSandboxes();
      await database.drop();
    }
  });
});
