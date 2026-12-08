import { defineConfig } from "../src/config.ts";

export default defineConfig({
  model: { provider: "scripted", script: "hello.script.json" },
  sandbox: {
    image: "ubuntu:24.04",
    lifetimeSeconds: 24 * 60 * 60,
    commandTimeoutSeconds: 120,
    requestTimeoutSeconds: 300,
  },
  limits: { maxModelCalls: 200 },
});
