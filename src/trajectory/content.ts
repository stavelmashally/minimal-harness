import { createHash } from "node:crypto";
import type pg from "pg";
import type { Config } from "../config.ts";
import type { Event, EventData } from "./events.ts";

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

export function redactor(config: Config) {
  const known: Record<string, string | undefined> = {
    OPENROUTER_API_KEY:
      config.model.provider === "openrouter" ? config.model.apiKey : process.env.OPENROUTER_API_KEY,
    OPENSANDBOX_API_KEY: config.sandbox.apiKey,
    POSTGRES_PASSWORD: decodeURIComponent(new URL(config.databaseUrl).password),
    ...Object.fromEntries(config.toolServers.map((s) => [s.tokenEnv, process.env[s.tokenEnv]])),
  };
  const secrets = Object.entries(known)
    .filter((pair): pair is [string, string] => !!pair[1] && pair[1].length >= 8)
    .sort((a, b) => b[1].length - a[1].length);
  return (value: string) => {
    for (const [name, secret] of secrets)
      value = value.replaceAll(secret, () => `[REDACTED:${name}]`);
    return value;
  };
}

type Database = pg.Pool | pg.PoolClient;

// Each hash covers the JSON bytes, including the quotes of a string.
export class Content {
  readonly redact: (text: string) => string;
  private readonly saved = new Set<string>();
  constructor(config: Config) {
    this.redact = redactor(config);
  }

  async encode(db: Database, event: EventData) {
    const blobs = new Map<string, string>();
    const ref = (value: unknown) => {
      const bytes = sortedJson(value);
      const hash = sha256(bytes);
      if (!this.saved.has(hash)) blobs.set(hash, bytes);
      return hash;
    };
    const payload = JSON.parse(JSON.stringify(event.payload), (_, item) => {
      if (typeof item === "string") return this.redact(item);
      if (item && typeof item === "object" && !Array.isArray(item))
        return Object.fromEntries(
          Object.entries(item).map(([key, value]) => [this.redact(key), value]),
        );
      return item;
    });
    if (event.kind === "model_call") {
      payload.input_refs = payload.input.map(ref);
      delete payload.input;
    }
    if (event.kind === "run_started") {
      payload.system_prompt_ref = ref(payload.system_prompt);
      payload.tool_definitions_ref = ref(payload.tool_definitions);
      delete payload.system_prompt;
      delete payload.tool_definitions;
    }
    const json = JSON.stringify(payload, (_, item) => {
      // A literal $blob in an untrusted tool result cannot select another thread's data.
      if (
        (typeof item === "string" && (Buffer.byteLength(item) > 65536 || item.includes("\0"))) ||
        (item && typeof item === "object" && Object.hasOwn(item, "$blob"))
      )
        return { $blob: ref(item) };
      return item;
    });
    for (const [hash, bytes] of blobs) {
      await db.query(
        "insert into trajectory_blobs(sha256,bytes,media_type) values ($1,$2,'application/json') on conflict do nothing",
        [hash, Buffer.from(bytes)],
      );
      if (!("release" in db)) this.saved.add(hash);
    }
    return { json, inputRefs: payload.input_refs as string[] | undefined };
  }
}

export async function inlineContent(pool: pg.Pool, events: Event[]) {
  const hashes = new Set<string>();
  for (const event of events) {
    if (event.kind === "model_call") event.payload.input_refs?.forEach((hash) => hashes.add(hash));
    if (event.kind === "run_started") {
      if (event.payload.system_prompt_ref) hashes.add(event.payload.system_prompt_ref);
      if (event.payload.tool_definitions_ref) hashes.add(event.payload.tool_definitions_ref);
    }
    JSON.stringify(event.payload, (_, value) => {
      if (value?.$blob) hashes.add(value.$blob);
      return value;
    });
  }
  const { rows } = await pool.query<{ sha256: string; bytes: Buffer }>(
    "select sha256,bytes from trajectory_blobs where sha256=any($1)",
    [[...hashes]],
  );
  const blobs = new Map(rows.map((row) => [row.sha256, JSON.parse(row.bytes.toString())]));
  function get(hash: string) {
    if (!blobs.has(hash)) throw new Error(`Missing trajectory blob ${hash}.`);
    return blobs.get(hash);
  }
  for (const event of events) {
    event.payload = JSON.parse(JSON.stringify(event.payload), (_, value) =>
      value?.$blob ? get(value.$blob) : value,
    );
    if (event.kind === "model_call") event.payload.input = event.payload.input_refs?.map(get) ?? [];
    if (event.kind === "run_started") {
      if (event.payload.system_prompt_ref)
        event.payload.system_prompt = get(event.payload.system_prompt_ref);
      if (event.payload.tool_definitions_ref)
        event.payload.tool_definitions = get(event.payload.tool_definitions_ref);
    }
  }
}
