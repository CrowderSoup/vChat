// Generate web_assets.mjs from two SvelteKit build-web directories (old API build and new API build).
// Usage: node dev/build_web.mjs OLD_BUILD_DIR NEW_BUILD_DIR
// Files are gzip-compressed and shared once; old/new overrides are kept separately. The old-origin
// index is wrapped with the read-only device probe and moved notice, and each origin gets its CSP.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [oldDir, newDir] = process.argv.slice(2);
if (!oldDir || !newDir) { console.error("usage: node dev/build_web.mjs OLD_DIR NEW_DIR"); process.exit(2); }
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".wasm": "application/wasm", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function walk(dir, base = "") {
	const out = {};
	for (const name of fs.readdirSync(path.join(dir, base)).sort()) {
		const rel = base ? `${base}/${name}` : name;
		const full = path.join(dir, rel);
		if (fs.statSync(full).isDirectory()) Object.assign(out, walk(dir, rel));
		else out[rel] = fs.readFileSync(full);
	}
	return out;
}
const oldFiles = walk(oldDir);
const newFiles = walk(newDir);
const shared = {}, oldOnly = {}, newOnly = {};
const asset = (bytes, rel) => ({ type: types[path.extname(rel)] ?? "application/octet-stream", size: bytes.length, gz: zlib.gzipSync(bytes, { level: 9 }).toString("base64") });
for (const rel of Object.keys(oldFiles)) {
	if (rel === "index.html") continue;
	if (newFiles[rel] && oldFiles[rel].equals(newFiles[rel])) shared[rel] = asset(oldFiles[rel], rel);
	else oldOnly[rel] = asset(oldFiles[rel], rel);
}
for (const rel of Object.keys(newFiles)) {
	if (rel === "index.html") continue;
	if (oldFiles[rel] && oldFiles[rel].equals(newFiles[rel])) continue;
	if (!oldOnly[rel] || !newFiles[rel].equals(oldFiles[rel])) newOnly[rel] = asset(newFiles[rel], rel);
}
const inlineScript = (html) => {
	const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
	if (matches.length !== 1) throw new Error(`expected one inline script, found ${matches.length}`);
	return matches[0][1];
};
const hash = (text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const policy = (script, connect) => [
	"default-src 'none'",
	`script-src 'self' 'wasm-unsafe-eval' ${hash(script)}`,
	"worker-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self'",
	"manifest-src 'self'",
	`connect-src 'self' ${connect}`,
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");

const oldIndexRaw = oldFiles["index.html"].toString("utf8");
const newIndex = newFiles["index.html"].toString("utf8");
const oldOrig = inlineScript(oldIndexRaw).replaceAll("document.currentScript.parentElement", "__vchatEl");
const newOrig = inlineScript(newIndex);
const probe = `
(function () {
  var __vchatEl = document.currentScript ? document.currentScript.parentElement : null;
  var __origin = document.documentElement.getAttribute("data-vchat-new-origin") || "";
  async function probe() {
    try {
      if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return false;
      var dbs = await indexedDB.databases();
      if (!Array.isArray(dbs) || !dbs.some(function (d) { return d && d.name === "vchat"; })) return false;
      var kept = await new Promise(function (resolve) {
        var req;
        try { req = indexedDB.open("vchat"); } catch (e) { resolve(null); return; }
        req.onupgradeneeded = function () { try { req.transaction.abort(); } catch (e) {} resolve(null); };
        req.onerror = function () { resolve(null); };
        req.onsuccess = function () {
          var db = req.result;
          try {
            if (!db.objectStoreNames.contains("vault")) { db.close(); resolve(null); return; }
            var tx = db.transaction("vault", "readonly");
            var get = tx.objectStore("vault").get("session");
            get.onsuccess = function () { var v = get.result; try { db.close(); } catch (e) {} resolve(v || null); };
            get.onerror = function () { try { db.close(); } catch (e) {} resolve(null); };
          } catch (e) { try { db.close(); } catch (e2) {} resolve(null); }
        };
      });
      if (!kept || !kept.wrap || !kept.iv || !kept.sealed || typeof kept.used !== "number") return false;
      if (Date.now() - kept.used > 14 * 24 * 60 * 60 * 1000) return false;
      if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") return false;
      var root = await navigator.storage.getDirectory();
      var has = false;
      for await (var pair of root.entries()) {
        var name = pair[0];
        if (/(vchat|files|sqlite|sahpool)/i.test(name) || /\\.(db|sqlite|wal|shm)(-|$)/i.test(name)) { has = true; break; }
      }
      return has;
    } catch (e) { return false; }
  }
  probe().then(function (ok) {
    if (!ok) {
      if (__origin) location.replace(__origin + location.pathname + location.search + location.hash);
      return;
    }
    try {
      var bar = document.createElement("div");
      bar.id = "vchat-moved-notice";
      bar.setAttribute("role", "status");
      bar.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:12px 16px;background:#1D2630;color:#FFFDFA;font:600 14px/1.4 system-ui,sans-serif;text-align:center;box-shadow:0 -4px 18px rgba(0,0,0,.25)";
      bar.append("vChat has moved to ");
      var a = document.createElement("a");
      a.href = __origin + "/";
      a.textContent = __origin.replace(/^https?:\\/\\//, "");
      a.style.cssText = "color:#8FE4DE;text-decoration:underline";
      bar.append(a);
      bar.append(". This browser's device and chats stay here; sign in at the new address as a new browser device if you want to move.");
      document.body.appendChild(bar);
    } catch (e) {}
    try {
${oldOrig}
    } catch (e) { console.error(e); }
  });
})();`;
const oldIndex = oldIndexRaw.replace(/<html lang="en">/, '<html lang="en" data-vchat-new-origin="__VCHAT_NEW_ORIGIN__">').replace(/<script>[\s\S]*?<\/script>/, () => `<script>${probe}</script>`);
const oldCsp = policy(probe, "https://vchat.crowdersoup.com");
const newCsp = policy(newOrig, "https://chat-api.crowder.cloud");
const mod = `// Generated by dev/build_web.mjs from the old and new app/ui build-web outputs.\nexport default ${JSON.stringify({ files: shared, oldFiles: oldOnly, newFiles: newOnly, oldIndex, newIndex, oldCsp, newCsp })};\n`;
fs.writeFileSync(path.join(root, "web_assets.mjs"), mod);
console.log(`wrote web_assets.mjs (${(mod.length / 1024).toFixed(0)} KiB; shared ${Object.keys(shared).length}, old ${Object.keys(oldOnly).length}, new ${Object.keys(newOnly).length})`);
