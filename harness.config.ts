import { defineConfig } from "./src/config.ts";

export default defineConfig({
  model: { provider: "openrouter", name: "anthropic/claude-sonnet-5.5" },
  sandbox: {
    image: "minimal-harness-sandbox:latest",
    // The AIO image starts its desktop and its API with this script.
    entrypoint: ["/opt/gem/run.sh"],
    lifetimeSeconds: 24 * 60 * 60,
    requestTimeoutSeconds: 300,
  },
  limits: { maxModelCalls: 200 },
});
