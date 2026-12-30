// Compare the Worker's server-rendered pages with the old Django templates, normalising only tokens
// (and the one wanted text change, Antigen's name). Also checks the CSS/icon bytes and headers.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(root, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const build = spawnSync("npx", ["artery", "build", "--debug"], { cwd: root, encoding: "utf8", env: { ...process.env, ARTERY_WASM_OPT: "0" } });
if (build.status !== 0) throw new Error(build.stdout + build.stderr);

const dg = spawnSync("uv", ["run", "python", "../worker/dev/pages_django.py"], { cwd: path.join(repo, "server"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (dg.status !== 0) throw new Error(dg.stdout + dg.stderr);
const django = JSON.parse(dg.stdout);

const mf = new Miniflare({
	workers: [{
		config: {
			name: "vchat", compatibilityDate: "2026-12-22",
			env: {
				WEB_ORIGIN: { type: "text", value: "https://chat.example" }, TEST_MODE: { type: "text", value: "1" },
				FILES: { type: "r2", name: "vchat-files" },
				SIGNING_KEY: { type: "text", value: "test-signing-key-0123456789abcdef0123456789abcdef" },
				TEST_KEY: { type: "text", value: "test-test-key" }, LOAD_KEY: { type: "text", value: "l" }, CRON_KEY: { type: "text", value: "c" }, RELEASE_UPLOAD_KEY: { type: "text", value: "r" },
				OIDC_ISSUER: { type: "text", value: "https://id.example" }, OIDC_CLIENT_ID: { type: "text", value: "vchat-client" }, OIDC_CLIENT_SECRET: { type: "text", value: "secret" },
				VCHAT_OLD_API_ORIGIN: { type: "text", value: "" }, VCHAT_NEW_API_ORIGIN: { type: "text", value: "" },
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
const CSRF = "C".repeat(64);
async function call(method, url, body, headers = {}) {
	const h = { ...headers };
	if (method !== "GET" && method !== "HEAD") {
		h["origin"] = "http://vchat";
		if (!h.cookie) h.cookie = `csrftoken=${CSRF}`;
		else if (!h.cookie.includes("csrftoken=")) h.cookie += `; csrftoken=${CSRF}`;
		if (typeof body === "string") h["content-type"] = "application/x-www-form-urlencoded";
	}
	const res = await mf.dispatchFetch("http://vchat" + url, { method, headers: h, body, redirect: "manual" });
	const text = await res.text();
	return { status: res.status, text, headers: Object.fromEntries(res.headers) };
}
async function sql(q) {
	const r = await call("POST", "/api/_test/exec", JSON.stringify({ sql: q }), { "content-type": "application/json", "x-test-key": "test-test-key" });
	assert.equal(r.status, 200, r.text);
}
async function query(q) {
	const r = await call("POST", "/api/_test/query", JSON.stringify({ sql: q }), { "content-type": "application/json", "x-test-key": "test-test-key" });
	assert.equal(r.status, 200, r.text);
	return JSON.parse(r.text);
}
try {
	await sql("INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v");
	// Same made-up data as dev/pages_django.py.
	let r = await call("POST", "/api/_test/seed-account", JSON.stringify({ username: "aaron", first_name: "Aaron", email: "aaron@example.com" }), { "content-type": "application/json", "x-test-key": "test-test-key" });
	assert.equal(r.status, 200, r.text);
	await sql("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('" + sha("session-token") + "', 1, '2025-01-01T00:00:00.000000+00:00', '2030-01-01T00:00:00.000000+00:00')");
	for (const [code, name, platform] of [["SHRN-M53W", "Pixel 8", "android"], ["T498-35WN", "Chrome", "web"], ["BCDF-GHJK", "Denied Phone", "ios"]]) {
		await sql(`INSERT INTO devices_devicelogin (device_code_hash, user_code, name, platform, status, created_at, expires_at) VALUES ('${sha("dc-" + code)}', '${code}', '${name}', '${platform}', 'pending', '2025-01-01T00:00:00.000000+00:00', '2030-01-01T00:00:00.000000+00:00')`);
	}
	await sql("INSERT INTO releases_release (platform, version, version_code, size, sha256, blob_key, created_at, filename) VALUES ('android','0.1.31',31,3,'" + "a".repeat(64) + "','releases/android/vchat-0.1.31.apk','2025-01-01T00:00:00.000000+00:00','vchat-0.1.31.apk')");
	await sql("INSERT INTO releases_release (platform, version, version_code, size, sha256, blob_key, created_at, filename) VALUES ('macos','0.1.50',50,3,'" + "b".repeat(64) + "','releases/macos/vChat-0.1.50-arm64.dmg','2025-01-01T00:00:00.000000+00:00','vChat-0.1.50-arm64.dmg')");
	await sql("INSERT INTO releases_downloadlink (user_id, token, created_at) VALUES (1, 'demo-obtainium-token-123', '2025-01-01T00:00:00.000000+00:00')");

	const session = { cookie: `sessionid=session-token` };
	const pages = [
		["home", "GET", "/", undefined, {}],
		["login_configured", "GET", "/login/", undefined, { cookie: `csrftoken=${CSRF}` }],
		["link_unauth", "GET", "/link", undefined, {}],
		["link_form", "GET", "/link", undefined, { ...session, cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_badformat", "GET", "/link?code=bad", undefined, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_badcode", "GET", "/link?code=ABCD-EFGH", undefined, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_approve", "GET", "/link?code=SHRN-M53W", undefined, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_approve_web", "GET", "/link?code=T498-35WN", undefined, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_done_approved", "POST", "/link", `csrfmiddlewaretoken=${CSRF}&code=SHRN-M53W&decision=approve`, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_done_web", "POST", "/link", `csrfmiddlewaretoken=${CSRF}&code=T498-35WN&decision=approve`, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["link_done_denied", "POST", "/link", `csrfmiddlewaretoken=${CSRF}&code=BCDF-GHJK&decision=deny`, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["app", "GET", "/app", undefined, { cookie: `sessionid=session-token; csrftoken=${CSRF}` }],
		["error", "GET", "/accounts/3rdparty/login/error/", undefined, {}],
		["cancelled", "GET", "/accounts/3rdparty/login/cancelled/", undefined, {}],
		["inactive", "GET", "/accounts/inactive/", undefined, {}],
	];
	const normalize = (html) => html
		.replace(/(name="csrfmiddlewaretoken" value=")[^"]*(")/g, "$1__CSRF__$2")
		.replace(/Antigen/g, "Pocket ID");
	let same = 0;
	for (const [name, method, url, body, headers] of pages) {
		const got = await call(method, url, body, headers);
		const want = django[name];
		const ng = normalize(got.text);
		const nw = normalize(want.html);
		if (got.status !== want.status || ng !== nw) {
			console.log(`DIFF ${name}: status ${got.status} vs ${want.status}, lengths ${got.text.length}/${want.html.length}`);
			const a = ng.split("\n"), b = nw.split("\n");
			for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) { console.log("  first line", i + 1); console.log("  worker:", JSON.stringify(a[i])); console.log("  django:", JSON.stringify(b[i])); break; }
			process.exitCode = 1;
		} else { same++; console.log(`ok   ${name} (${got.status})`); }
		for (const h of ["content-type", "x-frame-options", "x-content-type-options", "referrer-policy", "cross-origin-opener-policy"]) {
			const gv = (got.headers[h] ?? "").toLowerCase();
			const wv = (want.headers[h] ?? "").toLowerCase();
			if (gv !== wv) { console.log(`HDR DIFF ${name} ${h}: ${JSON.stringify(gv)} vs ${JSON.stringify(wv)}`); process.exitCode = 1; }
		}
	}
	// Static files are exact bytes with the expected content types.
	for (const p of ["vchat/vchat.css", "vchat/logo.svg", "vendor/vsuite-theme/fonts.css", "vendor/vsuite-theme/tokens.css", "vendor/vsuite-theme/fonts/plus-jakarta-sans.woff2"]) {
		const res = await mf.dispatchFetch("http://vchat/static/" + p);
		const body = Buffer.from(await res.arrayBuffer());
		const old = fs.readFileSync(path.join(repo, "server", "static", p));
		if (res.status !== 200 || !body.equals(old)) { console.log(`STATIC DIFF ${p}: ${res.status} ${body.length}/${old.length}`); process.exitCode = 1; }
		else console.log(`ok   static /static/${p} (${res.headers.get("content-type")})`);
	}
	console.log(`${same}/${pages.length} pages identical (normalised csrf + Antigen name); headers checked`);
	// Screenshots are made by dev/pages_shots.mjs using an HTTP server around this same Worker.
} finally {
	await mf.dispose();
}
