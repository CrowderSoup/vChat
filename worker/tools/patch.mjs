// Toolchain pinned by vSuite-blood/common: artery-workers 0.3.0 plus the WebCrypto patch.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = path.join(root, "node_modules", "artery-workers");
const cryptoAt = path.join(pkg, "artery", "crypto.blood");
const hostAt = path.join(pkg, "artery_host", "host.blood");
const shimAt = path.join(pkg, "js", "shim.mjs");
const patchFile = path.join(root, "patches", "artery-crypto.patch");
if (!existsSync(pkg)) {
	console.error("vchat patch: node_modules/artery-workers missing; run npm install first");
	process.exit(1);
}
if (!existsSync(cryptoAt) || !readFileSync(hostAt, "utf8").includes("artery.Crypto.Live")) {
	execFileSync("patch", ["-p1", "-d", pkg, "-i", patchFile], { stdio: "inherit" });
}
if (!existsSync(cryptoAt) || !readFileSync(shimAt, "utf8").includes("artery_crypto")) {
	console.error("vchat patch: artery-workers is still missing crypto after patching");
	process.exit(1);
}
