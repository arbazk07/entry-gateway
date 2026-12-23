import { describe, it, expect } from "vitest";
import { parseConfig } from "../src/config.js";
import { makeEnv, UPSTREAM } from "./helpers.js";

const parse = (o) => parseConfig(makeEnv(o), "gw.example.test");

describe("configuration / fixed-origin enforcement", () => {
  it("accepts a valid https origin and normalises it", () => {
    const r = parse({ UPSTREAM_ORIGIN: UPSTREAM + "/" });
    expect(r.ok).toBe(true);
    expect(r.config.upstreamOrigin).toBe(UPSTREAM);
  });
  it.each([
    ["missing", undefined],
    ["http", "http://example.org"],
    ["path", "https://example.org/app"],
    ["query", "https://example.org/?x=1"],
    ["credentials", "https://user:pw@example.org"],
    ["not a url", "nonsense"],
    ["javascript scheme", "javascript:alert(1)"],
  ])("rejects UPSTREAM_ORIGIN: %s", (_n, v) => {
    expect(parse({ UPSTREAM_ORIGIN: v }).ok).toBe(false);
  });
  it("allows http only for localhost with the explicit dev flag", () => {
    expect(parse({ UPSTREAM_ORIGIN: "http://localhost:8788" }).ok).toBe(false);
    expect(parse({ UPSTREAM_ORIGIN: "http://localhost:8788", ALLOW_INSECURE_LOCAL_UPSTREAM: "true" }).ok).toBe(true);
    expect(parse({ UPSTREAM_ORIGIN: "http://example.org", ALLOW_INSECURE_LOCAL_UPSTREAM: "true" }).ok).toBe(false);
  });
  it("refuses an upstream equal to the gateway itself (loop)", () => {
    expect(parse({ UPSTREAM_ORIGIN: "https://gw.example.test" }).ok).toBe(false);
  });
  it("requires a strong signing key, secret and site key", () => {
    expect(parse({ SESSION_SIGNING_KEY: "short" }).ok).toBe(false);
    expect(parse({ TURNSTILE_SECRET_KEY: "" }).ok).toBe(false);
    expect(parse({ TURNSTILE_SITE_KEY: "" }).ok).toBe(false);
  });
  it("problem lists never contain configured values", () => {
    const r = parse({ UPSTREAM_ORIGIN: "http://secret-host.example.org", SESSION_SIGNING_KEY: "short" });
    const text = JSON.stringify(r.problems);
    expect(text).not.toContain("secret-host");
    expect(text).not.toContain("short");
  });
  it("validates UPSTREAM_TIMEOUT_MS bounds and defaults to 30000", () => {
    expect(parse().config.upstreamTimeoutMs).toBe(30000);
    expect(parse({ UPSTREAM_TIMEOUT_MS: "5000" }).config.upstreamTimeoutMs).toBe(5000);
    expect(parse({ UPSTREAM_TIMEOUT_MS: "50" }).ok).toBe(false);
    expect(parse({ UPSTREAM_TIMEOUT_MS: "999999" }).ok).toBe(false);
    expect(parse({ UPSTREAM_TIMEOUT_MS: "abc" }).ok).toBe(false);
  });
  it("supports optional SESSION_SIGNING_KEY_PREVIOUS for zero-downtime rotation", () => {
    const prev = "previous-signing-key-that-is-also-at-least-32-characters";
    const ok = parse({ SESSION_SIGNING_KEY_PREVIOUS: prev });
    expect(ok.ok).toBe(true);
    expect(ok.config.signingKeys).toHaveLength(2);
    const bad = parse({ SESSION_SIGNING_KEY_PREVIOUS: "too-short" });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad.problems)).not.toContain("too-short");
  });
});
