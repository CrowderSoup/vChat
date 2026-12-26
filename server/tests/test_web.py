"""The browser app as a device: CORS for its origin, and signing out unused ones."""

from datetime import timedelta

import pytest
from django.utils import timezone

from apps.devices.models import Device, DeviceLogin, hash_secret, new_token

pytestmark = pytest.mark.django_db
WEB = "https://chat.example"


def make(user, **fields):
    token = new_token()
    fields = {"name": "Chrome on Windows", "platform": "web", "idle_hours": 336, "signature_key": b"\x04" * 65} | fields
    return Device.objects.create(user=user, token_hash=hash_secret(token), **fields), {
        "Authorization": f"Bearer {token}"
    }


def test_preflight_only_for_the_web_origin(client):
    ask = {"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization"}
    ok = client.options("/api/sync", headers={"Origin": WEB, **ask})
    assert ok.status_code == 204
    assert ok["Access-Control-Allow-Origin"] == WEB
    assert "Authorization" in ok["Access-Control-Allow-Headers"]
    assert "Access-Control-Allow-Credentials" not in ok
    for origin in ("https://evil.example", "null", WEB + ".evil.example"):
        assert "Access-Control-Allow-Origin" not in client.options("/api/sync", headers={"Origin": origin, **ask})


def test_api_answers_carry_cors_errors_included_and_pages_dont(client, aaron):
    _, auth = make(aaron)
    me = client.get("/api/me", headers={"Origin": WEB, **auth})
    assert me.status_code == 200 and me["Access-Control-Allow-Origin"] == WEB and "Origin" in me["Vary"]
    assert client.get("/api/me", headers={"Origin": WEB})["Access-Control-Allow-Origin"] == WEB  # 401
    assert "Access-Control-Allow-Origin" not in client.get("/api/me", headers=auth)
    assert "Access-Control-Allow-Origin" not in client.get("/login/", headers={"Origin": WEB})


@pytest.mark.parametrize(
    "body, hours",
    [({"platform": "web"}, 336), ({"platform": "web", "remember": False}, 24), ({"platform": "android"}, None)],
)
def test_browsers_sign_out_when_unused_phones_never(client, signed_in, aaron, body, hours):
    started = client.post("/api/login/start", {"name": "x", **body}, content_type="application/json").json()
    signed_in.post("/link", {"code": started["user_code"], "decision": "approve"})
    client.post("/api/login/poll", {"device_code": started["device_code"]}, content_type="application/json")
    assert Device.objects.get().idle_hours == DeviceLogin.objects.get().idle_hours == hours


def test_the_approval_page_says_browser(client, signed_in):
    started = client.post("/api/login/start", {"name": "Chrome", "platform": "web"}, content_type="application/json").json()
    page = signed_in.get("/link", {"code": started["user_code"]}).content
    assert b"Sign in this browser?" in page and b"phone" not in page
    assert b"open vChat on your phone" in signed_in.post("/link", {"code": started["user_code"], "decision": "approve"}).content


def test_an_unused_browser_is_signed_out(client, aaron):
    old = timezone.now() - timedelta(days=15)
    browser, auth = make(aaron, last_seen_at=old)
    phone, phone_auth = make(aaron, name="Pixel", platform="android", idle_hours=None, last_seen_at=old)
    # Its sibling's list leaves it out (and signs it out) though it never asked.
    listed = client.get("/api/users/aaron", headers=phone_auth).json()["devices"]
    assert [d["name"] for d in listed] == ["Pixel"] and listed[0]["last_seen"]
    browser.refresh_from_db()
    assert not browser.active
    assert client.get("/api/me", headers=auth).status_code == 401


def test_an_unused_browser_cant_come_back(client, aaron):
    browser, auth = make(aaron, last_seen_at=timezone.now() - timedelta(days=15))
    assert client.get("/api/me", headers=auth).status_code == 401
    browser.refresh_from_db()
    assert not browser.active


def test_a_used_browser_stays(client, aaron):
    _, auth = make(aaron, last_seen_at=timezone.now() - timedelta(days=13))
    assert client.get("/api/me", headers=auth).status_code == 200
