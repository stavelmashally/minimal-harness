import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { withCleanup } from "./helpers/services.ts";

describe("withCleanup", () => {
  test("a failed cleanup does not hide the failed assertion, and later cleanups still run", async () => {
    const ran: string[] = [];
    await assert.rejects(
      withCleanup(
        async () => {
          throw new Error("the real assertion");
        },
        async () => {
          ran.push("first");
          throw new Error("cleanup noise");
        },
        async () => {
          ran.push("second");
        },
      ),
      /the real assertion/,
    );
    assert.deepEqual(ran, ["first", "second"]);
  });

  test("with a passing body, the first cleanup error is thrown", async () => {
    await assert.rejects(
      withCleanup(
        async () => {},
        async () => {
          throw new Error("first cleanup");
        },
        async () => {
          throw new Error("second cleanup");
        },
      ),
      /first cleanup/,
    );
  });
});
