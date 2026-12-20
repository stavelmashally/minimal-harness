import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { BaseMessage } from "@langchain/core/messages";
import { AIMessage } from "@langchain/core/messages";
import type { ChatGeneration, LLMResult } from "@langchain/core/outputs";
import { costOf, usageOf, type RawUsage } from "./cost.ts";
import type { Config } from "../config.ts";
import type { ModelCall } from "./events.ts";
import type { Recorder } from "./store.ts";

const IMAGE_BLOCKS = new Set(["image", "image_url"]);

/**
 * The message as the trajectory records it. A model request can hold images that exist only in
 * that request, such as a screenshot. The text before an image names its file, so the record
 * keeps that text and not the bytes.
 */
function recordable(message: BaseMessage): unknown {
  const dict = message.toDict();
  const content: unknown = dict.data.content;
  if (!Array.isArray(content)) return dict;
  return {
    ...dict,
    data: {
      ...dict.data,
      content: content.map((block) =>
        IMAGE_BLOCKS.has(block?.type) ? { type: "text", text: "[image not recorded]" } : block,
      ),
    },
  };
}

export class ModelRecorder extends BaseCallbackHandler {
  name = "trajectory";
  private readonly recorder: Recorder;
  private readonly pending = new Map<
    string,
    { started: Date; attempt: number; input: unknown[]; parent: string }
  >();
  private readonly failures = new Map<string, number>();
  count = 0;
  finalAnswer?: string;

  private readonly prices: Config["priceTable"];
  constructor(recorder: Recorder, prices: Config["priceTable"]) {
    super({ raiseError: true });
    this.recorder = recorder;
    this.prices = prices;
  }

  override handleChatModelStart(_: unknown, messages: BaseMessage[][], id: string, parent = id) {
    this.recorder.abort.signal.throwIfAborted();
    const attempt = (this.failures.get(parent) ?? 0) + 1;
    this.pending.set(id, {
      started: new Date(),
      attempt,
      parent,
      input: (messages[0] ?? []).map(recordable),
    });
    this.finalAnswer = undefined;
  }

  override handleLLMEnd(result: LLMResult, id: string) {
    const generation = result.generations[0]?.[0] as ChatGeneration | undefined;
    const message = generation?.message;
    const ai = AIMessage.isInstance(message) ? message : undefined;
    const raw: RawUsage | undefined = result.llmOutput?.tokenUsage;
    const usage = ai?.usage_metadata;
    const tokens =
      usageOf(raw) ??
      (usage
        ? {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cached_input_tokens: usage.input_token_details?.cache_read ?? 0,
            cache_write_tokens: usage.input_token_details?.cache_creation ?? 0,
            reasoning_tokens: usage.output_token_details?.reasoning ?? 0,
          }
        : null);
    const meta = message?.response_metadata as { finish_reason?: string } | undefined;
    const text = message?.text ?? generation?.text ?? "";
    if (!ai?.tool_calls?.length) this.finalAnswer = text;
    return this.finish(id, {
      status: "ok",
      error: null,
      output: {
        text,
        reasoning:
          ai?.additional_kwargs.reasoning ??
          ai?.additional_kwargs.reasoning_content ??
          ai?.additional_kwargs.reasoning_details ??
          null,
        tool_calls: ai?.tool_calls ?? [],
      },
      finish_reason: meta?.finish_reason ?? generation?.generationInfo?.finish_reason ?? null,
      response_id: message?.id?.startsWith("run-") ? null : (message?.id ?? null),
      usage: tokens,
      cost: costOf(raw?.cost, tokens, this.prices),
    });
  }

  override handleLLMError(
    error: Error & { usage?: RawUsage; metadata?: { usage?: RawUsage } },
    id: string,
  ) {
    const usage = error.usage ?? error.metadata?.usage;
    return this.finish(id, {
      status: "error",
      error: error.message,
      output: null,
      finish_reason: null,
      response_id: null,
      usage: usageOf(usage),
      cost: costOf(usage?.cost, null, undefined),
    });
  }

  private async finish(id: string, fields: Omit<ModelCall, "attempt" | "input">) {
    const start = this.pending.get(id);
    if (!start) return;
    this.pending.delete(id);
    // A summary and the next inference can share a parent without being retries.
    if (fields.status === "error") this.failures.set(start.parent, start.attempt);
    else this.failures.delete(start.parent);
    await this.recorder.write(
      {
        kind: "model_call",
        source: "agent",
        payload: { ...fields, attempt: start.attempt, input: start.input },
      },
      start.started,
      new Date(),
    );
    this.count++;
  }
}
