import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { logPathOf } from "../src/sandbox/process-manager.ts";
import type { Script } from "../src/agent/scripted-model.ts";
import { runCli, startCli, type CliOptions } from "./helpers/cli.ts";
import { crash, effectCount, killScene, waitUntil, type KillScene } from "./helpers/kill.ts";
import {
  commandInSandbox,
  destroySandboxOf,
  destroyTrackedSandboxes,
  sandboxExpiryOf,
  sandboxIdOf,
  sandboxIsGone,
} from "./helpers/services.ts";

afterEach(destroyTrackedSandboxes);

const execute = (command: string) => ({ toolCalls: [{ name: "execute", args: { command } }] });

/** The command appends a line to this file when it starts, so the lines count how often it ran. */
const MARK_RUN = "echo ran >> /workspace/runs";
/** The command waits until the test or the model makes this file. */
const WAIT_FOR_GO = "while [ ! -f /workspace/go ]; do sleep 0.2; done";

const COUNT_SLEEPS = "cat /proc/[0-9]*/cmdline | tr '\\0' ' ' | grep -o 'sleep 60[01]' | wc -l";

const lines = (prefix: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${prefix}${i + 1}\n`).join("");

/** Start a run, kill it with SIGKILL when its held model call starts, and return its thread and the background command IDs. */
async function crashAtHeldCall(
  scene: KillScene,
  script: Script,
  heldStep: number,
  options: CliOptions = {},
): Promise<{ threadId: string; commandIds: string[] }> {
  const cli = startCli(["run", "work"], { script, env: scene.env, ...options });
  await scene.waitForCall(heldStep);
  const killed = await crash(cli);
  assert.ok(killed.threadId, killed.stdout);
  const commandIds = [...killed.stdout.matchAll(/^Command ID: (\w+)$/gm)].map((match) => match[1]!);
  return { threadId: killed.threadId, commandIds };
}

/** Read the log file of a background command from outside the harness. */
const logOf = (threadId: string, commandId: string): Promise<string> =>
  commandInSandbox(threadId, `cat ${logPathOf(commandId)}`);

/** Wait, from outside the harness, until a background command has ended. */
const waitUntilEnded = (threadId: string, commandId: string): Promise<void> =>
  waitUntil(
    async () => /has ended/.test(await commandInSandbox(threadId, `bgcmd output ${commandId}`)),
    `command ${commandId} to end`,
  );

describe("a background command survives a crash of the harness (kill test 3)", () => {
  test("the command runs on while the harness is down, and after resume the model reads all of its output and its exit code", async () => {
    const scene = killScene();
    const command = `${MARK_RUN}; for i in $(seq 1 8); do echo line-$i; sleep 1; done; ${WAIT_FOR_GO}; echo last; exit 7`;
    const script: Script = [
      execute(command),
      scene.heldStep(execute("bgcmd output {{command_id}}")),
      execute("touch /workspace/go"),
      execute("bgcmd wait {{command_id}}"),
      { text: "Done.", rejectInput: "workspace is reset" },
    ];
    const { threadId, commandIds } = await crashAtHeldCall(scene, script, 1);
    const [id] = commandIds;
    assert.ok(id, "execute returned a command ID before the crash");

    const atCrash = await logOf(threadId, id);
    assert.ok(!atCrash.includes("line-8"), atCrash);
    await waitUntil(async () => (await logOf(threadId, id)).includes("line-8"), "line-8");
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^state: completed$/m);
    assert.ok(
      resumed.stdout.includes(
        `Command ${id} is still running.\nOutput so far:\n${lines("line-", 8)}Log file:`,
      ),
      resumed.stdout,
    );
    assert.ok(
      resumed.stdout.includes(
        `Command ${id} has ended with exit code 7.\nOutput:\n${lines("line-", 8)}last\nLog file:`,
      ),
      resumed.stdout,
    );
    assert.equal(await logOf(threadId, id), `${lines("line-", 8)}last\n`);
    assert.equal(await effectCount(threadId, "runs"), 1, "the command ran once");
    assert.deepEqual(scene.calls(), [0, 1, 1, 2, 3, 4]);
  });

  test("a command that ends during a long outage keeps its exit code and log, and the sandbox is renewed", async () => {
    const scene = killScene();
    const script: Script = [
      execute(`${MARK_RUN}; for i in 1 2 3; do echo line-$i; sleep 1; done; exit 7`),
      scene.heldStep(execute("bgcmd output {{command_id}}")),
      { text: "Done.", rejectInput: "workspace is reset" },
    ];
    const lifetimeSeconds = 600;
    const { threadId, commandIds } = await crashAtHeldCall(scene, script, 1, { lifetimeSeconds });
    const [id] = commandIds;
    assert.ok(id);
    const sandboxId = await sandboxIdOf(threadId);
    await waitUntilEnded(threadId, id);
    // Longer than the yield window, and longer than the keep-alive of an HTTP connection.
    await sleep(65_000);
    scene.release();

    const resumeStarted = Date.now();
    const resumed = await runCli(["resume", threadId], { script, env: scene.env, lifetimeSeconds });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.ok(
      resumed.stdout.includes(
        `Command ${id} has ended with exit code 7.\nOutput:\n${lines("line-", 3)}Log file:`,
      ),
      resumed.stdout,
    );
    assert.equal(await sandboxIdOf(threadId), sandboxId);
    const expiry = (await sandboxExpiryOf(threadId)).getTime();
    assert.ok(
      expiry >= resumeStarted + (lifetimeSeconds - 5) * 1000,
      new Date(expiry).toISOString(),
    );
    assert.equal(await effectCount(threadId, "runs"), 1);
  });

  test("the model lists and follows two background commands after the resume", async () => {
    const scene = killScene();
    const script: Script = [
      execute(`for i in $(seq 1 6); do echo a-$i; sleep 1; done; exit 3`),
      execute(`echo b-1; ${WAIT_FOR_GO}; echo b-2; exit 4`),
      scene.heldStep({ ...execute("bgcmd list"), expectSystem: ["`bgcmd list`"] }),
      execute("bgcmd output {{command_id_1}}"),
      execute("touch /workspace/go"),
      execute("bgcmd wait {{command_id_2}}"),
      { text: "Done." },
    ];
    const { threadId, commandIds } = await crashAtHeldCall(scene, script, 2);
    const [first, second] = commandIds;
    assert.ok(first && second, "both commands went to the background");
    await waitUntilEnded(threadId, first);
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, new RegExp(`^\\S+  ${first}  exited 3  for i in`, "m"));
    assert.match(resumed.stdout, new RegExp(`^\\S+  ${second}  running  echo b-1;`, "m"));
    assert.ok(
      resumed.stdout.includes(
        `Command ${first} has ended with exit code 3.\nOutput:\n${lines("a-", 6)}Log file:`,
      ),
      resumed.stdout,
    );
    assert.ok(
      resumed.stdout.includes(`Command ${second} has ended with exit code 4.\nOutput:\nb-1\nb-2\n`),
      resumed.stdout,
    );
  });

  test("a crash during bgcmd wait is harmless, and bgcmd kill after the resume can run again", async () => {
    const scene = killScene();
    const script: Script = [
      execute(`${MARK_RUN}; echo begin; sleep 600 & sleep 601; echo after`),
      execute("bgcmd wait {{command_id}}"),
      execute("bgcmd kill {{command_id}}"),
      execute("bgcmd kill {{command_id}}"),
      execute(COUNT_SLEEPS),
      { text: "Done." },
    ];
    // A long window gives a wait of 9 seconds, so the kill falls inside the wait.
    const yieldSeconds = 10;
    const cli = startCli(["run", "work"], { script, env: scene.env, yieldSeconds });
    await scene.waitForCall(1);
    await sleep(3000);
    const killed = await crash(cli);
    const threadId = killed.threadId!;
    assert.match(killed.stdout, /^\$ bgcmd wait /m, "the wait started before the crash");

    const resumed = await runCli(["resume", threadId], { script, env: scene.env, yieldSeconds });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    // The guard does not run the interrupted wait again. The model gets the interrupted error.
    assert.match(resumed.stdout, /^The harness stopped while this command ran\./m);
    const ended = resumed.stdout.match(
      /Command \w+ has ended with exit code -1\.\nOutput:\nbegin\n/g,
    );
    assert.equal(ended?.length, 2, resumed.stdout);
    assert.doesNotMatch(resumed.stdout, /^after$/m);
    assert.match(resumed.stdout, /^0$/m, "no process of the command is left");
    assert.equal(await effectCount(threadId, "runs"), 1);
  });

  test("100 MB of output during the outage blocks nothing, and the log holds all of it", async () => {
    const scene = killScene();
    const script: Script = [
      execute(`${WAIT_FOR_GO}; seq 1 15000000; exit 5`),
      scene.heldStep(execute("bgcmd output {{command_id}}")),
      execute("wc -l < /tmp/opensandbox-execd/{{command_id}}.output"),
      { text: "Done." },
    ];
    const { threadId, commandIds } = await crashAtHeldCall(scene, script, 1);
    const [id] = commandIds;
    assert.ok(id);
    await commandInSandbox(threadId, "touch /workspace/go");
    await waitUntilEnded(threadId, id);
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /has ended with exit code 5\.\nOutput:\n1\n2\n3\n/);
    assert.match(resumed.stdout, /\[\d+ bytes cut from the middle\. The whole output is in /);
    assert.match(resumed.stdout, /\n14999999\n15000000\nLog file:/);
    assert.match(resumed.stdout, /^15000000$/m);
    assert.ok(resumed.stdout.length < 60_000, "the model got the head and the tail only");
  });

  test("end after a crash destroys the sandbox and the background command with it", async () => {
    const scene = killScene();
    const script: Script = [execute("sleep 600"), scene.heldStep({ text: "unreachable" })];
    const { threadId, commandIds } = await crashAtHeldCall(scene, script, 1);
    assert.equal(commandIds.length, 1);
    const sandboxId = await sandboxIdOf(threadId);

    const ended = await runCli(["end", threadId], { script });

    assert.equal(ended.exitCode, 0, ended.stderr);
    assert.ok(await sandboxIsGone(sandboxId));
  });

  test("when the sandbox was lost during the outage, the notice says that the background commands are gone", async () => {
    const scene = killScene();
    const script: Script = [
      execute("sleep 600"),
      scene.heldStep({ text: "Told.", expectInput: "background commands" }),
    ];
    const { threadId } = await crashAtHeldCall(scene, script, 1);
    await destroySandboxOf(threadId);
    scene.release();

    const resumed = await runCli(["resume", threadId], { script, env: scene.env });

    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /^Told\.$/m);
  });
});
