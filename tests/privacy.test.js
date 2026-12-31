import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

const extension = new URL("../extension/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("manifest.json", extension), "utf8"));
const source = await readFile(new URL("freeze-fix.js", extension), "utf8");

const FORBIDDEN_APIS = {
  network:
    /\b(fetch|XMLHttpRequest|WebSocket|WebTransport|EventSource|sendBeacon|RTCPeerConnection)\b/,
  storage: /\b(localStorage|sessionStorage|indexedDB|caches|cookie|cookieStore)\b/,
  "remote code": /\b(eval|Function|importScripts|import)\b\s*\(/,
  "injected elements": /\b(createElement|innerHTML|outerHTML|insertAdjacentHTML|Image)\b/,
  "page text": /\b(textContent|innerText|getSelection|clipboard)\b/,
  "extension APIs": /\b(chrome|browser)\./,
};

for (const [name, pattern] of Object.entries(FORBIDDEN_APIS)) {
  test(`source never uses ${name}`, () => assert.doesNotMatch(source, pattern));
}

test("source contains no web addresses", () => assert.doesNotMatch(source, /https?:|wss?:/));

test("manifest requests no permissions", () => {
  const requested = Object.keys(manifest).filter((key) => key.includes("permissions"));
  assert.deepEqual(requested, []);
});

test("manifest has no background process", () => assert.equal(manifest.background, undefined));

test("extension runs one script, only on chatgpt.com", () => {
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].matches, ["https://chatgpt.com/*"]);
  assert.deepEqual(manifest.content_scripts[0].js, ["freeze-fix.js"]);
});

test("extension ships no other code", async () => {
  assert.deepEqual((await readdir(extension)).sort(), ["freeze-fix.js", "icons", "manifest.json"]);
});
