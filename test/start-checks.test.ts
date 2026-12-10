import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { after } from "node:test";
import { runCli } from "./helpers/cli.ts";
import { destroyTrackedSandboxes, serviceEnv } from "./helpers/services.ts";

after(destroyTrackedSandboxes);

const script = [{ text: "Done." }];

/** The run must not start: no thread, no final state. */
const assertNoRun = (result: { stdout: string }): void => {
  assert.doesNotMatch(result.stdout, /^thread:/m);
  assert.doesNotMatch(result.stdout, /^state:/m);
};

describe("start checks", () => {
  test("Postgres that is not reachable gives an error that names Postgres", async () => {
    const url = new URL(serviceEnv.DATABASE_URL);
    url.port = "1";
    const result = await runCli(["run", "hello"], { script, env: { DATABASE_URL: url.href } });

    assert.equal(result.exitCode, 2);
    // The reason is the text of the refused connection, not an empty message.
    assert.match(
      result.stderr,
      /^error: Postgres: Postgres is not reachable\. connect ECONNREFUSED/m,
    );
    assert.match(result.stderr, /docker compose up -d --wait/);
    assert.doesNotMatch(result.stderr, /OpenSandbox/);
    assertNoRun(result);
  });

  test("OpenSandbox that is not reachable gives an error that names OpenSandbox", async () => {
    const result = await runCli(["run", "hello"], {
      script,
      env: { OPENSANDBOX_DOMAIN: "localhost:1" },
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /^error: OpenSandbox: OpenSandbox is not reachable/m);
    assert.match(result.stderr, /docker compose up -d --wait/);
    assert.doesNotMatch(result.stderr, /Postgres/);
    assertNoRun(result);
  });

  test("OpenSandbox that does not answer gives an error, and the process ends at once", async () => {
    // 192.0.2.1 is reserved for documentation. Nothing answers there, so the connect stays pending.
    const started = Date.now();
    const result = await runCli(["run", "hello"], {
      script,
      env: { OPENSANDBOX_DOMAIN: "192.0.2.1:8080" },
      timeoutMs: 30_000,
    });
    const seconds = (Date.now() - started) / 1000;

    assert.equal(result.exitCode, 2);
    assert.match(
      result.stderr,
      /^error: OpenSandbox: OpenSandbox is not reachable at 192\.0\.2\.1/m,
    );
    assert.ok(seconds < 8, `the process ended after ${seconds} s, not soon after the 5 s check`);
    assertNoRun(result);
  });

  test("a wrong OpenSandbox key is named in the error and no run starts", async () => {
    const result = await runCli(["run", "hello"], {
      script,
      env: { OPENSANDBOX_API_KEY: "not-the-key" },
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /^error: OpenSandbox: .*refused OPENSANDBOX_API_KEY/m);
    assertNoRun(result);
  });

  test("a missing model key gives an error that names the key", async () => {
    const result = await runCli(["run", "hello"], { env: { OPENROUTER_API_KEY: "" } });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /^error: Model key: OPENROUTER_API_KEY is not set\./m);
    assertNoRun(result);
  });

  test("all problems are reported in one pass", async () => {
    const result = await runCli(["run", "hello"], {
      env: { OPENSANDBOX_DOMAIN: "localhost:1", OPENROUTER_API_KEY: "" },
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /^error: OpenSandbox:/m);
    assert.match(result.stderr, /^error: Model key:/m);
  });
});

describe("end", () => {
  /** A thread with one finished run. */
  async function startThread(): Promise<string> {
    const result = await runCli(["run", "make a thread"], { script });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.threadId);
    return result.threadId;
  }

  test("does not need the model key", async () => {
    const threadId = await startThread();

    // No script, so the configuration is the default one, with the OpenRouter model and no key.
    const result = await runCli(["end", threadId], { env: { OPENROUTER_API_KEY: "" } });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^state: ended$/m);
  });

  test("needs Postgres and OpenSandbox, and names the one that is down", async () => {
    const threadId = await startThread();
    const url = new URL(serviceEnv.DATABASE_URL);
    url.port = "1";

    const noPostgres = await runCli(["end", threadId], { script, env: { DATABASE_URL: url.href } });
    assert.equal(noPostgres.exitCode, 2);
    assert.match(noPostgres.stderr, /^error: Postgres:/m);

    const noSandbox = await runCli(["end", threadId], {
      script,
      env: { OPENSANDBOX_DOMAIN: "localhost:1" },
    });
    assert.equal(noSandbox.exitCode, 2);
    assert.match(noSandbox.stderr, /^error: OpenSandbox:/m);
  });
});

describe("configuration errors", () => {
  test("a setting that does not exist is an error, not a default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
    writeFileSync(join(dir, "script.json"), JSON.stringify(script));
    const path = join(dir, "typo.config.ts");
    writeFileSync(
      path,
      `import { defineConfig } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).pathname)};
export default defineConfig({
  model: { provider: "scripted", script: "script.json" },
  sandbox: { image: "ubuntu:24.04", lifetimeSeconds: 3600, requestTimeoutSeconds: 300 },
  limits: { maxModelCall: 3 },
} as never);
`,
    );
    const result = await runCli(["run", "hello"], { env: { HARNESS_CONFIG: path } });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /limits\.maxModelCall is not a setting/);
    assertNoRun(result);
  });

  test("a script file that is not valid JSON is a configuration error", async () => {
    const result = await runCli(["run", "hello"], { script: [], scriptText: "[{ not json" });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /The script file .* is not valid JSON/);
    assertNoRun(result);
  });

  test("a script file with the wrong shape is a configuration error", async () => {
    const result = await runCli(["run", "hello"], { script: [], scriptText: '[{"nope": 1}]' });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /The script file .* is not valid/);
  });

  test("a config file that cannot be parsed is a configuration error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
    const path = join(dir, "broken.config.ts");
    writeFileSync(path, "export default {{{");
    const result = await runCli(["run", "hello"], { env: { HARNESS_CONFIG: path } });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /Cannot load the config file/);
    assertNoRun(result);
  });
});
