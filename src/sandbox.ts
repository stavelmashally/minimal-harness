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
  private readonly lifetimeSeconds: number;

  constructor(sandbox: Sandbox, config: SandboxConfig) {
    super();
    this.sandbox = sandbox;
    this.yieldSeconds = config.yieldSeconds;
    this.lifetimeSeconds = config.lifetimeSeconds;
    this.processManager = new ProcessManager(sandbox.commands, {
      workingDirectory: WORKSPACE,
      yieldSeconds: config.yieldSeconds,
    });
    this.id = sandbox.id;
  }

  /** Set the sandbox to expire one full lifetime from now. */
  async renew(): Promise<void> {
    await this.sandbox.renew(this.lifetimeSeconds);
  }

  async destroy(): Promise<void> {
    await this.sandbox.kill();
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

export type SandboxBackend = OpenSandboxBackend;

const connection = (config: SandboxConfig): ConnectionConfig =>
  new ConnectionConfig({
    domain: config.domain,
    apiKey: config.apiKey,
    requestTimeoutSeconds: config.requestTimeoutSeconds,
    useServerProxy: true,
  });

const isGone = (error: unknown): boolean =>
  error instanceof SandboxException && (error.error.code?.endsWith("SANDBOX_NOT_FOUND") ?? false);

async function createSandbox(config: SandboxConfig): Promise<SandboxBackend> {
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
  return new OpenSandboxBackend(sandbox, config);
}

/** The backend of an existing sandbox, or undefined when the sandbox is gone. */
async function connectSandbox(
  config: SandboxConfig,
  sandboxId: string,
): Promise<SandboxBackend | undefined> {
  try {
    const sandbox = await Sandbox.connect({ sandboxId, connectionConfig: connection(config) });
    return new OpenSandboxBackend(sandbox, config);
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
}

export type AcquiredSandbox =
  | { kind: "created"; backend: SandboxBackend }
  | { kind: "existing"; backend: SandboxBackend }
  | { kind: "replaced"; backend: SandboxBackend };

/** Tell the model that a new sandbox replaced the old one. */
export const WORKSPACE_RESET_NOTICE = `Notice from the harness: the sandbox of this thread was lost, and a new sandbox replaced it. The workspace is reset. The files and the programs from your earlier runs are gone, even if the earlier messages mention them.`;

/** Find the sandbox of a thread. A thread with no sandbox gets a new one. A lost sandbox is replaced. */
export async function acquireSandbox(
  config: SandboxConfig,
  sandboxId: string | undefined,
): Promise<AcquiredSandbox> {
  if (sandboxId === undefined) return { kind: "created", backend: await createSandbox(config) };
  const existing = await connectSandbox(config, sandboxId);
  if (existing) return { kind: "existing", backend: existing };
  return { kind: "replaced", backend: await createSandbox(config) };
}

/** Destroy a sandbox. A sandbox that is already gone counts as destroyed. */
export async function destroySandbox(config: SandboxConfig, sandboxId: string): Promise<void> {
  const sandbox = await connectSandbox(config, sandboxId);
  await sandbox?.destroy();
}
