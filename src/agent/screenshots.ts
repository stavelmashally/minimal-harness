import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";
import { WorkspaceFileError, type SandboxBackend } from "../sandbox/index.ts";

/** A screenshot that a tool result names: its file in the sandbox, and the tool call that made it. */
export interface ScreenshotRef {
  path: string;
  toolCallId: string;
}

/** The marker line that `desktop` prints. The path is the only kind that `desktop` writes. */
const MARKER = /^\[\[screenshot (\/workspace\/\.desktop\/shot-\d+\.png)\]\]$/gm;

/** The screenshots that the tool results name, oldest first. A path counts once. */
export function screenshotRefs(messages: readonly BaseMessage[]): ScreenshotRef[] {
  const refs = new Map<string, ScreenshotRef>();
  for (const message of messages) {
    if (!ToolMessage.isInstance(message)) continue;
    for (const match of message.text.matchAll(MARKER)) {
      const path = match[1]!;
      if (!refs.has(path)) refs.set(path, { path, toolCallId: message.tool_call_id });
    }
  }
  return [...refs.values()];
}

/** What the model gets for a screenshot: the PNG bytes, or the reason that it gets no image. */
export type ScreenshotView = { ref: ScreenshotRef } & ({ png: Uint8Array } | { problem: string });

const viewMessage = (view: ScreenshotView): HumanMessage =>
  new HumanMessage({
    content:
      "png" in view
        ? [
            { type: "text", text: `Screenshot ${view.ref.path}:` },
            {
              type: "image_url",
              image_url: {
                url: `data:image/png;base64,${Buffer.from(view.png).toString("base64")}`,
              },
            },
          ]
        : `Screenshot ${view.ref.path} ${view.problem}`,
  });

/**
 * The messages of a model request, with one message for each view. The message comes right
 * after the group of tool results that holds the screenshot. A message between a tool call and
 * its result makes the conversation invalid, so it never goes inside a group. The input is not
 * changed, and the views are only for this request.
 */
export function withScreenshots(
  messages: readonly BaseMessage[],
  views: readonly ScreenshotView[],
): BaseMessage[] {
  const after = new Map<number, HumanMessage[]>();
  for (const view of views) {
    let end = messages.findIndex(
      (message) => ToolMessage.isInstance(message) && message.tool_call_id === view.ref.toolCallId,
    );
    if (end < 0) continue;
    while (ToolMessage.isInstance(messages[end + 1])) end++;
    after.set(end, [...(after.get(end) ?? []), viewMessage(view)]);
  }
  return messages.flatMap((message, index) => [message, ...(after.get(index) ?? [])]);
}

/**
 * Shows the latest `limit` screenshots to the model as images. The conversation in the state
 * keeps only the marker text, so the checkpoint and the trajectory hold paths and no image
 * bytes. The images exist only in the model request. A file that the sandbox does not have
 * (for example after a sandbox replaced the old one) becomes a line of text.
 */
export function screenshotMiddleware(
  backend: Pick<SandboxBackend, "readWorkspaceBytes">,
  limit: number,
) {
  // A screenshot file never changes, so a read that worked is kept for the run.
  const read = new Map<string, Uint8Array>();
  const view = async (ref: ScreenshotRef): Promise<ScreenshotView> => {
    const known = read.get(ref.path);
    if (known) return { ref, png: known };
    try {
      const { bytes } = await backend.readWorkspaceBytes(ref.path);
      read.set(ref.path, bytes);
      return { ref, png: bytes };
    } catch (error) {
      if (!(error instanceof WorkspaceFileError)) throw error;
      return {
        ref,
        problem:
          error.problem === "not_found"
            ? "is no longer available."
            : `cannot be shown: ${error.message}`,
      };
    }
  };
  return createMiddleware({
    name: "ScreenshotMiddleware",
    wrapModelCall: async (request, handler) => {
      const refs = screenshotRefs(request.messages).slice(-limit);
      if (refs.length === 0) return handler(request);
      const views = await Promise.all(refs.map(view));
      return handler({ ...request, messages: withScreenshots(request.messages, views) });
    },
  });
}
