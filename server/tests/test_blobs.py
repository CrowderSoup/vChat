from datetime import timedelta

import pytest
from django.utils import timezone

from apps.blobs.models import Blob
from apps.devices.models import Device, hash_secret

pytestmark = pytest.mark.django_db


@pytest.fixture
def phone(aaron, client):
    Device.objects.create(user=aaron, name="P", platform="android", token_hash=hash_secret("vct_p"))
    return client


def post(client, body):
    return client.post("/api/blobs", body, content_type="application/json", headers={"Authorization": "Bearer vct_p"})


def test_create_and_get(phone):
    created = post(phone, {"size": 1234}).json()
    assert created["put_url"]
    got = phone.get(f"/api/blobs/{created['id']}", headers={"Authorization": "Bearer vct_p"})
    assert got.status_code == 200 and got.json()["get_url"]


def test_limits(phone):
    assert post(phone, {"size": 0}).status_code == 400
    assert post(phone, {"size": 16 * 1024 * 1024}).status_code == 400
    for _ in range(33):
        post(phone, {"size": 15 * 1024 * 1024})
    assert post(phone, {"size": 15 * 1024 * 1024}).status_code == 429


def test_expired_and_unknown(phone):
    created = post(phone, {"size": 10}).json()
    Blob.objects.update(created_at=timezone.now() - timedelta(days=31))
    h = {"Authorization": "Bearer vct_p"}
    assert phone.get(f"/api/blobs/{created['id']}", headers=h).status_code == 404
    assert phone.get("/api/blobs/00000000-0000-0000-0000-000000000000", headers=h).status_code == 404


def test_needs_a_device(client):
    assert client.post("/api/blobs", {"size": 1}, content_type="application/json").status_code == 401
