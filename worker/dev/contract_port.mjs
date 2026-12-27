// Run a subset of the real vchat CLI contract against the Worker (through a local HTTP proxy).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const CLI = process.env.VCHAT_CLI ?? path.resolve(root, "..", "core", "target", "debug", "vchat");
const b64 = (x) => Buffer.from(x).toString("base64");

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
					"worker.js": { type: "esm", contents: read("worker.js").replace("./build/worker.js", "./generated.js") },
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
const proxy = http.createServer(async (req, res) => {
	try {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const buf = Buffer.concat(chunks);
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (v === undefined) continue;
			headers.set(k, Array.isArray(v) ? v.join(", ") : v);
		}
		const r = await mf.dispatchFetch(`http://127.0.0.1:${port}${req.url}`, {
			method: req.method, headers,
			body: ["GET", "HEAD"].includes(req.method) ? undefined : buf,
			redirect: "manual",
		});
		res.statusCode = r.status;
		for (const [k, v] of r.headers) {
			const lk = k.toLowerCase();
			if (["set-cookie", "transfer-encoding", "content-length", "connection", "content-encoding"].includes(lk)) continue;
			res.setHeader(k, v);
		}
		const cookies = r.headers.getSetCookie?.() ?? [];
		if (cookies.length) res.setHeader("set-cookie", cookies);
		const out = Buffer.from(await r.arrayBuffer());
		res.end(out);
	} catch (e) {
		res.statusCode = 500;
		res.end(String(e?.stack ?? e));
	}
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const port = proxy.address().port;
const base = `http://127.0.0.1:${port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vchat-contract-port-"));

async function post(pathname, body) {
	const r = await fetch(base + pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	return { status: r.status, json: await r.json().catch(() => null), text: await r.text() };
}
async function seedAccount(username, first, email = "") {
	const r = await fetch(base + "/api/_test/seed-account", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, first_name: first, email }) });
	assert.equal(r.status, 200, await r.text());
}
async function newDevice(username, token) {
	const r = await fetch(base + "/api/_test/create-device", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, name: "CLI", platform: "cli", token }) });
	assert.equal(r.status, 200, await r.text());
	return r.json;
}
function cli(token, state, ...args) {
	return new Promise((resolve) => {
		const child = spawn(CLI, ["--state", state, ...args], {
			env: { ...process.env, VCHAT_SERVER: base, VCHAT_TOKEN: token },
		});
		let stdout = "", stderr = "";
		child.stdout.on("data", (d) => stdout += d);
		child.stderr.on("data", (d) => stderr += d);
		child.on("close", (code) => {
			let lines = [];
			try { lines = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch {}
			resolve({ code, stdout, stderr, lines });
		});
	});
}
const results = [];
async function scenario(name, fn) {
	const dir = fs.mkdtempSync(path.join(tmp, "s-"));
	try { await fn(dir); results.push(["PASS", name]); console.log("PASS", name); }
	catch (e) { results.push(["FAIL", name]); console.error("FAIL", name, e?.stack ?? e); }
}

await seedAccount("aaron", "Aaron");
await seedAccount("AveryQuinn", "Avery");
await seedAccount("Dad", "Dad");
const ta = "vct_contract_aaron", tz = "vct_contract_avery";
await newDevice("aaron", ta);
await newDevice("AveryQuinn", tz);

async function pair() {
	const da = path.join(tmp, "a-" + Math.random().toString(36).slice(2));
	const dz = path.join(tmp, "z-" + Math.random().toString(36).slice(2));
	await new Promise((r) => setTimeout(r, 2));
	// fresh device rows/tokens per scenario to isolate state
	const tokenA = "vct_a_" + Math.random().toString(36).slice(2);
	const tokenZ = "vct_z_" + Math.random().toString(36).slice(2);
	await newDevice("aaron", tokenA);
	await newDevice("AveryQuinn", tokenZ);
	const a = { token: tokenA, state: da, run: (...args) => cli(tokenA, da, ...args) };
	const z = { token: tokenZ, state: dz, run: (...args) => cli(tokenZ, dz, ...args) };
	console.log("whoami", (await a.run("whoami")).code, (await z.run("whoami")).code);
	return { a, z };
}

await scenario("dm, send, sync, epoch", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", "AveryQuinn");
	assert.equal(r.code, 0, r.stderr);
	const chat = r.lines[0];
	assert.equal(chat.peer_handle, "AveryQuinn");
	r = await a.run("send", "@AveryQuinn", "milk + eggs? CANARY-1");
	assert.equal(r.code, 0, r.stderr);
	console.log("send line", r.lines[0]);
	r = await z.run("sync");
	assert.equal(r.code, 0, r.stderr);
	console.log("z sync", JSON.stringify(r.lines).slice(0, 500));
	r = await a.run("epoch", "@AveryQuinn");
	assert.equal(r.code, 0, r.stderr);
	console.log("epoch", JSON.stringify(r.lines));
});

await scenario("two-way message and delivered marks", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", "AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	const chat = r.lines[0];
	r = await a.run("send", chat.id, "one"); assert.equal(r.code, 0, r.stderr);
	const sent = r.lines[0];
	r = await z.run("sync"); assert.equal(r.code, 0, r.stderr);
	const msg = r.lines.find((e) => e.event === "message");
	assert.equal(msg.message.body, "one");
	r = await a.run("delivered");
	assert.equal(r.code, 0, r.stderr);
	assert.ok(r.lines.some((e) => e.event === "delivered" && e.message === sent.id), JSON.stringify(r.lines));
	r = await z.run("send", chat.id, "two"); assert.equal(r.code, 0, r.stderr);
	r = await a.run("sync"); assert.equal(r.code, 0, r.stderr);
	assert.ok(r.lines.some((e) => e.event === "message" && e.message.body === "two"));
});

await scenario("racing commits and offline catch-up", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", "AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	const chat = r.lines[0];
	await z.run("sync");
	r = await a.run("update", chat.id); assert.equal(r.code, 0, r.stderr);
	r = await z.run("update", chat.id); assert.equal(r.code, 0, r.stderr);
	console.log("update epochs", r.lines);
	await a.run("sync");
	for (let i = 0; i < 25; i++) {
		r = await a.run("send", chat.id, `offline ${i}`);
		assert.equal(r.code, 0, r.stderr);
	}
	r = await z.run("sync");
	const bodies = r.lines.filter((e) => e.event === "message").map((e) => e.message.body);
	assert.deepEqual(bodies, Array.from({ length: 25 }, (_, i) => `offline ${i}`));
});

await scenario("photo encrypted upload/download and typing", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", "AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	const chat = r.lines[0];
	await z.run("sync");
	const picture = path.join(tmp, "sunrise.jpg");
	const bytes = Buffer.concat(Array.from({ length: 10 }, () => Buffer.from("JPEG CANARY-PHOTO ")));
	fs.writeFileSync(picture, bytes);
	r = await a.run("photo", chat.id, picture, "Sunrise on the run");
	assert.equal(r.code, 0, r.stderr);
	const sent = r.lines[0];
	assert.equal(sent.kind, "photo");
	r = await z.run("sync"); assert.equal(r.code, 0, r.stderr);
	const ev = r.lines.find((e) => e.event === "message" && e.message.kind === "photo");
	assert.ok(ev, JSON.stringify(r.lines).slice(0, 300));
	const out = path.join(tmp, "got.jpg");
	r = await z.run("getphoto", ev.message.id, out);
	assert.equal(r.code, 0, r.stderr);
	assert.deepEqual(fs.readFileSync(out), bytes);
	r = await z.run("typing", chat.id); assert.equal(r.code, 0, r.stderr);
});

await scenario("reactions and link cards", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", "AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	const chat = r.lines[0];
	r = await a.run("send", chat.id, "tacos tonight?"); assert.equal(r.code, 0, r.stderr);
	const sent = r.lines[0];
	await z.run("sync");
	r = await z.run("react", sent.id, "❤️"); assert.equal(r.code, 0, r.stderr);
	assert.deepEqual(r.lines[0].reactions, [{ emoji: "❤️", handles: ["AveryQuinn"] }]);
	r = await a.run("sync"); assert.equal(r.code, 0, r.stderr);
	assert.ok(r.lines.some((e) => e.event === "reaction" && e.message === sent.id));
	const card = { url: "https://youtu.be/x", title: "A " + "very ".repeat(100) + "long title", site: "YouTube", image: "AAAA" };
	r = await a.run("send-card", chat.id, "watch https://youtu.be/x", JSON.stringify(card));
	assert.equal(r.code, 0, r.stderr);
	assert.equal(r.lines[0].link.site, "YouTube");
});

await scenario("space, channels and mentions", async () => {
	const { a, z } = await pair();
	let r = await a.run("space", "Household"); assert.equal(r.code, 0, r.stderr);
	const space = r.lines[0];
	r = await a.run("channels", space.id); assert.equal(r.code, 0, r.stderr);
	const general = r.lines[0][0];
	assert.equal(general.title, "general");
	r = await a.run("invite", space.id, "AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	await z.run("sync");
	r = await z.run("spaces"); assert.equal(r.code, 0, r.stderr);
	assert.ok(r.lines[0].some((s) => s.title === "Household"));
	r = await a.run("send", general.id, "dinner? @AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	r = await z.run("sync"); assert.equal(r.code, 0, r.stderr);
	const event = r.lines.find((e) => e.event === "message");
	assert.deepEqual(event.message.mentions, ["AveryQuinn"]);
});

await scenario("cursor 50000 after sequence-seeded move", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", "AveryQuinn"); assert.equal(r.code, 0, r.stderr);
	const chat = r.lines[0];
	r = await a.run("send", chat.id, "before the move"); assert.equal(r.code, 0, r.stderr);
	r = await z.run("sync"); assert.equal(r.code, 0, r.stderr);
	// Simulate the migrated object: all waiting envelopes acked/deleted, source sequence says 50000.
	for (const sql of ["DELETE FROM mls_envelope", "DELETE FROM mls_delivery"]) {
		const res = await fetch(base + "/api/_test/exec", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql }) });
		assert.equal(res.status, 200, await res.text());
	}
	let res = await fetch(base + "/api/_load/step", {
		method: "POST", headers: { "content-type": "application/json", "x-load-key": "test-load-key" },
		body: JSON.stringify({ table: "sequences", after: "", rows: [{ name: "mls_envelope_id_seq", last_value: 50000, is_called: 1 }] }),
	});
	assert.equal(res.status, 200, await res.text());
	// The recipient's local cursor is at 50000 (no waiting envelopes) while the server sequence is 50000.
	const db = path.join(z.state, "vchat.db");
	const local = new DatabaseSync(db);
	local.prepare("INSERT INTO vchat_meta (key, value) VALUES ('cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(Buffer.from("50000"));
	local.close();
	r = await z.run("sync"); assert.equal(r.code, 0, r.stderr);
	// Send a new message; server assigns id 50001; the device asking after 50000 must receive it.
	r = await a.run("send", chat.id, "after the move"); assert.equal(r.code, 0, r.stderr);
	r = await z.run("sync"); assert.equal(r.code, 0, r.stderr);
	const got = r.lines.find((e) => e.event === "message" && e.message.body === "after the move");
	assert.ok(got, JSON.stringify(r.lines));
	// Server envelope id is strictly above the old cursor.
	const q = await fetch(base + "/api/_test/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql: "SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'" }) });
	const seq = (await q.json())[0].seq;
	assert.ok(seq > 50000, `sequence ${seq}`);
});

console.log(results.map((r) => r.join(" ")).join("\n"));
proxy.close();
await mf.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(results.some((r) => r[0] === "FAIL") ? 1 : 0);
