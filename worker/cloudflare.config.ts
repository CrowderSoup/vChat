import { bindings, defineConfig, exports } from "cf/config";

// The addresses: names that are this Worker's own, and old names (pattern as in "old.example/*") that only reach it once their DNS goes through Cloudflare.
const list = (s?: string) => (s || "").split(/[\s,]+/).filter(Boolean);
const domains = list(process.env.VCHAT_DOMAINS), routes = list(process.env.VCHAT_ROUTES);

export default defineConfig({
	worker: {
		name: process.env.VCHAT_WORKER_NAME ?? "vchat", // another name is another, empty object: port/RESTORE.md
		compatibilityDate: "2026-12-22",
		entrypoint: "./worker.js",
		...(domains.length ? { domains, workersDev: false, previewUrls: false } : {}),
		exports: { Store: exports.durableObject({ storage: "sqlite" }) },
		// Every minute: fallback dispatch/alarm. Nightly 03:00 UTC: prune, R2 clean-up and export.
		triggers: [
			...routes.map((pattern) => ({ type: "fetch" as const, pattern })),
			{ type: "scheduled", schedule: "* * * * *" },
			{ type: "scheduled", schedule: "0 3 * * *" },
		],
		env: {
			WEB_ORIGIN: bindings.text(process.env.VCHAT_WEB_ORIGIN ?? "http://localhost:5175"),
			FILES: bindings.r2({ name: process.env.VCHAT_FILES_BUCKET ?? "vchat-files" }),
			// Secrets are only named here; their values are set on the Worker, never in this file.
			SIGNING_KEY: bindings.secret(),
			FCM_SERVICE_ACCOUNT: bindings.secret(),
			RELEASE_UPLOAD_KEY: bindings.secret(),
			LOAD_KEY: bindings.secret(),
			CRON_KEY: bindings.secret(),
			OPS_KEY: bindings.secret(),
			VCHAT_OLD_API_ORIGIN: bindings.text(process.env.VCHAT_OLD_API_ORIGIN ?? "https://vchat.crowdersoup.com"),
			VCHAT_NEW_API_ORIGIN: bindings.text(process.env.VCHAT_NEW_API_ORIGIN ?? "https://chat-api.crowder.cloud"),
			WEB_ORIGINS: bindings.text(process.env.WEB_ORIGINS ?? "https://chat.crowdersoup.com,https://chat.crowder.cloud"),
			WEB_OLD_ORIGIN: bindings.text(process.env.VCHAT_WEB_OLD_ORIGIN ?? "https://chat.crowdersoup.com"),
			WEB_NEW_ORIGIN: bindings.text(process.env.VCHAT_WEB_NEW_ORIGIN ?? "https://chat.crowder.cloud"),
			OIDC_ISSUER: bindings.text(process.env.OIDC_ISSUER ?? process.env.POCKET_ID_URL ?? ""),
			OIDC_CLIENT_ID: bindings.text(process.env.OIDC_CLIENT_ID ?? process.env.POCKET_ID_CLIENT_ID ?? ""),
			OIDC_CLIENT_SECRET: bindings.secret(),
			SENTRY_DSN: bindings.secret(),
			SENTRY_ENVIRONMENT: bindings.text(process.env.SENTRY_ENVIRONMENT ?? "production"),
			SENTRY_RELEASE: bindings.text(process.env.SENTRY_RELEASE ?? ""),
		},
	},
});
