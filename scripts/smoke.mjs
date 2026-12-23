// Local smoke test against `wrangler dev` (default http://localhost:8787) + the mock upstream.
// Needs both servers running and a .dev.vars file. Usage: npm run smoke
import { readFile } from "node:fs/promises";
import { createSessionToken, COOKIE_NAME } from "../src/session.js";

const BASE = process.env.GATEWAY_URL || "http://localhost:8787";
const env = Object.fromEntries((await readFile(new URL("../.dev.vars", import.meta.url), "utf8")).split(/\r?\n/)
  .map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
const cookie = `${COOKIE_NAME}=${await createSessionToken(env.SESSION_SIGNING_KEY, 600)}`;
let failed = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`); if (!cond) failed++; };
const get = (p, init = {}) => fetch(BASE + p, { redirect: "manual", ...init });
const authed = (init = {}) => ({ ...init, headers: { cookie, ...(init.headers || {}) } });

let r = await get("/", { headers: { accept: "text/html" } });
let t = await r.text();
check("no session: landing page", r.status === 200 && t.includes("ts-widget") && !t.includes("Mock upstream"));
check("landing: theme hero + gate card present", t.includes('id="land"') && t.includes('class="gate"'));
r = await get("/__gw/static/fonts/big-shoulders-display-latin-800-normal.woff2");
check("theme font self-hosted", r.status === 200 && r.headers.get("content-type") === "font/woff2");
await r.arrayBuffer();
r = await get("/api/echo", { headers: { accept: "application/json" } });
check("no session: API blocked with 401", r.status === 401);
r = await get("/", authed({ headers: { accept: "text/html" } }));
t = await r.text();
check("session: upstream page proxied", r.status === 200 && t.includes("Mock upstream app"));
check("session: x-powered-by stripped", r.headers.get("x-powered-by") === null);
check("session: no public caching", /private/.test(r.headers.get("cache-control") || ""), r.headers.get("cache-control"));
r = await get("/api/echo?x=1&y=two", authed({ method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: '{"a":1}' }));
let j = await r.json();
check("POST body/query/path preserved", j.method === "POST" && j.url === "/api/echo?x=1&y=two" && j.body === '{"a":1}', JSON.stringify(j));
check("Origin rewritten for upstream, gateway cookie not forwarded", j.origin?.startsWith("http://localhost:8788") && !(j.cookie || "").includes(COOKIE_NAME), JSON.stringify(j));
r = await get("/redirect", authed());
check("redirect stays on gateway", r.status === 302 && r.headers.get("location") === "/landed?from=redirect", r.headers.get("location"));
r = await get("/login", authed());
const sc = r.headers.getSetCookie();
check("two upstream cookies, Domain stripped", sc.length === 2 && sc.every((c) => !/domain=/i.test(c)), JSON.stringify(sc));
r = await get("/whoami", authed({ headers: { cookie: `${cookie}; auth_token=abc123` } }));
t = await r.text();
check("upstream sees app cookie but not gateway cookie", t.includes("auth_token=abc123") && !t.includes(COOKIE_NAME), t);
r = await get("/boom", authed());
check("upstream 500 passed through", r.status === 500);
r = await get("/sse", authed());
const reader = r.body.getReader(); const t0 = Date.now();
const first = await reader.read(); const dt = Date.now() - t0;
check("SSE: first event arrives before stream ends", dt < 1500 && new TextDecoder().decode(first.value).includes("tick 1"), `${dt}ms`);
await reader.cancel();
console.log(failed ? `\n${failed} check(s) failed` : "\nAll smoke checks passed");
process.exit(failed ? 1 : 0);
