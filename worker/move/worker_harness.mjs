#!/usr/bin/env node
// Local Worker + R2 S3 bridge for the move rehearsal.
// Runs the real worker.js in Miniflare (SQLite Durable Object + local R2) and
// exposes (1) an HTTP proxy for the vChat CLI and move.py load routes and
// (2) a tiny path-style S3 HTTP bridge backed by the same Miniflare R2 bucket
// so boto3 (used by move.py for Spaces/R2) can copy objects into the real
// Worker R2 binding without a Cloudflare account.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { asCloudflare } from "../dev/as_cloudflare.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const args = process.argv.slice(2);
let portArg = 0;
let s3PortArg = 0;
let persist = null;
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--port") portArg = Number(args[++i]);
	else if (args[i] === "--s3-port") s3PortArg = Number(args[++i]);
	else if (args[i] === "--persist") persist = args[++i];
}

const env = {
	WEB_ORIGIN: { type: "text", value: "http://localhost:5175" },
	FILES: { type: "r2", name: "vchat-files" },
	SIGNING_KEY: { type: "text", value: "move-signing-key-0123456789abcdef0123456789abcdef" },
	RELEASE_UPLOAD_KEY: { type: "text", value: "move-release-key" },
	LOAD_KEY: { type: "text", value: "move-load-key" },
	CRON_KEY: { type: "text", value: "move-cron-key" },
	OPS_KEY: { type: "text", value: "move-ops-key" },
	OIDC_ISSUER: { type: "text", value: "https://id.rehearsal" },
	OIDC_CLIENT_ID: { type: "text", value: "vchat-client" },
	OIDC_CLIENT_SECRET: { type: "text", value: "secret" },
	VCHAT_OLD_API_ORIGIN: { type: "text", value: "http://127.0.0.1" },
	VCHAT_NEW_API_ORIGIN: { type: "text", value: "http://127.0.0.1" },
	WEB_OLD_ORIGIN: { type: "text", value: "http://old.invalid" },
	WEB_NEW_ORIGIN: { type: "text", value: "http://new.invalid" },
};
const oidcKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const oidcJwk = oidcKey.publicKey.export({ format: "jwk" });
oidcJwk.kid = "rehearsal-k1";
oidcJwk.alg = "RS256";
oidcJwk.use = "sig";
let oidcClaims = {};
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const oidcOutbound = async (request) => {
	const u = new URL(request.url);
	if (u.hostname !== "id.rehearsal") return new Response("no", { status: 404 });
	if (u.pathname === "/.well-known/openid-configuration") {
		return Response.json({
			issuer: "https://id.rehearsal",
			authorization_endpoint: "https://id.rehearsal/authorize",
			token_endpoint: "https://id.rehearsal/token",
			userinfo_endpoint: "https://id.rehearsal/userinfo",
			jwks_uri: "https://id.rehearsal/jwks.json",
		});
	}
	if (u.pathname === "/jwks.json") return Response.json({ keys: [oidcJwk] });
	if (u.pathname === "/token" && request.method === "POST") {
		const form = new URLSearchParams(await request.text());
		if (form.get("grant_type") !== "authorization_code" || !form.get("code_verifier")) return Response.json({ error: "bad" }, { status: 400 });
		const now = Math.floor(Date.now() / 1000);
		const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "rehearsal-k1" }));
		const claims = {
			iss: "https://id.rehearsal", aud: "vchat-client", iat: now, exp: now + 600,
			nonce: oidcClaims.nonce || "",
			sub: oidcClaims.sub || "sub-newbie", email: oidcClaims.email || "newbie@example.com",
			email_verified: true, name: oidcClaims.name || "Newbie",
			given_name: oidcClaims.given_name || "Newbie", preferred_username: oidcClaims.preferred_username || "newbie",
		};
		const body = b64u(JSON.stringify(claims));
		const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), oidcKey.privateKey).toString("base64url");
		return Response.json({ access_token: "access-1", token_type: "Bearer", id_token: `${head}.${body}.${sig}` });
	}
	if (u.pathname === "/userinfo") {
		if (request.headers.get("authorization") !== "Bearer access-1") return new Response("{}", { status: 401 });
		return Response.json({
			sub: oidcClaims.sub || "sub-newbie", email: oidcClaims.email || "newbie@example.com",
			email_verified: true, name: oidcClaims.name || "Newbie",
			given_name: oidcClaims.given_name || "Newbie", preferred_username: oidcClaims.preferenced_username || oidcClaims.preferred_username || "newbie",
		});
	}
	return new Response("no", { status: 404 });
};
const opts = {
	workers: [{
		dev: { outboundService: { type: "fetcher", handler: oidcOutbound } },
		config: {
			name: "vchat",
			compatibilityDate: "2026-12-22",
			env,
			exports: { Store: { type: "durable-object", storage: "sqlite" } },
			manifest: {
				mainModule: "as_cloudflare.js",
				modules: {
					"as_cloudflare.js": { type: "esm", contents: asCloudflare(process.env.VCHAT_DELAY === "1" ? 25 : undefined) },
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
};
if (persist) opts.resourcePersistencePath = persist;
const mf = new Miniflare(opts);
await mf.ready;
const r2 = await mf.getR2Bucket("FILES");

const dec = new TextDecoder();
const enc = new TextEncoder();
const xmlEsc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const md5hex = (buf) => crypto.createHash("md5").update(buf).digest("hex");

async function readBody(req) {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	return Buffer.concat(chunks);
}
function objectEtag(obj) {
	return obj.etag || obj.httpEtag || `"${obj.size}-${obj.uploaded ? obj.uploaded.getTime() : obj.uploaded}"`;
}

// VCHAT_DELAY=1: every answer as late as the trial on Cloudflare saw it from the laptop (2026-12-27), so that a rehearsal
// shows what a move costs there. Here everything answers at once, which hides a loop that asks for one thing after another.
const later = (ms) => process.env.VCHAT_DELAY === "1" ? new Promise((r) => setTimeout(r, ms)) : null;
let s3Now = 0, s3Most = 0;
const proxy = http.createServer(async (req, res) => {
	try {
		await later(180);
		if (req.url === "/__s3") { res.end(String(s3Most)); s3Most = 0; return; }
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const buf = Buffer.concat(chunks);
		if (req.url === "/__oidc/claims" && req.method === "POST") {
			oidcClaims = JSON.parse(buf.toString("utf8") || "{}");
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end("{}");
			return;
		}
		// Cloudflare turns away programs that call themselves Python (error 1010) before the Worker sees anything.
		if (/^python/i.test(req.headers["user-agent"] ?? "") || !req.headers["user-agent"]) { res.statusCode = 403; res.end("error code: 1010"); return; }
		if (req.url === "/__cron" && req.method === "POST") {
			// The nightly trigger, through the Worker's own scheduled().
			const out = await (await mf.getWorker()).scheduled({ cron: req.headers["x-cron"] ?? "0 3 * * *", scheduledTime: new Date() });
			res.end(JSON.stringify(out));
			return;
		}
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (v === undefined) continue;
			if (["host", "connection", "content-length", "accept-encoding"].includes(k.toLowerCase())) continue;
			headers.set(k, Array.isArray(v) ? v.join(", ") : v);
		}
		const r = await mf.dispatchFetch(`http://127.0.0.1:${proxy.address().port}${req.url}`, {
			method: req.method,
			headers,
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

const s3 = http.createServer(async (req, res) => {
	s3Most = Math.max(s3Most, ++s3Now);
	res.on("close", () => s3Now--);
	try {
		await later({ PUT: 900, GET: 100 }[req.method] ?? 60);
		const u = new URL(req.url, `http://127.0.0.1:${s3.address().port}`);
		const segs = u.pathname.split("/").filter(Boolean);
		const bucket = segs.shift() ?? "";
		const key = decodeURIComponent(segs.join("/"));
		const isList = !key && req.method === "GET" && (u.searchParams.get("list-type") === "2" || u.searchParams.has("prefix"));
		if (isList) {
			const prefix = u.searchParams.get("prefix") ?? "";
			const listed = await r2.list({ prefix, limit: 1000, cursor: u.searchParams.get("continuation-token") ?? undefined });
			const parts = [];
			for (const obj of listed.objects) {
				const modified = obj.uploaded instanceof Date ? obj.uploaded.toISOString() : new Date(obj.uploaded ?? 0).toISOString();
				parts.push(`<Contents><Key>${xmlEsc(obj.key)}</Key><LastModified>${modified}</LastModified><ETag>${xmlEsc(objectEtag(obj))}</ETag><Size>${obj.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`);
			}
			const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEsc(bucket)}</Name><Prefix>${xmlEsc(prefix)}</Prefix><KeyCount>${parts.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>${listed.truncated}</IsTruncated>${listed.truncated ? `<NextContinuationToken>${xmlEsc(listed.cursor)}</NextContinuationToken>` : ""}${parts.join("")}</ListBucketResult>`;
			res.statusCode = 200;
			res.setHeader("content-type", "application/xml");
			res.end(xml);
			return;
		}
		if (!key) {
			res.statusCode = 404;
			res.end("not found");
			return;
		}
		if (req.method === "PUT") {
			const body = await readBody(req);
			const etag = md5hex(body);
			await r2.put(key, body, {
				httpMetadata: { contentType: req.headers["content-type"] || "application/octet-stream" },
			});
			res.statusCode = 200;
			res.setHeader("etag", `"${etag}"`);
			res.end();
			return;
		}
		if (req.method === "DELETE") {
			await r2.delete(key);
			res.statusCode = 204;
			res.end();
			return;
		}
		if (req.method === "HEAD") {
			const obj = await r2.head(key);
			if (!obj) {
				res.statusCode = 404;
				res.setHeader("content-type", "application/xml");
				res.end();
				return;
			}
			res.statusCode = 200;
			res.setHeader("content-length", String(obj.size));
			res.setHeader("etag", objectEtag(obj));
			res.setHeader("content-type", obj.httpMetadata?.contentType ?? "application/octet-stream");
			res.end();
			return;
		}
		if (req.method === "GET") {
			const obj = await r2.get(key);
			if (!obj) {
				res.statusCode = 404;
				res.setHeader("content-type", "application/xml");
				res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>`);
				return;
			}
			const data = Buffer.from(await obj.arrayBuffer());
			res.statusCode = 200;
			res.setHeader("content-length", String(data.length));
			res.setHeader("etag", objectEtag(obj));
			res.setHeader("content-type", obj.httpMetadata?.contentType ?? "application/octet-stream");
			res.end(data);
			return;
		}
		res.statusCode = 405;
		res.end("method not allowed");
	} catch (e) {
		res.statusCode = 500;
		res.setHeader("content-type", "application/xml");
		res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>${xmlEsc(String(e?.message ?? e))}</Message></Error>`);
	}
});

await new Promise((resolve) => proxy.listen(portArg, "127.0.0.1", resolve));
await new Promise((resolve) => s3.listen(s3PortArg, "127.0.0.1", resolve));
const out = {
	port: proxy.address().port,
	s3_port: s3.address().port,
	s3_endpoint: `http://127.0.0.1:${s3.address().port}`,
	worker_url: `http://127.0.0.1:${proxy.address().port}`,
};
console.log(`READY ${JSON.stringify(out)}`);

async function shutdown() {
	try { proxy.close(); } catch {}
	try { s3.close(); } catch {}
	try { await mf.dispose(); } catch {}
	process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.stdin.on("end", shutdown);
process.stdin.resume();
