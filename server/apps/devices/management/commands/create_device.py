"""Make a device token without the phone flow: for the vchat CLI and tests.

    python manage.py create_device aaron --name "laptop CLI" --platform cli

Prints the token once. Revoke it from the admin (Devices) when done.
"""

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError

from apps.devices.models import Device, Platform, hash_secret, new_token


class Command(BaseCommand):
    help = "Create a device for someone and print its token."

    def add_arguments(self, parser):
        parser.add_argument("handle")
        parser.add_argument("--name", default="CLI")
        parser.add_argument("--platform", default=Platform.CLI, choices=Platform.values)
        parser.add_argument("--create-user", action="store_true", help="make the user if missing (development)")

    def handle(self, *args, handle, name, platform, create_user, **options):
        User = get_user_model()
        user = User.objects.filter(username__iexact=handle).first()
        if user is None:
            if not create_user:
                raise CommandError(f"no user @{handle}")
            user = User.objects.create_user(handle, first_name=handle.capitalize())
        token = new_token()
        Device.objects.create(user=user, name=name, platform=platform, token_hash=hash_secret(token))
        self.stdout.write(token)
