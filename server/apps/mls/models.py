"""The MLS delivery service: everything here is ciphertext or routing.

The server never parses MLS. It stores key packages for others to claim,
keeps each group's membership (which devices to deliver to) and epoch (to
order commits), and holds each device's undelivered envelopes until the
device acknowledges them. Channel names, message text and photos never reach
these tables in the clear.
"""

from django.conf import settings
from django.db import models


class KeyPackage(models.Model):
    """A device's MLS key package: lets someone add that device to a group.
    One-time ones are deleted when claimed; the last-resort one is reused."""

    device = models.ForeignKey("devices.Device", on_delete=models.CASCADE, related_name="key_packages")
    data = models.BinaryField()
    last_resort = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["id"]
        indexes = [models.Index(fields=["device", "last_resort"])]


class Group(models.Model):
    """An MLS group: a chat. `id` is the MLS group id, base64 (chosen by the
    creating device, random). The server never knows what the chat is."""

    id = models.CharField(primary_key=True, max_length=100)
    epoch = models.BigIntegerField(default=0)
    created_by = models.ForeignKey("devices.Device", null=True, on_delete=models.SET_NULL, related_name="+")
    created_at = models.DateTimeField(auto_now_add=True)


class GroupMember(models.Model):
    group = models.ForeignKey(Group, on_delete=models.CASCADE, related_name="members")
    device = models.ForeignKey("devices.Device", on_delete=models.CASCADE, related_name="group_memberships")

    class Meta:
        constraints = [models.UniqueConstraint(fields=["group", "device"], name="unique_group_member")]


class Envelope(models.Model):
    """One MLS message waiting for one device, deleted when acknowledged
    (or after 30 days: prune_envelopes)."""

    class Kind(models.TextChoices):
        WELCOME = "welcome"
        COMMIT = "commit"
        APPLICATION = "application"

    recipient = models.ForeignKey("devices.Device", on_delete=models.CASCADE, related_name="inbox")
    group = models.ForeignKey(Group, on_delete=models.CASCADE, related_name="+")
    kind = models.CharField(max_length=12, choices=Kind.choices)
    epoch = models.BigIntegerField()
    sender = models.ForeignKey("devices.Device", null=True, on_delete=models.SET_NULL, related_name="+")
    data = models.BinaryField()
    # The message this carries, when its sender asked to know it arrived.
    delivery = models.ForeignKey("Delivery", null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["id"]
        indexes = [models.Index(fields=["recipient", "id"])]


class Delivery(models.Model):
    """Whether a message reached everyone it was for: the ✓✓. Outlives its
    envelopes (they go on ack), so the sender's devices can ask later.

    `message_id` is the id the sender's device gave the message (a random
    UUID; routing metadata like the group id, never the content). `waiting`
    is the other people (user ids) none of whose devices has acknowledged it
    yet; when it's empty, `delivered_at` is set (if it reached anyone: see
    `reached`). No read receipts, ever: this only says a device picked it up.
    The logic is in delivery.py."""

    group = models.ForeignKey(Group, on_delete=models.CASCADE, related_name="+")
    message_id = models.CharField(max_length=64)
    sender = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+")
    waiting = models.JSONField(default=list)
    # Someone acknowledged it (rather than everyone leaving before they did).
    reached = models.BooleanField(default=False)
    delivered_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["group", "message_id"], name="unique_delivery")]
        indexes = [models.Index(fields=["sender", "message_id"]), models.Index(fields=["created_at"])]


class Waiting(models.Model):
    """Someone invited a person who hasn't installed vChat yet. When that
    person's first device is ready, the inviter's devices are woken to add
    them. (No group ids here: just who is waiting on whom.)"""

    waiter = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+")
    target = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="waited_on")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["waiter", "target"], name="unique_waiting")]
