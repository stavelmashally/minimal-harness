import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Config } from "../config.ts";
import type { RunSpanRef } from "../telemetry.ts";
import type { RunStart } from "./events.ts";
import { sha256, sortedJson } from "./content.ts";

const root = new URL("../../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

function inspect(command: string, ...args: string[]): string | null {
  try {
    return (
      execFileSync(command, args, {
        cwd: root,
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

export function runMetadata(
  config: Config,
  mode: RunStart["mode"],
  trace: RunSpanRef | undefined,
): Omit<RunStart, "system_prompt" | "tool_definitions"> {
  const { image, lifetimeSeconds, yieldSeconds, requestTimeoutSeconds } = config.sandbox;
  const model = config.model.provider === "scripted" ? "scripted" : config.model.name;
  const settings = {
    model: config.model.provider === "scripted" ? config.model : model,
    image,
    lifetimeSeconds,
    yieldSeconds,
    requestTimeoutSeconds,
    limits: config.limits,
    toolServers: config.toolServers,
    priceTable: config.priceTable,
  };
  return {
    mode,
    trace_id: trace?.traceId ?? null,
    span_id: trace?.spanId ?? null,
    model,
    model_params: {},
    config_hash: sha256(sortedJson(settings)),
    git_commit: process.env.GIT_COMMIT || inspect("git", "rev-parse", "HEAD"),
    harness_version: pkg.version,
    package_versions: { node: process.versions.node, ...pkg.dependencies },
    sandbox_image: image,
    sandbox_image_digest:
      image.split("@")[1] ?? inspect("docker", "image", "inspect", "--format", "{{.Id}}", image),
    limits: config.limits,
  };
}
