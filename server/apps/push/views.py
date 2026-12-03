import json

from django.db import transaction
from django.http import JsonResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from apps.devices.auth import device_required
from apps.devices.models import Device

from . import fcm
from .models import Notice


def _json(request) -> dict:
    try:
        data = json.loads(request.body or b"{}")
    except (ValueError, UnicodeDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


@csrf_exempt
@require_POST
@device_required
def set_token(request):
    """The phone's FCM registration token (it changes now and then)."""
    token = str(_json(request).get("fcm_token") or "").strip()
    if len(token) > 4096:
        return JsonResponse({"error": "invalid_token"}, status=400)
    # A token belongs to one install: if another device row had it (a
    # reinstall), that row no longer receives pushes.
    if token:
        Device.objects.filter(fcm_token=token).exclude(pk=request.device.pk).update(fcm_token="")
    Device.objects.filter(pk=request.device.pk).update(fcm_token=token, fcm_token_updated_at=timezone.now())
    return JsonResponse({"status": "ok", "push": bool(token)})


@csrf_exempt
@require_POST
@device_required
def test_push(request):
    """Queue a test notice and wake this device in `delay_seconds` (0–60),
    so there's time to close the app first."""
    try:
        delay = min(max(int(_json(request).get("delay_seconds", 15)), 0), 60)
    except (TypeError, ValueError):
        delay = 15
    has_token = bool(request.device.fcm_token)
    fcm.wake_later(request.device.pk, delay, before=fcm.queue_test_notice)
    return JsonResponse({"scheduled_in": delay, "push": has_token})


@csrf_exempt
@require_POST
@device_required
def claim(request):
    """Everything waiting for this device, once. Called after a wake-up."""
    with transaction.atomic():
        notices = list(
            Notice.objects.select_for_update().filter(device=request.device, claimed_at__isnull=True)[:20]
        )
        Notice.objects.filter(pk__in=[n.pk for n in notices]).update(claimed_at=timezone.now())
    return JsonResponse(
        {
            "notices": [
                {"id": n.pk, "title": n.title, "body": n.body, "created_at": n.created_at.isoformat()}
                for n in notices
            ]
        }
    )
