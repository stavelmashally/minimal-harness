import { atif } from "./atif.ts";
import { snapshot } from "./workspace.ts";
import { connectSandbox } from "../sandbox/sandbox.ts";
import { ThreadStore } from "../thread/threads.ts";
import { mkdir, mkdtemp, readdir, rename, writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import type { Config } from "../config.ts";
import { busyError, RunLock } from "../thread/run-state.ts";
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
    const final = resolve(dir, "final");
    await mkdir(final, { recursive: true });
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
    const thread = await new ThreadStore(pool).find(threadId);
    let backend;
    let unavailable = "The sandbox no longer exists.";
    try {
      if (thread && !thread.ended) backend = await connectSandbox(config.sandbox, thread.sandboxId);
    } catch {
      unavailable = "The CLI could not connect to the sandbox.";
    }
    if (!backend) {
      const names = await readdir(final);
      const previous = ["workspace.tar.gz", "files.tsv"].filter((name) => names.includes(name));
      if (previous.length) {
        const backup = await mkdtemp(dir + ".previous-");
        for (const name of previous) await rename(resolve(final, name), resolve(backup, name));
        console.error("Saved the previous workspace in " + backup);
      }
      await writeFile(resolve(final, "MISSING"), unavailable + " No workspace is available.\n");
      throw new Error(`Exported the trajectory to ${dir}. ${unavailable} See final/MISSING.`);
    }
    await snapshot(backend, final);
    await rm(resolve(final, "MISSING"), { force: true });
    return dir;
  } finally {
    await lock.release();
    await pool.end();
  }
}
