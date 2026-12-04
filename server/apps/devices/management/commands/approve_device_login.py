"""Approve a phone's sign-in code from the server, without the web page.

For the test phones: their accounts (e.g. vchat-test-1) exist only in vChat,
not in Pocket ID, so nobody can sign in to /link as them.

    python manage.py approve_device_login KXQF-7M2P vchat-test-1 --create-user

Only someone who can run commands on the server can do this.
"""

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from apps.devices.models import DeviceLogin, normalize_user_code


class Command(BaseCommand):
    help = "Approve a pending device sign-in code as someone."

    def add_arguments(self, parser):
        parser.add_argument("code")
        parser.add_argument("handle")
        parser.add_argument("--create-user", action="store_true", help="make the user if missing")

    def handle(self, *args, code, handle, create_user, **options):
        User = get_user_model()
        user = User.objects.filter(username__iexact=handle).first()
        if user is None:
            if not create_user:
                raise CommandError(f"no user @{handle}")
            user = User.objects.create_user(handle, first_name=handle)
        with transaction.atomic():
            login = DeviceLogin.objects.select_for_update().filter(user_code=normalize_user_code(code)).first()
            if login is None or login.expired or login.status != DeviceLogin.Status.PENDING:
                raise CommandError("no pending sign-in with that code")
            login.status = DeviceLogin.Status.APPROVED
            login.approved_by = user
            login.save(update_fields=["status", "approved_by"])
        self.stdout.write(f"approved {login.name} as @{user.username}")
