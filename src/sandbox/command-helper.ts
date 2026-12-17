import { readFile } from "node:fs/promises";
import type { Sandbox } from "@alibaba-group/opensandbox";

export const HELPER_NAME = "bgcmd";
/** The SDK reads the mode as the digits of an octal number. */
const HELPER_MODE = 755;
const HELPER_PATH = `/usr/local/bin/${HELPER_NAME}`;

/** A wait ends a little before the yield window, so that the execute call that runs it ends first. */
export const waitSeconds = (yieldSeconds: number): number =>
  yieldSeconds - Math.min(1, yieldSeconds / 2);

export async function installCommandHelper(sandbox: Sandbox, yieldSeconds: number): Promise<void> {
  const source = await readFile(new URL("./command-helper.sh", import.meta.url), "utf8");
  const script = source.replace(
    "__WAIT_MS__",
    String(Math.round(waitSeconds(yieldSeconds) * 1000)),
  );
  await sandbox.files.writeFiles([{ path: HELPER_PATH, data: script, mode: HELPER_MODE }]);
}
