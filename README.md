# Entry Gateway (Cloudflare Worker)

A security-conscious **entry gateway and reverse proxy**. Visitors see a themed landing page, pass a
Cloudflare Turnstile check, receive a short-lived signed session cookie, and are then proxied to an
existing externally hosted web application **on the gateway's own hostname**.

It is a standalone project: no database, no accounts, and it never touches the upstream application's code.

> **Important honesty note.** This gateway hides the upstream URL from normal browsing and keeps
> unverified visitors from reaching the upstream *through the gateway*. It does **not** make the upstream
> origin secret, and it does **not** protect the origin from direct attack if its address is discovered
> (certificate transparency logs, DNS history, front-end bundles, error pages, etc.). See
> [Limitations](#6-assumptions-and-known-limitations) and [Hardening the origin](#hardening-the-origin).

> **New here? Start with [SETUP-GUIDE.md](SETUP-GUIDE.md)**, a step-by-step walkthrough from unzip to deployment.

---

## 1. File tree

```
entry-gateway/
├── package.json
├── wrangler.jsonc            # Worker config: assets, PUBLIC vars only
├── vitest.config.js
├── .gitignore
├── .dev.vars.example         # placeholders only → copy to .dev.vars (git-ignored)
├── README.md
├── SETUP-GUIDE.md            # step-by-step Windows setup, stage by stage
├── REVIEW-NOTES.md           # what the design/security review changed
├── src/
│   ├── index.js              # router: landing, /__gw/enter, session gate, proxy dispatch
│   ├── config.js             # validation of settings (errors never include values)
│   ├── session.js            # HMAC-SHA256 signed expiring session cookie
│   ├── turnstile.js          # server-side Siteverify call
│   ├── proxy.js              # request/response rewriting, cookies, redirects, caching
│   └── responses.js          # generic gateway-generated responses and CSP
├── licenses/                 # SIL OFL licences for the two bundled fonts
├── public/__gw/
│   ├── landing.html          # themed landing page (site key injected by the Worker)
│   └── static/
│       ├── gateway.css, gateway.js, favicon.svg
│       └── fonts/            # self-hosted Big Shoulders Display + Inter (woff2)
├── scripts/
│   ├── mock-upstream.mjs     # local fake upstream app for testing
│   ├── mint-dev-cookie.mjs   # DEV ONLY: mint a session cookie from .dev.vars
│   └── smoke.mjs             # end-to-end checks against `wrangler dev`
└── test/                     # vitest suites (config, session, gateway, hardening)
```

## 2. How it works (plain English)

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Entry Gateway (Worker)
    participant T as Cloudflare Turnstile
    participant U as Hidden Upstream

    B->>W: GET / (no valid session cookie)
    W-->>B: 200 Landing page + strict CSP + self-hosted fonts
    B->>T: Complete Turnstile challenge
    T-->>B: Challenge token
    B->>W: POST /__gw/enter { token, next }
    Note over W: Optional ENTER_RATE_LIMITER check (429)
    W->>T: Server-side Siteverify
    T-->>W: { success: true }
    W-->>B: 200 + Set-Cookie: __Host-gw_session (HMAC-SHA256)
    B->>W: Subsequent requests + __Host-gw_session
    Note over W: Verify HMAC (current or previous key) + strip gateway cookie
    W->>U: Reverse-proxy request (with UPSTREAM_TIMEOUT_MS abort)
    U-->>W: Upstream response
    W-->>B: Rewritten headers/cookies (origin hidden)
```

1. A visitor opens `https://your-gateway.example/`. The Worker checks for the cookie `__Host-gw_session`.
2. **No valid cookie** → the Worker returns the landing page (browser navigations) or a `401` JSON error
   (API-style requests). The upstream is **never contacted**.
3. The landing page mirrors the supplied theme: a hero screen with an **Enter →** button, then the
   theme's two-column gate card with the Turnstile widget. When the check completes, the visitor clicks **Continue →**.
   (Visitors arriving on a deep link, e.g. after their session expired, go straight to the gate card.)
4. The page `POST`s the Turnstile token to `/__gw/enter`. The Worker sends it, with the secret key, to
   Cloudflare's Siteverify API, and checks `success`, plus the hostname and action when configured.
5. On success the Worker sets a cookie containing `expiry.nonce.HMAC-SHA256(signature)` signed with
   `SESSION_SIGNING_KEY` (`Secure; HttpOnly; SameSite=Lax; Path=/`, expiry `SESSION_TTL_SECONDS`),
   and answers with a same-origin relative path. The browser navigates there.
6. **Valid cookie** → every request is proxied to `UPSTREAM_ORIGIN`. Only the **path and query** come from
   the visitor; the host always comes from configuration, so this cannot be used as an open proxy.
   Along the way the Worker: removes its own cookie before forwarding, rewrites `Origin`/`Referer` to the
   upstream's own origin (so the app's CSRF checks keep working), rewrites `Location` redirects back to
   the gateway host, strips `Domain=` from upstream `Set-Cookie` (so cookies work on the gateway host,
   keeping multiple `Set-Cookie` headers intact), forces `private` caching, and streams bodies without buffering.

`/__gw/*` is reserved for the gateway itself and is never forwarded.

For state-changing methods, the gateway rejects cross-origin requests and requests lacking same-origin browser metadata. WebSocket upgrades require an exact same-origin `Origin` header.

## 3. Public vs. secret values

| Setting | Kind | Where to set it |
|---|---|---|
| `TURNSTILE_SITE_KEY` | **Public** (it is embedded in the page) | `wrangler.jsonc` → `vars` |
| `TURNSTILE_EXPECTED_ACTION` | Public | `wrangler.jsonc` → `vars` (default `enter-gateway`) |
| `TURNSTILE_EXPECTED_HOSTNAME` | Public | `wrangler.jsonc` → `vars` (your gateway hostname, comma-separated if several) |
| `SESSION_TTL_SECONDS` | Public | `wrangler.jsonc` → `vars` (60–604800, default 14400 = 4 h) |
| `MAX_BODY_BYTES` | Public | `wrangler.jsonc` → `vars` (request body cap, default 10 MB; applies to declared and chunked bodies) |
| `TURNSTILE_SECRET_KEY` | **SECRET** | `wrangler secret put` |
| `SESSION_SIGNING_KEY` | **SECRET** (≥ 32 random chars) | `wrangler secret put` |
| `UPSTREAM_ORIGIN` | **Treated as secret** (never in source/HTML/JS) | `wrangler secret put` — an `https://host` origin with no path |
| `UPSTREAM_SHARED_SECRET` | SECRET, optional | `wrangler secret put` — see [Hardening](#hardening-the-origin) |
| `UPSTREAM_SHARED_SECRET_HEADER` | Public, optional | header name, default `x-gateway-auth` |
| `ALLOW_INSECURE_LOCAL_UPSTREAM` | **Local dev only** | `.dev.vars` only. Never set in production |

> `wrangler deploy` overwrites dashboard-edited **vars** with those in `wrangler.jsonc`, so keep public vars
> in the file. Secrets are stored separately and are not overwritten.

## 4. Windows PowerShell: commands in order

Prerequisites: [Node.js LTS](https://nodejs.org) **v22.12 or newer** (Wrangler 4 and Vitest 5 require it) and a free Cloudflare account.

> If PowerShell says *"running scripts is disabled on this system"* when you run `npm`, run once:
> `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned` (or use `npm.cmd` / `npx.cmd`).

```powershell
# 1. Go to the project folder and install dependencies
cd C:\path\to\entry-gateway
npm install

# 2. Run the automated tests
npm test

# 3. Create your local-only settings file
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars        # fill in values (see Staged test plan for local values)

# 4. Local run (two terminals)
npm run mock-upstream    # terminal A: fake upstream on http://localhost:8788
npm run dev              # terminal B: gateway on http://localhost:8787

# 5. (optional, terminal C) automated end-to-end checks against the local run
npm run smoke

# 6. Validate the deploy bundle WITHOUT deploying
npm run check
```

Generate a strong signing key (PowerShell 5.1 and 7):

```powershell
$b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
```

**Production steps: only after you have approved production integration:**

```powershell
npx wrangler login
npx wrangler secret put UPSTREAM_ORIGIN          # paste e.g. https://your-upstream.example (prompted, not echoed to logs)
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put SESSION_SIGNING_KEY
# edit wrangler.jsonc: TURNSTILE_SITE_KEY, TURNSTILE_EXPECTED_HOSTNAME (and a route, below)
npm run deploy
```

Attach a hostname by adding a custom domain in the dashboard (**Workers & Pages → your Worker → Settings →
Domains & Routes**) or in `wrangler.jsonc`: `"routes": [{ "pattern": "gateway.example.com", "custom_domain": true }]`.

### Create the Turnstile widget

1. Cloudflare dashboard → **Turnstile** → **Add widget**.
2. **Hostname management**: add the gateway hostname(s) only (your custom domain, and `*.workers.dev` hostname if you test there).
3. Mode: **Managed**. Create it, then copy the **Site key** (public → `wrangler.jsonc`) and **Secret key**
   (secret → `wrangler secret put TURNSTILE_SECRET_KEY`).
4. Set `TURNSTILE_EXPECTED_HOSTNAME` to the same hostname so tokens minted for other sites are rejected.

### Rate limiting and security rules (configure separately)

The Worker deliberately has **no in-memory rate limiter** (per-isolate counters are not globally reliable).
Use Cloudflare's edge features on the gateway zone (availability varies by plan):

- **Security → WAF → Rate limiting rules**: rule 1 - `URI Path equals /__gw/enter` and `Method equals POST`,
  e.g. 10 requests / 1 min per IP, action *Block* or *Managed Challenge*. Rule 2 - a generous whole-site limit
  per IP suited to your traffic.
- **Security → Bots**: enable Bot Fight Mode / Super Bot Fight Mode where available.
- **SSL/TLS**: mode *Full (strict)*; enable *Always Use HTTPS*.
- Optionally add a **WAF custom rule** to challenge or block unwanted countries/ASNs.

### Hardening the origin

URL masking is not access control for the origin. To make direct access to the upstream fail:

- Set `UPSTREAM_SHARED_SECRET`: the gateway adds `x-gateway-auth: <secret>` to every upstream request
  (client-supplied copies are stripped). Have the upstream/host/CDN **require** that header. This needs a
  change or rule **on the upstream side**, which this project does not do.
- If the upstream is behind Cloudflare, add a WAF rule there that blocks requests missing the header (or use
  Authenticated Origin Pulls / Cloudflare Access service tokens).
- Use an unguessable, non-public upstream hostname and avoid publicly logged certificates where possible.

## 5. Test status and how to test

`npm test` runs 75 tests (Node + vitest) covering: landing without session; missing / garbage / expired /
wrong-key / tampered cookies; Turnstile success, failure, wrong hostname/action, outage, oversized token;
open-redirect attempts in `next`; fixed-origin enforcement and config validation; path and query
preservation; host-steering attempts; chunked-body size cap; self-hosted theme assets and a strict
landing-page CSP; styled error page even when misconfigured; redirect rewriting; multiple `Set-Cookie` handling; gateway-cookie
stripping; caching downgrades; SSE passthrough without buffering; generic 502 / 503 with no origin
disclosure; and secret-free logging.

`npm run smoke` repeats the important flows through the **real Workers runtime** (`wrangler dev`) against the
mock upstream.

### Staged test plan (before touching the real upstream)

| Stage | What | How |
|---|---|---|
| 1 | Unit tests | `npm test` |
| 2 | Local gateway + mock upstream, no Turnstile | `.dev.vars`: `UPSTREAM_ORIGIN=http://localhost:8788`, `ALLOW_INSECURE_LOCAL_UPSTREAM=true`. Run `npm run mock-upstream`, `npm run dev`, then `npm run smoke` |
| 3 | Landing page in a browser | Open `http://localhost:8787/` in Chrome/Edge/Firefox. Use Cloudflare's dummy Turnstile keys in `.dev.vars` (site `1x00000000000000000000AA`, secret `1x0000000000000000000000000000000AA`, and blank `TURNSTILE_EXPECTED_ACTION`/`HOSTNAME`). The widget auto-passes; click **Enter →**, then **Continue →**, and browse the mock app. Test the widget-failure state with site key `2x00000000000000000000AB`, and the server-side rejection state with secret `2x0000000000000000000000000000000AA` (restart `npm run dev` after editing `.dev.vars`) |
| 4 | Real Turnstile, deployed to a **test** Worker on `*.workers.dev`, with `UPSTREAM_ORIGIN` pointing at a **throw-away test upstream** (not production) | Real widget and keys, hostname check enabled |
| 5 | Real upstream, only after your approval | Walk the manual checklist below with a test account; start with the shared-secret hardening |

### Manual acceptance checklist

- [ ] **Address bar** stays on the gateway hostname for every page, after login, after redirects, and after reload.
- [ ] **Network tab**: no request to the upstream hostname (filter by its name). Document any that appear (see limitations).
- [ ] **Assets**: JS, CSS, fonts and images load (no 401/CORS/mixed-content errors in Console).
- [ ] **No session** (private window): landing page only; `curl -i https://gateway/api/x` returns `401`.
- [ ] **Turnstile**: success enters; wrong/expired token shows the failure message; blocking `challenges.cloudflare.com` shows the load-failure state.
- [ ] **Session expiry**: after `SESSION_TTL_SECONDS` the landing page returns (try a short TTL in testing).
- [ ] **Authentication**: sign-in works, you stay signed in across reloads, sign-out works. In DevTools → Application → Cookies, upstream cookies are host-only on the gateway host (no `Domain`).
- [ ] **Navigation**: deep links and client-side routes work on refresh; redirects land on the gateway host.
- [ ] **API calls**: POST/PUT/DELETE work, with bodies and correct status codes; file uploads under the size limit work.
- [ ] **Chat-style streaming**: tokens appear progressively (not all at once); the connection survives a long answer; stop/cancel works.
- [ ] **WebSockets** (if the app uses them): connect and stay connected (see limitations).
- [ ] **Caching**: personalised responses show `Cache-Control: private` or `no-store`; nothing from one user appears for another.
- [ ] **Errors**: stop the upstream; the gateway shows a generic message with no hostnames; `View source` of error pages shows nothing identifying.

## 6. Assumptions and known limitations

- **Origin discoverability.** The upstream hostname can be found via DNS/CT logs, or because its **front-end code
  calls it directly**. The gateway deliberately does **not** rewrite HTML/JS/CSS bodies. Blind text replacement
  breaks apps and does not stop determined discovery. Inspect your app's bundles for absolute upstream URLs.
- **Separate backends bypass the gateway.** If the app's browser code calls another host directly (e.g. a hosted
  database/auth/AI API), those calls do **not** go through this gateway, are visible in the browser, and may need
  that service's own CORS/allowed-origin settings to include the gateway hostname.
- **Upstream configuration may need changes**: allowed origins / redirect URLs / cookie domains / CSP that
  reference the upstream hostname must also allow the gateway hostname (e.g., OAuth redirect URIs, CORS lists,
  `NEXT_PUBLIC_*`-style absolute URLs, `Host`-based logic). Absolute URLs embedded in HTML/JSON bodies are not rewritten.
- **WebSockets** are forwarded when the upgrade request carries a valid session and same-origin `Origin`. This
  is implemented but is **not covered by automated tests** (needs a real upstream). Test it explicitly.
- **Session = cookie only.** It is not bound to IP/device and cannot be revoked individually (rotate
  `SESSION_SIGNING_KEY` to invalidate **all** sessions). When it expires, in-flight API calls get `401`;
  the page must be reloaded to re-verify. No sliding expiry.
- **Body limits**: `MAX_BODY_BYTES` is checked against the declared `Content-Length` up front (`413`). Chunked uploads
  without a length are counted while streaming and the upstream request is aborted if they cross the cap (the visitor
  receives `413 too_large`). Cloudflare's plan limits also apply. Request bodies are streamed, never buffered or logged.
- **Upstream timeouts**: `UPSTREAM_TIMEOUT_MS` (default `30000`, range `100`–`120000`) aborts stalled non-WebSocket
  upstream fetches via `AbortController` and returns `504 gateway_timeout`.
- **Zero-downtime key rotation**: Set `SESSION_SIGNING_KEY_PREVIOUS` alongside `SESSION_SIGNING_KEY` when rotating
  secrets so existing cookies remain valid until expiry while new sessions are signed with the current key.
- **Entry rate limiting**: Bind an optional Cloudflare Workers Rate Limiter as `ENTER_RATE_LIMITER` to enforce `429`
  limits on `POST /__gw/enter` before Siteverify is called.
- **Edge caching is disabled** for upstream responses (browser caching still works, as `private`). This costs
  some performance for static assets. Adjust `proxy.js` if you want edge caching for specific public paths.
- **Upstream headers pass through**, including CSP, except those that reveal the upstream or describe the
  connection (`server`, `via`, `x-powered-by`, `alt-svc`, `nel`, `report-to`). The upstream origin is replaced
  by the gateway origin in `Link`, `Refresh`, CSP and `Access-Control-Allow-Origin`. Upstream response *bodies*,
  including its own error pages, are passed through unchanged and may name the upstream.
- `__Host-` cookies need HTTPS (or `localhost` in Chrome/Edge/Firefox; Safari may refuse them on plain-http localhost).
- The theme's fonts (Big Shoulders Display, Inter) are **self-hosted** under `/__gw/static/fonts/` (SIL OFL, see
  `licenses/`), so the landing page makes no request to Google and its CSP allows styles/fonts from `'self'` only.
  The only third party the landing page talks to is `challenges.cloudflare.com` (Turnstile).
- Landing-page branding is intentionally neutral. Edit `public/__gw/landing.html` to taste, but keep upstream
  names and URLs out of it.
- Tested here with Node 22, Wrangler 4.151 (local workerd) and Vitest 5. **Nothing was deployed and no real upstream was contacted.**

## 7. Pre-deployment security checklist

- [ ] `UPSTREAM_ORIGIN`, `TURNSTILE_SECRET_KEY`, `SESSION_SIGNING_KEY` set with `wrangler secret put`, not committed
- [ ] `.dev.vars` is git-ignored and never contains production secrets
- [ ] `ALLOW_INSECURE_LOCAL_UPSTREAM` is **not** set in production
- [ ] `SESSION_SIGNING_KEY` is random and at least 32 characters; stored in a password manager
- [ ] Turnstile widget hostnames list only your gateway host(s); `TURNSTILE_EXPECTED_HOSTNAME` is set
- [ ] Rate-limiting rule on `POST /__gw/enter` created; Bot Fight Mode on; SSL mode Full (strict)
- [ ] `SESSION_TTL_SECONDS` chosen deliberately
- [ ] Upstream origin hardened (shared secret/header check, or access restrictions)
- [ ] Upstream app's allowed origins/redirect URLs/CORS include the gateway hostname
- [ ] Front-end bundles checked for absolute upstream URLs and direct third-party backend calls
- [ ] Workers observability/logging reviewed. The Worker logs only reason codes and error class names
- [ ] Manual acceptance checklist passed against a test upstream first
- [ ] `npm test` and `npm run check` pass; you have reviewed this code and approved production integration


---

## 8. Planned Improvements

### P0 — Critical Hardening
- [x] Return `413 too_large` instead of `502 upstream_unavailable` when chunked streaming uploads exceed `MAX_BODY_BYTES` (`src/proxy.js`, `src/index.js`) with regression test coverage
- [x] Add an `env.production` override block template in `wrangler.jsonc` separating local placeholders from production settings

### P1 — Reliability & Security
- [x] Add configurable `UPSTREAM_TIMEOUT_MS` via `AbortController` (`504 Gateway Timeout` on stalled upstream) in `src/proxy.js`
- [x] Support optional Cloudflare Workers Rate Limiting binding (`ENTER_RATE_LIMITER`) on `POST /__gw/enter`
- [x] Support zero-downtime `SESSION_SIGNING_KEY` rotation (`SESSION_SIGNING_KEY_PREVIOUS`) in `src/session.js`

### P2 — CI/CD & Documentation
- [x] Add GitHub Actions CI (`.github/workflows/ci.yml`) running `npm test` and `npm run check`
- [x] Add a Mermaid request-flow sequence diagram to this README
