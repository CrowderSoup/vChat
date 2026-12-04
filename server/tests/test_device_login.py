from datetime import timedelta

import pytest
from django.utils import timezone

from apps.devices.models import Device, DeviceLogin, hash_secret

pytestmark = pytest.mark.django_db


def start(client, **body):
    body = {"name": "Pixel 8", "platform": "android", **body}
    return client.post("/api/login/start", body, content_type="application/json")


def poll(client, device_code):
    return client.post("/api/login/poll", {"device_code": device_code}, content_type="application/json")


def approve(client, user_code, decision="approve"):
    return client.post("/link", {"code": user_code, "decision": decision})


def test_healthz(client):
    assert client.get("/healthz").content == b"ok"


def test_full_sign_in(client, signed_in):
    from django.test import Client

    phone = Client()
    started = start(phone).json()
    assert started["verification_uri_complete"] == f"https://vchat.example/link?code={started['user_code']}"
    assert poll(phone, started["device_code"]).json() == {"status": "pending"}

    page = signed_in.get("/link", {"code": started["user_code"].lower().replace("-", "")})
    assert b"Sign in this phone?" in page.content and b"Pixel 8" in page.content
    assert b"is signed in" in approve(signed_in, started["user_code"]).content

    done = poll(phone, started["device_code"]).json()
    assert done["status"] == "approved"
    assert done["user"] == {"handle": "aaron", "display_name": "Aaron"}
    token = done["token"]
    assert token.startswith("vct_")
    device = Device.objects.get()
    assert device.token_hash == hash_secret(token) and token not in str(Device.objects.values_list())

    # The token is handed out once.
    assert poll(phone, started["device_code"]).json() == {"status": "expired"}

    me = phone.get("/api/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200 and me.json()["device"]["name"] == "Pixel 8"

    out = phone.post("/api/devices/current/sign-out", headers={"Authorization": f"Bearer {token}"})
    assert out.json() == {"status": "signed_out"}
    assert phone.get("/api/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401


def test_deny(client, signed_in):
    started = start(client).json()
    page = approve(signed_in, started["user_code"], decision="deny")
    assert b"didn't approve" in page.content
    assert poll(client, started["device_code"]).json() == {"status": "denied"}
    assert not Device.objects.exists()


def test_expired_code_cant_be_approved(client, signed_in):
    started = start(client).json()
    DeviceLogin.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
    page = approve(signed_in, started["user_code"])
    assert b"didn&#x27;t work" in page.content
    assert DeviceLogin.objects.get().status == "pending"
    assert poll(client, started["device_code"]).json() == {"status": "expired"}


def test_link_needs_sign_in(client):
    started = start(client).json()
    page = client.get("/link", {"code": started["user_code"]})
    assert page.status_code == 302 and page["Location"].startswith("/login/")


def test_bad_requests(client):
    assert start(client, platform="toaster").status_code == 400
    assert client.post("/api/login/poll", {}, content_type="application/json").status_code == 400
    assert poll(client, "nope").json() == {"status": "expired"}
    assert client.get("/api/me").status_code == 401
    assert client.get("/api/me", headers={"Authorization": "Bearer vct_nope"}).status_code == 401


def test_session_is_not_enough_for_the_api(signed_in):
    assert signed_in.get("/api/me").status_code == 401


def test_user_codes_are_unambiguous(client):
    code = start(client).json()["user_code"]
    assert len(code) == 9 and code[4] == "-"
    assert not set(code) & set("AEIOU01")


def test_approve_from_the_server(client, capsys):
    from django.core.management import call_command

    started = start(client).json()
    call_command("approve_device_login", started["user_code"].replace("-", "").lower(), "vchat-test-1", "--create-user")
    assert "approved Pixel 8 as @vchat-test-1" in capsys.readouterr().out
    done = poll(client, started["device_code"]).json()
    assert done["status"] == "approved" and done["user"]["handle"] == "vchat-test-1"
