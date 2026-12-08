import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runCli } from "./helpers/cli.ts";
import { serviceEnv } from "./helpers/services.ts";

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
    assert.match(result.stderr, /^error: Postgres: Postgres is not reachable\./m);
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

  test("a missing model key gives an error that names the key", async () => {
    const result = await runCli(["run", "hello"], { env: { ANTHROPIC_API_KEY: "" } });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /^error: Model key: ANTHROPIC_API_KEY is not set\./m);
    assertNoRun(result);
  });

  test("all problems are reported in one pass", async () => {
    const result = await runCli(["run", "hello"], {
      env: { OPENSANDBOX_DOMAIN: "localhost:1", ANTHROPIC_API_KEY: "" },
    });

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /^error: OpenSandbox:/m);
    assert.match(result.stderr, /^error: Model key:/m);
  });
});

describe("configuration errors", () => {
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
