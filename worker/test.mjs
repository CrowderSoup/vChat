import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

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

async function start({ persist } = {}) {
	const rootJs = read("worker.js").replace("./build/worker.js", "./generated.js");
	const opts = {
		workers: [{
			config: {
				name: "vchat",
				compatibilityDate: "2026-12-22",
				env: {
					WEB_ORIGIN: { type: "text", value: "http://localhost:5175" },
					TEST_MODE: { type: "text", value: "1" },
				},
				exports: { Store: { type: "durable-object", storage: "sqlite" } },
				manifest: {
					mainModule: "worker.js",
					modules: {
						"worker.js": { type: "esm", contents: rootJs },
						"edge/retry.mjs": { type: "esm", contents: read("edge/retry.mjs") },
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
		if (body !== undefined) {
			headers["content-type"] = headers["content-type"] ?? "application/json";
		}
		if (o.token) headers.authorization = `Bearer ${o.token}`;
		if (o.testNow !== undefined) headers["x-vchat-test-now"] = String(o.testNow);
		if (o.testNowMs !== undefined) headers["x-vchat-test-now-ms"] = String(o.testNowMs);
		if (o.requestId) headers["x-vchat-test-request-id"] = o.requestId;
		if (o.drop) headers["x-vchat-test-drop"] = o.drop;
		if (o.fault) headers["x-vchat-test-fault"] = o.fault;
		const payload = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
		const res = await mf.dispatchFetch("http://vchat" + url, { method, headers, body: payload });
		const text = await res.text();
		let json = null;
		try { json = JSON.parse(text); } catch {}
		return { status: res.status, text, json, headers: res.headers };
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
			await call("GET", "/api/events", undefined, { token: A.token }),
			await call("POST", "/api/_test/query", { sql: "SELECT 1 AS one" }),
		];
		for (const r of reads) assert.equal(r.status, 200, `${r.status} ${r.text}`);
		const userRead = await call("GET", "/api/users/alice", undefined, { token: A.token });
		assert.ok(userRead.status === 200 || userRead.status === 404);
		const afterIds = (await query(call, "SELECT id FROM receipts ORDER BY id")).map((r) => r.id);
		assert.deepEqual(afterIds, beforeIds, "a read wrote a receipt");
		// Same request id only answers the same operation (and keeps per-op receipts).
		const sent = await message(call, A.token, gid, 1, "scope", "fix2-scope", { requestId: "same-request-id" });
		assert.equal(sent.status, 200, sent.text);
		assert.deepEqual(sent.json, { status: "sent" });
		const typed = await call("POST", "/api/typing", { group_id: gid }, { token: A.token, requestId: "same-request-id" });
		assert.equal(typed.status, 200, typed.text);
		assert.deepEqual(typed.json, { status: "ok" });
		const sentAgain = await message(call, A.token, gid, 1, "scope", "fix2-scope", { requestId: "same-request-id" });
		assert.deepEqual(sentAgain.json, { status: "sent" });
		const readAgain = await sync(call, A.token, 0, { requestId: "same-request-id" });
		assert.equal(readAgain.status, 200);
		assert.ok(Array.isArray(readAgain.json.envelopes));
		const rows = await query(call, "SELECT id, op, answer FROM receipts WHERE id='same-request-id' ORDER BY op");
		assert.deepEqual(rows.map((r) => r.op).sort(), ["message", "typing"]);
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
