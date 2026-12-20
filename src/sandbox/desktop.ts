import { readFile } from "node:fs/promises";
import type { Sandbox } from "@alibaba-group/opensandbox";

export const DESKTOP_NAME = "desktop";
/** The SDK reads the mode as the digits of an octal number. */
const DESKTOP_MODE = 755;
const DESKTOP_PATH = `/usr/local/bin/${DESKTOP_NAME}`;

/** Put the `desktop` program in the sandbox. It needs the AIO Sandbox API in the image. */
export async function installDesktopProgram(sandbox: Sandbox): Promise<void> {
  const script = await readFile(new URL("./desktop.sh", import.meta.url), "utf8");
  await sandbox.files.writeFiles([{ path: DESKTOP_PATH, data: script, mode: DESKTOP_MODE }]);
}

/** The part of the system prompt that teaches the model the `desktop` program. */
export const desktopPrompt = (): string =>
  [
    "The sandbox has a desktop with a browser. The screen is 1280x800 pixels, and the point 0 0 is the top left.",
    `Use the \`${DESKTOP_NAME}\` program through execute to see and control the desktop: \`${DESKTOP_NAME} screenshot\`, \`click X Y [left|right|middle|double]\`, \`move X Y\`, \`drag X1 Y1 X2 Y2\`, \`scroll DX DY\` (a positive DY scrolls down), \`type TEXT\`, \`key KEY\`, \`hotkey KEY1 KEY2\` (for example \`hotkey ctrl l\` selects the address bar), \`wait SECONDS\` and \`info\`. Each of these is a subcommand of \`${DESKTOP_NAME}\`.`,
    "`type` only types the text. A newline in the text does not press Enter, so run `key Return` after it.",
    "Each action takes a screenshot when it ends, so do one action at a time and look at the result before the next action. A screenshot is a PNG file in /workspace/.desktop. The result of the command names it in a line that starts with [[screenshot.",
    "You see the latest screenshots as images. An older screenshot is only its path. Look at a screenshot before you choose a coordinate.",
    "To skip the screenshot of an action, put --no-screenshot before the subcommand. The first call after the sandbox starts waits until the browser is ready.",
  ].join(" ");
