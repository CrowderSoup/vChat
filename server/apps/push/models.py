"""Things waiting for a device to fetch after a wake-up.

The push itself never carries content (plan decision 3): the server sends an
empty "wake" through FCM, and the phone fetches what's waiting over its own
authenticated connection. In M1 what's waiting is a plain test notice; from
M2 it's MLS ciphertext, fetched the same way.
"""

from django.db import models


class Notice(models.Model):
    device = models.ForeignKey("devices.Device", on_delete=models.CASCADE, related_name="notices")
    title = models.CharField(max_length=120)
    body = models.CharField(max_length=500)
    created_at = models.DateTimeField(auto_now_add=True)
    claimed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["created_at"]
