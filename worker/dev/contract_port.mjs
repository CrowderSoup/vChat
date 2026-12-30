// All 23 real vchat-cli contract scenarios against the Worker through a local HTTP proxy.
// Django-ORM setup/assertions become /api/_test routes; local CLI state uses node:sqlite.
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
const TEST_KEY = "test-test-key";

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
				TEST_KEY: { type: "text", value: TEST_KEY },
				OPS_KEY: { type: "text", value: "test-ops-key" },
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
			if (["host", "connection", "content-length", "accept-encoding"].includes(k.toLowerCase())) continue;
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

async function testApi(pathname, body) {
	const r = await fetch(base + pathname, { method: "POST", headers: { "content-type": "application/json", "x-test-key": TEST_KEY }, body: JSON.stringify(body) });
	const text = await r.text();
	return { status: r.status, json: (() => { try { return JSON.parse(text); } catch { return null; } })(), text };
}
async function query(sql) {
	const r = await testApi("/api/_test/query", { sql });
	assert.equal(r.status, 200, r.text);
	return r.json;
}
async function exec(sql) {
	const r = await testApi("/api/_test/exec", { sql });
	assert.equal(r.status, 200, r.text);
}
async function seedAccount(username, first, email = "") {
	const r = await testApi("/api/_test/seed-account", { username, first_name: first, email });
	assert.equal(r.status, 200, r.text);
}
async function newDevice(username, token, name = "CLI", platform = "cli") {
	const r = await testApi("/api/_test/create-device", { username, name, platform, token });
	assert.equal(r.status, 200, r.text);
	return r.json;
}
function runCli(token, state, server, ...args) {
	return new Promise((resolve) => {
		const child = spawn(CLI, ["--state", state, ...args], { env: { ...process.env, VCHAT_SERVER: server, VCHAT_TOKEN: token } });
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
const uid = () => Math.random().toString(36).slice(2);
async function makeDevice(username, dirName = "d") {
	const token = `vct_${username}_${uid()}`;
	await newDevice(username, token);
	const state = path.join(tmp, `${dirName}-${uid()}`);
	const dev = {
		token, state, server: base,
		async run(...args) {
			const r = await runCli(token, state, this.server, ...args);
			if (r.code !== 0) throw new Error(`vchat ${args.join(" ")} failed (${r.code}): ${r.stderr}`);
			return r.lines;
		},
		async raw(...args) { return runCli(token, state, this.server, ...args); },
	};
	return dev;
}
let pairN = 0;
async function pair() {
	const n = ++pairN;
	const ua = `aaron_${n}_${uid()}`, uz = `avery_${n}_${uid()}`;
	await seedAccount(ua, "Aaron"); await seedAccount(uz, "Avery");
	const a = await makeDevice(ua, "a");
	const z = await makeDevice(uz, "z");
	const [aw] = await a.run("whoami");
	const [zw] = await z.run("whoami");
	assert.equal(aw.handle, ua); assert.equal(zw.handle, uz);
	a.handle = ua; z.handle = uz; a.id = aw.device; z.id = zw.device;
	return { a, z };
}
async function freshUser(prefix, first = "Someone") {
	const username = `${prefix}_${uid()}`;
	await seedAccount(username, first);
	return username;
}
const bodies = (events) => events.filter((e) => e.event === "message").map((e) => e.message.body);
const results = [];
async function scenario(name, fn) {
	const dir = fs.mkdtempSync(path.join(tmp, "s-"));
	try { await fn(dir); results.push(["PASS", name]); console.log("PASS", name); }
	catch (e) { results.push(["FAIL", name]); console.error("FAIL", name, e?.stack ?? e); }
}

await exec("INSERT INTO meta (k,v) VALUES ('import_finalized','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v");
await seedAccount("Dad", "Dad");

await scenario("dm both ways and nothing readable on server", async () => {
	const { a, z } = await pair();
	let r = await a.run("dm", z.handle); const [chat] = r;
	await a.run("send", "@" + z.handle, "milk + eggs? CANARY-1");
	let events = await z.run("sync");
	assert.equal(events[0].event, "chat_started"); assert.equal(events[0].chat.peer_handle, a.handle);
	assert.deepEqual(bodies(events), ["milk + eggs? CANARY-1"]);
	await z.run("send", chat.id, "got it CANARY-2");
	assert.deepEqual(bodies(await a.run("sync")), ["got it CANARY-2"]);
	const count = await query(`SELECT count(*) AS n FROM mls_envelope WHERE recipient_id IN ('${a.id}','${z.id}')`);
	assert.equal(count[0].n, 0);
	await a.run("send", "@" + z.handle, "CANARY-3");
	const rows = await query(`SELECT data FROM mls_envelope WHERE recipient_id='${z.id}'`);
	assert.ok(rows.length > 0);
	const stored = rows.map((r) => Buffer.from(r.data, "base64")).reduce((x, y) => Buffer.concat([x, y]), Buffer.alloc(0));
	assert.ok(stored.length > 0 && !stored.includes(Buffer.from("CANARY")));
	assert.deepEqual(await a.run("epoch", "@" + z.handle), [{ epoch: 1 }]);
	assert.deepEqual(await z.run("epoch", chat.id), [{ epoch: 1 }]);
});

await scenario("racing commits resolve", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	await z.run("sync");
	await a.run("update", chat.id);
	assert.deepEqual(await z.run("update", chat.id), [{ epoch: 3 }]);
	await a.run("sync");
	await a.run("send", chat.id, "after the race");
	assert.deepEqual(bodies(await z.run("sync")), ["after the race"]);
	await z.run("send", chat.id, "me too");
	assert.deepEqual(bodies(await a.run("sync")), ["me too"]);
});

await scenario("offline device catches up in order", async () => {
	const { a, z } = await pair();
	await a.run("dm", z.handle);
	for (let i = 0; i < 120; i++) await a.run("send", "@" + z.handle, `msg ${i}`);
	assert.deepEqual(bodies(await z.run("sync")), Array.from({ length: 120 }, (_, i) => `msg ${i}`));
});

await scenario("sending into moved on group syncs and retries", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	await z.run("sync");
	await z.run("update", chat.id);
	await a.run("send", chat.id, "sent from a stale epoch");
	assert.deepEqual(bodies(await z.run("sync")), ["sent from a stale epoch"]);
});

await scenario("unknown person", async () => {
	const { a } = await pair();
	const r = await a.raw("dm", "nobody");
	assert.notEqual(r.code, 0);
});

await scenario("outbox survives being offline", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	const online = a.server;
	a.server = "http://127.0.0.1:9";
	const [queued] = await a.run("queue", chat.id, "sent while offline");
	assert.equal(queued.state, "pending");
	assert.deepEqual(await a.run("flush"), []);
	const [summary] = (await a.run("summaries"))[0];
	assert.equal(summary.last.state, "pending");
	a.server = online;
	const [sent] = await a.run("flush");
	assert.equal(sent.id, queued.id); assert.equal(sent.state, "sent");
	assert.deepEqual(bodies(await z.run("sync")), ["sent while offline"]);
});

await scenario("unread counts", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	await a.run("send", chat.id, "one");
	await a.run("send", chat.id, "two");
	await z.run("sync");
	const [[summary]] = await z.run("summaries");
	assert.equal(summary.unread, 2); assert.equal(summary.last.body, "two"); assert.equal(summary.chat.title, "Aaron");
	await z.run("read", chat.id);
	assert.equal((await z.run("summaries"))[0][0].unread, 0);
});

await scenario("space channels mentions", async () => {
	const { a, z } = await pair();
	const [space] = await a.run("space", "Household");
	assert.equal(space.kind, "space"); assert.equal(space.title, "Household");
	const [[general]] = await a.run("channels", space.id);
	assert.equal(general.title, "general"); assert.equal(general.space, space.id);
	await a.run("invite", space.id, z.handle);
	await z.run("sync");
	const [[zSpace]] = await z.run("spaces");
	assert.equal(zSpace.title, "Household");
	const [[zGeneral]] = await z.run("channels", zSpace.id);
	assert.equal(zGeneral.title, "general");
	assert.deepEqual(await z.run("members", zSpace.id), [[a.handle, z.handle].sort()]);
	await a.run("send", general.id, "dinner? @" + z.handle);
	const [event] = (await z.run("sync")).filter((e) => e.event === "message");
	assert.deepEqual(event.message.mentions, [z.handle]);
	const [groceries] = await z.run("channel", zSpace.id, "Groceries");
	assert.equal(groceries.title, "groceries");
	await a.run("sync");
	const titles = (await a.run("channels", space.id))[0].map((c) => c.title).sort();
	assert.deepEqual(titles, ["general", "groceries"]);
	await z.run("send", groceries.id, "milk");
	assert.deepEqual(bodies(await a.run("sync")), ["milk"]);
	const [summaries] = await a.run("summaries");
	assert.deepEqual([...new Set(summaries.map((s) => s.chat.kind))], ["channel"]);
	assert.deepEqual([...new Set(summaries.map((s) => s.space_title))], ["Household"]);
	await a.run("rename", groceries.id, "shopping list");
	await z.run("sync");
	assert.ok((await z.run("channels", zSpace.id))[0].some((c) => c.title === "shopping-list"));
});

await scenario("photos are encrypted end to end", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	const picture = path.join(tmp, `sunrise-${uid()}.jpg`);
	const pictureBytes = Buffer.concat(Array.from({ length: 200 }, () => Buffer.from("\xff\xd8 JPEG CANARY-PHOTO ")));
	fs.writeFileSync(picture, pictureBytes);
	const [sent] = await a.run("photo", chat.id, picture, "Sunrise on the run");
	assert.equal(sent.kind, "photo"); assert.equal(sent.body, "Sunrise on the run"); assert.ok(sent.photo.blob);
	const [event] = (await z.run("sync")).filter((e) => e.event === "message");
	assert.equal(event.message.photo.sha256, sent.photo.sha256);
	const out = path.join(tmp, `got-${uid()}.jpg`);
	await z.run("getphoto", event.message.id, out);
	assert.deepEqual(fs.readFileSync(out), pictureBytes);
	const bucket = await mf.getR2Bucket("FILES");
	const list = await bucket.list();
	const stored = [];
	for (const obj of list.objects) if (obj.key.startsWith("blobs/")) { const got = await bucket.get(obj.key); if (got) stored.push(Buffer.from(await got.arrayBuffer())); }
	const all = Buffer.concat(stored);
	assert.ok(all.length > 0 && !all.includes(Buffer.from("CANARY-PHOTO")));
});

await scenario("reactions", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	const [sent] = await a.run("send", chat.id, "tacos tonight?");
	await z.run("sync");
	const [reacted] = await z.run("react", sent.id, "❤️");
	assert.deepEqual(reacted.reactions, [{ emoji: "❤️", handles: [z.handle] }]);
	const events = await a.run("sync");
	assert.ok(events.some((e) => e.event === "reaction" && e.chat === chat.id && e.message === sent.id));
	const [mine] = await a.run("messages", chat.id);
	assert.deepEqual(mine[0].reactions, [{ emoji: "❤️", handles: [z.handle] }]);
	assert.deepEqual((await a.run("messages", chat.id))[0].map((m) => m.body), ["tacos tonight?"]);
	const [summary] = (await a.run("summaries"))[0];
	assert.equal(summary.unread, 0); assert.equal(summary.last.body, "tacos tonight?");
	assert.deepEqual((await z.run("react", sent.id, "❤️"))[0].reactions, []);
	await a.run("sync");
	assert.deepEqual((await a.run("messages", chat.id))[0][0].reactions, []);
});

await scenario("linking a second device", async () => {
	const { a, z } = await pair();
	const [dm] = await a.run("dm", z.handle);
	const [space] = await a.run("space", "Household");
	await a.run("invite", space.id, z.handle);
	await z.run("sync");
	const laptop = await makeDevice(a.handle, "laptop");
	const [code] = await laptop.run("code");
	assert.equal(code.awaiting, true); assert.equal(code.code.length, 7);
	const [pending] = await a.run("devices");
	assert.equal(pending.length, 1);
	assert.equal(pending[0].code, code.code);
	assert.equal(pending[0].platform, "cli");
	await a.run("approve", pending[0].id);
	assert.deepEqual(await a.run("devices"), [[]]);
	await laptop.run("sync");
	assert.equal((await laptop.run("code"))[0].awaiting, false);
	const chats = Object.fromEntries((await laptop.run("chats"))[0].map((c) => [c.kind, c]));
	assert.equal(chats.dm.peer_handle, z.handle);
	assert.equal(chats.channel.title, "general");
	await z.run("send", dm.id, "both of you?");
	assert.deepEqual(bodies(await a.run("sync")), ["both of you?"]);
	assert.deepEqual(bodies(await laptop.run("sync")), ["both of you?"]);
	await laptop.run("send", dm.id, "yep, from the laptop");
	assert.deepEqual(bodies(await z.run("sync")), ["yep, from the laptop"]);
	const [event] = (await a.run("sync")).filter((e) => e.event === "message");
	assert.equal(event.message.outgoing, true);
});

await scenario("not me signs the device out", async () => {
	const { a, z } = await pair();
	await a.run("dm", z.handle);
	const intruder = await makeDevice(a.handle, "intruder");
	await intruder.run("whoami");
	const [pending] = await a.run("devices");
	assert.equal(pending.length, 1);
	await a.run("reject", pending[0].id);
	const r = await intruder.raw("sync");
	assert.notEqual(r.code, 0);
});

await scenario("approving before any chats then making a space", async () => {
	const username = await freshUser("firstevening", "Aaron");
	const phone = await makeDevice(username, "phone");
	await phone.run("whoami");
	const laptop = await makeDevice(username, "laptop");
	assert.equal((await laptop.run("code"))[0].awaiting, true);
	const [pending] = await phone.run("devices");
	assert.equal(pending.length, 1);
	await phone.run("approve", pending[0].id);
	assert.equal((await laptop.run("code"))[0].awaiting, false);
	const [space] = await phone.run("space", "CPU");
	await laptop.run("sync");
	assert.deepEqual((await laptop.run("chats"))[0].map((c) => [c.kind, c.title]), [["channel", "general"]]);
	assert.deepEqual((await laptop.run("spaces"))[0].map((s) => s.title), ["CPU"]);
	await laptop.run("channel", space.id, "builds");
	await phone.run("sync");
	assert.ok((await phone.run("chats"))[0].some((c) => c.title === "builds"));
});

await scenario("inviting someone before they install", async () => {
	const { a } = await pair();
	const [space] = await a.run("space", "Crowders");
	assert.deepEqual(await a.run("invite", space.id, "Dad"), [{ added: false }]);
	assert.deepEqual(await a.run("waiting", space.id), [["Dad"]]);
	const [dm] = await a.run("dm", "Dad");
	assert.equal(dm.peer_handle, "Dad");
	await a.run("send", dm.id, "get vChat!");
	const bad = await a.raw("invite", space.id, "nobody");
	assert.notEqual(bad.code, 0);
	const d = await makeDevice("Dad", "dad");
	const [dw] = await d.run("whoami");
	assert.equal(dw.handle, "Dad");
	await a.run("sync");
	assert.deepEqual(await a.run("waiting", space.id), [[]]);
	await d.run("sync");
	const kinds = (await d.run("chats"))[0].map((c) => [c.kind, c.title]);
	assert.ok(kinds.some(([k, t]) => k === "channel" && t === "general"));
	assert.deepEqual((await d.run("spaces"))[0].map((s) => s.title), ["Crowders"]);
	assert.ok(kinds.some(([k]) => k === "dm"));
	await a.run("send", dm.id, "there you are");
	assert.deepEqual(bodies(await d.run("sync")), ["there you are"]);
});

await scenario("a chat missing your other device gets it", async () => {
	const username = await freshUser("cpuuser", "Aaron");
	const phone = await makeDevice(username, "phone");
	await phone.run("whoami");
	const laptop = await makeDevice(username, "laptop");
	await laptop.run("whoami");
	const [pending] = await phone.run("devices");
	assert.equal(pending.length, 1);
	await phone.run("space", "CPU");
	await laptop.run("sync");
	assert.deepEqual(await laptop.run("spaces"), [[]]);
	const db = new DatabaseSync(path.join(phone.state, "vchat.db"));
	db.prepare("UPDATE vchat_own_devices SET state = 'approved' WHERE device_id = ?").run(pending[0].id);
	db.close();
	await phone.run("sync");
	await laptop.run("sync");
	assert.deepEqual((await laptop.run("spaces"))[0].map((s) => s.title), ["CPU"]);
	assert.deepEqual((await laptop.run("chats"))[0].map((c) => c.title), ["general"]);
	assert.equal((await laptop.run("code"))[0].awaiting, false);
});

await scenario("leaving a space you are alone in", async () => {
	const username = await freshUser("aloneuser", "Aaron");
	const phone = await makeDevice(username, "phone");
	await phone.run("whoami");
	const laptop = await makeDevice(username, "laptop");
	await laptop.run("whoami");
	const [pending] = await phone.run("devices");
	assert.equal(pending.length, 1);
	await phone.run("approve", pending[0].id);
	const [keep] = await phone.run("space", "CPU");
	const [spare] = await phone.run("space", "CPU");
	await laptop.run("sync");
	assert.equal((await laptop.run("spaces"))[0].length, 2);
	await phone.run("leave", spare.id);
	assert.deepEqual((await phone.run("spaces"))[0].map((s) => s.id), [keep.id]);
	assert.equal((await phone.run("chats"))[0].length, 1);
	const events = await laptop.run("sync");
	assert.equal(events.filter((e) => e.event === "chat_left").length, 2);
	assert.deepEqual((await laptop.run("spaces"))[0].map((s) => s.id), [keep.id]);
	assert.equal((await laptop.run("chats"))[0].length, 1);
	await laptop.run("sync");
	const rows = await query(`SELECT count(*) AS n FROM mls_group WHERE id='${spare.id}'`);
	assert.equal(rows[0].n, 0);
});

await scenario("leaving a shared space", async () => {
	const { a, z } = await pair();
	const [space] = await a.run("space", "Household");
	await a.run("invite", space.id, z.handle);
	await z.run("sync");
	const [general] = (await z.run("chats"))[0].filter((c) => c.kind === "channel");
	await z.run("leave", space.id);
	assert.deepEqual(await z.run("spaces"), [[]]);
	await a.run("sync");
	assert.deepEqual(await a.run("members", space.id), [[a.handle]]);
	await a.run("send", general.id, "just me now");
	assert.deepEqual(bodies(await z.run("sync")), []);
});

await scenario("a link card travels in the message", async () => {
	const { a, z } = await pair();
	const [dm] = await a.run("dm", z.handle);
	await z.run("sync");
	const card = { url: "https://youtu.be/x", title: "A " + "very ".repeat(100) + "long title", site: "YouTube", image: "AAAA" };
	const [sent] = await a.run("send-card", dm.id, "watch https://youtu.be/x", JSON.stringify(card));
	assert.equal(sent.link.site, "YouTube");
	const [event] = (await z.run("sync")).filter((e) => e.event === "message");
	const link = event.message.link;
	assert.equal(link.url, "https://youtu.be/x"); assert.equal(link.image, "AAAA");
	assert.equal([...link.title].length, 300); assert.ok(link.title.endsWith("…"));
	const [noLink] = await a.run("send-card", dm.id, "no link here", JSON.stringify(card));
	assert.equal(noLink.link, null);
	const bad = { url: "javascript:alert(1)", title: "x" };
	const [dropped] = await a.run("send-card", dm.id, "javascript:alert(1)", JSON.stringify(bad));
	assert.equal(dropped.link, null);
});

await scenario("several photos in one message", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	const files = [];
	for (let n = 0; n < 3; n++) {
		const picture = path.join(tmp, `zoo${n}-${uid()}.jpg`);
		fs.writeFileSync(picture, Buffer.from(`JPEG ZOO-${n} `.repeat(100)));
		files.push(picture);
	}
	const [sent] = await a.run("photos", chat.id, ...files, "--", "Zoo day");
	assert.equal(sent.body, "Zoo day"); assert.equal(sent.photos.length, 3);
	assert.deepEqual(sent.photo, sent.photos[0]);
	const [event] = (await z.run("sync")).filter((e) => e.event === "message");
	const got = event.message;
	assert.deepEqual(got.photos.map((p) => p.sha256), sent.photos.map((p) => p.sha256));
	for (let n = 0; n < files.length; n++) {
		const out = path.join(tmp, `gotzoo${n}-${uid()}.jpg`);
		await z.run("getphoto", got.id, out, String(n));
		assert.deepEqual(fs.readFileSync(out), fs.readFileSync(files[n]));
	}
});

await scenario("a reply quotes the message", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	const [question] = await a.run("send", chat.id, "Pizza Friday or the new Thai place? " + "x".repeat(100));
	await z.run("sync");
	const [reply] = await z.run("reply", chat.id, question.id, "Thai!");
	assert.equal(reply.reply_to, question.id);
	assert.equal(reply.reply_preview.sender, a.handle);
	assert.ok(reply.reply_preview.text.startsWith("Pizza Friday")); assert.equal([...reply.reply_preview.text].length, 80);
	const [event] = (await a.run("sync")).filter((e) => e.event === "message");
	assert.equal(event.message.reply_to, question.id);
	assert.deepEqual(event.message.reply_preview, reply.reply_preview);
	assert.equal(event.message.reply_found, true);
	const [msgs] = await a.run("messages", chat.id);
	assert.deepEqual(msgs.map((m) => m.reply_found), [false, true]);
	const [plain] = await z.run("reply", chat.id, "no-such-message", "hm");
	assert.equal(plain.reply_to, null); assert.equal(plain.reply_preview, null); assert.equal(plain.reply_found, false);
});

await scenario("delivered marks", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	const [sent] = await a.run("send", chat.id, "on my way");
	assert.equal(sent.state, "sent"); assert.equal(sent.delivered, false);
	assert.deepEqual(await a.run("delivered"), []);
	await z.run("sync");
	const del = await query(`SELECT message_id, group_id FROM mls_delivery WHERE message_id='${sent.id}'`);
	assert.equal(del[0].message_id, sent.id);
	assert.deepEqual(await a.run("delivered"), [{ event: "delivered", chat: chat.id, message: sent.id }]);
	const [mine] = await a.run("messages", chat.id);
	assert.equal(mine[0].delivered, true);
	assert.deepEqual(await a.run("delivered"), []);
	await z.run("send", chat.id, "drive safe");
	await z.run("react", sent.id, "❤️");
	const events = await a.run("sync");
	assert.ok(!events.some((e) => e.event === "delivered"));
	const count = await query(`SELECT count(*) AS n FROM mls_delivery WHERE group_id='${del[0].group_id}'`);
	assert.equal(count[0].n, 2);
	const [again] = await a.run("send", chat.id, "see you soon");
	await z.run("sync");
	assert.ok((await a.run("sync")).some((e) => e.event === "delivered" && e.chat === chat.id && e.message === again.id));
});

await scenario("typing is accepted and never stored", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	await z.run("sync");
	const before = (await query(`SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${z.id}'`))[0].n;
	await z.run("typing", chat.id);
	const after = (await query(`SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${z.id}'`))[0].n;
	assert.equal(after, before);
});

await scenario("a signed out device is taken out of the chats", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	await a.run("send", "@" + z.handle, "hi");
	await z.run("sync");
	const laptop = await makeDevice(a.handle, "laptop");
	await laptop.run("whoami");
	const [pending] = await a.run("devices");
	assert.equal(pending.length, 1);
	const pendingId = pending[0].id;
	await a.run("approve", pendingId);
	await laptop.run("sync");
	await z.run("sync");
	const [before] = await a.run("epoch", chat.id);
	assert.equal((await query(`SELECT count(*) AS n FROM mls_groupmember WHERE device_id='${pendingId}'`))[0].n, 1);
	await a.run("reject", pendingId);
	await a.run("sync");
	assert.equal((await query(`SELECT count(*) AS n FROM mls_groupmember WHERE device_id='${pendingId}'`))[0].n, 0);
	assert.equal((await a.run("epoch", chat.id))[0].epoch, before.epoch + 1);
	await a.run("sync");
	assert.equal((await a.run("epoch", chat.id))[0].epoch, before.epoch + 1);
	await a.run("send", chat.id, "still here");
	assert.deepEqual(bodies(await z.run("sync")), ["still here"]);
	assert.equal((await query(`SELECT count(*) AS n FROM mls_envelope WHERE recipient_id='${pendingId}' AND kind='application' AND epoch > ${before.epoch}`))[0].n, 0);
});

await scenario("cursor 50000 after sequence-seeded move", async () => {
	const { a, z } = await pair();
	const [chat] = await a.run("dm", z.handle);
	await a.run("send", chat.id, "before the move");
	await z.run("sync");
	await exec("DELETE FROM mls_envelope");
	await exec("DELETE FROM mls_delivery");
	// The app is finalized (public routes open, load routes closed), so seed the
	// post-move sequence through the test-only helper instead of the load route.
	const seeded = await testApi("/api/_test/seed-seq", { table: "mls_envelope", seq: 50000 });
	assert.equal(seeded.status, 200, seeded.text);
	const local = new DatabaseSync(path.join(z.state, "vchat.db"));
	local.prepare("INSERT INTO vchat_meta (key, value) VALUES ('cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(Buffer.from("50000"));
	local.close();
	await z.run("sync");
	await a.run("send", chat.id, "after the move");
	const got = (await z.run("sync")).find((e) => e.event === "message" && e.message.body === "after the move");
	assert.ok(got);
	const seq = (await query("SELECT seq FROM sqlite_sequence WHERE name='mls_envelope'"))[0].seq;
	assert.ok(seq > 50000);
});

console.log(results.map((r) => r.join(" ")).join("\n"));
proxy.close();
await mf.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(results.some((r) => r[0] === "FAIL") ? 1 : 0);
