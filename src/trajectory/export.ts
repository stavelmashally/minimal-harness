import { mkdir, writeFile } from "node:fs/promises";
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
    await writeFile(resolve(dir, "summary.json"), sortedJson(summarize(events)) + "\n");
    return dir;
  } finally {
    await lock.release();
    await pool.end();
  }
}
