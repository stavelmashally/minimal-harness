import { ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ModelConfig } from "./config.ts";
import { ScriptedChatModel } from "./scripted-model.ts";

export interface HarnessModel {
  readonly chat: BaseChatModel;
  /** The key under which Deep Agents looks up the harness profile for this model. */
  readonly profileKey: string;
}

export function createModel(config: ModelConfig): HarnessModel {
  switch (config.provider) {
    case "anthropic":
      return {
        chat: new ChatAnthropic({ model: config.name, apiKey: config.apiKey }),
        profileKey: `anthropic:${config.name}`,
      };
    case "scripted":
      return { chat: new ScriptedChatModel(config.script), profileKey: "scripted" };
  }
}
