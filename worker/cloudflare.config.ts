import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "vchat",
		compatibilityDate: "2026-12-22",
		entrypoint: "./worker.js",
		exports: { Store: exports.durableObject({ storage: "sqlite" }) },
		env: {
			WEB_ORIGIN: bindings.text(process.env.VCHAT_WEB_ORIGIN ?? "http://localhost:5175"),
			TEST_MODE: bindings.text(process.env.VCHAT_TEST_MODE ?? "0"),
			FILES: bindings.r2({ name: process.env.VCHAT_FILES_BUCKET ?? "vchat-files" }),
			SIGNING_KEY: bindings.text(process.env.SIGNING_KEY ?? ""),
			FCM_SERVICE_ACCOUNT: bindings.text(process.env.FCM_SERVICE_ACCOUNT ?? ""),
			RELEASE_UPLOAD_KEY: bindings.text(process.env.VCHAT_RELEASE_UPLOAD_KEY ?? ""),
			LOAD_KEY: bindings.text(process.env.VCHAT_LOAD_KEY ?? ""),
			CRON_KEY: bindings.text(process.env.VCHAT_CRON_KEY ?? ""),
			VCHAT_OLD_API_ORIGIN: bindings.text(process.env.VCHAT_OLD_API_ORIGIN ?? "https://vchat.crowdersoup.com"),
			VCHAT_NEW_API_ORIGIN: bindings.text(process.env.VCHAT_NEW_API_ORIGIN ?? "https://chat-api.crowder.cloud"),
			WEB_ORIGINS: bindings.text(process.env.WEB_ORIGINS ?? "https://chat.crowdersoup.com,https://chat.crowder.cloud"),
			OIDC_ISSUER: bindings.text(process.env.OIDC_ISSUER ?? process.env.POCKET_ID_URL ?? ""),
			OIDC_CLIENT_ID: bindings.text(process.env.OIDC_CLIENT_ID ?? process.env.POCKET_ID_CLIENT_ID ?? ""),
			OIDC_CLIENT_SECRET: bindings.text(process.env.OIDC_CLIENT_SECRET ?? process.env.POCKET_ID_CLIENT_SECRET ?? ""),
		},
	},
});
