(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const gate = $("gate"), btn = $("enter-btn"), status = $("status"), host = $("ts-widget");
  const MSG = {
    loading: "Loading security check…",
    waiting: "Complete the check above to continue.",
    ready: "Check complete. You can continue.",
    verifying: "Verifying…",
    success: "Verified. Entering…",
    error: "Verification failed. Please complete the check again.",
    unavailable: "The gateway is temporarily unavailable. Please try again shortly.",
    loadfail: "The security check could not load. Check your connection, disable blockers for this site, and reload.",
  };
  const LOAD_TIMEOUT_MS = 15000;
  let token = null, widgetId = null, busy = false, reloadMode = false;
  let scriptReady = false, scriptFailed = false, wantRender = false, loadTimer = null;

  /* ---------- screens (same pattern as the reference theme) ---------- */
  function go(id) {
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("on"));
    $(id).classList.add("on");
    window.scrollTo(0, 0);
    if (id === "entry") {
      wantRender = true;
      maybeRender();
      if (!btn.disabled) btn.focus();
    } else {
      $("start-btn").focus();
    }
  }
  $("start-btn").addEventListener("click", () => go("entry"));
  $("back-btn").addEventListener("click", () => go("land"));

  /* ---------- state helpers ---------- */
  function set(state, msg, btnLabel) {
    gate.dataset.state = state;
    status.textContent = msg;
    if (btnLabel) btn.textContent = btnLabel;
  }
  function shake() {
    gate.classList.remove("shake"); void gate.offsetWidth; gate.classList.add("shake");
  }
  function resetWidget() {
    token = null; btn.disabled = true;
    if (window.turnstile && widgetId !== null) { try { window.turnstile.reset(widgetId); } catch (_) {} }
  }
  function loadFailed() {
    reloadMode = true; btn.disabled = false;
    set("error", MSG.loadfail, "Reload");
  }

  /* ---------- Turnstile ---------- */
  function maybeRender() {
    if (scriptFailed) return loadFailed();
    if (!wantRender || !scriptReady || widgetId !== null) return;
    if (!window.turnstile) return loadFailed();
    clearTimeout(loadTimer);
    reloadMode = false;
    // The standard widget is 300px wide; fall back to the compact one on very narrow cards.
    const size = host.clientWidth >= 300 ? "flexible" : "compact";
    try {
      widgetId = window.turnstile.render(host, {
        sitekey: host.dataset.sitekey,
        action: host.dataset.action,
        theme: "dark",
        size,
        callback: (t) => { token = t; reloadMode = false; btn.disabled = false; set("ready", MSG.ready, "Continue →"); },
        "expired-callback": () => { token = null; btn.disabled = true; set("loading", MSG.waiting, "Continue →"); },
        "timeout-callback": () => { token = null; btn.disabled = true; set("loading", MSG.waiting, "Continue →"); },
        // Turnstile retries some errors by itself; a later success callback clears this state.
        "error-callback": () => { token = null; loadFailed(); },
      });
      set("loading", MSG.waiting, "Continue →");
    } catch (_) {
      loadFailed();
    }
  }

  async function enter() {
    if (reloadMode) { location.reload(); return; }
    if (busy || !token) return;
    busy = true; btn.disabled = true;
    set("verifying", MSG.verifying);
    const next = location.pathname.startsWith("/__gw") ? "/" : location.pathname + location.search;
    try {
      const res = await fetch("/__gw/enter", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, next }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        set("success", MSG.success);
        const dest = typeof data.redirect === "string" && data.redirect.startsWith("/") && !data.redirect.startsWith("//") ? data.redirect : "/";
        setTimeout(() => location.replace(dest), 500);
        return;
      }
      if (res.status === 403) { shake(); set("error", MSG.error, "Continue →"); }
      else { set("unavailable", MSG.unavailable, "Continue →"); }
      resetWidget();
    } catch (_) {
      set("unavailable", MSG.unavailable, "Continue →"); resetWidget();
    }
    busy = false;
  }
  btn.addEventListener("click", enter);

  /* ---------- gem tilt, as in the reference theme ---------- */
  const gem = $("hero-gem");
  if (gem && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.addEventListener("mousemove", (e) => {
      if (!$("land").classList.contains("on")) return;
      gem.style.transform = `perspective(800px) rotateY(${(e.clientX / innerWidth - .5) * 22}deg) rotateX(${-(e.clientY / innerHeight - .5) * 18}deg)`;
    });
  }

  /* ---------- load Turnstile early so it is ready when the visitor clicks Enter ---------- */
  loadTimer = setTimeout(() => { scriptFailed = !scriptReady; if (wantRender) maybeRender(); }, LOAD_TIMEOUT_MS);
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  s.async = true;
  s.onload = () => { scriptReady = true; scriptFailed = false; maybeRender(); };
  s.onerror = () => { clearTimeout(loadTimer); scriptFailed = true; if (wantRender) loadFailed(); };
  document.head.appendChild(s);

  // A visitor who arrived on a deep link (e.g. their session expired mid-visit) goes straight to the check.
  if (location.pathname !== "/") go("entry");
})();
