// Applies the one patch vsuite still needs on artery-workers 0.3.0: WebCrypto + HMAC
// (crypto, sign/verify, seal/unseal, random, hmac, constant-time equal). R2 put_all from
// vPages' older pin is NOT carried: 0.3.0 has no caller for it here (see README).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = path.join(root, "node_modules", "artery-workers");
const cryptoAt = path.join(pkg, "artery", "crypto.blood");
const hostAt = path.join(pkg, "artery_host", "host.blood");
const patchFile = path.join(root, "patches", "artery-crypto.patch");
if (!existsSync(pkg)) {
	console.error("vsuite patch: node_modules/artery-workers missing; run npm install first");
	process.exit(1);
}
if (!existsSync(cryptoAt) || !readFileSync(hostAt, "utf8").includes("artery.Crypto.Live") || !readFileSync(cryptoAt, "utf8").includes("wait_ms") || !readFileSync(path.join(pkg, "js", "shim.mjs"), "utf8").includes("async wait")) {
	execFileSync("patch", ["-p1", "-d", pkg, "-i", patchFile], { stdio: "inherit" });
}
const shim = readFileSync(path.join(pkg, "js", "shim.mjs"), "utf8");
if (!readFileSync(hostAt, "utf8").includes("artery.Crypto.Live") || !readFileSync(cryptoAt, "utf8").includes("wait_ms") || !readFileSync(path.join(pkg, "js", "shim.mjs"), "utf8").includes("async wait") || !shim.includes("artery_crypto") || !existsSync(cryptoAt)) {
	console.error("vsuite patch: artery-workers is still missing crypto after patching");
	process.exit(1);
}
