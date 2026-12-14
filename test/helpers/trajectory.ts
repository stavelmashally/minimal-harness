import { execFileSync } from "node:child_process";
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
  const atif = JSON.parse(read("trajectory.json"));
  assert.equal(atif.schema_version, "ATIF-v1.8");
  assert.equal(atif.session_id, threadId);
  assert.equal(atif.final_metrics.total_steps, atif.steps.length);
  assert.deepEqual(atif.final_metrics.extra, summary);
  if (process.env.HARBOR_PYTHON) {
    for (const file of [
      "trajectory.json",
      ...atif.extra.runs.map((run: { path: string }) => run.path),
    ])
      execFileSync(process.env.HARBOR_PYTHON, [
        "-m",
        "harbor.utils.trajectory_validator",
        join(dir, file),
      ]);
  }
  return { events, summary, read, dir, atif };
}
