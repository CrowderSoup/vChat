import json

import pytest
from django.core.management import call_command

from apps.devices.models import Device, hash_secret
from apps.push import fcm
from apps.push.models import Notice

pytestmark = pytest.mark.django_db
TOKEN = "vct_test-token"


@pytest.fixture
def device(aaron):
    return Device.objects.create(user=aaron, name="Pixel 10", platform="android", token_hash=hash_secret(TOKEN))


@pytest.fixture
def sent(monkeypatch):
    """Every FCM send, recorded instead of sent."""
    calls = []

    class FakeSender:
        result = "sent"

        def send(self, token):
            calls.append(token)
            return self.result

    fake = FakeSender()
    monkeypatch.setattr(fcm, "get_sender", lambda: fake)
    return calls, fake


def post(client, path, body=None):
    return client.post(path, body or {}, content_type="application/json", headers={"Authorization": f"Bearer {TOKEN}"})


def test_register_token(client, device):
    assert post(client, "/api/devices/current/push", {"fcm_token": "fcm-1"}).json() == {"status": "ok", "push": True}
    device.refresh_from_db()
    assert device.fcm_token == "fcm-1" and device.fcm_token_updated_at


def test_a_token_moves_to_the_newest_device(client, device, aaron):
    old = Device.objects.create(user=aaron, name="Old", platform="android", token_hash="x", fcm_token="fcm-1")
    post(client, "/api/devices/current/push", {"fcm_token": "fcm-1"})
    old.refresh_from_db()
    assert old.fcm_token == ""


def test_test_push_queues_a_notice_and_wakes_with_no_content(client, device, sent):
    calls, _ = sent
    device.fcm_token = "fcm-1"
    device.save()
    assert post(client, "/api/push/test", {"delay_seconds": 0}).json() == {"scheduled_in": 0, "push": True}
    assert calls == ["fcm-1"]
    assert fcm.WAKE == {"t": "wake"}  # the whole payload: nothing about the message

    claimed = post(client, "/api/notices/claim").json()["notices"]
    assert [n["title"] for n in claimed] == ["vChat"] and "Push works" in claimed[0]["body"]
    assert post(client, "/api/notices/claim").json() == {"notices": []}


def test_dead_token_is_forgotten(device, sent):
    _, fake = sent
    fake.result = "unregistered"
    device.fcm_token = "fcm-dead"
    device.save()
    assert fcm.wake(device) == "unregistered"
    device.refresh_from_db()
    assert device.fcm_token == ""


def test_wake_without_token_or_config(device, settings):
    assert fcm.wake(device) == "no_token"
    device.fcm_token = "fcm-1"
    settings.FCM_SERVICE_ACCOUNT = ""
    assert fcm.wake(device) == "not_configured"


def test_sign_out_forgets_the_push_token(client, device):
    device.fcm_token = "fcm-1"
    device.save()
    post(client, "/api/devices/current/sign-out")
    device.refresh_from_db()
    assert device.fcm_token == "" and device.revoked_at


def test_notices_belong_to_their_device(client, device, aaron):
    other = Device.objects.create(user=aaron, name="Mac", platform="macos", token_hash="y")
    Notice.objects.create(device=other, title="x", body="y")
    assert post(client, "/api/notices/claim").json() == {"notices": []}


def test_push_endpoints_need_a_device(client):
    for path in ("/api/devices/current/push", "/api/push/test", "/api/notices/claim"):
        assert client.post(path, {}, content_type="application/json").status_code == 401


def test_send_test_push_command(device, sent, capsys):
    calls, _ = sent
    device.fcm_token = "fcm-1"
    device.save()
    call_command("send_test_push", "aaron")
    assert calls == ["fcm-1"] and "Pixel 10: sent" in capsys.readouterr().out
    assert Notice.objects.filter(device=device).count() == 1


def test_sender_builds_a_data_only_high_priority_message(monkeypatch):
    """The real Sender, with Google's HTTP replaced."""
    sender = fcm.Sender.__new__(fcm.Sender)
    sender.project = "vchat-test"
    sender._access_token = lambda: "access"
    seen = {}

    class Response:
        ok, status_code, text = True, 200, "{}"

    def fake_post(url, json, headers, timeout):
        seen.update(url=url, body=json, headers=headers)
        return Response()

    sender.http = type("H", (), {"post": staticmethod(fake_post)})()
    assert sender.send("fcm-1") == "sent"
    assert seen["url"].endswith("/projects/vchat-test/messages:send")
    message = seen["body"]["message"]
    assert message["data"] == {"t": "wake"} and "notification" not in message
    assert message["android"]["priority"] == "HIGH"
    assert json.dumps(message).count("wake") == 2  # the data value and the collapse key, nothing else
