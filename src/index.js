import { parseConfig } from "./config.js";
import { createSessionToken, verifySessionToken, getSessionCookie, sessionSetCookie, clearSessionSetCookie } from "./session.js";
import { verifyTurnstile } from "./turnstile.js";
import { proxy, BodyTooLargeError, UpstreamTimeoutError } from "./proxy.js";
import { jsonResponse, errorResponse, isNavigation, LANDING_CSP, BASE_HEADERS } from "./responses.js";

const PROXY_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_URL_LENGTH = 8192;
const MAX_ENTER_BODY = 4096;
const MAX_TOKEN_LENGTH = 2048;

// Explicit allow-list: nothing else under public/ is ever served.
const STATIC_ASSETS = {
  "/__gw/static/gateway.css": "text/css; charset=utf-8",
  "/__gw/static/gateway.js": "text/javascript; charset=utf-8",
  "/__gw/static/favicon.svg": "image/svg+xml",
  "/__gw/static/fonts/big-shoulders-display-latin-700-normal.woff2": "font/woff2",
  "/__gw/static/fonts/big-shoulders-display-latin-800-normal.woff2": "font/woff2",
  "/__gw/static/fonts/big-shoulders-display-latin-900-normal.woff2": "font/woff2",
  "/__gw/static/fonts/inter-latin-400-normal.woff2": "font/woff2",
  "/__gw/static/fonts/inter-latin-500-normal.woff2": "font/woff2",
  "/__gw/static/fonts/inter-latin-600-normal.woff2": "font/woff2",
};

/** Reject malformed or dangerous paths before they get anywhere near the upstream. */
function pathIsSafe(url) {
  const raw = url.pathname + url.search;
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return false;
  if (/%(00|0a|0d|5c)/i.test(url.pathname)) return false;
  return true;
}

/** Only same-site relative paths may be used as a post-verification destination. */
export function sanitizeNext(next, origin) {
  if (typeof next !== "string" || next.length > 2048) return "/";
  if (!/^\/(?![/\\])/.test(next) || /[\u0000-\u001f\\]/.test(next)) return "/";
  try {
    const u = new URL(next, origin);
    if (u.origin !== origin) return "/";
    if (u.pathname === "/__gw" || u.pathname.startsWith("/__gw/")) return "/";
    return u.pathname + u.search;
  } catch {
    return "/";
  }
}

function sameOrigin(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  return site === "same-origin" || site === "none";
}

async function readLimited(request, limit) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

const escapeAttr = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function serveLanding(request, env, config) {
  const assetUrl = new URL("/__gw/landing.html", request.url);
  const asset = await env.ASSETS.fetch(new Request(assetUrl));
  if (!asset.ok) return errorResponse(request, 503, "internal_error");
  const html = (await asset.text())
    .replaceAll("{{TURNSTILE_SITE_KEY}}", escapeAttr(config.siteKey))
    .replaceAll("{{TURNSTILE_ACTION}}", escapeAttr(config.widgetAction));
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": LANDING_CSP,
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      ...BASE_HEADERS,
    },
  });
}

async function serveStatic(request, env, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(request, 405, "method_not_allowed", { allow: "GET, HEAD" });
  }
  const asset = await env.ASSETS.fetch(new Request(new URL(pathname, request.url)));
  if (!asset.ok) return errorResponse(request, 404, "not_found");
  const isFont = pathname.endsWith(".woff2");
  return new Response(request.method === "HEAD" ? null : asset.body, {
    status: 200,
    headers: {
      "content-type": STATIC_ASSETS[pathname],
      // Fonts never change; CSS/JS get a short lifetime so redeploys show up quickly.
      "cache-control": isFont ? "public, max-age=2592000, immutable" : "public, max-age=300",
      ...BASE_HEADERS,
    },
  });
}

async function handleEnter(request, env, url, config) {
  if (request.method !== "POST") return errorResponse(request, 405, "method_not_allowed", { allow: "POST" });
  if (!sameOrigin(request, url)) return errorResponse(request, 403, "forbidden");
  if (env.ENTER_RATE_LIMITER && typeof env.ENTER_RATE_LIMITER.limit === "function") {
    const rateKey = request.headers.get("cf-connecting-ip") || "anonymous";
    const outcome = await env.ENTER_RATE_LIMITER.limit({ key: rateKey });
    if (!outcome?.success) {
      return errorResponse(request, 429, "rate_limited", { "retry-after": "60" });
    }
  }
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    return errorResponse(request, 415, "bad_request");
  }
  const text = await readLimited(request, MAX_ENTER_BODY);
  if (text === null) return errorResponse(request, 413, "too_large");

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return errorResponse(request, 400, "bad_request");
  }
  const token = payload?.token;
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return jsonResponse({ ok: false, error: "verification_failed" }, 403);
  }

  const result = await verifyTurnstile(token, {
    secret: config.turnstileSecret,
    remoteIp: request.headers.get("cf-connecting-ip") || undefined,
    expectedAction: config.expectedAction,
    expectedHostnames: config.expectedHostnames,
  });
  if (!result.ok) {
    // Only reason codes are logged: never the token, secret, or cookies.
    console.warn(`turnstile: ${result.reason}${result.codes?.length ? " " + result.codes.join(",") : ""}`);
    return result.reason === "unavailable"
      ? jsonResponse({ ok: false, error: "verification_unavailable" }, 503)
      : jsonResponse({ ok: false, error: "verification_failed" }, 403);
  }

  const session = await createSessionToken(config.signingKey, config.sessionTtl);
  return jsonResponse({ ok: true, redirect: sanitizeNext(payload.next, url.origin) }, 200, {
    "set-cookie": sessionSetCookie(session, config.sessionTtl),
  });
}

async function handleGatewayPath(request, env, url, config) {
  const { pathname } = url;
  if (pathname === "/__gw/enter") return handleEnter(request, env, url, config);
  if (pathname === "/__gw/logout") {
    if (request.method !== "POST") return errorResponse(request, 405, "method_not_allowed", { allow: "POST" });
    if (!sameOrigin(request, url)) return errorResponse(request, 403, "forbidden");
    return new Response(null, { status: 204, headers: { "set-cookie": clearSessionSetCookie(), "cache-control": "no-store" } });
  }
  return errorResponse(request, 404, "not_found");
}

async function handle(request, env) {
  const url = new URL(request.url);
  // Static theme files contain no secrets and are needed by the error page too, so they are
  // served even when the gateway is misconfigured (otherwise the 503 page would be unstyled).
  if (Object.hasOwn(STATIC_ASSETS, url.pathname)) return serveStatic(request, env, url.pathname);

  const parsed = parseConfig(env, url.host);
  if (!parsed.ok) {
    console.error(`gateway misconfigured: ${parsed.problems.join(", ")}`);
    return errorResponse(request, 503, "not_configured");
  }
  const config = parsed.config;

  if (request.url.length > MAX_URL_LENGTH) return errorResponse(request, 414, "uri_too_long");
  if (!pathIsSafe(url)) return errorResponse(request, 400, "bad_request");

  if (url.pathname === "/__gw" || url.pathname.startsWith("/__gw/")) {
    return handleGatewayPath(request, env, url, config);
  }

  if (!PROXY_METHODS.has(request.method)) {
    return errorResponse(request, 405, "method_not_allowed", { allow: [...PROXY_METHODS].join(", ") });
  }

  const authorised = await verifySessionToken(config.signingKeys, getSessionCookie(request));
  if (!authorised) {
    if (isNavigation(request) || (request.method === "GET" && url.pathname === "/")) {
      return serveLanding(request, env, config);
    }
    return errorResponse(request, 401, "session_required");
  }

  const websocket = (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
  const origin = request.headers.get("origin");
  // Require same-origin metadata for browser state changes. Do not accept a missing Origin
  // as an implicit pass: fall back only to browser-controlled Fetch Metadata via sameOrigin().
  if (websocket && origin !== url.origin) {
    return errorResponse(request, 403, "forbidden");
  }
  if (UNSAFE_METHODS.has(request.method) && !sameOrigin(request, url)) {
    return errorResponse(request, 403, "forbidden");
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > config.maxBodyBytes) {
    return errorResponse(request, 413, "too_large");
  }

  try {
    return await proxy(request, config, url, { websocket });
  } catch (err) {
    if (err instanceof BodyTooLargeError || err?.cause instanceof BodyTooLargeError) {
      return errorResponse(request, 413, "too_large");
    }
    if (err instanceof UpstreamTimeoutError) {
      console.warn("upstream failure: timeout");
      return errorResponse(request, 504, "gateway_timeout");
    }
    // Log only the error class: messages from fetch can contain the upstream hostname.
    console.error(`upstream failure: ${err?.name ?? "Error"}`);
    return errorResponse(request, 502, "upstream_unavailable");
  }
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      console.error(`unhandled: ${err?.name ?? "Error"}`);
      return errorResponse(request, 500, "internal_error");
    }
  },
};
