import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { asCloudflare } from "./dev/as_cloudflare.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const b64 = (x) => Buffer.from(typeof x === "string" ? x : x).toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString("utf8");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
let seqN = 0;
const unique = (p) => `${p}-${++seqN}`;

function build() {
	const r = spawnSync("npx", ["artery", "build", "--debug"], {
		cwd: root, encoding: "utf8", env: { ...process.env, ARTERY_WASM_OPT: "0" },
	});
	if (r.status !== 0) throw new Error(`artery build failed:\n${r.stdout}\n${r.stderr}`);
}

async function start({ persist, outbound, envExtra, unfinalized, objectDelay } = {}) {
	const rootJs = read("worker.js").replace("./build/worker.js", "./generated.js");
	const env = {
		WEB_ORIGIN: { type: "text", value: "http://localhost:5175" },
		TEST_MODE: { type: "text", value: "1" },
		FILES: { type: "r2", name: "vchat-files" },
		SIGNING_KEY: { type: "text", value: "test-signing-key-0123456789abcdef0123456789abcdef" },
		RELEASE_UPLOAD_KEY: { type: "text", value: "test-release-key" },
		LOAD_KEY: { type: "text", value: "test-load-key" },
		CRON_KEY: { type: "text", value: "test-cron-key" },
		TEST_KEY: { type: "text", value: "test-test-key" },
		OPS_KEY: { type: "text", value: "test-ops-key" },
	};
	for (const [k, v] of Object.entries(envExtra ?? {})) {
		if (v === undefined) delete env[k];
		else env[k] = { type: "text", value: String(v) };
	}
	const opts = {
		workers: [{
			dev: outbound ? { outboundService: { type: "fetcher", handler: outbound } } : undefined,
			config: {
				name: "vchat",
				compatibilityDate: "2026-12-22",
				env,
				exports: { Store: { type: "durable-object", storage: "sqlite" } },
				manifest: {
					mainModule: "as_cloudflare.js",
					modules: {
						"as_cloudflare.js": { type: "esm", contents: asCloudflare(objectDelay) },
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
	};
	if (persist) opts.resourcePersistencePath = persist;
	const mf = new Miniflare(opts);
	async function call(method, url, body, o = {}) {
		const headers = { ...(o.headers ?? {}) };
		if (body !== undefined && o.raw === undefined) {
			headers["content-type"] = headers["content-type"] ?? "application/json";
		}
		if (o.token) headers.authorization = `Bearer ${o.token}`;
		if (o.testNow !== undefined) headers["x-vchat-test-now"] = String(o.testNow);
		if (o.testNowMs !== undefined) headers["x-vchat-test-now-ms"] = String(o.testNowMs);
		if (o.requestId) headers["x-vchat-test-request-id"] = o.requestId;
		if (o.drop) headers["x-vchat-test-drop"] = o.drop;
		if (o.fault) headers["x-vchat-test-fault"] = o.fault;
		if (url.startsWith("/api/_test/") && !("x-test-key" in headers)) headers["x-test-key"] = "test-test-key";
		let payload;
		if (o.raw !== undefined) payload = o.raw;
		else if (body !== undefined) payload = typeof body === "string" ? body : JSON.stringify(body);
		const res = await mf.dispatchFetch("http://vchat" + url, { method, headers, body: payload, redirect: "manual" });
		const text = await res.text();
		let json = null;
		try { json = JSON.parse(text); } catch {}
		return { status: res.status, text, json, headers: res.headers };
	}
	if (!unfinalized) {
		const skip = envExtra && Object.prototype.hasOwnProperty.call(envExtra, "TEST_KEY") && String(envExtra.TEST_KEY) === "";
		if (!skip) {
			const r = await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
			if (r.status !== 200) throw new Error(`could not finalize test object: ${r.status} ${r.text}`);
		}
	}
	return { mf, call };
}

async function seedUser(call, username, first = "", email = "") {
	const r = await call("POST", "/api/_test/seed-account", { username, first_name: first, email });
	assert.equal(r.status, 200, r.text);
	return r.json;
}
async function newDevice(call, username, name = "Phone", platform = "android", token) {
	const tok = token ?? `vct_${unique(username)}`;
	const r = await call("POST", "/api/_test/create-device", { username, name, platform, token: tok });
	assert.equal(r.status, 200, r.text);
	return { id: r.json.id, token: r.json.token };
}
function keyBytes(seed = 1) {
	const b = Buffer.alloc(65, seed);
	b[0] = 0x04;
	return b;
}
async function registerKey(call, token, seed = 1, o = {}) {
	return call("POST", "/api/devices/current/mls", { signature_key: b64(keyBytes(seed)) }, { token, ...o });
}
async function uploadPackages(call, token, pkgs, lastResort, o = {}) {
	const body = { key_packages: pkgs.map((p) => b64(p)) };
	if (lastResort !== undefined) body.last_resort = b64(lastResort);
	return call("POST", "/api/keypackages", body, { token, ...o });
}
async function createGroup(call, token, name, o = {}) {
	const gid = b64(name);
	const r = await call("POST", "/api/groups", { group_id: gid }, { token, ...o });
	return { gid, r };
}
async function commit(call, token, gid, epoch, { add = [], remove = [], pid = "c", welcome = "welcome", o = {} } = {}) {
	const body = { group_id: gid, epoch, commit: b64(pid) };
	if (add.length) { body.add_devices = add; body.welcome = b64(welcome); }
	if (remove.length) body.remove_devices = remove;
	return call("POST", "/api/groups/commit", body, { token, ...o });
}
async function message(call, token, gid, epoch, data, messageId, o = {}) {
	const body = { group_id: gid, epoch, data: b64(data) };
	if (messageId !== undefined) body.message_id = messageId;
	return call("POST", "/api/groups/messages", body, { token, ...o });
}
async function leave(call, token, gid, o = {}) {
	return call("POST", "/api/groups/leave", { group_id: gid }, { token, ...o });
}
async function sync(call, token, after = 0, o = {}) {
	return call("GET", `/api/sync?after=${after}`, undefined, { token, ...o });
}
async function ack(call, token, upTo, o = {}) {
	return call("POST", "/api/ack", { up_to: upTo }, { token, ...o });
}
async function delivered(call, token, ids, o = {}) {
	return call("POST", "/api/delivered", { ids }, { token, ...o });
}
async function query(call, sql) {
	const r = await call("POST", "/api/_test/query", { sql });
	if (r.status !== 200) throw new Error(`query failed ${r.status}: ${r.text}`);
	return r.json;
}
async function setupGroup(call, sender, gidName, members = []) {
	const { gid, r } = await createGroup(call, sender.token, unique(gidName));
	assert.equal(r.status, 201, r.text);
	let epoch = 0;
	if (members.length) {
		const c = await commit(call, sender.token, gid, 0, { add: members.map((m) => m.id) });
		assert.equal(c.status, 200, c.text);
		epoch = 1;
	}
	return { gid, epoch };
}
async function clearInbox(call, token) {
	const s = await sync(call, token, 0);
	assert.equal(s.status, 200, s.text);
	const envs = s.json.envelopes;
	if (envs.length) {
		const r = await ack(call, token, envs[envs.length - 1].id);
		assert.equal(r.status, 200, r.text);
	}
}
async function loginStart(call, body, o = {}) {
	return call("POST", "/api/login/start", body, o);
}
async function approveLogin(call, userCode, username, o = {}) {
	const r = await call("POST", "/api/_test/approve-login", { user_code: userCode, username }, o);
	assert.equal(r.status, 200, r.text);
}
async function loginWeb(call, username, remember = false, name = "Browser") {
	const st = await loginStart(call, { name, platform: "web", remember });
	assert.equal(st.status, 200, st.text);
	await approveLogin(call, st.json.user_code, username);
	const poll = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
	assert.equal(poll.status, 200, poll.text);
	assert.equal(poll.json.status, "approved", poll.text);
	return { token: poll.json.token, device: poll.json.device, user: poll.json.user, start: st.json };
}


async function cron(call, action, o = {}) {
	return call("POST", "/api/_cron", { action }, { headers: { "x-cron-key": "test-cron-key" }, ...o });
}
async function loadCall(call, path, body, o = {}) {
	if (path === "/api/_load/step" && body && Array.isArray(body.rows) && body.digest === undefined && tableDigestSafe(body.table)) {
		const digestRows = body.table === "account_links" ? body.rows.filter((r) => !(r && r.no_link === true)) : body.rows;
		const d = tableDigest(body.table, digestRows);
		body = { ...body, source_rows: body.source_rows ?? d.rows, digest: d.digest };
	}
	return call("POST", path, body, { headers: { "x-load-key": "test-load-key" }, ...o });
}
function tableDigestSafe(table) { return Boolean(OPS_SPECS[table]); }
async function ops(call, body, key = "test-ops-key") {
	return call("POST", "/api/_ops", body, { headers: { "x-ops-key": key } });
}


function multipartBody(parts) {
	const boundary = "----vchat-test-boundary";
	const chunks = [];
	for (const part of parts) {
		chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${part.filename !== undefined ? `; filename="${part.filename}"` : ""}\r\n${part.contentType ? `Content-Type: ${part.contentType}\r\n` : ""}\r\n`));
		chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data)));
		chunks.push(Buffer.from("\r\n"));
	}
	chunks.push(Buffer.from(`--${boundary}--\r\n`));
	return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
async function uploadRelease(call, opts = {}) {
	const parts = [];
	if (opts.version !== undefined) parts.push({ name: "version", data: opts.version });
	if (opts.version_code !== undefined) parts.push({ name: "version_code", data: opts.version_code });
	if (opts.platform !== undefined) parts.push({ name: "platform", data: opts.platform });
	if (opts.apk !== false) parts.push({ name: "apk", filename: opts.filename ?? "x.apk", contentType: "application/octet-stream", data: opts.data ?? Buffer.from("PK-fake-apk") });
	const { body, contentType } = multipartBody(parts);
	const headers = { "content-type": contentType, "x-release-key": opts.key ?? "test-release-key" };
	if (opts.fault) headers["x-vchat-test-fault"] = opts.fault;
	return call("POST", "/api/releases", undefined, { raw: body, headers });
}


function isoAt(ms) {
	return new Date(ms).toISOString().slice(0, 23) + "000+00:00";
}


function setCookies(res) {
	const h = res.headers;
	if (typeof h.getSetCookie === "function") return h.getSetCookie();
	const one = h.get("set-cookie");
	return one ? [one] : [];
}
function cookieValue(res, name) {
	for (const c of setCookies(res)) {
		if (c.startsWith(name + "=")) return c.slice(name.length + 1).split(";")[0];
	}
	return "";
}


const OPS_SPECS = {
	accounts: [["id","i"],["username","s"],["handle_fold","s"],["first_name","s"],["last_name","s"],["display_name","s"],["email","s"],["password","s"],["is_active","i"],["is_staff","i"],["is_superuser","i"],["date_joined","s"],["last_login","S"]],
	account_links: [["issuer","s"],["sub","s"],["account_id","i"]],
	devices_device: [["id","s"],["user_id","i"],["name","s"],["platform","s"],["token_hash","s"],["created_at","s"],["last_seen_at","S"],["revoked_at","S"],["fcm_token","s"],["fcm_token_updated_at","S"],["signature_key","B"],["approved_at","S"],["idle_hours","I"]],
	devices_devicelogin: [["id","i"],["device_code_hash","s"],["user_code","s"],["name","s"],["platform","s"],["status","s"],["created_at","s"],["expires_at","s"],["approved_by_id","I"],["device_id","S"],["idle_hours","I"]],
	mls_waiting: [["id","i"],["created_at","s"],["waiter_id","i"],["target_id","i"]],
	mls_keypackage: [["id","i"],["device_id","s"],["data","b"],["last_resort","i"],["created_at","s"]],
	mls_group: [["id","s"],["epoch","i"],["created_by_id","S"],["created_at","s"]],
	mls_groupmember: [["id","i"],["group_id","s"],["device_id","s"]],
	mls_delivery: [["id","i"],["group_id","s"],["message_id","s"],["sender_id","i"],["waiting","s"],["reached","i"],["delivered_at","S"],["created_at","s"]],
	mls_envelope: [["id","i"],["recipient_id","s"],["group_id","s"],["kind","s"],["epoch","i"],["sender_id","S"],["data","b"],["delivery_id","I"],["created_at","s"]],
	blobs_blob: [["id","s"],["size","i"],["created_at","s"],["uploader_id","S"]],
	releases_release: [["id","i"],["platform","s"],["version","s"],["version_code","i"],["size","i"],["sha256","s"],["blob_key","s"],["created_at","s"],["filename","s"]],
	releases_downloadlink: [["id","i"],["user_id","i"],["token","s"],["created_at","s"]],
	push_notice: [["id","i"],["device_id","s"],["title","s"],["body","s"],["created_at","s"],["claimed_at","S"],["timer_id","I"]],
	sequences: [["name","s"],["last_value","i"],["is_called","i"]],
};
function canonValue(v, kind) {
	if (v === null || v === undefined) return "N";
	if (kind === "i" || kind === "I") return "I" + String(Number(v));
	if (kind === "b" || kind === "B") return "B" + Buffer.from(v, "base64").toString("base64");
	const t = String(v);
	return "S" + Buffer.byteLength(t, "utf8") + ":" + t;
}
function canonRow(row, cols) {
	return cols.map(([c, k]) => canonValue(row[c] === undefined ? null : row[c], k)).join("|");
}
function tableDigest(table, rows) {
	const spec = OPS_SPECS[table];
	if (!spec) throw new Error("no spec for " + table);
	const sorted = [...rows].sort((a, b) => {
		if (table === "account_links") return a.issuer < b.issuer ? -1 : a.issuer > b.issuer ? 1 : (a.sub < b.sub ? -1 : a.sub > b.sub ? 1 : 0);
		if (table === "sequences") return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
		const pk = spec[0][0];
		return Number(a[pk]) - Number(b[pk]);
	});
	let h = crypto.createHash("sha256").update(Buffer.alloc(0)).digest();
	for (let i = 0; i < sorted.length; i += 50) {
		const page = sorted.slice(i, i + 50).map((r) => canonRow(r, spec) + "\n").join("");
		h = crypto.createHash("sha256").update(Buffer.concat([h, Buffer.from(page, "utf8")])).digest();
	}
	return { digest: h.toString("hex"), rows: sorted.length };
}

function sequenceRows(overrides = {}) {
	const base = {
		users_user_id_seq: { last_value: 1, is_called: 0 },
		devices_devicelogin_id_seq: { last_value: 1, is_called: 0 },
		mls_groupmember_id_seq: { last_value: 1, is_called: 0 },
		mls_keypackage_id_seq: { last_value: 1, is_called: 0 },
		mls_envelope_id_seq: { last_value: 1, is_called: 0 },
		mls_delivery_id_seq: { last_value: 1, is_called: 0 },
		mls_waiting_id_seq: { last_value: 1, is_called: 0 },
		push_notice_id_seq: { last_value: 1, is_called: 0 },
		releases_release_id_seq: { last_value: 1, is_called: 0 },
		releases_downloadlink_id_seq: { last_value: 1, is_called: 0 },
	};
	return Object.entries({ ...base, ...overrides }).map(([name, v]) => ({ name, last_value: v.last_value, is_called: v.is_called }));
}

const sections = [];
const section = (name, fn) => sections.push([name, fn]);

// ---------------------------------------------------------------------------
section("login flow, device auth and methods", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice", "Alice", "alice@example.com");
		const st = await loginStart(call, { name: "Browser", platform: "web", remember: false });
		assert.equal(st.status, 200);
		assert.deepEqual(Object.keys(st.json), ["device_code", "user_code", "verification_uri", "verification_uri_complete", "interval", "expires_in"]);
		assert.match(st.json.user_code, /^[BCDFGHJKLMNPQRSTVWXZ23456789]{4}-[BCDFGHJKLMNPQRSTVWXZ23456789]{4}$/);
		assert.equal(st.json.interval, 3);
		assert.equal(st.json.expires_in, 600);
		assert.equal(st.json.verification_uri, "http://vchat/link");
		assert.equal(st.json.verification_uri_complete, `http://vchat/link?code=${st.json.user_code}`);
		let p = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.deepEqual(p.json, { status: "pending" });
		await approveLogin(call, st.json.user_code, "alice");
		p = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.equal(p.status, 200);
		assert.equal(p.json.status, "approved");
		assert.match(p.json.token, /^vct_[A-Za-z0-9_-]{43}$/);
		assert.deepEqual(Object.keys(p.json.device), ["id", "name", "platform", "created_at"]);
		assert.deepEqual(p.json.user, { handle: "alice", display_name: "Alice" });
		const again = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.deepEqual(again.json, { status: "expired" });
		const dev = await query(call, `SELECT idle_hours FROM devices_device WHERE id='${p.json.device.id}'`);
		assert.equal(dev[0].idle_hours, 24);
		const me = await call("GET", "/api/me", undefined, { token: p.json.token });
		assert.equal(me.status, 200);
		assert.equal(me.json.user.handle, "alice");
		assert.equal((await call("POST", "/api/me", {}, { token: p.json.token })).status, 405);
		assert.equal((await call("GET", "/api/devices/current/sign-out", undefined, { token: p.json.token })).status, 405);
		assert.equal((await call("POST", "/api/me", {})).status, 405);
		const out = await call("POST", "/api/devices/current/sign-out", {}, { token: p.json.token });
		assert.equal(out.status, 200);
		assert.deepEqual(out.json, { status: "signed_out" });
		assert.equal((await call("GET", "/api/me", undefined, { token: p.json.token })).status, 401);
		assert.equal((await call("POST", "/api/devices/current/sign-out", {}, { token: p.json.token })).status, 401);
		assert.equal((await loginStart(call, { platform: "palm" })).status, 400);
		assert.equal((await loginStart(call, { platform: "palm" })).json.error, "invalid_platform");
		assert.equal((await call("POST", "/api/login/poll", {})).json.error, "invalid_request");
		assert.equal((await loginStart(call, "{")).json.error, "invalid_platform");
		// CORS preflight and headers
		const opt = await call("OPTIONS", "/api/me", undefined, { headers: { origin: "http://localhost:5175", "access-control-request-method": "GET" } });
		assert.equal(opt.status, 204);
		assert.equal(opt.headers.get("access-control-allow-origin"), "http://localhost:5175");
		assert.equal(opt.headers.get("vary"), "Origin");
		const me2 = await call("GET", "/api/me", undefined, { token: "vct_bad", headers: { origin: "http://localhost:5175" } });
		assert.equal(me2.status, 401);
		assert.equal(me2.headers.get("access-control-allow-origin"), "http://localhost:5175");
		assert.equal(me2.headers.get("vary"), "Origin");
		const health = await call("POST", "/healthz", "x");
		assert.equal(health.status, 200);
		assert.equal(health.text, "ok");
	} finally { await mf.dispose(); }
});


// ---------------------------------------------------------------------------
section("contract extras: users, approve, wait, key package errors", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "AveryQuinn", "Avery", "avery@example.com");
		const A = await newDevice(call, "AveryQuinn", "Pixel 9");
		await seedUser(call, "bob", "Bob");
		const B2 = await newDevice(call, "bob", "Pixel 10");
		assert.equal((await call("GET", "/api/users/nobody", undefined, { token: A.token })).status, 404);
		assert.deepEqual((await call("GET", "/api/users/AveryQuinn", undefined, { token: A.token })).json, { error: "not installed" });
		assert.equal((await registerKey(call, A.token, 1)).status, 200);
		const own = await call("GET", "/api/users/averyquinn", undefined, { token: A.token });
		assert.equal(own.status, 200, own.text);
		assert.equal(own.json.handle, "AveryQuinn");
		assert.equal(own.json.display_name, "Avery");
		assert.equal(own.json.devices.length, 1);
		assert.equal(own.json.devices[0].id, A.id);
		assert.equal(own.json.devices[0].approved, false);
		assert.ok(own.json.devices[0].last_seen);
		const otherView = await call("GET", "/api/users/AveryQuinn", undefined, { token: B2.token });
		assert.equal(otherView.status, 200);
		assert.deepEqual(Object.keys(otherView.json.devices[0]).sort(), ["id", "signature_key"]);
		// approve sibling: unknown 404, valid 200, repeated 200, revoked still 200
		assert.equal((await call("POST", "/api/devices/00000000-0000-0000-0000-000000000000/approve", {}, { token: A.token })).status, 404);
		assert.equal((await call("POST", `/api/devices/${A.id}/approve`, {}, { token: A.token })).status, 404);
		const A2 = await newDevice(call, "AveryQuinn", "Laptop", "linux");
		const ap = await call("POST", `/api/devices/${A2.id}/approve`, {}, { token: A.token });
		assert.equal(ap.status, 200, ap.text);
		assert.deepEqual(ap.json, { status: "approved" });
		assert.equal((await call("POST", `/api/devices/${A2.id}/approve`, {}, { token: A.token })).status, 200);
		await registerKey(call, A2.token, 2);
		const own2 = await call("GET", "/api/users/AveryQuinn", undefined, { token: A.token });
		assert.equal(own2.json.devices.find((d) => d.id === A2.id).approved, true);
		assert.equal((await call("POST", "/api/devices/not-a-uuid/revoke", {}, { token: A.token })).status, 404);
		// wait self and other
		assert.equal((await call("POST", "/api/users/AveryQuinn/wait", {}, { token: A.token })).status, 202);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_waiting"))[0].n, 0);
		assert.equal((await call("POST", "/api/users/bob/wait", {}, { token: A.token })).status, 202);
		assert.equal((await call("POST", "/api/users/bob/wait", {}, { token: A.token })).status, 202);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_waiting"))[0].n, 1);
		assert.equal((await call("POST", "/api/users/nobody/wait", {}, { token: A.token })).status, 404);
		// key package errors
		assert.equal((await uploadPackages(call, A.token, [], "last")).status, 200);
		assert.equal((await call("GET", "/api/keypackages", undefined, { token: A.token })).json.available, 0);
		assert.equal((await call("PUT", "/api/keypackages", {}, { token: A.token })).status, 405);
		assert.deepEqual((await call("PUT", "/api/keypackages", {}, { token: A.token })).json, { error: "method not allowed" });
		assert.equal((await call("POST", "/api/keypackages", "not json", { token: A.token })).json.error, "invalid JSON");
		assert.equal((await call("POST", "/api/keypackages", [], { token: A.token })).json.error, "expected an object");
		assert.equal((await call("POST", "/api/keypackages", { key_packages: "no" }, { token: A.token })).status, 400);
		assert.equal((await call("POST", "/api/keypackages", { key_packages: [123] }, { token: A.token })).json.error, "key_packages[] is required");
		assert.equal((await call("POST", "/api/keypackages", { last_resort: "!!!" }, { token: A.token })).json.error, "last_resort isn't base64");
		assert.equal((await uploadPackages(call, A.token, ["ok"], "last")).json.available, 1);
		// duplicates: last_resort replaced not duplicated
		assert.equal((await uploadPackages(call, A.token, [], "last2")).json.available, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${A.id}' AND last_resort=1`))[0].n, 1);
		// claim skips own device and unknown
		assert.equal((await call("POST", "/api/keypackages/claim", { handle: "AveryQuinn" }, { token: A.token })).status, 404);
		assert.equal((await call("POST", "/api/keypackages/claim", { handle: "nobody" }, { token: A.token })).status, 404);
		// approve login unknown/normalize
		assert.equal((await call("POST", "/api/_test/approve-login", { user_code: "AAAA-AAAA", username: "bob" })).status, 404);
		const stNum = await loginStart(call, { name: 123, platform: "android" });
		assert.equal(stNum.status, 200, stNum.text);
		await approveLogin(call, stNum.json.user_code, "bob");
		const pNum = await call("POST", "/api/login/poll", { device_code: stNum.json.device_code });
		assert.equal(pNum.json.device.name, "123");
		const st2 = await loginStart(call, { name: "  Long name  ", platform: "android" });
		assert.equal(st2.status, 200);
		await approveLogin(call, st2.json.user_code.toLowerCase().replace("-", ""), "bob");
		const poll = await call("POST", "/api/login/poll", { device_code: st2.json.device_code });
		assert.equal(poll.json.status, "approved");
		assert.equal(poll.json.device.name, "Long name");
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A1 global envelope ids, cursor, sync pages", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice");
		await seedUser(call, "bob");
		await seedUser(call, "carol");
		const A = await newDevice(call, "alice");
		const B = await newDevice(call, "bob");
		const C = await newDevice(call, "carol");
		const { gid: g1 } = await setupGroup(call, A, "a1-g1", [B]);
		const { gid: g2 } = await setupGroup(call, A, "a1-g2", [C]);
		const seed = await call("POST", "/api/_test/seed-seq", { table: "mls_envelope", seq: 5000 });
		assert.equal(seed.status, 200);
		const beforeSeq = await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'");
		assert.equal(beforeSeq[0].seq, 5000);
		for (let i = 0; i < 25; i++) {
			const r = i % 2 === 0
				? await message(call, B.token, g1, 1, `from-b-${i}`)
				: await message(call, C.token, g2, 1, `from-c-${i}`);
			assert.equal(r.status, 200, `${i}: ${r.text}`);
		}
		const allRows = await query(call, "SELECT id, group_id, sender_id, epoch, kind, data FROM mls_envelope ORDER BY id");
		const newRows = allRows.filter((x) => x.id > 5000);
		assert.equal(newRows.length, 25);
		assert.deepEqual(newRows.map((x) => x.id), Array.from({ length: 25 }, (_, i) => 5001 + i));
		for (let i = 1; i < allRows.length; i++) assert.ok(allRows[i].id > allRows[i - 1].id);
		const s = await sync(call, A.token, 0);
		assert.equal(s.status, 200);
		const envs = s.json.envelopes;
		assert.equal(envs.length, 25);
		assert.deepEqual(envs.map((e) => e.id), Array.from({ length: 25 }, (_, i) => 5001 + i));
		assert.match(envs[0].group_id, /^[A-Za-z0-9+/=]+$/);
		assert.equal(envs[0].kind, "application");
		assert.equal(envs[0].sender_handle, "bob");
		assert.equal(envs[0].sender_device, B.id);
		assert.equal(unb64(envs[0].data), "from-b-0");
		assert.equal(unb64(envs[1].data), "from-c-1");
		const k = envs[11].id;
		const afterK = await sync(call, A.token, k);
		assert.ok(afterK.json.envelopes.every((e) => e.id > k));
		assert.equal(afterK.json.envelopes.length, 13);
		const a1 = await ack(call, A.token, k);
		assert.equal(a1.status, 200);
		assert.equal(a1.json.deleted, 12);
		const rest = await sync(call, A.token, 0);
		assert.equal(rest.json.envelopes.length, 13);
		assert.equal(rest.json.envelopes[0].id, k + 1);
		assert.equal((await ack(call, A.token, envs[24].id)).json.deleted, 13);
		assert.equal((await sync(call, A.token, 0)).json.envelopes.length, 0);
		// Paging 260 more messages, pages of 100
		for (let i = 0; i < 260; i++) {
			const r = i % 2 === 0
				? await message(call, B.token, g1, 1, `page-${i}`)
				: await message(call, C.token, g2, 1, `page-${i}`);
			assert.equal(r.status, 200);
		}
		const collected = [];
		const lengths = [];
		let cursor = 0;
		while (true) {
			const page = await sync(call, A.token, cursor);
			assert.equal(page.status, 200);
			lengths.push(page.json.envelopes.length);
			for (const e of page.json.envelopes) collected.push(e.id);
			if (page.json.envelopes.length < 100) break;
			cursor = page.json.envelopes[page.json.envelopes.length - 1].id;
		}
		assert.deepEqual(lengths, [100, 100, 60]);
		assert.equal(collected.length, 260);
		for (let i = 1; i < collected.length; i++) assert.ok(collected[i] > collected[i - 1]);
		assert.equal((await ack(call, A.token, collected[collected.length - 1])).json.deleted, 260);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A2 commit epoch accepted exactly once", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob"); await seedUser(call, "carol");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob"); const C = await newDevice(call, "carol");
		const { gid } = await setupGroup(call, A, "a2-g", [B, C]);
		const before = await query(call, "SELECT max(id) AS m FROM mls_envelope");
		const [r1, r2] = await Promise.all([
			commit(call, A.token, gid, 1, { pid: "commit-a" }),
			commit(call, B.token, gid, 1, { pid: "commit-b" }),
		]);
		const statuses = [r1.status, r2.status].sort();
		assert.deepEqual(statuses, [200, 409], `${r1.status} ${r1.text} / ${r2.status} ${r2.text}`);
		const winner = r1.status === 200 ? { r: r1, token: A } : { r: r2, token: B };
		const loser = r1.status === 409 ? { r: r1, token: A } : { r: r2, token: B };
		assert.deepEqual(winner.r.json, { epoch: 2 });
		assert.deepEqual(loser.r.json, { error: "stale epoch", epoch: 2 });
		const g = await query(call, `SELECT epoch FROM mls_group WHERE id='${gid}'`);
		assert.equal(g[0].epoch, 2);
		const commits = await query(call, `SELECT id, sender_id, kind, epoch FROM mls_envelope WHERE group_id='${gid}' AND kind='commit' ORDER BY id`);
		assert.equal(commits.length, 2);
		assert.ok(commits.every((x) => x.sender_id === winner.token.id && x.epoch === 1));
		assert.deepEqual(commits.map((x) => x.id), [before[0].m + 1, before[0].m + 2]);
		const retry = await commit(call, loser.token.token, gid, 1, { pid: "loser-retry" });
		assert.equal(retry.status, 409);
		assert.deepEqual(retry.json, { error: "stale epoch", epoch: 2 });
		const after = await query(call, "SELECT max(id) AS m FROM mls_envelope");
		assert.equal(after[0].m, before[0].m + 2);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A3 message epoch fence and commit order", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob"); await seedUser(call, "carol");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob"); const C = await newDevice(call, "carol");
		const { gid } = await setupGroup(call, A, "a3-g", [B, C]);
		await clearInbox(call, C.token);
		const [m, c] = await Promise.all([
			message(call, A.token, gid, 1, "race-app", "a3-race"),
			commit(call, B.token, gid, 1, { pid: "a3-commit" }),
		]);
		assert.equal(c.status, 200, c.text);
		assert.deepEqual(c.json, { epoch: 2 });
		const apps = await query(call, `SELECT id FROM mls_envelope WHERE group_id='${gid}' AND kind='application' ORDER BY id`);
		const commits = await query(call, `SELECT id FROM mls_envelope WHERE group_id='${gid}' AND kind='commit' AND epoch=1 ORDER BY id`);
		assert.equal(commits.length, 2);
		if (m.status === 200) {
			assert.equal(apps.length, 2);
			assert.ok(Math.max(...apps.map((x) => x.id)) < Math.min(...commits.map((x) => x.id)));
		} else {
			assert.equal(m.status, 409);
			assert.deepEqual(m.json, { error: "stale epoch", epoch: 2 });
			assert.equal(apps.length, 0);
		}
		const m2 = await message(call, A.token, gid, 2, "after-commit", "a3-after");
		assert.equal(m2.status, 200, m2.text);
		const s = await sync(call, C.token, 0);
		const envs = s.json.envelopes;
		const m2env = envs.filter((e) => e.kind === "application" && unb64(e.data) === "after-commit");
		assert.equal(m2env.length, 1);
		assert.equal(unb64(m2env[0].data), "after-commit");
		const seenCommit = envs.filter((e) => e.kind === "commit");
		assert.equal(seenCommit.length, 1);
		assert.ok(seenCommit.every((e) => e.id < m2env[0].id));
		assert.ok(seenCommit.every((e) => e.epoch === 1));
		assert.equal(m2env[0].epoch, 2);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A4 commit/welcome atomicity and rollback", async () => {
	const { mf, call } = await start();
	try {
		for (const u of ["alice", "bob", "carol", "dave", "erin"]) await seedUser(call, u);
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const C = await newDevice(call, "carol"); const D = await newDevice(call, "dave"); const E = await newDevice(call, "erin");
		const { gid } = await setupGroup(call, A, "a4-g", [B, C, E]);
		const m = await message(call, A.token, gid, 1, "wait-me", "a4-wait");
		assert.equal(m.status, 200);
		const d0 = await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='a4-wait'`);
		assert.ok(JSON.parse(d0[0].waiting).length === 3);
		const snap = async () => ({
			epoch: (await query(call, `SELECT epoch FROM mls_group WHERE id='${gid}'`))[0].epoch,
			members: (await query(call, `SELECT device_id FROM mls_groupmember WHERE group_id='${gid}' ORDER BY device_id`)).map((x) => x.device_id),
			envs: (await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}'`))[0].n,
			outbox: (await query(call, "SELECT count(*) AS n FROM work_outbox"))[0].n,
			waiting: (await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='a4-wait'`))[0].waiting,
			seq: (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq,
		});
		const base = await snap();
		for (const fault of ["fail", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await commit(call, A.token, gid, 1, { add: [D.id], remove: [E.id], pid: `c-${fault}`, o: { fault, requestId: `rid-commit-${fault}` } });
			assert.equal(r.status, 500, `${fault}: ${r.status} ${r.text}`);
			assert.deepEqual(await snap(), base, `state changed after ${fault}`);
			assert.equal((await query(call, `SELECT count(*) AS n FROM receipts WHERE id='rid-commit-${fault}'`))[0].n, 0, `receipt after ${fault}`);
		}
		const ok = await commit(call, A.token, gid, 1, { add: [D.id], remove: [E.id], pid: "c-real" });
		assert.equal(ok.status, 200, ok.text);
		assert.deepEqual(ok.json, { epoch: 2 });
		const post = await snap();
		assert.equal(post.epoch, 2);
		assert.ok(post.members.includes(D.id));
		assert.ok(!post.members.includes(E.id));
		assert.equal(post.envs, base.envs + 4);
		assert.equal(post.seq, base.seq + 4);
		assert.equal(JSON.parse(post.waiting).length, 2);
		const completed = await query(call, `SELECT kind, epoch, recipient_id, sender_id FROM mls_envelope WHERE group_id='${gid}' ORDER BY id DESC LIMIT 4`);
		assert.equal(completed.filter((x) => x.kind === "welcome" && x.epoch === 2 && x.recipient_id === D.id).length, 1);
		assert.equal(completed.filter((x) => x.kind === "commit" && x.epoch === 1 && x.sender_id === A.id).length, 3);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A5 leave serialization, idempotence and rollback", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob"); await seedUser(call, "carol");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob"); const C = await newDevice(call, "carol");
		const { gid } = await setupGroup(call, A, "a5-g", [B, C]);
		await message(call, B.token, gid, 1, "to-leave", "a5-m");
		const base = {
			members: (await query(call, `SELECT device_id FROM mls_groupmember WHERE group_id='${gid}' ORDER BY device_id`)).map((x) => x.device_id),
			aenv: (await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND recipient_id='${A.id}'`))[0].n,
			waiting: (await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='a5-m'`))[0].waiting,
			seq: (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq,
		};
		for (const fault of ["fail", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await leave(call, A.token, gid, { fault });
			assert.equal(r.status, 500, `${fault}: ${r.status} ${r.text}`);
			assert.deepEqual({
				members: (await query(call, `SELECT device_id FROM mls_groupmember WHERE group_id='${gid}' ORDER BY device_id`)).map((x) => x.device_id),
				aenv: (await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND recipient_id='${A.id}'`))[0].n,
				waiting: (await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='a5-m'`))[0].waiting,
				seq: (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq,
			}, base);
		}
		const l = await leave(call, A.token, gid);
		assert.equal(l.status, 200);
		assert.deepEqual(l.json, { status: "left" });
		const membersAfter = (await query(call, `SELECT device_id FROM mls_groupmember WHERE group_id='${gid}' ORDER BY device_id`)).map((x) => x.device_id);
		assert.ok(!membersAfter.includes(A.id));
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND recipient_id='${A.id}'`))[0].n, 0);
		const waiting = JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='a5-m'`))[0].waiting);
		assert.ok(!waiting.includes(1));
		const l2 = await leave(call, A.token, gid);
		assert.equal(l2.status, 200);
		assert.deepEqual(l2.json, { status: "left" });
		// concurrent leave + message
		const g2 = await setupGroup(call, B, "a5-g2", [A, C]);
		const [lv, msg] = await Promise.all([
			leave(call, A.token, g2.gid),
			message(call, B.token, g2.gid, 1, "race", "a5-race"),
		]);
		assert.equal(lv.status, 200);
		assert.equal(msg.status, 200, msg.text);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_groupmember WHERE group_id='${g2.gid}' AND device_id='${A.id}'`))[0].n, 0);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${g2.gid}' AND recipient_id='${A.id}'`))[0].n, 0);
		// concurrent leave + commit
		const g3 = await setupGroup(call, A, "a5-g3", [B, C]);
		const [lv3, cm3] = await Promise.all([
			leave(call, A.token, g3.gid),
			commit(call, B.token, g3.gid, 1, { pid: "a5-c" }),
		]);
		assert.equal(lv3.status, 200);
		assert.equal(cm3.status, 200, cm3.text);
		assert.deepEqual(cm3.json, { epoch: 2 });
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_groupmember WHERE group_id='${g3.gid}' AND device_id='${A.id}'`))[0].n, 0);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${g3.gid}' AND recipient_id='${A.id}'`))[0].n, 0);
		// last member leaves: group and its rows deleted
		const g4 = await setupGroup(call, A, "a5-g4");
		assert.equal((await leave(call, A.token, g4.gid)).status, 200);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_group WHERE id='${g4.gid}'`))[0].n, 0);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_groupmember WHERE group_id='${g4.gid}'`))[0].n, 0);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A6 revoke, sign-out, idle revoke atomicity", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "ursula", "Ursula"); await seedUser(call, "walt"); await seedUser(call, "ida"); await seedUser(call, "ivy");
		const U1 = await newDevice(call, "ursula", "One"); const U2 = await newDevice(call, "ursula", "Two");
		const W = await newDevice(call, "walt");
		const g1 = await setupGroup(call, W, "a6-g1", [U1, U2]);
		const g2 = await setupGroup(call, W, "a6-g2", [U1]);
		await message(call, W.token, g1.gid, 1, "x", "a6-m1");
		await message(call, W.token, g2.gid, 1, "y", "a6-m2");
		const uid = (await query(call, "SELECT id FROM accounts WHERE username='ursula'"))[0].id;
		const wait1 = JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${g1.gid}' AND message_id='a6-m1'`))[0].waiting);
		assert.ok(wait1.includes(uid));
		const envU1 = (await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${U1.id}'`))[0].n;
		const gmU1 = (await query(call, `SELECT count(*) AS n FROM mls_groupmember WHERE device_id='${U1.id}'`))[0].n;
		const rev = await call("POST", `/api/devices/${U1.id}/revoke`, {}, { token: U2.token });
		assert.equal(rev.status, 200, rev.text);
		assert.deepEqual(rev.json, { status: "revoked" });
		const row = await query(call, `SELECT revoked_at, fcm_token FROM devices_device WHERE id='${U1.id}'`);
		assert.ok(row[0].revoked_at);
		assert.equal(row[0].fcm_token, "");
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${U1.id}'`))[0].n, envU1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_groupmember WHERE device_id='${U1.id}'`))[0].n, gmU1);
		assert.ok(JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${g1.gid}' AND message_id='a6-m1'`))[0].waiting).includes(uid));
		const w2 = (await query(call, `SELECT waiting, delivered_at FROM mls_delivery WHERE group_id='${g2.gid}' AND message_id='a6-m2'`))[0];
		assert.deepEqual(JSON.parse(w2.waiting), []);
		assert.equal(w2.delivered_at, null);
		const revAgain = await call("POST", `/api/devices/${U1.id}/revoke`, {}, { token: U2.token });
		assert.equal(revAgain.status, 200);
		assert.equal((await call("POST", "/api/devices/current/sign-out", {}, { token: U1.token })).status, 401);
		// concurrent sign-out + message: delivery never waits on a revoked-only user
		await seedUser(call, "vera");
		const V = await newDevice(call, "vera");
		const g5 = await setupGroup(call, W, "a6-g5", [V]);
		const [so, msg] = await Promise.all([
			call("POST", "/api/devices/current/sign-out", {}, { token: V.token }),
			message(call, W.token, g5.gid, 1, "race", "a6-race"),
		]);
		assert.equal(so.status, 200);
		assert.equal(msg.status, 200);
		const raceDel = await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${g5.gid}' AND message_id='a6-race'`);
		if (raceDel.length) assert.ok(!JSON.parse(raceDel[0].waiting).includes((await query(call, "SELECT id FROM accounts WHERE username='vera'"))[0].id));
		assert.ok((await query(call, `SELECT revoked_at FROM devices_device WHERE id='${V.id}'`))[0].revoked_at);
		// idle web device revoked by GET /api/me
		const I = await loginWeb(call, "ida");
		await registerKey(call, I.token, 5);
		const gi = await setupGroup(call, W, "a6-gi", [{ id: I.device.id }]);
		await message(call, W.token, gi.gid, 1, "idle", "a6-idle");
		const idaId = (await query(call, "SELECT id FROM accounts WHERE username='ida'"))[0].id;
		assert.ok(JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gi.gid}' AND message_id='a6-idle'`))[0].waiting).includes(idaId));
		const future = Math.floor(Date.now() / 1000) + 25 * 3600;
		const m = await call("GET", "/api/me", undefined, { token: I.token, testNow: future });
		assert.equal(m.status, 401, m.text);
		assert.ok((await query(call, `SELECT revoked_at FROM devices_device WHERE id='${I.device.id}'`))[0].revoked_at);
		assert.ok(!JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gi.gid}' AND message_id='a6-idle'`))[0].waiting).includes(idaId));
		assert.equal((await call("GET", "/api/me", undefined, { token: I.token, testNow: future })).status, 401);
		// idle web device revoked by GET /api/users/<handle>
		const I2 = await loginWeb(call, "ivy");
		await registerKey(call, I2.token, 6);
		const giv = await setupGroup(call, W, "a6-giv", [{ id: I2.device.id }]);
		await message(call, W.token, giv.gid, 1, "idle2", "a6-idle2");
		const ivyId = (await query(call, "SELECT id FROM accounts WHERE username='ivy'"))[0].id;
		assert.ok(JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${giv.gid}' AND message_id='a6-idle2'`))[0].waiting).includes(ivyId));
		const view = await call("GET", "/api/users/ivy", undefined, { token: W.token, testNow: future });
		assert.equal(view.status, 404, view.text);
		assert.deepEqual(view.json, { error: "not installed" });
		assert.ok((await query(call, `SELECT revoked_at FROM devices_device WHERE id='${I2.device.id}'`))[0].revoked_at);
		assert.ok(!JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${giv.gid}' AND message_id='a6-idle2'`))[0].waiting).includes(ivyId));
		const viewAgain = await call("GET", "/api/users/ivy", undefined, { token: W.token, testNow: future });
		assert.equal(viewAgain.status, 404);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A7 key-package claim/upload invariants", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "target"); await seedUser(call, "c1"); await seedUser(call, "c2"); await seedUser(call, "c3");
		const T = await newDevice(call, "target"); const C1 = await newDevice(call, "c1"); const C2 = await newDevice(call, "c2"); const C3 = await newDevice(call, "c3");
		assert.equal((await registerKey(call, T.token)).status, 200);
		assert.equal((await uploadPackages(call, T.token, ["pkg1", "pkg2"], "last")).status, 200);
		const claims = await Promise.all([C1, C2, C3].map((c) => call("POST", "/api/keypackages/claim", { handle: "target" }, { token: c.token })));
		const got = [];
		for (const r of claims) {
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.key_packages.length, 1);
			got.push(unb64(r.json.key_packages[0].key_package));
		}
		assert.equal(got.filter((x) => x === "pkg1").length, 1);
		assert.equal(got.filter((x) => x === "pkg2").length, 1);
		assert.ok(got.filter((x) => x === "last").length >= 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${T.id}' AND last_resort=0`))[0].n, 0);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${T.id}' AND last_resort=1`))[0].n, 1);
		// lost response then next claim returns next package, never deleted one
		await seedUser(call, "t2");
		const T2 = await newDevice(call, "t2");
		await registerKey(call, T2.token, 2);
		await uploadPackages(call, T2.token, ["q1", "q2"], "qlast");
		const dropped = await call("POST", "/api/keypackages/claim", { handle: "t2" }, { token: C1.token, drop: "external", requestId: "a7-drop" });
		assert.equal(dropped.status, 500);
		const next = await call("POST", "/api/keypackages/claim", { handle: "t2" }, { token: C1.token });
		assert.equal(next.status, 200);
		assert.equal(unb64(next.json.key_packages[0].key_package), "q2");
		// trap rolls back all deletes
		await seedUser(call, "t3");
		const T3 = await newDevice(call, "t3");
		await registerKey(call, T3.token, 3);
		await uploadPackages(call, T3.token, ["r1", "r2"], "rlast");
		for (const fault of ["fail", "trap", "trap:mid", "fail:after"]) {
			const tr = await call("POST", "/api/keypackages/claim", { handle: "t3" }, { token: C1.token, fault });
			assert.equal(tr.status, 500, `${fault}: ${tr.status}`);
			assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${T3.id}' AND last_resort=0`))[0].n, 2);
		}
		const ok = await call("POST", "/api/keypackages/claim", { handle: "t3" }, { token: C1.token });
		assert.equal(unb64(ok.json.key_packages[0].key_package), "r1");
		// multi-device claim trap rolls back all targets
		await seedUser(call, "t4");
		const T4a = await newDevice(call, "t4", "A"); const T4b = await newDevice(call, "t4", "B");
		await registerKey(call, T4a.token, 4); await registerKey(call, T4b.token, 5);
		await uploadPackages(call, T4a.token, ["s1"], "slast-a");
		await uploadPackages(call, T4b.token, ["s2"], "slast-b");
		assert.equal((await call("POST", "/api/keypackages/claim", { handle: "t4" }, { token: C1.token, fault: "trap:mid" })).status, 500);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id IN ('${T4a.id}','${T4b.id}') AND last_resort=0`))[0].n, 2);
		const multi = await call("POST", "/api/keypackages/claim", { handle: "t4" }, { token: C1.token });
		assert.equal(multi.status, 200);
		assert.equal(multi.json.key_packages.length, 2);
		assert.deepEqual(multi.json.key_packages.map((x) => unb64(x.key_package)).sort(), ["s1", "s2"]);
		// upload concurrency: two 150-package uploads cap at 200, one last_resort, one first work row
		await seedUser(call, "up");
		const UP = await newDevice(call, "up", "Main"); const UPother = await newDevice(call, "up", "Other");
		await registerKey(call, UP.token, 7);
		const outboxBefore = (await query(call, "SELECT count(*) AS n FROM work_outbox WHERE kind='wake'"))[0].n;
		const mk = (prefix) => Array.from({ length: 100 }, (_, i) => `${prefix}-${i}`);
		const [u1, u2] = await Promise.all([
			uploadPackages(call, UP.token, mk("a"), "last-a"),
			uploadPackages(call, UP.token, mk("b"), "last-b"),
		]);
		assert.equal(u1.status, 200, u1.text);
		assert.equal(u2.status, 200, u2.text);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${UP.id}' AND last_resort=0`))[0].n, 200);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${UP.id}' AND last_resort=1`))[0].n, 1);
		assert.equal((await query(call, "SELECT count(*) AS n FROM work_outbox WHERE kind='wake'"))[0].n, outboxBefore + 1);
		const moreUp = await uploadPackages(call, UP.token, mk("c"), "last-c");
		assert.equal(moreUp.status, 200);
		assert.equal(moreUp.json.available, 200);
		assert.equal((await query(call, "SELECT count(*) AS n FROM work_outbox WHERE kind='wake'"))[0].n, outboxBefore + 1);
		// failed upload rolls back packages, last_resort, waiters and work
		await seedUser(call, "uf");
		const UF = await newDevice(call, "uf", "Main"); await newDevice(call, "uf", "Other");
		await registerKey(call, UF.token, 8);
		const beforeUF = {
			outbox: (await query(call, "SELECT count(*) AS n FROM work_outbox"))[0].n,
			waiting: (await query(call, "SELECT count(*) AS n FROM mls_waiting"))[0].n,
		};
		const fail = await uploadPackages(call, UF.token, mk("f"), "lf", { fault: "trap:after" });
		assert.equal(fail.status, 500);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${UF.id}'`))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM work_outbox"))[0].n, beforeUF.outbox);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_waiting"))[0].n, beforeUF.waiting);
		const tooMany = await uploadPackages(call, UF.token, Array.from({ length: 101 }, (_, i) => `x${i}`));
		assert.equal(tooMany.status, 400);
		assert.equal(tooMany.json.error, "key_packages: up to 100");
		assert.equal((await uploadPackages(call, UF.token, ["ok"])).status, 200);
		// waiter wake mechanics
		await seedUser(call, "waiting-target");
		const WT = await newDevice(call, "waiting-target");
		const wait = await call("POST", "/api/users/waiting-target/wait", {}, { token: C1.token });
		assert.equal(wait.status, 202);
		const w = await uploadPackages(call, WT.token, ["zz"], "zzlast", {});
		assert.equal(w.status, 409); // no signature key yet
		await registerKey(call, WT.token, 9);
		assert.equal((await uploadPackages(call, WT.token, ["zz"], "zzlast")).status, 200);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_waiting WHERE target_id=(SELECT id FROM accounts WHERE username='waiting-target')"))[0].n, 0);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A8 delivery and ack ordering/idempotence", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "sam"); await seedUser(call, "u1"); await seedUser(call, "v1");
		const S = await newDevice(call, "sam");
		const Ua = await newDevice(call, "u1", "A"); const Ub = await newDevice(call, "u1", "B"); const V = await newDevice(call, "v1");
		const { gid } = await setupGroup(call, S, "a8-g", [Ua, Ub, V]);
		for (const d of [Ua, Ub, V]) await clearInbox(call, d.token);
		assert.equal((await message(call, S.token, gid, 1, "ack-me", "ack-m")).status, 200);
		const ids = {};
		for (const [k, d] of [["a", Ua], ["b", Ub], ["v", V]]) {
			const s = await sync(call, d.token, 0);
			assert.equal(s.json.envelopes.length, 1);
			ids[k] = s.json.envelopes[0].id;
		}
		let a = await ack(call, Ua.token, ids.a);
		assert.equal(a.status, 200);
		assert.deepEqual(a.json, { deleted: 1 });
		let del = (await query(call, `SELECT waiting, reached, delivered_at FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m'`))[0];
		const u1Id = (await query(call, "SELECT id FROM accounts WHERE username='u1'"))[0].id;
		const v1Id = (await query(call, "SELECT id FROM accounts WHERE username='v1'"))[0].id;
		assert.deepEqual(JSON.parse(del.waiting), [v1Id]);
		assert.equal(del.reached, 1);
		assert.equal(del.delivered_at, null);
		assert.deepEqual((await delivered(call, S.token, ["ack-m"])).json, { delivered: [] });
		// sibling of same user ack retry no-op on delivery
		a = await ack(call, Ub.token, ids.b);
		assert.deepEqual(a.json, { deleted: 1 });
		del = (await query(call, `SELECT waiting, reached, delivered_at FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m'`))[0];
		assert.deepEqual(JSON.parse(del.waiting), [v1Id]);
		assert.equal(del.delivered_at, null);
		// last user ack sets delivered once
		a = await ack(call, V.token, ids.v);
		assert.deepEqual(a.json, { deleted: 1 });
		del = (await query(call, `SELECT waiting, reached, delivered_at FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m'`))[0];
		assert.deepEqual(JSON.parse(del.waiting), []);
		const firstDeliveredAt = del.delivered_at;
		assert.ok(firstDeliveredAt);
		assert.deepEqual((await delivered(call, S.token, ["ack-m"])).json, { delivered: ["ack-m"] });
		a = await ack(call, V.token, ids.v);
		assert.deepEqual(a.json, { deleted: 0 });
		assert.equal((await query(call, `SELECT delivered_at FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m'`))[0].delivered_at, firstDeliveredAt);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m'`))[0].n, 1);
		// ack only deletes that device's envelopes <= up_to
		await message(call, S.token, gid, 1, "second", "ack-m2");
		const m2ids = {};
		for (const [k, d] of [["a", Ua], ["b", Ub], ["v", V]]) {
			m2ids[k] = (await sync(call, d.token, 0)).json.envelopes[0].id;
		}
		await ack(call, Ua.token, m2ids.a);
		assert.equal((await sync(call, Ub.token, 0)).json.envelopes.length, 1);
		assert.equal((await sync(call, V.token, 0)).json.envelopes.length, 1);
		await clearInbox(call, Ub.token); await clearInbox(call, V.token);
		// failed ack rolls back delivery and deletion
		await message(call, S.token, gid, 1, "third", "ack-m3");
		const m3 = (await sync(call, Ua.token, 0)).json.envelopes[0];
		const baseWait = (await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m3'`))[0].waiting;
		for (const fault of ["fail", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await ack(call, Ua.token, m3.id, { fault });
			assert.equal(r.status, 500, `${fault}: ${r.status}`);
			assert.equal((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='ack-m3'`))[0].waiting, baseWait);
			assert.equal((await sync(call, Ua.token, 0)).json.envelopes.some((e) => e.id === m3.id), true);
		}
		assert.deepEqual((await ack(call, Ua.token, m3.id)).json, { deleted: 1 });
		// removal crosses off only when user's last active member device is gone
		await seedUser(call, "r"); await seedUser(call, "w");
		const W = await newDevice(call, "w"); const R1 = await newDevice(call, "r", "1"); const R2 = await newDevice(call, "r", "2");
		const gr = await setupGroup(call, W, "a8-gr", [R1, R2]);
		await message(call, W.token, gr.gid, 1, "rem", "a8-rem");
		const rid = (await query(call, "SELECT id FROM accounts WHERE username='r'"))[0].id;
		assert.ok(JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gr.gid}' AND message_id='a8-rem'`))[0].waiting).includes(rid));
		let cm = await commit(call, W.token, gr.gid, 1, { remove: [R1.id], pid: "rm1" });
		assert.equal(cm.status, 200, cm.text);
		assert.ok(JSON.parse((await query(call, `SELECT waiting FROM mls_delivery WHERE group_id='${gr.gid}' AND message_id='a8-rem'`))[0].waiting).includes(rid));
		cm = await commit(call, W.token, gr.gid, 2, { remove: [R2.id], pid: "rm2" });
		assert.equal(cm.status, 200, cm.text);
		const final = (await query(call, `SELECT waiting, reached, delivered_at FROM mls_delivery WHERE group_id='${gr.gid}' AND message_id='a8-rem'`))[0];
		assert.deepEqual(JSON.parse(final.waiting), []);
		assert.equal(final.delivered_at, null);
		assert.deepEqual((await delivered(call, W.token, ["a8-rem"])).json, { delivered: [] });
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A8b request-id receipts and retry after commit", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await createGroup(call, A.token, "a8b-g");
		// commit with internal drop
		const c1 = await commit(call, A.token, gid, 0, { add: [B.id], pid: "rc", o: { requestId: "rid-commit", drop: "internal" } });
		assert.equal(c1.status, 200, c1.text);
		assert.deepEqual(c1.json, { epoch: 1 });
		assert.equal((await query(call, `SELECT epoch FROM mls_group WHERE id='${gid}'`))[0].epoch, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}'`))[0].n, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM receipts WHERE id='rid-commit'`))[0].n, 1);
		// message with internal drop: one effect
		const m1 = await message(call, A.token, gid, 1, "once", "rcpt-m", { requestId: "rid-msg", drop: "internal" });
		assert.equal(m1.status, 200, m1.text);
		assert.deepEqual(m1.json, { status: "sent" });
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application'`))[0].n, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_delivery WHERE group_id='${gid}' AND message_id='rcpt-m'`))[0].n, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM receipts WHERE id='rid-msg'`))[0].n, 1);
		// external drop: first 500 with effect committed, retry same id returns stored answer
		const m2 = await message(call, A.token, gid, 1, "ext", "rcpt-ext", { requestId: "rid-ext", drop: "external" });
		assert.equal(m2.status, 500);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application'`))[0].n, 2);
		const m2retry = await message(call, A.token, gid, 1, "ext", "rcpt-ext", { requestId: "rid-ext" });
		assert.equal(m2retry.status, 200, m2retry.text);
		assert.deepEqual(m2retry.json, { status: "sent" });
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application'`))[0].n, 2);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_delivery WHERE group_id='${gid}' AND message_id='rcpt-ext'`))[0].n, 1);
		const stored = await query(call, `SELECT answer FROM receipts WHERE id='rid-msg'`);
		assert.ok(stored[0].answer.startsWith("200|"));
		// claim receipt
		await seedUser(call, "tgt");
		const T = await newDevice(call, "tgt");
		await registerKey(call, T.token, 2);
		await uploadPackages(call, T.token, ["p1", "p2"], "plast");
		const cl = await call("POST", "/api/keypackages/claim", { handle: "tgt" }, { token: B.token, requestId: "rid-claim", drop: "internal" });
		assert.equal(cl.status, 200, cl.text);
		assert.equal(unb64(cl.json.key_packages[0].key_package), "p1");
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_keypackage WHERE device_id='${T.id}' AND last_resort=0`))[0].n, 1);
		const cl2 = await call("POST", "/api/keypackages/claim", { handle: "tgt" }, { token: B.token });
		assert.equal(unb64(cl2.json.key_packages[0].key_package), "p2");
		// login poll receipt
		await seedUser(call, "lu");
		const st = await loginStart(call, { name: "L", platform: "android" });
		await approveLogin(call, st.json.user_code, "lu");
		const poll = await call("POST", "/api/login/poll", { device_code: st.json.device_code }, { requestId: "rid-poll", drop: "internal" });
		assert.equal(poll.status, 200, poll.text);
		assert.equal(poll.json.status, "approved");
		assert.equal((await query(call, "SELECT count(*) AS n FROM devices_device WHERE user_id=(SELECT id FROM accounts WHERE username='lu')"))[0].n, 1);
		const pollRec = await query(call, `SELECT answer FROM receipts WHERE id='rid-poll'`);
		assert.ok(pollRec[0].answer.includes(poll.json.token));
		const poll2 = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.deepEqual(poll2.json, { status: "expired" });
		assert.equal((await query(call, "SELECT count(*) AS n FROM devices_device WHERE user_id=(SELECT id FROM accounts WHERE username='lu')"))[0].n, 1);
		// client repeat with new request id still follows B1 (new envelopes, one Delivery)
		const again = await message(call, A.token, gid, 1, "once", "rcpt-m");
		assert.equal(again.status, 200);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application'`))[0].n, 3);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_delivery WHERE group_id='${gid}' AND message_id='rcpt-m'`))[0].n, 1);
		// pruning after one day
		const future = Math.floor(Date.now() / 1000) + 2 * 86400;
		const ackRes = await ack(call, B.token, 0, { testNow: future });
		assert.equal(ackRes.status, 200);
		assert.equal((await query(call, "SELECT count(*) AS n FROM receipts WHERE id IN ('rid-commit','rid-msg','rid-claim','rid-poll')"))[0].n, 0);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("B1/B2/B3 lost-answer client repeats", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob"); await seedUser(call, "carol");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob"); const C = await newDevice(call, "carol"); const C2 = await newDevice(call, "carol", "Second");
		const { gid } = await setupGroup(call, A, "b-g", [B, C]);
		// B1: retried message_id creates new envelopes, one Delivery, same waiting
		await clearInbox(call, B.token); await clearInbox(call, C.token);
		assert.equal((await message(call, A.token, gid, 1, "dup-data", "same-msg")).status, 200);
		const env1 = await query(call, `SELECT id FROM mls_envelope WHERE group_id='${gid}' AND kind='application' ORDER BY id`);
		const del1 = await query(call, `SELECT id, waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='same-msg'`);
		assert.equal(env1.length, 2);
		assert.equal(del1.length, 1);
		const retry = await message(call, A.token, gid, 1, "dup-data", "same-msg");
		assert.equal(retry.status, 200);
		assert.deepEqual(retry.json, { status: "sent" });
		const env2 = await query(call, `SELECT id FROM mls_envelope WHERE group_id='${gid}' AND kind='application' ORDER BY id`);
		assert.equal(env2.length, 4);
		assert.ok(env2[2].id > env2[1].id);
		const del2 = await query(call, `SELECT id, waiting FROM mls_delivery WHERE group_id='${gid}' AND message_id='same-msg'`);
		assert.equal(del2.length, 1);
		assert.equal(del2[0].id, del1[0].id);
		assert.equal(del2[0].waiting, del1[0].waiting);
		// after epoch moved, retry same message returns 409 and inserts nothing
		assert.equal((await commit(call, A.token, gid, 1, { pid: "b1-c" })).status, 200);
		const stale = await message(call, A.token, gid, 1, "dup-data", "same-msg");
		assert.equal(stale.status, 409);
		assert.deepEqual(stale.json, { error: "stale epoch", epoch: 2 });
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application'`))[0].n, 4);
		// B2: commit retry after lost answer gets 409 and no new envelopes; sender has no own commit envelope
		const before = await query(call, "SELECT max(id) AS m FROM mls_envelope");
		const b2 = await commit(call, A.token, gid, 2, { pid: "b2-c" });
		assert.equal(b2.status, 200);
		assert.deepEqual(b2.json, { epoch: 3 });
		const retryC = await commit(call, A.token, gid, 2, { pid: "b2-c" });
		assert.equal(retryC.status, 409);
		assert.deepEqual(retryC.json, { error: "stale epoch", epoch: 3 });
		const after = await query(call, "SELECT max(id) AS m FROM mls_envelope");
		assert.ok(after[0].m > before[0].m);
		const senderSync = await sync(call, A.token, 0);
		assert.ok(senderSync.json.envelopes.every((e) => !(e.kind === "commit" && e.sender_device === A.id && e.epoch === 2)));
		const recip = await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='commit' AND epoch=2`);
		assert.ok(recip[0].n >= 2);
		// B3: leave retry, revoke retry, sign-out retry, login poll repeat
		assert.deepEqual((await leave(call, C.token, gid)).json, { status: "left" });
		assert.deepEqual((await leave(call, C.token, gid)).json, { status: "left" });
		const g2 = await setupGroup(call, A, "b-g2", [B, C]);
		const rev = await call("POST", `/api/devices/${C.id}/revoke`, {}, { token: C2.token });
		assert.equal(rev.status, 200);
		assert.deepEqual(rev.json, { status: "revoked" });
		const rev2 = await call("POST", `/api/devices/${C.id}/revoke`, {}, { token: C2.token });
		assert.equal(rev2.status, 200);
		assert.deepEqual(rev2.json, { status: "revoked" });
		const so = await call("POST", "/api/devices/current/sign-out", {}, { token: B.token });
		assert.equal(so.status, 200);
		assert.deepEqual(so.json, { status: "signed_out" });
		assert.equal((await call("POST", "/api/devices/current/sign-out", {}, { token: B.token })).status, 401);
		await seedUser(call, "lp");
		const st = await loginStart(call, { platform: "android" });
		await approveLogin(call, st.json.user_code, "lp");
		const p1 = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.equal(p1.json.status, "approved");
		const p2 = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.deepEqual(p2.json, { status: "expired" });
		assert.equal((await query(call, "SELECT count(*) AS n FROM devices_device WHERE user_id=(SELECT id FROM accounts WHERE username='lp')"))[0].n, 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("A9 cross-group cursor ordering under concurrency", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "d"); await seedUser(call, "sa"); await seedUser(call, "sb");
		const D = await newDevice(call, "d");
		const SA = await newDevice(call, "sa"); const SB = await newDevice(call, "sb");
		const ga = await setupGroup(call, SA, "a9-a", [D]);
		const gb = await setupGroup(call, SB, "a9-b", [D]);
		await clearInbox(call, D.token);
		const seen = [];
		let cursor = 0;
		const drain = async () => {
			const s = await sync(call, D.token, cursor);
			assert.equal(s.status, 200);
			const envs = s.json.envelopes;
			for (const e of envs) {
				assert.ok(e.id > cursor, `id ${e.id} <= cursor ${cursor}`);
				seen.push(e.id);
			}
			if (envs.length) {
				cursor = envs[envs.length - 1].id;
				const a = await ack(call, D.token, cursor);
				assert.equal(a.status, 200);
			}
			return envs;
		};
		for (let i = 0; i < 12; i++) {
			const ops = [
				message(call, SA.token, ga.gid, 1, `a-${i}`, `a9-a-${i}`),
				message(call, SB.token, gb.gid, 1, `b-${i}`, `a9-b-${i}`),
				drain(),
			];
			const [ra, rb] = await Promise.all(ops);
			assert.equal(ra.status, 200, ra.text);
			assert.equal(rb.status, 200, rb.text);
		}
		// concurrent commits on both groups interleaved with drain
		for (let i = 0; i < 4; i++) {
			const epochA = 1 + i;
			const epochB = 1 + i;
			const [ca, cb] = await Promise.all([
				commit(call, SA.token, ga.gid, epochA, { pid: `ca-${i}` }),
				commit(call, SB.token, gb.gid, epochB, { pid: `cb-${i}` }),
				drain(),
			]);
			assert.equal(ca.status, 200, ca.text);
			assert.equal(cb.status, 200, cb.text);
			const ma = await message(call, SA.token, ga.gid, epochA + 1, `after-a-${i}`, `a9-aa-${i}`);
			const mb = await message(call, SB.token, gb.gid, epochB + 1, `after-b-${i}`, `a9-bb-${i}`);
			assert.equal(ma.status, 200, ma.text);
			assert.equal(mb.status, 200, mb.text);
			await drain();
		}
		let more = await drain();
		while (more.length) more = await drain();
		const expected = await query(call, `SELECT id FROM mls_envelope WHERE recipient_id='${D.id}' ORDER BY id`);
		assert.equal(expected.length, 0); // all acked
		const allCreated = await query(call, `SELECT id FROM mls_envelope WHERE recipient_id='${D.id}' ORDER BY id`);
		assert.equal(allCreated.length, 0);
		const deliveryIds = await query(call, `SELECT id FROM mls_delivery WHERE group_id IN ('${ga.gid}','${gb.gid}')`);
		assert.ok(deliveryIds.length >= 24);
		for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1], `seen not increasing at ${i}: ${seen[i - 1]} -> ${seen[i]}`);
		assert.equal(new Set(seen).size, seen.length);
		const seenCount = seen.length;
		const totalCreated = await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${D.id}'`);
		assert.equal(totalCreated[0].n, 0);
		// no gaps: captured sequence range covered by seen ids (all ids from min to max)
		const min = Math.min(...seen), max = Math.max(...seen);
		assert.equal(seenCount, max - min + 1);
		// check commit-before-later message ordering was observed: query would be gone now; API order already serialized
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("C1 atomic fault/trap matrix", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const snap = async () => ({
			devices: (await query(call, "SELECT count(*) AS n FROM devices_device"))[0].n,
			keys: (await query(call, "SELECT count(*) AS n FROM mls_keypackage"))[0].n,
			groups: (await query(call, "SELECT count(*) AS n FROM mls_group"))[0].n,
			members: (await query(call, "SELECT count(*) AS n FROM mls_groupmember"))[0].n,
			envs: (await query(call, "SELECT count(*) AS n FROM mls_envelope"))[0].n,
			deliveries: (await query(call, "SELECT count(*) AS n FROM mls_delivery"))[0].n,
			outbox: (await query(call, "SELECT count(*) AS n FROM work_outbox"))[0].n,
			seqE: (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0]?.seq ?? 0,
			seqK: (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_keypackage'"))[0]?.seq ?? 0,
			seqGm: (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_groupmember'"))[0]?.seq ?? 0,
			lastSeenA: (await query(call, `SELECT last_seen_at FROM devices_device WHERE id='${A.id}'`))[0].last_seen_at,
		});
		// register_key fault/trap
		let base = await snap();
		for (const fault of ["fail", "trap", "fail:after", "trap:after"]) {
			const r = await registerKey(call, A.token, 3, { fault });
			assert.equal(r.status, 500, `${fault}`);
		}
		assert.equal((await query(call, `SELECT signature_key IS NULL AS n FROM devices_device WHERE id='${A.id}'`))[0].n, 1);
		assert.equal((await registerKey(call, A.token, 3)).status, 200);
		const dupKey = await registerKey(call, A.token, 4);
		assert.equal(dupKey.status, 409);
		assert.equal(dupKey.json.error, "this device already has a different key");
		// upload fault/trap
		base = await snap();
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await uploadPackages(call, A.token, ["z1", "z2"], "zlast", { fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `upload ${fault} changed state`);
		}
		assert.equal((await uploadPackages(call, A.token, ["z1"], "zlast")).status, 200);
		// claim fault/trap
		base = await snap();
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await call("POST", "/api/keypackages/claim", { handle: "alice" }, { token: B.token, fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `claim ${fault} changed state`);
		}
		// group create fault/trap
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const before = await snap();
			const r = await call("POST", "/api/groups", { group_id: b64(`c1-${fault}`) }, { token: A.token, fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), before, `group ${fault} changed state`);
		}
		const g = await createGroup(call, A.token, "c1-g");
		assert.equal(g.r.status, 201);
		await commit(call, A.token, g.gid, 0, { add: [B.id] });
		// commit fault/trap
		base = await snap();
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await commit(call, A.token, g.gid, 1, { pid: `fc-${fault}`, o: { fault } });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `commit ${fault} changed state`);
		}
		const okCommit = await commit(call, A.token, g.gid, 1, { pid: "c1-c" });
		assert.equal(okCommit.status, 200);
		assert.equal(okCommit.json.epoch, 2);
		// message fault/trap
		base = await snap();
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await message(call, A.token, g.gid, 2, `bad-${fault}`, `c1-bad-${fault.replaceAll(":", "-")}`, { fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `message ${fault} changed state`);
		}
		assert.equal((await message(call, A.token, g.gid, 2, "good", "c1-good")).status, 200);
		// leave fault/trap
		base = await snap();
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await leave(call, B.token, g.gid, { fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `leave ${fault} changed state`);
		}
		// ack fault/trap
		base = await snap();
		const bSync = await sync(call, B.token, 0);
		const up = bSync.json.envelopes[bSync.json.envelopes.length - 1].id;
		for (const fault of ["fail", "trap", "fail:mid", "trap:mid", "fail:after", "trap:after"]) {
			const r = await ack(call, B.token, up, { fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `ack ${fault} changed state`);
		}
		// revoke fault/trap via sign-out
		base = await snap();
		for (const fault of ["fail", "trap", "fail:after", "trap:after"]) {
			const r = await call("POST", "/api/devices/current/sign-out", {}, { token: B.token, fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `signout ${fault} changed state`);
		}
		// login_poll fault/trap
		await seedUser(call, "lp");
		const st = await loginStart(call, { platform: "android" });
		await approveLogin(call, st.json.user_code, "lp");
		base = await snap();
		for (const fault of ["fail", "trap", "fail:after", "trap:after"]) {
			const r = await call("POST", "/api/login/poll", { device_code: st.json.device_code }, { fault });
			assert.equal(r.status, 500, `${fault}`);
			assert.deepEqual(await snap(), base, `poll ${fault} changed state`);
		}
		const pollOk = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.equal(pollOk.status, 200);
		assert.equal(pollOk.json.status, "approved");
		// typing fault/trap
		await message(call, A.token, g.gid, 2, "pre", "c1-pre");
		for (const fault of ["fail", "trap", "fail:after", "trap:after"]) {
			const r = await call("POST", "/api/typing", { group_id: g.gid }, { token: A.token, fault });
			assert.equal(r.status, 500, `${fault}`);
		}
		const typing = await call("POST", "/api/typing", { group_id: g.gid }, { token: A.token, testNow: Math.floor(Date.now() / 1000) + 10 });
		assert.equal(typing.status, 200);
		// sequence not advanced by failures: next successful message gets expected id
		const seqBefore = (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq;
		assert.equal((await message(call, A.token, g.gid, 2, "next", "c1-next")).status, 200);
		const seqAfter = (await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq;
		assert.equal(seqAfter, seqBefore + 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("C2 persistence across restart", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vchat-blood-c2-"));
	let s1, s2;
	try {
		s1 = await start({ persist: dir });
		await seedUser(s1.call, "alice"); await seedUser(s1.call, "bob");
		const A = await newDevice(s1.call, "alice"); const B = await newDevice(s1.call, "bob");
		await registerKey(s1.call, A.token, 10);
		await uploadPackages(s1.call, A.token, ["persist-p1"], "persist-last");
		const g = await setupGroup(s1.call, A, "c2-g", [B]);
		await message(s1.call, A.token, g.gid, 1, "persist", "c2-m");
		await call1Wait(s1.call, "POST", "/api/users/alice/wait", {}, B.token);
		const snap = async (call) => ({
			accounts: await query(call, "SELECT id, username, email FROM accounts ORDER BY id"),
			devices: await query(call, "SELECT id, user_id, token_hash, revoked_at, signature_key IS NOT NULL AS has_key FROM devices_device ORDER BY id"),
			groups: await query(call, "SELECT id, epoch FROM mls_group ORDER BY id"),
			members: await query(call, "SELECT group_id, device_id FROM mls_groupmember ORDER BY group_id, device_id"),
			keys: await query(call, "SELECT id, device_id, data, last_resort FROM mls_keypackage ORDER BY id"),
			envelopes: await query(call, "SELECT id, recipient_id, group_id, kind, epoch, sender_id, data, delivery_id FROM mls_envelope ORDER BY id"),
			deliveries: await query(call, "SELECT id, group_id, message_id, sender_id, waiting, reached, delivered_at FROM mls_delivery ORDER BY id"),
			waiting: await query(call, "SELECT waiter_id, target_id FROM mls_waiting ORDER BY id"),
			outbox: await query(call, "SELECT id, kind, payload, done_at FROM work_outbox ORDER BY id"),
			seqEnvelope: await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"),
			boot: await query(call, "SELECT v FROM meta WHERE k='boot'"),
			importMeta: await query(call, "SELECT v FROM meta WHERE k='import_finalized'"),
		});
		const before = await snap(s1.call);
		assert.equal(before.boot[0].v, "1");
		await s1.mf.dispose();
		s1 = null;
		s2 = await start({ persist: dir });
		const after = await snap(s2.call);
		assert.deepEqual({ ...after, boot: null }, { ...before, boot: null });
		assert.equal(after.boot[0].v, "2");
		const me = await s2.call("GET", "/api/me", undefined, { token: A.token });
		assert.equal(me.status, 200, me.text);
		const seqBefore = after.seqEnvelope[0].seq;
		const r = await message(s2.call, A.token, g.gid, 1, "after-restart", "c2-m2");
		assert.equal(r.status, 200, r.text);
		const env2 = await query(s2.call, "SELECT id FROM mls_envelope ORDER BY id DESC LIMIT 1");
		assert.ok(env2[0].id > seqBefore);
	} finally {
		if (s1) await s1.mf.dispose();
		if (s2) await s2.mf.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

async function call1Wait(call, method, url, body, token) {
	const r = await call(method, url, body, { token });
	assert.equal(r.status, 202, r.text);
}

// ---------------------------------------------------------------------------
section("FIX1 large backlog sync in bounded pages", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "form-large", [B]);
		await clearInbox(call, B.token);
		const big = Buffer.alloc(256 * 1024, 0x61).toString("base64");
		const body = { group_id: gid, epoch: 1, data: big };
		for (let i = 0; i < 300; i++) {
			const r = await call("POST", "/api/groups/messages", body, { token: A.token });
			assert.equal(r.status, 200, `${i}: ${r.status} ${r.text.slice(0, 200)}`);
		}
		const ids = [];
		let after = 0;
		let pages = 0;
		while (true) {
			const s = await sync(call, B.token, after);
			assert.equal(s.status, 200, s.text.slice(0, 500));
			assert.ok(s.text.length <= 6 * 1024 * 1024, `page too big: ${s.text.length}`);
			const envs = s.json.envelopes;
			if (envs.length === 0) break;
			pages++;
			assert.ok(envs.length <= 100);
			for (const e of envs) {
				assert.ok(e.id > after, `id ${e.id} <= ${after}`);
				assert.equal(e.kind, "application");
				assert.equal(e.data, big);
				ids.push(e.id);
				after = e.id;
			}
			const a = await ack(call, B.token, after);
			assert.equal(a.status, 200, a.text);
		}
		assert.ok(pages > 3, `expected multiple bounded pages, got ${pages}`);
		assert.equal(ids.length, 300);
		for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1]);
		const left = await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${B.id}'`);
		assert.equal(left[0].n, 0);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX2 receipts: reads excluded, op-scoped, 10-minute alarm", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice", "Alice"); await seedUser(call, "bob", "Bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "fix2-g", [B]);
		// Reads must not create receipts.
		const beforeIds = (await query(call, "SELECT id FROM receipts ORDER BY id")).map((r) => r.id);
		assert.equal((await query(call, "SELECT count(*) AS n FROM vsuite_receipts"))[0].n, beforeIds.length, "receipts must use vendored vsuite_receipts");
		const reads = [
			await call("GET", "/api/me", undefined, { token: A.token }),
			await sync(call, A.token, 0),
			await delivered(call, A.token, []),
			await call("GET", "/api/keypackages", undefined, { token: A.token }),
			await call("POST", "/api/_test/query", { sql: "SELECT 1 AS one" }),
		];
		for (const r of reads) assert.equal(r.status, 200, `${r.status} ${r.text}`);
		{
			const evRes = await mf.dispatchFetch("http://vchat/api/events", { headers: { authorization: `Bearer ${A.token}` } });
			assert.equal(evRes.status, 200);
			const evReader = evRes.body.getReader();
			const first = await evReader.read();
			assert.ok(new TextDecoder().decode(first.value).includes("event: wake"));
			await evReader.cancel();
		}
		const userRead = await call("GET", "/api/users/alice", undefined, { token: A.token });
		assert.ok(userRead.status === 200 || userRead.status === 404);
		const afterIds = (await query(call, "SELECT id FROM receipts ORDER BY id")).map((r) => r.id);
		assert.deepEqual(afterIds, beforeIds, "a read wrote a receipt");
		// Same request id only answers the same operation (and keeps per-op receipts).
		const sent = await message(call, A.token, gid, 1, "scope", "fix2-scope", { requestId: "same-request-id" });
		assert.equal(sent.status, 200, sent.text);
		assert.deepEqual(sent.json, { status: "sent" });
		// An id used by another operation is refused, never answered with the old operation's answer.
		const typed = await call("POST", "/api/typing", { group_id: gid }, { token: A.token, requestId: "same-request-id" });
		assert.equal(typed.status, 500, typed.text);
		const sentAgain = await message(call, A.token, gid, 1, "scope", "fix2-scope", { requestId: "same-request-id" });
		assert.deepEqual(sentAgain.json, { status: "sent" });
		const readAgain = await sync(call, A.token, 0, { requestId: "same-request-id" });
		assert.equal(readAgain.status, 200);
		assert.ok(Array.isArray(readAgain.json.envelopes));
		const rows = await query(call, "SELECT id, op, answer FROM receipts WHERE id='same-request-id' ORDER BY op");
		assert.deepEqual(rows.map((r) => r.op), ["message"]);
		// Ten-minute expiry by alarm even when nobody writes; token must disappear.
		const realNow = Math.floor(Date.now() / 1000);
		const oldNow = realNow - 597;
		const st = await loginStart(call, { platform: "android", name: "Leak Phone" }, { testNow: oldNow });
		assert.equal(st.status, 200, st.text);
		const ap = await call("POST", "/api/_test/approve-login", { user_code: st.json.user_code, username: "alice" }, { testNow: oldNow });
		assert.equal(ap.status, 200, ap.text);
		const poll = await call("POST", "/api/login/poll", { device_code: st.json.device_code }, { testNow: oldNow });
		assert.equal(poll.status, 200, poll.text);
		assert.equal(poll.json.status, "approved");
		const token = poll.json.token;
		const leakBefore = await query(call, `SELECT count(*) AS n FROM receipts WHERE instr(answer, '${token}') > 0`);
		assert.equal(leakBefore[0].n, 1, "login_poll receipt should hold the token before ten minutes");
		assert.equal((await query(call, `SELECT count(*) AS n FROM devices_device WHERE instr(token_hash, '${token}') > 0`))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM devices_device WHERE token_hash = '" + sha(token) + "'"))[0].n, 1);
		// No writes from here: alarm fires at oldNow+600 s and deletes the old receipt.
		let gone = false;
		const deadline = Date.now() + 9000;
		while (Date.now() < deadline) {
			const left = await query(call, `SELECT count(*) AS n FROM receipts WHERE instr(answer, '${token}') > 0`);
			if (left[0].n === 0) { gone = true; break; }
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.ok(gone, "alarm did not delete the ten-minute-old login_poll receipt");
		assert.equal((await query(call, `SELECT count(*) AS n FROM receipts WHERE instr(answer, '${token}') > 0`))[0].n, 0);
		assert.ok((await query(call, "SELECT count(*) AS n FROM receipts WHERE id='same-request-id'"))[0].n >= 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX3 worker retries with backoff and handles throws", async () => {
	let mod = null;
	try { mod = await import(new URL("./edge/retry.mjs", import.meta.url).href); } catch {}
	assert.ok(mod && typeof mod.withRetry === "function", "worker retry helper missing");
	const delays = mod.RETRY_DELAYS ?? [];
	assert.ok(delays.length >= 2 && delays.every((x, i) => x > 0 && (i === 0 || x > delays[i - 1])), "delays must grow");
	assert.ok(delays.reduce((a, b) => a + b, 0) <= 2000, "total backoff too long");
	// unit: thrown errors retried with growing pauses, then success
	let slept = [];
	let calls = 0;
	const out = await mod.withRetry(async () => { calls++; if (calls < 3) throw new Error("reset"); return "ok"; }, { sleep: async (ms) => slept.push(ms) });
	assert.equal(out, "ok");
	assert.equal(calls, 3);
	assert.deepEqual(slept, delays.slice(0, 2));
	// unit: response predicate retries only when asked; non-retryable returns at once
	let calls2 = 0;
	const out2 = await mod.withRetry(async () => ({ status: calls2++ === 0 ? 500 : 200, retry: calls2 === 1 }), {
		sleep: async () => {},
		shouldRetry: (r) => r.retry,
	});
	assert.equal(out2.status, 200);
	let calls3 = 0;
	const out3 = await mod.withRetry(async () => { calls3++; return { status: 400, retry: false }; }, { sleep: async () => {}, shouldRetry: (r) => r.retry });
	assert.equal(out3.status, 400);
	assert.equal(calls3, 1);
	// integration: app.fetch throws after commit; same request id retried and receipt answers
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "fix3-g", [B]);
		await clearInbox(call, B.token);
		const t0 = Date.now();
		const r = await message(call, A.token, gid, 1, "retry-me", "fix3-m", {
			requestId: "fix3-rid", headers: { "x-vchat-test-transient-after": "1" },
		});
		const elapsed = Date.now() - t0;
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "sent" });
		assert.ok(elapsed >= delays[0] - 30, `no pause before retry: ${elapsed}ms`);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application'`))[0].n, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM receipts WHERE id='fix3-rid'`))[0].n, 1);
		// app.fetch throws before reaching object twice, then succeeds
		const t1 = Date.now();
		const me = await call("GET", "/api/me", undefined, { token: A.token, headers: { "x-vchat-test-transient": "2" } });
		const elapsed2 = Date.now() - t1;
		assert.equal(me.status, 200, me.text);
		assert.ok(elapsed2 >= delays[0] + delays[1] - 30, `backoff too short: ${elapsed2}ms`);
		// exhausted throws return 500 and stay within about two seconds
		const t2 = Date.now();
		const bad = await call("GET", "/api/me", undefined, { token: A.token, headers: { "x-vchat-test-transient": "99" } });
		const elapsed3 = Date.now() - t2;
		assert.equal(bad.status, 500);
		assert.ok(elapsed3 <= 2300, `retry total too long: ${elapsed3}ms`);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX4 millisecond timestamps, loaded exact values, stable device order", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice", "Alice");
		const fixedMs = 1700000000123;
		let r = await call("POST", "/api/_test/create-device", { username: "alice", name: "One", platform: "android", token: "vct_fix4_one" }, { testNowMs: fixedMs });
		assert.equal(r.status, 200, r.text);
		const d1 = r.json;
		r = await call("POST", "/api/_test/create-device", { username: "alice", name: "Two", platform: "android", token: "vct_fix4_two" }, { testNowMs: fixedMs });
		assert.equal(r.status, 200, r.text);
		const d2 = r.json;
		const rows = await query(call, "SELECT id, created_at FROM devices_device ORDER BY rowid");
		const expected = "2023-11-14T22:13:20.123000+00:00";
		assert.equal(rows[0].created_at, expected);
		assert.equal(rows[1].created_at, expected);
		assert.match(rows[0].created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}\+00:00$/);
		// Ties on created_at keep insertion order.
		assert.equal((await registerKey(call, d1.token, 1)).status, 200);
		assert.equal((await registerKey(call, d2.token, 2)).status, 200);
		const listing = await call("GET", "/api/users/alice", undefined, { token: d1.token });
		assert.equal(listing.status, 200, listing.text);
		assert.deepEqual(listing.json.devices.map((x) => x.id), [d1.id, d2.id]);
		assert.equal(listing.json.devices[0].created_at, expected);
		// Loaded (old Django microsecond) timestamps are kept byte for byte.
		const loaded = "2025-01-02T03:04:05.123456+00:00";
		r = await call("POST", "/api/_test/create-device", { username: "alice", name: "Loaded", platform: "android", token: "vct_fix4_loaded", created_at: loaded });
		assert.equal(r.status, 200, r.text);
		const d3 = r.json;
		assert.equal((await query(call, `SELECT created_at FROM devices_device WHERE id='${d3.id}'`))[0].created_at, loaded);
		assert.equal((await registerKey(call, d3.token, 3)).status, 200);
		const listing2 = await call("GET", "/api/users/alice", undefined, { token: d1.token });
		assert.equal(listing2.json.devices.find((x) => x.id === d3.id).created_at, loaded);
		// A normal new request has at least milliseconds in its timestamp too.
		const realNow = Math.floor(Date.now());
		r = await call("POST", "/api/_test/create-device", { username: "alice", name: "Real", platform: "android", token: "vct_fix4_real" });
		assert.equal(r.status, 200, r.text);
		const real = (await query(call, `SELECT created_at FROM devices_device WHERE id='${r.json.id}'`))[0].created_at;
		assert.match(real, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX5 args JSON parsed once per Store call", async () => {
	const common = read("app/chat_common.blood");
	const argFn = common.slice(common.indexOf("pub fn Core_arg_text"), common.indexOf("pub fn Core_arg_now_ms"));
	assert.ok(argFn.length > 0, "Core_arg_text missing");
	assert.ok(!argFn.includes("Core_parse"), "Core_arg_text still parses args JSON");
	assert.ok((common + read("app/core_util.blood")).includes("pub struct Core_Args"), "parsed args carrier missing");
	const store = read("app/chat_store.blood");
	const at = store.indexOf("fn write(o: artery.Durable, op: str, args_text");
	assert.ok(at >= 0, "Store.write does not take raw args text");
	const impl = store.slice(at);
	assert.equal((impl.match(/Core_parse\(/g) ?? []).length, 1, "Store.write must parse the args JSON exactly once");
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "fix5-g", [B]);
		await clearInbox(call, B.token);
		const big = Buffer.alloc(256 * 1024, 0x62).toString("base64");
		const r = await call("POST", "/api/groups/messages", { group_id: gid, epoch: 1, data: big, message_id: "fix5-m" }, { token: A.token });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "sent" });
		const s = await sync(call, B.token, 0);
		assert.equal(s.status, 200);
		assert.equal(s.json.envelopes.length, 1);
		assert.equal(s.json.envelopes[0].data, big);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("ADMIN-1 laptop commands replace the Django admin pages", async () => {
	const cfg = read("cloudflare.config.ts");
	assert.match(cfg, /OPS_KEY: bindings\.secret\(\)/);
	{
		const { mf, call } = await start({ envExtra: { OPS_KEY: "" } });
		try {
			const r = await ops(call, { action: "list_users" }, "");
			assert.equal(r.status, 404, r.text);
		} finally { await mf.dispose(); }
	}
	const { mf, call } = await start();
	try {
		let r = await ops(call, { action: "list_users" }, "wrong");
		assert.equal(r.status, 404, r.text);
		// create-device makes the account when asked and prints the token once.
		r = await ops(call, { action: "create_device", handle: "laptop", name: "Laptop CLI", platform: "cli", create_user: true });
		assert.equal(r.status, 200, r.text);
		const laptopToken = r.json.token;
		const laptopDevice = r.json.device_id;
		assert.match(laptopToken, /^vct_/);
		assert.match(laptopDevice, /^[0-9a-f-]{36}$/);
		assert.equal((await call("GET", "/api/me", undefined, { token: laptopToken })).json.user.handle, "laptop");
		r = await ops(call, { action: "create_device", handle: "missing" });
		assert.equal(r.status, 404, r.text);
		r = await ops(call, { action: "list_users" });
		assert.equal(r.status, 200, r.text);
		const lu = r.json.users.find((u) => u.username === "laptop");
		assert.ok(lu && lu.id > 0 && lu.links.length === 0);
		r = await ops(call, { action: "list_devices", handle: "laptop" });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.devices.length, 1);
		assert.equal(r.json.devices[0].id, laptopDevice);
		// revoke-device signs it out.
		r = await ops(call, { action: "revoke_device", device_id: laptopDevice });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.status, "revoked");
		assert.equal((await call("GET", "/api/me", undefined, { token: laptopToken })).status, 401);
		r = await ops(call, { action: "list_devices", handle: "laptop" });
		assert.ok(r.json.devices[0].revoked_at);
		assert.equal((await ops(call, { action: "revoke_device", device_id: "00000000-0000-0000-0000-000000000000" })).status, 404);
		// approve-login creates/approves a phone's pending code.
		const started = await loginStart(call, { name: "Ops Phone", platform: "android" });
		assert.equal(started.status, 200, started.text);
		r = await ops(call, { action: "approve_login", code: started.json.user_code.toLowerCase().replace("-", ""), handle: "phoneuser", create_user: true });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.status, "approved");
		assert.equal(r.json.username, "phoneuser");
		const poll = await call("POST", "/api/login/poll", { device_code: started.json.device_code });
		assert.equal(poll.json.status, "approved");
		const phoneDevice = poll.json.device.id;
		const badLogin = await loginStart(call, { name: "Bad", platform: "android" });
		assert.equal((await ops(call, { action: "approve_login", code: badLogin.json.user_code, handle: "nobody" })).status, 404);
		assert.equal((await ops(call, { action: "approve_login", code: "ZZZZ-ZZZZ", handle: "phoneuser" })).status, 404);
		r = await ops(call, { action: "list_logins" });
		assert.equal(r.status, 200, r.text);
		assert.ok(r.json.logins.some((l) => l.user_code === started.json.user_code && l.status === "consumed"));
		// link/unlink account by hand.
		r = await ops(call, { action: "link_account", handle: "laptop", issuer: "https://id.crowder.cloud", sub: "sub-laptop" });
		assert.equal(r.status, 200, r.text);
		assert.equal((await query(call, "SELECT account_id FROM account_links WHERE issuer='https://id.crowder.cloud' AND sub='sub-laptop'"))[0].account_id, Number(lu.id));
		assert.equal((await ops(call, { action: "link_account", handle: "laptop", issuer: "https://id.crowder.cloud", sub: "sub-laptop" })).status, 200);
		assert.equal((await ops(call, { action: "link_account", handle: "phoneuser", issuer: "https://id.crowder.cloud", sub: "sub-laptop" })).status, 409);
		assert.equal((await ops(call, { action: "link_account", handle: "phoneuser", issuer: "https://id.crowder.cloud", sub: "sub-phone" })).status, 200);
		assert.equal((await ops(call, { action: "link_account", handle: "phoneuser", issuer: "https://id.crowder.cloud", sub: "sub-other" })).status, 409);
		r = await ops(call, { action: "unlink_account", issuer: "https://id.crowder.cloud", sub: "sub-laptop" });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.deleted, 1);
		// list groups.
		await seedUser(call, "groupuser");
		const GU = await newDevice(call, "groupuser");
		await registerKey(call, GU.token, 11);
		const { gid } = await createGroup(call, GU.token, "ops-group");
		r = await ops(call, { action: "list_groups" });
		assert.equal(r.status, 200, r.text);
		const grp = r.json.groups.find((g) => g.id === gid);
		assert.ok(grp && grp.epoch === 0 && grp.members === 1);
		// Admin ordering matches Django on Postgres en_US.UTF-8: UserAdmin by username, GroupAdmin by -pk.
		const sortedNames = ["Ábaco", "ABC", "ábc", "alpha", "apple", "Apple", "📚 Book", "Zebra"];
		const insertNames = ["Zebra", "apple", "alpha", "📚 Book", "ABC", "ábc", "Apple", "Ábaco"];
		const accountSql = insertNames.map((n, i) => `('${n}', 'test-fold-${i}', '', '', '${n}', '', '', 1, 0, 0, '2026-01-01T00:00:00+00:00', NULL)`).join(", ");
		let e = await call("POST", "/api/_test/exec", { sql: `INSERT INTO accounts (username, handle_fold, first_name, last_name, display_name, email, password, is_active, is_staff, is_superuser, date_joined, last_login) VALUES ${accountSql}` });
		assert.equal(e.status, 200, e.text);
		r = await ops(call, { action: "list_users" });
		assert.equal(r.status, 200, r.text);
		const sortedSeen = r.json.users.map((u) => u.username).filter((n) => sortedNames.includes(n));
		assert.deepEqual(sortedSeen, sortedNames, "list_users must follow Postgres username en_US order");
		const groupSql = insertNames.map((name, i) => `('${name}', 0, NULL, '2026-01-0${i + 1}T00:00:00+00:00')`).join(", ");
		e = await call("POST", "/api/_test/exec", { sql: `INSERT INTO mls_group (id, epoch, created_by_id, created_at) VALUES ${groupSql}` });
		assert.equal(e.status, 200, e.text);
		r = await ops(call, { action: "list_groups" });
		assert.equal(r.status, 200, r.text);
		const groupSeen = r.json.groups.map((g) => g.id).filter((id) => sortedNames.includes(id));
		assert.deepEqual(groupSeen, [...sortedNames].reverse(), "list_groups must follow Postgres -pk en_US order");
		// send-push queues a notice and wake for each active device.
		r = await ops(call, { action: "send_push", handle: "phoneuser" });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.devices.length, 1);
		assert.equal(r.json.devices[0].id, phoneDevice);
		assert.equal((await query(call, `SELECT count(*) AS n FROM push_notice WHERE device_id='${phoneDevice}' AND claimed_at IS NULL`))[0].n, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM work_outbox WHERE kind='wake' AND payload LIKE '%${phoneDevice}%'`))[0].n, 1);
		assert.equal((await ops(call, { action: "send_push", handle: "nobody" })).status, 404);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("C4 push stand-in, notices, timers, outbox/alarm retries", async () => {
	const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const serviceAccount = {
		project_id: "vchat-test", client_email: "firebase@vchat-test.iam.gserviceaccount.com",
		private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
		token_uri: "https://oauth2.googleapis.com/token",
	};
	let fcmStatus = 200;
	let tokenCalls = 0;
	let accessToken = "access-1";
	let calls = [];
	const b64u = (x) => Buffer.from(x).toString("base64url");
	const checkJwt = (assertion) => {
		const parts = assertion.split(".");
		assert.equal(parts.length, 3);
		const head = JSON.parse(Buffer.from(parts[0], "base64url").toString());
		const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
		assert.equal(head.alg, "RS256");
		assert.equal(claims.iss, serviceAccount.client_email);
		assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
		assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
		assert.ok(claims.exp > claims.iat);
		const ok = crypto.verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], "base64url"));
		assert.ok(ok, "FCM OAuth assertion signature must verify");
	};
	const outbound = async (request) => {
		const body = await request.text();
		const u = new URL(request.url);
		if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token" && request.method === "POST") {
			tokenCalls++;
			const form = new URLSearchParams(body);
			assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
			checkJwt(form.get("assertion"));
			return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 });
		}
		assert.equal(u.hostname, "fcm.googleapis.com");
		assert.equal(request.headers.get("authorization"), `Bearer ${accessToken}`);
		calls.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body });
		return new Response(fcmStatus === 200 ? "{}" : "boom", { status: fcmStatus });
	};
	const { mf, call } = await start({ outbound, envExtra: { FCM_SERVICE_ACCOUNT: JSON.stringify(serviceAccount) } });
	try {
		await seedUser(call, "pushuser"); await seedUser(call, "p2");
		const D1 = await newDevice(call, "pushuser", "One");
		const D2 = await newDevice(call, "pushuser", "Two");
		const O = await newDevice(call, "p2");
		let r = await call("POST", "/api/devices/current/push", { fcm_token: "fcm-1" }, { token: D1.token });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "ok", push: true });
		assert.ok((await query(call, `SELECT fcm_token, fcm_token_updated_at FROM devices_device WHERE id='${D1.id}'`))[0].fcm_token_updated_at.includes("."));
		r = await call("POST", "/api/devices/current/push", { fcm_token: "fcm-1" }, { token: D2.token });
		assert.equal(r.json.push, true);
		assert.equal((await query(call, `SELECT fcm_token FROM devices_device WHERE id='${D1.id}'`))[0].fcm_token, "");
		assert.equal((await query(call, `SELECT fcm_token FROM devices_device WHERE id='${D2.id}'`))[0].fcm_token, "fcm-1");
		// clear FCM token length limit and method check
		assert.equal((await call("POST", "/api/devices/current/push", { fcm_token: "x".repeat(4097) }, { token: D1.token })).status, 400);
		assert.equal((await call("GET", "/api/devices/current/push", undefined, { token: D1.token })).status, 405);
		// immediate test push: notice + data-only FCM wake synchronously; OAuth token fetched once
		calls = []; tokenCalls = 0;
		r = await call("POST", "/api/push/test", { delay_seconds: 0 }, { token: D2.token });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { scheduled_in: 0, push: true });
		assert.equal(tokenCalls, 1);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "https://fcm.googleapis.com/v1/projects/vchat-test/messages:send");
		assert.equal(calls[0].headers.authorization, "Bearer access-1");
		const sent = JSON.parse(calls[0].body);
		assert.deepEqual(sent, { message: { token: "fcm-1", data: { t: "wake" }, android: { priority: "HIGH", ttl: "600s", collapse_key: "wake" } } });
		assert.ok(!calls[0].body.includes("vChat") && !calls[0].body.includes("Push works"));
		let claim = await call("POST", "/api/notices/claim", {}, { token: D2.token });
		assert.equal(claim.status, 200, claim.text);
		assert.equal(claim.json.notices.length, 1);
		assert.equal(claim.json.notices[0].title, "vChat");
		assert.equal(claim.json.notices[0].body, "Push works! This arrived while vChat was closed.");
		assert.deepEqual(Object.keys(claim.json.notices[0]), ["id", "title", "body", "created_at"]);
		assert.deepEqual((await call("POST", "/api/notices/claim", {}, { token: D2.token })).json, { notices: [] });
		// notices belong to their device
		assert.deepEqual((await call("POST", "/api/notices/claim", {}, { token: O.token })).json, { notices: [] });
		// unregistered token is forgotten
		fcmStatus = 404; calls = [];
		r = await call("POST", "/api/push/test", { delay_seconds: 0 }, { token: D2.token });
		assert.equal(r.status, 200, r.text);
		assert.equal(calls.length, 1);
		assert.equal((await query(call, `SELECT fcm_token FROM devices_device WHERE id='${D2.id}'`))[0].fcm_token, "");
		await call("POST", "/api/devices/current/push", { fcm_token: "fcm-retry" }, { token: D2.token });
		// FCM error leaves work_outbox pending with attempts/last_error, retry succeeds later
		fcmStatus = 500; calls = [];
		r = await call("POST", "/api/push/test", { delay_seconds: 0 }, { token: D2.token });
		assert.equal(r.status, 200, r.text);
		const pending = await query(call, "SELECT id, attempts, done_at, last_error, due_at_ms FROM work_outbox WHERE kind='wake' AND done_at IS NULL ORDER BY id DESC LIMIT 1");
		assert.equal(pending.length, 1);
		assert.equal(pending[0].attempts, 1);
		assert.ok(pending[0].last_error.includes("500"));
		assert.ok(pending[0].due_at_ms > 0);
		fcmStatus = 200; calls = [];
		let retried = false;
		for (let i = 0; i < 80; i++) {
			await new Promise((res) => setTimeout(res, 50));
			const rows = await query(call, `SELECT done_at, attempts FROM work_outbox WHERE id=${pending[0].id}`);
			if (rows.length === 0 || rows[0].done_at !== null) { retried = true; break; }
		}
		if (!retried) {
			assert.equal((await cron(call, "dispatch")).status, 200);
			const rows = await query(call, `SELECT done_at FROM work_outbox WHERE id=${pending[0].id}`);
			retried = rows.length === 0 || rows[0].done_at !== null;
		}
		assert.ok(retried, "failed outbox row was not retried");
		assert.ok(calls.length >= 1);
		assert.equal(JSON.parse(calls[calls.length - 1].body).message.token, "fcm-retry");
		const afterRetry = await query(call, `SELECT attempts FROM work_outbox WHERE id=${pending[0].id}`);
		assert.ok(afterRetry.length === 0 || afterRetry[0].attempts >= 2);
		// token stays cached across dispatches
		assert.equal(tokenCalls, 1);
		// cron fallback picks pending work even if no alarm was scheduled
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '[\"${D2.id}\"]', '${isoAt(Date.now())}', 0, 0, NULL, '')` });
		calls = [];
		r = await cron(call, "dispatch");
		assert.equal(r.status, 200, r.text);
		assert.equal(calls.length, 1);
		// delayed timer: alarm fires with no writes, creates notice once, wakes with no content
		calls = [];
		await call("POST", "/api/devices/current/push", { fcm_token: "fcm-delay" }, { token: O.token });
		r = await call("POST", "/api/push/test", { delay_seconds: 1 }, { token: O.token });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { scheduled_in: 1, push: true });
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_notice WHERE device_id='" + O.id + "'"))[0].n, 0);
		let got = null;
		for (let i = 0; i < 40; i++) {
			await new Promise((res) => setTimeout(res, 100));
			claim = await call("POST", "/api/notices/claim", {}, { token: O.token });
			if (claim.json.notices.length) { got = claim.json.notices[0]; break; }
		}
		assert.ok(got, "delayed notice did not arrive via alarm");
		assert.equal(got.title, "vChat");
		assert.ok(calls.length >= 1);
		assert.equal(JSON.parse(calls[0].body).message.data.t, "wake");
		// alarm retry/duplicate dispatch does not duplicate the Notice (timer_id marker)
		const tid = (await query(call, "SELECT timer_id FROM push_notice WHERE device_id='" + O.id + "' ORDER BY id DESC LIMIT 1"))[0].timer_id;
		await call("POST", "/api/_test/exec", { sql: `INSERT OR REPLACE INTO push_timers (id, device_id, due_at_ms, kind, created_at, done_at) VALUES (${tid}, '${O.id}', 0, 'test_notice', '${isoAt(Date.now())}', NULL)` });
		await cron(call, "alarm");
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_notice WHERE timer_id=" + tid))[0].n, 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FCM-1 real OAuth JWT signature, cache refresh near expiry and failure keeps outbox", async () => {
	const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const wrong = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const serviceAccount = {
		project_id: "vchat-test", client_email: "firebase@vchat-test.iam.gserviceaccount.com",
		private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
		token_uri: "https://oauth2.googleapis.com/token",
	};
	let verifyKey = publicKey;
	let expiresIn = 120;
	let tokenCalls = 0;
	const fcmTokens = [];
	const outbound = async (request) => {
		const body = await request.text();
		const u = new URL(request.url);
		if (u.hostname === "oauth2.googleapis.com") {
			tokenCalls++;
			const form = new URLSearchParams(body);
			const assertion = form.get("assertion") ?? "";
			const [head, claims, sig] = assertion.split(".");
			const ok = crypto.verify("sha256", Buffer.from(`${head}.${claims}`), verifyKey, Buffer.from(sig ?? "", "base64url"));
			if (!ok) return new Response("bad signature", { status: 400 });
			return Response.json({ access_token: `tok-${tokenCalls}`, token_type: "Bearer", expires_in: expiresIn });
		}
		if (u.hostname === "fcm.googleapis.com") {
			fcmTokens.push(request.headers.get("authorization"));
			return new Response("{}", { status: 200 });
		}
		return new Response("no", { status: 404 });
	};
	const { mf, call } = await start({ outbound, envExtra: { FCM_SERVICE_ACCOUNT: JSON.stringify(serviceAccount) } });
	try {
		await seedUser(call, "u");
		const D = await newDevice(call, "u");
		await call("POST", "/api/devices/current/push", { fcm_token: "tok" }, { token: D.token });
		// A token endpoint rejecting the signature leaves the wake pending.
		verifyKey = wrong.publicKey;
		const base = 1800000000000;
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '["${D.id}"]', '${isoAt(base)}', 0, 0, NULL, '')` });
		let wid = (await query(call, "SELECT max(id) AS id FROM work_outbox"))[0].id;
		let r = await cron(call, "dispatch", { testNowMs: base });
		assert.equal(r.status, 200, r.text);
		assert.equal(fcmTokens.length, 0, "no FCM send when OAuth exchange fails");
		let row = (await query(call, `SELECT done_at, attempts, last_error FROM work_outbox WHERE id=${wid}`))[0];
		assert.equal(row.done_at, null);
		assert.equal(row.attempts, 1);
		assert.ok(row.last_error.length > 0);
		// Fix the key; token is fetched and used; within usable lifetime a new dispatch does not fetch one.
		verifyKey = publicKey;
		r = await cron(call, "dispatch", { testNowMs: base + 2000 });
		assert.equal(r.status, 200, r.text);
		assert.equal(tokenCalls, 2);
		assert.deepEqual(fcmTokens, ["Bearer tok-2"]);
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '["${D.id}"]', '${isoAt(base + 20000)}', 0, 0, NULL, '')` });
		r = await cron(call, "dispatch", { testNowMs: base + 20000 });
		assert.equal(r.status, 200, r.text);
		assert.equal(tokenCalls, 2, "cached token reused");
		assert.deepEqual(fcmTokens, ["Bearer tok-2", "Bearer tok-2"]);
		// After nearly expiring (120s token minus 60s margin), a new exchange happens.
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '["${D.id}"]', '${isoAt(base + 65000)}', 0, 0, NULL, '')` });
		r = await cron(call, "dispatch", { testNowMs: base + 65000 });
		assert.equal(r.status, 200, r.text);
		assert.equal(tokenCalls, 3);
		assert.deepEqual(fcmTokens, ["Bearer tok-2", "Bearer tok-2", "Bearer tok-3"]);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("REL-1 direct multipart release upload streams around Blood memory up to 200MB", async () => {
	const { mf, call } = await start();
	try {
		const keyH = { "x-release-key": "test-release-key" };
		// Old endpoint still serves small files that fit.
		let r = await uploadRelease(call, { version: "0.1.10", version_code: 10, data: Buffer.from("small-apk") });
		assert.equal(r.status, 201, r.text);
		// Direct upload rejects a bad key and an oversized declared size.
		r = await call("POST", "/api/releases/direct/init", { platform: "android", version: "0.2.0", version_code: 200, size: 10 }, { headers: { "x-release-key": "wrong" } });
		assert.equal(r.status, 401, r.text);
		r = await call("POST", "/api/releases/direct/init", { platform: "android", version: "0.2.0", version_code: 200, size: 200 * 1024 * 1024 + 1 }, { headers: keyH });
		assert.equal(r.status, 400, r.text);
		r = await call("POST", "/api/releases/direct/init", { platform: "windows", version: "0.2.0", version_code: 200, size: 10 }, { headers: keyH });
		assert.equal(r.status, 400, r.text);
		const firstPart = Buffer.alloc(5 * 1024 * 1024, 7);
		const bytes = Buffer.concat([firstPart, Buffer.alloc(100, 9)]);
		const wantSha = crypto.createHash("sha256").update(bytes).digest("hex");
		r = await call("POST", "/api/releases/direct/init", { platform: "android", version: "0.2.0", version_code: 200, size: bytes.length }, { headers: keyH });
		assert.equal(r.status, 201, r.text);
		const { upload_id, key, part_size } = r.json;
		assert.match(key, /^releases\/android\/[0-9a-f-]{36}-vchat-0\.2\.0\.apk$/);
		assert.equal(part_size, 16 * 1024 * 1024);
		const parts = [];
		const chunks = [firstPart, bytes.subarray(firstPart.length)];
		for (let i = 0; i < chunks.length; i++) {
			const chunk = chunks[i];
			const pr = await call("PUT", `/api/releases/direct/part?key=${encodeURIComponent(key)}&upload_id=${encodeURIComponent(upload_id)}&part=${i + 1}`, undefined, { raw: chunk, headers: { ...keyH, "content-type": "application/octet-stream" } });
			assert.equal(pr.status, 200, pr.text);
			assert.ok(pr.json.etag);
			parts.push({ partNumber: pr.json.partNumber, etag: pr.json.etag });
		}
		r = await call("POST", "/api/releases/direct/complete", { platform: "android", version: "0.2.0", version_code: 200, size: bytes.length, upload_id, parts }, { headers: keyH });
		assert.equal(r.status, 201, r.text);
		assert.deepEqual(r.json, { version: "0.2.0", sha256: wantSha });
		const bucket = await mf.getR2Bucket("FILES");
		const obj = await bucket.get(key);
		assert.ok(obj, "release bytes missing");
		assert.deepEqual(Buffer.from(await obj.arrayBuffer()), bytes);
		assert.equal((await query(call, "SELECT sha256, size, filename FROM releases_release WHERE platform='android' AND version='0.2.0'"))[0].sha256, wantSha);
		// Real upload is served by the existing download route.
		await call("POST", "/api/_test/exec", { sql: "INSERT OR IGNORE INTO releases_downloadlink (user_id, token, created_at) VALUES (1, 'tok-rel', '2026-01-01T00:00:00.000000+00:00')" });
		await call("POST", "/api/_test/exec", { sql: "INSERT OR IGNORE INTO accounts (id, username, handle_fold, first_name, last_name, display_name, email, password, is_active, is_staff, is_superuser, date_joined) VALUES (1, 'reluser', 'reluser', 'R', '', 'R', '', '', 1, 0, 0, '2026-01-01T00:00:00.000000+00:00')" });
		await call("POST", "/api/_test/exec", { sql: "INSERT OR IGNORE INTO releases_downloadlink (user_id, token, created_at) VALUES (1, 'tok-rel', '2026-01-01T00:00:00.000000+00:00')" });
		r = await call("GET", "/dl/tok-rel/vchat-0.2.0.apk");
		assert.equal(r.status, 302, r.text);
		const dl = await mf.dispatchFetch(r.headers.get("location"));
		assert.equal(dl.status, 200);
		assert.deepEqual(Buffer.from(await dl.arrayBuffer()), bytes);
		// Complete with a mismatched size refuses and leaves no row for another version.
		r = await call("POST", "/api/releases/direct/init", { platform: "macos", version: "0.2.1", version_code: 201, size: 5, filename: "vChat-0.2.1.dmg" }, { headers: keyH });
		assert.equal(r.status, 201, r.text);
		const u2 = r.json;
		const pr = await call("PUT", `/api/releases/direct/part?key=${encodeURIComponent(u2.key)}&upload_id=${encodeURIComponent(u2.upload_id)}&part=1`, undefined, { raw: Buffer.alloc(5 * 1024 * 1024, 1), headers: { ...keyH, "content-type": "application/octet-stream" } });
		assert.equal(pr.status, 200, pr.text);
		r = await call("POST", "/api/releases/direct/complete", { platform: "macos", version: "0.2.1", version_code: 201, size: 6, filename: "vChat-0.2.1.dmg", upload_id: u2.upload_id, parts: [{ partNumber: 1, etag: pr.json.etag }] }, { headers: keyH });
		assert.equal(r.status, 400, r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='0.2.1'"))[0].n, 0);
		// The internal record route still refuses an outside header.
		r = await call("POST", "/api/_inside/release", { platform: "android", version: "x", version_code: 1, size: 1, sha256: "a".repeat(64), blob_key: "releases/android/x", filename: "x" }, { headers: { "x-vchat-inside": "test-signing-key-0123456789abcdef0123456789abcdef" } });
		assert.equal(r.status, 404, r.text);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("C5 blobs and releases on R2 with signed URLs and crash windows", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice");
		const A = await newDevice(call, "alice");
		const bucket = await mf.getR2Bucket("FILES");
		// photo signed PUT/GET
		let r = await call("POST", "/api/blobs", { size: 1234 }, { token: A.token });
		assert.equal(r.status, 201, r.text);
		const blobId = r.json.id;
		assert.match(blobId, /^[0-9a-f-]{36}$/);
		assert.ok(r.json.put_url.startsWith("http://vchat/files/"));
		const bytes = Buffer.alloc(1234, 7);
		let res = await mf.dispatchFetch(r.json.put_url, { method: "PUT", body: bytes });
		assert.equal(res.status, 200, await res.text());
		let stored = await bucket.get(`blobs/${blobId}`);
		assert.ok(stored);
		assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
		res = await mf.dispatchFetch(r.json.put_url, { method: "PUT", body: Buffer.alloc(5) });
		assert.equal(res.status, 400);
		assert.equal((await call("POST", "/api/blobs", { size: 0 }, { token: A.token })).status, 400);
		assert.equal((await call("POST", "/api/blobs", { size: 16 * 1024 * 1024 }, { token: A.token })).status, 400);
		assert.deepEqual((await call("POST", "/api/blobs", {}, { token: A.token })).json, { error: "size is required" });
		assert.equal((await call("POST", "/api/blobs", { size: 1 })).status, 401);
		assert.equal((await call("GET", "/api/blobs/not-a-uuid", undefined, { token: A.token })).status, 404);
		r = await call("GET", `/api/blobs/${blobId}`, undefined, { token: A.token });
		assert.equal(r.status, 200, r.text);
		res = await mf.dispatchFetch(r.json.get_url);
		assert.equal(res.status, 200);
		assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
		assert.equal(res.headers.get("content-type"), "application/octet-stream");
		// second device may read too
		await seedUser(call, "bob"); const B = await newDevice(call, "bob");
		assert.equal((await call("GET", `/api/blobs/${blobId}`, undefined, { token: B.token })).status, 200);
		// expired and unknown get 404
		assert.equal((await call("GET", "/api/blobs/00000000-0000-0000-0000-000000000000", undefined, { token: A.token })).status, 404);
		r = await call("POST", "/api/blobs", { size: 10 }, { token: A.token });
		const oldId = r.json.id;
		await call("POST", "/api/_test/exec", { sql: `UPDATE blobs_blob SET created_at='2020-01-01T00:00:00.000000+00:00' WHERE id='${oldId}'` });
		assert.equal((await call("GET", `/api/blobs/${oldId}`, undefined, { token: A.token })).status, 404);
		// row exists but bytes never PUT: URL still returned, GET of it 404
		r = await call("POST", "/api/blobs", { size: 30 }, { token: A.token });
		const noBytesId = r.json.id;
		const g = await call("GET", `/api/blobs/${noBytesId}`, undefined, { token: A.token });
		assert.equal(g.status, 200);
		assert.equal((await mf.dispatchFetch(g.json.get_url)).status, 404);
		// quota: 33 x 15 MiB plus a little; next fails 429
		for (let i = 0; i < 33; i++) {
			assert.equal((await call("POST", "/api/blobs", { size: 15 * 1024 * 1024 }, { token: A.token })).status, 201);
		}
		r = await call("POST", "/api/blobs", { size: 15 * 1024 * 1024 }, { token: A.token });
		assert.equal(r.status, 429, r.text);
		assert.deepEqual(r.json, { error: "slow_down" });
		// releases
		assert.equal((await uploadRelease(call, { version: "0.1.30", version_code: 30, key: "wrong" })).status, 401);
		assert.equal((await uploadRelease(call, { version: "0.1.30", version_code: 30, platform: "windows" })).json.error, "unknown platform");
		assert.equal((await uploadRelease(call, { version: "0.1.30", apk: false })).json.error, "apk, version and version_code are required");
		const apkBytes = Buffer.from("PK-fake-apk");
		r = await uploadRelease(call, { version: "0.1.30", version_code: 30, data: apkBytes });
		assert.equal(r.status, 201, r.text);
		assert.deepEqual(r.json, { version: "0.1.30", sha256: crypto.createHash("sha256").update(apkBytes).digest("hex") });
		const relKey130 = (await query(call, "SELECT blob_key FROM releases_release WHERE platform='android' AND version='0.1.30'"))[0].blob_key;
		assert.match(relKey130, /^releases\/android\/[0-9a-f-]{36}-vchat-0\.1\.30\.apk$/);
		stored = await bucket.get(relKey130);
		assert.ok(stored);
		assert.deepEqual(Buffer.from(await stored.arrayBuffer()), apkBytes);
		// repeat upload is idempotent (single row, original key and bytes kept)
		r = await uploadRelease(call, { version: "0.1.30", version_code: 31, data: apkBytes });
		assert.equal(r.status, 201);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE platform='android' AND version='0.1.30'"))[0].n, 1);
		assert.equal((await query(call, "SELECT blob_key FROM releases_release WHERE platform='android' AND version='0.1.30'"))[0].blob_key, relKey130);
		assert.deepEqual(Buffer.from(await (await bucket.get(relKey130)).arrayBuffer()), apkBytes);
		// metadata upsert fails after R2 PUT: orphan bytes remain at a fresh unique key, retry succeeds
		const bad = await uploadRelease(call, { version: "0.1.31", version_code: 31, data: Buffer.from("next-apk"), fault: "trap:after" });
		assert.equal(bad.status, 500, bad.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='0.1.31'"))[0].n, 0);
		const orphan131 = (await bucket.list()).objects.filter((o) => o.key.startsWith("releases/android/") && o.key.endsWith("-vchat-0.1.31.apk"));
		assert.ok(orphan131.length >= 1, "failed upload left at least one unreferenced unique key");
		const good = await uploadRelease(call, { version: "0.1.31", version_code: 31, data: Buffer.from("next-apk") });
		assert.equal(good.status, 201, good.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='0.1.31'"))[0].n, 1);
		const relKey131 = (await query(call, "SELECT blob_key FROM releases_release WHERE version='0.1.31'"))[0].blob_key;
		assert.ok(!orphan131.some((o) => o.key === relKey131), "release row must name a new key");
		assert.match(relKey131, /^releases\/android\/[0-9a-f-]{36}-vchat-0\.1\.31\.apk$/);
		assert.ok(await bucket.get(relKey131));
		// desktop release filename sanitize
		r = await uploadRelease(call, { version: "0.1.50", version_code: 50, platform: "macos", filename: "vChat-0.1.50-arm64.dmg", data: Buffer.from("dmg") });
		assert.equal(r.status, 201, r.text);
		const relKey150 = (await query(call, "SELECT blob_key FROM releases_release WHERE version='0.1.50'"))[0].blob_key;
		assert.match(relKey150, /^releases\/macos\/[0-9a-f-]{36}-vChat-0\.1\.50-arm64\.dmg$/);
		assert.ok(await bucket.get(relKey150));
		// download link pages
		assert.equal((await call("GET", "/dl/tok/")).status, 404);
		await call("POST", "/api/_test/exec", { sql: "INSERT INTO releases_downloadlink (user_id, token, created_at) VALUES (1, 'tok', '2026-01-01T00:00:00.000000+00:00')" });
		r = await call("GET", "/dl/tok/");
		assert.equal(r.status, 200, r.text);
		assert.ok(r.text.includes('<a href="vchat-0.1.31.apk">vchat-0.1.31.apk</a>'), r.text);
		assert.equal(r.headers.get("x-robots-tag"), "noindex");
		assert.equal(r.headers.get("referrer-policy"), "no-referrer");
		r = await call("GET", "/dl/tok/vchat-0.1.30.apk");
		assert.equal(r.status, 302, r.text);
		const loc = r.headers.get("location");
		assert.ok(loc.startsWith("http://vchat/files/"));
		res = await mf.dispatchFetch(loc);
		assert.equal(res.status, 200);
		assert.deepEqual(Buffer.from(await res.arrayBuffer()), apkBytes);
		assert.equal(res.headers.get("content-disposition"), 'attachment; filename="vchat-0.1.30.apk"');
		assert.equal((await call("GET", "/dl/tok/missing.apk")).status, 404);
		// R2 orphan cleanup: young objects are kept, referenced kept, >1 day orphans removed
		await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
		const keepValues = Array.from({ length: 120 }, (_, i) => `('keep-${i}',1,'2026-01-01T00:00:00.000000+00:00',NULL)`).join(",");
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO blobs_blob (id,size,created_at,uploader_id) VALUES ${keepValues}` });
		for (let i = 0; i < 120; i++) await bucket.put(`blobs/keep-${i}`, Buffer.from("keep"));
		await bucket.put("blobs/young-orphan", Buffer.from("orphan"));
		await bucket.put("releases/android/orphan.apk", Buffer.from("orphan"));
		let c = await cron(call, "cleanup");
		assert.equal(c.status, 200, c.text);
		assert.ok(await bucket.get("blobs/young-orphan"));
		assert.ok(await bucket.get("blobs/" + blobId));
		const futureMs = Date.now() + 25 * 3600 * 1000;
		c = await cron(call, "cleanup", { testNowMs: futureMs });
		assert.equal(c.status, 200, c.text);
		assert.ok(!(await bucket.get("blobs/young-orphan")), "old orphan blob should be deleted");
		assert.ok(!(await bucket.get("releases/android/orphan.apk")), "old orphan release object should be deleted");
		assert.ok(await bucket.get("blobs/" + blobId), "referenced blob must remain");
		assert.ok(await bucket.get(relKey130), "referenced release must remain");
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='0.1.30'"))[0].n, 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("C6 prune cutoff, rollback, idempotence and concurrency", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "c6-g", [B]);
		await clearInbox(call, B.token);
		const fixedNow = 1800000000000;
		const cutoff = fixedNow - 30 * 86400000;
		const old = isoAt(cutoff - 1000), at = isoAt(cutoff), fresh = isoAt(cutoff + 1000);
		const seed = async (base) => {
			const sqls = [
				`INSERT INTO mls_envelope (id, recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at) VALUES (${base}1, '${B.id}', '${gid}', 'application', 1, '${A.id}', X'01', NULL, '${old}')`,
				`INSERT INTO mls_envelope (id, recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at) VALUES (${base}2, '${B.id}', '${gid}', 'application', 1, '${A.id}', X'01', NULL, '${at}')`,
				`INSERT INTO mls_envelope (id, recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at) VALUES (${base}3, '${B.id}', '${gid}', 'application', 1, '${A.id}', X'01', NULL, '${fresh}')`,
				`INSERT INTO mls_delivery (id, group_id, message_id, sender_id, waiting, reached, delivered_at, created_at) VALUES (${base}1, '${gid}', 'c6-${base}-old', 1, '[]', 0, NULL, '${old}')`,
				`INSERT INTO mls_delivery (id, group_id, message_id, sender_id, waiting, reached, delivered_at, created_at) VALUES (${base}2, '${gid}', 'c6-${base}-at', 1, '[]', 0, NULL, '${at}')`,
				`INSERT INTO mls_delivery (id, group_id, message_id, sender_id, waiting, reached, delivered_at, created_at) VALUES (${base}3, '${gid}', 'c6-${base}-new', 1, '[]', 0, NULL, '${fresh}')`,
				`INSERT INTO blobs_blob (id, size, created_at, uploader_id) VALUES ('c6-${base}-old', 10, '${old}', '${A.id}')`,
				`INSERT INTO blobs_blob (id, size, created_at, uploader_id) VALUES ('c6-${base}-at', 10, '${at}', '${A.id}')`,
				`INSERT INTO blobs_blob (id, size, created_at, uploader_id) VALUES ('c6-${base}-new', 10, '${fresh}', '${A.id}')`,
				`INSERT INTO push_notice (device_id, title, body, created_at, claimed_at) VALUES ('${A.id}', 't', 'b', '${old}', '${old}')`,
				`INSERT INTO push_notice (device_id, title, body, created_at, claimed_at) VALUES ('${A.id}', 't', 'b', '${at}', '${at}')`,
				`INSERT INTO push_notice (device_id, title, body, created_at, claimed_at) VALUES ('${A.id}', 't', 'b', '${fresh}', '${fresh}')`,
				`INSERT INTO push_notice (device_id, title, body, created_at, claimed_at) VALUES ('${A.id}', 'unclaimed', 'b', '${old}', NULL)`,
				`INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '[]', '${old}', 9999999999999, 0, NULL, '')`,
				`INSERT INTO import_state (table_name, last_key, rows_loaded, source_rows, digest, done, updated_at) VALUES ('c6${base}', '', 1, 1, '', 0, '${old}') ON CONFLICT(table_name) DO UPDATE SET updated_at=excluded.updated_at`,
				`INSERT INTO releases_release (platform, version, version_code, size, sha256, blob_key, created_at, filename) VALUES ('android', 'c6-${base}', 1, 1, 'x', 'releases/android/x.apk', '${old}', 'x.apk')`,
			];
			for (const sql of sqls) {
				const r = await call("POST", "/api/_test/exec", { sql });
				assert.equal(r.status, 200, r.text);
			}
		};
		await seed(900);
		// trap mid-prune rolls back all deletes
		let r = await cron(call, "prune", { testNowMs: fixedNow, fault: "trap:mid" });
		assert.equal(r.status, 500, r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_envelope WHERE id IN (9001,9002,9003)"))[0].n, 3);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_delivery WHERE id IN (9001,9002,9003)"))[0].n, 3);
		assert.equal((await query(call, "SELECT count(*) AS n FROM blobs_blob WHERE id LIKE 'c6-900-%'"))[0].n, 3);
		// normal prune removes only strictly older rows
		r = await cron(call, "prune", { testNowMs: fixedNow });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { deleted_envelopes: 1, deleted_deliveries: 1, deleted_blobs: 1, deleted_notices: 1 });
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_envelope WHERE id IN (9001,9002,9003)"))[0].n, 2);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_delivery WHERE id IN (9001,9002,9003)"))[0].n, 2);
		assert.equal((await query(call, "SELECT count(*) AS n FROM blobs_blob WHERE id LIKE 'c6-900-%'"))[0].n, 2);
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_notice WHERE device_id='" + A.id + "'"))[0].n, 3); // at, fresh, unclaimed
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_notice WHERE device_id='" + A.id + "' AND claimed_at IS NOT NULL"))[0].n, 2);
		assert.equal((await query(call, "SELECT count(*) AS n FROM work_outbox WHERE payload='[]' AND done_at IS NULL"))[0].n, 1);
		assert.equal((await query(call, "SELECT count(*) AS n FROM import_state WHERE table_name='c6900'"))[0].n, 1);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='c6-900'"))[0].n, 1);
		// immediate repeat changes nothing and returns zero counts
		r = await cron(call, "prune", { testNowMs: fixedNow });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { deleted_envelopes: 0, deleted_deliveries: 0, deleted_blobs: 0, deleted_notices: 0 });
		// ack of a pruned envelope returns 0 / handled
		assert.equal((await ack(call, B.token, 9001)).json.deleted, 0);
		// concurrent prune with a new message: new envelope survives
		const msgP = message(call, A.token, gid, 1, "fresh-message", "c6-fresh", { testNowMs: fixedNow });
		const pruneP = cron(call, "prune", { testNowMs: fixedNow });
		const [msg, pr] = await Promise.all([msgP, pruneP]);
		assert.equal(msg.status, 200, msg.text);
		assert.equal(pr.status, 200, pr.text);
		const envNew = await query(call, `SELECT count(*) AS n FROM mls_envelope WHERE group_id='${gid}' AND kind='application' AND created_at >= '${fresh}'`);
		assert.ok(envNew[0].n >= 1);
		// seed again for prune after trap; already deleted mostly; insert one old each and verify retry
		await seed(910);
		assert.equal((await cron(call, "prune", { testNowMs: fixedNow })).json.deleted_envelopes, 1);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_envelope WHERE id=9101"))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_envelope WHERE id=9102"))[0].n, 1);
		// nightly logical export writes bounded table files, manifest and latest pointer
		const ex = await cron(call, "export", { testNowMs: fixedNow });
		assert.equal(ex.status, 200, ex.text);
		assert.ok(ex.json.run);
		const bucket = await mf.getR2Bucket("FILES");
		const manifestObj = await bucket.get(`exports/${ex.json.run}/manifest.json`);
		assert.ok(manifestObj, "manifest missing");
		const manifestText = await manifestObj.text();
		const manifest = JSON.parse(manifestText);
		assert.equal(manifest.created_at, isoAt(fixedNow));
		assert.ok(Array.isArray(manifest.tables) && manifest.tables.some((t) => t.table === "accounts"));
		assert.ok(manifest.tables.find((t) => t.table === "accounts").row_digest.length === 64);
		assert.equal(manifest.tables.find((t) => t.table === "accounts").sha256, undefined);
		const latest = JSON.parse(await (await bucket.get("exports/latest.json")).text());
		assert.equal(latest.version, 1);
		assert.equal(latest.run, ex.json.run);
		assert.equal(latest.manifest, `exports/${ex.json.run}/manifest.json`);
		assert.equal(latest.manifest_sha256, crypto.createHash("sha256").update(manifestText).digest("hex"));
		assert.equal(latest.sha256, undefined);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("EXPORT-1 nightly export (including sequences) reloads into an empty object", async () => {
	const src = await start();
	const dst = await start({ unfinalized: true });
	try {
		const alice = await seedUser(src.call, "alice", "Alice", "alice@example.com");
		const bob = await seedUser(src.call, "bob", "Bob", "bob@example.com");
		const deviceonly = await seedUser(src.call, "deviceonly", "", "");
		let r = await src.call("POST", "/api/_test/exec", { sql: `INSERT INTO account_links (issuer, sub, account_id) VALUES ('https://id.crowder.cloud','sub-alice',${alice.id}),('https://id.crowder.cloud','sub-bob',${bob.id})` });
		assert.equal(r.status, 200, r.text);
		r = await src.call("POST", "/api/_test/exec", { sql: `INSERT INTO account_no_link (account_id) VALUES (${deviceonly.id})` });
		assert.equal(r.status, 200, r.text);
		const A = await newDevice(src.call, "alice");
		const B = await newDevice(src.call, "bob");
		const { gid } = await setupGroup(src.call, A, "export-g", [B]);
		assert.equal((await message(src.call, A.token, gid, 1, "before export", "exp-m1")).status, 200);
		r = await uploadRelease(src.call, { version: "0.1.99", version_code: 99, data: Buffer.from("apk-export") });
		assert.equal(r.status, 201, r.text);
		const nowMs = 1800000000000;
		r = await cron(src.call, "export", { testNowMs: nowMs });
		assert.equal(r.status, 200, r.text);
		const run = r.json.run;
		const srcBucket = await src.mf.getR2Bucket("FILES");
		const dstBucket = await dst.mf.getR2Bucket("FILES");
		const builder = srcBucket.list ? await srcBucket.list() : { objects: [] };
		let copied = 0;
		for (const obj of builder.objects ?? []) {
			const got = await srcBucket.get(obj.key);
			if (!got) continue;
			await dstBucket.put(obj.key, await got.arrayBuffer());
			copied++;
		}
		const manifestKey = `exports/${run}/manifest.json`;
		const manifestGot = await dstBucket.get(manifestKey);
		assert.ok(manifestGot, "export manifest missing");
		const manifest = JSON.parse(await manifestGot.text());
		const tables = manifest.tables.map((t) => t.table);
		assert.ok(tables.includes("account_no_link"), JSON.stringify(tables));
		assert.ok(tables.includes("account_links"));
		assert.ok(tables.includes("sequences"));
		assert.ok(tables.indexOf("accounts") < tables.indexOf("account_links"));
		const seqEntry = manifest.tables.find((t) => t.table === "sequences");
		assert.equal(seqEntry.rows, 10);
		assert.match(seqEntry.row_digest, /^[0-9a-f]{64}$/);
		assert.equal(seqEntry.sha256, undefined);
		// Load every table into the empty object from the export files and verify/finalize.
		for (const entry of manifest.tables) {
			let text = "";
			assert.ok(Array.isArray(entry.pieces), `pieces missing for ${entry.table}`);
			let pieceRows = 0;
			for (const piece of entry.pieces) {
				const obj = await dstBucket.get(piece.key);
				assert.ok(obj, `missing piece ${piece.key}`);
				const buf = Buffer.from(await obj.arrayBuffer());
				assert.equal(buf.length, piece.bytes, `piece bytes ${piece.key}`);
				assert.equal(crypto.createHash("sha256").update(buf).digest("hex"), piece.file_sha256, `piece sha ${piece.key}`);
				assert.equal(piece.sha256, undefined);
				const t = buf.toString("utf8");
				pieceRows += t.split("\n").filter(Boolean).length;
				text += t;
			}
			assert.equal(pieceRows, entry.rows, `piece rows for ${entry.table}`);
			const rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
			const lr = await loadCall(dst.call, "/api/_load/step", { table: entry.table, after: "", rows, source_rows: entry.rows, digest: entry.row_digest });
			assert.equal(lr.status, 200, `${entry.table}: ${lr.text}`);
		}
		r = await loadCall(dst.call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "verified", finalized: true });
		let q = await dst.call("POST", "/api/_test/query", { sql: "SELECT (SELECT count(*) FROM accounts) AS accts, (SELECT count(*) FROM account_links) AS links, (SELECT count(*) FROM account_no_link) AS nolinks, (SELECT count(*) FROM devices_device) AS devices, (SELECT count(*) FROM mls_envelope) AS envs, (SELECT count(*) FROM releases_release) AS rels" });
		assert.equal(q.status, 200, q.text);
		assert.deepEqual(q.json[0], { accts: 3, links: 2, nolinks: 1, devices: 2, envs: 2, rels: 1 });
		const relRow = await query(src.call, "SELECT blob_key FROM releases_release WHERE version='0.1.99'");
		const relObj = await dstBucket.get(relRow[0].blob_key);
		assert.ok(relObj, "release bytes not present");
		assert.deepEqual(Buffer.from(await relObj.arrayBuffer()), Buffer.from("apk-export"));
		// Loaded device token works and new envelopes continue above the source id.
		r = await message(dst.call, A.token, gid, 1, "after restore", "exp-m2");
		assert.equal(r.status, 200, r.text);
		q = await dst.call("POST", "/api/_test/query", { sql: `SELECT id FROM mls_envelope WHERE recipient_id='${B.id}' ORDER BY id` });
		assert.equal(q.status, 200, q.text);
		assert.deepEqual(q.json.map((x) => x.id), [1, 2, 3]);
		q = await dst.call("POST", "/api/_test/query", { sql: "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'" });
		assert.ok(q.json[0].seq >= 3);
		assert.ok(copied >= 5);
	} finally { await src.mf.dispose(); await dst.mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("D1 repeatable load steps, lost answers, conflicts and rollback", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		const acct = (id, username, extra = {}) => ({
			id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
			email: `${username}@example.com`, password: "", is_active: 1, is_staff: 0, is_superuser: 0,
			date_joined: "2025-01-01T00:00:00.123456+00:00", last_login: null, ...extra,
		});
		const rows = [acct(1, "alice"), acct(2, "bob")];
		// lost response after commit, then resend same after with a new request id
		let r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows }, { drop: "external", requestId: "d1-rid" });
		assert.equal(r.status, 500);
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts"))[0].n, 2);
		let st1 = await query(call, "SELECT table_name, last_key, rows_loaded, source_rows, done FROM import_state WHERE table_name='accounts'");
		assert.equal(st1.length, 1);
		assert.equal(st1[0].rows_loaded, 2);
		assert.equal(st1[0].source_rows, 2);
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { table: "accounts", inserted: 0, skipped: 2, next: "2", total: 2 });
		let st2 = await query(call, "SELECT table_name, last_key, rows_loaded, source_rows, done FROM import_state WHERE table_name='accounts'");
		assert.deepEqual(st2, st1);
		// changed existing row fails with table/key/field and changes nothing
		const changed = [acct(1, "alice"), acct(2, "bob", { first_name: "Changed" })];
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: changed });
		assert.equal(r.status, 409, r.text);
		assert.ok(r.json.error.includes("accounts/2/first_name"), r.text);
		assert.equal((await query(call, "SELECT first_name FROM accounts WHERE id=2"))[0].first_name, "bob");
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts"))[0].n, 2);
		// a trap mid-step rolls back inserts and leaves the checkpoint unchanged
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [acct(3, "carol")] }, { fault: "trap:mid" });
		assert.equal(r.status, 500, r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts"))[0].n, 2);
		assert.deepEqual(await query(call, "SELECT table_name, last_key, rows_loaded, source_rows, done FROM import_state WHERE table_name='accounts'"), st1);
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [acct(3, "carol")] });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.inserted, 1);
		assert.equal(r.json.next, "3");
		// duplicate key in a batch and missing/field-type validation
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [acct(4, "dave"), acct(4, "dave2")] });
		assert.equal(r.status, 400);
		assert.ok(r.json.error.includes("duplicate key"));
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts WHERE id=4"))[0].n, 0);
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [{ id: 4, username: "dave" }] });
		assert.equal(r.status, 400);
		assert.ok(r.json.error.includes("handle_fold"), r.text);
		// batch too large
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: Array.from({ length: 501 }, (_, i) => acct(100 + i, `u${i}`)) });
		assert.equal(r.status, 400);
		// lock/auth and disabled route when finalized
		assert.equal((await call("POST", "/api/_load/step", { table: "accounts", after: "", rows: [] })).status, 404);
		// import_state sequence checkpoint done
		assert.equal((await query(call, "SELECT done, last_key FROM import_state WHERE table_name='accounts'"))[0].last_key, "3");
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("D2 four accounts, mapping, empty emails, preserved devices, email linking", async () => {
	{
		const { mf, call } = await start({ unfinalized: true });
		try {
			const acct = (id, username, email) => ({
				id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
				email, password: `pbkdf2-${id}`, is_active: 1, is_staff: 0, is_superuser: 0,
				date_joined: "2025-01-01T00:00:00.123456+00:00", last_login: null,
			});
			const accts = [acct(1, "one", "one@example.com"), acct(2, "two", "two@example.com"), acct(3, "empty1", ""), acct(4, "empty2", "")];
			let r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: accts });
			assert.equal(r.status, 200, r.text);
			const issuer = "https://id.crowder.cloud";
			const links = (n) => Array.from({ length: n }, (_, i) => ({ issuer, sub: `sub-${i + 1}`, account_id: i + 1 }));
			r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: links(3) });
			assert.equal(r.status, 400, r.text);
			assert.ok(r.json.error.includes("unmapped accounts"), r.text);
			assert.equal((await query(call, "SELECT count(*) AS n FROM account_links"))[0].n, 0);
			assert.equal((await query(call, "SELECT count(*) AS n FROM import_state WHERE table_name='account_links'"))[0].n, 0);
			r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: links(4) });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.inserted, 4);
			assert.equal((await query(call, "SELECT count(*) AS n FROM account_links"))[0].n, 4);
			// two empty-email accounts keep their empty emails and their devices authenticate
			const key = Buffer.alloc(65, 0x04).toString("base64");
			const mkDev = (id, username, userId, token) => ({
				id, user_id: userId, name: `Phone ${username}`, platform: "android", token_hash: sha(token),
				created_at: "2025-02-03T04:05:06.789012+00:00", last_seen_at: null, revoked_at: null, fcm_token: "",
				fcm_token_updated_at: null, signature_key: key, approved_at: null, idle_hours: null,
			});
			const dvs = [
				mkDev("11111111-1111-4111-8111-111111111111", "empty1", 3, "vct_empty1"),
				mkDev("22222222-2222-4222-8222-222222222222", "empty2", 4, "vct_empty2"),
			];
			r = await loadCall(call, "/api/_load/step", { table: "devices_device", after: "", rows: dvs });
			assert.equal(r.status, 200, r.text);
			assert.equal((await query(call, "SELECT email FROM accounts WHERE id=3"))[0].email, "");
			assert.equal((await query(call, "SELECT email FROM accounts WHERE id=4"))[0].email, "");
			// loaded timestamps and keys are kept exactly
			assert.equal((await query(call, "SELECT created_at FROM devices_device WHERE id='11111111-1111-4111-8111-111111111111'"))[0].created_at, "2025-02-03T04:05:06.789012+00:00");
			assert.equal((await query(call, "SELECT length(signature_key) AS n FROM devices_device WHERE id='11111111-1111-4111-8111-111111111111'"))[0].n, 65);
			r = await loadCall(call, "/api/_load/step", { table: "sequences", after: "", rows: sequenceRows({ users_user_id_seq: { last_value: 4, is_called: 1 } }) });
			assert.equal(r.status, 200, r.text);
			// verify and finalize; load steps then disabled; verification repeatable
			r = await loadCall(call, "/api/_load/verify", { finalize: true });
			assert.equal(r.status, 200, r.text);
			assert.deepEqual(r.json, { status: "verified", finalized: true });
			assert.equal((await query(call, "SELECT v FROM meta WHERE k='import_finalized'"))[0].v, "1");
			r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [] });
			assert.equal(r.status, 409, r.text);
			r = await loadCall(call, "/api/_load/verify", {});
			assert.equal(r.status, 200, r.text);
			assert.deepEqual(r.json, { status: "verified", finalized: false });
			// two empty-email accounts keep their empty emails and their devices authenticate
			let me = await call("GET", "/api/me", undefined, { token: "vct_empty1" });
			assert.equal(me.status, 200, me.text);
			assert.equal(me.json.user.handle, "empty1");
			me = await call("GET", "/api/me", undefined, { token: "vct_empty2" });
			assert.equal(me.json.user.handle, "empty2");
		} finally { await mf.dispose(); }
	}
	{
		const { mf, call } = await start({ unfinalized: true });
		try {
			const acct = (id, username, email) => ({
				id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
				email, password: "", is_active: 1, is_staff: 0, is_superuser: 0,
				date_joined: "2025-01-01T00:00:00.000000+00:00", last_login: null,
			});
			let r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [
				acct(1, "unique", "unique@example.com"), acct(2, "dup1", "dup@example.com"),
				acct(3, "dup2", "dup@example.com"), acct(4, "noemail", ""),
			] });
			assert.equal(r.status, 200, r.text);
			const issuer = "https://id.crowder.cloud";
			r = await loadCall(call, "/api/_load/email-link", { issuer, sub: "sub-u", email: "unique@example.com" });
			assert.equal(r.status, 200, r.text);
			assert.deepEqual(r.json, { account_id: 1, username: "unique" });
			assert.equal((await query(call, "SELECT count(*) AS n FROM account_links"))[0].n, 1);
			r = await loadCall(call, "/api/_load/email-link", { issuer, sub: "sub-u", email: "unique@example.com" });
			assert.equal(r.status, 200);
			r = await loadCall(call, "/api/_load/email-link", { issuer, sub: "sub-v", email: "  UNIQUE@example.com " });
			assert.equal(r.status, 409, r.text);
			assert.ok(r.json.error.includes("already linked"));
			r = await loadCall(call, "/api/_load/email-link", { issuer, sub: "sub-dup", email: "dup@example.com" });
			assert.equal(r.status, 409, r.text);
			assert.ok(r.json.error.includes("more than one"));
			r = await loadCall(call, "/api/_load/email-link", { issuer, sub: "sub-empty", email: "" });
			assert.equal(r.status, 409, r.text);
			assert.equal((await query(call, "SELECT count(*) AS n FROM account_links"))[0].n, 1);
			assert.equal((await query(call, "SELECT count(*) AS n FROM accounts"))[0].n, 4);
		} finally { await mf.dispose(); }
	}
});

// ---------------------------------------------------------------------------
section("D3 sequence seed, load verification failures and finalization", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		const acct = (id, username) => ({
			id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
			email: `${username}@example.com`, password: "", is_active: 1, is_staff: 0, is_superuser: 0,
			date_joined: "2025-01-01T00:00:00.000000+00:00", last_login: null,
		});
		const issuer = "https://id.crowder.cloud";
		const accounts = [acct(1, "a1"), acct(2, "a2"), acct(3, "a3"), acct(4, "a4")];
		let r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: accounts });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: accounts.map((a) => ({ issuer, sub: `s${a.id}`, account_id: a.id })) });
		assert.equal(r.status, 200, r.text);
		const key = Buffer.alloc(65, 4).toString("base64");
		const dev = (id, token) => ({
			id, user_id: 1, name: "D", platform: "android", token_hash: sha(token),
			created_at: "2025-02-03T04:05:06.000000+00:00", last_seen_at: null, revoked_at: null, fcm_token: "",
			fcm_token_updated_at: null, signature_key: key, approved_at: null, idle_hours: null,
		});
		const dev1 = dev("33333333-3333-4333-8333-333333333331", "vct_d31");
		const dev2 = dev("33333333-3333-4333-8333-333333333332", "vct_d32");
		r = await loadCall(call, "/api/_load/step", { table: "devices_device", after: "", rows: [dev1, dev2] });
		assert.equal(r.status, 200, r.text);
		const gid = b64("d3-group");
		r = await loadCall(call, "/api/_load/step", { table: "mls_group", after: "", rows: [{ id: gid, epoch: 1, created_by_id: dev1.id, created_at: "2025-03-03T00:00:00.000000+00:00" }] });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/step", { table: "mls_groupmember", after: "", rows: [
			{ id: 1, group_id: gid, device_id: dev1.id }, { id: 2, group_id: gid, device_id: dev2.id },
		] });
		assert.equal(r.status, 200, r.text);
		const envRow = (id, at) => ({
			id, recipient_id: dev2.id, group_id: gid, kind: "application", epoch: 1, sender_id: dev1.id,
			data: b64("hi"), delivery_id: null, created_at: at,
		});
		r = await loadCall(call, "/api/_load/step", { table: "mls_envelope", after: "", rows: [
			envRow(10, "2025-04-01T00:00:00.000000+00:00"),
			envRow(4999, "2025-04-02T00:00:00.000000+00:00"),
			envRow(5000, "2025-04-03T00:00:00.000000+00:00"),
		] });
		assert.equal(r.status, 200, r.text);
		assert.ok((await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq >= 5000);
		const rel = {
			id: 1, platform: "android", version: "d3", version_code: 1, size: 3,
			sha256: crypto.createHash("sha256").update("apk").digest("hex"),
			blob_key: "releases/android/d3.apk", created_at: "2025-05-01T00:00:00.000000+00:00", filename: "d3.apk",
		};
		r = await loadCall(call, "/api/_load/step", { table: "releases_release", after: "", rows: [rel] });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/step", { table: "sequences", after: "", rows: sequenceRows({
			users_user_id_seq: { last_value: 4, is_called: 1 },
			devices_devicelogin_id_seq: { last_value: 1, is_called: 0 },
			mls_groupmember_id_seq: { last_value: 2, is_called: 1 },
			mls_keypackage_id_seq: { last_value: 1, is_called: 0 },
			mls_envelope_id_seq: { last_value: 5000, is_called: 1 },
			mls_delivery_id_seq: { last_value: 1, is_called: 0 },
			mls_waiting_id_seq: { last_value: 1, is_called: 0 },
			push_notice_id_seq: { last_value: 1, is_called: 0 },
			releases_release_id_seq: { last_value: 1, is_called: 1 },
			releases_downloadlink_id_seq: { last_value: 1, is_called: 0 },
		}) });
		assert.equal(r.status, 200, r.text);
		// Bad or incomplete object verification responses never become success or finalize.
		const badVerify = [
			[{ test_verify_status: 500, test_verify_body: '{"failures":[]}' }, 503],
			[{ test_verify_body: "not json" }, 503],
			[{ test_verify_body: "{}" }, 503],
			[{ test_verify_body: '{"failures":"x"}' }, 503],
			[{ test_verify_body: '{"failures":[]}' }, 503],
			[{ test_verify_body: '{"failures":[],"releases":[]}' }, 503],
		];
		for (const [extra, want] of badVerify) {
			r = await loadCall(call, "/api/_load/verify", { finalize: true, ...extra });
			assert.equal(r.status, want, `${JSON.stringify(extra)} -> ${r.status} ${r.text}`);
			assert.equal((await query(call, "SELECT count(*) AS n FROM meta WHERE k='import_finalized'"))[0].n, 0);
		}
		// Every blob row is checked for existence and size in R2.
		r = await loadCall(call, "/api/_load/step", { table: "blobs_blob", after: "", rows: [{ id: "d3-blob", size: 4, created_at: "2025-06-01T00:00:00.000000+00:00", uploader_id: null }] });
		assert.equal(r.status, 200, r.text);
		const bucket = await mf.getR2Bucket("FILES");
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("missing R2 blob blobs/d3-blob"), r.text);
		await bucket.put("blobs/d3-blob", Buffer.from("three"));
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("R2 blob size mismatch blobs/d3-blob"), r.text);
		await bucket.put("blobs/d3-blob", Buffer.from("four"));
		// missing R2 release fails verification closed
		r = await loadCall(call, "/api/_load/verify", { finalize: false });
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("missing R2 release releases/android/d3.apk"), r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM meta WHERE k='import_finalized'"))[0].n, 0);
		// nobody can say themselves what is in the bucket
		r = await loadCall(call, "/api/_load/verify", { release_files: { [rel.blob_key]: { size: rel.size, sha256: rel.sha256 } } });
		assert.equal(r.status, 409, r.text);
		await bucket.put(rel.blob_key, Buffer.from("apX"));
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("R2 release sha256 mismatch"), r.text);
		await bucket.put(rel.blob_key, Buffer.from("apk"));
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 200, r.text);
		// digest mismatch detection
		r = await loadCall(call, "/api/_load/digest", { table: "mls_envelope" });
		assert.equal(r.status, 200, r.text);
		const digest = r.json.digest;
		assert.match(digest, /^[0-9a-f]{64}$/);
		await call("POST", "/api/_test/exec", { sql: `UPDATE import_state SET digest='${digest}' WHERE table_name='mls_envelope'` });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 200, r.text);
		await call("POST", "/api/_test/exec", { sql: "UPDATE mls_envelope SET data=X'6868' WHERE id=5000" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("digest mismatch mls_envelope"), r.text);
		await call("POST", "/api/_test/exec", { sql: "UPDATE mls_envelope SET data=X'6869' WHERE id=5000" });
		assert.equal((await loadCall(call, "/api/_load/verify", {})).status, 200);
		// count mismatch detection
		await call("POST", "/api/_test/exec", { sql: "UPDATE import_state SET source_rows=2 WHERE table_name='mls_envelope'" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("mls_envelope count 3 != 2"), r.text);
		await call("POST", "/api/_test/exec", { sql: "UPDATE import_state SET source_rows=3 WHERE table_name='mls_envelope'" });
		// unmapped account detection and repair through repeatable links step
		await call("POST", "/api/_test/exec", { sql: "DELETE FROM account_links WHERE account_id=4" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("unmapped accounts"), r.text);
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: accounts.map((a) => ({ issuer, sub: `s${a.id}`, account_id: a.id })) });
		assert.equal(r.status, 200, r.text);
		assert.equal((await loadCall(call, "/api/_load/verify", {})).status, 200);
		// wrong sequence detection
		await call("POST", "/api/_test/exec", { sql: "UPDATE sqlite_sequence SET seq=4999 WHERE name='mls_envelope'" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("mls_envelope sequence below max 5000"), r.text);
		await call("POST", "/api/_test/exec", { sql: "UPDATE sqlite_sequence SET seq=5000 WHERE name='mls_envelope'" });
		// orphan FK detection
		await call("POST", "/api/_test/direct", { sql: "PRAGMA foreign_keys=OFF" });
		await call("POST", "/api/_test/direct", { sql: `INSERT INTO mls_envelope (id, recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at) VALUES (7000, '00000000-0000-0000-0000-000000000000', '${gid}', 'application', 1, '${dev1.id}', X'01', NULL, '2025-01-01T00:00:00.000000+00:00')` });
		await call("POST", "/api/_test/direct", { sql: "PRAGMA foreign_keys=ON" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("orphan foreign keys"), r.text);
		await call("POST", "/api/_test/exec", { sql: "DELETE FROM mls_envelope WHERE id=7000" });
		assert.equal((await loadCall(call, "/api/_load/verify", {})).status, 200);
		// Public routes stay closed until the real finalize step.
		let pub = await call("GET", "/api/me");
		assert.equal(pub.status, 503, pub.text);
		assert.equal(pub.headers.get("retry-after"), "60");
		// finalize, disable load steps, verification stays read-only/repeatable
		r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "verified", finalized: true });
		assert.equal((await query(call, "SELECT v FROM meta WHERE k='import_finalized'"))[0].v, "1");
		pub = await call("GET", "/api/me");
		assert.equal(pub.status, 401, pub.text);
		r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: [] });
		assert.equal(r.status, 409, r.text);
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "verified", finalized: false });
		// M13: once finalized, nothing empties the object any more; closing the app doesn't change that.
		const rowsNow = () => query(call, "SELECT (SELECT count(*) FROM accounts) AS a, (SELECT count(*) FROM mls_envelope) AS e, (SELECT count(*) FROM import_state) AS s, (SELECT seq FROM sqlite_sequence WHERE name='mls_envelope') AS q");
		const kept = await rowsNow();
		for (const step of [null, "/api/_load/close"]) {
			if (step) { r = await loadCall(call, step, {}); assert.equal(r.status, 200, r.text); }
			r = await loadCall(call, "/api/_load/reset", {});
			assert.equal(r.status, step ? 503 : 409, r.text);
			assert.deepEqual(await rowsNow(), kept, `reset emptied the object ${step ?? "while open"}`);
		}
		r = await loadCall(call, "/api/_load/reopen", {});
		assert.equal(r.status, 200, r.text);
		// sequence seed makes the next envelope id > old max 5000
		r = await call("POST", "/api/groups/messages", { group_id: gid, epoch: 1, data: b64("next") }, { token: "vct_d31" });
		assert.equal(r.status, 200, r.text);
		const newEnv = await query(call, `SELECT id FROM mls_envelope WHERE recipient_id='${dev2.id}' ORDER BY id DESC LIMIT 1`);
		assert.ok(newEnv[0].id > 5000, `new envelope id ${newEnv[0].id} should exceed loaded max`);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_envelope WHERE id > 5000"))[0].n, 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("sign-in with OIDC, /link approval, session, logout and CSRF", async () => {
	const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = publicKey.export({ format: "jwk" });
	jwk.kid = "k1"; jwk.alg = "RS256"; jwk.use = "sig";
	let nonce = "";
	const hits = [];
	const b64u = (x) => Buffer.from(x).toString("base64url");
	const outbound = async (request) => {
		const u = new URL(request.url);
		hits.push(`${request.method} ${u.href}`);
		if (u.hostname !== "id.example") return new Response("no", { status: 404 });
		if (u.pathname === "/.well-known/openid-configuration") {
			return Response.json({ issuer: "https://id.example", authorization_endpoint: "https://id.example/authorize", token_endpoint: "https://id.example/token", userinfo_endpoint: "https://id.example/userinfo", jwks_uri: "https://id.example/jwks.json" });
		}
		if (u.pathname === "/jwks.json") return Response.json({ keys: [jwk] });
		if (u.pathname === "/token" && request.method === "POST") {
			const form = new URLSearchParams(await request.text());
			if (form.get("grant_type") !== "authorization_code" || form.get("code") !== "code-1" || !form.get("code_verifier")) return Response.json({ error: "bad" }, { status: 400 });
			const now = Math.floor(Date.now() / 1000);
			const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
			const body = b64u(JSON.stringify({ iss: "https://id.example", aud: "vchat-client", iat: now, exp: now + 600, nonce, sub: "sub-alice", email: "alice@example.com", email_verified: true, name: "Alice", given_name: "Alice", preferred_username: "alice" }));
			const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
			return Response.json({ access_token: "access-1", token_type: "Bearer", id_token: `${head}.${body}.${sig}` });
		}
		if (u.pathname === "/userinfo") {
			if (request.headers.get("authorization") !== "Bearer access-1") return new Response("{}", { status: 401 });
			return Response.json({ sub: "sub-alice", email: "alice@example.com", email_verified: true, name: "Alice", given_name: "Alice", preferred_username: "alice" });
		}
		return new Response("no", { status: 404 });
	};
	const { mf, call } = await start({
		outbound,
		envExtra: {
			OIDC_ISSUER: "https://id.example", OIDC_CLIENT_ID: "vchat-client", OIDC_CLIENT_SECRET: "secret",
			VCHAT_OLD_API_ORIGIN: "https://vchat.crowdersoup.com", VCHAT_NEW_API_ORIGIN: "https://chat-api.crowder.cloud",
		},
	});
	try {
		await seedUser(call, "alice", "Alice", "alice@example.com");
		let r = await call("GET", "/login/");
		assert.equal(r.status, 200, r.text);
		assert.ok(r.text.includes("Sign in with Antigen"));
		const csrf = cookieValue(r, "csrftoken");
		assert.ok(csrf.length >= 32);
		r = await call("GET", "/accounts/login/?next=/link", undefined, { headers: { cookie: `csrftoken=${csrf}` } });
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("location"), "/login/?next=/link");
		// start sign-in
		r = await call("POST", "/accounts/oidc/pocketid/login/?next=/", { csrfmiddlewaretoken: csrf }, { headers: { cookie: `csrftoken=${csrf}`, origin: "http://vchat" } });
		assert.equal(r.status, 302, r.text);
		const authorize = new URL(r.headers.get("location"));
		assert.equal(authorize.origin + authorize.pathname, "https://id.example/authorize");
		nonce = authorize.searchParams.get("nonce");
		const state = authorize.searchParams.get("state");
		assert.ok(nonce && state);
		const trip = cookieValue(r, "vchat_oidc_trip");
		assert.ok(trip.length > 20);
		// callback
		r = await call("GET", `/accounts/oidc/pocketid/login/callback/?code=code-1&state=${state}`, undefined, { headers: { cookie: `vchat_oidc_trip=${trip}` } });
		assert.equal(r.status, 302, r.text);
		assert.equal(r.headers.get("location"), "/", JSON.stringify(hits));
		const session = cookieValue(r, "sessionid");
		assert.ok(session.length >= 32);
		// signed in: /login/ redirects home and session cookie expires in a year
		r = await call("GET", "/login/", undefined, { headers: { cookie: `sessionid=${session}` } });
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("location"), "/");
		// approve a phone via /link with CSRF
		const st = await loginStart(call, { name: "Pixel 8", platform: "android" });
		assert.equal(st.status, 200, st.text);
		r = await call("GET", `/link?code=${st.json.user_code.toLowerCase().replace("-", "")}`, undefined, { headers: { cookie: `sessionid=${session}` } });
		assert.equal(r.status, 200, r.text);
		assert.ok(r.text.includes("Sign in this phone?") && r.text.includes("Pixel 8"), r.text);
		const csrf2 = cookieValue(r, "csrftoken");
		const hidden = r.text.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1];
		assert.equal(hidden, csrf2);
		const form = `code=${encodeURIComponent(st.json.user_code)}&decision=approve&csrfmiddlewaretoken=${encodeURIComponent(hidden)}`;
		// missing CSRF is 403
		r = await call("POST", "/link", undefined, { raw: form, headers: { "content-type": "application/x-www-form-urlencoded", cookie: `sessionid=${session}`, origin: "http://vchat" } });
		assert.equal(r.status, 403);
		r = await call("POST", "/link", undefined, { raw: form, headers: { "content-type": "application/x-www-form-urlencoded", cookie: `sessionid=${session}; csrftoken=${csrf2}`, origin: "http://vchat" } });
		assert.equal(r.status, 200, r.text);
		assert.ok(r.text.includes("is signed in") && r.text.includes("Go back to vChat") && r.text.includes("Switch back to the app on your phone"), r.text);
		const poll = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.equal(poll.json.status, "approved");
		assert.equal((await call("GET", "/api/me", undefined, { token: poll.json.token })).status, 200);
		// browser approval page wording
		const web = await loginStart(call, { name: "Chrome", platform: "web" });
		r = await call("GET", `/link?code=${web.json.user_code}`, undefined, { headers: { cookie: `sessionid=${session}` } });
		assert.ok(r.text.includes("Sign in this browser?") && !r.text.includes("phone"), r.text);
		const csrf3 = cookieValue(r, "csrftoken");
		const webForm = `code=${encodeURIComponent(web.json.user_code)}&decision=approve&csrfmiddlewaretoken=${encodeURIComponent(csrf3)}`;
		r = await call("POST", "/link", undefined, { raw: webForm, headers: { "content-type": "application/x-www-form-urlencoded", cookie: `sessionid=${session}; csrftoken=${csrf3}`, origin: "http://vchat" } });
		assert.ok(r.text.includes("open vChat on your phone"), r.text);
		// bad and expired codes
		r = await call("GET", "/link?code=bad", undefined, { headers: { cookie: `sessionid=${session}` } });
		assert.ok(r.text.includes("Codes look like KXQF-7M2P."), r.text);
		r = await call("GET", "/link?code=ABCD-EFGH", undefined, { headers: { cookie: `sessionid=${session}` } });
		assert.ok(r.text.includes("didn&#x27;t work"), r.text);
		// unauthenticated /link redirects to login
		r = await call("GET", `/link?code=${st.json.user_code}`);
		assert.equal(r.status, 302);
		assert.ok(r.headers.get("location").startsWith("/login/"));
		// deny path
		const deny = await loginStart(call, { name: "Denied Phone", platform: "android" });
		r = await call("GET", `/link?code=${deny.json.user_code}`, undefined, { headers: { cookie: `sessionid=${session}` } });
		const csrfD = cookieValue(r, "csrftoken");
		const dform = `code=${encodeURIComponent(deny.json.user_code)}&decision=deny&csrfmiddlewaretoken=${encodeURIComponent(csrfD)}`;
		r = await call("POST", "/link", undefined, { raw: dform, headers: { "content-type": "application/x-www-form-urlencoded", cookie: `sessionid=${session}; csrftoken=${csrfD}`, origin: "http://vchat" } });
		assert.equal(r.status, 200, r.text);
		assert.ok(r.text.includes("didn't approve Denied Phone"), r.text);
		assert.equal((await call("POST", "/api/login/poll", { device_code: deny.json.device_code })).json.status, "denied");
		// logout needs CSRF and clears session
		assert.equal((await call("POST", "/logout/", {}, { headers: { cookie: `sessionid=${session}; csrftoken=${csrfD}`, origin: "http://vchat" } })).status, 403);
		r = await call("POST", "/logout/", {}, { headers: { cookie: `sessionid=${session}; csrftoken=${csrfD}`, origin: "http://vchat", "x-csrftoken": csrfD } });
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("location"), "/login/");
		r = await call("GET", "/link", undefined, { headers: { cookie: `sessionid=${session}` } });
		assert.equal(r.status, 302);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("WEB-1 browser origins serve old/new builds with CSP, cache, probe and notice", async () => {
	const { mf } = await start({
		envExtra: {
			WEB_OLD_ORIGIN: "http://chat.crowdersoup.com", WEB_NEW_ORIGIN: "http://chat.crowder.cloud",
			VCHAT_OLD_API_ORIGIN: "https://vchat.crowdersoup.com", VCHAT_NEW_API_ORIGIN: "https://chat-api.crowder.cloud",
		},
	});
	const hashScript = (html) => {
		const m = html.match(/<script>([\s\S]*?)<\/script>/);
		assert.ok(m, "inline script missing");
		return crypto.createHash("sha256").update(m[1]).digest("base64");
	};
	const expectHeaders = (res, cspPart) => {
		const csp = res.headers.get("content-security-policy") ?? "";
		assert.ok(csp.includes(cspPart), csp);
		assert.ok(csp.startsWith("default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-"), csp);
		assert.ok(csp.includes("worker-src 'self'") && csp.includes("frame-ancestors 'none'"), csp);
		assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000");
		assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		assert.equal(res.headers.get("referrer-policy"), "no-referrer");
		assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
		assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
		assert.equal(res.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
	};
	try {
		// New origin: the build for the new API, exact CSP and nginx headers.
		let res = await mf.dispatchFetch("http://chat.crowder.cloud/");
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
		assert.equal(res.headers.get("cache-control"), "no-cache");
		const newHtml = await res.text();
		const newCsp = res.headers.get("content-security-policy");
		assert.ok(newCsp.includes(`'sha256-${hashScript(newHtml)}'`), newCsp);
		expectHeaders(res, "connect-src 'self' https://chat-api.crowder.cloud");
		assert.ok(!newCsp.includes("vchat.crowdersoup.com") && !newCsp.includes("digitaloceanspaces"));
		// Old origin: old build, old API CSP, read-only probe and notice wrapper.
		res = await mf.dispatchFetch("http://chat.crowdersoup.com/");
		assert.equal(res.status, 200);
		const oldHtml = await res.text();
		const oldCsp = res.headers.get("content-security-policy");
		assert.ok(oldCsp.includes(`'sha256-${hashScript(oldHtml)}'`), oldCsp);
		expectHeaders(res, "connect-src 'self' https://vchat.crowdersoup.com");
		assert.ok(!oldCsp.includes("chat-api.crowder.cloud"));
		assert.notEqual(oldHtml, newHtml);
		assert.ok(oldHtml.includes('data-vchat-new-origin="http://chat.crowder.cloud"'));
		assert.ok(oldHtml.includes("indexedDB.databases") && oldHtml.includes("getDirectory") && oldHtml.includes("readonly"));
		assert.ok(oldHtml.includes("location.replace") && oldHtml.includes("vchat-moved-notice"));
		assert.ok(!/deleteFiles|removeEntry|indexedDB\.deleteDatabase/.test(oldHtml), "probe must not delete anything");
		// Assets at both origins with cache rules and exact wasm bytes.
		res = await mf.dispatchFetch("http://chat.crowder.cloud/manifest.json");
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "application/json");
		assert.equal(res.headers.get("cache-control"), "no-cache");
		assert.equal((await res.json()).name, "vChat");
		res = await mf.dispatchFetch("http://chat.crowdersoup.com/icon.png");
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "image/png");
		assert.equal((await res.arrayBuffer()).byteLength, 3478);
		const wasmPath = "/_app/immutable/workers/assets/vchat_web_bg-CkDx3M_Y.wasm";
		res = await mf.dispatchFetch("http://chat.crowder.cloud" + wasmPath);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "application/wasm");
		assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
		const wasm = new Uint8Array(await res.arrayBuffer());
		assert.deepEqual([...wasm.subarray(0, 4)], [0, 97, 115, 109]);
		assert.equal(wasm.length, 4307448);
		res = await mf.dispatchFetch("http://chat.crowdersoup.com" + wasmPath);
		assert.equal(res.status, 200);
		assert.equal((await res.arrayBuffer()).byteLength, 4307448);
		const jsPath = "/_app/immutable/entry/start.DVy9JsA_.js";
		res = await mf.dispatchFetch("http://chat.crowder.cloud" + jsPath);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "text/javascript; charset=utf-8");
		assert.ok((res.headers.get("cache-control") ?? "").includes("immutable"));
		// healthz at both, cache headers, 404 and HEAD.
		for (const host of ["http://chat.crowder.cloud", "http://chat.crowdersoup.com"]) {
			res = await mf.dispatchFetch(host + "/healthz");
			assert.equal(res.status, 200);
			assert.equal(await res.text(), "ok");
			assert.equal(res.headers.get("content-type"), "text/plain");
			res = await mf.dispatchFetch(host + "/nope");
			assert.equal(res.status, 404);
		}
		res = await mf.dispatchFetch("http://chat.crowder.cloud/", { method: "HEAD" });
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "");
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("addresses: old host redirects, program paths kept, CORS both origins", async () => {
	const { mf } = await start({ envExtra: { VCHAT_OLD_API_ORIGIN: "http://vchat", VCHAT_NEW_API_ORIGIN: "http://new.example" } });
	try {
		let r = await mf.dispatchFetch("http://vchat/login/?next=/link", { redirect: "manual" });
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("location"), "http://new.example/login/?next=/link");
		r = await mf.dispatchFetch("http://vchat/link?code=ABCD-EFGH", { redirect: "manual" });
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("location"), "http://new.example/link?code=ABCD-EFGH");
		r = await mf.dispatchFetch("http://vchat/app", { redirect: "manual" });
		assert.equal(r.status, 302);
		assert.equal(r.headers.get("location"), "http://new.example/app");
		// program endpoints are answered at the old host, not redirected
		r = await mf.dispatchFetch("http://vchat/api/me");
		assert.equal(r.status, 401);
		assert.equal(r.headers.get("location"), null);
		assert.deepEqual(await r.json(), { error: "unauthorized" });
		r = await mf.dispatchFetch("http://vchat/healthz", { redirect: "manual" });
		assert.equal(r.status, 200);
		assert.equal(await r.text(), "ok");
		r = await mf.dispatchFetch("http://vchat/api/me", { redirect: "manual", headers: { origin: "https://chat.crowdersoup.com" } });
		assert.equal(r.headers.get("access-control-allow-origin"), "https://chat.crowdersoup.com");
		assert.ok((r.headers.get("vary") ?? "").includes("Origin"));
		r = await mf.dispatchFetch("http://vchat/api/me", { redirect: "manual", headers: { origin: "https://chat.crowder.cloud" } });
		assert.equal(r.status, 401);
		assert.equal(r.headers.get("access-control-allow-origin"), "https://chat.crowder.cloud");
		r = await mf.dispatchFetch("http://vchat/api/me", { redirect: "manual", headers: { origin: "https://evil.example" } });
		assert.equal(r.headers.get("access-control-allow-origin"), null);
		r = await mf.dispatchFetch("http://vchat/api/sync", { method: "OPTIONS", redirect: "manual", headers: { origin: "https://chat.crowdersoup.com", "access-control-request-method": "GET" } });
		assert.equal(r.status, 204);
		assert.equal(r.headers.get("access-control-allow-origin"), "https://chat.crowdersoup.com");
		assert.equal(r.headers.get("access-control-max-age"), "7200");
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("SSE-2 typing and delivered frames exact and ephemeral", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob"); await seedUser(call, "carol");
		const A = await newDevice(call, "alice");
		const B = await newDevice(call, "bob");
		const C = await newDevice(call, "carol");
		const { gid } = await setupGroup(call, A, "sse2-g", [B]);
		await clearInbox(call, B.token); await clearInbox(call, C.token);
		const ac = new AbortController();
		const res = await mf.dispatchFetch("http://vchat/api/events", { headers: { authorization: `Bearer ${A.token}` }, signal: ac.signal });
		assert.equal(res.status, 200);
		assert.ok((res.headers.get("content-type") ?? "").includes("text/event-stream"));
		const reader = res.body.getReader();
		const dec = new TextDecoder();
		let buf = "";
		let reading = true;
		const pump = (async () => {
			try { while (reading) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); } } catch {}
		})();
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		const waitFor = async (pred, ms = 3000) => {
			const end = Date.now() + ms;
			while (Date.now() < end) { if (pred()) return true; await sleep(20); }
			return false;
		};
		assert.ok(await waitFor(() => buf.startsWith("event: wake\ndata: {}\n\n")), JSON.stringify(buf));
		assert.ok(!buf.includes("retry:"), "SSE matched Django's frames without retry line");
		// Typing from Bob reaches Alice's open stream as an exact compact frame, once.
		let r = await call("POST", "/api/typing", { group_id: gid }, { token: B.token, testNow: 1800000000 });
		assert.equal(r.status, 200, r.text);
		const typingFrame = `event: typing\ndata: {"group_id":"${gid}","handle":"bob"}\n\n`;
		assert.ok(await waitFor(() => buf.includes(typingFrame)), JSON.stringify(buf));
		// Rate limit: a second typing within 3 seconds sends no second frame.
		await call("POST", "/api/typing", { group_id: gid }, { token: B.token, testNow: 1800000001 });
		await sleep(150);
		assert.equal(buf.split(typingFrame).length - 1, 1);
		assert.equal((await query(call, "SELECT count(*) AS n FROM live_queue"))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='" + A.id + "'"))[0].n, 0);
		// Delivered: Alice sends to Bob; Bob acks; Alice's open stream gets the exact frame.
		r = await message(call, A.token, gid, 1, "hello", "sse2-m1");
		assert.equal(r.status, 200, r.text);
		const bsync = await sync(call, B.token, 0);
		assert.equal(bsync.json.envelopes.length, 1);
		r = await ack(call, B.token, bsync.json.envelopes[0].id);
		assert.equal(r.status, 200, r.text);
		const deliveredFrame = `event: delivered\ndata: {"group_id":"${gid}","ids":["sse2-m1"]}\n\n`;
		assert.ok(await waitFor(() => buf.includes(deliveredFrame)), JSON.stringify(buf));
		assert.equal((await query(call, "SELECT count(*) AS n FROM live_queue"))[0].n, 0);
		// Never stored for devices that were not listening: Carol's fresh stream only gets the wake.
		const ac2 = new AbortController();
		const res2 = await mf.dispatchFetch("http://vchat/api/events", { headers: { authorization: `Bearer ${C.token}` }, signal: ac2.signal });
		const reader2 = res2.body.getReader();
		let buf2 = "";
		const pump2 = (async () => { try { const { value } = await reader2.read(); if (value) buf2 += dec.decode(value, { stream: true }); } catch {} })();
		assert.equal((await query(call, "SELECT count(*) AS n FROM live_queue"))[0].n, 0);
		ac2.abort(); await reader2.cancel().catch(() => {}); await pump2;
		reading = false; ac.abort(); await reader.cancel().catch(() => {}); await pump;
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("C3 SSE wake before and after object eviction, no polling", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "c3-g", [B]);
		await clearInbox(call, B.token);
		const unauth = await mf.dispatchFetch("http://vchat/api/events");
		assert.equal(unauth.status, 401);
		const ac = new AbortController();
		const res = await mf.dispatchFetch("http://vchat/api/events", { headers: { authorization: `Bearer ${B.token}` }, signal: ac.signal });
		assert.equal(res.status, 200);
		assert.ok((res.headers.get("content-type") ?? "").includes("text/event-stream"));
		const reader = res.body.getReader();
		const dec = new TextDecoder();
		let buf = "";
		let reading = true;
		const pump = (async () => {
			try {
				while (reading) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += dec.decode(value, { stream: true });
				}
			} catch {}
		})();
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		const waitFor = async (pred, ms = 3000) => {
			const end = Date.now() + ms;
			while (Date.now() < end) {
				if (pred()) return true;
				await sleep(20);
			}
			return false;
		};
		const countWake = () => (buf.match(/event: wake\ndata: \{\}/g) ?? []).length;
		assert.ok(await waitFor(() => countWake() >= 1, 3000), buf);
		await message(call, A.token, gid, 1, "live-1");
		assert.ok(await waitFor(() => countWake() >= 2, 3000), `before eviction: ${buf}`);
		// no polling: idle stream stays quiet (heartbeat is 25s)
		const beforeIdle = buf.length;
		await sleep(300);
		assert.equal(buf.length, beforeIdle, `idle data arrived: ${buf.slice(beforeIdle)}`);
		// evict the object while the SSE stream is open, then write again
		await mf.unsafeEvictDurableObject("vchat", "Store", { name: "global" });
		await sleep(300);
		await message(call, A.token, gid, 1, "live-2");
		assert.ok(await waitFor(() => countWake() >= 3, 4000), `after eviction: ${buf}`);
		reading = false;
		ac.abort();
		await reader.cancel().catch(() => {});
		await pump;
		const envs = await sync(call, B.token, 0);
		assert.equal(envs.status, 200);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX8 scheduled trigger exists for pruning and cleanup", async () => {
	const cfg = read("cloudflare.config.ts");
	assert.match(cfg, /type:\s*"scheduled"/, "cloudflare.config.ts must declare a scheduled trigger");
	assert.match(cfg, /schedule:\s*"0 3 \* \* \*"/, "nightly prune/cleanup/export schedule missing");
});

// ---------------------------------------------------------------------------
section("FIX7 wake retry stops at 600s, succeeded devices not resent, finished rows/timers and expired sessions removed", async () => {
	let failToken = "tok-fail";
	const calls = [];
	const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const serviceAccount = {
		project_id: "vchat-test", client_email: "firebase@vchat-test.iam.gserviceaccount.com",
		private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
		token_uri: "https://oauth2.googleapis.com/token",
	};
	const outbound = async (request) => {
		const body = await request.text();
		const u = new URL(request.url);
		if (u.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "access-1", token_type: "Bearer", expires_in: 3600 });
		let token = "";
		try { token = JSON.parse(body).message.token; } catch {}
		calls.push(token);
		return new Response(token === failToken ? "boom" : "{}", { status: token === failToken ? 500 : 200 });
	};
	const { mf, call } = await start({
		outbound,
		envExtra: { FCM_SERVICE_ACCOUNT: JSON.stringify(serviceAccount) },
	});
	try {
		const user = await seedUser(call, "pushuser");
		const D1 = await newDevice(call, "pushuser", "One");
		const D2 = await newDevice(call, "pushuser", "Two");
		await call("POST", "/api/devices/current/push", { fcm_token: "tok-fail" }, { token: D1.token });
		await call("POST", "/api/devices/current/push", { fcm_token: "tok-ok" }, { token: D2.token });
		const base = 1800000000000;
		// Two devices in one wake row; one fails after the other succeeded.
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '["${D1.id}","${D2.id}"]', '${isoAt(base)}', 0, 0, NULL, '')` });
		let wid = (await query(call, "SELECT max(id) AS id FROM work_outbox WHERE kind='wake'"))[0].id;
		let r = await cron(call, "dispatch", { testNowMs: base });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual([...calls].sort(), ["tok-fail", "tok-ok"]);
		let row = (await query(call, `SELECT payload, attempts, done_at, last_error FROM work_outbox WHERE id=${wid}`))[0];
		assert.equal(row.done_at, null);
		assert.equal(row.attempts, 1);
		assert.deepEqual(JSON.parse(row.payload), [D1.id], "succeeded device must leave the pending wake");
		// Retry: only the failed device is sent again.
		calls.length = 0;
		failToken = "";
		r = await cron(call, "dispatch", { testNowMs: base + 2000 });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(calls, ["tok-fail"]);
		row = (await query(call, `SELECT payload, attempts, done_at FROM work_outbox WHERE id=${wid}`))[0];
		assert.ok(row.done_at);
		assert.equal(row.attempts, 2);
		// A wake older than 600 seconds is not retried again.
		failToken = "tok-fail";
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '["${D1.id}"]', '${isoAt(base - 601000)}', 0, 0, NULL, '')` });
		const oldId = (await query(call, "SELECT max(id) AS id FROM work_outbox WHERE kind='wake'"))[0].id;
		calls.length = 0;
		r = await cron(call, "dispatch", { testNowMs: base });
		assert.equal(r.status, 200, r.text);
		assert.equal(calls.length, 0, "expired wake must not call FCM");
		assert.equal((await query(call, `SELECT count(*) AS n FROM work_outbox WHERE id=${oldId} AND done_at IS NULL`))[0].n, 0);
		// Housekeeping removes finished outbox rows, finished timers and expired sessions.
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '[]', '${isoAt(base)}', 0, 1, '${isoAt(base)}', '')` });
		const doneRow = (await query(call, "SELECT max(id) AS id FROM work_outbox"))[0].id;
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO push_timers (device_id, due_at_ms, kind, created_at, done_at) VALUES ('${D1.id}', 0, 'test_notice', '${isoAt(base)}', '${isoAt(base)}')` });
		const doneTimer = (await query(call, "SELECT max(id) AS id FROM push_timers"))[0].id;
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('expired-sess', ${user.id}, '${isoAt(base)}', '${isoAt(base - 1000)}')` });
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('active-sess', ${user.id}, '${isoAt(base)}', '${isoAt(base + 3600000)}')` });
		r = await cron(call, "prune", { testNowMs: base });
		assert.equal(r.status, 200, r.text);
		assert.equal((await query(call, `SELECT count(*) AS n FROM work_outbox WHERE id=${doneRow}`))[0].n, 0);
		assert.equal((await query(call, `SELECT count(*) AS n FROM push_timers WHERE id=${doneTimer}`))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM sessions WHERE token_hash='expired-sess'"))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM sessions WHERE token_hash='active-sess'"))[0].n, 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX6 unicode names truncate by characters without splitting a code point", async () => {
	// device login name: 80 chars ends in the middle of é/emoji in bytes
	{
		const { mf, call } = await start();
		try {
			const n1 = "a".repeat(79) + "é" + "tail";
			let r = await call("POST", "/api/login/start", { name: n1, platform: "android" });
			assert.equal(r.status, 200, r.text);
			let rows = await query(call, "SELECT name FROM devices_devicelogin ORDER BY id DESC LIMIT 1");
			assert.equal(rows[0].name, "a".repeat(79) + "é");
			const n2 = "x" + "😀".repeat(80);
			r = await call("POST", "/api/login/start", { name: n2, platform: "android" });
			assert.equal(r.status, 200, r.text);
			rows = await query(call, "SELECT name FROM devices_devicelogin ORDER BY id DESC LIMIT 1");
			assert.equal(rows[0].name, "x" + "😀".repeat(79));
		} finally { await mf.dispose(); }
	}
	// sign-in profile: 150-char fields with multibyte letters/emoji
	{
		const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = publicKey.export({ format: "jwk" });
		jwk.kid = "k1"; jwk.alg = "RS256"; jwk.use = "sig";
		const b64u = (x) => Buffer.from(x).toString("base64url");
		let nonce = "";
		const claims = {
			sub: "sub-unicode", email: "unicode@example.com", email_verified: true,
			preferred_username: "u".repeat(149) + "é", given_name: "é".repeat(160), family_name: "😀".repeat(151),
		};
		const outbound = async (request) => {
			const u = new URL(request.url);
			if (u.hostname !== "id.example") return new Response("no", { status: 404 });
			if (u.pathname === "/.well-known/openid-configuration") {
				return Response.json({ issuer: "https://id.example", authorization_endpoint: "https://id.example/authorize", token_endpoint: "https://id.example/token", userinfo_endpoint: "https://id.example/userinfo", jwks_uri: "https://id.example/jwks.json" });
			}
			if (u.pathname === "/jwks.json") return Response.json({ keys: [jwk] });
			if (u.pathname === "/token" && request.method === "POST") {
				const now = Math.floor(Date.now() / 1000);
				const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
				const body = b64u(JSON.stringify({ iss: "https://id.example", aud: "vchat-client", iat: now, exp: now + 600, nonce, ...claims }));
				const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
				return Response.json({ access_token: "access-1", token_type: "Bearer", id_token: `${head}.${body}.${sig}` });
			}
			if (u.pathname === "/userinfo") return Response.json(claims);
			return new Response("no", { status: 404 });
		};
		const { mf, call } = await start({
			outbound,
			envExtra: { OIDC_ISSUER: "https://id.example", OIDC_CLIENT_ID: "vchat-client", OIDC_CLIENT_SECRET: "secret" },
		});
		try {
			let r = await call("GET", "/accounts/oidc/pocketid/login/?next=/");
			const auth = new URL(r.headers.get("location"));
			nonce = auth.searchParams.get("nonce");
			const state = auth.searchParams.get("state");
			const trip = cookieValue(r, "vchat_oidc_trip");
			r = await call("GET", `/accounts/oidc/pocketid/login/callback/?code=code-1&state=${state}`, undefined, { headers: { cookie: `vchat_oidc_trip=${trip}` } });
			assert.equal(r.status, 302, r.text);
			assert.equal(r.headers.get("location"), "/", r.text);
			const row = (await query(call, "SELECT username, first_name, last_name FROM accounts WHERE id=(SELECT account_id FROM account_links WHERE sub='sub-unicode')"))[0];
			assert.equal(row.username, "u".repeat(149) + "é");
			assert.equal(row.first_name, "é".repeat(150));
			assert.equal(row.last_name, "😀".repeat(150));
			assert.equal([...row.first_name].length, 150);
			assert.equal([...row.last_name].length, 150);
		} finally { await mf.dispose(); }
	}
});

// ---------------------------------------------------------------------------
section("FIX5 sign-in stores only verified emails and never another account's email", async () => {
	const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = publicKey.export({ format: "jwk" });
	jwk.kid = "k1"; jwk.alg = "RS256"; jwk.use = "sig";
	const b64u = (x) => Buffer.from(x).toString("base64url");
	let current = {};
	let nonce = "";
	const outbound = async (request) => {
		const u = new URL(request.url);
		if (u.hostname !== "id.example") return new Response("no", { status: 404 });
		if (u.pathname === "/.well-known/openid-configuration") {
			return Response.json({ issuer: "https://id.example", authorization_endpoint: "https://id.example/authorize", token_endpoint: "https://id.example/token", userinfo_endpoint: "https://id.example/userinfo", jwks_uri: "https://id.example/jwks.json" });
		}
		if (u.pathname === "/jwks.json") return Response.json({ keys: [jwk] });
		if (u.pathname === "/token" && request.method === "POST") {
			const form = new URLSearchParams(await request.text());
			if (form.get("grant_type") !== "authorization_code" || form.get("code") !== "code-1" || !form.get("code_verifier")) return Response.json({ error: "bad" }, { status: 400 });
			const now = Math.floor(Date.now() / 1000);
			const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
			const body = b64u(JSON.stringify({ iss: "https://id.example", aud: "vchat-client", iat: now, exp: now + 600, nonce, ...current }));
			const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
			return Response.json({ access_token: "access-1", token_type: "Bearer", id_token: `${head}.${body}.${sig}` });
		}
		if (u.pathname === "/userinfo") return Response.json(current);
		return new Response("no", { status: 404 });
	};
	const { mf, call } = await start({
		outbound,
		envExtra: { OIDC_ISSUER: "https://id.example", OIDC_CLIENT_ID: "vchat-client", OIDC_CLIENT_SECRET: "secret" },
	});
	async function signIn(sub, claims) {
		current = { sub, ...claims };
		nonce = "";
		let r = await call("GET", "/accounts/oidc/pocketid/login/?next=/");
		assert.equal(r.status, 302, r.text);
		const auth = new URL(r.headers.get("location"));
		nonce = auth.searchParams.get("nonce");
		const state = auth.searchParams.get("state");
		const trip = cookieValue(r, "vchat_oidc_trip");
		r = await call("GET", `/accounts/oidc/pocketid/login/callback/?code=code-1&state=${state}`, undefined, { headers: { cookie: `vchat_oidc_trip=${trip}` } });
		return r;
	}
	try {
		await seedUser(call, "victim", "Victim", "victim@example.com");
		// New account with an unverified email keeps no email at all.
		let r = await signIn("sub-new", { email: "new@example.com", email_verified: false, preferred_username: "newbie", given_name: "New" });
		assert.equal(r.status, 302, r.text);
		assert.equal(r.headers.get("location"), "/", r.text);
		let row = await query(call, "SELECT id, email FROM accounts WHERE username='newbie'");
		assert.equal(row.length, 1);
		assert.equal(row[0].email, "");
		// Even a later unverified sign-in cannot write an address, including someone else's.
		r = await signIn("sub-new", { email: "victim@example.com", email_verified: false, preferred_username: "newbie", given_name: "New" });
		assert.equal(r.status, 302, r.text);
		row = await query(call, "SELECT email FROM accounts WHERE username='newbie'");
		assert.equal(row[0].email, "");
		// A verified unique email is kept.
		r = await signIn("sub-new", { email: "newbie@example.com", email_verified: true, preferred_username: "newbie", given_name: "New" });
		assert.equal(r.status, 302, r.text);
		row = await query(call, "SELECT email FROM accounts WHERE username='newbie'");
		assert.equal(row[0].email, "newbie@example.com");
		// A verified email owned by another account never overwrites it.
		r = await signIn("sub-new", { email: "victim@example.com", email_verified: true, preferred_username: "newbie", given_name: "New" });
		assert.equal(r.status, 302, r.text);
		row = await query(call, "SELECT email FROM accounts WHERE username='newbie'");
		assert.equal(row[0].email, "newbie@example.com");
		const victim = await query(call, "SELECT email FROM accounts WHERE username='victim'");
		assert.equal(victim[0].email, "victim@example.com");
		// M7: a changed name at Antigen changes both name columns, as the move derives one from the other.
		r = await signIn("sub-new", { email: "newbie@example.com", email_verified: true, preferred_username: "newbie", given_name: "Nora" });
		assert.equal(r.status, 302, r.text);
		row = await query(call, "SELECT first_name, display_name FROM accounts WHERE username='newbie'");
		assert.deepEqual(row[0], { first_name: "Nora", display_name: "Nora" });
		// S6: over https no other host of the domain can set or replace the sign-in cookie.
		const site = "https://chat-api.crowder.cloud";
		let res = await mf.dispatchFetch(`${site}/accounts/oidc/pocketid/login/?next=/`, { redirect: "manual" });
		const asked = new URL(res.headers.get("location"));
		nonce = asked.searchParams.get("nonce");
		current = { sub: "sub-new", email: "newbie@example.com", email_verified: true, preferred_username: "newbie", given_name: "Nora" };
		const back = `${site}/accounts/oidc/pocketid/login/callback/?code=code-1&state=${asked.searchParams.get("state")}`;
		const set = res.headers.getSetCookie().find((c) => c.includes("vchat_oidc_trip="));
		assert.match(set, /^__Host-vchat_oidc_trip=[^;]{20,}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
		const tripValue = set.split(";")[0].split("=").slice(1).join("=");
		res = await mf.dispatchFetch(back, { redirect: "manual", headers: { cookie: `vchat_oidc_trip=${tripValue}` } });
		assert.ok(res.headers.get("location").includes("/login/error/"), "the plain name must not be read over https");
		res = await mf.dispatchFetch(back, { redirect: "manual", headers: { cookie: `__Host-vchat_oidc_trip=${tripValue}` } });
		assert.equal(res.headers.get("location"), "/");
		// An unverified email matching an existing account is refused, not a new empty duplicate.
		const before = (await query(call, "SELECT count(*) AS n FROM accounts"))[0].n;
		r = await signIn("sub-bad", { email: "victim@example.com", email_verified: false, preferred_username: "baddupe" });
		assert.equal(r.status, 302);
		assert.ok(r.headers.get("location").includes("login/error") || r.headers.get("location").includes("3rdparty"), r.headers.get("location"));
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts"))[0].n, before);
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts WHERE username='baddupe'"))[0].n, 0);
		// A verified email matching one unlinked account links that account instead of creating a duplicate.
		r = await signIn("sub-victim", { email: "victim@example.com", email_verified: true, preferred_username: "victim" });
		assert.equal(r.status, 302, r.text);
		assert.equal(r.headers.get("location"), "/", r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM accounts"))[0].n, before);
		const link = await query(call, "SELECT account_id FROM account_links WHERE issuer='https://id.example' AND sub='sub-victim'");
		assert.equal(link.length, 1);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX4 secrets bindings and internal routes: 404 on empty/missing keys, constant time, no outside header", async () => {
	const cfg = read("cloudflare.config.ts");
	for (const name of ["SIGNING_KEY", "FCM_SERVICE_ACCOUNT", "RELEASE_UPLOAD_KEY", "LOAD_KEY", "CRON_KEY", "OIDC_CLIENT_SECRET", "SENTRY_DSN"]) {
		assert.match(cfg, new RegExp(`${name}: bindings\\.secret\\(\\)`), `${name} must be a secret binding`);
	}
	assert.ok(!cfg.includes("TEST_KEY"), "TEST_KEY must not be a production binding");
	assert.ok(!cfg.includes("TEST_MODE"), "TEST_MODE must not be a production binding");
	assert.ok(!/SIGNING_KEY: bindings\.text|FCM_SERVICE_ACCOUNT: bindings\.text|RELEASE_UPLOAD_KEY: bindings\.text|LOAD_KEY: bindings\.text|CRON_KEY: bindings\.text|OIDC_CLIENT_SECRET: bindings\.text/.test(cfg));
	// Every internal route refuses with its key empty (404, not 401/200).
	{
		const { mf, call } = await start({ envExtra: { CRON_KEY: "", LOAD_KEY: "", TEST_KEY: "", SIGNING_KEY: "" } });
		try {
			let r = await call("POST", "/api/_cron", { action: "prune" }, { headers: { "x-cron-key": "" } });
			assert.equal(r.status, 404, `cron empty: ${r.status} ${r.text}`);
			r = await call("POST", "/api/_cron", { action: "prune" }, { headers: { "x-cron-key": "anything" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_load/step", { table: "accounts", rows: [] }, { headers: { "x-load-key": "" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_load/verify", {}, { headers: { "x-load-key": "" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_load/digest", { table: "accounts" }, { headers: { "x-load-key": "" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_load/email-link", { issuer: "i", sub: "s", email: "a@b.c" }, { headers: { "x-load-key": "" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_test/seed-account", { username: "x" }, { headers: { "x-test-key": "" } });
			assert.equal(r.status, 404, `test empty: ${r.status} ${r.text}`);
			r = await call("POST", "/api/_test/query", { sql: "SELECT 1 AS x" }, { headers: { "x-test-key": "" } });
			assert.equal(r.status, 404);
			r = await call("GET", "/api/_inside/events", undefined, { headers: { "x-vchat-inside": "" } });
			assert.equal(r.status, 404);
		} finally { await mf.dispose(); }
	}
	// With real keys: wrong keys are 404, outside spoofed internal headers never authenticate.
	{
		const { mf, call } = await start();
		try {
			let r = await call("POST", "/api/_cron", { action: "prune" }, { headers: { "x-cron-key": "wrong" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_load/step", { table: "accounts", rows: [] }, { headers: { "x-load-key": "wrong" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_load/verify", {}, { headers: { "x-load-key": "wrong" } });
			assert.equal(r.status, 404);
			r = await call("POST", "/api/_test/query", { sql: "SELECT 1 AS x" }, { headers: { "x-test-key": "wrong" } });
			assert.equal(r.status, 404);
			r = await call("GET", "/api/_inside/events", undefined, { headers: { "x-vchat-inside": "test-signing-key-0123456789abcdef0123456789abcdef" } });
			assert.equal(r.status, 404, `spoofed inside header: ${r.status} ${r.text}`);
			// Correct test key still works.
			r = await call("POST", "/api/_test/query", { sql: "SELECT 1 AS x" });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json[0].x, 1);
			// Correct cron key still works.
			r = await call("POST", "/api/_cron", { action: "dispatch" }, { headers: { "x-cron-key": "test-cron-key" } });
			assert.equal(r.status, 200, r.text);
		} finally { await mf.dispose(); }
	}
});

// ---------------------------------------------------------------------------
section("FIX3 mapping explicit no-link entries for device-only accounts; unmentioned accounts stop", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		const acct = (id, username, email) => ({
			id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
			email, password: "", is_active: 1, is_staff: 0, is_superuser: 0,
			date_joined: "2025-01-01T00:00:00.000000+00:00", last_login: null,
		});
		const accounts = [acct(1, "one", "one@example.com"), acct(2, "two", "two@example.com"), acct(3, "deviceonly1", ""), acct(4, "deviceonly2", "")];
		let r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: accounts });
		assert.equal(r.status, 200, r.text);
		const issuer = "https://id.crowder.cloud";
		const linked = [
			{ issuer, sub: "sub-1", account_id: 1 },
			{ issuer, sub: "sub-2", account_id: 2 },
		];
		// Missing mention of account 3 stops even with no_link for account 4.
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: [...linked, { account_id: 4, no_link: true }] });
		assert.equal(r.status, 400, r.text);
		assert.ok(r.json.error.includes("unmapped accounts") && r.json.error.includes("3"), r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM account_links"))[0].n, 0);
		// Unknown no_link account is refused.
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: [...linked, { account_id: 3, no_link: true }, { account_id: 99, no_link: true }] });
		assert.equal(r.status, 409, r.text);
		assert.ok(r.json.error.includes("unknown"), r.text);
		// Explicit no-link entries cover the device-only accounts without creating links.
		const mapping = [...linked, { account_id: 3, no_link: true }, { account_id: 4, no_link: true }];
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: mapping });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.inserted, 2);
		assert.equal((await query(call, "SELECT count(*) AS n FROM account_links"))[0].n, 2);
		assert.deepEqual((await query(call, "SELECT account_id FROM account_no_link ORDER BY account_id")).map((x) => x.account_id), [3, 4]);
		// Repeat is idempotent.
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: mapping });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.inserted, 0);
		// Devices for the unlinked accounts still authenticate after finalize.
		const key = Buffer.alloc(65, 0x04).toString("base64");
		const dev = (id, uid, token) => ({
			id, user_id: uid, name: "Phone", platform: "android", token_hash: sha(token),
			created_at: "2025-02-03T04:05:06.000000+00:00", last_seen_at: null, revoked_at: null, fcm_token: "",
			fcm_token_updated_at: null, signature_key: key, approved_at: null, idle_hours: null,
		});
		const devs = [dev("55555555-5555-4555-8555-555555555551", 3, "vct_nolink3"), dev("55555555-5555-4555-8555-555555555552", 4, "vct_nolink4")];
		r = await loadCall(call, "/api/_load/step", { table: "devices_device", after: "", rows: devs });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/step", { table: "sequences", after: "", rows: sequenceRows({ users_user_id_seq: { last_value: 4, is_called: 1 } }) });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "verified", finalized: true });
		assert.equal((await call("GET", "/api/me", undefined, { token: "vct_nolink3" })).json.user.handle, "deviceonly1");
		assert.equal((await call("GET", "/api/me", undefined, { token: "vct_nolink4" })).json.user.handle, "deviceonly2");
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FIX2 verification digests content inside object, checks R2 sha256, finalize verifies, source counts", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		const acct = (id, username) => ({
			id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
			email: `${username}@example.com`, password: "", is_active: 1, is_staff: 0, is_superuser: 0,
			date_joined: "2025-01-01T00:00:00.000000+00:00", last_login: null,
		});
		const accounts = [acct(1, "a1"), acct(2, "a2")];
		const links = accounts.map((a) => ({ issuer: "https://id.crowder.cloud", sub: `s${a.id}`, account_id: a.id }));
		const seqs = sequenceRows({ users_user_id_seq: { last_value: 2, is_called: 1 } });
		const apk = Buffer.from("real-apk");
		const rel = {
			id: 1, platform: "android", version: "fix2", version_code: 1, size: apk.length,
			sha256: crypto.createHash("sha256").update(apk).digest("hex"),
			blob_key: "releases/android/fix2.apk", created_at: "2025-05-01T00:00:00.000000+00:00", filename: "fix2.apk",
		};
		for (const [table, rows] of [["accounts", accounts], ["account_links", links], ["releases_release", [rel]], ["sequences", seqs]]) {
			const d = tableDigest(table, rows);
			const r = await loadCall(call, "/api/_load/step", { table, after: "", rows, source_rows: d.rows, digest: d.digest });
			assert.equal(r.status, 200, `${table}: ${r.text}`);
		}
		const bucket = await mf.getR2Bucket("FILES");
		// Wrong bytes of the same length: old verification only looked at size and finalize went ahead.
		await bucket.put(rel.blob_key, Buffer.alloc(apk.length, 0x41));
		let r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("R2 release sha256 mismatch"), r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM meta WHERE k='import_finalized'"))[0].n, 0);
		await bucket.put(rel.blob_key, apk);
		// Two accounts (not hardcoded four) pass when content and R2 match.
		r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "verified", finalized: true });
		// Content mutated after digest: detection is inside the object; finalize verifies itself too.
		await call("POST", "/api/_test/exec", { sql: "UPDATE accounts SET first_name='changed' WHERE id=1" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("digest mismatch accounts"), r.text);
		await call("POST", "/api/_test/exec", { sql: "UPDATE accounts SET first_name='a1' WHERE id=1" });
		// Source digest missing fails closed.
		await call("POST", "/api/_test/exec", { sql: "UPDATE import_state SET digest='' WHERE table_name='accounts'" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("missing source digest for accounts"), r.text);
		await call("POST", "/api/_test/exec", { sql: `UPDATE import_state SET digest='${tableDigest("accounts", accounts).digest}' WHERE table_name='accounts'` });
		// Digest endpoint uses the same in-object digest.
		r = await loadCall(call, "/api/_load/digest", { table: "releases_release" });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.digest, tableDigest("releases_release", [rel]).digest);
		assert.equal((await loadCall(call, "/api/_load/verify", {})).status, 200);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("SEQ-1 source sequences continue old cursor after move and refuse missing/lower", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		const acct = (id, username, email) => ({
			id, username, handle_fold: username.toLowerCase(), first_name: username, last_name: "", display_name: username,
			email, password: "", is_active: 1, is_staff: 0, is_superuser: 0,
			date_joined: "2025-01-01T00:00:00.000000+00:00", last_login: null,
		});
		const accounts = [acct(1, "a1", "a1@example.com"), acct(2, "a2", "a2@example.com"), acct(3, "a3", ""), acct(4, "a4", "")];
		let r = await loadCall(call, "/api/_load/step", { table: "accounts", after: "", rows: accounts });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/step", { table: "account_links", after: "", rows: accounts.map((a) => ({ issuer: "https://id.crowder.cloud", sub: `s${a.id}`, account_id: a.id })) });
		assert.equal(r.status, 200, r.text);
		const key = Buffer.alloc(65, 4).toString("base64");
		const dev = (id, uid, token) => ({
			id, user_id: uid, name: "D", platform: "cli", token_hash: sha(token),
			created_at: "2025-02-03T04:05:06.000000+00:00", last_seen_at: null, revoked_at: null, fcm_token: "",
			fcm_token_updated_at: null, signature_key: key, approved_at: null, idle_hours: null,
		});
		const sender = dev("44444444-4444-4444-8444-444444444441", 1, "vct_seq_sender");
		const recipient = dev("44444444-4444-4444-8444-444444444442", 2, "vct_seq_recipient");
		r = await loadCall(call, "/api/_load/step", { table: "devices_device", after: "", rows: [sender, recipient] });
		assert.equal(r.status, 200, r.text);
		const gid = b64("seq-group");
		r = await loadCall(call, "/api/_load/step", { table: "mls_group", after: "", rows: [{ id: gid, epoch: 1, created_by_id: sender.id, created_at: "2025-03-01T00:00:00.000000+00:00" }] });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/step", { table: "mls_groupmember", after: "", rows: [
			{ id: 1, group_id: gid, device_id: sender.id }, { id: 2, group_id: gid, device_id: recipient.id },
		] });
		assert.equal(r.status, 200, r.text);
		// empty envelope table (newest rows already acknowledged/deleted) with cursor at 50000
		r = await loadCall(call, "/api/_load/step", { table: "mls_envelope", after: "", rows: [] });
		assert.equal(r.status, 200, r.text);
		// missing sequences must stop verification and finalize
		r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("missing sequence for mls_envelope"), r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM meta WHERE k='import_finalized'"))[0].n, 0);
		// load source sequences at the end; mls_envelope last_value 50000 called
		r = await loadCall(call, "/api/_load/step", { table: "sequences", after: "", rows: sequenceRows({
			users_user_id_seq: { last_value: 4, is_called: 1 },
			devices_devicelogin_id_seq: { last_value: 1, is_called: 0 },
			mls_groupmember_id_seq: { last_value: 2, is_called: 1 },
			mls_keypackage_id_seq: { last_value: 1, is_called: 0 },
			mls_envelope_id_seq: { last_value: 50000, is_called: 1 },
			mls_delivery_id_seq: { last_value: 1, is_called: 0 },
			mls_waiting_id_seq: { last_value: 1, is_called: 0 },
			push_notice_id_seq: { last_value: 1, is_called: 0 },
			releases_release_id_seq: { last_value: 1, is_called: 0 },
			releases_downloadlink_id_seq: { last_value: 1, is_called: 0 },
		}) });
		assert.equal(r.status, 200, r.text);
		assert.equal((await query(call, "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq, 50000);
		assert.equal((await loadCall(call, "/api/_load/verify", {})).status, 200);
		// a source sequence higher than sqlite_sequence is refused
		await call("POST", "/api/_test/exec", { sql: "UPDATE source_sequences SET last_value=60000 WHERE name='mls_envelope_id_seq'" });
		r = await loadCall(call, "/api/_load/verify", {});
		assert.equal(r.status, 409, r.text);
		assert.ok(r.text.includes("mls_envelope sequence 50000 below source 60000"), r.text);
		r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 409, r.text);
		await call("POST", "/api/_test/exec", { sql: "UPDATE source_sequences SET last_value=50000 WHERE name='mls_envelope_id_seq'" });
		r = await loadCall(call, "/api/_load/verify", { finalize: true });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { status: "verified", finalized: true });
		// device's cursor is 50000; no envelopes waiting. A new message must get id > 50000.
		const empty = await sync(call, "vct_seq_recipient", 50000);
		assert.equal(empty.status, 200);
		assert.deepEqual(empty.json.envelopes, []);
		r = await call("POST", "/api/groups/messages", { group_id: gid, epoch: 1, data: b64("after-move") }, { token: "vct_seq_sender" });
		assert.equal(r.status, 200, r.text);
		const got = await sync(call, "vct_seq_recipient", 50000);
		assert.equal(got.status, 200, got.text);
		assert.equal(got.json.envelopes.length, 1);
		assert.ok(got.json.envelopes[0].id > 50000, `new envelope id ${got.json.envelopes[0].id}`);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("CLEAN-1 cleanup rejects bad refs, waits for finalize, keeps exports retention and stops on large deletions", async () => {
	{
		const { mf, call } = await start({ unfinalized: true });
		try {
			const bucket = await mf.getR2Bucket("FILES");
			const future = Date.now() + 25 * 3600 * 1000;
			await bucket.put("blobs/before-finalize", Buffer.from("x"));
			await bucket.put("other/not-ours", Buffer.from("y"));
			// (c) before import_finalized: refuse and delete nothing.
			let r = await call("POST", "/api/_cron", { action: "cleanup" }, { headers: { "x-cron-key": "test-cron-key" }, testNowMs: future });
			assert.equal(r.status, 409, r.text);
			assert.ok(await bucket.get("blobs/before-finalize"));
			assert.ok(await bucket.get("other/not-ours"));
			await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
			for (let i = 0; i < 20; i++) {
				await call("POST", "/api/_test/exec", { sql: `INSERT INTO blobs_blob (id,size,created_at,uploader_id) VALUES ('keep-${i}',1,'${isoAt(future - 86400000)}',NULL)` });
				await bucket.put(`blobs/keep-${i}`, Buffer.from("k"));
			}
			await bucket.put("blobs/orphan", Buffer.from("o"));
			r = await call("POST", "/api/_cron", { action: "cleanup" }, { headers: { "x-cron-key": "test-cron-key" }, testNowMs: future });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.deleted, 2);
			assert.ok(!(await bucket.get("blobs/orphan")));
			assert.ok(!(await bucket.get("blobs/before-finalize")), "allowed to clean after finalize");
			assert.ok(await bucket.get("other/not-ours"), "other prefixes are never touched");
			assert.ok(await bucket.get("blobs/keep-19"));
		} finally { await mf.dispose(); }
	}
	{
		const { mf, call } = await start({ unfinalized: true });
		try {
			const bucket = await mf.getR2Bucket("FILES");
			const future = Date.now() + 25 * 3600 * 1000;
			await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
			for (let i = 0; i < 20; i++) {
				await call("POST", "/api/_test/exec", { sql: `INSERT INTO blobs_blob (id,size,created_at,uploader_id) VALUES ('keep-${i}',1,'${isoAt(future - 86400000)}',NULL)` });
				await bucket.put(`blobs/keep-${i}`, Buffer.from("k"));
			}
			await bucket.put("blobs/orphan-a", Buffer.from("a"));
			await bucket.put("releases/android/orphan-b.apk", Buffer.from("b"));
			// (a) object references non-200, malformed or missing keys all stop before deleting.
			for (const extra of [{ test_refs_status: 500, test_refs_body: "{\"error\":\"boom\"}" }, { test_refs_body: "{}" }, { test_refs_body: "not json" }]) {
				const r = await call("POST", "/api/_cron", { action: "cleanup", ...extra }, { headers: { "x-cron-key": "test-cron-key" }, testNowMs: future });
				assert.ok(r.status >= 500, `${JSON.stringify(extra)} -> ${r.status} ${r.text}`);
				assert.ok(await bucket.get("blobs/orphan-a"));
				assert.ok(await bucket.get("releases/android/orphan-b.apk"));
				assert.ok(await bucket.get("blobs/keep-0"));
			}
			let r = await call("POST", "/api/_cron", { action: "cleanup" }, { headers: { "x-cron-key": "test-cron-key" }, testNowMs: future });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.deleted, 2);
			assert.ok(!(await bucket.get("blobs/orphan-a")));
			assert.ok(!(await bucket.get("releases/android/orphan-b.apk")));
			assert.ok(await bucket.get("blobs/keep-0"));
			// More than 10% of what it checked stops without deleting.
			await bucket.put("blobs/ratio-1", Buffer.from("1"));
			await bucket.put("blobs/ratio-2", Buffer.from("2"));
			await bucket.put("blobs/ratio-3", Buffer.from("3"));
			r = await call("POST", "/api/_cron", { action: "cleanup" }, { headers: { "x-cron-key": "test-cron-key" }, testNowMs: future });
			assert.equal(r.status, 409, r.text);
			assert.ok(r.text.includes("too much"), r.text);
			for (const k of ["blobs/ratio-1", "blobs/ratio-2", "blobs/ratio-3"]) assert.ok(await bucket.get(k), `${k} must remain when threshold stops cleanup`);
		} finally { await mf.dispose(); }
	}
	{
		// (b) exports are not orphan-cleaned and get 30-day + newest-three-verified retention.
		const { mf, call } = await start({ unfinalized: true });
		try {
			const bucket = await mf.getR2Bucket("FILES");
			const base = Date.now() + 25 * 3600 * 1000;
			await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
			const runs = [["r50", 50, true], ["r45", 45, true], ["r40", 40, true], ["r35", 35, true], ["r20", 20, true], ["rinv36", 36, false]];
			for (const [run, days, valid] of runs) {
				const key = `exports/${run}/accounts-0.ndjson`;
				const data = Buffer.from('{"id":1}\n');
				if (valid) await bucket.put(key, data);
				const manifest = {
					version: 2, run, created_at: isoAt(base - days * 86400000), rows: 1,
					tables: [{ table: "accounts", rows: 1, row_digest: "a".repeat(64), pieces: [{ key, rows: 1, bytes: data.length, file_sha256: crypto.createHash("sha256").update(data).digest("hex") }] }],
				};
				await bucket.put(`exports/${run}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
			}
			await bucket.put("exports/latest.json", Buffer.from('{"run":"r20"}'));
			const r = await call("POST", "/api/_cron", { action: "cleanup" }, { headers: { "x-cron-key": "test-cron-key" }, testNowMs: base });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.deleted, 0, "export files must not be handled as orphan R2 data");
			for (const keep of ["r40", "r35", "r20"]) {
				assert.ok(await bucket.get(`exports/${keep}/manifest.json`), `${keep} kept`);
				assert.ok(await bucket.get(`exports/${keep}/accounts-0.ndjson`), `${keep} data kept`);
			}
			for (const gone of ["r50", "r45"]) {
				assert.ok(!(await bucket.get(`exports/${gone}/manifest.json`)), `${gone} valid but outside 30 days/top3 removed`);
				assert.ok(!(await bucket.get(`exports/${gone}/accounts-0.ndjson`)), `${gone} data removed`);
			}
			assert.ok(!(await bucket.get("exports/rinv36/manifest.json")), "invalid export outside 30 days removed");
			assert.ok(await bucket.get("exports/latest.json"), "latest pointer kept");
		} finally { await mf.dispose(); }
	}
});

// ---------------------------------------------------------------------------
section("CLEAN-2 expired photos go without the guard; unknown objects still refuse; export retention first", async () => {
	{
		const { mf, call } = await start({ unfinalized: true });
		try {
			const bucket = await mf.getR2Bucket("FILES");
			const future = Date.now() + 31 * 86400 * 1000;
			await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
			for (let i = 0; i < 300; i++) {
				const created = i < 200 ? isoAt(future - 31 * 86400000) : isoAt(future);
				await call("POST", "/api/_test/exec", { sql: `INSERT INTO blobs_blob (id,size,created_at,uploader_id) VALUES ('p-${i}',1,'${created}',NULL)` });
				await bucket.put(`blobs/p-${i}`, Buffer.from("x"));
			}
			let r = await cron(call, "prune", { testNowMs: future });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.deleted_blobs, 200, r.text);
			r = await cron(call, "cleanup", { testNowMs: future });
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.deleted, 200, r.text);
			for (let i = 0; i < 200; i++) assert.ok(!(await bucket.get(`blobs/p-${i}`)), `expired photo ${i} should be gone`);
			for (let i = 200; i < 300; i++) assert.ok(await bucket.get(`blobs/p-${i}`), `living photo ${i} must stay`);
			assert.equal((await query(call, "SELECT count(*) AS n FROM expired_blobs"))[0].n, 0, "tombstones cleared after deletion");
		} finally { await mf.dispose(); }
	}
	{
		// A bug where rows are missing for half of the bucket: the unknown objects are refused and nothing is deleted;
		// old exports are still pruned first.
		const { mf, call } = await start({ unfinalized: true });
		try {
			const bucket = await mf.getR2Bucket("FILES");
			const future = Date.now() + 25 * 3600 * 1000;
			await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
			for (let i = 0; i < 300; i++) await bucket.put(`blobs/m-${i}`, Buffer.from("m"));
			for (let i = 0; i < 150; i++) {
				await call("POST", "/api/_test/exec", { sql: `INSERT INTO blobs_blob (id,size,created_at,uploader_id) VALUES ('m-${i}',1,'${isoAt(future)}',NULL)` });
			}
			const exportRuns = [["old-run", 50], ["keep-1", 45], ["keep-2", 40], ["keep-3", 35]];
			for (const [run, days] of exportRuns) {
				const key = `exports/${run}/accounts-0.ndjson`;
				const data = Buffer.from('{"id":1}\n');
				await bucket.put(key, data);
				const manifest = { version: 2, run, created_at: isoAt(future - days * 86400000), rows: 1,
					tables: [{ table: "accounts", rows: 1, row_digest: "a".repeat(64), pieces: [{ key, rows: 1, bytes: data.length, file_sha256: crypto.createHash("sha256").update(data).digest("hex") }] }] };
				await bucket.put(`exports/${run}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
			}
			const key = "exports/old-run/accounts-0.ndjson";
			await bucket.put("exports/latest.json", Buffer.from('{"run":"old-run"}'));
			const r = await cron(call, "cleanup", { testNowMs: future });
			assert.equal(r.status, 409, r.text);
			assert.ok(r.text.includes("too much"), r.text);
			for (let i = 0; i < 300; i++) assert.ok(await bucket.get(`blobs/m-${i}`), `unknown or living blob ${i} must not be deleted`);
			assert.equal((await query(call, "SELECT count(*) AS n FROM blobs_blob"))[0].n, 150);
			assert.ok(!(await bucket.get("exports/old-run/manifest.json")), "old export is still deleted before the refusal");
			assert.ok(!(await bucket.get(key)), "old export piece is still deleted before the refusal");
			for (const run of ["keep-1", "keep-2", "keep-3"]) assert.ok(await bucket.get(`exports/${run}/manifest.json`), `${run} stays as one of newest three`);
			assert.ok(await bucket.get("exports/latest.json"), "latest pointer is kept");
		} finally { await mf.dispose(); }
	}
});

// ---------------------------------------------------------------------------
section("EXPORT-2 bounded consistent snapshot, 60 MB envelopes, many pieces, failures stop", async () => {
	const { mf, call } = await start();
	try {
		const bucket = await mf.getR2Bucket("FILES");
		await seedUser(call, "alice", "Alice", "alice@example.com");
		const A = await newDevice(call, "alice");
		const B = await newDevice(call, "alice", "Phone B");
		const { gid } = await setupGroup(call, A, "export-big", [B]);
		let r = await call("POST", "/api/_test/exec", { sql: "DELETE FROM mls_envelope" });
		assert.equal(r.status, 200, r.text);
		// 120 * 512 KiB = 60 MiB of envelope bytes inserted inside SQLite.
		r = await call("POST", "/api/_test/exec", {
			sql: `WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 120)
				INSERT INTO mls_envelope (recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at)
				SELECT '${B.id}', '${gid}', 'application', 1, '${A.id}', randomblob(524288), NULL, '2026-01-01T00:00:00.000000+00:00' FROM cnt`,
		});
		assert.equal(r.status, 200, r.text);
		const sizeRows = await query(call, "SELECT count(*) AS n, sum(length(data)) AS bytes FROM mls_envelope");
		assert.deepEqual(sizeRows[0], { n: 120, bytes: 62914560 });
		const memBefore = process.memoryUsage();
		const t0 = performance.now();
		const fixedNow = 1800000000000;
		// A write happens after the snapshot is taken and before any piece is exported.
		r = await call("POST", "/api/_cron", {
			action: "export", testNowMs: fixedNow,
			test_after_snapshot_sql: "UPDATE accounts SET display_name='changed-during-export' WHERE username='alice'",
		}, { headers: { "x-cron-key": "test-cron-key" } });
		const elapsedMs = Math.round(performance.now() - t0);
		const memAfter = process.memoryUsage();
		assert.equal(r.status, 200, r.text);
		const run = r.json.run;
		assert.ok(r.json.objects >= 120, `expected many bounded objects, got ${r.json.objects}`);
		const manifest = JSON.parse(await (await bucket.get(`exports/${run}/manifest.json`)).text());
		const envEntry = manifest.tables.find((t) => t.table === "mls_envelope");
		assert.equal(envEntry.rows, 120);
		assert.equal(envEntry.pieces.length, 120, "each large row goes in its own bounded piece");
		let maxBytes = 0;
		for (const pc of envEntry.pieces) {
			maxBytes = Math.max(maxBytes, pc.bytes);
			assert.ok(pc.bytes <= 1048576, `piece ${pc.bytes} over bound`);
		}
		// Interleaved write is in the live database, not in the snapshot export.
		const liveName = await query(call, "SELECT display_name FROM accounts WHERE username='alice'");
		assert.equal(liveName[0].display_name, "changed-during-export");
		const acctEntry = manifest.tables.find((t) => t.table === "accounts");
		let acctText = "";
		for (const pc of acctEntry.pieces) acctText += Buffer.from(await (await bucket.get(pc.key)).arrayBuffer()).toString("utf8");
		const exportedAlice = acctText.split("\n").filter(Boolean).map(JSON.parse).find((a) => a.username === "alice");
		assert.equal(exportedAlice.display_name, "Alice", "snapshot must not see interleaved write");
		const snapLeft = await query(call, "SELECT name FROM sqlite_master WHERE name LIKE 'export_snap_%' AND name != 'export_snapshots'");
		assert.deepEqual(snapLeft.map((x) => x.name), [], "snapshot tables left behind");
		const snapRowsLeft = await query(call, "SELECT run, table_name FROM export_snapshots");
		assert.deepEqual(snapRowsLeft, [], "snapshot rows left behind");
		const latestGood = await (await bucket.get("exports/latest.json")).text();
		// Page-2 failure during the big table stops the run, leaves latest untouched and cleans snapshots/partial pieces.
		const failed = await cron(call, "export", { testNowMs: fixedNow + 1000, fault: "fail:page2" });
		assert.ok(failed.status >= 500, `${failed.status} ${failed.text}`);
		assert.ok(failed.text.includes("snapshot page"), failed.text);
		assert.equal(await (await bucket.get("exports/latest.json")).text(), latestGood);
		const listed = await bucket.list();
		const manifests = listed.objects.filter((o) => o.key.startsWith("exports/") && o.key.endsWith("/manifest.json"));
		assert.equal(manifests.length, 1, "failed run must not leave a manifest");
		assert.ok(!listed.objects.some((o) => o.key.startsWith(`exports/${run + "x"}`)));
		assert.equal((await query(call, "SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'export_snap_%' AND name != 'export_snapshots'"))[0].n, 0);
		assert.equal((await query(call, "SELECT count(*) AS n FROM export_snapshots"))[0].n, 0);
		console.log(`EXPORT-2 measured: ${elapsedMs}ms, pieces=${envEntry.pieces.length}, totalObjects=${r.json.objects}, maxPieceBytes=${maxBytes}, rssDeltaMB=${((memAfter.rss - memBefore.rss) / 1048576).toFixed(1)}, heapDeltaMB=${((memAfter.heapUsed - memBefore.heapUsed) / 1048576).toFixed(1)}`);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("EXPORT-20K 20,000 messages: few calls to the object, none of them long, one moment in time", async () => {
	const { mf, call } = await start({ objectDelay: 25 });
	try {
		const bucket = await mf.getR2Bucket("FILES");
		await seedUser(call, "alice", "Alice", "alice@example.com");
		const A = await newDevice(call, "alice"), B = await newDevice(call, "alice", "B");
		const { gid } = await setupGroup(call, A, "g", [B]);
		const filled = await call("POST", "/api/_test/exec", { sql: `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 20000)
			INSERT INTO mls_envelope (recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at)
			SELECT '${B.id}', '${gid}', 'application', 1, '${A.id}', randomblob(700 + x % 600), NULL, '2026-01-01T00:00:00.000000+00:00' FROM c` });
		assert.equal(filled.status, 200, filled.text);
		const digest = async () => (await call("POST", "/api/_load/digest", { table: "mls_envelope" }, { headers: { "x-load-key": "test-load-key" } })).json.digest;
		const before = await digest();
		await call("GET", "/__object");
		const t0 = performance.now();
		let done = false;
		const exporting = call("POST", "/api/_cron", { action: "export" }, { headers: { "x-cron-key": "test-cron-key" } }).finally(() => { done = true; });
		await new Promise((r) => setTimeout(r, 700));
		const during = await call("POST", "/api/_test/exec", { sql: "DELETE FROM mls_envelope WHERE id IN (SELECT id FROM mls_envelope ORDER BY id DESC LIMIT 5)" });
		assert.equal(during.status, 200, during.text);
		assert.equal(done, false, "the write must fall in the middle of the export");
		const r = await exporting;
		const seconds = (performance.now() - t0) / 1000;
		assert.equal(r.status, 200, r.text);
		assert.ok(r.json.rows >= 20000);
		const seen = (await call("GET", "/__object")).json;
		console.log(`EXPORT-20K measured: ${seconds.toFixed(1)} s; ${Object.entries(seen).map(([op, s]) => `${op} ${s.calls} x, longest ${s.longest} ms`).join("; ")}`);
		const manifest = JSON.parse(await (await bucket.get(r.json.manifest)).text());
		const table = manifest.tables.find((t) => t.table === "mls_envelope");
		assert.equal(table.row_digest, before, "all of it is of the moment it began, by the digest that the move and the way back compare with");
		assert.notEqual(await digest(), before);
		assert.ok(seconds < 30, `${seconds} s`);
		for (const [op, s] of Object.entries(seen)) assert.ok(s.longest <= 100 * Number(process.env.VCHAT_TEST_SLOWNESS ?? 1), `${op} keeps everybody waiting for ${s.longest} ms`);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("EXPORT-NOW the operator has the nightly export made at once, and nobody else can", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		const bucket = await mf.getR2Bucket("FILES");
		const now = (action = "ask", key = "test-load-key", method = "POST") => call(method, "/api/_load/export_now", method === "POST" ? { action } : undefined, { headers: key === null ? {} : { "x-load-key": key } });
		const timer = (cron, more = {}) => call("POST", "/api/_test/scheduled", { cron, nowMs: Date.now(), ...more });
		const runs = async () => (await bucket.list({ prefix: "exports/" })).objects.filter((o) => o.key.endsWith("/manifest.json")).length;
		for (const r of [await now("ask", null), await now("ask", ""), await now("ask", "wrong"), await now("state", "wrong")]) assert.equal(r.status, 404, r.text);
		assert.equal((await now("ask", "test-load-key", "GET")).status, 405);
		assert.equal((await now()).status, 409, "not before the app is open");
		await call("POST", "/api/_test/exec", { sql: "INSERT OR REPLACE INTO meta (k, v) VALUES ('import_finalized', '1')" });
		assert.equal((await timer("* * * * *")).status, 200);
		assert.equal(await runs(), 0, "the minute timer makes none by itself");
		// Big enough that it takes a while.
		await seedUser(call, "alice", "Alice", "alice@example.com");
		const A = await newDevice(call, "alice"), B = await newDevice(call, "alice", "B");
		const { gid } = await setupGroup(call, A, "g", [B]);
		const filled = await call("POST", "/api/_test/exec", { sql: `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 60)
			INSERT INTO mls_envelope (recipient_id, group_id, kind, epoch, sender_id, data, delivery_id, created_at)
			SELECT '${B.id}', '${gid}', 'application', 1, '${A.id}', randomblob(524288), NULL, '2026-01-01T00:00:00.000000+00:00' FROM c` });
		assert.equal(filled.status, 200, filled.text);
		const asked = await now();
		assert.equal(asked.status, 202, asked.text);
		assert.deepEqual(asked.json, { ok: true, state: "asked", error: "" }, "it tells nothing else");
		const first = timer("* * * * *");
		while ((await now("state")).json.state !== "running") await new Promise((r) => setTimeout(r, 5));
		assert.equal((await now()).status, 409, "one is running");
		const night = await call("POST", "/api/_cron", { action: "export" }, { headers: { "x-cron-key": "test-cron-key" } });
		assert.equal(night.status, 409, "the night's doesn't start beside it");
		assert.equal((await now("state")).json.state, "running", "and doesn't disturb it");
		assert.equal((await first).status, 200);
		assert.equal((await now("state")).json.state, "done");
		assert.equal(await runs(), 1);
		// One that fails is told, isn't tried again by itself, and doesn't stand in the way.
		await now();
		assert.equal((await timer("* * * * *", { testFaults: { export: "fail:page2" } })).status, 500);
		assert.equal((await now("state")).json.state, "failed");
		await timer("* * * * *");
		assert.equal(await runs(), 1);
		assert.equal((await now()).status, 202);
		assert.equal((await timer("* * * * *")).status, 200);
		assert.equal((await now("state")).json.state, "done");
		assert.equal(await runs(), 2);
		// Closed: refused, and nothing is written.
		assert.equal((await loadCall(call, "/api/_load/close", {})).status, 200);
		assert.equal((await now()).status, 409);
		assert.equal((await now("state")).json.state, "done");
		assert.equal((await loadCall(call, "/api/_load/reopen", {})).status, 200);
		// One that was cut off is cleared away after 16 minutes, not before.
		const cut = (minutes) => call("POST", "/api/_test/exec", { sql: `INSERT INTO export_snapshots (run, table_name) VALUES ('${Date.now() - minutes * 60000}abcdef01', 'accounts')` });
		await cut(10);
		assert.equal((await now()).status, 409);
		await call("POST", "/api/_test/exec", { sql: "DELETE FROM export_snapshots" });
		await cut(17);
		assert.equal((await now()).status, 202);
		assert.equal((await timer("* * * * *")).status, 200);
		assert.equal(await runs(), 3);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("SCHED-1 scheduled failures report to GlitchTip, continue jobs, record last success", async () => {
	const reports = [];
	const outbound = async (request) => {
		const body = await request.text();
		reports.push({ url: request.url, headers: Object.fromEntries(request.headers), body });
		return new Response("{}", { status: 200 });
	};
	const { mf, call } = await start({ outbound, envExtra: { SENTRY_DSN: "https://pubkey@errors.example/7", SENTRY_ENVIRONMENT: "test" } });
	try {
		const now1 = 1800000000000;
		// Before the app is opened no job runs at all, so that no export of a half-loaded app reaches the backup.
		await call("POST", "/api/_test/exec", { sql: "DELETE FROM meta WHERE k = 'import_finalized'" });
		let r = await call("POST", "/api/_test/scheduled", { cron: "0 3 * * *", nowMs: now1 });
		assert.deepEqual(r.json.jobs, [], r.text);
		await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1')" });
		await call("POST", "/api/_test/exec", { sql: "ALTER TABLE release_uploads RENAME TO away" }); // cleanup needs it
		r = await call("POST", "/api/_test/scheduled", { cron: "0 3 * * *", nowMs: now1, testFaults: { prune: "fail:check" } });
		assert.equal(r.status, 500, r.text);
		assert.deepEqual(r.json.failed, ["prune", "cleanup"]);
		await call("POST", "/api/_test/exec", { sql: "ALTER TABLE away RENAME TO release_uploads" });
		assert.deepEqual(r.json.jobs.map((j) => j.job), ["prune", "cleanup", "export", "alarm"]);
		assert.equal(r.json.jobs[0].ok, false);
		assert.equal(r.json.jobs[1].ok, false);
		assert.equal(r.json.jobs[2].ok, true, r.text);
		assert.equal(r.json.jobs[3].ok, true, r.text);
		// Later jobs still ran after earlier failures.
		const bucket = await mf.getR2Bucket("FILES");
		assert.ok(await bucket.get("exports/latest.json"), "export did not run after failures");
		// Both failures were reported to GlitchTip with DSN-derived URL and job tags.
		assert.equal(reports.length, 2);
		assert.equal(reports[0].url, "https://errors.example/api/7/store/");
		assert.match(reports[0].headers["x-sentry-auth"], /sentry_key=pubkey/);
		assert.equal(reports[0].headers["content-type"], "application/json");
		const events = reports.map((x) => JSON.parse(x.body));
		assert.equal(events[0].tags.job, "prune");
		assert.equal(events[1].tags.job, "cleanup");
		assert.equal(events[0].environment, "test");
		assert.match(events[0].exception.values[0].value, /prune.*500|500.*prune/);
		assert.match(events[1].exception.values[0].value, /cleanup.*50\d|50\d.*cleanup/);
		r = await ops(call, { action: "job_status" });
		assert.equal(r.status, 200, r.text);
		let jobs = Object.fromEntries(r.json.jobs.map((j) => [j.job, j]));
		assert.equal(jobs.prune.last_success_at, null);
		assert.ok(jobs.prune.last_status >= 500, JSON.stringify(jobs.prune));
		assert.equal(jobs.prune.consecutive_failures, 1);
		assert.equal(jobs.prune.last_failure_at, isoAt(now1));
		assert.equal(jobs.cleanup.last_success_at, null);
		assert.ok(jobs.cleanup.last_status >= 500, JSON.stringify(jobs.cleanup));
		assert.equal(jobs.cleanup.last_failure_at, isoAt(now1));
		assert.equal(jobs.export.last_success_at, isoAt(now1));
		assert.equal(jobs.export.last_error, "");
		assert.equal(jobs.alarm.last_success_at, isoAt(now1));
		// A later healthy run updates per-job last success and stops reporting.
		const now2 = now1 + 60000;
		r = await call("POST", "/api/_test/scheduled", { cron: "0 3 * * *", nowMs: now2 });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json.failed, []);
		assert.equal(reports.length, 2, "successful jobs must not report");
		r = await ops(call, { action: "job_status" });
		jobs = Object.fromEntries(r.json.jobs.map((j) => [j.job, j]));
		for (const job of ["prune", "cleanup", "export", "alarm"]) {
			assert.equal(jobs[job].last_success_at, isoAt(now2), `${job} last success`);
			assert.equal(jobs[job].last_error, "");
			assert.equal(jobs[job].consecutive_failures, 0);
		}
		assert.equal(jobs.prune.last_failure_at, isoAt(now1), "failure history kept");
		const cli = read("ops/vchat-ops.mjs");
		assert.match(cli, /cmd === "jobs"/);
		assert.match(cli, /action: "job_status"/);
		const cfg = read("cloudflare.config.ts");
		assert.match(cfg, /SENTRY_DSN: bindings\.secret\(\)/);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("REL-2 immutable release uploads, idempotent complete, bad second upload keeps release, stale abort", async () => {
	const { mf, call } = await start();
	try {
		const keyH = { "x-release-key": "test-release-key" };
		const bucket = await mf.getR2Bucket("FILES");
		const shaOf = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
		// Old small endpoint: unique key, verified object matches row, bad second content refused without touching first.
		let r = await uploadRelease(call, { version: "9.0.1", version_code: 901, data: Buffer.from("first-small") });
		assert.equal(r.status, 201, r.text);
		let row = await query(call, "SELECT blob_key, sha256, size FROM releases_release WHERE version='9.0.1'");
		assert.equal(row.length, 1);
		const keySmall = row[0].blob_key;
		assert.match(keySmall, /^releases\/android\/[0-9a-f-]{36}-vchat-9\.0\.1\.apk$/);
		assert.deepEqual(Buffer.from(await (await bucket.get(keySmall)).arrayBuffer()), Buffer.from("first-small"));
		// Repeat identical upload is idempotent (same row/key, new key stays unreferenced).
		r = await uploadRelease(call, { version: "9.0.1", version_code: 902, data: Buffer.from("first-small") });
		assert.equal(r.status, 201, r.text);
		assert.equal((await query(call, "SELECT blob_key FROM releases_release WHERE version='9.0.1'"))[0].blob_key, keySmall);
		// Bad second upload with different bytes for same version must not destroy the existing release.
		r = await uploadRelease(call, { version: "9.0.1", version_code: 903, data: Buffer.from("second-small") });
		assert.equal(r.status, 409, r.text);
		row = await query(call, "SELECT blob_key, sha256, size FROM releases_release WHERE version='9.0.1'");
		assert.equal(row[0].blob_key, keySmall);
		assert.equal(row[0].sha256, shaOf(Buffer.from("first-small")));
		assert.deepEqual(Buffer.from(await (await bucket.get(keySmall)).arrayBuffer()), Buffer.from("first-small"));
		// Direct upload: two intents for one version; completing second bad upload cannot replace first.
		const bytesA = Buffer.from("good-direct-release");
		const bytesB = Buffer.from("evil-direct-release");
		const initA = await call("POST", "/api/releases/direct/init", { platform: "android", version: "9.0.2", version_code: 910, size: bytesA.length }, { headers: keyH });
		assert.equal(initA.status, 201, initA.text);
		const initB = await call("POST", "/api/releases/direct/init", { platform: "android", version: "9.0.2", version_code: 911, size: bytesB.length }, { headers: keyH });
		assert.equal(initB.status, 201, initB.text);
		assert.notEqual(initA.json.key, initB.json.key);
		assert.match(initA.json.key, /^releases\/android\/[0-9a-f-]{36}-vchat-9\.0\.2\.apk$/);
		const putPart = async (u, data) => {
			const pr = await call("PUT", `/api/releases/direct/part?key=${encodeURIComponent(u.key)}&upload_id=${encodeURIComponent(u.upload_id)}&part=1`, undefined, { raw: data, headers: { ...keyH, "content-type": "application/octet-stream" } });
			assert.equal(pr.status, 200, pr.text);
			return [{ partNumber: 1, etag: pr.json.etag }];
		};
		const partsA = await putPart(initA.json, bytesA);
		const partsB = await putPart(initB.json, bytesB);
		const completeA = { platform: "android", version: "9.0.2", version_code: 910, size: bytesA.length, upload_id: initA.json.upload_id, parts: partsA };
		r = await call("POST", "/api/releases/direct/complete", completeA, { headers: keyH });
		assert.equal(r.status, 201, r.text);
		assert.deepEqual(r.json, { version: "9.0.2", sha256: shaOf(bytesA) });
		const completeB = { platform: "android", version: "9.0.2", version_code: 911, size: bytesB.length, upload_id: initB.json.upload_id, parts: partsB };
		r = await call("POST", "/api/releases/direct/complete", completeB, { headers: keyH });
		assert.equal(r.status, 409, r.text);
		const rowDirect = await query(call, "SELECT blob_key, sha256, size FROM releases_release WHERE version='9.0.2'");
		assert.equal(rowDirect.length, 1);
		assert.equal(rowDirect[0].blob_key, initA.json.key);
		assert.equal(rowDirect[0].sha256, shaOf(bytesA));
		assert.deepEqual(Buffer.from(await (await bucket.get(initA.json.key)).arrayBuffer()), bytesA);
		assert.equal((await query(call, `SELECT status FROM release_uploads WHERE upload_id='${initB.json.upload_id}'`))[0].status, "failed");
		// Repeat complete is idempotent: same 201 answer, no R2 or row change.
		r = await call("POST", "/api/releases/direct/complete", completeA, { headers: keyH });
		assert.equal(r.status, 201, r.text);
		assert.deepEqual(r.json, { version: "9.0.2", sha256: shaOf(bytesA) });
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='9.0.2'"))[0].n, 1);
		assert.deepEqual(Buffer.from(await (await bucket.get(initA.json.key)).arrayBuffer()), bytesA);
		// A new direct init for an already released version is refused and its R2 upload aborted.
		r = await call("POST", "/api/releases/direct/init", { platform: "android", version: "9.0.2", version_code: 912, size: 4 }, { headers: keyH });
		assert.equal(r.status, 409, r.text);
		// Incomplete uploads: younger than a day stays, older than a day is aborted by scheduled cleanup.
		const baseNow = Date.now();
		const staleInit = await call("POST", "/api/releases/direct/init", { platform: "android", version: "9.0.3", version_code: 920, size: 10 }, { headers: keyH, testNowMs: baseNow });
		assert.equal(staleInit.status, 201, staleInit.text);
		const stale = staleInit.json;
		const stalePart = await call("PUT", `/api/releases/direct/part?key=${encodeURIComponent(stale.key)}&upload_id=${encodeURIComponent(stale.upload_id)}&part=1`, undefined, { raw: Buffer.alloc(1024, 3), headers: { ...keyH, "content-type": "application/octet-stream" }, testNowMs: baseNow });
		assert.equal(stalePart.status, 200, stalePart.text);
		// Make cleanup's orphan threshold happy without affecting this upload.
		const keepValues = Array.from({ length: 120 }, (_, i) => `('r2-keep-${i}',1,'${isoAt(baseNow)}',NULL)`).join(",");
		r = await call("POST", "/api/_test/exec", { sql: `INSERT INTO blobs_blob (id,size,created_at,uploader_id) VALUES ${keepValues}` });
		assert.equal(r.status, 200, r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM blobs_blob WHERE id LIKE 'r2-keep-%'"))[0].n, 120);
		for (let i = 0; i < 120; i++) await bucket.put(`blobs/r2-keep-${i}`, Buffer.from("k"));
		await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
		r = await call("POST", "/api/_test/scheduled", { cron: "0 3 * * *", nowMs: baseNow + 12 * 3600 * 1000 });
		assert.equal(r.status, 200, r.text);
		assert.equal((await query(call, `SELECT status FROM release_uploads WHERE upload_id='${stale.upload_id}'`))[0].status, "pending");
		r = await call("POST", "/api/_test/scheduled", { cron: "0 3 * * *", nowMs: baseNow + 25 * 3600 * 1000 });
		assert.equal(r.status, 200, r.text);
		assert.equal((await query(call, `SELECT status FROM release_uploads WHERE upload_id='${stale.upload_id}'`))[0].status, "aborted");
		r = await call("POST", "/api/releases/direct/part", undefined, { headers: keyH });
		r = await call("PUT", `/api/releases/direct/part?key=${encodeURIComponent(stale.key)}&upload_id=${encodeURIComponent(stale.upload_id)}&part=2`, undefined, { raw: Buffer.from("x"), headers: { ...keyH, "content-type": "application/octet-stream" }, testNowMs: baseNow + 25 * 3600 * 1000 });
		assert.equal(r.status, 410, r.text);
		r = await call("POST", "/api/releases/direct/complete", { platform: "android", version: "9.0.3", version_code: 920, size: 10, upload_id: stale.upload_id, parts: [{ partNumber: 1, etag: stalePart.json.etag }] }, { headers: keyH, testNowMs: baseNow + 25 * 3600 * 1000 });
		assert.equal(r.status, 410, r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='9.0.3'"))[0].n, 0);
		// Aborted multipart upload no longer accepts parts in R2.
		let r2Aborted = false;
		try {
			const up = bucket.resumeMultipartUpload(stale.key, stale.upload_id);
			await up.uploadPart(2, Buffer.from("x"));
		} catch { r2Aborted = true; }
		assert.ok(r2Aborted, "R2 multipart upload should be aborted");
		// Unknown upload id is rejected.
		r = await call("POST", "/api/releases/direct/complete", { platform: "android", version: "9.0.4", version_code: 930, size: 1, upload_id: "nope", parts: [{ partNumber: 1, etag: "x" }] }, { headers: keyH });
		assert.equal(r.status, 404, r.text);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FILE-1 signed photo PUT only creates absent key; identical repeat 200; existing bytes never overwritten", async () => {
	const { mf, call } = await start();
	try {
		await seedUser(call, "alice");
		const A = await newDevice(call, "alice");
		const bucket = await mf.getR2Bucket("FILES");
		const want = Buffer.from("original-photo-bytes");
		let r = await call("POST", "/api/blobs", { size: want.length }, { token: A.token });
		assert.equal(r.status, 201, r.text);
		const id = r.json.id;
		const putUrl = r.json.put_url;
		let res = await mf.dispatchFetch(putUrl, { method: "PUT", body: want });
		assert.equal(res.status, 200, await res.text());
		const key = `blobs/${id}`;
		const first = await bucket.get(key);
		assert.deepEqual(Buffer.from(await first.arrayBuffer()), want);
		const firstUploaded = first.uploaded?.getTime?.() ?? first.uploaded;
		await new Promise((resolve) => setTimeout(resolve, 15));
		// Identical repeat still answers 200 without overwriting the object.
		res = await mf.dispatchFetch(putUrl, { method: "PUT", body: want });
		assert.equal(res.status, 200, await res.text());
		const repeat = await bucket.get(key);
		assert.deepEqual(Buffer.from(await repeat.arrayBuffer()), want);
		const repeatUploaded = repeat.uploaded?.getTime?.() ?? repeat.uploaded;
		assert.equal(repeatUploaded, firstUploaded, "identical repeat must not rewrite R2 object");
		// Different bytes of the same length are refused and existing bytes stay intact.
		res = await mf.dispatchFetch(putUrl, { method: "PUT", body: Buffer.from("tampered-photo-bytes") });
		assert.equal(res.status, 409, await res.text());
		const after = await bucket.get(key);
		assert.deepEqual(Buffer.from(await after.arrayBuffer()), want);
		const getUrl = (await call("GET", `/api/blobs/${id}`, undefined, { token: A.token })).json.get_url;
		res = await mf.dispatchFetch(getUrl);
		assert.equal(res.status, 200);
		assert.deepEqual(Buffer.from(await res.arrayBuffer()), want);
		// Concurrent different PUTs: one wins, the other gets 409; stored bytes are the winner's.
		r = await call("POST", "/api/blobs", { size: 12 }, { token: A.token });
		const raceId = r.json.id;
		const a = Buffer.from("aaaaaaaaaaaa");
		const b = Buffer.from("bbbbbbbbbbbb");
		const [ra, rb] = await Promise.all([
			mf.dispatchFetch(r.json.put_url, { method: "PUT", body: a }),
			mf.dispatchFetch(r.json.put_url, { method: "PUT", body: b }),
		]);
		const statuses = [ra.status, rb.status].sort((x, y) => x - y);
		assert.deepEqual(statuses, [200, 409]);
		const stored = Buffer.from(await (await bucket.get(`blobs/${raceId}`)).arrayBuffer());
		assert.ok(stored.equals(a) || stored.equals(b), "stored bytes must be one complete winner");
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("FINAL-1 closed 503 with Retry-After until finalized, health/load still work", async () => {
	const { mf, call } = await start({ unfinalized: true });
	try {
		let r = await call("GET", "/healthz");
		assert.equal(r.status, 200);
		assert.equal(r.text, "ok");
		r = await mf.dispatchFetch("http://chat.crowder.cloud/healthz");
		assert.equal(r.status, 200);
		assert.equal(await r.text(), "ok");
		// Load status and load routes are reachable while closed.
		r = await loadCall(call, "/api/_load/status", {});
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { finalized: false, closed: false });
		r = await call("POST", "/api/_load/verify", {}, { headers: { "x-load-key": "test-load-key" } });
		assert.equal(r.status, 409, r.text);
		// Internal test/ops tooling is not a public page.
		r = await call("POST", "/api/_test/query", { sql: "SELECT 1 AS x" });
		assert.equal(r.status, 200, r.text);
		const closed = [
			["GET", "/api/me"],
			["GET", "/api/sync"],
			["POST", "/api/login/start", {}],
			["POST", "/api/login/poll", { device_code: "x" }],
			["POST", "/api/blobs", { size: 1 }],
			["POST", "/api/groups", {}],
			["GET", "/api/events"],
			["POST", "/api/releases", {}],
			["POST", "/api/releases/direct/init", { platform: "android", version: "1.0.0", version_code: 1, size: 1 }],
			["GET", "/files/not-a-token"],
			["GET", "/"],
			["GET", "/login/"],
			["GET", "/link"],
			["GET", "/app"],
			["GET", "/dl/tok/"],
			["GET", "/static/missing.js"],
		];
		for (const [method, path, body] of closed) {
			r = await call(method, path, body);
			assert.equal(r.status, 503, `${method} ${path}: ${r.status} ${r.text}`);
			assert.equal(r.headers.get("retry-after"), "60", `${method} ${path} retry-after`);
			assert.equal(r.headers.get("cache-control"), "no-store");
			assert.equal(r.json?.error, "loading");
		}
		// Both production web hosts refuse pages while closed.
		for (const host of ["http://chat.crowder.cloud", "http://chat.crowdersoup.com"]) {
			r = await mf.dispatchFetch(host + "/");
			assert.equal(r.status, 503);
			assert.equal(r.headers.get("retry-after"), "60");
			r = await mf.dispatchFetch(host + "/_app/immutable/entry/app.js");
			assert.equal(r.status, 503);
			assert.equal(r.headers.get("retry-after"), "60");
		}
		// Finalize then public pages/APIs answer normally.
		r = await call("POST", "/api/_test/exec", { sql: "INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v" });
		assert.equal(r.status, 200, r.text);
		r = await loadCall(call, "/api/_load/status", {});
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { finalized: true, closed: false });
		r = await call("GET", "/api/me");
		assert.equal(r.status, 401, r.text);
		r = await call("GET", "/");
		assert.equal(r.status, 200, r.text);
		r = await call("GET", "/login/");
		assert.equal(r.status, 200, r.text);
		r = await call("GET", "/files/not-a-token");
		assert.equal(r.status, 404, r.text);
		r = await call("GET", "/api/events");
		assert.equal(r.status, 401, r.text);
		r = await mf.dispatchFetch("http://chat.crowder.cloud/");
		assert.equal(r.status, 200);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("SCHEMA-1 numbered schema migrations run once and restore v1 objects on restart", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vchat-schema-"));
	try {
		let s = await start({ persist: dir });
		let q = await query(s.call, "SELECT v FROM meta WHERE k='schema'");
		assert.equal(q[0].v, "5");
		for (const t of ["job_state", "release_uploads", "export_snapshots", "expired_blobs"]) {
			assert.equal((await s.call("POST", "/api/_test/direct", { sql: `DROP TABLE ${t}` })).status, 200);
		}
		await s.call("POST", "/api/_test/exec", { sql: "UPDATE meta SET v='1' WHERE k='schema'" });
		await s.mf.dispose();
		s = await start({ persist: dir });
		q = await query(s.call, "SELECT v FROM meta WHERE k='schema'");
		assert.equal(q[0].v, "5");
		const names = await query(s.call, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('export_snapshots','job_state','release_uploads','expired_blobs') ORDER BY name");
		assert.deepEqual(names.map((x) => x.name), ["expired_blobs", "export_snapshots", "job_state", "release_uploads"]);
		await s.mf.dispose();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
section("EXPORT-FMT check_export.py passes nightly export; export changes nothing outside exports/", async () => {
	const { mf, call } = await start();
	try {
		const bucket = await mf.getR2Bucket("FILES");
		const sentinels = {
			"blobs/sentinel-blob": Buffer.from("sentinel photo bytes"),
			"releases/android/sentinel.apk": Buffer.from("sentinel release bytes"),
			"other/keep-me": Buffer.from("untouched other prefix"),
			"misc/nested/keep": Buffer.from("nested"),
		};
		for (const [k, v] of Object.entries(sentinels)) await bucket.put(k, v);
		const snapshotOutside = async () => {
			const listed = await bucket.list();
			const out = {};
			for (const o of listed.objects) {
				if (o.key.startsWith("exports/")) continue;
				const obj = await bucket.get(o.key);
				out[o.key] = { size: o.size, etag: o.etag ?? o.httpEtag, bytes: Buffer.from(await obj.arrayBuffer()).toString("base64") };
			}
			return out;
		};
		const before = await snapshotOutside();
		assert.deepEqual(Object.keys(before).sort(), Object.keys(sentinels).sort());
		const ex = await cron(call, "export", { testNowMs: 1800000000000 });
		assert.equal(ex.status, 200, ex.text);
		assert.deepEqual(await snapshotOutside(), before, "successful export must not delete/rewrite/create non-export keys");
		const failed = await cron(call, "export", { testNowMs: 1800000000001, fault: "fail:mid" });
		assert.ok(failed.status >= 500, `${failed.status} ${failed.text}`);
		assert.deepEqual(await snapshotOutside(), before, "failed export must not delete/rewrite/create non-export keys");
		// Validate the nightly export with the shared checker from common/backup/FORMAT.md.
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vchat-export-check-"));
		try {
			const listed = await bucket.list();
			for (const o of listed.objects) {
				if (!o.key.startsWith("exports/")) continue;
				const obj = await bucket.get(o.key);
				const p = path.join(tmpRoot, ...o.key.split("/"));
				fs.mkdirSync(path.dirname(p), { recursive: true });
				fs.writeFileSync(p, Buffer.from(await obj.arrayBuffer()));
			}
			const script = path.join(root, "dev", "check_export.py");
			const chk = spawnSync("python3", [script, tmpRoot, "--prefix", "exports/", "--app", "vchat"], { encoding: "utf8" });
			assert.equal(chk.status, 0, `${chk.stdout}\n${chk.stderr}`);
			assert.match(chk.stdout, /export ok:/);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
section("SEC-1 every test route 404 with TEST_MODE unset even when TEST_KEY is set", async () => {
	for (const mode of [undefined, "0", ""]) {
		const envExtra = { TEST_KEY: "production-should-not-enable-tests", TEST_MODE: mode };
		const { mf, call } = await start({ unfinalized: true, envExtra });
		try {
			const routes = [
				["/api/_test/seed-account", { username: "x" }],
				["/api/_test/approve-login", { user_code: "AAAA-AAAA", username: "x" }],
				["/api/_test/query", { sql: "SELECT 1 AS x" }],
				["/api/_test/seed-seq", { table: "mls_envelope", seq: 5 }],
				["/api/_test/exec", { sql: "CREATE TABLE should_not_exist (x INTEGER)" }],
				["/api/_test/direct", { sql: "PRAGMA foreign_keys=OFF" }],
				["/api/_test/create-device", { username: "x", token: "vct_x" }],
				["/api/_test/scheduled", { cron: "* * * * *" }],
				["/api/_test/unknown", {}],
			];
			for (const [path, body] of routes) {
				const r = await call("POST", path, body, { headers: { "x-test-key": "production-should-not-enable-tests" } });
				assert.equal(r.status, 404, `TEST_MODE=${String(mode)} ${path}: ${r.status} ${r.text}`);
			}
		} finally { await mf.dispose(); }
	}
});

// ---------------------------------------------------------------------------
section("CLOSE-1 close returns 503, stops scheduled jobs/alarms and does not dispatch push", async () => {
	const { mf, call } = await start();
	try {
		let r = await call("GET", "/api/me");
		assert.equal(r.status, 401);
		await call("POST", "/api/_test/exec", { sql: "INSERT INTO work_outbox (kind, payload, created_at, due_at_ms, attempts, done_at, last_error) VALUES ('wake', '[]', '2026-12-26T00:00:00.000000+00:00', 0, 0, NULL, '')" });
		r = await call("POST", "/api/_load/close", {}, { headers: { "x-load-key": "test-load-key" } });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json, { closed: true });
		r = await call("GET", "/api/me");
		assert.equal(r.status, 503, r.text);
		assert.equal(r.headers.get("retry-after"), "60");
		assert.equal(r.json.error, "closed");
		r = await call("POST", "/api/_load/status", {}, { headers: { "x-load-key": "test-load-key" } });
		assert.deepEqual(r.json, { finalized: true, closed: true });
		// All cron job routes refuse while closed; scheduled runs no jobs.
		for (const action of ["prune", "cleanup", "export", "alarm", "dispatch"]) {
			r = await call("POST", "/api/_cron", { action }, { headers: { "x-cron-key": "test-cron-key" } });
			assert.equal(r.status, 503, `${action}: ${r.status} ${r.text}`);
		}
		r = await call("POST", "/api/_test/scheduled", { cron: "0 3 * * *", nowMs: 1800000000000 });
		assert.equal(r.status, 200, r.text);
		assert.deepEqual(r.json.jobs, []);
		assert.equal((await query(call, "SELECT count(*) AS n FROM job_state"))[0].n, 0);
		// A pending wake row is not dispatched and no alarm is armed while closed.
		r = await call("POST", "/api/_cron", { action: "alarm" }, { headers: { "x-cron-key": "test-cron-key" } });
		assert.equal(r.status, 503);
		assert.equal((await query(call, "SELECT count(*) AS n FROM work_outbox WHERE done_at IS NULL"))[0].n, 1);
		// close is idempotent
		r = await call("POST", "/api/_load/close", {}, { headers: { "x-load-key": "test-load-key" } });
		assert.equal(r.status, 200);
	} finally { await mf.dispose(); }
});


// ---------------------------------------------------------------------------
section("CLOSE-GUARD flag inside the object: held writes, 20-writer load, retries, methods/ops lists", async () => {
	// Static check: every Store service method is either gated by Core_service_closed or the
	// single bootstrap method (init). An added method with neither fails this test.
	const storeSrc = read("app/chat_store.blood");
	const svc = storeSrc.slice(storeSrc.indexOf("pub service Store {"), storeSrc.indexOf("pub layer Store.Live"));
	const methods = [...svc.matchAll(/fn\s+(\w+)\s*\(\s*o:\s*artery\.Durable/g)].map((m) => m[1]);
	const expectedMethods = ["init", "arm", "alarm", "run_due", "run_due_at", "run_alarm", "test_direct", "live_flush", "on_connect", "on_message", "on_close", "write"];
	assert.deepEqual([...methods].sort(), [...expectedMethods].sort(), "new Store method must be gated (or added to the explicit list in this test)");
	const layer = storeSrc.slice(storeSrc.indexOf("pub layer Store.Live"));
	for (const name of methods) {
		if (name === "init") continue;
		const start = layer.indexOf(`fn ${name}(o: artery.Durable`);
		assert.ok(start >= 0, `implementation for ${name} missing`);
		const rest = layer.slice(start + 1);
		const cut = rest.indexOf("\n    fn ");
		const endBrace = rest.indexOf("\n}");
		const body = rest.slice(0, Math.min(...[cut, endBrace].filter((x) => x >= 0)));
		assert.ok(body.includes("Core_service_closed"), `${name} is neither gated by Core_service_closed nor on the explicit exception list`);
	}
	const opsSrc = read("app/chat_ops_store.blood");
	const allowBlock = opsSrc.slice(opsSrc.indexOf("pub fn Core_closed_allowed"), opsSrc.indexOf("pub fn Ops_service_close"));
	const allowed = [...allowBlock.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]).sort();
	const expectedAllowed = [
		"load_digest", "load_finalize", "load_link_email", "load_read_verify", "load_step",
		"ops_export_begin", "ops_export_drop", "ops_export_sequences",
		"ops_export_now", // tells how the last export went; refuses to start one while closed (EXPORT-NOW)
		"ops_read_import_status", "ops_read_r2_refs", "ops_read_rows",
		"ops_read_snapshot_page", "ops_service_close", "ops_service_reopen",
	].sort();
	assert.deepEqual(allowed, expectedAllowed, "the closed exception list changed; classify the new operation");
	// Every operation dispatched in Store.write is either on that list or passes the default-deny
	// guard at the top of Store.write. A new method outside Store.write is caught above.

	const { mf, call } = await start();
	try {
		const bucket = await mf.getR2Bucket("FILES");
		await seedUser(call, "alice"); await seedUser(call, "bob");
		const A = await newDevice(call, "alice"); const B = await newDevice(call, "bob");
		const { gid } = await setupGroup(call, A, "guard-g", [B]);
		const tables = (await query(call, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")).map((r) => r.name)
			.filter((name) => name === "sqlite_sequence" || (!name.startsWith("sqlite_") && !name.startsWith("_cf_") && !name.startsWith("d1_")));
		if (!tables.includes("sqlite_sequence")) tables.push("sqlite_sequence");
		async function snapDb() {
			const out = {};
			for (const t of tables) {
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) continue;
				const rows = await query(call, `SELECT * FROM "${t}"`);
				out[t] = rows.map((r) => JSON.stringify(r)).sort();
			}
			return JSON.stringify(out);
		}
		async function closeNow() {
			const r = await loadCall(call, "/api/_load/close", {});
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.closed, true);
		}
		async function reopenNow() {
			const r = await loadCall(call, "/api/_load/reopen", {});
			assert.equal(r.status, 200, r.text);
			assert.equal(r.json.closed, false);
		}
		async function arm(pattern, all = false) {
			const r = await call("POST", "/api/_test/hold", { pattern, all });
			assert.equal(r.status, 200, r.text);
		}
		async function holdArrived(n = 1, timeout = 15000) {
			const end = Date.now() + timeout;
			while (Date.now() < end) {
				const r = await call("GET", "/api/_test/hold");
				if (r.status === 200 && r.json.arrived >= n) return;
				await new Promise((done) => setTimeout(done, 20));
			}
			throw new Error(`hold did not reach ${n} arrivals`);
		}
		async function releaseHold() {
			const r = await call("POST", "/api/_test/hold/release", {});
			assert.equal(r.status, 200, r.text);
		}
		function closed503(r, label) {
			assert.equal(r.status, 503, `${label}: ${r.status} ${r.text}`);
			assert.equal(r.headers.get("retry-after"), "60", `${label}: Retry-After ${r.headers.get("retry-after")}`);
			assert.equal(r.json?.error, "closed", `${label}: ${r.text}`);
		}

		// 1. Normal save: send a group message; held after the Worker check, then closed.
		await arm("^POST /api/groups/messages$");
		const p1 = message(call, A.token, gid, 1, "held-save", "held-save-1");
		await holdArrived();
		await closeNow();
		const frozen1 = await snapDb();
		await releaseHold();
		const r1 = await p1;
		closed503(r1, "held message");
		assert.equal(await snapDb(), frozen1, "held message changed state after close");
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_delivery WHERE group_id='${gid}' AND message_id='held-save-1'`))[0].n, 0);
		await reopenNow();
		const r1r = await message(call, A.token, gid, 1, "held-save", "held-save-1");
		assert.equal(r1r.status, 200, r1r.text);
		assert.equal((await query(call, `SELECT count(*) AS n FROM mls_delivery WHERE group_id='${gid}' AND message_id='held-save-1'`))[0].n, 1);

		// 2. Token/sign-in write: login poll creates the device and token.
		const st = await loginStart(call, { platform: "android", name: "Held Sign In" });
		const ap = await call("POST", "/api/_test/approve-login", { user_code: st.json.user_code, username: "alice" });
		assert.equal(ap.status, 200, ap.text);
		const devicesBefore = (await query(call, "SELECT count(*) AS n FROM devices_device"))[0].n;
		await arm("^POST /api/login/poll$");
		const p2 = call("POST", "/api/login/poll", { device_code: st.json.device_code });
		await holdArrived();
		await closeNow();
		const frozen2 = await snapDb();
		await releaseHold();
		const r2 = await p2;
		closed503(r2, "held login poll");
		assert.equal(await snapDb(), frozen2, "held login poll changed state after close");
		assert.equal((await query(call, "SELECT count(*) AS n FROM devices_device"))[0].n, devicesBefore);
		await reopenNow();
		const r2r = await call("POST", "/api/login/poll", { device_code: st.json.device_code });
		assert.equal(r2r.status, 200, r2r.text);
		assert.equal(r2r.json.status, "approved");
		assert.equal((await query(call, "SELECT count(*) AS n FROM devices_device"))[0].n, devicesBefore + 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM devices_device WHERE token_hash='${sha(r2r.json.token)}'`))[0].n, 1);

		// 3. Upload finish / media metadata: release APK upload held after check; no R2 object/row.
		await arm("^POST /api/releases$");
		const p3 = uploadRelease(call, { version: "9.9.9", version_code: 999, platform: "android", apk: true });
		await holdArrived();
		await closeNow();
		const frozen3 = await snapDb();
		await releaseHold();
		const r3 = await p3;
		closed503(r3, "held release upload");
		assert.equal(await snapDb(), frozen3, "held release upload changed state after close");
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='9.9.9'"))[0].n, 0);
		assert.equal((await bucket.list()).objects.filter((o) => o.key.startsWith("releases/android/") && o.key.endsWith("vchat-9.9.9.apk")).length, 0);
		await reopenNow();
		const r3r = await uploadRelease(call, { version: "9.9.9", version_code: 999, platform: "android", apk: true });
		assert.equal(r3r.status, 201, r3r.text);
		assert.equal((await query(call, "SELECT count(*) AS n FROM releases_release WHERE version='9.9.9'"))[0].n, 1);

		// 4. Media file PUT to a signed URL: media guard in the object refuses after close; no R2 object.
		const bl = await call("POST", "/api/blobs", { size: 10 }, { token: A.token });
		assert.equal(bl.status, 201, bl.text);
		const blobId = bl.json.id;
		const putPath = (() => { const u = new URL(bl.json.put_url); return u.pathname + u.search; })();
		await arm("^PUT /files/");
		const p4 = call("PUT", putPath, undefined, { raw: Buffer.alloc(10, 7), headers: { "content-type": "application/octet-stream" } });
		await holdArrived();
		await closeNow();
		const frozen4 = await snapDb();
		await releaseHold();
		const r4 = await p4;
		closed503(r4, "held blob put");
		assert.equal(await snapDb(), frozen4, "held blob put changed state after close");
		assert.ok(!(await bucket.get(`blobs/${blobId}`)));
		await reopenNow();
		const r4r = await call("PUT", putPath, undefined, { raw: Buffer.alloc(10, 7), headers: { "content-type": "application/octet-stream" } });
		assert.equal(r4r.status, 200, r4r.text);
		assert.ok(await bucket.get(`blobs/${blobId}`));

		// 5. Media metadata (blob_create) itself is gated inside the object too.
		await arm("^POST /api/blobs$");
		const p5 = call("POST", "/api/blobs", { size: 5 }, { token: A.token });
		await holdArrived();
		await closeNow();
		const frozen5 = await snapDb();
		await releaseHold();
		const r5 = await p5;
		closed503(r5, "held blob_create");
		assert.equal(await snapDb(), frozen5, "held blob_create changed state after close");
		assert.equal((await query(call, `SELECT count(*) AS n FROM blobs_blob WHERE id='${blobId}'`))[0].n, 1, "no extra blob row");
		await reopenNow();
		const r5r = await call("POST", "/api/blobs", { size: 5 }, { token: A.token });
		assert.equal(r5r.status, 201, r5r.text);

		// 6. Push claiming: notices/claim marks claimed_at; held then closed -> no claim.
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO push_notice (device_id, title, body, created_at, claimed_at) VALUES ('${A.id}','t','b','2026-01-01T00:00:00.000000+00:00',NULL)` });
		await arm("^POST /api/notices/claim$");
		const p6 = call("POST", "/api/notices/claim", {}, { token: A.token });
		await holdArrived();
		await closeNow();
		const frozen6 = await snapDb();
		await releaseHold();
		const r6 = await p6;
		closed503(r6, "held notices claim");
		assert.equal(await snapDb(), frozen6, "held notices claim changed state after close");
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_notice WHERE claimed_at IS NOT NULL"))[0].n, 0);
		await reopenNow();
		const r6r = await call("POST", "/api/notices/claim", {}, { token: A.token });
		assert.equal(r6r.status, 200, r6r.text);
		assert.equal(r6r.json.notices.length, 1);
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_notice WHERE claimed_at IS NOT NULL"))[0].n, 1);

		// 6b. Sockets: an SSE events request held after the Worker check is refused inside the object.
		await arm("^GET /api/events$");
		const pS = call("GET", "/api/events", undefined, { headers: { authorization: `Bearer ${A.token}`, accept: "text/event-stream" } });
		await holdArrived();
		await closeNow();
		const frozenS = await snapDb();
		await releaseHold();
		const rS = await pS;
		closed503(rS, "held events socket");
		assert.equal(await snapDb(), frozenS, "held events socket changed state after close");
		await reopenNow();

		// 7. Scheduled job (alarm): held after the scheduled state check, close, release -> fails, no writes.
		await call("POST", "/api/_test/exec", { sql: `INSERT INTO push_timers (device_id, due_at_ms, kind, created_at, done_at) VALUES ('${B.id}', 0, 'test_notice', '2026-01-01T00:00:00.000000+00:00', NULL)` });
		await arm("^POST /api/_cron$");
		const p7 = call("POST", "/api/_test/scheduled", { nowMs: Date.now() });
		await holdArrived();
		await closeNow();
		const frozen7 = await snapDb();
		await releaseHold();
		const r7 = await p7;
		assert.equal(r7.status, 500, `held scheduled job should fail: ${r7.status} ${r7.text}`);
		assert.ok((r7.json?.failed ?? []).includes("alarm"), r7.text);
		assert.equal(await snapDb(), frozen7, "held scheduled job changed state after close");
		assert.equal((await query(call, "SELECT count(*) AS n FROM push_timers WHERE done_at IS NOT NULL"))[0].n, 0);
		await reopenNow();
		const r7r = await call("POST", "/api/_test/scheduled", { nowMs: Date.now() });
		assert.equal(r7r.status, 200, r7r.text);
		assert.equal((await query(call, `SELECT count(*) AS n FROM push_notice WHERE device_id='${B.id}'`))[0].n, 1);
		assert.equal((await query(call, `SELECT count(*) AS n FROM push_timers WHERE device_id='${B.id}'`))[0].n, 0);

		// 8. Close under load: 20 writers completed a first wave; second 20 are held in flight.
		const N = 20;
		const first = await Promise.all(Array.from({ length: N }, (_, i) => message(call, A.token, gid, 1, `load-a-${i}`, `load-guard-a-${i}`)));
		assert.ok(first.every((r) => r.status === 200), first.map((r) => `${r.status} ${r.text}`).join("; "));
		await arm("^POST /api/groups/messages$", true);
		const secondP = Array.from({ length: N }, (_, i) => message(call, A.token, gid, 1, `load-b-${i}`, `load-guard-b-${i}`));
		await holdArrived(N, 20000);
		await closeNow();
		const frozen8 = await snapDb();
		await releaseHold();
		const second = await Promise.all(secondP);
		for (const r of second) closed503(r, "blocked load writer");
		assert.equal(await snapDb(), frozen8, "state changed after close under load");
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_delivery WHERE message_id LIKE 'load-guard-a-%'"))[0].n, N);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_delivery WHERE message_id LIKE 'load-guard-b-%'"))[0].n, 0);
		await reopenNow();
		const retries = await Promise.all(Array.from({ length: N }, (_, i) => message(call, A.token, gid, 1, `load-b-${i}`, `load-guard-b-${i}`)));
		assert.ok(retries.every((r) => r.status === 200), retries.map((r) => `${r.status} ${r.text}`).join("; "));
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_delivery WHERE message_id LIKE 'load-guard-a-%'"))[0].n, N);
		assert.equal((await query(call, "SELECT count(*) AS n FROM mls_delivery WHERE message_id LIKE 'load-guard-b-%'"))[0].n, N);
		assert.equal((await query(call, "SELECT COUNT(*) AS n FROM (SELECT message_id FROM mls_delivery WHERE message_id LIKE 'load-guard-%' GROUP BY group_id, message_id HAVING COUNT(*) != 1)"))[0].n, 0);
	} finally { await mf.dispose(); }
});

// ---------------------------------------------------------------------------
build();
let failed = 0;
for (const [name, fn] of sections) {
	if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
	const t = performance.now();
	try {
		await fn();
		console.log(`PASS ${name} (${Math.round(performance.now() - t)} ms)`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${name}: ${e?.stack ?? e}`);
	}
}
console.log(`\n${sections.length - failed} passed, ${failed} failed, ${sections.length} sections`);
process.exit(failed ? 1 : 0);
