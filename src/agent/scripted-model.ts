import {
  BaseChatModel,
  type BaseChatModelParams,
  type LangSmithParams,
} from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { stampRetryable } from "@langchain/core/errors";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

const stepSchema = z
  .object({
    text: z.string().optional(),
    toolCalls: z
      .array(z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) }))
      .optional(),
    expectTools: z.array(z.string()).optional(),
    expectInput: z.string().optional(),
    rejectInput: z.string().optional(),
    /** The number of image blocks that the whole request must hold. */
    expectImages: z.number().int().nonnegative().optional(),
    /** Texts that the system prompt must contain, and texts that it must not contain. */
    expectSystem: z.array(z.string()).optional(),
    rejectSystem: z.array(z.string()).optional(),
    /** The call waits until this file exists, then answers. A test uses it to stop the process during a model call. */
    holdUntilFile: z.string().min(1).optional(),
    /** The step fails this many times, then answers. */
    failTimes: z.number().int().positive().optional(),
    /** The failure is not transient, so a retry cannot help. */
    failPermanently: z.boolean().optional(),
    usage: z
      .object({
        inputTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
        cachedInputTokens: z.number().int().nonnegative().optional(),
        cacheWriteTokens: z.number().int().nonnegative().optional(),
        reasoningTokens: z.number().int().nonnegative().optional(),
        cost: z.number().nonnegative().optional(),
      })
      .optional(),
    failureCost: z.number().nonnegative().optional(),
  })
  .refine((step) => step.text !== undefined || (step.toolCalls?.length ?? 0) > 0, {
    message: "a step needs text or tool calls",
  });

export const scriptSchema = z.array(stepSchema).min(1);
export type Script = z.infer<typeof scriptSchema>;

/** The token counts of a step that sets no `usage`. */
const DEFAULT_USAGE = { inputTokens: 10, outputTokens: 5 };

/** The environment variable that names a file. The model appends one line `call <step>` to it for each call. */
export const CALL_LOG_ENV = "SCRIPTED_MODEL_CALL_LOG";

const HOLD_POLL_MS = 50;

/**
 * `{{command_id}}` in a string argument becomes the latest "Command ID: <id>" that a tool result
 * named, and `{{command_id_<n>}}` becomes the n-th, from 1.
 */
const fillCommandId = (value: string, messages: BaseMessage[]): string => {
  const ids = messages
    .filter((message) => ToolMessage.isInstance(message))
    .flatMap((message) =>
      [...message.text.matchAll(/Command ID: (\w+)/g)].map((match) => match[1]),
    );
  return value
    .replaceAll("{{command_id}}", ids.at(-1) ?? "")
    .replaceAll(/\{\{command_id_(\d+)\}\}/g, (_, n: string) => ids[Number(n) - 1] ?? "");
};

/** Failed attempts per step. Retries happen inside one process, so process memory is enough. */
const failedAttempts = new Map<number, number>();

const toolName = (tool: unknown): string => {
  const named = tool as { name?: string; function?: { name?: string } };
  return named.name ?? named.function?.name ?? "?";
};

/**
 * Replays a script. The step is the number of assistant messages already in the
 * conversation, so a new process that resumes a thread picks the same step.
 */
export class ScriptedChatModel extends BaseChatModel {
  modelName = "scripted:v1";
  private readonly script: Script;
  private readonly boundTools: string[];

  constructor(script: Script, boundTools: string[] = [], params: BaseChatModelParams = {}) {
    super(params);
    this.script = script;
    this.boundTools = boundTools;
  }

  _llmType(): string {
    return "scripted";
  }

  override getLsParams(): LangSmithParams {
    return { ls_provider: "scripted", ls_model_name: this.modelName, ls_model_type: "chat" };
  }

  override bindTools(tools: unknown[]): ScriptedChatModel {
    return new ScriptedChatModel(this.script, tools.map(toolName));
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const index = messages.filter((message) => AIMessage.isInstance(message)).length;
    const step = this.script[index];
    const callLog = process.env[CALL_LOG_ENV];
    if (callLog) appendFileSync(callLog, `call ${index}\n`);
    if (step?.holdUntilFile !== undefined) {
      while (!existsSync(step.holdUntilFile)) await sleep(HOLD_POLL_MS);
    }
    if (step === undefined) {
      throw new Error(`The script has no step ${index}. A script must end with a text step.`);
    }
    const failed = failedAttempts.get(index) ?? 0;
    if (step.failTimes !== undefined && failed < step.failTimes) {
      failedAttempts.set(index, failed + 1);
      const fault = new Error(`The scripted model fails on purpose (attempt ${failed + 1}).`);
      if (step.failureCost !== undefined)
        Object.assign(fault, { usage: { cost: step.failureCost } });
      throw step.failPermanently ? stampRetryable(fault, false) : fault;
    }
    if (step.expectTools !== undefined) {
      const expected = [...step.expectTools].sort().join(", ");
      const actual = [...this.boundTools].sort().join(", ");
      if (expected !== actual) {
        throw new Error(
          `Step ${index} expected the model tools [${expected}] but got [${actual}].`,
        );
      }
    }
    const input = messages
      .filter((message) => HumanMessage.isInstance(message))
      .map((message) => message.text)
      .join("\n");
    if (step.expectInput !== undefined && !input.includes(step.expectInput)) {
      throw new Error(`Step ${index} expected the user input to contain "${step.expectInput}".`);
    }
    if (step.rejectInput !== undefined && input.includes(step.rejectInput)) {
      throw new Error(
        `Step ${index} expected the user input not to contain "${step.rejectInput}".`,
      );
    }
    if (step.expectImages !== undefined) {
      const images = messages.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.filter((block) => block.type === "image_url" || block.type === "image")
          : [],
      ).length;
      if (images !== step.expectImages) {
        throw new Error(`Step ${index} expected ${step.expectImages} images but got ${images}.`);
      }
    }
    const system = messages
      .filter((message) => SystemMessage.isInstance(message))
      .map((message) => message.text)
      .join("\n");
    for (const text of step.expectSystem ?? []) {
      if (!system.includes(text)) {
        throw new Error(`Step ${index} expected the system prompt to contain "${text}".`);
      }
    }
    for (const text of step.rejectSystem ?? []) {
      if (system.includes(text)) {
        throw new Error(`Step ${index} expected the system prompt not to contain "${text}".`);
      }
    }
    const usage = step.usage ?? DEFAULT_USAGE;
    const message = new AIMessage({
      content: step.text ?? "",
      tool_calls: (step.toolCalls ?? []).map((call, i) => ({
        name: call.name,
        args: Object.fromEntries(
          Object.entries(call.args).map(([key, value]) => [
            key,
            typeof value === "string" ? fillCommandId(value, messages) : value,
          ]),
        ),
        id: `call_${index}_${i}`,
        type: "tool_call" as const,
      })),
      usage_metadata: {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        total_tokens: usage.inputTokens + usage.outputTokens,
      },
      response_metadata: {
        model_name: this.modelName,
        finish_reason: (step.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop",
      },
    });
    return {
      generations: [{ message, text: step.text ?? "" }],
      llmOutput: {
        tokenUsage: {
          prompt_tokens: usage.inputTokens,
          completion_tokens: usage.outputTokens,
          cost: step.usage?.cost,
          prompt_tokens_details: {
            cached_tokens: step.usage?.cachedInputTokens,
            cache_write_tokens: step.usage?.cacheWriteTokens,
          },
          completion_tokens_details: { reasoning_tokens: step.usage?.reasoningTokens },
        },
      },
    };
  }
}
