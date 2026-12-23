import { describe, it, expect, afterEach, vi } from "vitest";
import { call, req, makeEnv, sessionCookie, stubFetch, HTML_HEADERS, GATEWAY, UPSTREAM, SIGNING_KEY, TURNSTILE_SECRET } from "./helpers.js";
import { createSessionToken, COOKIE_NAME } from "../src/session.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const ok = (body = "ok", init = {}) => new Response(body, init);
const hasUpstream = (s) => s.toLowerCase().includes("secret-upstream");

describe("landing page without a session", () => {
  it("serves the themed landing page at / with site key injected and no upstream reference", async () => {
    const { fn } = stubFetch(() => ok());
    const res = await call(req("/", { headers: HTML_HEADERS }));
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("challenges.cloudflare.com");
    expect(html).toContain('data-sitekey="0x4AAAAAAAtestsitekey"');
    expect(html).toContain('data-action="enter-gateway"');
    expect(html).not.toContain("{{");
    expect(hasUpstream(html)).toBe(false);
    expect(fn).not.toHaveBeenCalled(); // upstream never contacted
  });
  it("serves the landing page for deep-link browser navigations too", async () => {
    stubFetch(() => ok());
    const res = await call(req("/some/deep/page?x=1", { headers: HTML_HEADERS }));
    expect(await res.text()).toContain("ts-widget");
  });
  it("returns 401 JSON (not upstream content) for API-style requests", async () => {
    const { fn } = stubFetch(() => ok());
    const res = await call(req("/api/data", { headers: { accept: "application/json" } }));
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("session_required");
    expect(fn).not.toHaveBeenCalled();
  });
  it("never reaches upstream for POST without a session", async () => {
    const { fn } = stubFetch(() => ok());
    const res = await call(req("/api/x", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
    expect(res.status).toBe(401);
    expect(fn).not.toHaveBeenCalled();
  });
  it("serves only allow-listed static assets", async () => {
    stubFetch(() => ok());
    expect((await call(req("/__gw/static/gateway.js"))).status).toBe(200);
    expect((await call(req("/__gw/landing.html"))).status).toBe(404);
    expect((await call(req("/__gw/unknown"))).status).toBe(404);
  });
});

describe("invalid sessions are treated as no session", () => {
  const cases = {
    missing: async () => ({}),
    garbage: async () => ({ cookie: `${COOKIE_NAME}=garbage` }),
    expired: async () => ({ cookie: await sessionCookie({ now: Date.now() - 7_200_000, ttl: 60 }) }),
    wrongKey: async () => ({ cookie: await sessionCookie({ key: "different-key-different-key-different-key-1" }) }),
    tampered: async () => {
      const [v, , n, s] = (await createSessionToken(SIGNING_KEY, 60)).split(".");
      return { cookie: `${COOKIE_NAME}=${[v, "9999999999", n, s].join(".")}` };
    },
  };
  for (const [name, mk] of Object.entries(cases)) {
    it(`${name}: no proxying`, async () => {
      const { fn } = stubFetch(() => ok());
      const res = await call(req("/app", { headers: { accept: "application/json", ...(await mk()) } }));
      expect(res.status).toBe(401);
      expect(fn).not.toHaveBeenCalled();
    });
  }
});

describe("Turnstile entry", () => {
  const enter = (body, headers = {}) =>
    call(req("/__gw/enter", {
      method: "POST",
      headers: { "content-type": "application/json", origin: GATEWAY, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }));
  const siteverify = (result, status = 200) => stubFetch(() => Response.json(result, { status }));

  it("issues a signed cookie and same-origin redirect on success", async () => {
    const { calls } = siteverify({ success: true, hostname: "gw.example.test", action: "enter-gateway" });
    const res = await enter({ token: "good-token", next: "/lobby?x=1" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, redirect: "/lobby?x=1" });
    const cookie = res.headers.get("set-cookie");
    for (const p of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=3600"]) expect(cookie).toContain(p);
    // server-side verification really happened with the secret, to Cloudflare only
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const sent = new URLSearchParams(calls[0].init.body.toString());
    expect(sent.get("secret")).toBe(TURNSTILE_SECRET);
    expect(sent.get("response")).toBe("good-token");
    // cookie is usable
    const token = cookie.split(";")[0].split("=").slice(1).join("=");
    vi.unstubAllGlobals();
    const { fn } = stubFetch(() => ok("hello"));
    const proxied = await call(req("/", { headers: { cookie: `${COOKIE_NAME}=${token}`, ...HTML_HEADERS } }));
    expect(await proxied.text()).toBe("hello");
    expect(fn).toHaveBeenCalled();
  });
  it("rejects failed verification without setting a cookie", async () => {
    siteverify({ success: false, "error-codes": ["invalid-input-response"] });
    const res = await enter({ token: "bad" });
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect((await res.json()).error).toBe("verification_failed");
  });
  it("rejects wrong hostname and wrong action", async () => {
    siteverify({ success: true, hostname: "evil.example", action: "enter-gateway" });
    expect((await enter({ token: "t" })).status).toBe(403);
    vi.unstubAllGlobals();
    siteverify({ success: true, hostname: "gw.example.test", action: "other" });
    expect((await enter({ token: "t" })).status).toBe(403);
  });
  it("reports 503 (not 403) when Siteverify is unreachable", async () => {
    stubFetch(() => { throw new Error("network down"); });
    const res = await enter({ token: "t" });
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
  it("rejects missing/oversized tokens without calling Siteverify", async () => {
    const { fn } = siteverify({ success: true });
    expect((await enter({})).status).toBe(403);
    expect((await enter({ token: "x".repeat(3000) })).status).toBe(403);
    expect(fn).not.toHaveBeenCalled();
  });
  it("rejects cross-origin posts, wrong content-type, bad JSON and non-POST", async () => {
    const { fn } = siteverify({ success: true });
    expect((await enter({ token: "t" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await enter({ token: "t" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await enter("{not json")).status).toBe(400);
    expect((await call(req("/__gw/enter"))).status).toBe(405);
    expect(fn).not.toHaveBeenCalled();
  });
  it("does not allow open redirects through `next`", async () => {
    for (const next of ["//evil.example", "https://evil.example/", "/\\evil.example", "/__gw/enter", "javascript:alert(1)", 42]) {
      siteverify({ success: true, hostname: "gw.example.test", action: "enter-gateway" });
      const res = await enter({ token: "t", next });
      expect((await res.json()).redirect).toBe("/");
      vi.unstubAllGlobals();
    }
  });
  it("never logs tokens or secrets", async () => {
    const spies = ["log", "warn", "error", "info"].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    siteverify({ success: false, "error-codes": ["invalid-input-response"] });
    await enter({ token: "super-secret-captcha-token" });
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toContain("super-secret-captcha-token");
    expect(logged).not.toContain(TURNSTILE_SECRET);
    expect(logged).not.toContain(SIGNING_KEY);
  });
  it("logout clears the cookie", async () => {
    const res = await call(req("/__gw/logout", { method: "POST", headers: { origin: GATEWAY } }));
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

describe("proxying", () => {
  const authed = async (path, init = {}) =>
    call(req(path, { ...init, headers: { cookie: await sessionCookie(), ...(init.headers || {}) } }));

  it("preserves path and query string and always targets the configured origin", async () => {
    const { calls } = stubFetch(() => ok());
    await authed("/a/b%20c/d.js?x=1&y=%2F&z=");
    const r = calls[0].input;
    expect(r.url).toBe(`${UPSTREAM}/a/b%20c/d.js?x=1&y=%2F&z=`);
    expect(r.method).toBe("GET");
  });
  it("cannot be steered to another host via protocol-relative or odd paths", async () => {
    const { calls } = stubFetch(() => ok());
    for (const p of ["//evil.example/x", "/%2F%2Fevil.example", "/@evil.example/", "/..%2f..%2f"]) {
      await authed(p);
    }
    for (const c of calls) expect(new URL(c.input.url).origin).toBe(UPSTREAM);
  });
  it("rejects malformed paths before contacting upstream", async () => {
    const { fn } = stubFetch(() => ok());
    for (const p of ["/a%00b", "/a%0d%0ab", "/a%5cb"]) expect((await authed(p)).status).toBe(400);
    expect((await authed("/" + "a".repeat(9000))).status).toBe(414);
    expect(fn).not.toHaveBeenCalled();
  });
  it("blocks unsupported methods and reserved paths", async () => {
    const { fn } = stubFetch(() => ok());
    expect((await authed("/x", { method: "PROPFIND" })).status).toBe(405);
    expect((await authed("/__gw/anything")).status).toBe(404);
    expect(fn).not.toHaveBeenCalled();
  });
  it("forwards method, body and content-type for POST", async () => {
    const { calls } = stubFetch(() => ok("done", { status: 201 }));
    const res = await authed("/api/chat", { method: "POST", body: '{"m":"hi"}', headers: { "content-type": "application/json", origin: GATEWAY } });
    expect(res.status).toBe(201);
    const r = calls[0].input;
    expect(r.method).toBe("POST");
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(await r.text()).toBe('{"m":"hi"}');
  });
  it("blocks cross-origin state-changing requests even with a valid cookie", async () => {
    const { fn } = stubFetch(() => ok());
    const res = await authed("/api/x", { method: "POST", body: "x", headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(fn).not.toHaveBeenCalled();
  });
  it("rejects state-changing requests with no same-origin metadata", async () => {
    const { fn } = stubFetch(() => ok());
    const res = await authed("/api/x", { method: "POST", body: "x" });
    expect(res.status).toBe(403);
    expect(fn).not.toHaveBeenCalled();
  });
  it("rejects over-limit bodies by declared size", async () => {
    const { fn } = stubFetch(() => ok());
    const res = await call(req("/up", { method: "POST", body: "x", headers: { cookie: await sessionCookie(), origin: GATEWAY, "content-length": "999999999" } }), makeEnv({ MAX_BODY_BYTES: "1000" }));
    expect(res.status).toBe(413);
    expect(fn).not.toHaveBeenCalled();
  });

  it("strips the gateway cookie, keeps others, and rewrites origin/referer/forwarding headers", async () => {
    const { calls } = stubFetch(() => ok());
    const gw = await sessionCookie();
    await call(req("/p", {
      method: "POST", body: "x",
      headers: {
        cookie: `app=1; ${gw}; other=2`, origin: GATEWAY, referer: `${GATEWAY}/page?q=1`,
        "x-forwarded-for": "6.6.6.6", "cf-connecting-ip": "1.2.3.4", "cf-ray": "abc", authorization: "Bearer app-token",
      },
    }));
    const h = calls[0].input.headers;
    expect(h.get("cookie")).toBe("app=1; other=2");
    expect(h.get("cookie")).not.toContain(COOKIE_NAME);
    expect(h.get("origin")).toBe(UPSTREAM);
    expect(h.get("referer")).toBe(`${UPSTREAM}/page?q=1`);
    expect(h.get("x-forwarded-host")).toBe("gw.example.test");
    expect(h.get("x-forwarded-for")).toBe("1.2.3.4");
    expect(h.get("cf-ray")).toBeNull();
    expect(h.get("authorization")).toBe("Bearer app-token");
  });
  it("adds an optional shared-secret header and ignores client-supplied copies", async () => {
    const { calls } = stubFetch(() => ok());
    await call(req("/", { headers: { cookie: await sessionCookie(), "x-gateway-auth": "forged" } }), makeEnv({ UPSTREAM_SHARED_SECRET: "real-shared-secret" }));
    expect(calls[0].input.headers.get("x-gateway-auth")).toBe("real-shared-secret");
    calls.length = 0;
    await call(req("/", { headers: { cookie: await sessionCookie(), "x-gateway-auth": "forged" } }));
    expect(calls[0].input.headers.get("x-gateway-auth")).toBeNull();
  });
});

describe("response handling", () => {
  const authed = async (path, init = {}) =>
    call(req(path, { ...init, headers: { cookie: await sessionCookie(), ...(init.headers || {}) } }));

  it("rewrites absolute and relative redirects to the gateway hostname", async () => {
    for (const [loc, expected] of [
      [`${UPSTREAM}/next?a=1#h`, "/next?a=1#h"],
      ["/rel/path", "/rel/path"],
      ["sibling", "/dir/sibling"],
      ["http://secret-upstream.example.org/insecure", "/insecure"],
    ]) {
      stubFetch(() => new Response(null, { status: 302, headers: { location: loc } }));
      const res = await authed("/dir/page");
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(expected);
      vi.unstubAllGlobals();
    }
  });
  it("leaves genuine third-party redirects alone", async () => {
    stubFetch(() => new Response(null, { status: 302, headers: { location: "https://idp.example.com/login?return=x" } }));
    expect((await authed("/login")).headers.get("location")).toBe("https://idp.example.com/login?return=x");
  });
  it("does not follow redirects itself", async () => {
    const { calls } = stubFetch(() => new Response(null, { status: 301, headers: { location: "/x" } }));
    await authed("/");
    expect(calls[0].input.redirect).toBe("manual");
  });

  it("keeps multiple Set-Cookie headers, drops Domain, protects the gateway cookie", async () => {
    const h = new Headers();
    h.append("set-cookie", "sb-access=abc; Path=/; Domain=secret-upstream.example.org; HttpOnly; Secure; SameSite=Lax; Expires=Wed, 21 Oct 2099 07:28:00 GMT");
    h.append("set-cookie", "sb-refresh=def; Path=/; Max-Age=100; Domain=.example.org; SameSite=None; Secure");
    h.append("set-cookie", `${COOKIE_NAME}=evil; Path=/`);
    stubFetch(() => new Response("x", { headers: h }));
    const res = await authed("/login");
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toMatch(/^sb-access=abc/);
    expect(cookies[0]).toContain("Expires=Wed, 21 Oct 2099 07:28:00 GMT");
    expect(cookies[1]).toMatch(/^sb-refresh=def/);
    for (const c of cookies) { expect(c).not.toMatch(/domain=/i); expect(c).not.toContain("secret-upstream"); }
  });

  it("removes identifying headers and rewrites origin references", async () => {
    stubFetch(() => new Response("x", { headers: {
      server: "nginx", "x-powered-by": "Express", via: "1.1 up", "alt-svc": 'h3="secret-upstream.example.org:443"',
      nel: "{}", "report-to": "{}",
      link: `<${UPSTREAM}/app.css>; rel=preload; as=style`,
      "content-security-policy": `default-src 'self'; connect-src ${UPSTREAM}`,
      "access-control-allow-origin": UPSTREAM,
    } }));
    const res = await authed("/");
    for (const h of ["server", "x-powered-by", "via", "alt-svc", "nel", "report-to"]) expect(res.headers.get(h)).toBeNull();
    const all = JSON.stringify([...res.headers]);
    expect(hasUpstream(all)).toBe(false);
    expect(res.headers.get("link")).toContain(GATEWAY);
    expect(res.headers.get("access-control-allow-origin")).toBe(GATEWAY);
  });

  it("never caches authenticated responses in shared caches", async () => {
    stubFetch(() => new Response("x", { headers: { "cache-control": "public, max-age=600, s-maxage=3600" } }));
    const a = await authed("/a");
    expect(a.headers.get("cache-control")).not.toMatch(/public|s-maxage/);
    expect(a.headers.get("cache-control")).toMatch(/private/);
    expect(a.headers.get("vary")).toMatch(/cookie/i);
    vi.unstubAllGlobals();
    stubFetch(() => new Response("x"));
    expect((await authed("/b")).headers.get("cache-control")).toBe("private, no-cache");
    vi.unstubAllGlobals();
    const { calls } = stubFetch(() => new Response("x"));
    await authed("/c");
    expect(calls[0].init.cf.cacheTtlByStatus["100-599"]).toBe(-1);
  });

  it("passes streaming (SSE) responses through without buffering", async () => {
    const enc = new TextEncoder();
    let release;
    const gate = new Promise((r) => (release = r));
    const upstreamBody = new ReadableStream({
      async start(c) {
        c.enqueue(enc.encode("data: one\n\n"));
        await gate; // stream stays open until the test lets it finish
        c.enqueue(enc.encode("data: two\n\n"));
        c.close();
      },
    });
    stubFetch(() => new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } }));
    const res = await authed("/sse");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const reader = res.body.getReader();
    const first = await reader.read(); // would hang if the gateway buffered the whole body
    expect(new TextDecoder().decode(first.value)).toBe("data: one\n\n");
    release();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe("data: two\n\n");
  });

  it("passes upstream error statuses through unchanged", async () => {
    stubFetch(() => new Response("upstream says no", { status: 500 }));
    const res = await authed("/x");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("upstream says no");
  });
});

describe("upstream failure and origin non-disclosure", () => {
  it("returns a generic 502 that mentions neither host nor error text", async () => {
    stubFetch(() => { throw new TypeError(`fetch failed: connect ECONNREFUSED ${UPSTREAM}`); });
    const spies = ["log", "warn", "error"].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const cookie = await sessionCookie();
    for (const accept of ["application/json", "text/html"]) {
      const res = await call(req("/x", { headers: { cookie, accept, "sec-fetch-dest": accept === "text/html" ? "document" : "empty" } }));
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(hasUpstream(text)).toBe(false);
      expect(hasUpstream(JSON.stringify([...res.headers]))).toBe(false);
    }
    expect(hasUpstream(JSON.stringify(spies.flatMap((s) => s.mock.calls)))).toBe(false);
  });
  it("misconfiguration yields a generic 503 with no values or setting details", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(req("/", { headers: HTML_HEADERS }), makeEnv({ UPSTREAM_ORIGIN: "http://secret-upstream.example.org", SESSION_SIGNING_KEY: "short" }));
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toMatch(/UPSTREAM|SESSION_SIGNING|secret-upstream|short/);
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/secret-upstream/);
  });
  it("gateway-generated pages and static assets never contain the upstream origin", async () => {
    stubFetch(() => ok());
    const bodies = [];
    bodies.push(await (await call(req("/", { headers: HTML_HEADERS }))).text());
    for (const p of ["gateway.js", "gateway.css", "favicon.svg"]) bodies.push(await (await call(req(`/__gw/static/${p}`))).text());
    bodies.push(await (await call(req("/nope", { headers: { accept: "application/json" } }))).text());
    for (const b of bodies) expect(hasUpstream(b)).toBe(false);
  });
});
