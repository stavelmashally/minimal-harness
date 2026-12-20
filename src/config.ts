import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { scriptSchema, type Script } from "./agent/index.ts";

// Strict at every level: a typo such as `limits.maxModelCall` must be an error, because a
// default fills the setting that the operator meant to change.
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a valid identifier");

// The binding tree names each tool server, so a name must not collide with `tools.describe`.
const RESERVED_SERVER_NAMES = ["describe", "__proto__"];

/**
 * The gateway cuts each token out of the text that eval code gets. A short token is also
 * plain text: a token of "abc" would cut every "abc" out of each tool result.
 */
export const MIN_TOKEN_LENGTH = 16;

const toolServerSchema = z.strictObject({
  name: identifier.refine((name) => !RESERVED_SERVER_NAMES.includes(name), "is a reserved name"),
  description: z
    .string()
    .min(1)
    .refine((text) => !/[\r\n]/.test(text), "must be one line"),
  url: z.url({ protocol: /^https?$/ }).refine((url) => {
    // Zod runs this check also when the value is not a URL. That case has its own issue.
    const parsed = URL.parse(url);
    return parsed === null || (parsed.username === "" && parsed.password === "");
  }, "must not hold a user name or password. Put the token in the variable that tokenEnv names"),
  // The name of the variable that holds the token. The token itself never goes in the file.
  tokenEnv: identifier,
  // A server with no tools exposes nothing.
  tools: z
    .array(
      z
        .string()
        .min(1)
        .refine((name) => name !== "__proto__", "is a reserved name"),
    )
    .default([]),
  timeoutSeconds: z.number().positive().max(86_400).default(30),
});

const fileConfigSchema = z.strictObject({
  model: z.discriminatedUnion("provider", [
    z.strictObject({ provider: z.literal("openrouter"), name: z.string().min(1) }),
    z.strictObject({ provider: z.literal("scripted"), script: z.string().min(1) }),
  ]),
  sandbox: z.strictObject({
    image: z.string().min(1),
    // The process that starts in the sandbox. Without it, the image decides. An image that
    // needs its own start script, such as the AIO image, sets it here.
    entrypoint: z.array(z.string().min(1)).min(1).optional(),
    // Environment variables of the sandbox, for settings that the image does not hold.
    env: z.record(z.string().min(1), z.string()).optional(),
    // Computer use. The image must be the AIO Sandbox image or an image that is based on it.
    // With this setting, each sandbox gets the `desktop` program, the system prompt names it,
    // and the model sees the latest screenshots.
    desktop: z
      .strictObject({
        // The model sees this number of the latest screenshots as images. Older ones stay as
        // text with their path.
        maxScreenshots: z.number().int().positive().default(3),
      })
      .optional(),
    lifetimeSeconds: z.number().int().positive(),
    yieldSeconds: z.number().int().positive().default(30),
    requestTimeoutSeconds: z.number().int().positive(),
  }),
  limits: z.strictObject({
    maxModelCalls: z.number().int().positive().default(200),
    modelAttempts: z.number().int().positive().default(3),
    retryBackoffMs: z.number().int().nonnegative().default(1000),
    // A day is far above any sensible limit. setTimeout overflows at about 24.8 days.
    evalTimeoutSeconds: z.number().positive().max(86_400).default(60),
  }),
  priceTable: z
    .strictObject({
      date: z.iso.date(),
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      cachedInput: z.number().nonnegative().optional(),
      cacheWrite: z.number().nonnegative().optional(),
    })
    .optional(),
  toolServers: z
    .array(toolServerSchema)
    .default([])
    .refine(
      (servers) => new Set(servers.map((server) => server.name)).size === servers.length,
      "each tool server needs its own name",
    ),
});

export type FileConfig = z.input<typeof fileConfigSchema>;

export const defineConfig = (config: FileConfig): FileConfig => config;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is not set"),
  OPENSANDBOX_DOMAIN: z.string().min(1, "OPENSANDBOX_DOMAIN is not set"),
  OPENSANDBOX_API_KEY: z.string().min(1, "OPENSANDBOX_API_KEY is not set"),
  OPENROUTER_API_KEY: z.string().optional(),
});

export type ModelConfig =
  | { provider: "openrouter"; name: string; apiKey: string | undefined }
  | { provider: "scripted"; script: Script };

export type ToolServerConfig = z.output<typeof toolServerSchema>;

type FileOutput = z.output<typeof fileConfigSchema>;

export interface Config {
  readonly priceTable?: FileOutput["priceTable"];
  readonly databaseUrl: string;
  readonly model: ModelConfig;
  readonly sandbox: Readonly<FileOutput["sandbox"] & { domain: string; apiKey: string }>;
  readonly limits: Readonly<FileOutput["limits"]>;
  /** The tool servers. Each one names the variable that holds its token, never the token. */
  readonly toolServers: readonly ToolServerConfig[];
}

export class ConfigError extends Error {}

const describe = (error: z.ZodError): string =>
  error.issues
    .flatMap((issue) =>
      issue.code === "unrecognized_keys"
        ? issue.keys.map((key) => `${[...issue.path, key].join(".")} is not a setting`)
        : [`${issue.path.join(".") || "value"}: ${issue.message}`],
    )
    .join("; ");

const parse = <T extends z.ZodType>(schema: T, value: unknown, source: string): z.output<T> => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ConfigError(`${source} is not valid. ${describe(result.error)}`);
  return result.data;
};

const defaultConfigPath = new URL("../harness.config.ts", import.meta.url).pathname;

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const path = env.HARNESS_CONFIG ? resolve(env.HARNESS_CONFIG) : defaultConfigPath;
  const imported = await import(pathToFileURL(path).href).catch((error: unknown) => {
    throw new ConfigError(`Cannot load the config file ${path}. ${String(error)}`);
  });
  const file = parse(fileConfigSchema, imported.default, `The config file ${path}`);
  const secrets = parse(envSchema, env, "The environment");

  for (const server of file.toolServers) {
    const token = env[server.tokenEnv];
    if (token && token.length < MIN_TOKEN_LENGTH) {
      throw new ConfigError(
        `The token in ${server.tokenEnv} is shorter than ${MIN_TOKEN_LENGTH} characters. The gateway hides each token in the text that eval code gets, so a short token would garble that text.`,
      );
    }
  }

  const model = await resolveModel(file.model, secrets, dirname(path));
  return {
    priceTable: file.priceTable,
    databaseUrl: secrets.DATABASE_URL,
    model,
    sandbox: {
      ...file.sandbox,
      domain: secrets.OPENSANDBOX_DOMAIN,
      apiKey: secrets.OPENSANDBOX_API_KEY,
    },
    limits: file.limits,
    toolServers: file.toolServers,
  };
}

async function resolveModel(
  model: FileOutput["model"],
  env: z.output<typeof envSchema>,
  configDir: string,
): Promise<ModelConfig> {
  if (model.provider === "openrouter") {
    return { provider: "openrouter", name: model.name, apiKey: env.OPENROUTER_API_KEY };
  }
  const scriptPath = resolve(configDir, model.script);
  const text = await readFile(scriptPath, "utf8").catch(() => {
    throw new ConfigError(`Cannot read the script file ${scriptPath}`);
  });
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`The script file ${scriptPath} is not valid JSON. ${String(error)}`);
  }
  const script = parse(scriptSchema, json, `The script file ${scriptPath}`);
  return { provider: "scripted", script };
}
