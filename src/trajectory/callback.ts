import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { BaseMessage } from "@langchain/core/messages";
import { AIMessage } from "@langchain/core/messages";
import type { ChatGeneration, LLMResult } from "@langchain/core/outputs";
import type { ModelCall } from "./events.ts";
import type { Recorder } from "./store.ts";

export class ModelRecorder extends BaseCallbackHandler {
  name = "trajectory";
  private readonly recorder: Recorder;
  private readonly pending = new Map<
    string,
    { started: Date; attempt: number; input: unknown[] }
  >();
  private readonly attempts = new Map<string, number>();
  count = 0;
  finalAnswer?: string;

  constructor(recorder: Recorder) {
    super({ raiseError: true });
    this.recorder = recorder;
  }

  override handleChatModelStart(_: unknown, messages: BaseMessage[][], id: string, parent = id) {
    this.recorder.abort.signal.throwIfAborted();
    const attempt = (this.attempts.get(parent) ?? 0) + 1;
    this.attempts.set(parent, attempt);
    this.pending.set(id, {
      started: new Date(),
      attempt,
      input: (messages[0] ?? []).map((m) => m.toDict()),
    });
    this.finalAnswer = undefined;
  }

  override handleLLMEnd(result: LLMResult, id: string) {
    const generation = result.generations[0]?.[0] as ChatGeneration | undefined;
    const message = generation?.message;
    const ai = AIMessage.isInstance(message) ? message : undefined;
    const usage = ai?.usage_metadata;
    const meta = message?.response_metadata as { finish_reason?: string } | undefined;
    const text = message?.text ?? generation?.text ?? "";
    if (!ai?.tool_calls?.length) this.finalAnswer = text;
    return this.finish(id, {
      status: "ok",
      error: null,
      output: {
        text,
        reasoning:
          ai?.additional_kwargs.reasoning ?? ai?.additional_kwargs.reasoning_content ?? null,
        tool_calls: ai?.tool_calls ?? [],
      },
      finish_reason: meta?.finish_reason ?? generation?.generationInfo?.finish_reason ?? null,
      response_id: message?.id?.startsWith("run-") ? null : (message?.id ?? null),
      usage: usage
        ? {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cached_input_tokens: usage.input_token_details?.cache_read ?? 0,
            cache_write_tokens: usage.input_token_details?.cache_creation ?? 0,
            reasoning_tokens: usage.output_token_details?.reasoning ?? 0,
          }
        : null,
      cost: null,
    });
  }

  override handleLLMError(error: Error, id: string) {
    return this.finish(id, {
      status: "error",
      error: error.message,
      output: null,
      finish_reason: null,
      response_id: null,
      usage: null,
      cost: null,
    });
  }

  private async finish(id: string, fields: Omit<ModelCall, "attempt" | "input">) {
    const start = this.pending.get(id);
    if (!start) return;
    this.pending.delete(id);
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
