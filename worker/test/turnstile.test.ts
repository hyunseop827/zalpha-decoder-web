import { describe, expect, it } from "vitest";
import { verifyTurnstile } from "../turnstile";

describe("verifyTurnstile", () => {
  it("says why it failed without calling siteverify", async () => {
    expect(await verifyTurnstile("token", undefined, null)).toEqual({ ok: false, reason: "no_secret" });
    expect(await verifyTurnstile(undefined, "secret", null)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyTurnstile("", "secret", null)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyTurnstile("x".repeat(2049), "secret", null)).toEqual({ ok: false, reason: "missing" });
  });
});
