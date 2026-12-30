// Compare the same requests against old Django (temp SQLite) and the Worker (Miniflare).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const b64 = (x) => Buffer.from(x).toString("base64");

function build() {
	const r = spawnSync("npx", ["artery", "build", "--debug"], {
		cwd: root, encoding: "utf8", env: { ...process.env, ARTERY_WASM_OPT: "0" },
	});
	if (r.status !== 0) throw new Error(`artery build failed:\n${r.stdout}\n${r.stderr}`);
}

async function start() {
	const rootJs = read("worker.js").replace("./build/worker.js", "./generated.js");
	const mf = new Miniflare({
		workers: [{
			config: {
				name: "vchat",
				compatibilityDate: "2026-12-22",
				env: {
					WEB_ORIGIN: { type: "text", value: "http://localhost:5175" },
					TEST_MODE: { type: "text", value: "1" },
					FILES: { type: "r2", name: "vchat-files" },
					SIGNING_KEY: { type: "text", value: "test-signing-key-0123456789abcdef0123456789abcdef" },
					RELEASE_UPLOAD_KEY: { type: "text", value: "test-release-key" },
					LOAD_KEY: { type: "text", value: "test-load-key" },
					CRON_KEY: { type: "text", value: "test-cron-key" },
					TEST_KEY: { type: "text", value: "test-test-key" },
				},
				exports: { Store: { type: "durable-object", storage: "sqlite" } },
				manifest: {
					mainModule: "worker.js",
					modules: {
						"worker.js": { type: "esm", contents: rootJs },
						"static_assets.mjs": { type: "esm", contents: read("static_assets.mjs") },
						"web_assets.mjs": { type: "esm", contents: read("web_assets.mjs") },
						"edge/retry.mjs": { type: "esm", contents: read("edge/retry.mjs") },
						"edge/sha256.mjs": { type: "esm", contents: read("edge/sha256.mjs") },
						"vendor/vsuite/js/sse.mjs": { type: "esm", contents: read("vendor/vsuite/js/sse.mjs") },
						"generated.js": { type: "esm", contents: read("build/worker.js") },
						"shim.mjs": { type: "esm", contents: read("build/shim.mjs") },
						"app.wasm": { type: "wasm", contents: fs.readFileSync(path.join(root, "build/app.wasm")) },
					},
				},
			},
		}],
	});
	async function call(method, url, body, token) {
		const headers = {};
		if (url.startsWith("/api/_test/")) headers["x-test-key"] = "test-test-key";
		if (body !== undefined) headers["content-type"] = "application/json";
		if (token) headers.authorization = `Bearer ${token}`;
		const res = await mf.dispatchFetch("http://localhost:8000" + url, {
			method, headers, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
		});
		const text = await res.text();
		let json = null;
		try { json = JSON.parse(text); } catch {}
		return { status: res.status, json, allow: res.headers.get("allow"), content_type: res.headers.get("content-type") };
	}
	return { mf, call };
}

function pythonProbe() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vchat-compare-"));
	const db = path.join(dir, "db.sqlite3");
	const r = spawnSync("uv", ["run", "python", "../worker/dev/compare_django.py", db], {
		cwd: path.join(root, "..", "server"), encoding: "utf8",
		env: { ...process.env, DATABASE_URL: `sqlite:///${db}`, DEBUG: "1", SECRET_KEY: "compare-only",
			ALLOWED_HOSTS: "testserver,localhost,127.0.0.1", WEB_ORIGIN: "http://localhost:5175", PUBLIC_URL: "http://localhost:8000" },
	});
	fs.rmSync(dir, { recursive: true, force: true });
	if (r.status !== 0) throw new Error(`django probe failed:\n${r.stdout}\n${r.stderr}`);
	return JSON.parse(r.stdout);
}

const out = {};
const worker = await start();
try {
	const { call } = worker;
	const fin = await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
	assert.equal(fin.status, 200, JSON.stringify(fin));
	const tokens = { alice: "vct_compare_alice", bob: "vct_compare_bob", carol: "vct_compare_carol" };
	for (const [name, first] of [["alice", "Alice"], ["bob", "Bob"], ["carol", ""]]) {
		let r = await call("POST", "/api/_test/seed-account", { username: name, first_name: first, email: "" });
		assert.equal(r.status, 200, JSON.stringify(r));
		r = await call("POST", "/api/_test/create-device", { username: name, name: "Compare Phone", platform: "android", token: tokens[name] });
		assert.equal(r.status, 200, JSON.stringify(r));
		if (name === "bob") out.bobDevice = r.json.id;
	}
	const bobId = out.bobDevice;
	delete out.bobDevice;
	const KT = b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 0x6b)]));
	const GID = b64(Buffer.from("compare-group"));
	out.me = await call("GET", "/api/me", undefined, tokens.alice);
	out.register_key = await call("POST", "/api/devices/current/mls", { signature_key: KT }, tokens.alice);
	out.register_key_again = await call("POST", "/api/devices/current/mls", { signature_key: KT }, tokens.alice);
	out.register_key_diff = await call("POST", "/api/devices/current/mls", { signature_key: b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 0x7a)])) }, tokens.alice);
	out.keypackages_get = await call("GET", "/api/keypackages", undefined, tokens.alice);
	out.keypackages_post = await call("POST", "/api/keypackages", { key_packages: [b64("kp1"), b64("kp2")], last_resort: b64("last") }, tokens.alice);
	out.keypackages_get2 = await call("GET", "/api/keypackages", undefined, tokens.alice);
	out.claim = await call("POST", "/api/keypackages/claim", { handle: "alice" }, tokens.bob);
	out.claim_unknown = await call("POST", "/api/keypackages/claim", { handle: "nobody" }, tokens.bob);
	out.claim_self = await call("POST", "/api/keypackages/claim", { handle: "alice" }, tokens.alice);
	out.user_other = await call("GET", "/api/users/alice", undefined, tokens.bob);
	out.user_own = await call("GET", "/api/users/Alice", undefined, tokens.alice);
	out.user_missing = await call("GET", "/api/users/nobody", undefined, tokens.bob);
	out.group_create = await call("POST", "/api/groups", { group_id: GID }, tokens.alice);
	out.group_create_again = await call("POST", "/api/groups", { group_id: GID }, tokens.alice);
	out.commit_add = await call("POST", "/api/groups/commit", { group_id: GID, epoch: 0, commit: b64("c1"), welcome: b64("w1"), add_devices: [bobId] }, tokens.alice);
	out.commit_stale = await call("POST", "/api/groups/commit", { group_id: GID, epoch: 0, commit: b64("c1"), welcome: b64("w1"), add_devices: [bobId] }, tokens.alice);
	out.commit_unknown_dev = await call("POST", "/api/groups/commit", { group_id: GID, epoch: 1, commit: b64("c2"), welcome: b64("w2"), add_devices: ["00000000-0000-0000-0000-000000000000"] }, tokens.alice);
	out.message = await call("POST", "/api/groups/messages", { group_id: GID, epoch: 1, data: b64("hello"), message_id: "m1" }, tokens.alice);
	out.sync_bob = await call("GET", "/api/sync?after=0", undefined, tokens.bob);
	out.delivered_before = await call("POST", "/api/delivered", { ids: ["m1"] }, tokens.alice);
	const last = out.sync_bob.json.envelopes[out.sync_bob.json.envelopes.length - 1].id;
	out.ack_bob = await call("POST", "/api/ack", { up_to: last }, tokens.bob);
	out.sync_bob_after = await call("GET", "/api/sync?after=0", undefined, tokens.bob);
	out.delivered_after = await call("POST", "/api/delivered", { ids: ["m1"] }, tokens.alice);
	out.message_stale = await call("POST", "/api/groups/messages", { group_id: GID, epoch: 0, data: b64("x") }, tokens.alice);
	out.message_outsider = await call("POST", "/api/groups/messages", { group_id: GID, epoch: 1, data: b64("x") }, tokens.carol);
	out.wait = await call("POST", "/api/users/bob/wait", {}, tokens.alice);
	out.wait_self = await call("POST", "/api/users/alice/wait", {}, tokens.alice);
	out.me_no_token = await call("GET", "/api/me");
	out.me_post_no_token = await call("POST", "/api/me", {});
	out.groups_get = await call("GET", "/api/groups");
	out.keypackages_put = await call("PUT", "/api/keypackages", {}, tokens.alice);
	out.login_start_invalid = await call("POST", "/api/login/start", { platform: "toaster" });
	out.login_start_ok = await call("POST", "/api/login/start", { platform: "android", name: "Compare Phone" });
	out.login_poll_unknown = await call("POST", "/api/login/poll", { device_code: "nope" });
	out.login_poll_missing = await call("POST", "/api/login/poll", {});
	out.bad_json = await call("POST", "/api/groups", {}, tokens.alice);
	out.bad_group_id = await call("POST", "/api/groups", { group_id: "not base64!!" }, tokens.alice);
	out.bad_epoch = await call("POST", "/api/groups/messages", { group_id: GID, epoch: -1, data: b64("x") }, tokens.alice);
	out.revoke_self_404 = await call("POST", "/api/devices/00000000-0000-0000-0000-000000000000/revoke", {}, tokens.alice);
	out.bad_uuid_revoke = await call("POST", "/api/devices/not-a-uuid/revoke", {}, tokens.alice);
	out.leave_carol = await call("POST", "/api/groups/leave", { group_id: GID }, tokens.carol);
	out.health = await call("GET", "/healthz");
} finally {
	await worker.mf.dispose();
}

const django = pythonProbe();

function norm(v, key) {
	if (Array.isArray(v)) return v.map((x) => norm(x));
	if (v && typeof v === "object") {
		const o = {};
		for (const k of Object.keys(v)) {
			if (k === "device_code" || k === "user_code") o[k] = `<${k}>`;
			else if (k === "verification_uri_complete") o[k] = String(v[k]).replace(/code=.*/, "code=<code>");
			else o[k] = norm(v[k], k);
		}
		return o;
	}
	if (typeof v === "string") {
		return v
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
			.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+00:00/g, "<time>");
	}
	return v;
}

let diffs = 0;
for (const step of Object.keys(django)) {
	const d = norm(django[step]);
	const w = norm(out[step]);
	const same = JSON.stringify(d) === JSON.stringify(w);
	if (same) {
		console.log(`SAME ${step} ${d.status}`);
	} else {
		diffs++;
		console.log(`DIFF ${step}`);
		console.log("  django:", JSON.stringify(d));
		console.log("  worker:", JSON.stringify(w));
	}
}
console.log(`\n${Object.keys(django).length - diffs} same, ${diffs} different of ${Object.keys(django).length} steps`);
