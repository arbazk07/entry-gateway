import { describe, it, expect } from "vitest";
import { createSessionToken, verifySessionToken, stripGatewayCookie, parseCookies, sessionSetCookie, COOKIE_NAME } from "../src/session.js";
import { SIGNING_KEY } from "./helpers.js";

describe("session tokens", () => {
  it("accepts a fresh token", async () => {
    expect(await verifySessionToken(SIGNING_KEY, await createSessionToken(SIGNING_KEY, 60))).toBe(true);
  });
  it("rejects missing / malformed tokens", async () => {
    for (const t of [null, undefined, "", "abc", "v1.1.2", "v2.9999999999.n.AAAA", "v1.x.n.AAAA", "v1.9999999999.n.!!!"]) {
      expect(await verifySessionToken(SIGNING_KEY, t)).toBe(false);
    }
  });
  it("rejects expired tokens", async () => {
    const t = await createSessionToken(SIGNING_KEY, 60, Date.now() - 120_000);
    expect(await verifySessionToken(SIGNING_KEY, t)).toBe(false);
  });
  it("rejects tokens signed with another key", async () => {
    const t = await createSessionToken("another-key-another-key-another-key-123456", 60);
    expect(await verifySessionToken(SIGNING_KEY, t)).toBe(false);
  });
  it("rejects a tampered expiry (signature no longer matches)", async () => {
    const [v, , nonce, sig] = (await createSessionToken(SIGNING_KEY, 60)).split(".");
    expect(await verifySessionToken(SIGNING_KEY, [v, "9999999999", nonce, sig].join("."))).toBe(false);
  });
  it("rejects a tampered signature", async () => {
    const t = await createSessionToken(SIGNING_KEY, 60);
    const flipped = t.slice(0, -2) + (t.endsWith("AA") ? "BB" : "AA");
    expect(await verifySessionToken(SIGNING_KEY, flipped)).toBe(false);
  });
  it("supports zero-downtime key rotation with current + previous keys", async () => {
    const prevKey = "previous-signing-key-that-is-definitely-longer-than-32-chars";
    const thirdKey = "unrelated-third-key-that-is-definitely-longer-than-32-chars";
    const oldToken = await createSessionToken(prevKey, 60);
    const newToken = await createSessionToken(SIGNING_KEY, 60);
    const foreignToken = await createSessionToken(thirdKey, 60);
    const expiredOldToken = await createSessionToken(prevKey, 60, Date.now() - 120_000);

    expect(await verifySessionToken([SIGNING_KEY, prevKey], oldToken)).toBe(true);
    expect(await verifySessionToken([SIGNING_KEY, prevKey], newToken)).toBe(true);
    expect(await verifySessionToken([SIGNING_KEY, prevKey], foreignToken)).toBe(false);
    expect(await verifySessionToken([SIGNING_KEY, prevKey], expiredOldToken)).toBe(false);
  });
});

describe("cookie helpers", () => {
  it("strips only the gateway cookie", () => {
    expect(stripGatewayCookie(`a=1; ${COOKIE_NAME}=tok; b=2`)).toBe("a=1; b=2");
    expect(stripGatewayCookie(`${COOKIE_NAME}=tok`)).toBe("");
    expect(stripGatewayCookie("x=1")).toBe("x=1");
  });
  it("parses cookies", () => {
    expect(parseCookies("a=1; b=2").get("b")).toBe("2");
  });
  it("issues Secure HttpOnly SameSite=Lax Path=/ cookies with expiry", () => {
    const c = sessionSetCookie("tok", 3600);
    for (const part of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=3600"]) expect(c).toContain(part);
    expect(c).not.toMatch(/Domain=/i);
  });
});
