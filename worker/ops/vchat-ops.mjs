#!/usr/bin/env node
// Laptop commands replacing the Django admin pages. Usage:
//   VCHAT_SERVER=https://chat-api.crowder.cloud VCHAT_OPS_KEY=... node ops/vchat-ops.mjs list-users
//   ... create-device handle --name "laptop CLI" --platform cli --create-user
//   ... approve-login CODE handle --create-user
//   ... revoke-device ID | list-devices [handle] | list-logins | list-groups
//   ... link-account handle ISSUER SUB | unlink-account ISSUER SUB | send-push handle
//   ... jobs | job-status (last success/failure per scheduled job)
//   ... prune | cleanup | export (needs VCHAT_CRON_KEY)
const args = process.argv.slice(2);
const cmd = args.shift() ?? "";
const server = (process.env.VCHAT_SERVER ?? "").replace(/\/$/, "");
if (!server) { console.error("set VCHAT_SERVER"); process.exit(2); }
function flag(name, hasValue = true) {
	const i = args.indexOf(name);
	if (i < 0) return hasValue ? undefined : false;
	if (!hasValue) { args.splice(i, 1); return true; }
	const v = args[i + 1];
	args.splice(i, 2);
	return v;
}
const name = flag("--name");
const platform = flag("--platform");
const createUser = flag("--create-user", false);
async function ops(body) {
	const key = process.env.VCHAT_OPS_KEY ?? "";
	if (!key) { console.error("set VCHAT_OPS_KEY"); process.exit(2); }
	const res = await fetch(`${server}/api/_ops`, { method: "POST", headers: { "content-type": "application/json", "x-ops-key": key }, body: JSON.stringify(body) });
	const text = await res.text();
	let data; try { data = JSON.parse(text); } catch { data = text; }
	console.log(typeof data === "string" ? data : JSON.stringify(data, null, 2));
	if (!res.ok) process.exit(1);
}
async function cron(action) {
	const key = process.env.VCHAT_CRON_KEY ?? "";
	if (!key) { console.error("set VCHAT_CRON_KEY"); process.exit(2); }
	const res = await fetch(`${server}/api/_cron`, { method: "POST", headers: { "content-type": "application/json", "x-cron-key": key }, body: JSON.stringify({ action }) });
	const text = await res.text();
	console.log(text);
	if (!res.ok) process.exit(1);
}
if (cmd === "list-users") await ops({ action: "list_users" });
else if (cmd === "list-devices") await ops({ action: "list_devices", handle: args[0] ?? "" });
else if (cmd === "revoke-device") await ops({ action: "revoke_device", device_id: args[0] ?? "" });
else if (cmd === "list-logins") await ops({ action: "list_logins" });
else if (cmd === "list-groups") await ops({ action: "list_groups" });
else if (cmd === "create-device") await ops({ action: "create_device", handle: args[0] ?? "", name: name ?? "CLI", platform: platform ?? "cli", create_user: Boolean(createUser) });
else if (cmd === "approve-login") await ops({ action: "approve_login", code: args[0] ?? "", handle: args[1] ?? "", create_user: Boolean(createUser) });
else if (cmd === "link-account") await ops({ action: "link_account", handle: args[0] ?? "", issuer: args[1] ?? "", sub: args[2] ?? "" });
else if (cmd === "unlink-account") await ops({ action: "unlink_account", issuer: args[0] ?? "", sub: args[1] ?? "" });
else if (cmd === "send-push") await ops({ action: "send_push", handle: args[0] ?? "" });
else if (cmd === "jobs" || cmd === "job-status" || cmd === "cron-status") await ops({ action: "job_status" });
else if (cmd === "prune" || cmd === "cleanup" || cmd === "export") await cron(cmd);
else { console.error("unknown command"); process.exit(2); }
