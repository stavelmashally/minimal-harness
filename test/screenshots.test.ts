import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import pg from "pg";
import { screenshotMiddleware, screenshotRefs, systemPrompt } from "../src/agent/index.ts";
import { WorkspaceFileError } from "../src/sandbox/index.ts";
import { runCli } from "./helpers/cli.ts";
import { destroyTrackedSandboxes, serviceEnv } from "./helpers/services.ts";
import { exported } from "./helpers/trajectory.ts";

afterEach(destroyTrackedSandboxes);

const shot = (n: number) => `/workspace/.desktop/shot-${n}.png`;

/** An execute call and its result, as the conversation holds them. */
const step = (id: string, output: string): BaseMessage[] => [
  new AIMessage({
    content: "",
    tool_calls: [{ id, name: "execute", args: {}, type: "tool_call" }],
  }),
  new ToolMessage({ content: output, tool_call_id: id }),
];
const result = (n: number) => `Done: click.\n[[screenshot ${shot(n)}]]\nScreen: 1280x800 pixels.`;

describe("screenshotRefs", () => {
  test("reads the markers of tool results, oldest first, and ignores other text", () => {
    const refs = screenshotRefs([
      new HumanMessage(`[[screenshot ${shot(9)}]]`),
      ...step("a", result(1)),
      ...step("b", "[[screenshot /etc/passwd]]\n[[screenshot /workspace/.desktop/../x.png]]"),
      ...step("c", `${result(2)}\n${result(1)}`),
    ]);
    assert.deepEqual(refs, [
      { path: shot(1), toolCallId: "a" },
      { path: shot(2), toolCallId: "c" },
    ]);
  });
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** Run the middleware on a request, and return the messages that the model gets. */
async function request(
  messages: BaseMessage[],
  limit: number,
  files: Record<string, Uint8Array | undefined>,
): Promise<BaseMessage[]> {
  const middleware = screenshotMiddleware(
    {
      async readWorkspaceBytes(path: string) {
        const bytes = files[path];
        if (!bytes) throw new WorkspaceFileError("not_found", `${path} does not exist.`);
        return { realPath: path, bytes };
      },
    },
    limit,
  );
  let seen: BaseMessage[] = [];
  // The test calls the hook with the parts of the request that the hook reads.
  await middleware.wrapModelCall!(
    { messages } as never,
    (async (r: { messages: BaseMessage[] }) => {
      seen = r.messages;
      return new AIMessage("ok");
    }) as never,
  );
  return seen;
}

const kinds = (messages: BaseMessage[]) =>
  messages.map((message) =>
    Array.isArray(message.content)
      ? message.content.map((block) => block.type).join("+")
      : message.text.slice(0, 40),
  );

describe("the screenshot middleware", () => {
  const conversation = [
    new HumanMessage("task"),
    ...step("a", result(1)),
    ...step("b", result(2)),
    ...step("c", result(3)),
  ];
  const files = { [shot(1)]: PNG, [shot(2)]: PNG, [shot(3)]: PNG };

  test("shows the latest screenshots as images right after their tool results", async () => {
    const sent = await request(conversation, 2, files);
    assert.deepEqual(kinds(sent), [
      "task",
      "",
      result(1).slice(0, 40),
      "",
      result(2).slice(0, 40),
      "text+image_url",
      "",
      result(3).slice(0, 40),
      "text+image_url",
    ]);
    const image = (sent[8] as HumanMessage).content as { image_url?: { url: string } }[];
    assert.equal(
      image[1]?.image_url?.url,
      `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
    );
    assert.match((sent[5] as HumanMessage).text, new RegExp(`Screenshot ${shot(2)}:`));
    // The state is not changed.
    assert.equal(conversation.length, 7);
  });

  test("a file that is gone becomes a line of text, and a result with no refs is sent as it is", async () => {
    const sent = await request(conversation, 3, { [shot(2)]: PNG, [shot(3)]: PNG });
    assert.equal((sent[3] as HumanMessage).text, `Screenshot ${shot(1)} is no longer available.`);
    assert.equal(sent.length, 10);
    const plain = [new HumanMessage("task"), ...step("a", "ls output")];
    assert.deepEqual(await request(plain, 3, {}), plain);
  });

  test("a group of parallel tool results gets its images after the whole group", async () => {
    const parallel = [
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "p", name: "execute", args: {}, type: "tool_call" },
          { id: "q", name: "execute", args: {}, type: "tool_call" },
        ],
      }),
      new ToolMessage({ content: result(1), tool_call_id: "p" }),
      new ToolMessage({ content: result(2), tool_call_id: "q" }),
    ];
    const sent = await request(parallel, 3, files);
    assert.deepEqual(
      sent.map((message) => message.type),
      ["ai", "tool", "tool", "human", "human"],
    );
  });
});

test("the system prompt names desktop only when desktop is on", () => {
  assert.doesNotMatch(systemPrompt({ yieldSeconds: 30 }, []), /desktop/);
  assert.match(
    systemPrompt({ yieldSeconds: 30, desktop: { maxScreenshots: 3 } }, []),
    /desktop screenshot/,
  );
});

const hasAioImage = (() => {
  try {
    return execFileSync(
      "docker",
      [
        "image",
        "inspect",
        "--format",
        "{{json .Config.Entrypoint}}",
        "minimal-harness-sandbox:latest",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).includes("/opt/gem/run.sh");
  } catch {
    return false;
  }
})();

describe(
  "a run with the scripted model",
  { skip: !hasAioImage && "the AIO image is absent" },
  () => {
    test("the model request holds the latest image, and the checkpoint and the trajectory hold none", async () => {
      const click = (x: number) => ({
        toolCalls: [{ name: "execute", args: { command: `desktop click ${x} 400` } }],
      });
      const run = await runCli(["run", "look at the screen"], {
        desktop: { maxScreenshots: 1 },
        // The request of the second call holds the first screenshot only. The request of the
        // third call holds the second screenshot only, so the first is text again.
        script: [
          { ...click(100), expectImages: 0 },
          { ...click(200), expectImages: 1 },
          {
            text: "I looked at the screen.",
            expectImages: 1,
            expectSystem: ["desktop screenshot"],
          },
        ],
        yieldSeconds: 30,
      });
      assert.equal(run.exitCode, 0, run.stderr + run.stdout);

      const pool = new pg.Pool({ connectionString: serviceEnv.DATABASE_URL });
      try {
        const threadId = run.threadId!;
        const { rows } = await pool.query<{ where_: string; marker: boolean; png: boolean }>(
          `select 'checkpoints' as where_,
                position('[[screenshot' in checkpoint::text) > 0 as marker,
                position('iVBORw0KGgo' in checkpoint::text) > 0 as png
           from checkpoints where thread_id = $1
         union all
         select 'checkpoint_blobs',
                position('[[screenshot'::bytea in blob) > 0,
                position('iVBORw0KGgo'::bytea in blob) > 0
           from checkpoint_blobs where thread_id = $1 and blob is not null
         union all
         select 'checkpoint_writes',
                position('[[screenshot'::bytea in blob) > 0,
                position('iVBORw0KGgo'::bytea in blob) > 0
           from checkpoint_writes where thread_id = $1
`,
          [threadId],
        );
        assert.ok(
          rows.some((row) => row.where_.startsWith("checkpoint") && row.marker),
          "the state holds the marker text",
        );
        assert.deepEqual(
          rows.filter((row) => row.png).map((row) => row.where_),
          [],
          "no image bytes in the state",
        );
      } finally {
        await pool.end();
      }

      const { events, read } = await exported(run.threadId!);
      const text =
        events.map((event) => JSON.stringify(event)).join("\n") + read("trajectory.json");
      assert.doesNotMatch(text, /iVBORw0KGgo/);
      assert.match(text, /\[\[screenshot \/workspace\/\.desktop\/shot-1\.png\]\]/);
      assert.match(text, /\[image not recorded\]/);
    });
  },
);
