"""Waking phones through Firebase Cloud Messaging (HTTP v1).

Every push is the same data-only message, {"t": "wake"}, with no content and
no chat id (plan decision 3): Google learns only that something arrived for
a phone. High priority, so Android delivers it in Doze; collapsed, so a burst
of messages is one wake-up.
"""

from __future__ import annotations

import json
import logging
import threading

import requests
from django.conf import settings

log = logging.getLogger(__name__)

SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
WAKE = {"t": "wake"}


class Sender:
    def __init__(self, service_account: dict):
        from google.oauth2 import service_account as sa

        self.project = service_account["project_id"]
        self.credentials = sa.Credentials.from_service_account_info(service_account, scopes=[SCOPE])
        self.lock = threading.Lock()
        self.http = requests.Session()

    def _access_token(self) -> str:
        from google.auth.transport.requests import Request

        with self.lock:
            if not self.credentials.valid:
                self.credentials.refresh(Request())
            return self.credentials.token

    def send(self, token: str) -> str:
        """"sent", "unregistered" (the token is dead: forget it), or "error"."""
        body = {
            "message": {
                "token": token,
                "data": WAKE,
                "android": {"priority": "HIGH", "ttl": "600s", "collapse_key": "wake"},
            }
        }
        try:
            response = self.http.post(
                f"https://fcm.googleapis.com/v1/projects/{self.project}/messages:send",
                json=body,
                headers={"Authorization": f"Bearer {self._access_token()}"},
                timeout=10,
            )
        except Exception:
            log.exception("FCM send failed")
            return "error"
        if response.ok:
            return "sent"
        if response.status_code == 404 or "UNREGISTERED" in response.text:
            return "unregistered"
        log.warning("FCM send failed: %s %s", response.status_code, response.text[:300])
        return "error"


_sender: Sender | None = None
_sender_lock = threading.Lock()


def get_sender() -> Sender | None:
    """The sender, or None while FCM_SERVICE_ACCOUNT isn't set (development)."""
    global _sender
    if not settings.FCM_SERVICE_ACCOUNT:
        return None
    with _sender_lock:
        if _sender is None:
            _sender = Sender(json.loads(settings.FCM_SERVICE_ACCOUNT))
        return _sender


def wake(device) -> str:
    """Wake one device. "sent", "no_token", "not_configured", "unregistered" or "error"."""
    if not device.fcm_token:
        return "no_token"
    sender = get_sender()
    if sender is None:
        log.info("FCM not configured; would wake device %s", device.pk)
        return "not_configured"
    result = sender.send(device.fcm_token)
    if result == "unregistered":
        type(device).objects.filter(pk=device.pk, fcm_token=device.fcm_token).update(fcm_token="")
    return result


def wake_later(device_id, seconds: float, before=None):
    """Wake a device after a delay, in a thread (the server is one process).
    `before` runs first, in the same thread (e.g. to queue a notice)."""

    def run():
        from apps.devices.models import Device

        try:
            device = Device.objects.filter(pk=device_id, revoked_at__isnull=True).first()
            if device is None:
                return
            if before:
                before(device)
            wake(device)
        except Exception:
            log.exception("delayed wake failed")

    def in_thread():
        # Its own database connection: open fresh, closed when done. (Inline,
        # the caller's connection is left alone.)
        from django.db import close_old_connections

        close_old_connections()
        try:
            run()
        finally:
            close_old_connections()

    if seconds <= 0:
        run()
        return
    timer = threading.Timer(seconds, in_thread)
    timer.daemon = True
    timer.start()


def queue_test_notice(device):
    from .models import Notice

    Notice.objects.create(device=device, title="vChat", body="Push works! This arrived while vChat was closed.")
