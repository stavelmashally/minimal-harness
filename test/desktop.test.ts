import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { acquireSandbox, type SandboxBackend } from "../src/sandbox/index.ts";
import { serviceEnv } from "./helpers/services.ts";

const IMAGE = "minimal-harness-sandbox:latest";
const AIO_ENTRYPOINT = "/opt/gem/run.sh";

/** True when the local Docker has the sandbox image, and the image is the AIO image. */
function hasAioImage(): boolean {
  try {
    const entrypoint = execFileSync(
      "docker",
      ["image", "inspect", "--format", "{{json .Config.Entrypoint}}", IMAGE],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return entrypoint.includes(AIO_ENTRYPOINT);
  } catch {
    return false;
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("the desktop program", { skip: !hasAioImage() && `${IMAGE} is not the AIO image` }, () => {
  let backend: SandboxBackend;
  let other: SandboxBackend;

  const create = async () =>
    (
      await acquireSandbox(
        {
          image: IMAGE,
          entrypoint: [AIO_ENTRYPOINT],
          desktop: { maxScreenshots: 3 },
          domain: serviceEnv.OPENSANDBOX_DOMAIN,
          apiKey: serviceEnv.OPENSANDBOX_API_KEY,
          lifetimeSeconds: 900,
          yieldSeconds: 30,
          requestTimeoutSeconds: 60,
        },
        undefined,
      )
    ).backend;

  before(async () => {
    [backend, other] = await Promise.all([create(), create()]);
  });
  after(async () => {
    await Promise.all([backend?.destroy(), other?.destroy()]);
  });

  async function pngOf(path: string): Promise<{ width: number; height: number }> {
    const [file] = await backend.downloadFiles([path]);
    assert.ok(file?.content, `${path} exists`);
    const bytes = Buffer.from(file.content);
    assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE, "the file is a PNG file");
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }

  test("an action ends with a screenshot, and a screenshot command saves the next one", async () => {
    // The first call waits until the browser is ready.
    const click = await backend.execute("desktop click 640 400");
    assert.equal(click.exitCode, 0, click.output);
    const first = /^\[\[screenshot (\/workspace\/\.desktop\/shot-1\.png)\]\]$/m.exec(click.output);
    assert.ok(first, `the result names the first screenshot:\n${click.output}`);
    assert.match(click.output, /^Screen: 1280x800 pixels/m);
    assert.deepEqual(await pngOf(first[1]!), { width: 1280, height: 800 });

    const shot = await backend.execute("desktop screenshot");
    assert.equal(shot.exitCode, 0, shot.output);
    const second = /^\[\[screenshot (\/workspace\/\.desktop\/shot-2\.png)\]\]$/m.exec(shot.output);
    assert.ok(second, `the result names the next screenshot:\n${shot.output}`);
    assert.deepEqual(await pngOf(second[1]!), { width: 1280, height: 800 });
  });

  test("screenshots that run at the same time get their own files", async () => {
    const result = await backend.execute("for i in 1 2 3 4; do desktop screenshot & done; wait");
    assert.equal(result.exitCode, 0, result.output);
    const paths = [...result.output.matchAll(/^\[\[screenshot (\S+)\]\]$/gm)].map((m) => m[1]);
    assert.equal(paths.length, 4, result.output);
    assert.equal(new Set(paths).size, 4, `each screenshot has its own file:\n${result.output}`);
  });

  test("--no-screenshot skips the screenshot", async () => {
    const result = await backend.execute("desktop --no-screenshot key Escape");
    assert.equal(result.exitCode, 0, result.output);
    assert.doesNotMatch(result.output, /\[\[screenshot/);
  });

  test("a wrong action fails with a message and a non-zero exit code", async () => {
    const outside = await backend.execute("desktop click 9999 1");
    assert.equal(outside.exitCode, 1);
    assert.match(outside.output, /desktop: the action failed.*x coordinate must be between/);

    const unknown = await backend.execute("desktop dance");
    assert.equal(unknown.exitCode, 2);
    assert.match(unknown.output, /Usage: desktop/);
  });

  test("another sandbox on the network cannot use the AIO API of this sandbox", async () => {
    const address = (await other.execute("hostname -i")).output.trim().split(/\s+/)[0];
    assert.match(address ?? "", /^\d+\.\d+\.\d+\.\d+$/);
    // The first call makes sure that the API of the other sandbox is up.
    const ready = await other.execute("desktop screenshot");
    assert.equal(ready.exitCode, 0, ready.output);

    for (const path of ["/v1/sandbox", "/v1/browser/screenshot", "/health"]) {
      const result = await backend.execute(
        `curl -s -m 5 -o /dev/null -w '%{http_code}' http://${address}:8080${path}`,
      );
      assert.match(result.output.trim(), /^(401|403|000)$/, `${path} answers: ${result.output}`);
    }
    // A wrong key is refused as well.
    const wrong = await backend.execute(
      `curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'X-AIO-API-Key: wrong' http://${address}:8080/v1/sandbox`,
    );
    assert.match(wrong.output.trim(), /^(401|403)$/);

    // The sandbox itself still works with its own key.
    const own = await other.execute("desktop screenshot");
    assert.equal(own.exitCode, 0, own.output);
  });
});
