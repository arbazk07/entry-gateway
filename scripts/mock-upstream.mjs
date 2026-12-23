// Local stand-in for the real upstream application. FOR TESTING ONLY.
// Run:  npm run mock-upstream   (listens on http://localhost:8788)
import http from "node:http";

const PORT = Number(process.env.PORT || 8788);
const ORIGIN = `http://localhost:${PORT}`;

const page = (body) => `<!doctype html><meta charset="utf-8"><title>Mock upstream</title>
<link rel="stylesheet" href="/static/app.css"><body style="font:16px system-ui;padding:2rem">${body}<script src="/static/app.js"></script>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN);
  const send = (status, body, headers = {}) => { res.writeHead(status, headers); res.end(body); };

  if (url.pathname === "/") {
    return send(200, page(`<h1>Mock upstream app</h1><ul>
      <li><a href="/login">/login</a> (sets cookies)</li><li><a href="/whoami">/whoami</a> (shows cookies)</li>
      <li><a href="/redirect">/redirect</a> (absolute redirect)</li><li><a href="/deep/client/route">client route</a></li>
      <li><button id="e">POST /api/echo</button> <button id="s">Stream /sse</button> <pre id="out"></pre></li></ul>`),
      { "content-type": "text/html", "x-powered-by": "MockExpress", "cache-control": "public, max-age=60" });
  }
  if (url.pathname === "/static/app.js") {
    return send(200, `document.getElementById('e').onclick=async()=>{const r=await fetch('/api/echo?x=1',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({hello:'world'})});out.textContent=await r.text()};
document.getElementById('s').onclick=async()=>{out.textContent='';const r=await fetch('/sse');const rd=r.body.getReader();for(;;){const {done,value}=await rd.read();if(done)break;out.textContent+=new TextDecoder().decode(value)}};`, { "content-type": "text/javascript" });
  }
  if (url.pathname === "/static/app.css") return send(200, "h1{color:#6d3fd6}", { "content-type": "text/css" });
  if (url.pathname === "/login") {
    res.writeHead(200, { "content-type": "text/plain", "set-cookie": [
      `auth_token=abc123; Path=/; HttpOnly; SameSite=Lax; Domain=localhost`,
      `refresh_token=def456; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`] });
    return res.end("logged in (two cookies set)");
  }
  if (url.pathname === "/whoami") return send(200, `cookies seen by upstream: ${req.headers.cookie || "(none)"}`, { "content-type": "text/plain" });
  if (url.pathname === "/redirect") return send(302, "", { location: `${ORIGIN}/landed?from=redirect` });
  if (url.pathname === "/landed") return send(200, page("<h1>Landed after redirect</h1>"), { "content-type": "text/html" });
  if (url.pathname.startsWith("/deep/")) return send(200, page(`<h1>Client route ${url.pathname}</h1>`), { "content-type": "text/html" });
  if (url.pathname === "/boom") return send(500, "mock upstream error", { "content-type": "text/plain" });
  if (url.pathname === "/api/echo") {
    const chunks = []; for await (const c of req) chunks.push(c);
    return send(200, JSON.stringify({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString(),
      cookie: req.headers.cookie ?? null, origin: req.headers.origin ?? null, referer: req.headers.referer ?? null,
      forwardedHost: req.headers["x-forwarded-host"] ?? null, contentType: req.headers["content-type"] ?? null }, null, 2),
      { "content-type": "application/json" });
  }
  if (url.pathname === "/sse") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let n = 0; const t = setInterval(() => { res.write(`data: tick ${++n}\n\n`); if (n >= 5) { clearInterval(t); res.end(); } }, 500);
    req.on("close", () => clearInterval(t)); return;
  }
  send(404, "not found", { "content-type": "text/plain" });
});
server.listen(PORT, () => console.log(`Mock upstream listening on ${ORIGIN}`));
