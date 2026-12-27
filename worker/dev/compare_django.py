"""Old Django reference trace for worker/dev/compare.mjs (made-up data, temp SQLite)."""
import base64
import json
import os
import sys

db = sys.argv[1]
os.environ.update({
    "DATABASE_URL": f"sqlite:///{db}",
    "DEBUG": "1",
    "SECRET_KEY": "compare-only",
    "ALLOWED_HOSTS": "testserver,localhost,127.0.0.1",
    "WEB_ORIGIN": "http://localhost:5175",
    "PUBLIC_URL": "http://localhost:8000",
    "DJANGO_SETTINGS_MODULE": "config.settings",
})
sys.path.insert(0, os.getcwd())
import django
django.setup()
from django.core.management import call_command
from django.test import Client
from django.contrib.auth import get_user_model
from apps.devices.models import Device, hash_secret

call_command("migrate", verbosity=0, interactive=False)
User = get_user_model()
users = {}
for name, first in [("alice", "Alice"), ("bob", "Bob"), ("carol", "")]:
    users[name] = User.objects.create_user(username=name, first_name=first)
tokens = {n: f"vct_compare_{n}" for n in users}
devices = {}
for n in users:
    devices[n] = Device.objects.create(user=users[n], name="Compare Phone", platform="android", token_hash=hash_secret(tokens[n]))

client = Client()

def b64(x):
    return base64.b64encode(x if isinstance(x, bytes) else x.encode()).decode()

def call(method, path, body=None, token=None):
    headers = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if method == "GET":
        r = client.get(path, headers=headers)
    elif method == "POST":
        r = client.post(path, data=body if body is not None else {}, content_type="application/json", headers=headers)
    elif method == "PUT":
        r = client.put(path, data=body if body is not None else {}, content_type="application/json", headers=headers)
    else:
        r = client.generic(method, path, data=json.dumps(body or {}), content_type="application/json", headers=headers)
    try:
        parsed = json.loads(r.content.decode())
    except Exception:
        parsed = None
    return {"status": r.status_code, "json": parsed, "allow": r.headers.get("Allow"), "content_type": r.headers.get("Content-Type")}

out = {}
KT = b64(b"\x04" + b"k" * 64)
GID = b64(b"compare-group")
BOB = str(devices["bob"].id)
out["me"] = call("GET", "/api/me", token=tokens["alice"])
out["register_key"] = call("POST", "/api/devices/current/mls", {"signature_key": KT}, tokens["alice"])
out["register_key_again"] = call("POST", "/api/devices/current/mls", {"signature_key": KT}, tokens["alice"])
out["register_key_diff"] = call("POST", "/api/devices/current/mls", {"signature_key": b64(b"\x04" + b"z" * 64)}, tokens["alice"])
out["keypackages_get"] = call("GET", "/api/keypackages", token=tokens["alice"])
out["keypackages_post"] = call("POST", "/api/keypackages", {"key_packages": [b64(b"kp1"), b64(b"kp2")], "last_resort": b64(b"last")}, tokens["alice"])
out["keypackages_get2"] = call("GET", "/api/keypackages", token=tokens["alice"])
out["claim"] = call("POST", "/api/keypackages/claim", {"handle": "alice"}, tokens["bob"])
out["claim_unknown"] = call("POST", "/api/keypackages/claim", {"handle": "nobody"}, tokens["bob"])
out["claim_self"] = call("POST", "/api/keypackages/claim", {"handle": "alice"}, tokens["alice"])
out["user_other"] = call("GET", "/api/users/alice", token=tokens["bob"])
out["user_own"] = call("GET", "/api/users/Alice", token=tokens["alice"])
out["user_missing"] = call("GET", "/api/users/nobody", token=tokens["bob"])
out["group_create"] = call("POST", "/api/groups", {"group_id": GID}, tokens["alice"])
out["group_create_again"] = call("POST", "/api/groups", {"group_id": GID}, tokens["alice"])
out["commit_add"] = call("POST", "/api/groups/commit", {"group_id": GID, "epoch": 0, "commit": b64(b"c1"), "welcome": b64(b"w1"), "add_devices": [BOB]}, tokens["alice"])
out["commit_stale"] = call("POST", "/api/groups/commit", {"group_id": GID, "epoch": 0, "commit": b64(b"c1"), "welcome": b64(b"w1"), "add_devices": [BOB]}, tokens["alice"])
out["commit_unknown_dev"] = call("POST", "/api/groups/commit", {"group_id": GID, "epoch": 1, "commit": b64(b"c2"), "welcome": b64(b"w2"), "add_devices": ["00000000-0000-0000-0000-000000000000"]}, tokens["alice"])
out["message"] = call("POST", "/api/groups/messages", {"group_id": GID, "epoch": 1, "data": b64(b"hello"), "message_id": "m1"}, tokens["alice"])
out["sync_bob"] = call("GET", "/api/sync?after=0", token=tokens["bob"])
out["delivered_before"] = call("POST", "/api/delivered", {"ids": ["m1"]}, tokens["alice"])
last = out["sync_bob"]["json"]["envelopes"][-1]["id"]
out["ack_bob"] = call("POST", "/api/ack", {"up_to": last}, tokens["bob"])
out["sync_bob_after"] = call("GET", "/api/sync?after=0", token=tokens["bob"])
out["delivered_after"] = call("POST", "/api/delivered", {"ids": ["m1"]}, tokens["alice"])
out["message_stale"] = call("POST", "/api/groups/messages", {"group_id": GID, "epoch": 0, "data": b64(b"x")}, tokens["alice"])
out["message_outsider"] = call("POST", "/api/groups/messages", {"group_id": GID, "epoch": 1, "data": b64(b"x")}, tokens["carol"])
out["wait"] = call("POST", "/api/users/bob/wait", {}, tokens["alice"])
out["wait_self"] = call("POST", "/api/users/alice/wait", {}, tokens["alice"])
out["me_no_token"] = call("GET", "/api/me")
out["me_post_no_token"] = call("POST", "/api/me", {})
out["groups_get"] = call("GET", "/api/groups")
out["keypackages_put"] = call("PUT", "/api/keypackages", {}, tokens["alice"])
out["login_start_invalid"] = call("POST", "/api/login/start", {"platform": "toaster"})
out["login_start_ok"] = call("POST", "/api/login/start", {"platform": "android", "name": "Compare Phone"})
out["login_poll_unknown"] = call("POST", "/api/login/poll", {"device_code": "nope"})
out["login_poll_missing"] = call("POST", "/api/login/poll", {})
out["bad_json"] = call("POST", "/api/groups", {}, tokens["alice"])
out["bad_group_id"] = call("POST", "/api/groups", {"group_id": "not base64!!"}, tokens["alice"])
out["bad_epoch"] = call("POST", "/api/groups/messages", {"group_id": GID, "epoch": -1, "data": b64(b"x")}, tokens["alice"])
out["revoke_self_404"] = call("POST", f"/api/devices/{devices['alice'].id}/revoke", {}, tokens["alice"])
out["bad_uuid_revoke"] = call("POST", "/api/devices/not-a-uuid/revoke", {}, tokens["alice"])
out["leave_carol"] = call("POST", "/api/groups/leave", {"group_id": GID}, tokens["carol"])
out["health"] = call("GET", "/healthz")
print(json.dumps(out))
