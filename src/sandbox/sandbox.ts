import {
  ConnectionConfig,
  DefaultAdapterFactory,
  Sandbox,
  SandboxException,
} from "@alibaba-group/opensandbox";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BaseSandbox,
  type ExecuteResponse,
  type FileDownloadResponse,
  type FileUploadResponse,
} from "deepagents";
import { installCommandHelper } from "./command-helper.ts";
import { installDesktopProgram } from "./desktop.ts";
import type { Config } from "../config.ts";
import { logPathOf, ProcessManager, render } from "./process-manager.ts";

export const WORKSPACE = "/workspace";

type SandboxConfig = Config["sandbox"];

/**
 * The most bytes that one `readFile` or `writeFile` of the sandbox binding moves. The code
 * runtime takes one host call of 30 MB, but many calls of 10 MB end its worker with an
 * out-of-memory error. This limit keeps every call far below that.
 */
export const WORKSPACE_FILE_LIMIT_BYTES = 4 * 1024 * 1024;

/** What the sandbox says about a path, as the sandbox resolves it. */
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
/** The host stops a file command after this time. The sandbox kills it a little later. */
const FILE_COMMAND_SECONDS = 60;
/** The verdict is a status and a real path, and a real path has at most 4096 bytes. */
const VERDICT_BYTES = 16 * 1024;
/** Text from the sandbox in an error is cut to this length. */
const SANDBOX_TEXT_CHARS = 1000;
/** The time limit of the cleanup after a call: stop its command and delete its files. */
const CLEANUP_SECONDS = 10;
const POLL_MS = { first: 10, most: 200 };

type FileStatus = "ok" | "not_found" | "directory" | "not_directory" | "not_regular" | "too_large";

type FileVerdict =
  | Extract<WorkspaceResolution, { kind: "outside" }>
  | (Extract<WorkspaceResolution, { kind: "inside" }> & { status: FileStatus });

const failed = (path: string, why: string): WorkspaceFileError =>
  new WorkspaceFileError("failed", `${JSON.stringify(path)} failed: ${why}.`);

const clip = (text: string): string =>
  text.length > SANDBOX_TEXT_CHARS ? `${text.slice(0, SANDBOX_TEXT_CHARS)} (cut)` : text;

/**
 * Split the output of workspace-file.sh into its verdict, which ends with a NUL byte, and the
 * bytes after it (the content of a read).
 */
function parseAnswer(
  output: Uint8Array,
  exitCode: number | null,
  path: string,
): { verdict: FileVerdict; content: Uint8Array } {
  const end = output.subarray(0, VERDICT_BYTES).indexOf(0);
  if (end < 0) {
    const hint =
      exitCode === 126 || exitCode === 127
        ? ". The sandbox binding needs bash and GNU coreutils in the sandbox image"
        : "";
    throw failed(path, `the sandbox gave no answer (exit code ${exitCode})${hint}`);
  }
  const text = new TextDecoder().decode(output.subarray(0, end));
  const content = output.subarray(end + 1);
  const outside = /^outside ([\s\S]*)$/.exec(text);
  if (outside) return { verdict: { kind: "outside", reason: clip(outside[1]!) }, content };
  const inside =
    /^inside (ok|not_found|directory|not_directory|not_regular|too_large) ([\s\S]*)$/.exec(text);
  if (inside) {
    const status = inside[1] as FileStatus;
    return { verdict: { kind: "inside", realPath: inside[2]!, status }, content };
  }
  const fault = /^error ([\s\S]*)$/.exec(text);
  throw failed(path, fault ? clip(fault[1]!) : "the sandbox gave an answer that is not a verdict");
}

const tooLarge = (realPath: string): WorkspaceFileError =>
  new WorkspaceFileError(
    "too_large",
    `${realPath} is larger than the limit of ${WORKSPACE_FILE_LIMIT_BYTES} bytes for one read.`,
  );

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
      return tooLarge(realPath);
  }
}

type ExecdStackOptions = Parameters<DefaultAdapterFactory["createExecdStack"]>[0];
type ExecdStack = ReturnType<DefaultAdapterFactory["createExecdStack"]>;

/**
 * The SDK takes no abort signal on its file calls, so a request to execd can stay open after the
 * call ends, and an open request keeps the harness process alive. This factory keeps the options
 * of the execd adapters of its sandbox, and makes adapters whose every request ends at a signal.
 */
class AbortableAdapterFactory extends DefaultAdapterFactory {
  private execd: ExecdStackOptions | undefined;

  override createExecdStack(opts: ExecdStackOptions): ExecdStack {
    this.execd = opts;
    return super.createExecdStack(opts);
  }

  /** The execd adapters of the sandbox, with every request aborted when `signal` aborts. */
  execdUntil(signal: AbortSignal): ExecdStack {
    if (!this.execd) throw new Error("The sandbox has no execd connection.");
    const config = this.execd.connectionConfig;
    const abortable =
      (base: typeof fetch): typeof fetch =>
      (input, init) => {
        const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return base(input, { ...init, signal: own ? AbortSignal.any([own, signal]) : signal });
      };
    const connectionConfig: ConnectionConfig = Object.create(config, {
      fetch: { value: abortable(config.fetch) },
      sseFetch: { value: abortable(config.sseFetch) },
      uploadFetch: { value: abortable(config.uploadFetch) },
    });
    return super.createExecdStack({ ...this.execd, connectionConfig });
  }
}

/**
 * Under load, execd can answer "command not found" for a moment after it started a command, and
 * the start can end with no command ID. Both are faults of the start, not of the file.
 */
const START_GRACE_MS = 3000;

const notFoundYet = (error: unknown): boolean => {
  const detail = (error as { error?: { message?: unknown } } | undefined)?.error?.message;
  return /command not found/i.test(String(detail ?? (error as Error | undefined)?.message));
};

class CommandNotStarted extends Error {}

async function waitForCommand(
  commands: ExecdStack["commands"],
  commandId: string,
  stop: AbortSignal,
): Promise<number | null> {
  const graceEnd = Date.now() + START_GRACE_MS;
  for (let wait = POLL_MS.first; ; wait = Math.min(wait * 2, POLL_MS.most)) {
    const status = await commands.getCommandStatus(commandId).catch((error: unknown) => {
      if (notFoundYet(error) && Date.now() < graceEnd) return undefined;
      throw error;
    });
    if (status?.running === false) return status.exitCode ?? null;
    await sleep(wait, undefined, { signal: stop });
  }
}

/** Read a file of the sandbox and fail when it has more than `cap` bytes. */
async function readAtMost(
  files: ExecdStack["files"],
  file: string,
  cap: number,
  path: string,
): Promise<Uint8Array> {
  const received: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of files.readBytesStream(file, { range: `bytes=0-${cap}` })) {
    total += chunk.length;
    if (total > cap) throw failed(path, `the sandbox sent more than ${cap} bytes`);
    received.push(chunk);
  }
  return Buffer.concat(received);
}

class OpenSandboxBackend extends BaseSandbox {
  readonly id: string;
  private readonly sandbox: Sandbox;
  private readonly adapters: AbortableAdapterFactory;
  private readonly processManager: ProcessManager;
  private readonly yieldSeconds: number;
  private readonly lifetimeSeconds: number;

  constructor(sandbox: Sandbox, adapters: AbortableAdapterFactory, config: SandboxConfig) {
    super();
    this.sandbox = sandbox;
    this.adapters = adapters;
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
   * Read a file of the workspace as bytes. One command in the sandbox checks the path and
   * prints the file after its verdict. The host reads that output from the log file of the
   * command and stops at the limit, so the sandbox cannot make the host hold more.
   */
  async readWorkspaceBytes(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ realPath: string; bytes: Uint8Array }> {
    const { verdict, content } = await this.runFileScript("read", path, undefined, signal);
    if (verdict.kind !== "inside" || verdict.status !== "ok") throw refusal(verdict, path);
    if (content.length > WORKSPACE_FILE_LIMIT_BYTES) throw tooLarge(verdict.realPath);
    return { realPath: verdict.realPath, bytes: content };
  }

  /** Read a file of the workspace as UTF-8 text. */
  async readWorkspaceFile(path: string, signal?: AbortSignal): Promise<string> {
    const { realPath, bytes } = await this.readWorkspaceBytes(path, signal);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new WorkspaceFileError("not_text", `${realPath} is not valid UTF-8 text.`);
    }
  }

  /**
   * Write a file of the workspace and make its missing parent directories. Returns the real
   * path. The content goes up as a new file, and one command in the sandbox opens and removes
   * it, checks the path and renames a copy over the name.
   */
  async writeWorkspaceFile(path: string, content: string, signal?: AbortSignal): Promise<string> {
    const { verdict } = await this.runFileScript("write", path, content, signal);
    if (verdict.kind !== "inside" || verdict.status !== "ok") throw refusal(verdict, path);
    return verdict.realPath;
  }

  /**
   * Run workspace-file.sh as a background command and read its output from the log file, at
   * most `cap` bytes. The output never goes through the event stream of the command, because
   * that stream holds a whole event (up to 16 MiB from execd) in memory before the host can
   * count it. The call ends at its signal or after FILE_COMMAND_SECONDS. Every request of the
   * call aborts then, so no request stays open, and the cleanup goes on without the caller.
   */
  private async runFileScript(
    mode: "read" | "write",
    path: string,
    content: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ verdict: FileVerdict; content: Uint8Array }> {
    try {
      return await this.runFileScriptOnce(mode, path, content, signal);
    } catch (error) {
      if (!(error instanceof CommandNotStarted)) throw error;
    }
    // A second run is safe: a read changes nothing, and a write replaces the file as a whole.
    try {
      return await this.runFileScriptOnce(mode, path, content, signal);
    } catch (error) {
      if (!(error instanceof CommandNotStarted)) throw error;
      throw failed(path, "OpenSandbox did not return a command ID");
    }
  }

  private async runFileScriptOnce(
    mode: "read" | "write",
    path: string,
    content: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ verdict: FileVerdict; content: Uint8Array }> {
    const deadline = AbortSignal.timeout(FILE_COMMAND_SECONDS * 1000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const { commands, files } = this.adapters.execdUntil(stop);
    const leftovers: string[] = [];
    let commandId: string | undefined;
    let ended = false;
    try {
      let stage = "";
      if (content !== undefined) {
        stage = `${STAGE_PREFIX}${randomUUID()}`;
        leftovers.push(stage);
        await files.writeFiles([{ path: stage, data: Buffer.from(content, "utf8") }]);
      }
      const started = await commands.run('exec bash -c "$MH_SCRIPT"', {
        background: true,
        timeoutSeconds: FILE_COMMAND_SECONDS + 15,
        envs: {
          MH_SCRIPT: FILE_SCRIPT,
          MH_MODE: mode,
          MH_PATH: path,
          MH_STAGE: stage,
          MH_LIMIT: String(WORKSPACE_FILE_LIMIT_BYTES),
        },
      });
      commandId = started.id;
      if (!commandId) throw new CommandNotStarted();
      const log = logPathOf(commandId);
      leftovers.push(log);
      const exitCode = await waitForCommand(commands, commandId, stop);
      ended = true;
      const cap = mode === "read" ? VERDICT_BYTES + WORKSPACE_FILE_LIMIT_BYTES + 1 : VERDICT_BYTES;
      return parseAnswer(await readAtMost(files, log, cap, path), exitCode, path);
    } catch (error) {
      if (!stop.aborted) throw error;
      if (deadline.aborted)
        throw failed(path, `it took longer than ${FILE_COMMAND_SECONDS} seconds`);
      throw stop.reason;
    } finally {
      const cleanup = this.cleanUp(ended ? undefined : commandId, leftovers);
      if (!stop.aborted) await cleanup;
    }
  }

  /** Stop a command that is still running, and delete the files of a call. It never rejects. */
  private async cleanUp(commandId: string | undefined, leftovers: string[]): Promise<void> {
    try {
      const { commands, files } = this.adapters.execdUntil(
        AbortSignal.timeout(CLEANUP_SECONDS * 1000),
      );
      if (commandId) await commands.interrupt(commandId).catch(() => undefined);
      if (leftovers.length > 0) await files.deleteFiles(leftovers);
    } catch {
      // The sandbox kills the command at its own timeout, and a staged file is in /tmp.
    }
  }

  async *archive() {
    const path = `/tmp/workspace-${randomUUID()}.tar.gz`;
    try {
      const result = await this.sandbox.commands.run(
        `tar --sort=name --hard-dereference -czf ${path} -C ${WORKSPACE} .`,
      );
      if (result.error) throw new Error("Cannot archive the workspace. " + result.error.value);
      yield* this.sandbox.files.readBytesStream(path);
    } finally {
      await this.sandbox.files.deleteFiles([path]).catch(() => undefined);
    }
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

/**
 * The environment of a new sandbox. A desktop sandbox gets its own random API key for AIO. All
 * sandboxes share one Docker network, and AIO listens on all interfaces, so without a key the
 * model code of one sandbox could use the shell and the browser of another. The key is not kept
 * anywhere. The `desktop` program reads it from its environment.
 */
const sandboxEnv = (config: SandboxConfig): Record<string, string> | undefined =>
  config.desktop ? { ...config.env, SANDBOX_API_KEY: randomBytes(32).toString("hex") } : config.env;

async function createSandbox(config: SandboxConfig): Promise<SandboxBackend> {
  const adapters = new AbortableAdapterFactory();
  const sandbox = await Sandbox.create({
    connectionConfig: connection(config),
    adapterFactory: adapters,
    image: config.image,
    entrypoint: config.entrypoint,
    env: sandboxEnv(config),
    timeoutSeconds: config.lifetimeSeconds,
  });
  try {
    await sandbox.commands.run(`mkdir -p ${WORKSPACE}`);
    await installCommandHelper(sandbox, config.yieldSeconds);
    if (config.desktop) await installDesktopProgram(sandbox);
  } catch (error) {
    await sandbox.kill().catch(() => undefined);
    throw error;
  }
  return new OpenSandboxBackend(sandbox, adapters, config);
}

/** The backend of an existing sandbox, or undefined when the sandbox is gone. */
export async function connectSandbox(
  config: SandboxConfig,
  sandboxId: string,
): Promise<SandboxBackend | undefined> {
  try {
    const adapters = new AbortableAdapterFactory();
    const sandbox = await Sandbox.connect({
      sandboxId,
      connectionConfig: connection(config),
      adapterFactory: adapters,
    });
    return new OpenSandboxBackend(sandbox, adapters, config);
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
export const WORKSPACE_RESET_NOTICE = `Notice from the harness: the sandbox of this thread was lost, and a new sandbox replaced it. The workspace is reset. The files and the programs from your earlier runs are gone, even if the earlier messages mention them. The background commands of the lost sandbox stopped, and their command IDs and log files are gone.`;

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
