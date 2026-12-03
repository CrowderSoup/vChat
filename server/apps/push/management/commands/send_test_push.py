from django.core.management.base import BaseCommand, CommandError

from apps.devices.models import Device
from apps.push import fcm


class Command(BaseCommand):
    help = "Queue a test notice for each of someone's signed-in devices and wake them."

    def add_arguments(self, parser):
        parser.add_argument("handle")

    def handle(self, *args, handle, **options):
        devices = Device.objects.filter(user__username=handle, revoked_at__isnull=True)
        if not devices:
            raise CommandError(f"@{handle} has no signed-in devices")
        for device in devices:
            fcm.queue_test_notice(device)
            self.stdout.write(f"{device.name}: {fcm.wake(device)}")
