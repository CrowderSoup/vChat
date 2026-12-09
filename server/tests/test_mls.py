"""The delivery service, with opaque bytes standing in for MLS (the server
never parses MLS; test_contract.py runs the real client)."""

import asyncio
import base64

import pytest
from django.test import Client

from apps.devices.models import Device, hash_secret
from apps.mls import live
from apps.mls.models import Envelope, Group, GroupMember, KeyPackage

pytestmark = pytest.mark.django_db


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


KEY = b"\x04" + b"k" * 64
GROUP = b64(b"group-0123456789")


class Phone:
    """A device with its own token, talking JSON to the API."""

    def __init__(self, user, name):
        self.token = f"vct_{user.username}-{name}"
        self.device = Device.objects.create(
            user=user, name=name, platform="android", token_hash=hash_secret(self.token)
        )
        self.http = Client()

    def post(self, path, body=None):
        return self.http.post(
            path, body or {}, content_type="application/json", headers={"Authorization": f"Bearer {self.token}"}
        )

    def get(self, path):
        return self.http.get(path, headers={"Authorization": f"Bearer {self.token}"})

    def ready(self, packages=3):
        assert self.post("/api/devices/current/mls", {"signature_key": b64(KEY)}).status_code == 200
        body = {"key_packages": [b64(f"kp-{i}".encode()) for i in range(packages)], "last_resort": b64(b"kp-last")}
        assert self.post("/api/keypackages", body).json() == {"available": packages}
        return self

    def sync(self, after=0):
        return self.get(f"/api/sync?after={after}").json()["envelopes"]


@pytest.fixture
def avery(django_user_model):
    return django_user_model.objects.create_user("AveryQuinn", first_name="Avery")


@pytest.fixture
def aaron_phone(aaron):
    return Phone(aaron, "Pixel 10").ready()


@pytest.fixture
def avery_phone(avery):
    return Phone(avery, "Pixel 9").ready()


@pytest.fixture
def dm(aaron_phone, avery_phone):
    """Aaron made a group and added Avery (epoch 0 → 1)."""
    assert aaron_phone.post("/api/groups", {"group_id": GROUP}).status_code == 201
    response = aaron_phone.post(
        "/api/groups/commit",
        {
            "group_id": GROUP,
            "epoch": 0,
            "commit": b64(b"commit-add"),
            "welcome": b64(b"welcome"),
            "add_devices": [str(avery_phone.device.pk)],
        },
    )
    assert response.json() == {"epoch": 1}
    return GROUP


# --- keys ---------------------------------------------------------------------


def test_signature_key_is_set_once(aaron_phone):
    assert aaron_phone.post("/api/devices/current/mls", {"signature_key": b64(KEY)}).status_code == 200
    other = b"\x04" + b"z" * 64
    assert aaron_phone.post("/api/devices/current/mls", {"signature_key": b64(other)}).status_code == 409
    assert aaron_phone.post("/api/devices/current/mls", {"signature_key": b64(b"short")}).status_code == 400


def test_key_packages_need_a_signature_key(aaron):
    phone = Phone(aaron, "new")
    assert phone.post("/api/keypackages", {"key_packages": [b64(b"kp")]}).status_code == 409


def test_claim_hands_out_one_time_packages_then_the_last_resort(aaron_phone, avery_phone):
    seen = []
    for _ in range(5):
        claimed = aaron_phone.post("/api/keypackages/claim", {"handle": "averyquinn"}).json()["key_packages"]
        assert [c["device_id"] for c in claimed] == [str(avery_phone.device.pk)]
        seen.append(base64.b64decode(claimed[0]["key_package"]))
    assert seen == [b"kp-0", b"kp-1", b"kp-2", b"kp-last", b"kp-last"]
    assert avery_phone.get("/api/keypackages").json() == {"available": 0}


def test_claim_skips_your_own_device_and_unknown_people(aaron_phone, avery_phone):
    assert aaron_phone.post("/api/keypackages/claim", {"handle": "aaron"}).status_code == 404
    assert aaron_phone.post("/api/keypackages/claim", {"handle": "nobody"}).status_code == 404


def test_user_lists_ready_devices_with_keys(aaron_phone, avery_phone, avery):
    Phone(avery, "no key yet")  # not ready: not listed
    body = aaron_phone.get("/api/users/AveryQuinn").json()
    assert body["handle"] == "AveryQuinn" and body["display_name"] == "Avery"
    assert body["devices"] == [{"id": str(avery_phone.device.pk), "signature_key": b64(KEY)}]
    assert aaron_phone.get("/api/users/nobody").status_code == 404


def test_revoked_devices_drop_out(aaron_phone, avery_phone):
    avery_phone.device.revoke()
    assert aaron_phone.get("/api/users/AveryQuinn").status_code == 404
    assert aaron_phone.post("/api/keypackages/claim", {"handle": "AveryQuinn"}).status_code == 404


def test_stored_key_packages_are_capped(aaron_phone):
    for _ in range(3):
        aaron_phone.post("/api/keypackages", {"key_packages": [b64(b"kp")] * 100})
    assert KeyPackage.objects.filter(device=aaron_phone.device, last_resort=False).count() == 200


# --- groups and ordering ------------------------------------------------------------


def test_add_delivers_the_welcome_and_makes_a_member(dm, aaron_phone, avery_phone):
    [welcome] = avery_phone.sync()
    assert welcome["kind"] == "welcome" and welcome["group_id"] == dm and welcome["epoch"] == 1
    assert welcome["sender_handle"] == "aaron" and base64.b64decode(welcome["data"]) == b"welcome"
    assert aaron_phone.sync() == []  # the sender gets nothing back
    assert GroupMember.objects.filter(group_id=dm).count() == 2
    assert Group.objects.get(id=dm).epoch == 1


def test_a_stale_commit_is_refused(dm, aaron_phone, avery_phone):
    assert aaron_phone.post("/api/groups/commit", {"group_id": dm, "epoch": 1, "commit": b64(b"c2")}).json() == {
        "epoch": 2
    }
    late = avery_phone.post("/api/groups/commit", {"group_id": dm, "epoch": 1, "commit": b64(b"c2b")})
    assert late.status_code == 409 and late.json()["epoch"] == 2
    # After syncing (Aaron's commit), Avery's retry for epoch 2 goes through.
    kinds = [e["kind"] for e in avery_phone.sync()]
    assert kinds == ["welcome", "commit"]
    assert avery_phone.post("/api/groups/commit", {"group_id": dm, "epoch": 2, "commit": b64(b"c3")}).json() == {
        "epoch": 3
    }


def test_messages_need_the_current_epoch(dm, aaron_phone, avery_phone):
    send = {"group_id": dm, "data": b64(b"ciphertext")}
    assert aaron_phone.post("/api/groups/messages", {**send, "epoch": 0}).status_code == 409
    assert aaron_phone.post("/api/groups/messages", {**send, "epoch": 1}).json() == {"status": "sent"}
    envelopes = avery_phone.sync()
    assert [e["kind"] for e in envelopes] == ["welcome", "application"]
    assert base64.b64decode(envelopes[1]["data"]) == b"ciphertext"


def test_outsiders_cant_post_to_a_group(dm, django_user_model):
    stranger = Phone(django_user_model.objects.create_user("stranger"), "x").ready()
    assert stranger.post("/api/groups/messages", {"group_id": dm, "epoch": 1, "data": b64(b"x")}).status_code == 404
    assert stranger.post("/api/groups/commit", {"group_id": dm, "epoch": 1, "commit": b64(b"x")}).status_code == 404


def test_group_ids_are_unique(dm, avery_phone):
    assert avery_phone.post("/api/groups", {"group_id": dm}).status_code == 409


def test_remove_drops_a_member_but_tells_them(dm, aaron_phone, avery_phone):
    aaron_phone.post(
        "/api/groups/commit",
        {"group_id": dm, "epoch": 1, "commit": b64(b"remove"), "remove_devices": [str(avery_phone.device.pk)]},
    )
    assert [e["kind"] for e in avery_phone.sync()] == ["welcome", "commit"]
    assert avery_phone.post("/api/groups/messages", {"group_id": dm, "epoch": 2, "data": b64(b"x")}).status_code == 404


def test_bad_input(aaron_phone):
    assert aaron_phone.post("/api/groups", {"group_id": "not base64!!"}).status_code == 400
    assert aaron_phone.post("/api/groups", {"group_id": b64(b"x" * 65)}).status_code == 400
    big = b64(b"x" * (256 * 1024 + 1))
    aaron_phone.post("/api/groups", {"group_id": GROUP})
    assert aaron_phone.post("/api/groups/messages", {"group_id": GROUP, "epoch": 0, "data": big}).status_code == 400
    assert aaron_phone.post("/api/groups/messages", {"group_id": GROUP, "epoch": -1, "data": "eA=="}).status_code == 400
    assert aaron_phone.post("/api/groups/commit", {"group_id": GROUP, "epoch": 0, "commit": "eA==",
                                                   "add_devices": ["00000000-0000-0000-0000-000000000000"],
                                                   "welcome": "eA=="}).status_code == 400


# --- delivery -------------------------------------------------------------------------


def test_sync_pages_and_ack_deletes(dm, aaron_phone, avery_phone):
    for i in range(150):
        aaron_phone.post("/api/groups/messages", {"group_id": dm, "epoch": 1, "data": b64(f"m{i}".encode())})
    first = avery_phone.sync()
    assert len(first) == 100
    second = avery_phone.sync(after=first[-1]["id"])
    assert len(second) == 51  # 150 messages + the welcome
    assert avery_phone.post("/api/ack", {"up_to": first[-1]["id"]}).json() == {"deleted": 100}
    assert avery_phone.sync() == second
    avery_phone.post("/api/ack", {"up_to": second[-1]["id"]})
    assert Envelope.objects.filter(recipient=avery_phone.device).count() == 0


def test_ack_only_touches_your_own_envelopes(dm, aaron_phone, avery_phone):
    aaron_phone.post("/api/ack", {"up_to": 10**9})
    assert len(avery_phone.sync()) == 1


def test_new_envelopes_wake_the_recipient(dm, aaron_phone, avery_phone, monkeypatch, django_capture_on_commit_callbacks):
    woken = []
    monkeypatch.setattr(live, "notify", lambda ids: woken.append(sorted(ids)) or 0)
    monkeypatch.setattr(live, "is_listening", lambda d: True)  # an open app: no FCM
    with django_capture_on_commit_callbacks(execute=True):
        aaron_phone.post("/api/groups/messages", {"group_id": dm, "epoch": 1, "data": b64(b"x")})
    assert woken == [[str(avery_phone.device.pk)]]


def test_prune_drops_month_old_envelopes(dm, avery_phone):
    from datetime import timedelta

    from django.core.management import call_command
    from django.utils import timezone

    Envelope.objects.update(created_at=timezone.now() - timedelta(days=31))
    call_command("prune_envelopes")
    assert avery_phone.sync() == []


def test_mls_endpoints_need_a_device(client):
    for path in ("/api/keypackages", "/api/sync", "/api/users/aaron", "/api/events"):
        assert client.get(path).status_code == 401
    for path in (
        "/api/groups",
        "/api/groups/commit",
        "/api/groups/messages",
        "/api/ack",
        "/api/keypackages/claim",
        "/api/delivered",
        "/api/typing",
    ):
        assert client.post(path, {}, content_type="application/json").status_code == 401


# --- live updates -----------------------------------------------------------------------


def test_live_hub_wakes_open_streams():
    async def scenario():
        entry = live.subscribe("device-1")
        assert live.is_listening("device-1")
        # From another thread, as a sync view would.
        await asyncio.get_running_loop().run_in_executor(None, live.notify, ["device-1", "device-2"])
        await asyncio.wait_for(entry[1].wait(), 1)
        live.unsubscribe("device-1", entry)
        assert not live.is_listening("device-1")

    asyncio.run(scenario())


def test_create_device_command(aaron, capsys):
    from django.core.management import call_command

    call_command("create_device", "aaron", "--name", "laptop")
    token = capsys.readouterr().out.strip()
    assert token.startswith("vct_") and Device.objects.get(name="laptop").token_hash == hash_secret(token)


def test_own_devices_carry_names_others_dont(aaron, aaron_phone, avery_phone):
    laptop = Phone(aaron, "Linux computer").ready()
    mine = aaron_phone.get("/api/users/aaron").json()["devices"]
    assert {d["name"] for d in mine} == {"Pixel 10", "Linux computer"}
    theirs = avery_phone.get("/api/users/aaron").json()["devices"]
    assert all("name" not in d for d in theirs)
    assert laptop.device.pk


def test_revoke_a_sibling_device(aaron, aaron_phone, avery_phone):
    laptop = Phone(aaron, "Linux computer").ready()
    assert avery_phone.post(f"/api/devices/{laptop.device.pk}/revoke").status_code == 404  # not hers
    assert aaron_phone.post(f"/api/devices/{aaron_phone.device.pk}/revoke").status_code == 404  # not itself
    assert aaron_phone.post(f"/api/devices/{laptop.device.pk}/revoke").json() == {"status": "revoked"}
    assert laptop.get("/api/me").status_code == 401


def test_a_new_device_wakes_your_others(aaron, aaron_phone, avery_phone, monkeypatch, django_capture_on_commit_callbacks):
    woken = []
    monkeypatch.setattr(live, "notify", lambda ids: woken.append(sorted(ids)) or 0)
    monkeypatch.setattr(live, "is_listening", lambda d: True)
    with django_capture_on_commit_callbacks(execute=True):
        Phone(aaron, "Linux computer").ready()
    # Aaron's phone only: not Avery's, not the new device itself.
    assert woken == [[str(aaron_phone.device.pk)]]


def test_inviting_someone_before_they_install(aaron, aaron_phone, avery, monkeypatch, django_capture_on_commit_callbacks):
    # Avery has an account but no device: "not installed", not "not found".
    assert aaron_phone.get("/api/users/AveryQuinn").json() == {"error": "not installed"}
    assert aaron_phone.get("/api/users/nobody").json() == {"error": "not found"}
    assert aaron_phone.post("/api/users/nobody/wait").status_code == 404
    assert aaron_phone.post("/api/users/AveryQuinn/wait").status_code == 202
    assert aaron_phone.post("/api/users/averyquinn/wait").status_code == 202  # once is enough
    woken = []
    monkeypatch.setattr(live, "notify", lambda ids: woken.append(sorted(ids)) or 0)
    monkeypatch.setattr(live, "is_listening", lambda d: True)
    with django_capture_on_commit_callbacks(execute=True):
        her_phone = Phone(avery, "Pixel 9").ready()
    assert woken == [[str(aaron_phone.device.pk)]]
    # Only her first device does it.
    woken.clear()
    with django_capture_on_commit_callbacks(execute=True):
        her_phone.post("/api/keypackages", {"key_packages": [b64(b"more")]})
    assert woken == []


def test_approving_a_sibling_marks_it(aaron, aaron_phone, avery_phone):
    laptop = Phone(aaron, "Linux computer").ready()
    mine = lambda: {d["name"]: d["approved"] for d in laptop.get("/api/users/aaron").json()["devices"]}  # noqa: E731
    assert mine() == {"Pixel 10": False, "Linux computer": False}
    assert avery_phone.post(f"/api/devices/{laptop.device.pk}/approve").status_code == 404
    assert laptop.post(f"/api/devices/{laptop.device.pk}/approve").status_code == 404  # not itself
    assert aaron_phone.post(f"/api/devices/{laptop.device.pk}/approve").json() == {"status": "approved"}
    assert aaron_phone.post(f"/api/devices/{laptop.device.pk}/approve").json() == {"status": "approved"}
    assert mine()["Linux computer"] is True


def test_leaving_a_group(dm, aaron_phone, avery_phone):
    aaron_phone.post("/api/groups/messages", {"group_id": dm, "epoch": 1, "data": b64(b"bye")})
    assert avery_phone.post("/api/groups/leave", {"group_id": dm}).json() == {"status": "left"}
    assert avery_phone.sync() == []  # what was waiting for her is gone
    assert not GroupMember.objects.filter(group_id=dm, device=avery_phone.device).exists()
    # Nothing more reaches her; sending there is refused.
    aaron_phone.post("/api/groups/messages", {"group_id": dm, "epoch": 1, "data": b64(b"still there?")})
    assert avery_phone.sync() == []
    assert avery_phone.post("/api/groups/messages", {"group_id": dm, "epoch": 1, "data": b64(b"x")}).status_code != 201
    assert avery_phone.post("/api/groups/leave", {"group_id": dm}).json() == {"status": "left"}  # again: fine
    # The last one out: the group goes.
    aaron_phone.post("/api/groups/leave", {"group_id": dm})
    assert not Group.objects.filter(id=dm).exists()


# --- delivered marks (✓✓) ----------------------------------------------------------------


@pytest.fixture
def heard(monkeypatch, django_capture_on_commit_callbacks):
    """What the live hub was asked to send: (device ids, event, data)."""
    sent = []
    monkeypatch.setattr(live, "send", lambda ids, name, data: sent.append((sorted(map(str, ids)), name, data)) or 0)
    monkeypatch.setattr(live, "listening", lambda ids: [str(d) for d in ids])
    return sent


def _send(phone, group, epoch, message_id=None):
    body = {"group_id": group, "epoch": epoch, "data": b64(b"ciphertext")}
    if message_id:
        body["message_id"] = message_id
    return phone.post("/api/groups/messages", body)


def _ack_all(phone):
    envelopes = phone.sync()
    phone.post("/api/ack", {"up_to": envelopes[-1]["id"] if envelopes else 0})


def _delivered(phone, ids):
    return phone.post("/api/delivered", {"ids": ids}).json()["delivered"]


def test_a_dm_is_delivered_when_their_device_acks(dm, aaron_phone, avery_phone, heard, django_capture_on_commit_callbacks):
    assert _send(aaron_phone, dm, 1, "m-1").json() == {"status": "sent"}
    assert _delivered(aaron_phone, ["m-1"]) == []
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(aaron_phone, ["m-1", "nope"]) == ["m-1"]
    # Aaron's open apps hear it at once.
    assert heard == [([str(aaron_phone.device.pk)], "delivered", {"group_id": dm, "ids": ["m-1"]})]
    # The envelope is gone; the record stays, so later asks still work.
    assert Envelope.objects.count() == 0
    assert _delivered(aaron_phone, ["m-1"]) == ["m-1"]
    # Only the sender's person can ask about it.
    assert _delivered(avery_phone, ["m-1"]) == []


def test_your_other_devices_dont_count(dm, aaron, aaron_phone, avery_phone, heard, django_capture_on_commit_callbacks):
    laptop = Phone(aaron, "Laptop").ready()
    aaron_phone.post(
        "/api/groups/commit",
        {"group_id": dm, "epoch": 1, "commit": b64(b"c"), "welcome": b64(b"w"), "add_devices": [str(laptop.device.pk)]},
    )
    _send(aaron_phone, dm, 2, "m-2")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(laptop)
    assert _delivered(aaron_phone, ["m-2"]) == [] and heard == []
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(laptop, ["m-2"]) == ["m-2"]  # either of Aaron's devices can ask
    [(devices, name, _)] = heard
    assert name == "delivered" and devices == sorted([str(aaron_phone.device.pk), str(laptop.device.pk)])


def test_a_channel_needs_everyone_on_one_device(dm, aaron_phone, avery_phone, django_user_model, heard, django_capture_on_commit_callbacks):
    dad = django_user_model.objects.create_user("Dad")
    dad_phone, dad_tablet = Phone(dad, "Phone").ready(), Phone(dad, "Tablet").ready()
    aaron_phone.post(
        "/api/groups/commit",
        {
            "group_id": dm,
            "epoch": 1,
            "commit": b64(b"c"),
            "welcome": b64(b"w"),
            "add_devices": [str(dad_phone.device.pk), str(dad_tablet.device.pk)],
        },
    )
    _send(aaron_phone, dm, 2, "m-3")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(dad_tablet)  # Dad has it on one device: that's him done
    assert _delivered(aaron_phone, ["m-3"]) == []
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(aaron_phone, ["m-3"]) == ["m-3"]
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(dad_phone)  # his other device later: nothing new
    assert len(heard) == 1


def test_old_clients_without_ids_are_unaffected(dm, aaron_phone, avery_phone, heard, django_capture_on_commit_callbacks):
    from apps.mls.models import Delivery

    assert _send(aaron_phone, dm, 1).json() == {"status": "sent"}
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert Delivery.objects.count() == 0 and heard == []
    assert _send(aaron_phone, dm, 1, "bad id!").status_code == 400
    assert _send(aaron_phone, dm, 1, "x" * 65).status_code == 400
    assert _send(aaron_phone, dm, 1, "x" * 64 + "\n").status_code == 400  # `$` would let this through


def test_nobody_else_in_it_stays_one_check(aaron_phone):
    from apps.mls.models import Delivery

    group = b64(b"just-me-0123456")
    aaron_phone.post("/api/groups", {"group_id": group})
    _send(aaron_phone, group, 0, "m-4")
    assert Delivery.objects.count() == 0


def test_a_resend_and_someone_elses_id(dm, aaron_phone, avery_phone, heard, django_capture_on_commit_callbacks):
    _send(aaron_phone, dm, 1, "m-5")
    _send(aaron_phone, dm, 1, "m-5")  # the same message again (a retry after a timeout)
    _send(avery_phone, dm, 1, "m-5")  # Avery can't take over Aaron's record
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(aaron_phone, ["m-5"]) == ["m-5"]
    assert _delivered(avery_phone, ["m-5"]) == []
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(aaron_phone)
    assert len(heard) == 1


def test_delivered_asks_are_bounded(aaron_phone):
    assert aaron_phone.post("/api/delivered", {"ids": ["x"] * 501}).status_code == 400
    assert aaron_phone.post("/api/delivered", {"ids": "x"}).status_code == 400
    assert aaron_phone.post("/api/delivered", {"ids": ["ok", "not ok"]}).status_code == 400
    assert aaron_phone.post("/api/delivered", {"ids": ["m\n"]}).status_code == 400
    assert aaron_phone.post("/api/delivered", {}).json() == {"delivered": []}


def test_prune_drops_old_delivery_records(dm, aaron_phone, avery_phone):
    from datetime import timedelta

    from django.core.management import call_command
    from django.utils import timezone

    from apps.mls.models import Delivery

    _send(aaron_phone, dm, 1, "m-6")
    Delivery.objects.update(created_at=timezone.now() - timedelta(days=31))
    call_command("prune_envelopes")
    assert Delivery.objects.count() == 0


# --- typing -------------------------------------------------------------------------------


def test_typing_reaches_the_others_open_apps_only(dm, aaron, aaron_phone, avery_phone, heard, monkeypatch):
    from apps.mls import views

    monkeypatch.setattr(views, "_typing_at", {})
    laptop = Phone(aaron, "Laptop").ready()
    GroupMember.objects.create(group_id=dm, device=laptop.device)
    assert avery_phone.post("/api/typing", {"group_id": dm}).json() == {"status": "ok"}
    # To Aaron's devices (not Avery's own), with nothing but the group and who.
    assert heard == [
        (sorted([str(aaron_phone.device.pk), str(laptop.device.pk)]), "typing", {"group_id": dm, "handle": "AveryQuinn"})
    ]
    # Never stored.
    assert Envelope.objects.filter(recipient=aaron_phone.device).count() == 0


def test_typing_is_rate_limited(dm, aaron_phone, avery_phone, heard, monkeypatch):
    from apps.mls import views

    monkeypatch.setattr(views, "_typing_at", {})
    clock = [1000.0]
    monkeypatch.setattr(views.time, "monotonic", lambda: clock[0])
    for _ in range(5):
        avery_phone.post("/api/typing", {"group_id": dm})
    assert len(heard) == 1
    clock[0] += 3.1
    avery_phone.post("/api/typing", {"group_id": dm})
    assert len(heard) == 2


def test_typing_needs_membership(dm, django_user_model, heard, monkeypatch):
    from apps.mls import views

    monkeypatch.setattr(views, "_typing_at", {})
    stranger = Phone(django_user_model.objects.create_user("stranger"), "Phone").ready()
    assert stranger.post("/api/typing", {"group_id": dm}).status_code == 404
    assert stranger.post("/api/typing", {}).status_code == 400
    assert heard == []
    assert Client().post("/api/typing", {"group_id": dm}, content_type="application/json").status_code == 401


def test_live_hub_queues_events_for_open_streams_only():
    async def scenario():
        entry = live.subscribe("device-1")
        loop = asyncio.get_running_loop()
        assert await loop.run_in_executor(None, live.send, ["device-1", "device-2"], "typing", {"handle": "a"}) == 1
        await asyncio.wait_for(entry.event.wait(), 1)
        assert entry.take() == (False, [("typing", {"handle": "a"})])
        await loop.run_in_executor(None, live.notify, ["device-1"])
        assert entry.take() == (True, [])
        assert live.listening(["device-1", "device-2"]) == ["device-1"]
        live.unsubscribe("device-1", entry)

    asyncio.run(scenario())


def test_delivered_only_about_groups_the_device_is_in(dm, aaron, aaron_phone, avery_phone, django_capture_on_commit_callbacks):
    laptop = Phone(aaron, "Laptop").ready()  # Aaron's, but not in this chat (not approved yet)
    _send(aaron_phone, dm, 1, "m-7")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(aaron_phone, ["m-7"]) == ["m-7"]
    assert _delivered(laptop, ["m-7"]) == []


def test_typing_is_rate_limited_per_group(dm, aaron_phone, avery_phone, heard, monkeypatch):
    from apps.mls import views

    monkeypatch.setattr(views, "_typing_at", {})
    other = b64(b"group-other-0123")
    aaron_phone.post("/api/groups", {"group_id": other})
    aaron_phone.post(
        "/api/groups/commit",
        {"group_id": other, "epoch": 0, "commit": b64(b"c"), "welcome": b64(b"w"), "add_devices": [str(avery_phone.device.pk)]},
    )
    avery_phone.post("/api/typing", {"group_id": dm})
    avery_phone.post("/api/typing", {"group_id": other})  # another chat: not held back
    assert [data["group_id"] for _, _, data in heard] == [dm, other]


# --- the live hub for real: open apps only, never a push ---------------------------------


@pytest.fixture
def open_app():
    """Open an app's live stream for a device (a real hub listener)."""
    loop = asyncio.new_event_loop()
    opened = []

    def open_(phone):
        async def subscribe():
            return live.subscribe(phone.device.pk)

        entry = loop.run_until_complete(subscribe())
        opened.append((phone.device.pk, entry))
        return entry

    yield open_
    for device_id, entry in opened:
        live.unsubscribe(device_id, entry)
    loop.close()


def test_typing_and_delivered_reach_open_apps_only_and_never_push(
    dm, aaron, aaron_phone, avery_phone, open_app, monkeypatch, django_capture_on_commit_callbacks
):
    from apps.mls import views
    from apps.push import fcm

    monkeypatch.setattr(views, "_typing_at", {})
    _send(aaron_phone, dm, 1, "m-8")  # (its own wake-up isn't run here: no on_commit)
    laptop = Phone(aaron, "Laptop").ready()  # in the chat, app closed, could be pushed
    GroupMember.objects.create(group_id=dm, device=laptop.device)
    Device.objects.filter(pk=laptop.device.pk).update(fcm_token="fcm-laptop")
    pushed = []
    monkeypatch.setattr(fcm, "wake", lambda device: pushed.append(device.pk))
    phone = open_app(aaron_phone)

    with django_capture_on_commit_callbacks(execute=True):
        avery_phone.post("/api/typing", {"group_id": dm})
        _ack_all(avery_phone)
    assert phone.take() == (
        False,
        [("typing", {"group_id": dm, "handle": "AveryQuinn"}), ("delivered", {"group_id": dm, "ids": ["m-8"]})],
    )
    assert not live.is_listening(laptop.device.pk) and pushed == []


def test_sse_frames():
    from apps.mls import views

    async def scenario():
        frames = []
        stream = views._stream("device-sse", seconds=1, heartbeat=0.05)
        frames.append(await stream.__anext__())  # the opening wake
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, live.send, ["device-sse"], "delivered", {"group_id": "g/+=", "ids": ["a", "b"]})
        await loop.run_in_executor(None, live.send, ["device-sse"], "typing", {"group_id": "g", "handle": "Zoë"})
        while len(frames) < 3:
            frame = await stream.__anext__()
            if not frame.startswith(b":"):
                frames.append(frame)
        await stream.aclose()
        assert not live.is_listening("device-sse")
        return frames

    assert asyncio.run(scenario()) == [
        b"event: wake\ndata: {}\n\n",
        b'event: delivered\ndata: {"group_id":"g/+=","ids":["a","b"]}\n\n',
        'event: typing\ndata: {"group_id":"g","handle":"Zo\\u00eb"}\n\n'.encode(),
    ]


# --- people who go before a message reaches them -----------------------------------------


@pytest.fixture
def channel(dm, aaron_phone, django_user_model):
    """The dm group with Dad (one phone) in it too: a three-person chat at epoch 2."""
    dad = django_user_model.objects.create_user("Dad")
    dad_phone = Phone(dad, "Phone").ready()
    aaron_phone.post(
        "/api/groups/commit",
        {"group_id": dm, "epoch": 1, "commit": b64(b"c"), "welcome": b64(b"w"), "add_devices": [str(dad_phone.device.pk)]},
    )
    return dad_phone


def test_someone_leaving_doesnt_hold_a_channel_at_one_check(dm, channel, aaron_phone, avery_phone, heard, django_capture_on_commit_callbacks):
    _send(aaron_phone, dm, 2, "m-9")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(aaron_phone, ["m-9"]) == []
    with django_capture_on_commit_callbacks(execute=True):
        channel.post("/api/groups/leave", {"group_id": dm})  # Dad leaves without it
    assert _delivered(aaron_phone, ["m-9"]) == ["m-9"]
    assert heard == [([str(aaron_phone.device.pk)], "delivered", {"group_id": dm, "ids": ["m-9"]})]


def test_signing_out_someones_only_device_counts_as_leaving(dm, channel, aaron_phone, avery_phone, django_capture_on_commit_callbacks):
    _send(aaron_phone, dm, 2, "m-10")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
        channel.post("/api/devices/current/sign-out")
    assert _delivered(aaron_phone, ["m-10"]) == ["m-10"]


def test_being_removed_counts_as_leaving(dm, channel, aaron_phone, avery_phone, django_capture_on_commit_callbacks):
    _send(aaron_phone, dm, 2, "m-11")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
        aaron_phone.post(
            "/api/groups/commit",
            {"group_id": dm, "epoch": 2, "commit": b64(b"c"), "remove_devices": [str(channel.device.pk)]},
        )
    assert _delivered(aaron_phone, ["m-11"]) == ["m-11"]


def test_a_dm_whose_other_person_left_without_it_stays_one_check(dm, aaron_phone, avery_phone, django_capture_on_commit_callbacks):
    from apps.mls.models import Delivery

    _send(aaron_phone, dm, 1, "m-12")
    with django_capture_on_commit_callbacks(execute=True):
        avery_phone.post("/api/groups/leave", {"group_id": dm})
    assert _delivered(aaron_phone, ["m-12"]) == []
    assert Delivery.objects.get(message_id="m-12").waiting == []


def test_one_of_several_devices_going_isnt_leaving(dm, channel, aaron_phone, avery, avery_phone, django_capture_on_commit_callbacks):
    tablet = Phone(avery, "Tablet").ready()
    GroupMember.objects.create(group_id=dm, device=tablet.device)
    _send(aaron_phone, dm, 2, "m-13")
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(channel)
        tablet.post("/api/devices/current/sign-out")  # Avery still has her phone in it
    assert _delivered(aaron_phone, ["m-13"]) == []
    with django_capture_on_commit_callbacks(execute=True):
        _ack_all(avery_phone)
    assert _delivered(aaron_phone, ["m-13"]) == ["m-13"]
