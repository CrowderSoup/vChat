// The Worker: vChat's Artery app. Adds time/request-id/fault headers the Blood app reads,
// CORS/security headers Artery 0.3 has no hook for, and local test hooks.
import app, { Store } from "./build/worker.js";
import { withRetry } from "./edge/retry.mjs";

export { Store };

function addSecurity(headers, url) {
	headers.set("x-content-type-options", "nosniff");
	headers.set("referrer-policy", "strict-origin-when-cross-origin");
	headers.set("cross-origin-opener-policy", "same-origin");
	headers.set("x-frame-options", "DENY");
	if (url.protocol === "https:") headers.set("strict-transport-security", "max-age=31536000");
}

function wrapResponse(original, response, env, url) {
	const out = new Headers(response.headers);
	out.delete("x-vchat-retry");
	const allowed = env.WEB_ORIGIN ?? "";
	const api = url.pathname.startsWith("/api/") || url.pathname.startsWith("/_local_blobs/");
	if (api) {
		const vary = out.get("vary");
		out.set("vary", vary ? `${vary}, Origin` : "Origin");
		const origin = original.headers.get("origin");
		if (allowed && origin === allowed) out.set("access-control-allow-origin", allowed);
	}
	addSecurity(out, url);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers: out });
}

function preflight(request, env, url) {
	const allowed = env.WEB_ORIGIN ?? "";
	const origin = request.headers.get("origin");
	const method = request.headers.get("access-control-request-method");
	const headers = new Headers({ vary: "Origin", "content-type": "text/html; charset=utf-8" });
	if (allowed && origin === allowed && method && ["GET", "POST", "PUT"].includes(method)) {
		headers.set("access-control-allow-methods", "GET, POST, PUT");
		headers.set("access-control-allow-headers", "Authorization, Content-Type");
		headers.set("access-control-max-age", "7200");
		headers.set("access-control-allow-origin", allowed);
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
		"x-vchat-now", "x-vchat-now-ms", "x-vchat-request-id", "x-vchat-fault", "x-vchat-allow-origin",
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

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname === "/healthz") {
			return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
		}
		if (request.method === "OPTIONS" && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/_local_blobs/"))) {
			return preflight(request, env, url);
		}
		const test = env.TEST_MODE === "1";
		const requestId = (test && request.headers.get("x-vchat-test-request-id")) || crypto.randomUUID();
		const drop = test ? request.headers.get("x-vchat-test-drop") : null;
		const transient = test ? Number(request.headers.get("x-vchat-test-transient") ?? "0") || 0 : 0;
		const transientAfter = test ? Number(request.headers.get("x-vchat-test-transient-after") ?? "0") || 0 : 0;
		const headers = forwardedHeaders(request, env, requestId);
		const noBody = request.method === "GET" || request.method === "HEAD";
		const body = noBody ? undefined : await request.arrayBuffer();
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
};
