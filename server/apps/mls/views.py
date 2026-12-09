"""The MLS delivery service's API (the phone's side is core/crates/vchat-core).

Ordering: each group has an epoch. A commit is accepted only for the group's
current epoch, and then the epoch moves on; an application message only for
the current epoch. Anything else is 409, and the device syncs and retries.
Every MLS blob is base64 in JSON. Group ids travel in the body, not the URL
(base64 has slashes).
"""

import asyncio
import base64
import binascii
import json
import logging
import re
import threading
import time

from asgiref.sync import sync_to_async
from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Q
from django.http import JsonResponse, StreamingHttpResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET, require_POST

from apps.devices.auth import device_from_request, device_required
from apps.devices.models import Device
from apps.push import fcm

from . import live
from .models import Delivery, Envelope, Group, GroupMember, KeyPackage, Waiting

log = logging.getLogger(__name__)

# A message's id, as its sender's device chose it (a UUID today).
MESSAGE_ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")
MAX_DELIVERED_ASK = 500
# One typing signal per device per this many seconds; the rest are dropped.
TYPING_SECONDS = 3.0
_typing_lock = threading.Lock()
_typing_at: dict[str, float] = {}

MAX_BLOB = 256 * 1024
MAX_KEY_PACKAGE = 16 * 1024
MAX_UPLOAD = 100
MAX_STORED = 200
SYNC_PAGE = 100
# An open /api/events stream lasts this long, then the app reconnects.
STREAM_SECONDS = 300
HEARTBEAT_SECONDS = 25


class BadRequest(Exception):
    pass


def _json(request) -> dict:
    try:
        data = json.loads(request.body or b"{}")
    except (ValueError, UnicodeDecodeError):
        raise BadRequest("invalid JSON")
    if not isinstance(data, dict):
        raise BadRequest("expected an object")
    return data


def _bytes(value, *, limit: int, field: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise BadRequest(f"{field} is required")
    try:
        raw = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise BadRequest(f"{field} isn't base64")
    if not raw or len(raw) > limit:
        raise BadRequest(f"{field} is too big")
    return raw


def _b64(raw) -> str:
    return base64.b64encode(bytes(raw)).decode()


def _int(value, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise BadRequest(f"{field} must be a non-negative integer")
    return value


def api(view):
    """JSON errors for BadRequest."""

    def wrapper(request, *args, **kwargs):
        try:
            return view(request, *args, **kwargs)
        except BadRequest as e:
            return JsonResponse({"error": str(e)}, status=400)

    wrapper.__name__ = view.__name__
    wrapper.__doc__ = view.__doc__
    return wrapper


def _wake(device_ids):
    """After the transaction commits: open apps over SSE, closed ones by FCM."""
    ids = [str(d) for d in set(device_ids)]
    if not ids:
        return

    def run():
        live.notify(ids)
        asleep = [d for d in ids if not live.is_listening(d)]
        if not asleep:
            return

        def push():
            from django.db import close_old_connections

            close_old_connections()
            try:
                for device in Device.objects.filter(pk__in=asleep, revoked_at__isnull=True).exclude(fcm_token=""):
                    fcm.wake(device)
            except Exception:
                log.exception("waking devices failed")
            finally:
                close_old_connections()

        threading.Thread(target=push, daemon=True).start()

    transaction.on_commit(run)


# --- this device's keys -----------------------------------------------------


@csrf_exempt
@require_POST
@device_required
@api
def register_key(request):
    """This device's MLS signature key (uncompressed P-256). Set once: a new
    key is a new device."""
    key = _bytes(_json(request).get("signature_key"), limit=65, field="signature_key")
    if len(key) != 65 or key[0] != 0x04:
        raise BadRequest("signature_key must be an uncompressed P-256 point")
    device = request.device
    if device.signature_key and bytes(device.signature_key) != key:
        return JsonResponse({"error": "this device already has a different key"}, status=409)
    if not device.signature_key:
        Device.objects.filter(pk=device.pk).update(signature_key=key)
    return JsonResponse({"status": "ok"})


def _available(device) -> int:
    return KeyPackage.objects.filter(device=device, last_resort=False).count()


@csrf_exempt
@device_required
@api
def key_packages(request):
    """GET: how many one-time key packages are left. POST: upload more (and
    optionally a new last-resort one)."""
    device = request.device
    if request.method == "GET":
        return JsonResponse({"available": _available(device)})
    if request.method != "POST":
        return JsonResponse({"error": "method not allowed"}, status=405)
    if not device.signature_key:
        return JsonResponse({"error": "register the device's signature key first"}, status=409)
    data = _json(request)
    packages = data.get("key_packages") or []
    if not isinstance(packages, list) or len(packages) > MAX_UPLOAD:
        raise BadRequest(f"key_packages: up to {MAX_UPLOAD}")
    raw = [_bytes(p, limit=MAX_KEY_PACKAGE, field="key_packages[]") for p in packages]
    last_resort = data.get("last_resort")
    last_resort_raw = _bytes(last_resort, limit=MAX_KEY_PACKAGE, field="last_resort") if last_resort else None
    first = not KeyPackage.objects.filter(device=device).exists()
    with transaction.atomic():
        room = max(MAX_STORED - _available(device), 0)
        KeyPackage.objects.bulk_create(KeyPackage(device=device, data=r) for r in raw[:room])
        if last_resort_raw:
            KeyPackage.objects.filter(device=device, last_resort=True).delete()
            KeyPackage.objects.create(device=device, data=last_resort_raw, last_resort=True)
        if first:
            # A new device, now addable. Your others sync and ask you to
            # approve it; whoever invited you before you had vChat adds you.
            waiters = Waiting.objects.filter(target=request.user)
            woken = Device.objects.filter(revoked_at__isnull=True).filter(
                Q(user=request.user) | Q(user__in=waiters.values("waiter"))
            )
            _wake(woken.exclude(pk=device.pk).values_list("pk", flat=True))
            waiters.delete()
    return JsonResponse({"available": _available(device)})


# --- other people -----------------------------------------------------------


def _user(handle):
    User = get_user_model()
    return User.objects.filter(username__iexact=(handle or "").strip(), is_active=True).first()


def _ready_devices(user):
    return Device.objects.filter(user=user, revoked_at__isnull=True, signature_key__isnull=False).order_by(
        "created_at"
    )


@require_GET
@device_required
def user(request, handle):
    """Someone's devices and their signature keys, to verify key packages
    (and, in M5, safety numbers)."""
    found = _user(handle)
    devices = list(_ready_devices(found)) if found else []
    if not devices:
        # "not installed": has an account, but no device yet (invite and wait).
        return JsonResponse({"error": "not installed" if found else "not found"}, status=404)
    own = found.pk == request.user.pk
    return JsonResponse(
        {
            "handle": found.handle,
            "display_name": found.display_name,
            # Your own devices also say what they are, for "approve this device?".
            "devices": [
                {"id": str(d.id), "signature_key": _b64(d.signature_key)}
                | (
                    {
                        "name": d.name,
                        "platform": d.platform,
                        "created_at": d.created_at.isoformat(),
                        "approved": d.approved_at is not None,
                    }
                    if own
                    else {}
                )
                for d in devices
            ],
        }
    )


@csrf_exempt
@require_POST
@device_required
@api
def claim(request):
    """One key package for each of someone's devices (not the caller's own)."""
    found = _user(_json(request).get("handle"))
    if found is None:
        return JsonResponse({"error": "not found"}, status=404)
    claimed = []
    with transaction.atomic():
        for device in _ready_devices(found).exclude(pk=request.device.pk):
            package = (
                KeyPackage.objects.select_for_update().filter(device=device, last_resort=False).order_by("id").first()
            )
            if package is not None:
                data = bytes(package.data)
                package.delete()
            else:
                last = KeyPackage.objects.filter(device=device, last_resort=True).first()
                if last is None:
                    continue
                data = bytes(last.data)
            claimed.append({"device_id": str(device.id), "key_package": _b64(data)})
    if not claimed:
        return JsonResponse({"error": "not found"}, status=404)
    return JsonResponse({"key_packages": claimed})


@csrf_exempt
@require_POST
@device_required
def wait_for(request, handle):
    """Wake me when this person's first device is ready (they were invited
    before installing vChat)."""
    found = _user(handle)
    if found is None:
        return JsonResponse({"error": "not found"}, status=404)
    if found.pk != request.user.pk:
        Waiting.objects.get_or_create(waiter=request.user, target=found)
    return JsonResponse({"status": "waiting"}, status=202)


@csrf_exempt
@require_POST
@device_required
def approve_sibling(request, device_id):
    """Another of my devices approved this one (it stops saying "waiting")."""
    updated = (
        Device.objects.filter(pk=device_id, user=request.user, revoked_at__isnull=True, approved_at__isnull=True)
        .exclude(pk=request.device.pk)
        .update(approved_at=timezone.now())
    )
    if not updated and not Device.objects.filter(pk=device_id, user=request.user).exclude(pk=request.device.pk).exists():
        return JsonResponse({"error": "not found"}, status=404)
    _wake([device_id])
    return JsonResponse({"status": "approved"})


@csrf_exempt
@require_POST
@device_required
def revoke_sibling(request, device_id):
    """Sign out another of your own devices ("Not me" on a new-device prompt,
    or removing one in You)."""
    device = Device.objects.filter(pk=device_id, user=request.user).exclude(pk=request.device.pk).first()
    if device is None:
        return JsonResponse({"error": "not found"}, status=404)
    device.revoke()
    return JsonResponse({"status": "revoked"})


# --- groups -----------------------------------------------------------------


def _group_id(value) -> str:
    raw = _bytes(value, limit=64, field="group_id")
    return _b64(raw)


@csrf_exempt
@require_POST
@device_required
@api
def create_group(request):
    """A new group at epoch 0, with the creating device as its only member."""
    group_id = _group_id(_json(request).get("group_id"))
    with transaction.atomic():
        group, created = Group.objects.get_or_create(id=group_id, defaults={"created_by": request.device})
        if not created:
            return JsonResponse({"error": "group exists"}, status=409)
        GroupMember.objects.create(group=group, device=request.device)
    return JsonResponse({"group_id": group_id, "epoch": 0}, status=201)


def _locked_group(group_id, device):
    """The group, locked for this transaction, if `device` is a member."""
    group = Group.objects.select_for_update().filter(id=group_id).first()
    if group is None or not GroupMember.objects.filter(group=group, device=device).exists():
        return None
    return group


@csrf_exempt
@require_POST
@device_required
@api
def leave(request):
    """This device leaves a group: nothing more is delivered to it. (The
    members' devices take it out of the MLS group themselves, on its
    encrypted "left" message.) A group nobody is left in is deleted."""
    group_id = _json(request).get("group_id")
    with transaction.atomic():
        group = _locked_group(group_id, request.device)
        if group is None:
            return JsonResponse({"status": "left"})  # not in it: same outcome
        GroupMember.objects.filter(group=group, device=request.device).delete()
        Envelope.objects.filter(group=group, recipient=request.device).delete()
        if not GroupMember.objects.filter(group=group).exists():
            group.delete()
    return JsonResponse({"status": "left"})


@csrf_exempt
@require_POST
@device_required
@api
def commit(request):
    """A commit for the group's current epoch: delivered to every member but
    the sender, Welcomes to the added devices; then the membership and epoch
    change. 409 (with the current epoch) if the group has moved on."""
    data = _json(request)
    group_id = _group_id(data.get("group_id"))
    epoch = _int(data.get("epoch"), "epoch")
    commit_raw = _bytes(data.get("commit"), limit=MAX_BLOB, field="commit")
    add = data.get("add_devices") or []
    remove = data.get("remove_devices") or []
    if not isinstance(add, list) or not isinstance(remove, list):
        raise BadRequest("add_devices and remove_devices are lists")
    welcome_raw = _bytes(data.get("welcome"), limit=MAX_BLOB, field="welcome") if add else None
    sender = request.device

    with transaction.atomic():
        group = _locked_group(group_id, sender)
        if group is None:
            return JsonResponse({"error": "not found"}, status=404)
        if epoch != group.epoch:
            return JsonResponse({"error": "stale epoch", "epoch": group.epoch}, status=409)
        try:
            added = list(Device.objects.filter(pk__in=add, revoked_at__isnull=True))
        except Exception:
            raise BadRequest("add_devices are device ids")
        if len(added) != len(set(add)):
            raise BadRequest("unknown device in add_devices")
        members = list(Device.objects.filter(group_memberships__group=group))
        Envelope.objects.bulk_create(
            Envelope(recipient=d, group=group, kind="commit", epoch=epoch, sender=sender, data=commit_raw)
            for d in members
            if d.pk != sender.pk
        )
        Envelope.objects.bulk_create(
            Envelope(recipient=d, group=group, kind="welcome", epoch=epoch + 1, sender=sender, data=welcome_raw)
            for d in added
        )
        for device in added:
            GroupMember.objects.get_or_create(group=group, device=device)
        if remove:
            try:
                GroupMember.objects.filter(group=group, device_id__in=remove).exclude(device=sender).delete()
            except Exception:
                raise BadRequest("remove_devices are device ids")
        group.epoch = epoch + 1
        group.save(update_fields=["epoch"])
        _wake([d.pk for d in members if d.pk != sender.pk] + [d.pk for d in added])
    return JsonResponse({"epoch": epoch + 1})


@csrf_exempt
@require_POST
@device_required
@api
def message(request):
    """An application message for the group's current epoch, to every member
    but the sender. With `message_id` (optional: older apps don't send it),
    the server tracks when it reaches the others' devices (✓✓)."""
    data = _json(request)
    group_id = _group_id(data.get("group_id"))
    epoch = _int(data.get("epoch"), "epoch")
    raw = _bytes(data.get("data"), limit=MAX_BLOB, field="data")
    message_id = data.get("message_id")
    if message_id is not None and (not isinstance(message_id, str) or not MESSAGE_ID.match(message_id)):
        raise BadRequest("message_id is up to 64 letters, digits and dashes")
    sender = request.device
    with transaction.atomic():
        group = _locked_group(group_id, sender)
        if group is None:
            return JsonResponse({"error": "not found"}, status=404)
        if epoch != group.epoch:
            return JsonResponse({"error": "stale epoch", "epoch": group.epoch}, status=409)
        recipients = list(Device.objects.filter(group_memberships__group=group).exclude(pk=sender.pk))
        delivery = _delivery(group, message_id, request.user, recipients) if message_id else None
        Envelope.objects.bulk_create(
            Envelope(
                recipient=d,
                group=group,
                kind="application",
                epoch=epoch,
                sender=sender,
                data=raw,
                # Your own other devices getting it doesn't make it delivered.
                delivery=delivery if d.user_id != sender.user_id else None,
            )
            for d in recipients
        )
        _wake([d.pk for d in recipients])
    return JsonResponse({"status": "sent"})


def _delivery(group, message_id, user, recipients):
    """The message's delivery record: waiting on every other person in the
    group. None when there's nobody else (a DM with someone who hasn't
    installed vChat yet stays at one check)."""
    others = sorted({d.user_id for d in recipients if d.user_id != user.pk and d.revoked_at is None})
    if not others:
        return None
    delivery, _ = Delivery.objects.get_or_create(
        group=group, message_id=message_id, defaults={"sender": user, "waiting": others}
    )
    # A resend of the same message adds to the same record; someone else's
    # id is left alone.
    return delivery if delivery.sender_id == user.pk else None


def _acked(device, up_to):
    """This device has these envelopes: the people it belongs to are no longer
    waited on for their messages. Returns the deliveries that just finished."""
    ids = list(
        Envelope.objects.filter(
            recipient=device, id__lte=up_to, delivery__isnull=False, delivery__delivered_at__isnull=True
        )
        .values_list("delivery_id", flat=True)
        .distinct()
    )
    if not ids:
        return []
    done = []
    now = timezone.now()
    for delivery in Delivery.objects.select_for_update().filter(pk__in=ids, delivered_at__isnull=True).order_by("pk"):
        if device.user_id not in delivery.waiting:
            continue
        delivery.waiting = [u for u in delivery.waiting if u != device.user_id]
        if not delivery.waiting:
            delivery.delivered_at = now
            done.append(delivery)
        delivery.save(update_fields=["waiting", "delivered_at"])
    return done


def _tell_delivered(done):
    """After the transaction commits: the senders' open apps (all their
    devices) hear which messages got there. Closed ones ask on their next
    sync (POST /api/delivered); never a push."""
    if not done:
        return
    by_sender: dict[int, dict[str, list[str]]] = {}
    for delivery in done:
        by_sender.setdefault(delivery.sender_id, {}).setdefault(delivery.group_id, []).append(delivery.message_id)
    devices = {
        user_id: [str(pk) for pk in Device.objects.filter(user_id=user_id, revoked_at__isnull=True).values_list("pk", flat=True)]
        for user_id in by_sender
    }

    def run():
        for user_id, groups in by_sender.items():
            for group_id, ids in groups.items():
                live.send(devices[user_id], "delivered", {"group_id": group_id, "ids": ids})

    transaction.on_commit(run)


# --- delivery ---------------------------------------------------------------


@require_GET
@device_required
def sync(request):
    """This device's envelopes after `after`, oldest first, a page at a time."""
    try:
        after = max(int(request.GET.get("after", 0)), 0)
    except ValueError:
        after = 0
    envelopes = (
        Envelope.objects.filter(recipient=request.device, id__gt=after)
        .select_related("sender__user")
        .order_by("id")[:SYNC_PAGE]
    )
    return JsonResponse(
        {
            "envelopes": [
                {
                    "id": e.id,
                    "group_id": e.group_id,
                    "kind": e.kind,
                    "epoch": e.epoch,
                    "sender_handle": e.sender.user.username if e.sender else "",
                    "sender_device": str(e.sender_id or ""),
                    "data": _b64(e.data),
                }
                for e in envelopes
            ]
        }
    )


@csrf_exempt
@require_POST
@device_required
@api
def ack(request):
    """This device has processed everything up to `up_to`: drop it. (Which
    also tells senders their messages got here: the ✓✓.)"""
    up_to = _int(_json(request).get("up_to"), "up_to")
    with transaction.atomic():
        _tell_delivered(_acked(request.device, up_to))
        deleted, _ = Envelope.objects.filter(recipient=request.device, id__lte=up_to).delete()
    return JsonResponse({"deleted": deleted})


@csrf_exempt
@require_POST
@device_required
@api
def delivered(request):
    """Which of these messages (ids the caller's person sent) have reached
    everyone: for catching up on ✓✓ missed while the app was closed."""
    ids = _json(request).get("ids") or []
    if not isinstance(ids, list) or len(ids) > MAX_DELIVERED_ASK or not all(isinstance(i, str) for i in ids):
        raise BadRequest(f"ids: up to {MAX_DELIVERED_ASK} message ids")
    found = Delivery.objects.filter(
        sender=request.user, message_id__in=ids, delivered_at__isnull=False
    ).values_list("message_id", flat=True)
    return JsonResponse({"delivered": sorted(set(found))})


@csrf_exempt
@require_POST
@device_required
@api
def typing(request):
    """Tell the others in a group whose apps are open right
    now that this person is typing. Content-free, never stored, never pushed: an app that isn't open
    simply doesn't hear it. At most one per device every few seconds."""
    group_id = _group_id(_json(request).get("group_id"))
    device = request.device
    if not GroupMember.objects.filter(group_id=group_id, device=device).exists():
        return JsonResponse({"error": "not found"}, status=404)
    now = time.monotonic()
    key = str(device.pk)
    with _typing_lock:
        if now - _typing_at.get(key, float("-inf")) < TYPING_SECONDS:
            return JsonResponse({"status": "ok"})
        _typing_at[key] = now
        if len(_typing_at) > 1000:  # forget devices that have stopped
            for k in [k for k, t in _typing_at.items() if now - t >= TYPING_SECONDS]:
                del _typing_at[k]
    others = (
        GroupMember.objects.filter(group_id=group_id, device__revoked_at__isnull=True)
        .exclude(device__user=request.user)
        .values_list("device_id", flat=True)
    )
    live.send(live.listening(others), "typing", {"group_id": group_id, "handle": request.user.handle})
    return JsonResponse({"status": "ok"})


def _sse(name: str, data: dict) -> bytes:
    return f"event: {name}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n".encode()


async def events(request):
    """Server-sent events for an open app: `wake` when something arrives
    (then the app syncs); `delivered` (ids of your messages that reached
    everyone) and `typing` (who, in which group). Ends after a few minutes;
    the app reconnects."""
    device = await sync_to_async(device_from_request)(request)
    if device is None:
        return JsonResponse({"error": "unauthorized"}, status=401)
    device_id = str(device.pk)

    async def stream():
        entry = live.subscribe(device_id)
        event = entry.event
        loop = asyncio.get_running_loop()
        deadline = loop.time() + STREAM_SECONDS
        try:
            # Anything that arrived before the stream opened: sync once now.
            yield b"event: wake\ndata: {}\n\n"
            while loop.time() < deadline:
                try:
                    await asyncio.wait_for(event.wait(), HEARTBEAT_SECONDS)
                    event.clear()
                    wake, queued = entry.take()
                    for name, data in queued:
                        yield _sse(name, data)
                    if wake:
                        yield b"event: wake\ndata: {}\n\n"
                except TimeoutError:
                    yield b": ping\n\n"
        finally:
            live.unsubscribe(device_id, entry)

    response = StreamingHttpResponse(stream(), content_type="text/event-stream")
    response["Cache-Control"] = "no-cache"
    response["X-Accel-Buffering"] = "no"
    return response
