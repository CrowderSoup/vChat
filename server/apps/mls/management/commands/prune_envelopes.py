from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from apps.mls.models import Envelope

# Plan decision 9: a message is deleted once every device has it, and after
# 30 days regardless (a device that long offline has to repair its chats).
KEEP_DAYS = 30


class Command(BaseCommand):
    help = "Delete undelivered envelopes older than 30 days."

    def handle(self, *args, **options):
        cutoff = timezone.now() - timedelta(days=KEEP_DAYS)
        deleted, _ = Envelope.objects.filter(created_at__lt=cutoff).delete()
        # The bucket expires the photos themselves; drop their records too.
        from apps.blobs.models import Blob

        blobs, _ = Blob.objects.filter(created_at__lt=cutoff).delete()
        self.stdout.write(f"deleted {deleted} envelopes, {blobs} photo records")
