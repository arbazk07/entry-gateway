// Helpers for responses the gateway generates itself (never for proxied upstream bodies).

export const LANDING_CSP = [
  "default-src 'none'",
  "script-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "connect-src 'self' https://challenges.cloudflare.com",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

export function jsonResponse(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...BASE_HEADERS,
      ...extra,
    },
  });
}

export function isNavigation(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (request.headers.get("accept") || "").includes("text/html");
}

const MESSAGES = {
  session_required: "Verification is required before continuing.",
  bad_request: "The request could not be processed.",
  not_found: "Not found.",
  method_not_allowed: "Method not allowed.",
  forbidden: "Request not allowed.",
  too_large: "The request is too large.",
  uri_too_long: "The request address is too long.",
  rate_limited: "Too many verification attempts. Please wait a moment and try again.",
  gateway_timeout: "The upstream service took too long to respond. Please try again shortly.",
  upstream_unavailable: "The service is temporarily unavailable. Please try again shortly.",
  not_configured: "The gateway is temporarily unavailable.",
  internal_error: "The gateway is temporarily unavailable.",
};

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Generic, value-free error. Browsers navigating get a small themed page; others get JSON. */
export function errorResponse(request, status, code, extraHeaders = {}) {
  const message = MESSAGES[code] ?? MESSAGES.internal_error;
  if (isNavigation(request)) {
    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Unavailable</title><link rel="icon" href="/__gw/static/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/__gw/static/gateway.css"></head>
<body class="plain"><main class="errpage"><div class="lab">Error ${status}</div>
<h1 class="d">${status >= 500 ? "Please try again" : "Not available"}</h1>
<p class="sub">${escapeHtml(message)}</p><a class="btn" href="/">Back</a></main></body></html>`;
    return new Response(request.method === "HEAD" ? null : html, {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        ...BASE_HEADERS,
        ...extraHeaders,
      },
    });
  }
  return jsonResponse({ ok: false, error: code, message }, status, extraHeaders);
}

export { BASE_HEADERS };
