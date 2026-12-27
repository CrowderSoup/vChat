"""Seed the Django database used by dev/pages_shots.mjs. Prints the session key."""
import json, os, sys
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
sys.path.insert(0, os.getcwd())
import django
django.setup()
from django.core.management import call_command
from django.contrib.auth import get_user_model
from django.contrib.sessions.backends.db import SessionStore
from django.utils import timezone
from datetime import timedelta
from apps.devices.models import DeviceLogin, hash_secret
from apps.releases.models import Release, DownloadLink
call_command("migrate", verbosity=0, interactive=False)
User = get_user_model()
u = User.objects.create_user("aaron", first_name="Aaron", email="aaron@example.com")
User.objects.create_user("AveryQuinn", first_name="Avery")
now = timezone.now()
Release.objects.create(platform="android", version="0.1.31", version_code=31, size=3, sha256="a"*64, blob_key="releases/android/vchat-0.1.31.apk", filename="vchat-0.1.31.apk")
Release.objects.create(platform="macos", version="0.1.50", version_code=50, size=3, sha256="b"*64, blob_key="releases/macos/vChat-0.1.50-arm64.dmg", filename="vChat-0.1.50-arm64.dmg")
DownloadLink.objects.create(user=u, token="demo-obtainium-token-123")
for code, name, platform in [("SHRN-M53W", "Pixel 8", "android"), ("T498-35WN", "Chrome", "web"), ("BCDF-GHJK", "Denied Phone", "ios")]:
    DeviceLogin.objects.create(device_code_hash=hash_secret("dc-" + code), user_code=code, name=name, platform=platform, expires_at=now + timedelta(hours=1))
s = SessionStore()
s["_auth_user_id"] = str(u.pk)
s["_auth_user_backend"] = "django.contrib.auth.backends.ModelBackend"
s["_auth_user_hash"] = u.get_session_auth_hash()
s.create()
print(json.dumps({"session": s.session_key}))
