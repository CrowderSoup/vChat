"""Phones (and later computers) signed in to vChat.

A device signs in with a code shown on it and approved on a web page by a
signed-in person (OAuth's device flow, RFC 8628, in its simplest form). It
then holds one long-lived bearer token. The server keeps only the token's
SHA-256, so a database leak doesn't hand out working tokens. Signing out, or
revoking from the admin, sets `revoked_at` and the token stops working.

In M2 a device also gets its MLS signature key and FCM token here: one
device is one MLS member.
"""

import hashlib
import secrets
import uuid
from datetime import timedelta

from django.conf import settings
from django.db import models
from django.dispatch import Signal
from django.utils import timezone

# A device was signed out (kwargs: device). apps.mls stops waiting on it
# for delivered marks; devices doesn't need to know about MLS.
device_revoked = Signal()

TOKEN_PREFIX = "vct_"
# No vowels (no words), no 0/O/1/I: easy to read off a phone and type.
USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789"


def hash_secret(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def new_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(32)


def new_user_code() -> str:
    raw = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(8))
    return f"{raw[:4]}-{raw[4:]}"


def normalize_user_code(value: str) -> str:
    raw = "".join(ch for ch in (value or "").upper() if ch.isalnum())
    return f"{raw[:4]}-{raw[4:8]}" if len(raw) == 8 else ""


class Platform(models.TextChoices):
    ANDROID = "android", "Android"
    IOS = "ios", "iOS"
    MACOS = "macos", "macOS"
    LINUX = "linux", "Linux"
    CLI = "cli", "Command line"
    WEB = "web", "Browser"


# A browser signs itself out after this long unused: it may be a computer
# other people use. "Remember this computer" off: it keeps nothing once the
# tab closes, so its device is only left over.
WEB_IDLE_HOURS = 14 * 24
WEB_FORGET_HOURS = 24


class Device(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="devices")
    name = models.CharField(max_length=80)
    platform = models.CharField(max_length=16, choices=Platform.choices)
    token_hash = models.CharField(max_length=64, unique=True)
    created_at = models.DateTimeField(auto_now_add=True)
    last_seen_at = models.DateTimeField(null=True, blank=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    # This device's MLS signature key: uncompressed P-256 (65 bytes), set once.
    signature_key = models.BinaryField(null=True, blank=True)
    # Firebase Cloud Messaging registration token, for wake-ups (apps/push).
    fcm_token = models.CharField(max_length=4096, blank=True)
    fcm_token_updated_at = models.DateTimeField(null=True, blank=True)
    # Let into your chats by another of your devices (it shows the new device
    # it's in; your other devices still decide for themselves).
    approved_at = models.DateTimeField(null=True, blank=True)

    # Signed out by the server after this long unused (browsers only).
    idle_hours = models.PositiveIntegerField(null=True, blank=True)

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.user} · {self.name}"

    @property
    def active(self) -> bool:
        return self.revoked_at is None

    @property
    def idle(self) -> bool:
        """Unused for longer than it may be."""
        if self.idle_hours is None:
            return False
        return timezone.now() - (self.last_seen_at or self.created_at) > timedelta(hours=self.idle_hours)

    def revoke(self):
        if self.revoked_at is None:
            self.revoked_at = timezone.now()
            self.fcm_token = ""
            self.save(update_fields=["revoked_at", "fcm_token"])
            device_revoked.send(sender=Device, device=self)


class DeviceLogin(models.Model):
    """A sign-in in progress: the code on the phone, waiting for approval."""

    class Status(models.TextChoices):
        PENDING = "pending"
        APPROVED = "approved"
        DENIED = "denied"
        CONSUMED = "consumed"

    device_code_hash = models.CharField(max_length=64, unique=True)
    user_code = models.CharField(max_length=9, unique=True)
    name = models.CharField(max_length=80)
    platform = models.CharField(max_length=16, choices=Platform.choices)
    idle_hours = models.PositiveIntegerField(null=True, blank=True)  # for its Device
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.PENDING)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    approved_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.CASCADE)
    device = models.OneToOneField(Device, null=True, blank=True, on_delete=models.SET_NULL)

    @property
    def noun(self) -> str:
        return {Platform.ANDROID: "phone", Platform.IOS: "phone", Platform.WEB: "browser"}.get(self.platform, "computer")

    @property
    def expired(self) -> bool:
        return timezone.now() >= self.expires_at
