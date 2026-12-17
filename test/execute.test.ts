import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { runCli } from "./helpers/cli.ts";
import { destroyTrackedSandboxes, readSandboxFile } from "./helpers/services.ts";

afterEach(destroyTrackedSandboxes);

const execute = (command: string) => ({ toolCalls: [{ name: "execute", args: { command } }] });

const COUNT_SLEEPS = "cat /proc/[0-9]*/cmdline | tr '\\0' ' ' | grep -o 'sleep 60[01]' | wc -l";

const LONG_RUNNING = "while [ ! -f /workspace/go ]; do sleep 0.2; done; echo finished; exit 3";

describe("the yield window", () => {
  test("a fast command returns its output, its error output and exit code at once", async () => {
    const result = await runCli(["run", "run a fast command"], {
      script: [execute("echo quick; echo oops >&2; exit 5"), { text: "Done." }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^quick$/m);
    assert.match(result.stdout, /^oops$/m);
    assert.match(result.stdout, /exit code 5/);
    assert.doesNotMatch(result.stdout, /Command ID/);
  });

  test("a slow command returns a command ID, the output so far and a log path", async () => {
    const result = await runCli(["run", "run a slow command"], {
      script: [
        execute(`echo started; echo oops >&2; ${LONG_RUNNING}`),
        { text: "It runs in the background." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /still running after 2 seconds/);
    const id = /^Command ID: (\w+)$/m.exec(result.stdout)?.[1];
    assert.ok(id, "the result has a command ID");
    const logPath = /^Log file: (\S+)/m.exec(result.stdout)?.[1];
    assert.ok(logPath, "the result has a log path");
    assert.match(result.stdout, /^Output so far:\nstarted\noops$/m);
    assert.equal(await readSandboxFile(result.threadId!, logPath), "started\noops\n");
  });

  test("the yield window is 30 seconds by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
    const path = join(dir, "harness.config.ts");
    writeFileSync(
      path,
      `import { defineConfig } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).pathname)};
export default defineConfig({
  model: { provider: "openrouter", name: "unused" },
  sandbox: { image: "ubuntu:24.04", lifetimeSeconds: 3600, requestTimeoutSeconds: 300 },
  limits: {},
});
`,
    );

    const config = await loadConfig({
      HARNESS_CONFIG: path,
      DATABASE_URL: "unused",
      OPENSANDBOX_DOMAIN: "unused",
      OPENSANDBOX_API_KEY: "unused",
    });

    assert.equal(config.sandbox.yieldSeconds, 30);
  });
});

describe("follow a background command", () => {
  test("wait obeys the yield window, then the model reads the exit code", async () => {
    const result = await runCli(["run", "wait for a background command"], {
      script: [
        execute(`echo started; ${LONG_RUNNING}`),
        execute("bgcmd output {{command_id}}"),
        execute("bgcmd wait {{command_id}}"),
        execute("touch /workspace/go"),
        execute("bgcmd wait {{command_id}}"),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /Command \w+ is still running\.\nOutput so far:\nstarted/);
    assert.match(
      result.stdout,
      /Command \w+ has ended with exit code 3\.\nOutput:\nstarted\nfinished/,
    );
  });

  test("kill stops a background command and its processes", async () => {
    const result = await runCli(["run", "stop a background command"], {
      script: [
        execute("echo begin; sleep 600 & sleep 601; echo after"),
        execute(COUNT_SLEEPS),
        execute("bgcmd kill {{command_id}}"),
        execute("bgcmd output {{command_id}}"),
        execute(COUNT_SLEEPS),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /Command \w+ has ended with exit code -1\./);
    assert.doesNotMatch(result.stdout, /^after$/m);
    assert.match(result.stdout, /^[1-9]\d*\n[\s\S]*^0$/m);
  });

  test("with a yield window of 1 second, wait waits half a second", async () => {
    const result = await runCli(["run", "wait in a short window"], {
      yieldSeconds: 1,
      script: [
        execute("sleep 100"),
        execute(
          "s=$EPOCHREALTIME; bgcmd wait {{command_id}}; e=$EPOCHREALTIME; echo waited $(( (${e/./} - ${s/./}) / 1000 )) ms",
        ),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /syntax error/);
    assert.match(result.stdout, /Command \w+ is still running\./);
    const waited = Number(/^waited (\d+) ms$/m.exec(result.stdout)?.[1]);
    assert.ok(waited >= 450 && waited < 1000, `waited ${waited} ms`);
  });

  test("an unknown command ID is an error", async () => {
    const result = await runCli(["run", "wait for nothing"], {
      script: [execute("bgcmd wait abcdef0123456789abcdef0123456789"), { text: "Done." }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /No command has the ID abcdef/);
    assert.match(result.stdout, /exit code 1/);
  });
});

describe("large output", () => {
  test("the model gets the head and the tail, and the log has all of it", async () => {
    const result = await runCli(["run", "print a lot"], {
      script: [execute("seq 1 100000"), { text: "Done." }],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^1\n2\n3\n/m);
    assert.match(result.stdout, /\n99999\n100000\n/);
    const notice = /\[(\d+) characters cut from the middle\. The whole output is in (\S+)\.\]/.exec(
      result.stdout,
    );
    assert.ok(notice, "the result states the cut");
    assert.ok(result.stdout.length < 40_000, "the result is far below the offload size");
    assert.doesNotMatch(result.stdout, /large_tool_results/);
    const log = await readSandboxFile(result.threadId!, notice[2]!);
    assert.equal(log.split("\n").length - 1, 100_000);
  });
});
