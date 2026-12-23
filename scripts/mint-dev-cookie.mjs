// DEV ONLY: mints a valid gateway session cookie from SESSION_SIGNING_KEY in .dev.vars,
// so you can test proxying locally without completing a Turnstile challenge.
// Never run this against production secrets.
import { readFile } from "node:fs/promises";
import { createSessionToken, COOKIE_NAME } from "../src/session.js";

const text = await readFile(new URL("../.dev.vars", import.meta.url), "utf8").catch(() => {
  console.error("No .dev.vars file found. Copy .dev.vars.example to .dev.vars first.");
  process.exit(1);
});
const key = text.split(/\r?\n/).map((l) => l.match(/^SESSION_SIGNING_KEY=(.*)$/)).find(Boolean)?.[1]?.trim();
if (!key || key.length < 32) { console.error("SESSION_SIGNING_KEY missing or shorter than 32 characters in .dev.vars"); process.exit(1); }
console.log(`${COOKIE_NAME}=${await createSessionToken(key, 3600)}`);
