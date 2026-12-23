import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { vi } from "vitest";
import worker from "../src/index.js";
import { createSessionToken, COOKIE_NAME } from "../src/session.js";

export const GATEWAY = "https://gw.example.test";
export const UPSTREAM = "https://secret-upstream.example.org";
export const SIGNING_KEY = "test-signing-key-that-is-definitely-longer-than-32-chars";
export const TURNSTILE_SECRET = "test-turnstile-secret-value";

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

export function makeEnv(overrides = {}) {
  return {
    UPSTREAM_ORIGIN: UPSTREAM,
    TURNSTILE_SITE_KEY: "0x4AAAAAAAtestsitekey",
    TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
    SESSION_SIGNING_KEY: SIGNING_KEY,
    TURNSTILE_EXPECTED_ACTION: "enter-gateway",
    TURNSTILE_EXPECTED_HOSTNAME: "gw.example.test",
    SESSION_TTL_SECONDS: "3600",
    ASSETS: {
      async fetch(req) {
        try {
          const file = path.join(publicDir, new URL(req.url).pathname);
          return new Response(await readFile(file));
        } catch {
          return new Response("nf", { status: 404 });
        }
      },
    },
    ...overrides,
  };
}

export async function sessionCookie(opts = {}) {
  const token = await createSessionToken(opts.key ?? SIGNING_KEY, opts.ttl ?? 3600, opts.now);
  return `${COOKIE_NAME}=${token}`;
}

export function req(pathAndQuery, init = {}) {
  return new Request(GATEWAY + pathAndQuery, init);
}

export const call = (request, env = makeEnv()) => worker.fetch(request, env);

/** Stub global fetch. Handler gets (Request) for upstream calls or (url, init) for Turnstile. */
export function stubFetch(handler) {
  const calls = [];
  const fn = vi.fn(async (input, init) => {
    calls.push({ input, init });
    return handler(input, init);
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

export const HTML_HEADERS = { accept: "text/html", "sec-fetch-dest": "document" };
