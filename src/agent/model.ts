import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatOpenRouter, type ChatOpenRouterInput } from "@langchain/openrouter";
import type { ModelConfig } from "../config.ts";
import { ScriptedChatModel } from "./scripted-model.ts";

export interface HarnessModel {
  readonly chat: BaseChatModel;
  /** The key under which Deep Agents looks up the harness profile for this model. */
  readonly profileKey: string;
}

/**
 * Deep Agents finds the profile of a model instance from its class name or from `modelName`.
 * It knows no OpenRouter class, and an OpenRouter model ID has no provider prefix. Without the
 * profile, the model sees the hidden tools. `modelName` gives the full key, so the lookup finds
 * the profile. ChatOpenRouter sends `model` to the API and does not read `modelName`.
 */
class OpenRouterChat extends ChatOpenRouter {
  readonly modelName: string;

  constructor(fields: ChatOpenRouterInput & { profileKey: string }) {
    const { profileKey, ...rest } = fields;
    super(rest);
    this.modelName = profileKey;
  }
}

export function createModel(config: ModelConfig): HarnessModel {
  switch (config.provider) {
    case "openrouter": {
      const profileKey = `openrouter:${config.name}`;
      return {
        chat: new OpenRouterChat({ model: config.name, apiKey: config.apiKey, profileKey }),
        profileKey,
      };
    }
    case "scripted":
      return { chat: new ScriptedChatModel(config.script), profileKey: "scripted" };
  }
}
