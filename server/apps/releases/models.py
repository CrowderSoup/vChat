"""Android app releases for the download page, and each person's own link
for Obtainium (which can't sign in)."""

import secrets

from django.conf import settings
from django.db import models


class Release(models.Model):
    version = models.CharField(max_length=40, unique=True)
    version_code = models.PositiveIntegerField()
    size = models.PositiveBigIntegerField()
    sha256 = models.CharField(max_length=64)
    blob_key = models.CharField(max_length=200)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-version_code"]

    @property
    def filename(self) -> str:
        return f"vchat-{self.version}.apk"


def new_link_token() -> str:
    return secrets.token_urlsafe(24)


class DownloadLink(models.Model):
    """`/dl/<token>/` lists the latest APK; it grants that and nothing else,
    so the token is kept as is (shown again on /app)."""

    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="download_link")
    token = models.CharField(max_length=64, unique=True, default=new_link_token)
    created_at = models.DateTimeField(auto_now_add=True)
