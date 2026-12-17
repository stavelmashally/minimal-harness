import { z } from "zod";
import type { BindingTree } from "./code-runtime.ts";
import { WORKSPACE_FILE_LIMIT_BYTES, type WorkspaceFiles } from "../sandbox/sandbox.ts";

/** PATH_MAX of Linux. A longer path cannot name a file. */
const MAX_PATH_BYTES = 4096;

/**
 * The calls of one binding that run at the same time. Each call can hold a few copies of a file
 * of up to the limit on the host, so the others wait. Without this bound, 255 parallel reads of
 * 4 MiB grew the host memory by about 700 MB, and 100 parallel writes by about 1.6 GB.
 */
export const MAX_CALLS_AT_ONCE = 8;

const pathSchema = z
  .string({ error: "path must be a string" })
  .min(1, "path must not be empty")
  // A control character can make a file name that looks like another one, or end a line.
  .refine(
    (path) => !/\p{Cc}/u.test(path),
    "path must not contain a control character (such as NUL, a tab or a newline)",
  )
  .refine(
    (path) => Buffer.byteLength(path, "utf8") <= MAX_PATH_BYTES,
    `path must not be longer than ${MAX_PATH_BYTES} bytes`,
  )
  .refine((path) => path.isWellFormed(), "path must be well-formed Unicode");

const readSchema = z.strictObject({ path: pathSchema });

const writeSchema = z.strictObject({
  path: pathSchema,
  content: z
    .string({ error: "content must be a string" })
    .refine((content) => content.isWellFormed(), "content must be well-formed Unicode text"),
});

/** Parse the arguments of a call. This is the one place where eval code meets the types. */
function parse<T>(schema: z.ZodType<T>, name: string, args: unknown, usage: string): T {
  const result = schema.safeParse(args);
  if (result.success) return result.data;
  const issues = result.error.issues
    .map((issue) =>
      issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    )
    .join("; ");
  throw new Error(`sandbox.${name} expects ${usage}. ${issues}.`);
}

/** Let at most `max` calls run at a time. A call that waits stops waiting when its signal aborts. */
function callLimit(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  const acquire = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      if (running < max) {
        running++;
        return resolve();
      }
      const onAbort = () => {
        waiting.splice(waiting.indexOf(wake), 1);
        reject(signal.reason);
      };
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      waiting.push(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  // A finished call gives its place to the next call that waits.
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
  return async <T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> => {
    await acquire(signal);
    try {
      return await call();
    } finally {
      release();
    }
  };
}

/**
 * The `sandbox` binding of the code runtime: two functions on text files of the workspace. It
 * has no function that lists, deletes or runs anything, and the path check is in the sandbox.
 */
export function sandboxBinding(files: WorkspaceFiles) {
  const limited = callLimit(MAX_CALLS_AT_ONCE);
  return {
    sandbox: {
      readFile: async (args, signal) => {
        const { path } = parse(readSchema, "readFile", args, "{ path: string }");
        return limited(signal, () => files.readWorkspaceFile(path, signal));
      },
      writeFile: async (args, signal) => {
        const { path, content } = parse(
          writeSchema,
          "writeFile",
          args,
          "{ path: string, content: string }",
        );
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > WORKSPACE_FILE_LIMIT_BYTES) {
          throw new Error(
            `The content is ${bytes} bytes of UTF-8, larger than the limit of ${WORKSPACE_FILE_LIMIT_BYTES} bytes for one write. Nothing was written.`,
          );
        }
        const realPath = await limited(signal, () =>
          files.writeWorkspaceFile(path, content, signal),
        );
        return { path: realPath, bytes };
      },
    },
  } satisfies BindingTree;
}
