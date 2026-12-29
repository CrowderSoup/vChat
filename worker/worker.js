// The Worker: vChat's Artery app. Adds time/request-id/fault headers the Blood app reads,
// CORS/security headers Artery 0.3 has no hook for, and local test hooks.
import app, { Store } from "./build/worker.js";
import { withRetry } from "./edge/retry.mjs";
import { openSse } from "./vendor/vsuite/js/sse.mjs";
import staticAssets from "./static_assets.mjs";
import { streamSha256 } from "./edge/sha256.mjs";

export { Store };


function allowedOrigin(env, origin) {
	if (!origin) return false;
	if (env.WEB_ORIGIN && origin === env.WEB_ORIGIN) return true;
	const extra = (env.WEB_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
	if (extra.includes(origin)) return true;
	return origin === "https://chat.crowdersoup.com" || origin === "https://chat.crowder.cloud";
}

function addSecurity(headers, url) {
	headers.set("x-content-type-options", "nosniff");
	if (!headers.has("referrer-policy")) headers.set("referrer-policy", "strict-origin-when-cross-origin");
	headers.set("cross-origin-opener-policy", "same-origin");
	headers.set("x-frame-options", "DENY");
	if (url.protocol === "https:") headers.set("strict-transport-security", "max-age=31536000");
}

function wrapResponse(original, response, env, url) {
	const out = new Headers(response.headers);
	out.delete("x-vchat-retry");
	const api = url.pathname.startsWith("/api/") || url.pathname.startsWith("/_local_blobs/") || url.pathname.startsWith("/files/");
	if (api) {
		const vary = out.get("vary");
		out.set("vary", vary ? `${vary}, Origin` : "Origin");
		const origin = original.headers.get("origin");
		if (allowedOrigin(env, origin)) out.set("access-control-allow-origin", origin);
	}
	addSecurity(out, url);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers: out });
}

function preflight(request, env, url) {
	const origin = request.headers.get("origin");
	const method = request.headers.get("access-control-request-method");
	const headers = new Headers({ vary: "Origin", "content-type": "text/html; charset=utf-8" });
	if (allowedOrigin(env, origin) && method && ["GET", "POST", "PUT"].includes(method)) {
		headers.set("access-control-allow-methods", "GET, POST, PUT");
		headers.set("access-control-allow-headers", "Authorization, Content-Type");
		headers.set("access-control-max-age", "7200");
		headers.set("access-control-allow-origin", origin);
	}
	addSecurity(headers, url);
	return new Response("", { status: 204, headers });
}

function forwardedHeaders(request, env, requestId) {
	const test = env.TEST_MODE === "1";
	const testNow = test ? request.headers.get("x-vchat-test-now") : null;
	const testNowMs = test ? request.headers.get("x-vchat-test-now-ms") : null;
	const fault = test ? request.headers.get("x-vchat-test-fault") : null;
	const headers = new Headers(request.headers);
	for (const name of [
		"x-vchat-now", "x-vchat-now-ms", "x-vchat-request-id", "x-vchat-fault", "x-vchat-allow-origin", "x-vchat-inside",
		"x-vchat-test-now", "x-vchat-test-now-ms", "x-vchat-test-request-id", "x-vchat-test-fault", "x-vchat-test-drop",
		"x-vchat-test-transient", "x-vchat-test-transient-after",
	]) headers.delete(name);
	const nowMs = testNowMs || (testNow ? String(Math.floor(Number(testNow) * 1000)) : String(Date.now()));
	const nowSec = testNowMs ? String(Math.floor(Number(testNowMs) / 1000)) : (testNow || String(Math.floor(Date.now() / 1000)));
	headers.set("x-vchat-now", nowSec);
	headers.set("x-vchat-now-ms", nowMs);
	headers.set("x-vchat-request-id", requestId);
	if (fault) headers.set("x-vchat-fault", fault);
	return headers;
}

const dec = new TextDecoder();
const enc = new TextEncoder();

// Test-only pause between the Worker's open-state check and the object write. TEST_MODE is off in
// production (cloudflare.config.ts never sets it); the test routes answer 404 without it.
let testHold = null;
async function testHoldGate(env, method, pathname) {
	if (env.TEST_MODE !== "1" || !testHold) return;
	if (!testHold.pattern.test(method + " " + pathname)) return;
	if (!testHold.all && testHold.arrived > 0) return;
	testHold.arrived += 1;
	const mine = testHold;
	while (!mine.released) await new Promise((done) => setTimeout(done, 10));
}
function testHoldControl(request, env, url) {
	if (env.TEST_MODE !== "1") return new Response("Not Found\n", { status: 404 });
	const key = request.headers.get("x-test-key") ?? "";
	if (!env.TEST_KEY || key !== env.TEST_KEY) return new Response("Not Found\n", { status: 404 });
	if (url.pathname === "/api/_test/hold/release") {
		if (testHold) testHold.released = true;
		return jsonResponse(200, { ok: true });
	}
	if (url.pathname === "/api/_test/hold" && request.method === "GET") {
		return jsonResponse(200, { armed: Boolean(testHold), arrived: testHold?.arrived ?? 0, released: testHold?.released ?? false });
	}
	return new Response("Not Found\n", { status: 404 });
}
async function armTestHold(request, env) {
	if (env.TEST_MODE !== "1") return new Response("Not Found\n", { status: 404 });
	const key = request.headers.get("x-test-key") ?? "";
	if (!env.TEST_KEY || key !== env.TEST_KEY) return new Response("Not Found\n", { status: 404 });
	let body = {};
	try { body = await request.json(); } catch {}
	const pattern = String(body.pattern ?? "");
	if (!pattern) return jsonResponse(400, { error: "pattern required" });
	testHold = { pattern: new RegExp(pattern), all: body.all === true, arrived: 0, released: false };
	return jsonResponse(200, { ok: true });
}

async function mediaGuard(env, ctx) {
	const now = Date.now();
	const headers = {
		"content-type": "application/json",
		"x-vchat-inside": env.SIGNING_KEY ?? "",
		"x-vchat-now": String(Math.floor(now / 1000)),
		"x-vchat-now-ms": String(now),
		"x-vchat-request-id": crypto.randomUUID(),
	};
	const res = await app.fetch(new Request("http://vchat/api/_inside/media", { method: "POST", headers, body: "{}" }), env, ctx);
	if (res.status === 200) return null;
	return res;
}
function b64urlDecode(s) {
	const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
	const b64 = s.replaceAll("-", "+").replaceAll("_", "/") + pad;
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}
function hexBytes(hex) {
	if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2) return null;
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}
async function verifyFileToken(env, token) {
	const dot = token.indexOf(".");
	if (dot < 1 || dot >= token.length - 1) return null;
	const body = token.slice(0, dot), macHex = token.slice(dot + 1);
	const mac = hexBytes(macHex);
	if (!mac || mac.length !== 32) return null;
	const secret = env.SIGNING_KEY ?? "";
	if (secret.length < 32) return null;
	const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
	const ok = await crypto.subtle.verify("HMAC", key, mac, enc.encode(body));
	if (!ok) return null;
	let payload;
	try { payload = JSON.parse(dec.decode(b64urlDecode(body))); } catch { return null; }
	if (!payload || typeof payload.key !== "string" || typeof payload.op !== "string") return null;
	if (!Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
	return payload;
}

function sameBytes(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
async function putFixedFileOnce(env, key, bytes) {
	const want = new Uint8Array(bytes);
	const compareExisting = async () => {
		const existing = await env.FILES.get(key);
		if (!existing) return 409;
		const got = new Uint8Array(await existing.arrayBuffer());
		return sameBytes(got, want) ? 200 : 409;
	};
	if (await env.FILES.head(key)) return compareExisting();
	try {
		await env.FILES.put(key, bytes, {
			httpMetadata: { contentType: "application/octet-stream" },
			onlyIf: { etagDoesNotMatch: "*" },
		});
		// Some R2-compatible runtimes ignore the condition and still answer 200;
		// read back and only accept if the stored bytes are ours.
		const stored = await env.FILES.get(key);
		if (!stored) return 503;
		const got = new Uint8Array(await stored.arrayBuffer());
		return sameBytes(got, want) ? 200 : 409;
	} catch (error) {
		const status = error?.status ?? error?.statusCode;
		if (status === 412 || /precondition/i.test(String(error?.message ?? error))) return compareExisting();
		throw error;
	}
}

function serveStatic(request, url) {
	const rel = decodeURIComponent(url.pathname.slice("/static/".length));
	const asset = Object.prototype.hasOwnProperty.call(staticAssets, rel) ? staticAssets[rel] : null;
	if (!asset) return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
	if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed\n", { status: 405, headers: { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" } });
	const bin = atob(asset.b64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	const headers = new Headers();
	headers.set("content-type", asset.type);
	headers.set("content-length", String(bytes.length));
	headers.set("cache-control", "max-age=0, public");
	headers.set("access-control-allow-origin", "*");
	headers.set("etag", `"static-${bytes.length.toString(16)}"`);
	headers.set("x-content-type-options", "nosniff");
	headers.set("referrer-policy", "strict-origin-when-cross-origin");
	headers.set("cross-origin-opener-policy", "same-origin");
	return new Response(request.method === "HEAD" ? null : bytes, { status: 200, headers });
}

async function serveFile(request, env, ctx, url) {
	const token = decodeURIComponent(url.pathname.slice("/files/".length));
	const payload = await verifyFileToken(env, token);
	if (!payload) return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
	if (!env.FILES) return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
	if (payload.op === "put") {
		if (request.method !== "PUT") return new Response("Method Not Allowed\n", { status: 405, headers: { allow: "PUT" } });
		const closed = await mediaGuard(env, ctx);
		if (closed) return closed;
		const bytes = await request.arrayBuffer();
		if (payload.size !== undefined && bytes.byteLength !== payload.size) {
			return new Response("Bad Request\n", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
		}
		const putStatus = await putFixedFileOnce(env, payload.key, bytes);
		if (putStatus === 200) return new Response("", { status: 200 });
		return new Response("Conflict\n", { status: 409, headers: { "content-type": "text/plain; charset=utf-8" } });
	}
	if (payload.op === "get") {
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed\n", { status: 405, headers: { allow: "GET" } });
		const obj = await env.FILES.get(payload.key);
		if (!obj) return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
		const headers = new Headers();
		headers.set("content-type", obj.httpMetadata?.contentType ?? "application/octet-stream");
		headers.set("content-length", String(obj.size));
		if (payload.name) headers.set("content-disposition", `attachment; filename="${payload.name}"`);
		headers.set("cache-control", "private, max-age=300");
		return new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers });
	}
	return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}

async function handleEvents(request, env, ctx, url) {
	const auth = request.headers.get("authorization");
	const nowMs = Date.now();
	const headers = new Headers();
	if (auth) headers.set("authorization", auth);
	headers.set("x-vchat-inside", env.SIGNING_KEY ?? "");
	headers.set("x-vchat-now", String(Math.floor(nowMs / 1000)));
	headers.set("x-vchat-now-ms", String(nowMs));
	headers.set("x-vchat-request-id", crypto.randomUUID());
	const authRes = await app.fetch(new Request("http://vchat/api/_inside/events", { method: "GET", headers }), env, ctx);
	if (authRes.status !== 200) return wrapResponse(request, authRes, env, url);
	let deviceId;
	try { deviceId = (await authRes.json()).device_id; } catch { deviceId = ""; }
	if (!deviceId) return wrapResponse(request, new Response("{\"error\":\"unauthorized\"}", { status: 401, headers: { "content-type": "application/json" } }), env, url);
	const ns = env.STORE ?? ctx.exports?.Store;
	if (!ns) return wrapResponse(request, new Response("live updates aren't available\n", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } }), env, url);
	const stub = ns.getByName("global");
	const streamRes = await openSse(request, stub, { channel: deviceId, sseEvent: "wake", heartbeatMs: 25000, maxMs: 300000, retryMs: 5000 });
	if (streamRes.status !== 200 || !streamRes.body) return wrapResponse(request, streamRes, env, url);
	const reader = streamRes.body.getReader();
	const dec = new TextDecoder();
	const stream = new ReadableStream({
		async start(controller) {
			let pending = "";
			const drain = () => {
				let out = "";
				while (true) {
					const cut = pending.indexOf("\n\n");
					if (cut < 0) break;
					const frame = pending.slice(0, cut);
					pending = pending.slice(cut + 2);
					if (frame.startsWith("retry:")) continue;
					if (frame === ": still here") { out += ": ping\n\n"; continue; }
					if (frame === ": bye") continue;
					if (frame.startsWith("event: wake\ndata: @@vchat:")) {
						const rest = frame.slice("event: wake\ndata: @@vchat:".length);
						const colon = rest.indexOf(":");
						if (colon > 0) {
							out += `event: ${rest.slice(0, colon)}\ndata: ${rest.slice(colon + 1)}\n\n`;
							continue;
						}
					}
					out += frame + "\n\n";
				}
				if (out) { try { controller.enqueue(enc.encode(out)); } catch {} }
			};
			try { controller.enqueue(enc.encode("event: wake\ndata: {}\n\n")); } catch {}
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					pending += dec.decode(value, { stream: true });
					drain();
				}
				pending += dec.decode();
				drain();
			} catch {}
			try { controller.close(); } catch {}
		},
		cancel() { try { reader.cancel(); } catch {} },
	});
    const out = new Response(stream, { status: 200, headers: streamRes.headers });
	return wrapResponse(request, out, env, url);
}


const RELEASE_SIMPLE_MAX = 25 * 1024 * 1024;
const RELEASE_MAX = 200 * 1024 * 1024;
const RELEASE_PART_SIZE = 16 * 1024 * 1024;
const RELEASE_PART_MAX = 32 * 1024 * 1024;
function releaseKeyOk(env, request) {
	const expected = env.RELEASE_UPLOAD_KEY ?? "";
	const given = request.headers.get("x-release-key") ?? "";
	if (!expected || !given || expected.length !== given.length) return false;
	let diff = 0;
	for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
	return diff === 0;
}
// Size and SHA-256 of every release file in R2, for /api/_load/verify: streamed, four at a time, because one can be bigger than
// all the memory a Worker has.
async function releaseFiles(env) {
	const keys = [], out = {};
	for (let cursor; ;) {
		const page = await env.FILES.list({ prefix: "releases/", cursor });
		for (const o of page.objects) keys.push(o.key);
		if (!page.truncated) break;
		cursor = page.cursor;
	}
	await Promise.all([0, 1, 2, 3].map(async () => {
		for (let key; (key = keys.shift()) !== undefined;) {
			const got = await env.FILES.get(key);
			if (!got) continue;
			const digest = new crypto.DigestStream("SHA-256");
			await got.body.pipeTo(digest);
			out[key] = { size: got.size, sha256: [...new Uint8Array(await digest.digest)].map((b) => b.toString(16).padStart(2, "0")).join("") };
		}
	}));
	return out;
}
function jsonResponse(status, obj, headers = {}) {
	return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
}
function releaseFilename(platform, version, raw) {
	if (platform === "android") return `vchat-${version}.apk`;
	let out = "";
	for (const c of String(raw ?? "")) if (/^[A-Za-z0-9._-]$/.test(c)) out += c;
	return out || `vchat-${version}`;
}
function validReleaseMeta(m) {
	const platform = String(m?.platform ?? "android").trim();
	if (!["android", "macos", "linux-x86_64", "linux-aarch64"].includes(platform)) return { error: "unknown platform" };
	const version = String(m?.version ?? "").trim();
	const version_code = Number(m?.version_code);
	const size = Number(m?.size);
	if (!version || [...version].length > 40 || !Number.isInteger(version_code) || version_code < 0 || !Number.isInteger(size) || size <= 0 || size > RELEASE_MAX) {
		return { error: "apk, version and version_code are required" };
	}
	const filename = releaseFilename(platform, version, m?.filename);
	return { platform, version, version_code, size, filename };
}
function requestNowMs(request, env) {
	const test = env.TEST_MODE === "1";
	const raw = test ? request.headers.get("x-vchat-test-now-ms") : null;
	if (raw) {
		const n = Number(raw);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return Date.now();
}
async function releaseUploadCall(env, ctx, nowMs, body) {
	const headers = {
		"content-type": "application/json",
		"x-vchat-inside": env.SIGNING_KEY ?? "",
		"x-vchat-now": String(Math.floor(nowMs / 1000)),
		"x-vchat-now-ms": String(nowMs),
		"x-vchat-request-id": crypto.randomUUID(),
	};
	const request = new Request("http://vchat/api/_inside/release-upload", { method: "POST", headers, body: JSON.stringify(body) });
	const res = await app.fetch(request, env, ctx);
	const text = await res.text();
	const retryAfter = res.headers.get("retry-after") ?? "";
	let json = null;
	try { json = JSON.parse(text); } catch {}
	return { status: res.status, text, json, retryAfter };
}
async function abortStaleUploads(env, ctx, nowMs) {
	const listed = await releaseUploadCall(env, ctx, nowMs, { action: "abortable" });
	if (listed.status !== 200 || !listed.json || !Array.isArray(listed.json.uploads)) {
		throw new Error(`could not list stale uploads (status ${listed.status})`);
	}
	const errors = [];
	let aborted = 0;
	for (const item of listed.json.uploads) {
		if (!item || typeof item.upload_id !== "string" || typeof item.key !== "string") {
			errors.push("malformed stale upload entry");
			continue;
		}
		try {
			const upload = env.FILES.resumeMultipartUpload(item.key, item.upload_id);
			await upload.abort();
			const marked = await releaseUploadCall(env, ctx, nowMs, { action: "mark_aborted", upload_id: item.upload_id, error: "aborted after a day" });
			if (marked.status !== 200) errors.push(`${item.upload_id}: mark aborted status ${marked.status}`);
			else aborted++;
		} catch (error) {
			errors.push(`${item.upload_id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (errors.length) throw new Error(`abort stale uploads failed: ${errors.join("; ")}`);
	return { aborted };
}
async function handleDirectRelease(request, env, ctx, url) {
	if (!releaseKeyOk(env, request)) return jsonResponse(401, { error: "unauthorized" });
	if (!env.FILES) return jsonResponse(503, { error: "files unavailable" });
	const closed = await mediaGuard(env, ctx);
	if (closed) return closed;
	const path = url.pathname;
	const now = requestNowMs(request, env);
	if (path === "/api/releases/direct/init" && request.method === "POST") {
		let m;
		try { m = await request.json(); } catch { return jsonResponse(400, { error: "invalid JSON" }); }
		const meta = validReleaseMeta(m);
		if (meta.error) return jsonResponse(400, { error: meta.error });
		let key = "";
		for (let i = 0; i < 5; i++) {
			const candidate = `releases/${meta.platform}/${crypto.randomUUID()}-${meta.filename}`;
			if (!(await env.FILES.head(candidate))) { key = candidate; break; }
		}
		if (!key) return jsonResponse(503, { error: "could not allocate release key" });
		const upload = await env.FILES.createMultipartUpload(key, {
			httpMetadata: { contentType: "application/octet-stream" },
			customMetadata: { platform: meta.platform, version: meta.version, version_code: String(meta.version_code), filename: meta.filename, size: String(meta.size) },
		});
		const begun = await releaseUploadCall(env, ctx, now, {
			action: "begin", upload_id: upload.uploadId, key,
			platform: meta.platform, version: meta.version, version_code: meta.version_code, size: meta.size, filename: meta.filename,
		});
		if (begun.status !== 201) {
			try { await upload.abort(); } catch {}
			const h = begun.retryAfter ? { "retry-after": begun.retryAfter } : {};
			if (begun.json) return jsonResponse(begun.status, begun.json, h);
			return jsonResponse(begun.status || 503, { error: "upload init failed" }, h);
		}
		return jsonResponse(201, { upload_id: upload.uploadId, key, part_size: RELEASE_PART_SIZE });
	}
	if (path === "/api/releases/direct/part" && request.method === "PUT") {
		const key = url.searchParams.get("key") ?? "";
		const uploadId = url.searchParams.get("upload_id") ?? "";
		const partNo = Number(url.searchParams.get("part"));
		if (!key.startsWith("releases/") || key.includes("..") || !uploadId || !Number.isInteger(partNo) || partNo < 1 || partNo > 10000) return jsonResponse(400, { error: "bad part" });
		const lookup = await releaseUploadCall(env, ctx, now, { action: "lookup", upload_id: uploadId });
		if (lookup.status === 404) return jsonResponse(404, { error: "unknown upload" });
		if (lookup.status !== 200 || !lookup.json) {
			const h = lookup.retryAfter ? { "retry-after": lookup.retryAfter } : {};
			return jsonResponse(lookup.status || 503, lookup.json ?? { error: "upload lookup failed" }, h);
		}
		const intent = lookup.json;
		if (intent.key !== key) return jsonResponse(409, { error: "upload key mismatch" });
		if (intent.status !== "pending") return jsonResponse(410, { error: `upload ${intent.status}` });
		if (intent.expired) return jsonResponse(410, { error: "upload expired" });
		const bytes = await request.arrayBuffer();
		if (bytes.byteLength === 0 || bytes.byteLength > RELEASE_PART_MAX) return jsonResponse(400, { error: "bad part size" });
		const upload = env.FILES.resumeMultipartUpload(key, uploadId);
		const uploaded = await upload.uploadPart(partNo, bytes);
		return jsonResponse(200, { partNumber: partNo, etag: uploaded.etag });
	}
	if (path === "/api/releases/direct/complete" && request.method === "POST") {
		let m;
		try { m = await request.json(); } catch { return jsonResponse(400, { error: "invalid JSON" }); }
		const meta = validReleaseMeta(m);
		if (meta.error) return jsonResponse(400, { error: meta.error });
		const uploadId = String(m?.upload_id ?? "");
		const parts = Array.isArray(m?.parts) ? m.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })) : [];
		if (!uploadId || parts.length === 0 || parts.some((p) => !Number.isInteger(p.partNumber) || p.partNumber < 1 || !p.etag)) return jsonResponse(400, { error: "bad parts" });
		const lookup = await releaseUploadCall(env, ctx, now, { action: "lookup", upload_id: uploadId });
		if (lookup.status === 404) return jsonResponse(404, { error: "unknown upload" });
		if (lookup.status !== 200 || !lookup.json) {
			const h = lookup.retryAfter ? { "retry-after": lookup.retryAfter } : {};
			return jsonResponse(lookup.status || 503, lookup.json ?? { error: "upload lookup failed" }, h);
		}
		const intent = lookup.json;
		if (intent.platform !== meta.platform || intent.version !== meta.version || Number(intent.version_code) !== meta.version_code || intent.filename !== meta.filename) {
			return jsonResponse(409, { error: "upload metadata mismatch" });
		}
		if (Number(intent.size) !== meta.size) return jsonResponse(400, { error: "size mismatch" });
		if (typeof m?.key === "string" && m.key !== intent.key) return jsonResponse(409, { error: "upload key mismatch" });
		if (intent.status === "completed") {
			let stored = null;
			try { stored = JSON.parse(intent.response || ""); } catch {}
			if (stored && typeof stored === "object") return jsonResponse(201, stored);
			return jsonResponse(201, { version: intent.version, sha256: "" });
		}
		if (intent.status !== "pending") return jsonResponse(410, { error: `upload ${intent.status}` });
		if (intent.expired) return jsonResponse(410, { error: "upload expired" });
		const upload = env.FILES.resumeMultipartUpload(intent.key, uploadId);
		let obj;
		try { obj = await upload.complete(parts); } catch { return jsonResponse(400, { error: "complete failed" }); }
		if (obj.size !== meta.size) {
			await releaseUploadCall(env, ctx, now, { action: "fail", upload_id: uploadId, error: "size mismatch" });
			return jsonResponse(400, { error: "size mismatch" });
		}
		const got = await env.FILES.get(intent.key);
		if (!got) {
			await releaseUploadCall(env, ctx, now, { action: "fail", upload_id: uploadId, error: "upload lost" });
			return jsonResponse(500, { error: "upload lost" });
		}
		const { sha256, size } = await streamSha256(got.body);
		if (size !== meta.size) {
			await releaseUploadCall(env, ctx, now, { action: "fail", upload_id: uploadId, error: "size mismatch" });
			return jsonResponse(400, { error: "size mismatch" });
		}
		const headers = {
			"content-type": "application/json",
			"x-vchat-inside": env.SIGNING_KEY ?? "",
			"x-vchat-now": String(Math.floor(now / 1000)),
			"x-vchat-now-ms": String(now),
			"x-vchat-request-id": crypto.randomUUID(),
		};
		const record = new Request("http://vchat/api/_inside/release", {
			method: "POST", headers,
			body: JSON.stringify({ platform: intent.platform, version: intent.version, version_code: intent.version_code, size: meta.size, sha256, blob_key: intent.key, filename: intent.filename, upload_id: uploadId }),
		});
		const res = await app.fetch(record, env, ctx);
		const text = await res.text();
		if (res.status < 200 || res.status >= 300) {
			await releaseUploadCall(env, ctx, now, { action: "fail", upload_id: uploadId, error: `release record status ${res.status}` });
			const h = { "content-type": "application/json" };
			const ra = res.headers.get("retry-after");
			if (ra) h["retry-after"] = ra;
			return new Response(text, { status: res.status, headers: h });
		}
		return new Response(text, { status: 201, headers: { "content-type": "application/json" } });
	}
	return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}


function webOrigin(env, which) {
	if (which === "old") return (env.WEB_OLD_ORIGIN || "https://chat.crowdersoup.com").replace(/\/$/, "");
	return (env.WEB_NEW_ORIGIN || "https://chat.crowder.cloud").replace(/\/$/, "");
}
function originHost(origin) {
	try { return new URL(origin).hostname; } catch { return ""; }
}
async function gunzipBase64(b64) {
	const bin = atob(b64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function serveWebApp(request, env, url, isOld) {
	const mod = await import("./web_assets.mjs");
	const assets = mod.default;
	const oldOrigin = webOrigin(env, "old");
	const newOrigin = webOrigin(env, "new");
	const csp = (isOld ? assets.oldCsp : assets.newCsp)
		.replace("https://vchat.crowdersoup.com", (env.VCHAT_OLD_API_ORIGIN || "https://vchat.crowdersoup.com").replace(/\/$/, ""))
		.replace("https://chat-api.crowder.cloud", (env.VCHAT_NEW_API_ORIGIN || "https://chat-api.crowder.cloud").replace(/\/$/, ""));
	const baseHeaders = () => {
		const h = new Headers();
		h.set("content-security-policy", csp);
		h.set("strict-transport-security", "max-age=31536000");
		h.set("x-content-type-options", "nosniff");
		h.set("referrer-policy", "no-referrer");
		h.set("cross-origin-opener-policy", "same-origin");
		h.set("cross-origin-resource-policy", "same-origin");
		h.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
		return h;
	};
	if (url.pathname === "/healthz") {
		const h = baseHeaders();
		h.set("content-type", "text/plain");
		h.set("cache-control", "no-cache");
		return new Response(request.method === "HEAD" ? null : "ok", { status: 200, headers: h });
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		const h = baseHeaders();
		h.set("allow", "GET, HEAD");
		h.set("content-type", "text/plain; charset=utf-8");
		return new Response("Method Not Allowed\n", { status: 405, headers: h });
	}
	let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
	if (rel === "") rel = "index.html";
	let asset = null;
	let lookupRel = rel;
	const getAsset = (name) => {
		if (isOld && name === "index.html") return { html: assets.oldIndex.replaceAll("__VCHAT_NEW_ORIGIN__", newOrigin.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")), type: "text/html; charset=utf-8" };
		if (!isOld && name === "index.html") return { html: assets.newIndex, type: "text/html; charset=utf-8" };
		if (Object.prototype.hasOwnProperty.call(assets.files, name)) return { asset: assets.files[name] };
		const own = isOld ? assets.oldFiles : assets.newFiles;
		if (Object.prototype.hasOwnProperty.call(own, name)) return { asset: own[name] };
		return null;
	};
	let found = getAsset(lookupRel);
	if (!found && !lookupRel.endsWith("/")) {
		const alt = getAsset(lookupRel + "/index.html");
		if (alt) { found = alt; lookupRel = lookupRel + "/index.html"; }
	}
	if (!found && lookupRel.endsWith("/")) found = getAsset(lookupRel + "index.html");
	if (!found) {
		const h = baseHeaders();
		h.set("content-type", "text/plain; charset=utf-8");
		h.set("cache-control", "no-cache");
		return new Response("Not Found\n", { status: 404, headers: h });
	}
	const h = baseHeaders();
	h.set("cache-control", lookupRel.startsWith("_app/immutable/") ? "public, max-age=31536000, immutable" : "no-cache");
	let body;
	if (found.html !== undefined) {
		h.set("content-type", found.type);
		body = new TextEncoder().encode(found.html);
		h.set("content-length", String(body.length));
		return new Response(request.method === "HEAD" ? null : body, { status: 200, headers: h });
	}
	const a = found.asset;
	h.set("content-type", a.type);
	h.set("content-length", String(a.size));
	if (request.method === "HEAD") return new Response(null, { status: 200, headers: h });
	body = await gunzipBase64(a.gz);
	return new Response(body, { status: 200, headers: h });
}

function sentryStoreUrl(dsn) {
	try {
		const u = new URL(dsn);
		if (!u.protocol.startsWith("http") || !u.username) return "";
		const segs = u.pathname.split("/").filter(Boolean);
		const project = segs.pop();
		if (!project) return "";
		const prefix = segs.length ? "/" + segs.join("/") : "";
		return `${u.protocol}//${u.host}${prefix}/api/${project}/store/`;
	} catch { return ""; }
}

async function reportScheduledFailure(env, job, status, body, error, nowMs) {
	const dsn = (env.SENTRY_DSN ?? "").trim();
	if (!dsn) return false;
	const endpoint = sentryStoreUrl(dsn);
	if (!endpoint) return false;
	const key = decodeURIComponent(new URL(dsn).username);
	const message = error || (status ? `status ${status}` : "job failed");
	const event = {
		event_id: crypto.randomUUID().replaceAll("-", ""),
		timestamp: nowMs / 1000,
		platform: "javascript",
		level: "error",
		logger: "vchat.scheduled",
		environment: env.SENTRY_ENVIRONMENT || "production",
		release: env.SENTRY_RELEASE || undefined,
		transaction: `scheduled ${job}`,
		fingerprint: ["vchat", "scheduled", job],
		tags: { component: "scheduled", job },
		exception: { values: [{ type: "ScheduledJobError", value: `scheduled ${job} failed: ${message}`, mechanism: { type: "generic", handled: true } }] },
		extra: { job, status, response: String(body ?? "").slice(0, 2000), error: message },
	};
	try {
		const res = await fetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-sentry-auth": `Sentry sentry_version=7, sentry_key=${key}, sentry_client=vchat-worker/1.0`,
			},
			body: JSON.stringify(event),
		});
		try { await res.text(); } catch {}
		return res.ok;
	} catch { return false; }
}

async function recordScheduledJob(env, ctx, nowMs, job, ok, status, error) {
	try {
		const headers = {
			"content-type": "application/json",
			"x-cron-key": env.CRON_KEY ?? "",
			"x-vchat-now": String(Math.floor(nowMs / 1000)),
			"x-vchat-now-ms": String(nowMs),
			"x-vchat-request-id": crypto.randomUUID(),
		};
		const request = new Request("http://vchat/api/_cron", {
			method: "POST", headers,
			body: JSON.stringify({ action: "job_record", job, ok, status, error: error ?? "" }),
		});
		const res = await app.fetch(request, env, ctx);
		try { await res.text(); } catch {}
	} catch {}
}

async function runScheduled(event, env, ctx, opts = {}) {
	const nowMs = opts.nowMs ?? (event && event.scheduledTime) ?? Date.now();
	const state = await loadState(env, ctx);
	// Before it is opened too: its export would be of a half-loaded app, and the backup would take it for a good one.
	if (state.ok && (state.closed || !state.finalized)) return { ok: true, closed: true, failed: [], jobs: [] };
	const jobs = event && event.cron === "0 3 * * *" ? ["prune", "cleanup", "export", "alarm"] : state.export_asked ? ["export", "alarm"] : ["alarm"];
	const results = [];
	const failed = [];
	for (const action of jobs) {
		let ok = false, status = 0, text = "", err = "";
		try {
			const headers = {
				"content-type": "application/json",
				"x-cron-key": env.CRON_KEY ?? "",
				"x-vchat-now": String(Math.floor(nowMs / 1000)),
				"x-vchat-now-ms": String(nowMs),
				"x-vchat-request-id": crypto.randomUUID(),
			};
			if (opts.testFaults && opts.testFaults[action]) headers["x-vchat-fault"] = String(opts.testFaults[action]);
			await testHoldGate(env, "POST", "/api/_cron");
			const request = new Request("http://vchat/api/_cron", { method: "POST", headers, body: JSON.stringify({ action }) });
			const res = await app.fetch(request, env, ctx);
			status = res.status;
			try { text = await res.text(); } catch {}
			ok = status >= 200 && status < 300;
			if (!ok) err = `status ${status}`;
		} catch (error) {
			err = error instanceof Error ? error.message : String(error);
		}
		if (action === "cleanup") {
			try {
				await abortStaleUploads(env, ctx, nowMs);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (ok) {
					ok = false;
					status = 500;
					err = msg;
				} else {
					err = err ? `${err}; ${msg}` : msg;
				}
			}
		}
		// The other timer, or the operator, was first. That run says how it went.
		if (action === "export" && status === 409) { console.log("vchat: an export is running already"); continue; }
		await recordScheduledJob(env, ctx, nowMs, action, ok, status, err);
		if (!ok) {
			failed.push(action);
			await reportScheduledFailure(env, action, status, text, err, nowMs);
		}
		results.push({ job: action, ok, status, error: err });
	}
	return { ok: failed.length === 0, failed, jobs: results };
}

function gateExempt(path) {
	if (path === "/healthz") return true;
	if (path.startsWith("/api/_load/") || path.startsWith("/api/_cron") || path.startsWith("/api/_ops") || path.startsWith("/api/_inside") || path.startsWith("/api/_test")) return true;
	return false;
}
async function loadState(env, ctx) {
	const now = Date.now();
	const headers = {
		"x-load-key": env.LOAD_KEY ?? "",
		"x-vchat-now": String(Math.floor(now / 1000)),
		"x-vchat-now-ms": String(now),
		"x-vchat-request-id": crypto.randomUUID(),
	};
	try {
		const res = await app.fetch(new Request("http://vchat/api/_load/status", { method: "POST", headers }), env, ctx);
		if (res.status !== 200) return { ok: false, finalized: false, closed: false };
		const v = await res.json();
		return { ok: true, finalized: v?.finalized === true, closed: v?.closed === true, export_asked: v?.export_asked === true };
	} catch { return { ok: false, finalized: false, closed: false }; }
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (env.TEST_MODE === "1" && url.pathname.startsWith("/api/_test/hold")) {
			if (request.method === "POST" && url.pathname === "/api/_test/hold") return armTestHold(request, env);
			return testHoldControl(request, env, url);
		}
		if (request.method !== "OPTIONS" && !gateExempt(url.pathname)) {
			const state = await loadState(env, ctx);
			if (!state.ok || !state.finalized || state.closed) {
				const closed = new Response(JSON.stringify({ error: state.closed ? "closed" : "loading" }), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after": "60", "cache-control": "no-store" },
				});
				return wrapResponse(request, closed, env, url);
			}
		}
		await testHoldGate(env, request.method, url.pathname);
		const oldHost = originHost(webOrigin(env, "old"));
		const newHost = originHost(webOrigin(env, "new"));
		if (oldHost && (url.hostname === oldHost || url.hostname === newHost)) {
			try {
				return await serveWebApp(request, env, url, url.hostname === oldHost);
			} catch (error) {
				return new Response("Internal Server Error\n", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
			}
		}
		if (url.pathname === "/healthz") {
			return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
		}
		if (url.pathname.startsWith("/static/")) {
			return serveStatic(request, url);
		}
		if (url.pathname.startsWith("/api/releases/direct")) {
			try {
				const res = await handleDirectRelease(request, env, ctx, url);
				return wrapResponse(request, res, env, url);
			} catch (error) {
				const res = jsonResponse(500, { error: "upload failed" });
				return wrapResponse(request, res, env, url);
			}
		}
		if (url.pathname === "/api/releases" && request.method === "POST") {
			const len = Number(request.headers.get("content-length") ?? "0");
			if (Number.isFinite(len) && len > RELEASE_SIMPLE_MAX + 1024 * 1024) {
				const res = jsonResponse(413, { error: "too big; use /api/releases/direct/init" });
				return wrapResponse(request, res, env, url);
			}
		}
		if (url.pathname === "/api/events") {
			return handleEvents(request, env, ctx, url);
		}
		if (url.pathname.startsWith("/files/")) {
			try {
				const res = await serveFile(request, env, ctx, url);
				return wrapResponse(request, res, env, url);
			} catch (error) {
				const res = new Response("Internal Server Error\n", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
				return wrapResponse(request, res, env, url);
			}
		}
		if (request.method === "OPTIONS" && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/_local_blobs/") || url.pathname.startsWith("/files/"))) {
			return preflight(request, env, url);
		}
		if (url.pathname === "/api/_test/scheduled" && env.TEST_MODE === "1") {
			const key = request.headers.get("x-test-key") ?? "";
			if (!env.TEST_KEY || key !== env.TEST_KEY) return new Response("Not Found\n", { status: 404 });
			if (request.method !== "POST") return new Response("Method Not Allowed\n", { status: 405 });
			let opts = {};
			try { opts = await request.json(); } catch { return jsonResponse(400, { error: "invalid JSON" }); }
			const result = await runScheduled({ cron: opts.cron, scheduledTime: opts.nowMs }, env, ctx, opts);
			return jsonResponse(result.failed.length ? 500 : 200, result);
		}
		const test = env.TEST_MODE === "1";
		const requestId = (test && request.headers.get("x-vchat-test-request-id")) || crypto.randomUUID();
		const drop = test ? request.headers.get("x-vchat-test-drop") : null;
		const transient = test ? Number(request.headers.get("x-vchat-test-transient") ?? "0") || 0 : 0;
		const transientAfter = test ? Number(request.headers.get("x-vchat-test-transient-after") ?? "0") || 0 : 0;
		const headers = forwardedHeaders(request, env, requestId);
		const noBody = request.method === "GET" || request.method === "HEAD";
		let body = noBody ? undefined : await request.arrayBuffer();
		if (url.pathname === "/api/_load/verify" && request.method === "POST" && env.LOAD_KEY && request.headers.get("x-load-key") === env.LOAD_KEY) {
			let asked = {};
			try { asked = JSON.parse(dec.decode(body)); } catch {}
			try { body = enc.encode(JSON.stringify({ ...asked, release_files: await releaseFiles(env) })).buffer; }
			catch { return wrapResponse(request, jsonResponse(503, { error: "the release files couldn't be read" }), env, url); }
			headers.delete("content-length");
		}
		const attempt = () => app.fetch(new Request(request.url, {
			method: request.method, headers: new Headers(headers),
			body: body === undefined ? undefined : body.slice(0),
		}), env, ctx);

		if (drop === "internal") {
			const first = await attempt();
			try { await first.body?.cancel(); } catch {}
			const second = await attempt();
			return wrapResponse(request, second, env, url);
		}
		if (drop === "external") {
			const lost = await attempt();
			try { await lost.body?.cancel(); } catch {}
			const fail = new Response("Internal Server Error\n", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
			return wrapResponse(request, fail, env, url);
		}
		let response;
		try {
			// Retry the same request id (so receipts make it idempotent) on a thrown app/object
			// error or a 500 whose handler says the object call failed, pausing in between.
			response = await withRetry(async (i) => {
				if (transient > 0 && i < transient) throw new Error("simulated reset before object");
				const got = await attempt();
				if (transientAfter > 0 && i < transientAfter) {
					try { await got.body?.cancel(); } catch {}
					throw new Error("simulated reset after object");
				}
				return got;
			}, {
				shouldRetry: (res) => res.status === 500 && res.headers.get("x-vchat-retry") === "1",
			});
		} catch {
			response = new Response("Internal Server Error\n", {
				status: 500, headers: { "content-type": "text/plain; charset=utf-8" },
			});
		}
		return wrapResponse(request, response, env, url);
	},
	async scheduled(event, env, ctx) {
		const result = await runScheduled(event, env, ctx);
		if (result.failed.length) {
			throw new Error(`scheduled jobs failed: ${result.failed.join(", ")}`);
		}
	},
};
