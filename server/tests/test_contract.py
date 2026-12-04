"""The real client against this server: core/crates/vchat-cli, end to end.

Runs only when VCHAT_CLI points at a built `vchat` binary (CI's core
workflow builds it):

    cd core && cargo build -p vchat-cli
    cd server && VCHAT_CLI=$PWD/../core/target/debug/vchat uv run pytest tests/test_contract.py
"""

import json
import os
import subprocess

import pytest

from apps.devices.models import Device, hash_secret, new_token
from apps.mls.models import Envelope

CLI = os.environ.get("VCHAT_CLI", "")
pytestmark = [
    pytest.mark.skipif(not CLI, reason="set VCHAT_CLI to a built vchat binary"),
    pytest.mark.django_db(transaction=True),
]


class Device_:
    def __init__(self, user, state, live_server):
        self.token = new_token()
        Device.objects.create(user=user, name="CLI", platform="cli", token_hash=hash_secret(self.token))
        self.state = state
        self.server = live_server.url

    def run(self, *args, ok=True):
        result = subprocess.run(
            [CLI, "--state", str(self.state), *args],
            env={**os.environ, "VCHAT_SERVER": self.server, "VCHAT_TOKEN": self.token},
            capture_output=True,
            text=True,
            timeout=60,
        )
        if ok:
            assert result.returncode == 0, result.stderr
        return [json.loads(line) for line in result.stdout.splitlines() if line.strip()]

    def sync(self):
        return self.run("sync")

    def bodies(self, events):
        return [e["message"]["body"] for e in events if e["event"] == "message"]


@pytest.fixture
def pair(live_server, tmp_path, django_user_model):
    aaron = django_user_model.objects.create_user("aaron", first_name="Aaron")
    avery = django_user_model.objects.create_user("AveryQuinn", first_name="Avery")
    a = Device_(aaron, tmp_path / "aaron", live_server)
    z = Device_(avery, tmp_path / "avery", live_server)
    # Register both (keys + key packages) before anyone starts a chat.
    assert a.run("whoami")[0]["handle"] == "aaron"
    assert z.run("whoami")[0]["handle"] == "AveryQuinn"
    return a, z


def test_dm_both_ways_and_nothing_readable_on_the_server(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    a.run("send", "@AveryQuinn", "milk + eggs? CANARY-1")
    events = z.sync()
    assert events[0]["event"] == "chat_started" and events[0]["chat"]["peer_handle"] == "aaron"
    assert z.bodies(events) == ["milk + eggs? CANARY-1"]
    z.run("send", chat["id"], "got it CANARY-2")
    assert a.bodies(a.sync()) == ["got it CANARY-2"]
    # Everything delivered was acknowledged and dropped...
    assert Envelope.objects.count() == 0
    # ...and nothing readable was ever stored: a message waiting right now isn't either.
    a.run("send", "@AveryQuinn", "CANARY-3")
    stored = b"".join(bytes(e.data) for e in Envelope.objects.all())
    assert stored and b"CANARY" not in stored
    assert a.run("epoch", "@AveryQuinn") == z.run("epoch", chat["id"]) == [{"epoch": 1}]


def test_racing_commits_resolve(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    z.sync()
    a.run("update", chat["id"])
    # Avery hasn't seen Aaron's commit: hers is stale, the server says 409,
    # she syncs and retries.
    assert z.run("update", chat["id"]) == [{"epoch": 3}]
    a.sync()
    a.run("send", chat["id"], "after the race")
    assert z.bodies(z.sync()) == ["after the race"]
    z.run("send", chat["id"], "me too")
    assert a.bodies(a.sync()) == ["me too"]


def test_offline_device_catches_up_in_order(pair):
    a, z = pair
    a.run("dm", "AveryQuinn")
    for i in range(120):
        a.run("send", "@AveryQuinn", f"msg {i}")
    assert z.bodies(z.sync()) == [f"msg {i}" for i in range(120)]


def test_sending_into_a_moved_on_group_syncs_and_retries(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    z.sync()
    z.run("update", chat["id"])  # epoch 2; Aaron is still at 1
    a.run("send", chat["id"], "sent from a stale epoch")
    assert z.bodies(z.sync()) == ["sent from a stale epoch"]


def test_unknown_person(pair):
    a, _ = pair
    a.run("dm", "nobody", ok=False)


def test_outbox_survives_being_offline(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    online = a.server
    a.server = "http://127.0.0.1:9"  # nothing listens there
    [queued] = a.run("queue", chat["id"], "sent while offline")
    assert queued["state"] == "pending"
    assert a.run("flush") == []  # still offline: stays pending
    [summary] = a.run("summaries")[0]
    assert summary["last"]["state"] == "pending"
    a.server = online
    [sent] = a.run("flush")
    assert sent["id"] == queued["id"] and sent["state"] == "sent"
    assert z.bodies(z.sync()) == ["sent while offline"]


def test_unread_counts(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    a.run("send", chat["id"], "one")
    a.run("send", chat["id"], "two")
    z.sync()
    [[summary]] = z.run("summaries")
    assert summary["unread"] == 2 and summary["last"]["body"] == "two"
    assert summary["chat"]["title"] == "Aaron"
    z.run("read", chat["id"])
    assert z.run("summaries")[0][0]["unread"] == 0
