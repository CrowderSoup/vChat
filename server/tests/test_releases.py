import pytest
from django.core.files.uploadedfile import SimpleUploadedFile

from apps.releases.models import DownloadLink, Release

pytestmark = pytest.mark.django_db


def upload(client, version="0.1.30", code=30, key="test-release-key"):
    return client.post(
        "/api/releases",
        {"apk": SimpleUploadedFile("x.apk", b"PK-fake-apk"), "version": version, "version_code": code},
        headers={"X-Release-Key": key},
    )


def test_ci_publishes_and_people_download(client, signed_in):
    assert upload(client, key="wrong").status_code == 401
    assert upload(client).status_code == 201
    upload(client, "0.1.31", 31)
    page = signed_in.get("/app")
    assert b"0.1.31" in page.content
    link = DownloadLink.objects.get()
    assert link.token.encode() in page.content
    assert signed_in.get("/app/latest.apk").status_code == 302

    # Obtainium: no sign-in, just the personal link.
    from django.test import Client

    obtainium = Client()
    index = obtainium.get(f"/dl/{link.token}/")
    assert b'href="vchat-0.1.31.apk"' in index.content
    assert obtainium.get(f"/dl/{link.token}/vchat-0.1.30.apk").status_code == 302
    assert obtainium.get("/dl/not-a-token/").status_code == 404
    assert Release.objects.first().version == "0.1.31"


def test_app_page_needs_sign_in(client):
    assert client.get("/app").status_code == 302
