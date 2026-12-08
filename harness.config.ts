import { defineConfig } from "./src/config.ts";

export default defineConfig({
  model: { provider: "anthropic", name: "claude-sonnet-5-5" },
  sandbox: {
    image: "ubuntu:24.04",
    lifetimeSeconds: 24 * 60 * 60,
    commandTimeoutSeconds: 120,
    requestTimeoutSeconds: 300,
  },
  limits: { maxModelCalls: 200 },
});
