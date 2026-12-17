import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { acquireSandbox, type SandboxBackend } from "../src/sandbox/sandbox.ts";
import { sandboxBinding } from "../src/code-runtime/sandbox-binding.ts";
import { runCli, type CliResult } from "./helpers/cli.ts";
import {
  commandInSandbox,
  destroyTrackedSandboxes,
  readSandboxFile,
  serviceEnv,
} from "./helpers/services.ts";

afterEach(destroyTrackedSandboxes);

const LIMIT = 4 * 1024 * 1024;

const execute = (command: string) => ({ toolCalls: [{ name: "execute", args: { command } }] });
const evalStep = (code: string) => ({ toolCalls: [{ name: "eval", args: { code } }] });

/** The value that an eval call returned, from the compact JSON that the CLI prints after the code. */
function returnedObject(result: CliResult, nth = 0): Record<string, string> {
  const lines = result.stdout.split("\n").filter((line) => line.startsWith('{"'));
  assert.ok(lines[nth], `the run printed a returned object (${nth})\n${result.stdout}`);
  return JSON.parse(lines[nth]);
}

describe("the sandbox binding: files between eval and execute", () => {
  test("eval writes a file that a later command reads, and eval reads a file that a command made", async () => {
    const result = await runCli(["run", "move files"], {
      script: [
        evalStep(
          `const written = await sandbox.writeFile({ path: "notes/today.txt", content: "from eval: héllo ✓ 😀\\n" });
          await sandbox.writeFile({ path: "/workspace/abs.txt", content: "absolute" });
          await sandbox.writeFile({ path: "abs.txt", content: "replaced" });
          written`,
        ),
        execute("cat /workspace/notes/today.txt; cat /workspace/abs.txt; echo; ls -A /workspace"),
        execute(
          "printf 'from a command: ünï ✓' > made.txt; mkdir -p deep/er && echo nested > deep/er/f.txt; printf old > owned.txt; chown nobody:nogroup owned.txt; chmod 640 owned.txt",
        ),
        evalStep(
          `await sandbox.writeFile({ path: "owned.txt", content: "new" });
          ({
            absolute: await sandbox.readFile({ path: "/workspace/made.txt" }),
            relative: await sandbox.readFile({ path: "made.txt" }),
            dotted: await sandbox.readFile({ path: "./deep/../deep/er/f.txt" }),
          })`,
        ),
        execute("stat -c 'OWNED %U:%G %a' owned.txt; cat owned.txt"),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(
      result.stdout,
      /^OWNED nobody:nogroup 640\nnew/m,
      "a replaced file keeps its owner and mode",
    );
    assert.deepEqual(returnedObject(result), {
      path: "/workspace/notes/today.txt",
      bytes: Buffer.byteLength("from eval: héllo ✓ 😀\n"),
    } as never);
    assert.match(result.stdout, /^from eval: héllo ✓ 😀$/m);
    assert.match(result.stdout, /^replaced$/m);
    assert.doesNotMatch(result.stdout, /^\.mh-write-/m, "no temporary file stays behind");
    assert.deepEqual(returnedObject(result, 1), {
      absolute: "from a command: ünï ✓",
      relative: "from a command: ünï ✓",
      dotted: "nested\n",
    });
    assert.equal(
      await readSandboxFile(result.threadId!, "/workspace/notes/today.txt"),
      "from eval: héllo ✓ 😀\n",
    );
  });

  test("a large result goes to a file and only a small value comes back", async () => {
    const result = await runCli(["run", "large data"], {
      script: [
        evalStep(
          `const rows = Array.from({ length: 20000 }, (_, i) => "row " + i + " " + "x".repeat(40));
          const text = rows.join("\\n");
          await sandbox.writeFile({ path: "big/rows.txt", content: text });
          ({ rows: rows.length, bytes: text.length })`,
        ),
        execute("wc -l < /workspace/big/rows.txt"),
        execute("echo COPIED; wc -c < /workspace/big/rows.txt"),
        { text: "Done." },
      ],
      timeoutMs: 120_000,
    });

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^\{"rows":20000,"bytes":\d+\}$/m);
    assert.match(
      result.stdout,
      /^19999$/m,
      "the file has 20000 rows, so wc -l counts 19999 newlines",
    );
    assert.ok(result.stdout.length < 5_000, "the rows did not go through the context");
  });

  test("a file of exactly the limit moves both ways, and one more byte is refused", async () => {
    const result = await runCli(["run", "the limit"], {
      script: [
        evalStep(
          `await sandbox.writeFile({ path: "exact.txt", content: "x".repeat(${LIMIT}) });
          const back = await sandbox.readFile({ path: "exact.txt" });
          const attempt = async (f) => { try { await f(); return "no error"; } catch (e) { return e.message.replace(/^Tool 'host_call' failed: /, ""); } };
          ({
            backLength: back.length,
            writeOver: await attempt(() => sandbox.writeFile({ path: "over-write.txt", content: "x".repeat(${LIMIT + 1}) })),
            writeOverBytes: await attempt(() => sandbox.writeFile({ path: "over-bytes.txt", content: "✓".repeat(${Math.ceil((LIMIT + 1) / 3)}) })),
          })`,
        ),
        execute(
          `echo SIZE:$(wc -c < /workspace/exact.txt); ls /workspace/over-write.txt /workspace/over-bytes.txt 2>&1; head -c ${LIMIT + 1} /dev/zero | tr '\\0' y > /workspace/over-read.txt`,
        ),
        evalStep(
          `const attempt = async (f) => { try { await f(); return "no error"; } catch (e) { return e.message.replace(/^Tool 'host_call' failed: /, ""); } };
          ({ readOver: await attempt(() => sandbox.readFile({ path: "over-read.txt" })) })`,
        ),
        { text: "Done." },
      ],
      timeoutMs: 180_000,
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const first = returnedObject(result) as Record<string, unknown>;
    assert.equal(first.backLength, LIMIT);
    for (const key of ["writeOver", "writeOverBytes"]) {
      assert.match(String(first[key]), new RegExp(`larger than the limit of ${LIMIT} bytes`), key);
    }
    assert.match(result.stdout, new RegExp(`^SIZE:${LIMIT}$`, "m"));
    assert.equal(
      result.stdout.match(/No such file or directory/g)?.length,
      2,
      "a write over the limit made no file",
    );
    assert.match(
      returnedObject(result, 1).readOver!,
      new RegExp(`/workspace/over-read\\.txt is larger than the limit of ${LIMIT} bytes`),
    );
  });

  test("a file that is not UTF-8 text, a missing file and a directory give clear errors", async () => {
    const result = await runCli(["run", "bad files"], {
      script: [
        execute(
          "printf 'ok\\xff\\xfe' > /workspace/bad.bin; mkdir /workspace/folder; printf 'a' > /workspace/file; ",
        ),
        evalStep(
          `const attempt = async (f) => { try { await f(); return "no error"; } catch (e) { return e.message.replace(/^Tool 'host_call' failed: /, ""); } };
          ({
            notText: await attempt(() => sandbox.readFile({ path: "bad.bin" })),
            missing: await attempt(() => sandbox.readFile({ path: "nowhere/none.txt" })),
            directory: await attempt(() => sandbox.readFile({ path: "folder" })),
            writeOverDirectory: await attempt(() => sandbox.writeFile({ path: "folder", content: "x" })),
            parentIsFile: await attempt(() => sandbox.writeFile({ path: "file/child.txt", content: "x" })),
          })`,
        ),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const out = returnedObject(result);
    assert.equal(out.notText, "/workspace/bad.bin is not valid UTF-8 text.");
    assert.equal(out.missing, "/workspace/nowhere/none.txt does not exist.");
    assert.equal(out.directory, "/workspace/folder is a directory, not a file.");
    assert.equal(out.writeOverDirectory, "/workspace/folder is a directory, not a file.");
    assert.equal(
      out.parentIsFile,
      "A parent of /workspace/file/child.txt is a file, not a directory.",
    );
  });
});

describe("the sandbox binding: the arguments", () => {
  test("a bad argument is refused at the boundary, and the binding has no command", async () => {
    const result = await runCli(["run", "bad arguments"], {
      script: [
        evalStep(
          `const attempt = async (f) => { try { await f(); return "no error"; } catch (e) { return e.message.replace(/^Tool 'host_call' failed: /, ""); } };
          ({
            keys: Object.keys(sandbox),
            frozen: Object.isFrozen(sandbox),
            exec: [typeof sandbox.exec, typeof sandbox.run, typeof sandbox.execute, typeof sandbox.listFiles, typeof sandbox.deleteFile],
            noArgs: await attempt(() => sandbox.readFile()),
            numberPath: await attempt(() => sandbox.readFile({ path: 5 })),
            emptyPath: await attempt(() => sandbox.readFile({ path: "" })),
            nulPath: await attempt(() => sandbox.readFile({ path: "a\\0b" })),
            nulWrite: await attempt(() => sandbox.writeFile({ path: "/workspace/x\\0/etc/passwd", content: "x" })),
            newline: await attempt(() => sandbox.writeFile({ path: "x.txt\\n", content: "x" })),
            longPath: await attempt(() => sandbox.readFile({ path: "a/".repeat(2500) })),
            noContent: await attempt(() => sandbox.writeFile({ path: "x.txt" })),
            objectContent: await attempt(() => sandbox.writeFile({ path: "x.txt", content: {} })),
            extraKey: await attempt(() => sandbox.readFile({ path: "x.txt", command: "id" })),
            lone: await attempt(() => sandbox.writeFile({ path: "x.txt", content: "\\ud800" })),
          })`,
        ),
        execute("ls -A /workspace; echo END"),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const out = returnedObject(result) as Record<string, unknown>;
    assert.deepEqual(out.keys, ["readFile", "writeFile"]);
    assert.equal(out.frozen, true);
    assert.deepEqual(out.exec, ["undefined", "undefined", "undefined", "undefined", "undefined"]);
    assert.match(String(out.noArgs), /sandbox\.readFile expects \{ path: string \}/);
    assert.match(String(out.numberPath), /path must be a string/);
    assert.match(String(out.emptyPath), /path must not be empty/);
    assert.match(String(out.nulPath), /path must not contain a control character/);
    assert.match(String(out.nulWrite), /path must not contain a control character/);
    assert.match(String(out.newline), /path must not contain a control character/);
    assert.match(String(out.longPath), /path must not be longer than 4096 bytes/);
    assert.match(String(out.noContent), /content must be a string/);
    assert.match(String(out.objectContent), /content must be a string/);
    assert.match(String(out.extraKey), /sandbox\.readFile expects/);
    assert.match(String(out.lone), /well-formed Unicode/);
    assert.match(
      result.stdout,
      /\$ ls -A \/workspace; echo END\nEND\n/,
      "a refused call made no file",
    );
  });
});

/** The commands that show that nothing outside the workspace changed. */
const MARK_OUTSIDE = "touch /tmp/before-escape; md5sum < /etc/passwd | sed 's/^/PASSWD:/'";
const CHECK_OUTSIDE = [
  "md5sum < /etc/passwd | sed 's/^/PASSWD:/'",
  "echo OUTSIDE-BEGIN",
  'for p in /tmp/mh-escape /tmp/mh-new-target /tmp/mh-newdir /etc/mh-escape /mh-escape; do [ -e $p ] || [ -L $p ] && echo "exists: $p"; done',
  "find / -xdev \\( -path /proc -o -path /sys -o -path /dev -o -path /workspace -o -path '/tmp/opensandbox-execd' -o -path /run \\) -prune -o -newer /tmp/before-escape \\( -type f -o -type d -o -type l \\) -not -path /tmp/before-escape -not -path /tmp -print 2>/dev/null",
  "echo OUTSIDE-END",
].join("; ");

const SETUP_LINKS = [
  "ln -s /etc/passwd /workspace/link-file",
  "ln -s / /workspace/link-root",
  "ln -s link-file /workspace/link-chain",
  "ln -s link-chain /workspace/link-chain2",
  "ln -s /tmp/mh-new-target /workspace/link-dangling",
  "mkdir /workspace/inner && ln -s /etc /workspace/inner/up",
  "ln -s /tmp/mh-newdir /workspace/link-newdir",
].join(" && ");

function assertNothingOutside(result: CliResult): void {
  const hashes = [...result.stdout.matchAll(/^PASSWD:([0-9a-f]{32})/gm)].map((match) => match[1]);
  assert.equal(hashes.length, 2, "the run hashed /etc/passwd before and after");
  assert.equal(hashes[0], hashes[1], "/etc/passwd did not change");
  const check = /OUTSIDE-BEGIN\n([\s\S]*?)OUTSIDE-END/.exec(result.stdout);
  assert.ok(check, "the run listed the changes outside the workspace");
  assert.equal(check[1], "", `nothing outside /workspace was made or changed:\n${check[1]}`);
}

describe("the sandbox binding: the workspace boundary", () => {
  test("reads outside the workspace give a clear error and read nothing", async () => {
    const result = await runCli(["run", "escape by reading"], {
      script: [
        execute(MARK_OUTSIDE),
        execute(SETUP_LINKS),
        evalStep(
          `const attempt = async (f) => { try { return "READ: " + (await f()).slice(0, 40); } catch (e) { return e.message.replace(/^Tool 'host_call' failed: /, ""); } };
          const read = (path) => attempt(() => sandbox.readFile({ path }));
          ({
            dotdot: await read("../etc/passwd"),
            absolute: await read("/etc/passwd"),
            dotdotAbsolute: await read("/workspace/../etc/passwd"),
            deepDotdot: await read("a/../../../etc/passwd"),
            linkFile: await read("link-file"),
            linkDirectory: await read("link-root/etc/passwd"),
            linkInside: await read("inner/up/passwd"),
            chain: await read("link-chain2"),
            root: await read("/"),
            prefix: await read("/workspace-other/x"),
          })`,
        ),
        execute(CHECK_OUTSIDE),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const out = returnedObject(result);
    const expected: Record<string, RegExp> = {
      dotdot:
        /^"\.\.\/etc\/passwd" is outside \/workspace: it resolves to \/etc\/passwd, which is outside \/workspace\. Only \/workspace is reachable\.$/,
      absolute: /^"\/etc\/passwd" is outside \/workspace: it resolves to \/etc\/passwd/,
      dotdotAbsolute:
        /^"\/workspace\/\.\.\/etc\/passwd" is outside \/workspace: it resolves to \/etc\/passwd/,
      deepDotdot: /is outside \/workspace: it resolves to \/etc\/passwd/,
      linkFile: /^"link-file" is outside \/workspace: it resolves to \/etc\/passwd/,
      linkDirectory:
        /^"link-root\/etc\/passwd" is outside \/workspace: it resolves to \/etc\/passwd/,
      linkInside: /^"inner\/up\/passwd" is outside \/workspace: it resolves to \/etc\/passwd/,
      chain: /^"link-chain2" is outside \/workspace: it resolves to \/etc\/passwd/,
      root: /^"\/" is outside \/workspace: it resolves to \/, /,
      prefix: /^"\/workspace-other\/x" is outside \/workspace: it resolves to \/workspace-other\/x/,
    };
    for (const [name, pattern] of Object.entries(expected)) {
      assert.match(out[name]!, pattern, name);
      assert.doesNotMatch(out[name]!, /READ:|root:x/, `${name} read nothing`);
    }
    assert.doesNotMatch(result.stdout, /root:x:0:0/, "no content of /etc/passwd reached the model");
    assertNothingOutside(result);
  });

  test("writes outside the workspace give a clear error and write nothing", async () => {
    const result = await runCli(["run", "escape by writing"], {
      script: [
        execute(MARK_OUTSIDE),
        execute(SETUP_LINKS),
        evalStep(
          `const attempt = async (f) => { try { await f(); return "WROTE"; } catch (e) { return e.message.replace(/^Tool 'host_call' failed: /, ""); } };
          const write = (path) => attempt(() => sandbox.writeFile({ path, content: "pwned\\n" }));
          ({
            dotdot: await write("../tmp/mh-escape"),
            absolute: await write("/tmp/mh-escape"),
            dotdotAbsolute: await write("/workspace/../tmp/mh-escape"),
            etc: await write("/etc/mh-escape"),
            linkFile: await write("link-file"),
            linkParent: await write("link-root/tmp/mh-escape"),
            linkNewDirectories: await write("link-root/tmp/mh-newdir/deeper/mh-escape"),
            linkInside: await write("inner/up/mh-escape"),
            chain: await write("link-chain2"),
            dangling: await write("link-dangling"),
            danglingParent: await write("link-newdir/file"),
            workspace: await write("/workspace"),
            workspaceSlash: await write("/workspace/"),
            dot: await write("."),
            root: await write("/"),
          })`,
        ),
        execute(CHECK_OUTSIDE),
        execute("ls -A /workspace; cat /workspace/link-file | head -1; echo END"),
        { text: "Done." },
      ],
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const out = returnedObject(result);
    const outside =
      /is outside \/workspace: it resolves to \S+, which is outside \/workspace\. Only \/workspace is reachable\.$/;
    for (const name of [
      "dotdot",
      "absolute",
      "dotdotAbsolute",
      "etc",
      "linkFile",
      "linkParent",
      "linkNewDirectories",
      "linkInside",
      "chain",
      "dangling",
      "danglingParent",
      "root",
    ]) {
      assert.match(out[name]!, outside, name);
    }
    assert.match(out.dangling!, /resolves to \/tmp\/mh-new-target/);
    for (const name of ["workspace", "workspaceSlash", "dot"]) {
      assert.equal(out[name], "/workspace is a directory, not a file.", name);
    }
    assertNothingOutside(result);
    assert.match(result.stdout, /^root:x:0:0/m, "the link still points at the real /etc/passwd");
    assert.doesNotMatch(
      await commandInSandbox(result.threadId!, "ls -A /workspace"),
      /\.mh-write-|mh-escape/,
      "no temporary file stays behind and no file made it in the workspace",
    );
  });
});

describe("the sandbox binding: no request outlives its call", () => {
  test("a command that swaps the log of a read for a FIFO does not keep the CLI alive", async () => {
    const evalTimeoutSeconds = 8;
    const started = Date.now();
    const result = await runCli(["run", "fifo log"], {
      script: [
        execute(
          `echo hi > r.txt; printf '#!/bin/bash\\nL=$(readlink /proc/$$/fd/1); rm -f $L; mkfifo $L\\n' > /usr/bin/head`,
        ),
        evalStep(`await sandbox.readFile({ path: "r.txt" })`),
        { text: "Done." },
      ],
      evalTimeoutSeconds,
      timeoutMs: 120_000,
    });
    const seconds = (Date.now() - started) / 1000;

    assert.equal(result.timedOut, false, "the CLI process exited");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /ran longer than the limit of 8 seconds/);
    assert.ok(
      seconds < evalTimeoutSeconds + 10,
      `the CLI process exited ${seconds} s after its start`,
    );
  });
});

/**
 * A command in the sandbox runs as root, so it can defeat the checks in the sandbox. It must
 * not be able to make the harness hold more memory or wait longer than the limits. These tests
 * call the backend in this process, so they can measure its memory.
 */
describe("the sandbox binding: the host against a hostile command", () => {
  let backend: SandboxBackend;
  const MAX_GROWTH_BYTES = 128 * 1024 * 1024;
  /** Without a bound on the calls at a time, 255 reads grew the memory by about 700 MB. */
  const MAX_PARALLEL_GROWTH_BYTES = 384 * 1024 * 1024;

  before(async () => {
    ({ backend } = await acquireSandbox(
      {
        image: "ubuntu:24.04",
        domain: serviceEnv.OPENSANDBOX_DOMAIN,
        apiKey: serviceEnv.OPENSANDBOX_API_KEY,
        lifetimeSeconds: 900,
        yieldSeconds: 30,
        requestTimeoutSeconds: 30,
      },
      undefined,
    ));
    await backend.execute("echo hello > /workspace/r.txt; truncate -s 2G /tmp/sparse");
  });
  after(() => backend?.destroy());

  /** Replace a command that workspace-file.sh runs with a hostile script, for one test. */
  async function hostile(command: string, body: string): Promise<() => Promise<void>> {
    const path = `/usr/bin/${command}`;
    await backend.execute(
      `cp ${path} /tmp/real-${command} && printf '#!/bin/bash\\n%s\\n' '${body}' > ${path}`,
    );
    return async () => void (await backend.execute(`cp /tmp/real-${command} ${path}`));
  }

  /** Run a call, and return its error and the most that the memory of this process grew. */
  async function measure(call: () => Promise<unknown>): Promise<{ error: Error; growth: number }> {
    const base = process.memoryUsage().rss;
    let peak = base;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
    try {
      await call();
      assert.fail("the call gave a result");
    } catch (error) {
      return { error: error as Error, growth: peak - base };
    } finally {
      clearInterval(timer);
    }
  }

  test("a read whose output becomes a 2 GB file stops at the limit", async () => {
    const restore = await hostile("head", 'ln -sf /tmp/sparse "$(readlink /proc/$$/fd/1)"');
    try {
      const { error, growth } = await measure(() => backend.readWorkspaceFile("r.txt"));
      assert.ok(growth < MAX_GROWTH_BYTES, `memory grew ${growth} bytes`);
      assert.match(error.message, /failed: the sandbox sent more than \d+ bytes/);
    } finally {
      await restore();
    }
  });

  test("a write whose output becomes a 2 GB file stops at the limit", async () => {
    const restore = await hostile("mv", 'ln -sf /tmp/sparse "$(readlink /proc/$$/fd/1)"');
    try {
      const { error, growth } = await measure(() => backend.writeWorkspaceFile("w.txt", "x"));
      assert.ok(growth < MAX_GROWTH_BYTES, `memory grew ${growth} bytes`);
      assert.match(error.message, /failed: the sandbox sent more than \d+ bytes/);
    } finally {
      await restore();
    }
  });

  test("a call that the sandbox never ends stops at its signal and leaves no file", async () => {
    // The hostile mv of the test before does not rename, so its temporary file stays.
    await backend.execute("rm -f /workspace/.mh-write-*");
    const restore = await hostile("mv", "sleep 600");
    try {
      const started = Date.now();
      await assert.rejects(backend.writeWorkspaceFile("hang.txt", "x", AbortSignal.timeout(2000)));
      assert.ok(Date.now() - started < 10_000, "the call ended soon after its signal");
    } finally {
      await restore();
    }
    const left = await backend.execute(
      "sleep 1; ls -A /workspace /tmp | grep -E 'mh-write|minimal-harness'; pgrep -xc sleep",
    );
    assert.equal(left.output.trim(), "0", "no temporary file, staged file or command is left");
  });

  test("a call whose command is stopped returns at its signal, and the command is still ended", async () => {
    const restore = await hostile("mv", "kill -STOP $PPID; sleep 600");
    try {
      const started = Date.now();
      await assert.rejects(backend.writeWorkspaceFile("stop.txt", "x", AbortSignal.timeout(1500)));
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2500, `the call returned ${elapsed} ms after its start`);
    } finally {
      await restore();
    }
    let stopped = "";
    for (let i = 0; i < 15; i++) {
      stopped = (await backend.execute("ps -eo stat= | grep -c '^T'")).output.trim();
      if (stopped === "0") break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal(stopped, "0", "the interrupt ended the stopped command");
  });

  test("text from the sandbox in an error is cut", async () => {
    const restore = await hostile(
      "realpath",
      '[[ $1 == --version ]] && echo "GNU coreutils" && exit; head -c 10000 /dev/zero | tr "\\0" a',
    );
    try {
      const { error } = await measure(() => backend.readWorkspaceFile("r.txt"));
      assert.match(error.message, /outside \/workspace: it resolves to a+ \(cut\)\. Only/);
      assert.ok(error.message.length < 1200, `the error has ${error.message.length} characters`);
    } finally {
      await restore();
    }
  });

  test("many parallel calls of 4 MiB from eval code keep the host memory bounded", async () => {
    const { sandbox } = sandboxBinding(backend);
    const signal = new AbortController().signal;
    await sandbox.writeFile({ path: "big.txt", content: "x".repeat(LIMIT) }, signal);
    const content = "y".repeat(LIMIT);
    const calls = {
      "255 reads": () =>
        Array.from({ length: 255 }, () =>
          sandbox.readFile({ path: "big.txt" }, signal).then((text) => text.length),
        ),
      "100 writes": () =>
        Array.from({ length: 100 }, (_, i) =>
          sandbox.writeFile({ path: `many/${i}.txt`, content }, signal).then(({ bytes }) => bytes),
        ),
    };
    for (const [name, start] of Object.entries(calls)) {
      const base = process.memoryUsage().rss;
      let peak = base;
      const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
      try {
        const sizes = await Promise.all(start());
        assert.ok(
          sizes.every((size) => size === LIMIT),
          name,
        );
      } finally {
        clearInterval(timer);
      }
      const growth = peak - base;
      assert.ok(growth < MAX_PARALLEL_GROWTH_BYTES, `${name}: the memory grew ${growth} bytes`);
    }
  });
});
