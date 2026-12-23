// Reverse-proxy logic. The upstream origin is ALWAYS taken from configuration, never from the
// visitor; only the path and query string are copied from the incoming request.

import { COOKIE_NAME, stripGatewayCookie } from "./session.js";

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);

// Request headers that describe the visitor's edge/proxy chain. We drop them and set our own.
const STRIP_REQUEST = new Set([
  "host", "cookie", "x-real-ip", "forwarded", "true-client-ip", "x-forwarded-for",
  "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port",
]);

// Response headers that either describe the connection or can point clients at the upstream host.
const STRIP_RESPONSE = new Set([...HOP_BY_HOP, "server", "via", "x-powered-by", "alt-svc", "nel", "report-to"]);

// Response headers where an absolute upstream origin is rewritten to the gateway origin.
const ORIGIN_REWRITE_HEADERS = ["link", "refresh", "content-security-policy", "content-security-policy-report-only"];

export class ProxyError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProxyError";
  }
}

export class BodyTooLargeError extends ProxyError {
  constructor(message = "body too large") {
    super(message);
    this.name = "BodyTooLargeError";
  }
}

export class UpstreamTimeoutError extends ProxyError {
  constructor(message = "upstream timeout") {
    super(message);
    this.name = "UpstreamTimeoutError";
  }
}

/**
 * Enforce the body-size cap on bodies that do not declare a Content-Length (chunked uploads).
 * Declared lengths are already checked in index.js before we get here. The body keeps streaming;
 * nothing is buffered. If the cap is crossed the upstream request is aborted (visitor sees 413).
 */
function limitBody(body, maxBytes) {
  let total = 0;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) controller.error(new BodyTooLargeError("body too large"));
      else controller.enqueue(chunk);
    },
  }));
}

export function buildTargetUrl(config, gatewayUrl) {
  const target = new URL(config.upstreamOrigin + gatewayUrl.pathname + gatewayUrl.search);
  // Defence in depth: whatever the path looked like, the host must still be the configured one.
  if (target.origin !== config.upstreamOrigin) throw new ProxyError("origin mismatch");
  return target;
}

export function buildUpstreamRequest(request, config, gatewayUrl, { websocket = false } = {}) {
  const target = buildTargetUrl(config, gatewayUrl);
  const gatewayOrigin = gatewayUrl.origin;
  const headers = new Headers();

  for (const [name, value] of request.headers) {
    const k = name.toLowerCase();
    if (STRIP_REQUEST.has(k) || k.startsWith("cf-") || k === config.sharedHeader) continue;
    if (HOP_BY_HOP.has(k) && !(websocket && (k === "upgrade" || k === "connection"))) continue;
    headers.set(name, value);
  }

  // Forward the visitor's cookies except the gateway's own session cookie.
  const cookie = stripGatewayCookie(request.headers.get("cookie"));
  if (cookie) headers.set("cookie", cookie);

  // The browser believes it is talking to the gateway. Present the upstream's own origin to it
  // so origin/CSRF checks inside the application keep working.
  const origin = request.headers.get("origin");
  if (origin === gatewayOrigin) headers.set("origin", config.upstreamOrigin);
  const referer = request.headers.get("referer");
  if (referer && referer.startsWith(gatewayOrigin + "/")) {
    headers.set("referer", config.upstreamOrigin + referer.slice(gatewayOrigin.length));
  } else if (referer === gatewayOrigin) {
    headers.set("referer", config.upstreamOrigin + "/");
  }

  headers.set("x-forwarded-host", gatewayUrl.host);
  headers.set("x-forwarded-proto", "https");
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) headers.set("x-forwarded-for", clientIp);
  if (config.sharedSecret) headers.set(config.sharedHeader, config.sharedSecret);

  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  if (!hasBody) headers.delete("content-length");

  const init = { method: request.method, headers, redirect: "manual" };
  if (hasBody) {
    const declared = request.headers.get("content-length");
    // Only wrap bodies without a declared length, so ordinary uploads keep their Content-Length.
    init.body = declared === null && Number.isFinite(config.maxBodyBytes)
      ? limitBody(request.body, config.maxBodyBytes)
      : request.body;
    init.duplex = "half";
  }
  return new Request(target, init);
}

function rewriteLocation(value, config, gatewayUrl, targetUrl) {
  let u;
  try {
    u = new URL(value, targetUrl);
  } catch {
    return value;
  }
  const upstreamHost = new URL(config.upstreamOrigin).host;
  if (u.host === upstreamHost || u.origin === gatewayUrl.origin) {
    return u.pathname + u.search + u.hash; // relative: stays on the gateway hostname
  }
  return value; // genuine third-party redirect (e.g. an identity provider): leave untouched
}

/** Rewrite one upstream Set-Cookie so it becomes a host-only cookie on the gateway hostname. */
export function rewriteSetCookie(raw) {
  const parts = raw.split(";");
  const nameValue = parts[0];
  const name = nameValue.slice(0, nameValue.indexOf("=") < 0 ? nameValue.length : nameValue.indexOf("=")).trim();
  if (name === COOKIE_NAME) return null; // never let upstream overwrite the gateway session
  const kept = parts.slice(1).filter((attr) => attr.trim().toLowerCase().split("=")[0] !== "domain");
  return [nameValue, ...kept].join(";");
}

export function transformResponse(res, config, gatewayUrl, targetUrl) {
  const out = new Headers();
  const upstreamOrigin = config.upstreamOrigin;
  const gatewayOrigin = gatewayUrl.origin;

  for (const [name, value] of res.headers) {
    const k = name.toLowerCase();
    if (k === "set-cookie" || STRIP_RESPONSE.has(k)) continue;
    out.append(name, value);
  }

  for (const h of ["location", "content-location"]) {
    const v = out.get(h);
    if (v) out.set(h, rewriteLocation(v, config, gatewayUrl, targetUrl));
  }
  for (const h of ORIGIN_REWRITE_HEADERS) {
    const v = out.get(h);
    if (v && v.includes(upstreamOrigin)) out.set(h, v.split(upstreamOrigin).join(gatewayOrigin));
  }
  if (out.get("access-control-allow-origin") === upstreamOrigin) {
    out.set("access-control-allow-origin", gatewayOrigin);
  }

  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const c of cookies) {
    const rewritten = rewriteSetCookie(c);
    if (rewritten) out.append("set-cookie", rewritten);
  }

  // Caching: everything here sits behind a per-visitor session, so never allow shared caches.
  const contentType = out.get("content-type") || "";
  if (contentType.toLowerCase().startsWith("text/event-stream")) {
    out.set("cache-control", "no-store, no-transform");
  } else {
    let cc = out.get("cache-control");
    if (!cc) cc = "private, no-cache";
    else {
      cc = cc.replace(/\bpublic\b/gi, "private").replace(/(^|,)\s*s-maxage\s*=\s*\d+/gi, "$1").replace(/^\s*,\s*/, "").trim();
      if (!/\b(private|no-store)\b/i.test(cc)) cc = cc ? `${cc}, private` : "private";
    }
    out.set("cache-control", cc);
  }
  const vary = out.get("vary");
  if (!vary) out.set("vary", "Cookie");
  else if (vary.trim() !== "*" && !/\bcookie\b/i.test(vary)) out.set("vary", `${vary}, Cookie`);

  if (res.status === 101) {
    if (!res.webSocket) throw new ProxyError("no websocket");
    return new Response(null, { status: 101, webSocket: res.webSocket });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}

export async function proxy(request, config, gatewayUrl, { websocket = false } = {}) {
  const upstreamRequest = buildUpstreamRequest(request, config, gatewayUrl, { websocket });
  const timeoutMs = !websocket && Number.isFinite(config.upstreamTimeoutMs) ? config.upstreamTimeoutMs : 0;
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(new UpstreamTimeoutError()), timeoutMs) : null;
  try {
    const fetchInit = {
      // Never store personalised, session-gated responses at Cloudflare's edge.
      cf: { cacheTtlByStatus: { "100-599": -1 } },
    };
    if (controller) fetchInit.signal = controller.signal;
    const res = await globalThis.fetch(upstreamRequest, fetchInit);
    return transformResponse(res, config, gatewayUrl, upstreamRequest.url);
  } catch (err) {
    if (controller?.signal.aborted) {
      throw new UpstreamTimeoutError();
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
