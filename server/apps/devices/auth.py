"""Bearer-token auth for the phones' API."""

from datetime import timedelta
from functools import wraps

from django.http import JsonResponse
from django.utils import timezone

import observability

from .models import TOKEN_PREFIX, Device, hash_secret

# last_seen_at is written at most this often, not on every request.
SEEN_EVERY = timedelta(minutes=5)


def device_from_request(request) -> Device | None:
    header = request.headers.get("Authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.startswith(TOKEN_PREFIX):
        return None
    device = (
        Device.objects.select_related("user")
        .filter(token_hash=hash_secret(token.strip()), revoked_at__isnull=True, user__is_active=True)
        .first()
    )
    if device is None:
        return None
    if device.idle:
        device.revoke()
        return None
    now = timezone.now()
    if device.last_seen_at is None or now - device.last_seen_at > SEEN_EVERY:
        Device.objects.filter(pk=device.pk).update(last_seen_at=now)
        device.last_seen_at = now
    return device


def device_required(view):
    """The view gets `request.device` and `request.user` from the token, or
    the caller gets 401. Sessions are never accepted here."""

    @wraps(view)
    def wrapper(request, *args, **kwargs):
        device = device_from_request(request)
        if device is None:
            return JsonResponse({"error": "unauthorized"}, status=401)
        request.device = device
        request.user = device.user
        observability.set_user(device.user)
        return view(request, *args, **kwargs)

    return wrapper
