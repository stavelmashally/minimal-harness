import { ConnectionConfig, Sandbox, SandboxException } from "@alibaba-group/opensandbox";
import {
  BaseSandbox,
  type ExecuteResponse,
  type FileDownloadResponse,
  type FileUploadResponse,
} from "deepagents";
import { installCommandHelper } from "./command-helper.ts";
import type { Config } from "./config.ts";
import { ProcessManager, render } from "./process-manager.ts";

export const WORKSPACE = "/workspace";

type SandboxConfig = Config["sandbox"];

class OpenSandboxBackend extends BaseSandbox {
  readonly id: string;
  private readonly sandbox: Sandbox;
  private readonly processManager: ProcessManager;
  private readonly yieldSeconds: number;

  constructor(sandbox: Sandbox, yieldSeconds: number) {
    super();
    this.sandbox = sandbox;
    this.yieldSeconds = yieldSeconds;
    this.processManager = new ProcessManager(sandbox.commands, {
      workingDirectory: WORKSPACE,
      yieldSeconds,
    });
    this.id = sandbox.id;
  }

  async execute(command: string): Promise<ExecuteResponse> {
    return render(await this.processManager.run(command), this.yieldSeconds);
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
  try {
    await sandbox.commands.run(`mkdir -p ${WORKSPACE}`);
    await installCommandHelper(sandbox, config.yieldSeconds);
  } catch (error) {
    await sandbox.kill().catch(() => undefined);
    throw error;
  }
  return new OpenSandboxBackend(sandbox, config.yieldSeconds);
}
