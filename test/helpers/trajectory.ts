import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import type { Event } from "../../src/trajectory/events.ts";
import type { summarize } from "../../src/trajectory/summary.ts";

export async function exported(threadId: string) {
  const root = mkdtempSync(join(tmpdir(), "trajectory-"));
  const result = await runCli(["export", threadId, "--out", root]);
  assert.equal(result.exitCode, 0, result.stderr);
  const dir = join(root, threadId);
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  const events: Event[] = read("events.jsonl")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const summary: ReturnType<typeof summarize> = JSON.parse(read("summary.json"));
  return { events, summary, read, dir };
}
