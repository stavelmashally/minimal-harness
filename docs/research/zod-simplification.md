# Where zod can simplify the code

Date: 2026-12-17. Method: I read all of `src/`, the zod 4.6.7 source in `node_modules`, the zod docs (zod.dev, through Context7) and the source of the MCP client and LangChain packages in `node_modules`. I did not change or run code. The line counts are estimates from a sketch, not from a real change.

Each fact has a label and a source number in brackets. The sources list is at the end.

- **docs**: I read the official zod docs only.
- **read source**: I read the package source in `node_modules`, or the code of this repository.

A codebase fact has the form `src/file.ts:line`. A package fact has a path under `node_modules`. Paths under `node_modules/zod/` resolve to `node_modules/.pnpm/zod@4.6.7/node_modules/zod/`.

## 1. Summary

1. The installed version is zod **4.6.7** [Z1]. `package.json` asks for `^4.6.7`.
2. **zod is already at almost every trust boundary.** The config file and the environment (`src/config.ts:20-90`), the scripted-model script (`src/agent/scripted-model.ts:19-54`), the `sandbox` binding arguments (`src/code-runtime/sandbox-binding.ts:15-36`), the LangChain tool schemas (`src/code-runtime/code-runtime.ts:252`, `src/code-runtime/code-runtime-worker.ts:67`, `src/thread/interruption-guard.ts:186`) and the middleware state (`src/agent/agent.ts:57`) use zod. The hand-written guards that remain are small (2 to 8 lines each) and many of them are not on untrusted input.
3. **The total gain is small: about 25 to 30 lines net**, from about 6,350 lines in `src/`, `examples/` and `scripts/`. Four changes give most of it (section 3). Most other places would get longer with zod (section 4).
4. The best change is not validation. It is to derive the `Config` type from the config schema, so that the TS type is not written twice (`src/config.ts:98-118`).
5. Do **not** replace the MCP argument check with `z.fromJSONSchema()`. It is experimental, it throws on common JSON Schema keywords, and it compiles `pattern` to a `RegExp` too, so the worker thread must stay (section 4.1).
6. A surprise: the issue-path code in `src/tool-gateway/argument-check-worker.ts:20-24` is dead. The MCP adapter returns one issue with no `path` [M1]. You can delete it without zod.

## 2. zod v4 APIs that I checked

| API | Status in 4.6.7 | Use here |
| --- | --- | --- |
| `z.infer` / `z.input` / `z.output` | stable [D1] | Already used (`src/config.ts:81`, `src/config.ts:96`, `src/agent/scripted-model.ts:54`). Use it more for `Config` (3.1). |
| `z.strictObject`, `z.discriminatedUnion` | stable [Z2] lines 531, 554 | Already used (`src/config.ts:45-49`). |
| `.safeParse` | stable [D1] | Already used (`src/config.ts:132`, `src/code-runtime/sandbox-binding.ts:40`). |
| `z.prettifyError` | stable. It takes any Standard Schema `FailureResult`, not only a `ZodError` [Z3] line 224, [Z4] lines 255-267. Output: one `✖ message` line per issue, then `  → at path` [D2]. | `src/code-runtime/sandbox-binding.ts:42-46` (3.3). Not `src/config.ts:122-129` (a test needs the "is not a setting" text). |
| `z.json()` | stable. Output type `util.JSONType`, which is **mutable** [Z2] lines 808-815, [Z5] line 5. | Could replace `JsonValue` (3.4), with a loss of `readonly`. |
| `z.stringbool()` | stable, a codec of string to boolean [Z2] line 798 | Not used. It accepts more than `"true"`, so `OTEL_SDK_DISABLED` would change meaning (4.5). |
| `z.codec` | stable [Z2] line 715. The JSON codec is a copy-paste recipe in the docs, not a built-in [D3]. | Not worth it for one `JSON.parse` (4.4). |
| `.default` / `.catch` | stable [D1] | Already used for defaults. `.catch` hides bad input, so do not use it on config. |
| `z.toJSONSchema` | stable. It throws on `z.date()`, `z.transform()`, `z.custom()` and others unless `unrepresentable: "any"` [D4]. | No current need. The trajectory events have `Date` fields (4.3). |
| `z.fromJSONSchema` | exported [Z6] line 12, but marked **experimental** in the docs and the source [D4][Z7] lines 9-11 | Do not use for MCP schemas (4.1). |
| `z.compile` | exported in 4.6.7 [Z6] line 10, [Z8] lines 36-47 | No hot path needs it. |
| `zod/mini` | stable, a functional API for a smaller browser bundle [D5] | No gain. This is a Node CLI. It would mean a rewrite of each method chain. |

### 2.1 How the other packages take schemas

- **LangChain `tool()`** takes a zod v3 or v4 object schema, or a JSON Schema object [L1] lines 216-227. The harness passes zod schemas. LangChain parses the model's tool arguments with that schema before the function runs, so `evalTool` gets a typed `code` (`src/code-runtime/code-runtime.ts:227-253`).
- **LangChain `createMiddleware`** takes a `stateSchema` [L2] line 271. The harness passes zod (`src/agent/agent.ts:57`).
- **MCP client.** A tool server sends `inputSchema` as JSON Schema. The harness keeps it as JSON (`src/tool-gateway/mcp-tool-gateway.ts:564`) and does three things with it: it renders a TS signature (`src/tool-gateway/tool-signature.ts`), it checks arguments with the MCP adapter `fromJsonSchema` (`src/tool-gateway/argument-check-worker.ts:14`), and it passes it back to `callTool` (`src/tool-gateway/mcp-tool-gateway.ts:339`). `fromJsonSchema` wraps a validator as a Standard Schema [M1] lines 7219-7233. In Node the default validator is Ajv [M2][M3]. The client lists `zod ^4.2.0` as a dependency [M4], but the harness does not need a zod schema from the MCP side.
- **Test MCP server.** `test/helpers/mcp-server.ts:65-155` already defines its tools with zod.

## 3. Candidates that delete lines (ranked)

The rank is net lines deleted, then clarity gain.

### 3.1 Derive `Config` from the schema (`src/config.ts:98-118`)

**Now.** The `Config` interface writes the `sandbox` and `limits` fields by hand (21 lines). The same fields are in `fileConfigSchema` (`src/config.ts:50-62`). A new setting must be added in two places, and the compiler does not catch a mismatch of optional fields.

**zod.**

```ts
type FileOutput = z.output<typeof fileConfigSchema>;
export type Config = Readonly<
  Omit<FileOutput, "model" | "sandbox" | "toolServers"> & {
    databaseUrl: string;
    model: ModelConfig;
    sandbox: Readonly<FileOutput["sandbox"] & { domain: string; apiKey: string }>;
    /** The tool servers. Each one names the variable that holds its token, never the token. */
    toolServers: readonly ToolServerConfig[];
  }
>;
```

`resolveModel` can then take `FileOutput["model"]` (`src/config.ts:172`).

- **LOC:** remove about 21, add about 9. **Net about -12.**
- **Clarity:** high. One source of truth for each setting.
- **Risks:** `limits` is no longer `readonly` at the field level unless you wrap it in `Readonly` too. The `Config` type shows as a mapped type in editor tooltips, not as a flat list. No runtime change.

### 3.2 Delete the dead issue-path code (`src/tool-gateway/argument-check-worker.ts:19-26`)

**Now.** The worker joins `issue.path` and `issue.message` for each issue. But the MCP `fromJsonSchema` returns `{ issues: [{ message: result.errorMessage }] }`, with no `path` [M1] line 7230. The Ajv message already names the place, from `errorsText` [M3] line 7983. So `path` is always `""` and the code always returns `issue.message`.

**Change (no zod needed).**

```ts
return { kind: "invalid", problem: result.issues.map((issue) => issue.message).join("; ") };
```

`z.prettifyError(result)` would also work, since it takes a Standard Schema failure [Z3]. But it adds a zod import to this worker and a `✖` prefix to the text that goes to eval code. The plain join is better.

- **LOC:** remove 8, add 1. **Net about -7.**
- **Clarity:** medium. It removes code that suggests paths exist.
- **Risks:** none now. If a later MCP client release adds paths, the message loses them. A test on the message would show that.

### 3.3 Use `z.prettifyError` in the `sandbox` binding (`src/code-runtime/sandbox-binding.ts:42-47`)

**Now.** `parse` maps each issue to `path: message` and joins with `"; "`. This is a second copy of the formatter in `src/config.ts:122-129`.

**zod.**

```ts
throw new Error(`sandbox.${name} expects ${usage}.\n${z.prettifyError(result.error)}`);
```

- **LOC:** remove 6, add 1. **Net about -5.**
- **Clarity:** medium.
- **Risks:** the text that the model sees changes from one line to several lines with `✖` and `→ at path` [D2]. The tests match parts with a regex (`test/sandbox-binding.test.ts:213-222`), so they still pass. Check that the model still reads the error well. Do not do the same in `src/config.ts`: its formatter turns `unrecognized_keys` into "`x` is not a setting", and `test/start-checks.test.ts:153` needs that text.

### 3.4 `JsonValue` from `z.json()` (`src/tool-gateway/tool-gateway.ts:7-13`)

**Now.** A recursive `JsonValue` type in 7 lines.

**zod.** `export type JsonValue = z.output<ReturnType<typeof z.json>>;` (or `z.core.util.JSONType`).

- **LOC: net about -6.**
- **Clarity:** low. The file says it is a narrow interface with no outside types (`src/tool-gateway/tool-gateway.ts:1-5`). A zod type in it goes against that intent.
- **Risks:** `JSONType` is mutable [Z5] line 5, and the current type is `readonly`. Code that writes into a `JsonValue` would compile. **I do not recommend this one.** It is here for honesty about the count.

### 3.5 Telemetry environment (`src/telemetry.ts:121-148`)

**Now.** 28 lines read the OTel variables. A signal-specific variable wins over the general one, and an empty string counts as not set (`||`).

**zod.** A `z.enum(["http/protobuf", "http/json"])` with a custom `error` for each of the two settings, and `.default(...)`. The fallback from the signal variable to the general one, and the empty-string rule, still need code, so the gain is small.

- **LOC: net 0 to -3.**
- **Clarity:** low.
- **Risks:** the two error texts must stay the same (they name the variable and the value). `z.stringbool()` for `OTEL_SDK_DISABLED` would accept `"1"`, `"yes"` and others [Z2] line 798, which changes behavior.

## 4. Places where zod does not help

### 4.1 The MCP argument check (`src/tool-gateway/argument-check.ts`, `src/tool-gateway/argument-check-worker.ts`)

It is tempting to use `z.fromJSONSchema(inputSchema)` in place of the MCP adapter. Do not:

- It is experimental, and its behavior can change [D4][Z7] lines 9-11.
- It throws on `not`, `if`/`then`/`else`, `unevaluatedItems`, `unevaluatedProperties`, `dependentSchemas` and `dependentRequired` [Z9] lines 361-373. The worker turns a throw into `uncheckable` (`src/tool-gateway/argument-check-worker.ts:29-31`), and the gateway then refuses the call (`src/tool-gateway/mcp-tool-gateway.ts:395-399`). Tools that work now with Ajv would stop.
- It compiles `pattern` with `new RegExp` [Z9] line 546. A backtracking pattern can still hang, so the worker thread and its time limit must stay (`src/tool-gateway/argument-check.ts:3-8`).
- LOC change: about 0.

### 4.2 The worker message protocols (`src/code-runtime/code-runtime-protocol.ts`, `src/tool-gateway/argument-check.ts:12-28`)

The messages go between threads that the harness starts with its own code. The untrusted parts are already strings (`argsJson`, `json`) or opaque values. A zod schema for `ToWorker`, `FromWorker` and `CheckReply` would add about 25 lines, a parse on each message, and no new safety. Keep the TS types.

### 4.3 Trajectory events and ATIF (`src/trajectory/events.ts`, `src/trajectory/atif.ts`)

The event types are written **once**, as TS types. There is no hand-written validator to delete. `readEvents` casts the rows (`src/trajectory/store.ts:25`).

- Zod schemas with `z.infer` in place of the types: about +10 lines.
- A parse on read, to catch old rows of a changed `trajectory-v1`: about +5 lines more, and a cost for each event on export.
- `z.toJSONSchema` to publish the event format: `started_at` and `ended_at` are `Date`, which throws by default [D4]. You need a codec or an `unrepresentable` handler.
- An ATIF schema would be a large new file (`src/trajectory/atif.ts:102-153` builds the document by hand).

This is a feature (a checked public format), not a simplification. Do it only if export must reject bad data.

### 4.4 JSON parse plus schema (`src/config.ts:183-189`)

The `JSON.parse` in `try`/`catch` is 6 lines. The zod JSON codec is a 16-line recipe that you copy into the project [D3]. Net about +10. Keep the `try`/`catch`.

### 4.5 Small guards

| Place | Now | With zod | Net |
| --- | --- | --- | --- |
| `src/code-runtime/tools-binding.ts:10-15` | `Array.isArray` and two `typeof` checks, one usage error | A union of a string and a tuple, a `null` to `undefined` transform, then `safeParse` and the same usage error | +1 |
| `src/thread/interruption-guard.ts:208-211` | `typeof threadId !== "string"` | `z.string().safeParse` | 0 |
| `src/thread/runner.ts:42-47` | casts on a LangGraph update | `z.object({ messages: z.array(z.unknown()) })` | +1 |
| `src/agent/scripted-model.ts:82-85` | reads `name` or `function.name` | a union of two object schemas | +2 |
| `src/trajectory/callback.ts:57`, `src/telemetry.ts:531-540` | `typeof` checks on provider metadata | an object schema with optional strings | +1 each |
| `src/trajectory/cost.ts:4-21` | `RawUsage` type and `usageOf` with `?? 0` | an object schema with `.default(0)` and a transform | about 0 |
| `src/trajectory/metadata.ts:9-16` | `JSON.parse` of `package.json`, type `any` | `z.object({ version: z.string(), dependencies: z.record(z.string(), z.string()) }).parse(...)` | +2, but removes an `any` |
| `src/cli.ts:29-61` | `parseArgs` and rules between the options | a discriminated union of commands | more lines. The rules are between fields, so they need `.refine` |
| `src/code-runtime/code-runtime.ts:53-76` | binding-tree walk, name checks | none. It checks functions, not data | n/a |
| `src/tool-gateway/tool-signature.ts` | renders JSON Schema as a TS type, with limits for untrusted input | none. zod has no JSON-Schema-to-TS-text function | n/a |
| `src/code-runtime/eval-output.ts`, `src/trajectory/content.ts` | walks of any value to render or redact | none. These are not shape checks | n/a |

The `metadata.ts` change is the only one in this table that I would make, for type safety and not for line count.

## 5. Ranking and total

| Rank | Candidate | Net LOC | Clarity gain | Make it? |
| --- | --- | --- | --- | --- |
| 1 | 3.1 `Config` from the schema | about -12 | high | yes |
| 2 | 3.2 dead issue-path code (no zod) | about -7 | medium | yes |
| 3 | 3.3 `z.prettifyError` in `sandbox` binding | about -5 | medium | yes, if the multi-line text reads well for the model |
| 4 | 3.4 `JsonValue` from `z.json()` | about -6 | low or negative | no |
| 5 | 3.5 telemetry environment | 0 to -3 | low | no |
| — | `metadata.ts` manifest schema | +2 | medium (no `any`) | optional |

**Total.** The three recommended changes delete about **24 lines net**. With all five, about **30 lines**. Section 4 shows that a wider use of zod would add lines, not remove them. The code already uses zod at the boundaries where it pays.

## 6. Not verified

- I did not compile the sketches. The `Config` type in 3.1 can need small changes for `exactOptionalPropertyTypes` or for `readonly` on nested fields.
- I did not measure the cost of `z.prettifyError` or of a parse on each trajectory event. Both are off the hot path, so I expect no effect.
- I did not test how the model reacts to the multi-line error text in 3.3.

## Sources

zod docs (**docs**, through Context7 from zod.dev):

- [D1] https://zod.dev/api (schemas, `.safeParse`, `.default`, `.catch`, `z.infer`)
- [D2] https://zod.dev/error-formatting (`z.prettifyError`, `z.flattenError`)
- [D3] https://zod.dev/codecs (`z.codec`, the `jsonCodec` recipe)
- [D4] https://zod.dev/json-schema (`z.toJSONSchema`, unrepresentable types, `z.fromJSONSchema` is experimental)
- [D5] https://zod.dev/packages/mini

zod source (**read source**):

- [Z1] `node_modules/zod/package.json` (`"version": "4.6.7"`)
- [Z2] `node_modules/zod/v4/classic/schemas.d.ts` lines 531, 554, 715, 798, 808-815
- [Z3] `node_modules/zod/v4/core/errors.d.ts` line 224 (`prettifyError(error: StandardSchemaV1.FailureResult)`)
- [Z4] `node_modules/zod/v4/core/errors.js` lines 255-267
- [Z5] `node_modules/zod/v4/core/util.d.ts` line 5 (`JSONType`)
- [Z6] `node_modules/zod/v4/classic/external.d.ts` lines 10-12
- [Z7] `node_modules/zod/v4/classic/from-json-schema.d.ts` lines 9-11
- [Z8] `node_modules/zod/v4/core/compile.d.ts` lines 36-47
- [Z9] `node_modules/zod/v4/classic/from-json-schema.js` lines 361-373 and 546

Other packages (**read source**):

- [L1] `node_modules/@langchain/core/dist/tools/index.d.ts` lines 216-227 (`@langchain/core` 1.5.2)
- [L2] `node_modules/langchain/dist/agents/middleware/types.d.ts` line 271 (`langchain` 1.6.10)
- [M1] `node_modules/@modelcontextprotocol/client/dist/src-CeKsbNLO.mjs` lines 7219-7233 (`@modelcontextprotocol/client` 2.4.0)
- [M2] `node_modules/@modelcontextprotocol/client/dist/index.mjs` lines 1869-1871 and `dist/shimsNode.mjs` line 1 (default validator is Ajv)
- [M3] `node_modules/@modelcontextprotocol/client/dist/ajvProvider-BIwGVY6G.mjs` lines 7979-7983
- [M4] `node_modules/@modelcontextprotocol/client/package.json` (dependencies)
