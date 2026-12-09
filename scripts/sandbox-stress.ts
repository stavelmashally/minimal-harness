// Usage: node --env-file=.env scripts/sandbox-stress.ts [cycles] [live] [parallel]
import { ConnectionConfig, Sandbox } from "@alibaba-group/opensandbox";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const [cycles = 300, live = 20, parallel = 2] = process.argv.slice(2).map(Number);
const config = new ConnectionConfig({
  domain: process.env.OPENSANDBOX_DOMAIN ?? "localhost:28090",
  apiKey: process.env.OPENSANDBOX_API_KEY,
  requestTimeoutSeconds: 120,
  useServerProxy: true,
});

const faults = new Map<string, number>();
const alive: Sandbox[] = [];

function saveLog(sandboxId: string, step: string): void {
  try {
    const log = execFileSync("docker", ["logs", "--timestamps", `sandbox-${sandboxId}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    mkdirSync("stress-logs", { recursive: true });
    writeFileSync(`stress-logs/${Date.now()}-${step}-${sandboxId}.log`, log);
  } catch (error) {
    console.error(`No log for sandbox ${sandboxId}: ${String(error)}`);
  }
}

async function cycle(n: number): Promise<void> {
  let sandbox: Sandbox | undefined;
  let step = "create";
  try {
    sandbox = await Sandbox.create({
      connectionConfig: config,
      image: "ubuntu:24.04",
      timeoutSeconds: 900,
    });
    step = "foreground";
    await sandbox.commands.run("mkdir -p /workspace");
    step = "background";
    const started = await sandbox.commands.run("echo hi", {
      background: true,
      workingDirectory: "/workspace",
    });
    if (!started.id) throw new Error("OpenSandbox did not return a command ID.");
    alive.push(sandbox);
    sandbox = undefined;
  } catch (error) {
    const text = `${step}: ${(error as Error).message.split("\n")[0]!.slice(0, 160)}`;
    faults.set(text, (faults.get(text) ?? 0) + 1);
    console.log(`${new Date().toISOString()} cycle ${n} sandbox ${sandbox?.id ?? "-"} ${text}`);
    if (sandbox) saveLog(sandbox.id, step);
  } finally {
    await sandbox?.kill().catch(() => undefined);
    while (alive.length > live)
      await alive
        .shift()!
        .kill()
        .catch(() => undefined);
  }
}

let next = 0;
await Promise.all(
  Array.from({ length: parallel }, async () => {
    while (next < cycles) await cycle(next++);
  }),
);
await Promise.all(alive.map((sandbox) => sandbox.kill().catch(() => undefined)));
console.log(
  JSON.stringify({ cycles, live, parallel, faults: Object.fromEntries(faults) }, null, 2),
);
