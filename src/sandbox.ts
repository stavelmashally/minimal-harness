import { ConnectionConfig, Sandbox, SandboxException } from "@alibaba-group/opensandbox";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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

/**
 * The most bytes that one `readFile` or `writeFile` of the sandbox binding moves. The code
 * runtime takes one host call of 30 MB, but many calls of 10 MB end its worker with an
 * out-of-memory error. This limit keeps every call far below that.
 */
export const WORKSPACE_FILE_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * What the sandbox says about a path, as the sandbox resolves it. `realPath` has no symbolic
 * link in it. This is the one decision that keeps the sandbox binding inside the workspace.
 */
export type WorkspaceResolution =
  | { kind: "inside"; realPath: string }
  | { kind: "outside"; reason: string };

export type WorkspaceFileProblem =
  | "outside"
  | "not_found"
  | "is_directory"
  | "parent_is_file"
  | "not_a_file"
  | "too_large"
  | "not_text"
  | "failed";

/** A refusal of the boundary or of the file, worded for the model. */
export class WorkspaceFileError extends Error {
  readonly problem: WorkspaceFileProblem;

  constructor(problem: WorkspaceFileProblem, message: string) {
    super(message);
    this.name = "WorkspaceFileError";
    this.problem = problem;
  }
}

const FILE_SCRIPT = readFileSync(new URL("./workspace-file.sh", import.meta.url), "utf8");
const STAGE_PREFIX = "/tmp/minimal-harness-";
const FILE_COMMAND_SECONDS = 60;

type FileStatus = "ok" | "not_found" | "directory" | "not_directory" | "not_regular" | "too_large";

type FileVerdict =
  | Extract<WorkspaceResolution, { kind: "outside" }>
  | (Extract<WorkspaceResolution, { kind: "inside" }> & { status: FileStatus });

/** Read the one line that workspace-file.sh prints. */
function parseVerdict(output: string, path: string): FileVerdict {
  const text = output;
  const outside = /^outside ([\s\S]*)$/.exec(text);
  if (outside) return { kind: "outside", reason: outside[1]! };
  const inside =
    /^inside (ok|not_found|directory|not_directory|not_regular|too_large) ([\s\S]*)$/.exec(text);
  if (inside) {
    return { kind: "inside", realPath: inside[2]!, status: inside[1] as FileStatus };
  }
  const fault = /^error ([\s\S]*)$/.exec(text);
  const why = fault ? fault[1]! : `the sandbox gave no answer (${text.slice(0, 100)})`;
  throw new WorkspaceFileError("failed", `${JSON.stringify(path)} failed: ${why}.`);
}

/** The error of a verdict that is not a success. */
function refusal(verdict: FileVerdict, path: string): WorkspaceFileError {
  if (verdict.kind === "outside") {
    return new WorkspaceFileError(
      "outside",
      `${JSON.stringify(path)} is outside ${WORKSPACE}: ${verdict.reason}. Only ${WORKSPACE} is reachable.`,
    );
  }
  const { realPath } = verdict;
  switch (verdict.status) {
    case "not_found":
      return new WorkspaceFileError("not_found", `${realPath} does not exist.`);
    case "directory":
      return new WorkspaceFileError("is_directory", `${realPath} is a directory, not a file.`);
    case "not_directory":
      return new WorkspaceFileError(
        "parent_is_file",
        `A parent of ${realPath} is a file, not a directory.`,
      );
    case "not_regular":
      return new WorkspaceFileError("not_a_file", `${realPath} is not a regular file.`);
    default:
      return new WorkspaceFileError(
        "too_large",
        `${realPath} is larger than the limit of ${WORKSPACE_FILE_LIMIT_BYTES} bytes for one read.`,
      );
  }
}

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

  /**
   * Read a file of the workspace as UTF-8 text. The path is checked and the file is copied in
   * one command in the sandbox. A command in the sandbox can still swap a link between the
   * checks of that command and the end of the copy, and it cannot make the copy leave the
   * workspace: the check after the open reads the path of the open file.
   */
  async readWorkspaceFile(path: string, signal?: AbortSignal): Promise<string> {
    const stage = `${STAGE_PREFIX}${randomUUID()}`;
    try {
      const verdict = await this.runFileScript("read", path, stage, signal);
      if (verdict.kind !== "inside" || verdict.status !== "ok") throw refusal(verdict, path);
      const bytes = await this.sandbox.files.readBytes(stage);
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new WorkspaceFileError("not_text", `${verdict.realPath} is not valid UTF-8 text.`);
      }
    } finally {
      await this.sandbox.files.deleteFiles([stage]).catch(() => undefined);
    }
  }

  /**
   * Write a file of the workspace and make its missing parent directories. Returns the real path. The content goes to
   * a staging file first, then one command in the sandbox checks the path and replaces the file.
   * The command never follows a link at the end of the path, and it checks each directory after
   * it enters it.
   */
  async writeWorkspaceFile(path: string, content: string, signal?: AbortSignal): Promise<string> {
    const stage = `${STAGE_PREFIX}${randomUUID()}`;
    try {
      await this.sandbox.files.writeFiles([{ path: stage, data: Buffer.from(content, "utf8") }]);
      const verdict = await this.runFileScript("write", path, stage, signal);
      if (verdict.kind !== "inside" || verdict.status !== "ok") throw refusal(verdict, path);
      return verdict.realPath;
    } finally {
      await this.sandbox.files.deleteFiles([stage]).catch(() => undefined);
    }
  }

  private async runFileScript(
    mode: "read" | "write",
    path: string,
    stage: string,
    signal?: AbortSignal,
  ): Promise<FileVerdict> {
    const run = await this.sandbox.commands.run(
      'exec bash -c "$MH_SCRIPT"',
      {
        timeoutSeconds: FILE_COMMAND_SECONDS,
        envs: {
          MH_SCRIPT: FILE_SCRIPT,
          MH_MODE: mode,
          MH_PATH: path,
          MH_STAGE: stage,
          MH_LIMIT: String(WORKSPACE_FILE_LIMIT_BYTES),
        },
      },
      undefined,
      signal,
    );
    return parseVerdict(run.logs.stdout.map((message) => message.text).join(""), path);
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

/** The two file operations that the sandbox binding uses. */
export type WorkspaceFiles = Pick<SandboxBackend, "readWorkspaceFile" | "writeWorkspaceFile">;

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
