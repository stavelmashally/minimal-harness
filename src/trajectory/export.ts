import { atif } from "./atif.ts";
import { snapshot } from "./workspace.ts";
import { connectSandbox } from "../sandbox.ts";
import { ThreadStore } from "../threads.ts";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import type { Config } from "../config.ts";
import { busyError, RunLock } from "../run-state.ts";
import { UsageError, type ThreadId } from "../types.ts";
import { sortedJson } from "./content.ts";
import { readEvents } from "./store.ts";
import { summarize } from "./summary.ts";

export async function exportThread(config: Config, threadId: ThreadId, out = "exports") {
  const lock = await RunLock.tryAcquire(config.databaseUrl, threadId);
  if (!lock) throw busyError(threadId);
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  try {
    const events = await readEvents(pool, threadId);
    if (!events.length) throw new UsageError(`Thread ${threadId} has no trajectory.`);
    const dir = resolve(out, threadId);
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, "events.jsonl"), events.map(sortedJson).join("\n") + "\n");
    const summary = summarize(events);
    await writeFile(resolve(dir, "summary.json"), sortedJson(summary) + "\n");
    const { document, segments } = atif(events, summary);
    await writeFile(resolve(dir, "trajectory.json"), sortedJson(document) + "\n");
    if (segments.length) {
      await mkdir(resolve(dir, "runs"), { recursive: true });
      for (const [i, segment] of segments.entries())
        await writeFile(resolve(dir, "runs", `${i + 1}.json`), sortedJson(segment) + "\n");
    }
    const final = resolve(dir, "final");
    await mkdir(final, { recursive: true });
    const thread = await new ThreadStore(pool).find(threadId);
    const backend =
      thread && !thread.ended ? await connectSandbox(config.sandbox, thread.sandboxId) : undefined;
    if (!backend) {
      await writeFile(
        resolve(final, "MISSING"),
        "The sandbox no longer exists. No workspace is available.\n",
      );
      throw new Error(
        `Exported the trajectory to ${dir}. The sandbox is missing. See final/MISSING.`,
      );
    }
    await snapshot(backend, final);
    await rm(resolve(final, "MISSING"), { force: true });
    return dir;
  } finally {
    await lock.release();
    await pool.end();
  }
}
