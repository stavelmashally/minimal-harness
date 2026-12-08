import { ConnectionConfig, Sandbox, SandboxException } from "@alibaba-group/opensandbox";
import {
  BaseSandbox,
  type ExecuteResponse,
  type FileDownloadResponse,
  type FileUploadResponse,
} from "deepagents";
import type { Config } from "./config.ts";

export const WORKSPACE = "/workspace";

type SandboxConfig = Config["sandbox"];

class OpenSandboxBackend extends BaseSandbox {
  readonly id: string;
  private readonly sandbox: Sandbox;
  private readonly commandTimeoutSeconds: number;

  constructor(sandbox: Sandbox, commandTimeoutSeconds: number) {
    super();
    this.sandbox = sandbox;
    this.commandTimeoutSeconds = commandTimeoutSeconds;
    this.id = sandbox.id;
  }

  async execute(command: string): Promise<ExecuteResponse> {
    const run = await this.sandbox.commands.run(command, {
      workingDirectory: WORKSPACE,
      timeoutSeconds: this.commandTimeoutSeconds,
    });
    const logs = [...run.logs.stdout, ...run.logs.stderr].sort((a, b) => a.timestamp - b.timestamp);
    let output = logs.map((line) => line.text).join("");
    if (run.error?.name === "CommandTimeout") {
      output += `\n[Command timed out after ${this.commandTimeoutSeconds} seconds]`;
    }
    return { output, exitCode: run.exitCode ?? null, truncated: false };
  }

  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    await this.sandbox.files.writeFiles(files.map(([path, data]) => ({ path, data })));
    return files.map(([path]) => ({ path, error: null }));
  }

  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return Promise.all(
      paths.map(async (path): Promise<FileDownloadResponse> => {
        try {
          return { path, content: await this.sandbox.files.readBytes(path), error: null };
        } catch (error) {
          if (error instanceof SandboxException && error.error.code === "FILE_NOT_FOUND") {
            return { path, content: null, error: "file_not_found" };
          }
          throw error;
        }
      }),
    );
  }
}

export type SandboxBackend = BaseSandbox;

const connection = (config: SandboxConfig): ConnectionConfig =>
  new ConnectionConfig({
    domain: config.domain,
    apiKey: config.apiKey,
    requestTimeoutSeconds: config.requestTimeoutSeconds,
    useServerProxy: true,
  });

export async function createSandbox(config: SandboxConfig): Promise<SandboxBackend> {
  const sandbox = await Sandbox.create({
    connectionConfig: connection(config),
    image: config.image,
    timeoutSeconds: config.lifetimeSeconds,
  });
  await sandbox.commands.run(`mkdir -p ${WORKSPACE}`);
  return new OpenSandboxBackend(sandbox, config.commandTimeoutSeconds);
}
