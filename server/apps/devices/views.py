import json
import secrets
from datetime import timedelta

from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.db import transaction
from django.http import JsonResponse
from django.shortcuts import render
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods, require_POST

from .auth import device_required
from .models import WEB_FORGET_HOURS, WEB_IDLE_HOURS, Device, DeviceLogin, Platform, hash_secret, new_token, new_user_code, normalize_user_code

# More sign-ins waiting than this at once is someone hammering the endpoint.
MAX_PENDING = 50


def _json(request) -> dict:
    try:
        data = json.loads(request.body or b"{}")
    except (ValueError, UnicodeDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _device_json(device: Device) -> dict:
    return {
        "id": str(device.id),
        "name": device.name,
        "platform": device.platform,
        "created_at": device.created_at.isoformat(),
    }


def _user_json(user) -> dict:
    return {"handle": user.handle, "display_name": user.display_name}


# --- the phone's side ------------------------------------------------------


@csrf_exempt
@require_POST
def login_start(request):
    """A device asks to sign in. It shows `user_code` and opens
    `verification_uri_complete`, then polls `login_poll` with `device_code`.
    A browser also says whether to `remember` it (keep it signed in after
    the tab closes)."""
    data = _json(request)
    name = str(data.get("name") or "").strip()[:80] or "Phone"
    platform = str(data.get("platform") or "")
    if platform not in Platform.values:
        return JsonResponse({"error": "invalid_platform"}, status=400)

    idle_hours = None
    if platform == Platform.WEB:
        idle_hours = WEB_FORGET_HOURS if data.get("remember") is False else WEB_IDLE_HOURS

    now = timezone.now()
    DeviceLogin.objects.filter(expires_at__lt=now - timedelta(days=1)).delete()
    if DeviceLogin.objects.filter(status=DeviceLogin.Status.PENDING, expires_at__gt=now).count() >= MAX_PENDING:
        return JsonResponse({"error": "slow_down"}, status=429)

    device_code = secrets.token_urlsafe(32)
    ttl = settings.DEVICE_LOGIN_TTL_SECONDS
    for _ in range(5):  # a clash on user_code is very unlikely; retry if it happens
        user_code = new_user_code()
        if not DeviceLogin.objects.filter(user_code=user_code).exists():
            break
    DeviceLogin.objects.create(
        device_code_hash=hash_secret(device_code),
        user_code=user_code,
        name=name,
        platform=platform,
        idle_hours=idle_hours,
        expires_at=now + timedelta(seconds=ttl),
    )
    link = f"{settings.PUBLIC_URL}/link"
    return JsonResponse(
        {
            "device_code": device_code,
            "user_code": user_code,
            "verification_uri": link,
            "verification_uri_complete": f"{link}?code={user_code}",
            "interval": settings.DEVICE_LOGIN_INTERVAL_SECONDS,
            "expires_in": ttl,
        }
    )


@csrf_exempt
@require_POST
def login_poll(request):
    """`{"status": "pending" | "denied" | "expired"}`, or once approved, the
    device's token, exactly once."""
    code = str(_json(request).get("device_code") or "")
    if not code:
        return JsonResponse({"error": "invalid_request"}, status=400)
    with transaction.atomic():
        login = DeviceLogin.objects.select_for_update().filter(device_code_hash=hash_secret(code)).first()
        if login is None or login.status == DeviceLogin.Status.CONSUMED:
            return JsonResponse({"status": "expired"})
        if login.status == DeviceLogin.Status.DENIED:
            return JsonResponse({"status": "denied"})
        if login.expired:
            return JsonResponse({"status": "expired"})
        if login.status == DeviceLogin.Status.PENDING:
            return JsonResponse({"status": "pending"})
        token = new_token()
        device = Device.objects.create(
            user=login.approved_by,
            name=login.name,
            platform=login.platform,
            idle_hours=login.idle_hours,
            token_hash=hash_secret(token),
        )
        login.device = device
        login.status = DeviceLogin.Status.CONSUMED
        login.save(update_fields=["device", "status"])
    return JsonResponse(
        {"status": "approved", "token": token, "device": _device_json(device), "user": _user_json(device.user)}
    )


@require_http_methods(["GET"])
@device_required
def me(request):
    return JsonResponse({"user": _user_json(request.user), "device": _device_json(request.device)})


@csrf_exempt
@require_POST
@device_required
def sign_out(request):
    """The phone signs itself out: its token stops working."""
    request.device.revoke()
    return JsonResponse({"status": "signed_out"})


# --- the person's side (a web page, signed in with Pocket ID) ---------------


@login_required
@require_http_methods(["GET", "POST"])
def link(request):
    """Approve a phone: the code it shows must match the one here."""
    code = normalize_user_code(request.POST.get("code") or request.GET.get("code") or "")
    login = None
    error = ""
    if code:
        login = DeviceLogin.objects.filter(user_code=code).first()
        if login is None or login.expired or login.status != DeviceLogin.Status.PENDING:
            login, error = None, "That code didn't work. It may have expired: start again on the device."
    elif request.method == "POST" or request.GET.get("code"):
        error = "Codes look like KXQF-7M2P."

    if request.method == "POST" and login is not None:
        decision = request.POST.get("decision")
        with transaction.atomic():
            login = DeviceLogin.objects.select_for_update().get(pk=login.pk)
            if login.status == DeviceLogin.Status.PENDING and not login.expired:
                if decision == "approve":
                    login.status = DeviceLogin.Status.APPROVED
                    login.approved_by = request.user
                else:
                    login.status = DeviceLogin.Status.DENIED
                login.save(update_fields=["status", "approved_by"])
        return render(request, "devices/link_done.html", {"login": login})

    return render(request, "devices/link.html", {"login": login, "code": code, "error": error})
