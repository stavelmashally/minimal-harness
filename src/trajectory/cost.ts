import type { Config } from "../config.ts";
import type { ModelCall, Usage } from "./events.ts";

export interface RawUsage {
  cost?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export function usageOf(raw: RawUsage | undefined): Usage | null {
  if (raw?.prompt_tokens == null || raw.completion_tokens == null) return null;
  return {
    input_tokens: raw.prompt_tokens,
    output_tokens: raw.completion_tokens,
    cached_input_tokens: raw.prompt_tokens_details?.cached_tokens ?? 0,
    cache_write_tokens: raw.prompt_tokens_details?.cache_write_tokens ?? 0,
    reasoning_tokens: raw.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

export function costOf(
  provider: number | undefined,
  usage: Usage | null,
  prices: Config["priceTable"],
): ModelCall["cost"] {
  if (typeof provider === "number" && Number.isFinite(provider))
    return { usd: provider, source: "provider" };
  if (!prices || !usage) return null;
  const { input, output, cachedInput = input, cacheWrite = input } = prices;
  // The input and output totals already include cache and reasoning tokens.
  const uncached = usage.input_tokens - usage.cached_input_tokens - usage.cache_write_tokens;
  if (uncached < 0) return null;
  const usd =
    (uncached * input +
      usage.cached_input_tokens * cachedInput +
      usage.cache_write_tokens * cacheWrite +
      usage.output_tokens * output) /
    1e6;
  return { usd, source: "computed", price_table_date: prices.date };
}
