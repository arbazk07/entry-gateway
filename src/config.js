// Configuration parsing and validation. Errors name the offending setting only,
// never its value, so secrets and the upstream origin cannot leak through them.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_ACTION = "enter-gateway";

const str = (v) => (typeof v === "string" ? v.trim() : "");

function parseUpstreamOrigin(raw, allowLocalHttp) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") return null;
  if (u.protocol === "https:") return u.origin;
  if (u.protocol === "http:" && allowLocalHttp && LOCAL_HOSTS.has(u.hostname)) return u.origin;
  return null;
}

function parseIntInRange(raw, fallback, min, max) {
  if (raw === undefined || raw === null || str(String(raw)) === "") return fallback;
  const s = str(String(raw));
  if (!/^\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  return n >= min && n <= max ? n : null;
}

/** @returns {{ok:true, config:object} | {ok:false, problems:string[]}} */
export function parseConfig(env, requestHost) {
  const problems = [];

  const siteKey = str(env.TURNSTILE_SITE_KEY);
  if (!siteKey) problems.push("TURNSTILE_SITE_KEY");
  else if (!/^[0-9A-Za-z_-]{8,100}$/.test(siteKey)) problems.push("TURNSTILE_SITE_KEY(format)");

  const secret = str(env.TURNSTILE_SECRET_KEY);
  if (!secret) problems.push("TURNSTILE_SECRET_KEY");

  const signingKey = typeof env.SESSION_SIGNING_KEY === "string" ? env.SESSION_SIGNING_KEY : "";
  if (signingKey.length < 32) problems.push("SESSION_SIGNING_KEY(min 32 chars)");

  const previousSigningKey = typeof env.SESSION_SIGNING_KEY_PREVIOUS === "string" ? env.SESSION_SIGNING_KEY_PREVIOUS : "";
  if (previousSigningKey && previousSigningKey.length < 32) {
    problems.push("SESSION_SIGNING_KEY_PREVIOUS(min 32 chars)");
  }

  const allowLocalHttp = str(env.ALLOW_INSECURE_LOCAL_UPSTREAM) === "true";
  const upstreamRaw = str(env.UPSTREAM_ORIGIN);
  let upstreamOrigin = null;
  if (!upstreamRaw) problems.push("UPSTREAM_ORIGIN");
  else {
    upstreamOrigin = parseUpstreamOrigin(upstreamRaw, allowLocalHttp);
    if (!upstreamOrigin) problems.push("UPSTREAM_ORIGIN(must be an https origin with no path)");
    else if (requestHost && new URL(upstreamOrigin).host === requestHost) {
      problems.push("UPSTREAM_ORIGIN(points at the gateway itself)");
      upstreamOrigin = null;
    }
  }

  const ttl = parseIntInRange(env.SESSION_TTL_SECONDS, 14400, 60, 604800);
  if (ttl === null) problems.push("SESSION_TTL_SECONDS(60-604800)");

  const maxBody = parseIntInRange(env.MAX_BODY_BYTES, 10485760, 0, 104857600);
  if (maxBody === null) problems.push("MAX_BODY_BYTES");

  const upstreamTimeoutMs = parseIntInRange(env.UPSTREAM_TIMEOUT_MS, 30000, 100, 120000);
  if (upstreamTimeoutMs === null) problems.push("UPSTREAM_TIMEOUT_MS(100-120000)");

  const expectedAction = str(env.TURNSTILE_EXPECTED_ACTION);
  if (expectedAction && !/^[A-Za-z0-9_-]{1,32}$/.test(expectedAction)) {
    problems.push("TURNSTILE_EXPECTED_ACTION(format)");
  }

  const expectedHostnames = str(env.TURNSTILE_EXPECTED_HOSTNAME)
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  const sharedSecret = str(env.UPSTREAM_SHARED_SECRET);
  const sharedHeader = (str(env.UPSTREAM_SHARED_SECRET_HEADER) || "x-gateway-auth").toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(sharedHeader)) problems.push("UPSTREAM_SHARED_SECRET_HEADER(format)");

  if (problems.length) return { ok: false, problems };

  return {
    ok: true,
    config: {
      siteKey,
      turnstileSecret: secret,
      signingKey,
      previousSigningKey,
      signingKeys: previousSigningKey ? [signingKey, previousSigningKey] : [signingKey],
      upstreamOrigin,
      sessionTtl: ttl,
      maxBodyBytes: maxBody,
      upstreamTimeoutMs,
      expectedAction,
      widgetAction: expectedAction || DEFAULT_ACTION,
      expectedHostnames,
      sharedSecret,
      sharedHeader,
    },
  };
}
