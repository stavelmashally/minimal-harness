import { exported } from "./helpers/trajectory.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import type { ToolMessage } from "@langchain/core/messages";
import { runCli, startCli, type CliOptions } from "./helpers/cli.ts";
import {
  countEffect,
  crash,
  killScene,
  onlyResult,
  rollBackToUnsavedToolStep,
  rowsOf,
  savedToolResults,
  threadOf,
  toolResults,
  waitUntil,
} from "./helpers/kill.ts";
import { startTestToolServer, type TestToolServer } from "./helpers/mcp-server.ts";
import { destroyTrackedSandboxes } from "./helpers/services.ts";
import type { Script } from "../src/agent/scripted-model.ts";

afterEach(destroyTrackedSandboxes);

const HANG_LIMIT = { timeoutMs: 240_000 };
const TOKEN = `docs-${randomUUID()}`;

const INTERRUPTED = "The harness stopped while this eval call ran or waited to run.";
const NO_CALLS = "No gateway tool call was started.";
const UNKNOWN = "result unknown: the call possibly reached the tool server";

const evalCall = (code: string) => ({ name: "eval", args: { code } });
const evalStep = (code: string): Script[number] => ({ toolCalls: [evalCall(code)] });

/** Eval code that waits in a gateway call, so that a kill falls inside it. */
const WAIT = "await tools.docs.slow({ ms: 50000 });";

/** Run `body` with its own tool server, so that its calls count for this test only. */
async function withToolServer(
  body: (server: TestToolServer, options: CliOptions) => Promise<void>,
): Promise<void> {
  const server = await startTestToolServer({ token: TOKEN, name: "docs" });
  try {
    await body(server, {
      toolServers: [
        {
          name: "docs",
          description: "Search the docs.",
          url: server.url,
          tokenEnv: "TEST_DOCS_TOKEN",
          tools: ["echo", "add", "fail", "slow"],
        },
      ],
      env: { TEST_DOCS_TOKEN: TOKEN },
      yieldSeconds: 60,
      ...HANG_LIMIT,
    });
  } finally {
    await server.close();
  }
}

const toolsCalled = (server: TestToolServer): string[] =>
  server.toolCalls().map((call) => call.tool);

const arrived = (server: TestToolServer, tool: string) => () => toolsCalled(server).includes(tool);

async function resumeToEnd(threadId: string, options: CliOptions) {
  const resumed = await runCli(["resume", threadId], options);
  assert.equal(resumed.exitCode, 0, resumed.stderr);
  assert.match(resumed.stdout, /^state: completed$/m);
  return resumed;
}

/** The lines of the call list in an interrupted error, without the times. */
const listedCalls = (result: ToolMessage): string[] =>
  [...result.text.matchAll(/^(\d+\. \S+: [^.]+)\. Started /gm)].map((match) => match[1]!);

function assertInterrupted(result: ToolMessage, calls: readonly string[]): void {
  assert.equal(result.status, "error");
  assert.ok(result.text.startsWith(INTERRUPTED), result.text);
  assert.deepEqual(listedCalls(result), calls, result.text);
  assert.equal(result.text.includes(NO_CALLS), calls.length === 0, result.text);
}

describe("eval code that the harness stopped in is not run again (kill test 4)", () => {
  test("a kill during a gateway call: each call reached the tool server once, and the model gets the list of the calls", async () => {
    await withToolServer(async (server, options) => {
      const script: Script = [
        evalStep(`await tools.docs.echo({ text: "one" });
          await tools.docs.fail({}).catch(() => "failed");
          ${WAIT}
          return "the end";`),
        { text: "Checked." },
      ];
      const cli = startCli(["run", "work"], { ...options, script });
      const threadId = await threadOf(cli);
      await waitUntil(arrived(server, "slow"), "the slow call");
      await crash(cli);
      assert.equal(await rowsOf("tool_call_intents", threadId, "call_0_0"), 1);

      const resumed = await resumeToEnd(threadId, { ...options, script });

      assert.deepEqual(toolsCalled(server), ["echo", "fail", "slow"]);
      assert.ok(resumed.stdout.includes(INTERRUPTED), resumed.stdout);
      assert.match(resumed.stdout, /^Checked\.$/m);
      const result = onlyResult(await toolResults(threadId), "call_0_0");
      assertInterrupted(result, [
        "1. docs.echo: completed",
        "2. docs.fail: the tool server returned an error",
        `3. docs.slow: ${UNKNOWN}`,
      ]);
      assert.match(result.text, /^3\. docs\.slow: .+ Started \S+Z, no end recorded\.$/m);
      assert.match(result.text, /^1\. docs\.echo: completed\. Started \S+Z, ended \S+Z\.$/m);

      const { events } = await exported(threadId);
      const calls = events.filter((e) => e.kind === "gateway_call");
      assert.deepEqual(
        calls.map((e) => e.payload.state),
        ["succeeded", "failed"],
      );
      const interrupted = events.find((e) => e.kind === "action_interrupted");
      assert.deepEqual(
        interrupted?.payload.gateway_calls.map((c) => c.state),
        ["succeeded", "failed", "started"],
      );
      const ended = await runCli(["end", threadId], HANG_LIMIT);
      assert.equal(ended.exitCode, 0, ended.stderr);
      assert.equal(await rowsOf("tool_call_intents", threadId), 0);
      assert.equal(await rowsOf("gateway_calls", threadId), 0);
    });
  });

  test("parallel calls: a finished call keeps its result, and each interrupted eval call lists only its own gateway calls", async () => {
    await withToolServer(async (server, options) => {
      // The code runtime runs eval calls one at a time, in the order they reach it. Two of them
      // wait, so the second of those two has an intent record and never starts.
      const script: Script = [
        {
          toolCalls: [
            { name: "execute", args: { command: `${countEffect("a.txt")}; echo a-done` } },
            evalCall(`await tools.docs.echo({ text: "x" }); "x-done"`),
            evalCall(`await tools.docs.fail({}).catch(() => "failed"); ${WAIT}`),
            evalCall(`await tools.docs.add({ a: 1, b: 2 }); ${WAIT}`),
          ],
        },
        { text: "Checked." },
      ];
      const cli = startCli(["run", "work"], { ...options, script });
      const threadId = await threadOf(cli);
      await waitUntil(arrived(server, "slow"), "the slow call");
      const xRan = toolsCalled(server).includes("echo");
      await waitUntil(
        async () => (await savedToolResults(threadId)) === (xRan ? 2 : 1),
        "the finished calls to save their results",
      );
      await crash(cli);
      const before = toolsCalled(server);

      await resumeToEnd(threadId, { ...options, script });

      assert.deepEqual(toolsCalled(server), before, "no call after the resume");
      const results = await toolResults(threadId);
      assert.equal(onlyResult(results, "call_0_0").status, "success");
      const x = onlyResult(results, "call_0_1");
      if (xRan) {
        assert.equal(x.status, "success");
        assert.match(x.text, /x-done/);
      } else {
        assertInterrupted(x, []);
      }
      const failRan = before.includes("fail");
      assert.notEqual(failRan, before.includes("add"), "exactly one waiting call ran");
      assertInterrupted(
        onlyResult(results, "call_0_2"),
        failRan
          ? ["1. docs.fail: the tool server returned an error", `2. docs.slow: ${UNKNOWN}`]
          : [],
      );
      assertInterrupted(
        onlyResult(results, "call_0_3"),
        failRan ? [] : ["1. docs.add: completed", `2. docs.slow: ${UNKNOWN}`],
      );
    });
  });

  test("a second kill during the resume, then a resume again: still one call, and one interrupted error", async () => {
    await withToolServer(async (server, options) => {
      const scene = killScene();
      const script: Script = [
        evalStep(`await tools.docs.echo({ text: "one" }); ${WAIT}`),
        scene.heldStep({ text: "Checked." }),
      ];
      const withScene = { ...options, script, env: { ...options.env, ...scene.env } };
      const cli = startCli(["run", "work"], withScene);
      const threadId = await threadOf(cli);
      await waitUntil(arrived(server, "slow"), "the slow call");
      await crash(cli);
      const firstResume = startCli(["resume", threadId], withScene);
      await scene.waitForCall(1);
      await crash(firstResume);
      scene.release();

      await resumeToEnd(threadId, withScene);

      assert.deepEqual(toolsCalled(server), ["echo", "slow"]);
      assertInterrupted(onlyResult(await toolResults(threadId), "call_0_0"), [
        "1. docs.echo: completed",
        `2. docs.slow: ${UNKNOWN}`,
      ]);
      assert.deepEqual(scene.calls(), [0, 1, 1]);
    });
  });

  test("a kill after the code ended and before its result was saved: no second run, and the calls are listed", async () => {
    await withToolServer(async (server, options) => {
      const scene = killScene();
      const script: Script = [
        evalStep(`await tools.docs.echo({ text: "one" }); "done"`),
        scene.heldStep({ text: "Checked." }),
      ];
      const withScene = { ...options, script, env: { ...options.env, ...scene.env } };
      const cli = startCli(["run", "work"], withScene);
      const threadId = await threadOf(cli);
      await scene.waitForCall(1);
      await crash(cli);
      await rollBackToUnsavedToolStep(threadId, { dropResults: true });
      scene.release();

      await resumeToEnd(threadId, withScene);

      assert.deepEqual(toolsCalled(server), ["echo"]);
      assertInterrupted(onlyResult(await toolResults(threadId), "call_0_0"), [
        "1. docs.echo: completed",
      ]);
    });
  });

  test("an eval call with 1000 gateway calls: the list keeps its first and last calls, and stays short", async () => {
    await withToolServer(async (server, options) => {
      const script: Script = [
        evalStep(`await Promise.all(Array.from({ length: 999 }, (_, i) => tools.docs.echo({ text: String(i) })));
          ${WAIT}`),
        { text: "Checked." },
      ];
      const cli = startCli(["run", "work"], { ...options, script });
      const threadId = await threadOf(cli);
      await waitUntil(arrived(server, "slow"), "the slow call");
      await crash(cli);

      await resumeToEnd(threadId, { ...options, script });

      assert.equal(server.toolCalls().length, 1000);
      const result = onlyResult(await toolResults(threadId), "call_0_0");
      const listed = listedCalls(result);
      assert.equal(listed.length, 40, result.text);
      assert.equal(listed[0], "1. docs.echo: completed");
      assert.equal(listed[39], `1000. docs.slow: ${UNKNOWN}`);
      assert.match(result.text, /^\.\.\. 960 calls are not shown\. \.\.\.$/m);
      assert.match(result.text, /999 completed, 1 result unknown/);
      assert.ok(result.text.length < 20_000, `${result.text.length} characters`);
    });
  });
});
