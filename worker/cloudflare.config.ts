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
		},
	},
});
