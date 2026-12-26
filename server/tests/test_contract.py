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
from apps.mls.models import Envelope, GroupMember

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


def test_space_channels_mentions(pair):
    a, z = pair
    [space] = a.run("space", "Household")
    assert space["kind"] == "space" and space["title"] == "Household"
    [[general]] = a.run("channels", space["id"])
    assert general["title"] == "general" and general["space"] == space["id"]

    a.run("invite", space["id"], "AveryQuinn")
    z.sync()
    [[z_space]] = z.run("spaces")
    assert z_space["title"] == "Household"
    [[z_general]] = z.run("channels", z_space["id"])
    assert z_general["title"] == "general"
    assert z.run("members", z_space["id"]) == [["AveryQuinn", "aaron"]]

    a.run("send", general["id"], "dinner? @AveryQuinn")
    [event] = [e for e in z.sync() if e["event"] == "message"]
    assert event["message"]["mentions"] == ["AveryQuinn"]

    # A channel Avery makes reaches Aaron, named and in the space.
    [groceries] = z.run("channel", z_space["id"], "Groceries")
    assert groceries["title"] == "groceries"
    a.sync()
    titles = sorted(c["title"] for c in a.run("channels", space["id"])[0])
    assert titles == ["general", "groceries"]
    z.run("send", groceries["id"], "milk")
    assert a.bodies(a.sync()) == ["milk"]

    # Summaries carry the space's name; the space itself isn't a chat.
    [summaries] = a.run("summaries")
    assert {s["chat"]["kind"] for s in summaries} == {"channel"}
    assert {s["space_title"] for s in summaries} == {"Household"}

    a.run("rename", groceries["id"], "shopping list")
    z.sync()
    assert "shopping-list" in [c["title"] for c in z.run("channels", z_space["id"])[0]]


def test_photos_are_encrypted_end_to_end(pair, tmp_path, settings):
    a, z = pair
    settings.PUBLIC_URL = a.server  # no bucket here: blob URLs point back at the test server
    [chat] = a.run("dm", "AveryQuinn")
    picture = tmp_path / "sunrise.jpg"
    picture.write_bytes(b"\xff\xd8 JPEG CANARY-PHOTO " * 200)
    [sent] = a.run("photo", chat["id"], str(picture), "Sunrise on the run")
    assert sent["kind"] == "photo" and sent["body"] == "Sunrise on the run" and sent["photo"]["blob"]
    [event] = [e for e in z.sync() if e["event"] == "message"]
    assert event["message"]["photo"]["sha256"] == sent["photo"]["sha256"]
    out = tmp_path / "got.jpg"
    z.run("getphoto", event["message"]["id"], str(out))
    assert out.read_bytes() == picture.read_bytes()
    # The bucket only ever had ciphertext.
    from pathlib import Path

    stored = b"".join(p.read_bytes() for p in Path(settings.BLOB_LOCAL_DIR).rglob("*") if p.is_file())
    assert stored and b"CANARY-PHOTO" not in stored


def test_reactions(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    [sent] = a.run("send", chat["id"], "tacos tonight?")
    z.sync()
    [reacted] = z.run("react", sent["id"], "❤️")
    assert reacted["reactions"] == [{"emoji": "❤️", "handles": ["AveryQuinn"]}]
    events = a.sync()
    assert {"event": "reaction", "chat": chat["id"], "message": sent["id"]} in events
    [[mine]] = a.run("messages", chat["id"])
    assert mine["reactions"] == [{"emoji": "❤️", "handles": ["AveryQuinn"]}]
    # Reactions aren't messages: not in the chat, not unread, not the preview.
    assert [m["body"] for m in a.run("messages", chat["id"])[0]] == ["tacos tonight?"]
    [[summary]] = a.run("summaries")
    assert summary["unread"] == 0 and summary["last"]["body"] == "tacos tonight?"
    # Reacting again with the same emoji takes it back, for everyone.
    assert z.run("react", sent["id"], "❤️")[0]["reactions"] == []
    a.sync()
    assert a.run("messages", chat["id"])[0][0]["reactions"] == []


def test_linking_a_second_device(pair, live_server, tmp_path, django_user_model):
    a, z = pair
    [dm] = a.run("dm", "AveryQuinn")
    [space] = a.run("space", "Household")
    a.run("invite", space["id"], "AveryQuinn")
    z.sync()

    # Aaron signs in on a computer: it's in nothing yet, and shows a code.
    laptop = Device_(django_user_model.objects.get(username="aaron"), tmp_path / "laptop", live_server)
    [code] = laptop.run("code")
    assert code["awaiting"] is True and len(code["code"]) == 7

    # His phone sees it waiting, with the same code (the key the server holds is the laptop's).
    [pending] = a.run("devices")
    assert len(pending) == 1 and pending[0]["code"] == code["code"] and pending[0]["platform"] == "cli"
    a.run("approve", pending[0]["id"])
    assert a.run("devices") == [[]]

    # The laptop now has the DM and the space's channel, named.
    laptop.sync()
    assert laptop.run("code")[0]["awaiting"] is False
    chats = {c["kind"]: c for c in laptop.run("chats")[0]}
    assert chats["dm"]["peer_handle"] == "AveryQuinn"
    assert chats["channel"]["title"] == "general"

    # Avery's message reaches both of Aaron's devices; the laptop's reply
    # reaches her and shows on his phone as his own.
    z.run("send", dm["id"], "both of you?")
    assert a.bodies(a.sync()) == ["both of you?"]
    assert laptop.bodies(laptop.sync()) == ["both of you?"]
    laptop.run("send", dm["id"], "yep, from the laptop")
    assert z.bodies(z.sync()) == ["yep, from the laptop"]
    [event] = [e for e in a.sync() if e["event"] == "message"]
    assert event["message"]["outgoing"] is True


def test_not_me_signs_the_device_out(pair, live_server, tmp_path, django_user_model):
    a, _ = pair
    a.run("dm", "AveryQuinn")
    intruder = Device_(django_user_model.objects.get(username="aaron"), tmp_path / "intruder", live_server)
    intruder.run("whoami")
    [[pending]] = a.run("devices")
    a.run("reject", pending["id"])
    intruder.run("sync", ok=False)  # signed out


def test_approving_before_any_chats_then_making_a_space(live_server, tmp_path, django_user_model):
    # Aaron's real first evening: phone with no chats, approves the computer,
    # then makes a space. The computer stops waiting and gets the space.
    aaron = django_user_model.objects.create_user("aaron", first_name="Aaron")
    phone = Device_(aaron, tmp_path / "phone", live_server)
    phone.run("whoami")
    laptop = Device_(aaron, tmp_path / "laptop", live_server)
    assert laptop.run("code")[0]["awaiting"] is True
    [[pending]] = phone.run("devices")
    phone.run("approve", pending["id"])
    assert laptop.run("code")[0]["awaiting"] is False  # no chats yet, but approved

    [space] = phone.run("space", "CPU")
    laptop.sync()
    assert [(c["kind"], c["title"]) for c in laptop.run("chats")[0]] == [("channel", "general")]
    assert [s["title"] for s in laptop.run("spaces")[0]] == ["CPU"]
    # And the other way: a channel the computer makes reaches the phone.
    laptop.run("channel", space["id"], "builds")
    phone.sync()
    assert "builds" in {c["title"] for c in phone.run("chats")[0]}


def test_inviting_someone_before_they_install(pair, live_server, tmp_path, django_user_model):
    a, z = pair
    dad = django_user_model.objects.create_user("Dad", first_name="Dad")
    [space] = a.run("space", "Crowders")
    assert a.run("invite", space["id"], "Dad") == [{"added": False}]
    assert a.run("waiting", space["id"]) == [["Dad"]]
    [dm] = a.run("dm", "Dad")  # a DM waits for him too
    assert dm["peer_handle"] == "Dad"
    a.run("send", dm["id"], "get vChat!")
    # Nobody at all: still an error.
    a.run("invite", space["id"], "nobody", ok=False)

    # Dad installs it. Aaron's next sync adds him everywhere he was invited.
    d = Device_(dad, tmp_path / "dad", live_server)
    d.run("whoami")
    a.sync()
    assert a.run("waiting", space["id"]) == [[]]
    d.sync()
    kinds = sorted((c["kind"], c["title"]) for c in d.run("chats")[0])
    assert ("channel", "general") in kinds and [s["title"] for s in d.run("spaces")[0]] == ["Crowders"]
    assert any(k == "dm" for k, _ in kinds)
    a.run("send", dm["id"], "there you are")
    assert d.bodies(d.sync()) == ["there you are"]  # no history before he joined


def test_a_chat_missing_your_other_device_gets_it(live_server, tmp_path, django_user_model):
    # Older versions made chats without your approved devices (Aaron's two
    # CPU spaces). The next sync adds them.
    import sqlite3

    aaron = django_user_model.objects.create_user("aaron", first_name="Aaron")
    phone = Device_(aaron, tmp_path / "phone", live_server)
    phone.run("whoami")
    laptop = Device_(aaron, tmp_path / "laptop", live_server)
    laptop.run("whoami")
    [[pending]] = phone.run("devices")
    phone.run("space", "CPU")  # laptop still pending: left out, rightly
    laptop.sync()
    assert laptop.run("spaces") == [[]]
    # Approved the way an older version did: only in the phone's own records.
    [db] = (tmp_path / "phone").glob("*.db")
    with sqlite3.connect(db) as conn:
        conn.execute("UPDATE vchat_own_devices SET state = 'approved' WHERE device_id = ?", (pending["id"],))
    phone.sync()
    laptop.sync()
    assert [s["title"] for s in laptop.run("spaces")[0]] == ["CPU"]
    assert [c["title"] for c in laptop.run("chats")[0]] == ["general"]
    assert laptop.run("code")[0]["awaiting"] is False  # the phone told the server too


def test_leaving_a_space_you_are_alone_in(live_server, tmp_path, django_user_model):
    # Aaron's spare CPU: leaving on the phone removes it from the computer too.
    aaron = django_user_model.objects.create_user("aaron", first_name="Aaron")
    phone = Device_(aaron, tmp_path / "phone", live_server)
    phone.run("whoami")
    laptop = Device_(aaron, tmp_path / "laptop", live_server)
    laptop.run("whoami")
    [[pending]] = phone.run("devices")
    phone.run("approve", pending["id"])
    [keep] = phone.run("space", "CPU")
    [spare] = phone.run("space", "CPU")
    laptop.sync()
    assert len(laptop.run("spaces")[0]) == 2
    phone.run("leave", spare["id"])
    assert [s["id"] for s in phone.run("spaces")[0]] == [keep["id"]]
    assert len(phone.run("chats")[0]) == 1
    events = laptop.sync()
    assert sum(1 for e in events if e["event"] == "chat_left") == 2  # the space and its #general
    assert [s["id"] for s in laptop.run("spaces")[0]] == [keep["id"]]
    assert len(laptop.run("chats")[0]) == 1
    laptop.sync()  # nothing left over for the gone chats
    # The server dropped the empty groups.
    from apps.mls.models import Group

    assert not Group.objects.filter(id=spare["id"]).exists()


def test_leaving_a_shared_space(pair, live_server, tmp_path):
    a, z = pair
    [space] = a.run("space", "Household")
    a.run("invite", space["id"], "AveryQuinn")
    z.sync()
    [general] = [c for c in z.run("chats")[0] if c["kind"] == "channel"]
    z.run("leave", space["id"])
    assert z.run("spaces") == [[]]
    a.sync()  # Aaron's device takes her out of the groups
    assert a.run("members", space["id"]) == [["aaron"]]
    # He can still talk there, and she gets nothing.
    a.run("send", general["id"], "just me now")
    assert z.bodies(z.sync()) == []


def test_a_link_card_travels_in_the_message(pair):
    a, z = pair
    [dm] = a.run("dm", "AveryQuinn")
    z.sync()
    card = {"url": "https://youtu.be/x", "title": "A " + "very " * 100 + "long title", "site": "YouTube", "image": "AAAA"}
    [sent] = a.run("send-card", dm["id"], "watch https://youtu.be/x", json.dumps(card))
    assert sent["link"]["site"] == "YouTube"
    [event] = [e for e in z.sync() if e["event"] == "message"]
    link = event["message"]["link"]
    assert link["url"] == "https://youtu.be/x" and link["image"] == "AAAA"
    assert len(link["title"]) == 300 and link["title"].endswith("…")  # clipped to the limit
    # A card for a link that isn't in the text, or isn't a web link, is dropped.
    [sent] = a.run("send-card", dm["id"], "no link here", json.dumps(card))
    assert sent["link"] is None
    bad = {"url": "javascript:alert(1)", "title": "x"}
    [sent] = a.run("send-card", dm["id"], "javascript:alert(1)", json.dumps(bad))
    assert sent["link"] is None


def test_several_photos_in_one_message(pair, tmp_path, settings):
    a, z = pair
    settings.PUBLIC_URL = a.server
    [chat] = a.run("dm", "AveryQuinn")
    files = []
    for n in range(3):
        picture = tmp_path / f"zoo{n}.jpg"
        picture.write_bytes(f"JPEG ZOO-{n} ".encode() * 100)
        files.append(picture)
    [sent] = a.run("photos", chat["id"], *map(str, files), "--", "Zoo day")
    assert sent["body"] == "Zoo day" and len(sent["photos"]) == 3
    # The first is also the single photo older versions read.
    assert sent["photo"] == sent["photos"][0]
    [event] = [e for e in z.sync() if e["event"] == "message"]
    got = event["message"]
    assert [p["sha256"] for p in got["photos"]] == [p["sha256"] for p in sent["photos"]]
    for n, picture in enumerate(files):
        out = tmp_path / f"got{n}.jpg"
        z.run("getphoto", got["id"], str(out), str(n))
        assert out.read_bytes() == picture.read_bytes()


def test_a_reply_quotes_the_message(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    [question] = a.run("send", chat["id"], "Pizza Friday or the new Thai place? " + "x" * 100)
    z.sync()
    [reply] = z.run("reply", chat["id"], question["id"], "Thai!")
    assert reply["reply_to"] == question["id"]
    assert reply["reply_preview"]["sender"] == "aaron"
    assert reply["reply_preview"]["text"].startswith("Pizza Friday") and len(reply["reply_preview"]["text"]) == 80
    [event] = [e for e in a.sync() if e["event"] == "message"]
    assert event["message"]["reply_to"] == question["id"]
    assert event["message"]["reply_preview"] == reply["reply_preview"]
    # The original is on this device: the quote is from it, not the sender's word.
    assert event["message"]["reply_found"] is True
    [msgs] = a.run("messages", chat["id"])
    assert [m["reply_found"] for m in msgs] == [False, True]
    # A message this device doesn't have isn't quoted.
    [plain] = z.run("reply", chat["id"], "no-such-message", "hm")
    assert plain["reply_to"] is None and plain["reply_preview"] is None and plain["reply_found"] is False


def test_delivered_marks(pair, live_server, tmp_path, django_user_model):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    [sent] = a.run("send", chat["id"], "on my way")
    assert sent["state"] == "sent" and sent["delivered"] is False
    assert a.run("delivered") == []  # not on her phone yet
    z.sync()
    # The server only knew the message's id, never what it said.
    from apps.mls.models import Delivery

    assert list(Delivery.objects.values_list("message_id", flat=True)) == [sent["id"]]
    assert a.run("delivered") == [{"event": "delivered", "chat": chat["id"], "message": sent["id"]}]
    [[mine]] = a.run("messages", chat["id"])
    assert mine["delivered"] is True
    assert a.run("delivered") == []  # once
    # Her messages to him aren't his to mark; reactions don't get one.
    z.run("send", chat["id"], "drive safe")
    z.run("react", sent["id"], "❤️")
    events = a.sync()
    assert not [e for e in events if e["event"] == "delivered"]
    assert Delivery.objects.count() == 2  # his message and hers, not the reaction
    # A sync picks up ✓✓ too (an app that was closed when it happened).
    [again] = a.run("send", chat["id"], "see you soon")
    z.sync()
    assert {"event": "delivered", "chat": chat["id"], "message": again["id"]} in a.sync()


def test_typing_is_accepted_and_never_stored(pair):
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    z.sync()
    before = Envelope.objects.count()
    z.run("typing", chat["id"])
    assert Envelope.objects.count() == before


def test_a_signed_out_device_is_taken_out_of_the_chats(pair, tmp_path, live_server, django_user_model):
    """New messages mustn't be encrypted to a device that was signed out."""
    a, z = pair
    [chat] = a.run("dm", "AveryQuinn")
    a.run("send", "@AveryQuinn", "hi")
    z.sync()
    laptop = Device_(django_user_model.objects.get(username="aaron"), tmp_path / "laptop", live_server)
    laptop.run("whoami")
    [[pending]] = a.run("devices")
    a.run("approve", pending["id"])
    laptop.sync()
    z.sync()
    [before] = a.run("epoch", chat["id"])
    assert GroupMember.objects.filter(device_id=pending["id"]).exists()

    a.run("reject", pending["id"])
    a.sync()
    assert not GroupMember.objects.filter(device_id=pending["id"]).exists()
    assert a.run("epoch", chat["id"]) == [{"epoch": before["epoch"] + 1}]
    # Once: nothing more to do next time.
    a.sync()
    assert a.run("epoch", chat["id"]) == [{"epoch": before["epoch"] + 1}]
    # Everyone who's left carries on, and nothing waits for the one that's gone.
    a.run("send", chat["id"], "still here")
    assert z.bodies(z.sync()) == ["still here"]
    assert not Envelope.objects.filter(recipient_id=pending["id"], kind="application", epoch__gt=before["epoch"]).exists()
