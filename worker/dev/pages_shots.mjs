// Screenshot the Worker and running Django pages at phone and desktop widths.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { chromium } from "/home/crowdersoup/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(root, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const outDir = path.join(repo, "port", "screenshots");
fs.mkdirSync(outDir, { recursive: true });
const build = spawnSync("npx", ["artery", "build", "--debug"], { cwd: root, encoding: "utf8", env: { ...process.env, ARTERY_WASM_OPT: "0" } });
if (build.status !== 0) throw new Error(build.stdout + build.stderr);

const mf = new Miniflare({
	workers: [{
		config: {
			name: "vchat", compatibilityDate: "2026-12-22",
			env: {
				WEB_ORIGIN: { type: "text", value: "https://chat.example" }, TEST_MODE: { type: "text", value: "1" },
				FILES: { type: "r2", name: "vchat-files" },
				SIGNING_KEY: { type: "text", value: "test-signing-key-0123456789abcdef0123456789abcdef" },
				TEST_KEY: { type: "text", value: "test-test-key" }, LOAD_KEY: { type: "text", value: "l" }, CRON_KEY: { type: "text", value: "c" }, RELEASE_UPLOAD_KEY: { type: "text", value: "r" }, OPS_KEY: { type: "text", value: "o" },
				OIDC_ISSUER: { type: "text", value: "https://id.example" }, OIDC_CLIENT_ID: { type: "text", value: "vchat-client" }, OIDC_CLIENT_SECRET: { type: "text", value: "secret" },
			},
			exports: { Store: { type: "durable-object", storage: "sqlite" } },
			manifest: { mainModule: "worker.js", modules: {
				"worker.js": { type: "esm", contents: read("worker.js").replace("./build/worker.js", "./generated.js") },
				"static_assets.mjs": { type: "esm", contents: read("static_assets.mjs") },
				"web_assets.mjs": { type: "esm", contents: read("web_assets.mjs") },
				"edge/retry.mjs": { type: "esm", contents: read("edge/retry.mjs") },
				"edge/sha256.mjs": { type: "esm", contents: read("edge/sha256.mjs") },
				"vendor/vsuite/js/sse.mjs": { type: "esm", contents: read("vendor/vsuite/js/sse.mjs") },
				"generated.js": { type: "esm", contents: read("build/worker.js") },
				"shim.mjs": { type: "esm", contents: read("build/shim.mjs") },
				"app.wasm": { type: "wasm", contents: fs.readFileSync(path.join(root, "build/app.wasm")) },
			} },
		},
	}],
});
let workerPort;
const workerProxy = http.createServer(async (req, res) => {
	try {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const buf = Buffer.concat(chunks);
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (v === undefined || ["host", "connection", "content-length", "accept-encoding"].includes(k.toLowerCase())) continue;
			headers.set(k, Array.isArray(v) ? v.join(", ") : v);
		}
		const r = await mf.dispatchFetch(`http://127.0.0.1:${workerPort}${req.url}`, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : buf, redirect: "manual" });
		res.statusCode = r.status;
		for (const [k, v] of r.headers) {
			const lk = k.toLowerCase();
			if (["set-cookie", "transfer-encoding", "content-length", "connection", "content-encoding"].includes(lk)) continue;
			res.setHeader(k, v);
		}
		const cookies = r.headers.getSetCookie?.() ?? [];
		if (cookies.length) res.setHeader("set-cookie", cookies);
		res.end(Buffer.from(await r.arrayBuffer()));
	} catch (e) { res.statusCode = 500; res.end(String(e?.stack ?? e)); }
});
await new Promise((resolve) => workerProxy.listen(0, "127.0.0.1", resolve));
workerPort = workerProxy.address().port;
const workerBase = `http://127.0.0.1:${workerPort}`;
// seed Worker
async function wPost(pathname, body, headers = {}) {
	const r = await fetch(workerBase + pathname, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	assert.equal(r.status, 200, await r.text());
}
await wPost("/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" }, { "x-test-key": "test-test-key" });
await wPost("/api/_test/seed-account", { username: "aaron", first_name: "Aaron", email: "aaron@example.com" }, { "x-test-key": "test-test-key" });
async function wExec(sql) { await wPost("/api/_test/exec", { sql }, { "x-test-key": "test-test-key" }); }
await wExec("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('" + sha("session-token") + "', 1, '2025-01-01T00:00:00.000000+00:00', '2030-01-01T00:00:00.000000+00:00')");
for (const [code, name, platform] of [["SHRN-M53W", "Pixel 8", "android"], ["T498-35WN", "Chrome", "web"], ["BCDF-GHJK", "Denied Phone", "ios"]]) {
	await wExec(`INSERT INTO devices_devicelogin (device_code_hash, user_code, name, platform, status, created_at, expires_at) VALUES ('${sha("dc-" + code)}', '${code}', '${name}', '${platform}', 'pending', '2025-01-01T00:00:00.000000+00:00', '2030-01-01T00:00:00.000000+00:00')`);
}
await wExec("INSERT INTO releases_release (platform, version, version_code, size, sha256, blob_key, created_at, filename) VALUES ('android','0.1.31',31,3,'" + "a".repeat(64) + "','releases/android/vchat-0.1.31.apk','2025-01-01T00:00:00.000000+00:00','vchat-0.1.31.apk')");
await wExec("INSERT INTO releases_release (platform, version, version_code, size, sha256, blob_key, created_at, filename) VALUES ('macos','0.1.50',50,3,'" + "b".repeat(64) + "','releases/macos/vChat-0.1.50-arm64.dmg','2025-01-01T00:00:00.000000+00:00','vChat-0.1.50-arm64.dmg')");
await wExec("INSERT INTO releases_downloadlink (user_id, token, created_at) VALUES (1, 'demo-obtainium-token-123', '2025-01-01T00:00:00.000000+00:00')");

// Start Django with the same data.
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "vchat-shots-db-"));
const djangoEnv = { ...process.env, DEBUG: "true", SECRET_KEY: "shots-only", ALLOWED_HOSTS: "127.0.0.1,localhost", DATABASE_URL: `sqlite:///${dbDir}/db.sqlite3`, PUBLIC_URL: workerBase, WEB_ORIGIN: "https://chat.example", POCKET_ID_URL: "https://id.example", POCKET_ID_CLIENT_ID: "vchat-client", POCKET_ID_CLIENT_SECRET: "secret", SENTRY_DSN: "" };
const seed = spawnSync("uv", ["run", "python", "../worker/dev/pages_seed_django.py"], { cwd: path.join(repo, "server"), encoding: "utf8", env: djangoEnv });
if (seed.status !== 0) throw new Error(seed.stdout + seed.stderr);
const { session: djangoSession } = JSON.parse(seed.stdout.trim().split("\n").pop());
const djangoProc = spawn("uv", ["run", "uvicorn", "config.asgi:application", "--host", "127.0.0.1", "--port", "8931", "--log-level", "warning"], { cwd: path.join(repo, "server"), env: djangoEnv, stdio: ["ignore", "ignore", "inherit"], detached: true });
try {
	for (let i = 0; i < 80; i++) { try { if ((await fetch("http://127.0.0.1:8931/healthz")).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
	const browser = await chromium.launch();
	const pages = [
		["home", "/", false], ["login", "/login/", false],
		["link_form", "/link", true], ["link_badcode", "/link?code=ABCD-EFGH", true],
		["link_approve", "/link?code=SHRN-M53W", true], ["link_done", null, true],
		["app", "/app", true], ["error", "/accounts/3rdparty/login/error/", false],
		["cancelled", "/accounts/3rdparty/login/cancelled/", false],
	];
	const viewports = [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 800 }]];
	for (const [site, base, cookie] of [["django", "http://127.0.0.1:8931", djangoSession], ["worker", workerBase, "session-token"]]) {
		for (const [vpName, viewport] of viewports) {
			// Reset the approve code so both viewports show the pending approval page.
			if (site === "django") {
				const db = new DatabaseSync(path.join(dbDir, "db.sqlite3"));
				db.prepare("UPDATE devices_devicelogin SET status='pending', approved_by_id=NULL WHERE user_code='SHRN-M53W'").run();
				db.close();
			} else {
				await wExec("UPDATE devices_devicelogin SET status='pending', approved_by_id=NULL WHERE user_code='SHRN-M53W'");
			}
			const loggedOut = await browser.newContext({ viewport });
			const loggedIn = await browser.newContext({ viewport });
			await loggedIn.addCookies([{ name: "sessionid", value: cookie, url: base }]);
			for (const [name, url, auth] of pages) {
				const ctx = auth ? loggedIn : loggedOut;
				const page = await ctx.newPage();
				if (name === "link_done") {
					await page.goto(base + "/link?code=SHRN-M53W");
					await page.getByRole("button", { name: "Approve" }).click();
					await page.getByText("Go back to vChat").waitFor();
				} else {
					await page.goto(base + url, { waitUntil: "networkidle" });
				}
				await page.screenshot({ path: path.join(outDir, `${site}-${name}-${vpName}.png`) });
				await page.close();
			}
			await loggedOut.close(); await loggedIn.close();
		}
	}
	await browser.close();
	console.log("screenshots written to", outDir, "(" + fs.readdirSync(outDir).length + " files)");
} finally {
	try { process.kill(-djangoProc.pid); } catch {}
	workerProxy.close();
	await mf.dispose();
	fs.rmSync(dbDir, { recursive: true, force: true });
}
