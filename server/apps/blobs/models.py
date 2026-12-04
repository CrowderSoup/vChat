"""Encrypted photos in the bucket. The server knows each one's size and
uploader, never what's in it (the key is inside an MLS message)."""

import uuid

from django.db import models


class Blob(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    uploader = models.ForeignKey("devices.Device", null=True, on_delete=models.SET_NULL, related_name="+")
    size = models.PositiveBigIntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

    @property
    def key(self) -> str:
        return f"blobs/{self.id}"
