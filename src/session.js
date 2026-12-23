// Signed, expiring session tokens (HMAC-SHA256 via WebCrypto).
// Token format: v1.<expiryEpochSeconds>.<nonce>.<signature>   (all URL-safe)

export const COOKIE_NAME = "__Host-gw_session";

const enc = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  try {
    const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const keyCache = new Map();
const MAX_CACHED_KEYS = 4;

async function getKey(secret) {
  let key = keyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    if (keyCache.size >= MAX_CACHED_KEYS) {
      keyCache.delete(keyCache.keys().next().value);
    }
    keyCache.set(secret, key);
  }
  return key;
}

export async function createSessionToken(secret, ttlSeconds, nowMs = Date.now()) {
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `v1.${exp}.${nonce}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await getKey(secret), enc.encode(payload)));
  return `${payload}.${b64url(sig)}`;
}

/**
 * Returns true only for a correctly signed, unexpired token. Never throws.
 * Accepts a single secret string or an array of secrets (e.g. [current, previous])
 * to support zero-downtime signing key rotation.
 */
export async function verifySessionToken(secretOrKeys, token, nowMs = Date.now()) {
  try {
    if (typeof token !== "string" || token.length > 256) return false;
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return false;
    const [, expStr, nonce, sigStr] = parts;
    if (!/^\d{1,12}$/.test(expStr) || !nonce) return false;
    const sig = b64urlDecode(sigStr);
    if (!sig || sig.length !== 32) return false;
    const payloadBytes = enc.encode(`v1.${expStr}.${nonce}`);
    const secrets = (Array.isArray(secretOrKeys) ? secretOrKeys : [secretOrKeys]).filter(
      (s) => typeof s === "string" && s.length > 0,
    );
    if (secrets.length === 0) return false;
    let valid = false;
    for (const secret of secrets) {
      // crypto.subtle.verify performs a constant-time comparison.
      if (await crypto.subtle.verify("HMAC", await getKey(secret), sig, payloadBytes)) {
        valid = true;
        break;
      }
    }
    if (!valid) return false;
    return Number(expStr) > Math.floor(nowMs / 1000);
  } catch {
    return false;
  }
}

export function parseCookies(header) {
  const out = new Map();
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (name && !out.has(name)) out.set(name, part.slice(i + 1).trim());
  }
  return out;
}

export function getSessionCookie(request) {
  return parseCookies(request.headers.get("cookie")).get(COOKIE_NAME) ?? null;
}

/** Remove only the gateway's own cookie; every other cookie is forwarded untouched. */
export function stripGatewayCookie(cookieHeader) {
  if (!cookieHeader) return "";
  return cookieHeader
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && p.slice(0, p.indexOf("=") < 0 ? p.length : p.indexOf("=")).trim() !== COOKIE_NAME)
    .join("; ");
}

export function sessionSetCookie(token, ttlSeconds) {
  return `${COOKIE_NAME}=${token}; Max-Age=${ttlSeconds}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export function clearSessionSetCookie() {
  return `${COOKIE_NAME}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;
}
