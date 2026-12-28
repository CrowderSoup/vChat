// The Worker as it runs in the tests and rehearsals, with what the simulator does otherwise than Cloudflare. Around the app, not in it.
// - R2 refuses an empty cursor when listing (error 10023, trial of 2026-12-28); the simulator takes it.
// - With `objectDelay` (ms) each call to the object is answered that much later, as from a Worker in another place. They are told at
//   /__object: how many of each operation, and the longest one of each.
export const asCloudflare = (objectDelay) => `import app, { Store } from "./worker.js"; export { Store };
const r2 = (b) => new Proxy(b, { get: (t, k) => k === "list" ? async (o) => { if (o?.cursor === "") throw new Error("list: Continuation token is not valid. (10023)"); return t.list(o); } : typeof t[k] === "function" ? t[k].bind(t) : t[k] });
let seen = {};
const slow = (stub) => new Proxy(stub, { get: (t, k) => k !== "artery" ? (typeof t[k] === "function" ? t[k].bind(t) : t[k]) : async (method, args, name) => {
	const at = Date.now(), out = await t.artery(method, args, name), ms = Date.now() - at;
	const op = method === "write" ? JSON.parse(args.split("\\n")[0]) : method, s = seen[op] ??= { calls: 0, longest: 0 };
	s.calls++; s.longest = Math.max(s.longest, ms);
	await new Promise((r) => setTimeout(r, ${Number(objectDelay ?? 0)}));
	return out;
} });
const objects = (ns) => ({ idFromName: (n) => ns.idFromName(n), idFromString: (n) => ns.idFromString(n), get: (id) => slow(ns.get(id)) });
const of = (env, ctx) => ({ ...env, FILES: r2(env.FILES)${objectDelay === undefined ? "" : ", STORE: objects(ctx.exports.Store)"} });
export default {
	fetch(req, env, ctx) { if (new URL(req.url).pathname === "/__object") { const s = seen; seen = {}; return Response.json(s); } return app.fetch(req, of(env, ctx), ctx); },
	scheduled(e, env, ctx) { return app.scheduled(e, of(env, ctx), ctx); },
};`;
