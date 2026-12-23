// Server-side Cloudflare Turnstile verification (Siteverify API).

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 6000;

/**
 * @returns {Promise<{ok:true} | {ok:false, reason:"rejected"|"hostname"|"action"|"unavailable", codes?:string[]}>}
 */
export async function verifyTurnstile(token, { secret, remoteIp, expectedAction, expectedHostnames }) {
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set("remoteip", remoteIp);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await globalThis.fetch(SITEVERIFY_URL, { method: "POST", body, signal: ac.signal });
  } catch {
    return { ok: false, reason: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) return { ok: false, reason: "unavailable" };

  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  if (data?.success !== true) {
    const codes = Array.isArray(data?.["error-codes"]) ? data["error-codes"].map(String).slice(0, 5) : [];
    return { ok: false, reason: "rejected", codes };
  }
  if (expectedHostnames?.length) {
    const h = typeof data.hostname === "string" ? data.hostname.toLowerCase() : "";
    if (!expectedHostnames.includes(h)) return { ok: false, reason: "hostname" };
  }
  if (expectedAction && data.action !== expectedAction) return { ok: false, reason: "action" };
  return { ok: true };
}
