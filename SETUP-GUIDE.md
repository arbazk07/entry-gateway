# Entry Gateway: Step-by-Step Setup Guide (Windows)

This guide takes you from the zip file to a working gateway in four stages. Each stage must pass before
you move to the next:

| Stage | What you do | Touches the real app? |
|---|---|---|
| 1 | Install tools, unpack, run the automated tests | No |
| 2 | Run the gateway on your PC against a fake ("mock") app | No |
| 3 | Deploy a **test** gateway to `*.workers.dev` pointing at a harmless test site | No |
| 4 | Point the gateway at the real app on your own domain | **Yes, only after you approve** |

Commands are for **Windows PowerShell**. Type them exactly, one block at a time. Lines starting with `#`
are comments and do not need to be typed.

---

## Stage 1: Install, unpack, test

### 1.1 Install Node.js (one time)

1. Go to <https://nodejs.org> and install the **LTS** version (v22.12 or newer; v24 LTS is fine).
   Accept the defaults in the installer.
2. Close every PowerShell window, then open a new one (Start menu → type *PowerShell* → Enter).
3. Check the versions:

```powershell
node -v      # must print v22.12.0 or higher
npm -v
```

> **"running scripts is disabled on this system"?** Run this once, then retry:
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
> ```
> (Alternatively type `npm.cmd` and `npx.cmd` instead of `npm` and `npx`.)

### 1.2 Unpack the project

1. Right-click `entry-gateway.zip` → **Extract All…** → choose `C:\Projects\` → **Extract**.
   You should now have `C:\Projects\entry-gateway\package.json`.
   Avoid paths inside OneDrive if possible; syncing `node_modules` is slow.
2. Open PowerShell in that folder:

```powershell
cd C:\Projects\entry-gateway
dir          # you should see package.json, wrangler.jsonc, src, public, test, scripts ...
```

### 1.3 Install dependencies and run the tests

```powershell
npm ci       # installs the exact versions from package-lock.json (takes 1-2 minutes)
npm test
```

**Expected result:** `Test Files 4 passed (4)` and `Tests 75 passed (75)`.
If anything fails, stop here and send me the output.

---

## Stage 2: Run locally against a fake app

Nothing here contacts the real app. The "upstream" is a tiny mock server on your PC.

### 2.1 Create your local settings file

```powershell
Copy-Item .dev.vars.example .dev.vars
```

Generate a random signing key and copy the output:

```powershell
$b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
```

Open the file:

```powershell
notepad .dev.vars
```

Make it look like this (paste your own random key in the first line), save, and close Notepad:

```ini
SESSION_SIGNING_KEY=<paste the random value you just generated>
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
TURNSTILE_SITE_KEY=1x00000000000000000000AA
UPSTREAM_ORIGIN=http://localhost:8788
ALLOW_INSECURE_LOCAL_UPSTREAM=true
TURNSTILE_EXPECTED_ACTION=
TURNSTILE_EXPECTED_HOSTNAME=
```

The two `1x000…` values are Cloudflare's official **test keys**: the widget always passes, and they work on
`localhost`. `.dev.vars` is git-ignored and is only read on your PC. Never put production secrets in it.

### 2.2 Start the mock app and the gateway (two windows)

**PowerShell window A**: the fake upstream app:

```powershell
cd C:\Projects\entry-gateway
npm run mock-upstream
# → Mock upstream listening on http://localhost:8788   (leave this window open)
```

**PowerShell window B**: the gateway:

```powershell
cd C:\Projects\entry-gateway
npm run dev
# → Ready on http://localhost:8787   (leave this window open)
```

If Windows Firewall asks about Node.js / workerd, **Allow on private networks** is fine (or Cancel; localhost still works).

### 2.3 Automated end-to-end check (third window)

**PowerShell window C**:

```powershell
cd C:\Projects\entry-gateway
npm run smoke
```

**Expected result:** 14 lines starting with `PASS`, then `All smoke checks passed`.

### 2.4 Check it yourself in the browser

Use Chrome, Edge or Firefox (Safari may refuse `__Host-` cookies on plain `http://localhost`).

1. Open a **private/incognito** window and go to <http://localhost:8787/>.
   You should see the themed landing page (*Verify. Then enter.* and the large purple gem).
2. Click **Enter →**. The two-column gate card appears; the test widget shows *Success!*
3. Click **Continue →**. The status says *Verified. Entering…*, then you land on **Mock upstream app**.
   The address bar must still say `localhost:8787`.
4. On the mock app, test each item: **/login** (sets 2 cookies), **/whoami** (shows them),
   **/redirect** (must end at `localhost:8787/landed…`), **client route**, **POST /api/echo**, **Stream /sse**
   (five ticks should appear one by one, not all at once).
5. DevTools (F12) → **Application → Cookies → http://localhost:8787**: you should see `__Host-gw_session`
   (HttpOnly, Secure) plus `auth_token` / `refresh_token` **without** a Domain.
6. Close the private window and open a new one: you see the landing page again (no session).

**Test the failure states** (edit `.dev.vars`, then press `Ctrl+C` in window B and run `npm run dev` again):

| Change in `.dev.vars` | What you should see |
|---|---|
| `TURNSTILE_SITE_KEY=2x00000000000000000000AB` | widget fails → *"The security check could not load…"* + **Reload** |
| `TURNSTILE_SECRET_KEY=2x0000000000000000000000000000000AA` | card shakes → *"Verification failed. Please complete the check again."* |
| stop window A (Ctrl+C), then browse with a valid session | themed *Please try again* page, no hostnames shown |
| `UPSTREAM_ORIGIN=` (empty) | themed 503 page, no setting values shown |

Put the original values back afterwards.

### 2.5 Validate the deploy bundle (does NOT deploy)

```powershell
npm run check
# → Total Upload: ~26 KiB ... --dry-run: exiting now.
```

Stage 2 is done when the smoke test, the browser walk-through and the failure states all behave as described.

---

## Stage 3: Test deployment on `*.workers.dev` (safe test upstream)

Here the gateway runs on Cloudflare for real, but it still points at a **harmless test site**, not your app.

### 3.1 Log Wrangler in to Cloudflare

Create a free account at <https://dash.cloudflare.com/sign-up> if you do not have one, then:

```powershell
npx wrangler login       # a browser tab opens → Allow
npx wrangler whoami      # shows your account name and ID
```

If your account has no `workers.dev` subdomain yet, open the dashboard → **Workers & Pages** once; it asks you
to pick one (e.g. `yourname`). Your test gateway will then be
`https://entry-gateway.yourname.workers.dev`.

### 3.2 Create the Turnstile widget

1. Dashboard → **Turnstile** (left menu; on newer dashboards it is under **Application security → Turnstile**) → **Add widget**.
2. **Widget name:** `Entry gateway`.
3. **Hostnames:** add `entry-gateway.yourname.workers.dev` (your exact test hostname).
   Later you will add your real gateway domain to the same widget.
4. **Widget mode:** **Managed**. Pre-clearance: **No**.
5. Click **Create**. Copy the **Site key** (public) and the **Secret key** (secret; keep it in a password manager).

### 3.3 Put the public settings in `wrangler.jsonc`

```powershell
notepad wrangler.jsonc
```

Edit only the `vars` block (replace the example values with yours):

```jsonc
"vars": {
  "TURNSTILE_SITE_KEY": "0x4AAAAAAA...your-site-key...",
  "TURNSTILE_EXPECTED_ACTION": "enter-gateway",
  "TURNSTILE_EXPECTED_HOSTNAME": "entry-gateway.yourname.workers.dev",
  "SESSION_TTL_SECONDS": "14400",
  "MAX_BODY_BYTES": "10485760"
},
```

Only **public** values go in this file. It is fine to commit it.

### 3.4 Store the three secrets on Cloudflare

Each command asks *"Enter a secret value:"*. Paste the value and press Enter (nothing is printed).
If Wrangler asks whether to create a new Worker called `entry-gateway`, answer **Y**.

```powershell
npx wrangler secret put UPSTREAM_ORIGIN
#   paste a harmless test site, e.g.:  https://example.com
#   (or https://httpbin.org if you want to see echoed requests, or a staging copy of your app)

npx wrangler secret put TURNSTILE_SECRET_KEY
#   paste the Turnstile SECRET key from step 3.2

# generate a NEW random key for Cloudflare (do not reuse the one in .dev.vars):
$b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
npx wrangler secret put SESSION_SIGNING_KEY
#   paste the value printed above

npx wrangler secret list   # shows the three NAMES (never the values)
```

Rules for `UPSTREAM_ORIGIN`: must start with `https://`, no path, no trailing text
(`https://app.example.com` is right; `https://app.example.com/home` is rejected).

**Never** set `ALLOW_INSECURE_LOCAL_UPSTREAM` on Cloudflare.

### 3.5 Deploy the test gateway

```powershell
npm run check     # dry run again with your edited settings
npm run deploy    # uploads the Worker; prints https://entry-gateway.yourname.workers.dev
```

### 3.6 Verify the test gateway

1. Private window → `https://entry-gateway.yourname.workers.dev/` → landing page appears.
2. **Enter →** → the real Turnstile widget runs → **Continue →** → the test site appears, and the address bar
   still shows your `workers.dev` hostname.
3. Without a session, an API-style request is refused:
   ```powershell
   curl.exe -i https://entry-gateway.yourname.workers.dev/anything -H "Accept: application/json"
   # → HTTP/1.1 401 ... "session_required"
   ```
4. Watch live logs while you click around (shows only short reason codes, never tokens or secrets):
   ```powershell
   npx wrangler tail
   ```
   `turnstile: hostname` in the log means `TURNSTILE_EXPECTED_HOSTNAME` does not match the hostname exactly;
   `gateway misconfigured: …` lists the names (not values) of settings that are missing or invalid.

**Stop here.** Stage 4 changes how the real app is reached; please confirm before we continue.

---

## Stage 4: Production (only after your approval)

### 4.1 Prepare the real app first (these are changes on the app side, made by you)

The gateway serves the app on a **new hostname**. Check, in the app's own settings/hosting:

- **Allowed origins / CORS lists** include the gateway hostname (e.g. `https://play.yourdomain.com`).
- **Auth redirect URLs** (e.g. Supabase → Authentication → URL Configuration → *Site URL* and *Redirect URLs*;
  OAuth providers' callback lists) include the gateway hostname.
- **Absolute URLs** in the app's front-end build (e.g. `NEXT_PUBLIC_SITE_URL`, `VITE_*` URLs) either use relative
  paths or the gateway hostname. The gateway does not rewrite page or JavaScript content.
- Browser calls that go **directly** to another service (e.g. `*.supabase.co`, an AI API) do not pass through
  the gateway. They keep working, but they are visible in the browser and are not protected by Turnstile.

### 4.2 Attach your domain

Your domain must be on Cloudflare (Dashboard → **Add a domain**, then change nameservers at your registrar).
Then either:

- Dashboard → **Workers & Pages → entry-gateway → Settings → Domains & Routes → Add → Custom domain** →
  `play.yourdomain.com`; **or**
- add this line to `wrangler.jsonc` (top level) and deploy:
  ```jsonc
  "routes": [{ "pattern": "play.yourdomain.com", "custom_domain": true }],
  ```

Optionally turn off the `workers.dev` address afterwards (Settings → Domains & Routes) so only your domain is used.

### 4.3 Switch the settings to production

1. Turnstile widget → **Settings → Hostnames** → add `play.yourdomain.com`.
2. `wrangler.jsonc` → `"TURNSTILE_EXPECTED_HOSTNAME": "play.yourdomain.com"`
   (comma-separate if you keep the workers.dev name too: `"play.yourdomain.com,entry-gateway.yourname.workers.dev"`).
3. Point the gateway at the real app:
   ```powershell
   npx wrangler secret put UPSTREAM_ORIGIN    # paste https://<the real app host>
   ```
4. Deploy:
   ```powershell
   npm run check
   npm run deploy
   ```

### 4.4 Cloudflare security settings for the gateway domain

- **Security → WAF → Rate limiting rules → Create rule**
  - Rule 1: *URI Path* equals `/__gw/enter` **and** *Request Method* equals `POST` → 10 requests / 1 minute per IP → **Block** (or Managed Challenge).
  - Rule 2 (optional): whole site, a generous per-IP limit that suits your event (e.g. 600 / minute).
- **Security → Bots**: turn on **Bot Fight Mode**.
- **SSL/TLS → Overview**: **Full (strict)**. **SSL/TLS → Edge Certificates**: **Always Use HTTPS** on.

### 4.5 Recommended: make the app refuse traffic that bypasses the gateway

The gateway hides the app's address from normal browsing, but anyone who learns that address can still visit
it directly. To close that path:

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
npx wrangler secret put UPSTREAM_SHARED_SECRET     # paste the value above
npm run deploy
```

The gateway now adds the header `x-gateway-auth: <value>` to every request it forwards. Then configure the
**app's host** (e.g. a Cloudflare WAF rule on the app's zone, a Vercel/Netlify middleware, or server code) to
**reject requests without that header**. Until that rule exists on the app side, this setting changes nothing.

### 4.6 Final acceptance (with a test team account)

Work through **README.md → Manual acceptance checklist**: address bar, Network tab (filter by the real app's
hostname), assets, sign-in/sign-out, deep links and refresh, API calls, chat streaming, WebSockets (if used),
caching headers, and the error page with the app stopped.

---

## Day-to-day operations

| Task | Command / action |
|---|---|
| See live logs | `npx wrangler tail` |
| Change a public setting | edit `wrangler.jsonc` → `npm run deploy` |
| Change a secret | `npx wrangler secret put NAME` (takes effect immediately; no deploy needed) |
| Sign everyone out | `npx wrangler secret put SESSION_SIGNING_KEY` with a new random value |
| Roll back a bad deploy | `npx wrangler deployments list` → `npx wrangler rollback` |
| Take the gateway offline | Dashboard → Worker → Settings → Domains & Routes → remove the domain |

## Troubleshooting

| Symptom | Likely cause → fix |
|---|---|
| `npm` is "not recognized" | Node.js not installed or PowerShell not reopened → reinstall, open a new window |
| "running scripts is disabled" | see the note in 1.1 (`Set-ExecutionPolicy … RemoteSigned`) |
| `npm ci` fails with an engine error | Node too old → install Node 22.12+ LTS |
| Gateway page says *temporarily unavailable* (503) on load | a setting is missing/invalid → `npx wrangler tail` shows its **name**; fix with `secret put` or `wrangler.jsonc` |
| Widget shows an error / *could not load* | hostname not listed on the Turnstile widget, wrong site key, or an ad-blocker blocking `challenges.cloudflare.com` |
| *Verification failed* every time | wrong secret key, or `TURNSTILE_EXPECTED_HOSTNAME` / `ACTION` mismatch (log says `hostname` or `action`) |
| Verified but immediately back on the landing page | browser blocked the cookie: use HTTPS (or Chrome/Edge/Firefox on localhost), check the system clock |
| App loads but login fails | app-side allowed origins / redirect URLs do not include the gateway hostname (4.1) |
| API calls return 401 after some hours | the session expired (`SESSION_TTL_SECONDS`) → reload the page and verify again |
| Upload fails with 413 / 502 | body larger than `MAX_BODY_BYTES` → raise it in `wrangler.jsonc` |
| Local only: very large upload shows 500 instead of 413 | quirk of the local dev server when a request is refused before its body is read; production returns 413 |
| `npm run dev` says port 8787 is in use | another `wrangler dev` is running → close it, or `npx wrangler dev --port 8790` |
