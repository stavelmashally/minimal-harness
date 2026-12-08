import { z } from "zod";
import type { BindingTree } from "./code-runtime.ts";
import { WORKSPACE_FILE_LIMIT_BYTES, type WorkspaceFiles } from "./sandbox.ts";

/** PATH_MAX of Linux. A longer path cannot name a file. */
const MAX_PATH_BYTES = 4096;

const pathSchema = z
  .string({ error: "path must be a string" })
  .min(1, "path must not be empty")
  .refine((path) => !path.includes("\0"), "path must not contain a NUL character")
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
    .refine((content) => content.isWellFormed(), "content must be well-formed Unicode text")
    .refine(
      (content) => Buffer.byteLength(content, "utf8") <= WORKSPACE_FILE_LIMIT_BYTES,
      `content is larger than the limit of ${WORKSPACE_FILE_LIMIT_BYTES} bytes for one write`,
    ),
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

/**
 * The `sandbox` binding of the code runtime: two functions on text files of the workspace. It
 * has no function that lists, deletes or runs anything, and the path check is in the sandbox.
 */
export function sandboxBinding(files: WorkspaceFiles): BindingTree {
  return {
    sandbox: {
      readFile: async (args, signal) => {
        const { path } = parse(readSchema, "readFile", args, "{ path: string }");
        return files.readWorkspaceFile(path, signal);
      },
      writeFile: async (args, signal) => {
        const { path, content } = parse(
          writeSchema,
          "writeFile",
          args,
          "{ path: string, content: string }",
        );
        const realPath = await files.writeWorkspaceFile(path, content, signal);
        return { path: realPath, bytes: Buffer.byteLength(content, "utf8") };
      },
    },
  };
}
