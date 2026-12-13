import { defineConfig } from "./src/config.ts";

export default defineConfig({
  model: { provider: "openrouter", name: "anthropic/claude-sonnet-5.5" },
  sandbox: {
    image: "minimal-harness-sandbox:latest",
    lifetimeSeconds: 24 * 60 * 60,
    requestTimeoutSeconds: 300,
  },
  limits: { maxModelCalls: 200 },
});
