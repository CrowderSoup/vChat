"""Delivered marks (✓✓): when a message has reached a device of everyone
else in its group. Only routing metadata: the sender-chosen message id,
whose devices acknowledged it. No read receipts, ever.

A message posted with a `message_id` gets a Delivery waiting on every other
person in the group. An ack from any of a person's devices crosses them
off; when nobody is left, it's delivered and the sender's devices in that
group hear it over SSE (`delivered`); closed apps ask on their next sync
(POST /api/delivered). Someone who leaves the group (their last device
leaves, is removed, or is signed out) stops being waited on, so a channel
doesn't stick at ✓; but a message nobody got at all never turns ✓✓."""

from django.db import transaction
from django.utils import timezone

from . import live
from .models import Delivery, Envelope, GroupMember


def record(group, message_id, user, recipients):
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


def _cross_off(deliveries, user_id, *, reached: bool):
    """Stop waiting on `user_id` in these (locked) deliveries. `reached`: they
    got it (an ack), rather than left. Saves the changed ones in one go and
    returns those that just finished."""
    now = timezone.now()
    changed, done = [], []
    for delivery in deliveries:
        if user_id not in delivery.waiting:
            continue
        delivery.waiting = [u for u in delivery.waiting if u != user_id]
        delivery.reached = delivery.reached or reached
        # Everyone left without it reaching anyone (a DM whose other person
        # left): that's not delivered, so it stays at one check.
        if not delivery.waiting and delivery.reached:
            delivery.delivered_at = now
            done.append(delivery)
        changed.append(delivery)
    Delivery.objects.bulk_update(changed, ["waiting", "reached", "delivered_at"])
    return done


def acked(device, up_to):
    """This device has its envelopes up to `up_to`: its person is no longer
    waited on for those messages. Call inside a transaction, before the
    envelopes are deleted."""
    ids = list(
        Envelope.objects.filter(
            recipient=device, id__lte=up_to, delivery__isnull=False, delivery__delivered_at__isnull=True
        )
        .values_list("delivery_id", flat=True)
        .distinct()
    )
    if not ids:
        return
    pending = Delivery.objects.select_for_update().filter(pk__in=ids, delivered_at__isnull=True).order_by("pk")
    tell(_cross_off(list(pending), device.user_id, reached=True))


def departed(user_id, group_ids):
    """`user_id` may have no device left in these groups (one left, was
    removed or signed out): stop waiting on them there. Call inside a
    transaction, after the membership changed."""
    still_in = set(
        GroupMember.objects.filter(
            group_id__in=group_ids, device__user_id=user_id, device__revoked_at__isnull=True
        ).values_list("group_id", flat=True)
    )
    gone = [g for g in set(group_ids) if g not in still_in]
    if not gone:
        return
    # (Filtered in Python: SQLite, which the tests use, can't query inside JSON lists.)
    pending = Delivery.objects.select_for_update().filter(group_id__in=gone, delivered_at__isnull=True).order_by("pk")
    tell(_cross_off(list(pending), user_id, reached=False))


def tell(done):
    """After the transaction commits: the senders' devices that are in the
    group (so trusted with it) and have the app open hear which messages got
    there. Closed ones ask on their next sync; never a push."""
    if not done:
        return
    ids: dict[tuple[int, str], list[str]] = {}
    for delivery in done:
        ids.setdefault((delivery.sender_id, delivery.group_id), []).append(delivery.message_id)
    devices: dict[tuple[int, str], list[str]] = {}
    for group_id, user_id, device_id in GroupMember.objects.filter(
        group_id__in={g for _, g in ids},
        device__user_id__in={u for u, _ in ids},
        device__revoked_at__isnull=True,
    ).values_list("group_id", "device__user_id", "device_id"):
        devices.setdefault((user_id, group_id), []).append(str(device_id))

    def run():
        for key, message_ids in ids.items():
            if devices.get(key):
                live.send(devices[key], "delivered", {"group_id": key[1], "ids": message_ids})

    transaction.on_commit(run)


def device_revoked(sender, device, **kwargs):
    """A signed-out device leaves every group it was in, as far as waiting
    on its person goes (apps.devices' `device_revoked` signal)."""
    with transaction.atomic():
        departed(device.user_id, list(GroupMember.objects.filter(device=device).values_list("group_id", flat=True)))
