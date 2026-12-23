// Tests for the review fixes: theme assets, CSP, misconfiguration styling, chunked body cap.
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { call, req, makeEnv, sessionCookie, stubFetch, HTML_HEADERS, GATEWAY } from "./helpers.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const FONTS = [
  "big-shoulders-display-latin-700-normal", "big-shoulders-display-latin-800-normal",
  "big-shoulders-display-latin-900-normal", "inter-latin-400-normal",
  "inter-latin-500-normal", "inter-latin-600-normal",
];

describe("theme fidelity and self-hosted assets", () => {
  it("landing page uses the theme's structure: hero, big gem, entry gate card", async () => {
    stubFetch(() => new Response("x"));
    const html = await (await call(req("/", { headers: HTML_HEADERS }))).text();
    for (const marker of ['id="land"', 'class="hero"', 'class="core"', 'class="tiers"', 'id="entry"', 'class="gate"', 'class="gl"', 'class="gr"', 'id="ts-widget"', 'id="enter-btn"']) {
      expect(html).toContain(marker);
    }
  });

  it("CSS carries the theme's colour tokens and font families", async () => {
    const css = await readFile(new URL("../public/__gw/static/gateway.css", import.meta.url), "utf8");
    for (const token of ["--bg:#09070F", "--pu:#8B5CF6", "--ye:#F4D000", "--lav:#C4B5FD", "Big Shoulders Display", "'Inter'"]) {
      expect(css).toContain(token);
    }
  });

  it.each(FONTS)("serves font %s as font/woff2 with long caching", async (name) => {
    const res = await call(req(`/__gw/static/fonts/${name}.woff2`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("font/woff2");
    expect(res.headers.get("cache-control")).toContain("immutable");
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(String.fromCharCode(...buf.slice(0, 4))).toBe("wOF2");
  });

  it("does not expose files outside the allow-list (raw landing template, licences, traversal)", async () => {
    const { fn } = stubFetch(() => new Response("x"));
    for (const p of ["/__gw/landing.html", "/__gw/static/fonts/", "/__gw/static/fonts/../landing.html", "/licenses/OFL-Inter.txt"]) {
      const res = await call(req(p));
      expect([401, 404]).toContain(res.status);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("CSP allows no third-party styles or fonts and the page has no inline styles or scripts", async () => {
    stubFetch(() => new Response("x"));
    const res = await call(req("/", { headers: HTML_HEADERS }));
    const csp = res.headers.get("content-security-policy");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).not.toMatch(/googleapis|gstatic|unsafe-inline/);
    const html = await res.text();
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/<script>(?!\s*<\/script>)/);
    expect(html).not.toMatch(/\son[a-z]+=/i); // no inline event handlers
  });
});

describe("misconfiguration still renders a styled, value-free error page", () => {
  it("serves the stylesheet even when required settings are missing", async () => {
    const env = makeEnv({ UPSTREAM_ORIGIN: "" });
    const css = await call(req("/__gw/static/gateway.css"), env);
    expect(css.status).toBe(200);
    const page = await call(req("/", { headers: HTML_HEADERS }), env);
    expect(page.status).toBe(503);
    const html = await page.text();
    expect(html).toContain("/__gw/static/gateway.css");
    expect(html).not.toContain("UPSTREAM_ORIGIN");
  });
  it("static files reject non-GET methods", async () => {
    const res = await call(req("/__gw/static/gateway.css", { method: "POST", body: "x" }));
    expect(res.status).toBe(405);
  });
});

describe("chunked (no Content-Length) request bodies", () => {
  const chunked = (bytes) => new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); },
  });

  it("are forwarded intact when under MAX_BODY_BYTES", async () => {
    let seen = null;
    stubFetch(async (input) => { seen = await input.text(); return new Response("ok"); });
    const env = makeEnv({ MAX_BODY_BYTES: "100" });
    const res = await call(req("/upload", {
      method: "POST", body: chunked(50), duplex: "half",
      headers: { cookie: await sessionCookie(), origin: GATEWAY, "content-type": "application/octet-stream" },
    }), env);
    expect(res.status).toBe(200);
    expect(seen.length).toBe(50);
  });

  it("are cut off with 413 too_large when they exceed MAX_BODY_BYTES (upstream never sees the full body)", async () => {
    stubFetch(async (input) => { await input.arrayBuffer(); return new Response("ok"); });
    const env = makeEnv({ MAX_BODY_BYTES: "100" });
    const res = await call(req("/upload", {
      method: "POST", body: chunked(500), duplex: "half",
      headers: { cookie: await sessionCookie(), origin: GATEWAY, "content-type": "application/octet-stream" },
    }), env);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error).toBe("too_large");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("secret-upstream");
  });
});

describe("upstream timeout protection", () => {
  it("returns 504 gateway_timeout when the upstream stalls past UPSTREAM_TIMEOUT_MS", async () => {
    stubFetch((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
    }));
    const env = makeEnv({ UPSTREAM_TIMEOUT_MS: "100" });
    const res = await call(req("/slow", {
      headers: { cookie: await sessionCookie() },
    }), env);
    expect(res.status).toBe(504);
    const body = await res.json();
    expect(body.error).toBe("gateway_timeout");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("secret-upstream");
  });
});

describe("key rotation and /__gw/enter rate limiting", () => {
  it("accepts cookies signed with SESSION_SIGNING_KEY_PREVIOUS during rotation", async () => {
    const prevKey = "previous-signing-key-that-is-definitely-longer-than-32-chars";
    stubFetch(() => new Response("upstream-ok"));
    const env = makeEnv({ SESSION_SIGNING_KEY_PREVIOUS: prevKey });
    const res = await call(req("/dashboard", {
      headers: { cookie: await sessionCookie({ key: prevKey }) },
    }), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("upstream-ok");
  });

  it("blocks /__gw/enter with 429 rate_limited before contacting Turnstile when rate limiter triggers", async () => {
    const { fn } = stubFetch(() => new Response(JSON.stringify({ success: true })));
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const env = makeEnv({ ENTER_RATE_LIMITER: limiter });
    const res = await call(req("/__gw/enter", {
      method: "POST",
      headers: {
        origin: GATEWAY,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.42",
      },
      body: JSON.stringify({ token: "tok", next: "/" }),
    }), env);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await res.json()).error).toBe("rate_limited");
    expect(limiter.limit).toHaveBeenCalledWith({ key: "203.0.113.42" });
    expect(fn).not.toHaveBeenCalled();
  });
});
