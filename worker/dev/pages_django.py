"""Render the old Django pages for dev/pages_compare.mjs with the same made-up data."""
import json, os, sys, tempfile
from pathlib import Path

db_dir = tempfile.mkdtemp(prefix="vchat-pages-")
os.environ.update({
    "DATABASE_URL": f"sqlite:///{db_dir}/db.sqlite3",
    "DJANGO_SETTINGS_MODULE": "config.test_settings",
    "DEBUG": "1", "SECRET_KEY": "pages-only",
    "PUBLIC_URL": "http://vchat", "WEB_ORIGIN": "https://chat.example",
    "POCKET_ID_URL": "https://id.example", "POCKET_ID_CLIENT_ID": "vchat-client", "POCKET_ID_CLIENT_SECRET": "secret",
})
sys.path.insert(0, os.getcwd())
import django
django.setup()
from django.conf import settings
settings.PUBLIC_URL = "http://vchat"
from django.core.management import call_command
from django.test import Client
from django.utils import timezone
from datetime import timedelta
from apps.users.models import User
from apps.devices.models import Device, DeviceLogin, hash_secret
from apps.releases.models import Release, DownloadLink

call_command("migrate", verbosity=0, interactive=False)
u = User.objects.create_user("aaron", first_name="Aaron", email="aaron@example.com")
User.objects.create_user("AveryQuinn", first_name="Avery")
now = timezone.now()
Release.objects.create(platform="android", version="0.1.31", version_code=31, size=3, sha256="a"*64, blob_key="releases/android/vchat-0.1.31.apk", filename="vchat-0.1.31.apk")
Release.objects.create(platform="macos", version="0.1.50", version_code=50, size=3, sha256="b"*64, blob_key="releases/macos/vChat-0.1.50-arm64.dmg", filename="vChat-0.1.50-arm64.dmg")
# Same id/token for the Obtainium link on both sides.
DownloadLink.objects.create(user=u, token="demo-obtainium-token-123")
for code, name, platform in [("SHRN-M53W", "Pixel 8", "android"), ("T498-35WN", "Chrome", "web"), ("BCDF-GHJK", "Denied Phone", "ios")]:
    DeviceLogin.objects.create(device_code_hash=hash_secret("dc-" + code), user_code=code, name=name, platform=platform, expires_at=now + timedelta(hours=1))

out = {}
def grab(name, path, method="get", data=None):
    c = Client()
    if name != "login_configured" and name not in ("home", "error", "cancelled", "inactive", "link_unauth"):
        c.force_login(u)
    r = getattr(c, method)(path, data or {})
    out[name] = {"status": r.status_code, "html": r.content.decode(), "headers": {k.lower(): v for k, v in r.headers.items()}}

grab("home", "/")
grab("login_configured", "/login/")
grab("link_unauth", "/link")
grab("link_form", "/link")
grab("link_badformat", "/link?code=bad")
grab("link_badcode", "/link?code=ABCD-EFGH")
grab("link_approve", "/link?code=SHRN-M53W")
grab("link_approve_web", "/link?code=T498-35WN")
grab("link_done_approved", "/link", "post", {"code": "SHRN-M53W", "decision": "approve"})
grab("link_done_web", "/link", "post", {"code": "T498-35WN", "decision": "approve"})
grab("link_done_denied", "/link", "post", {"code": "BCDF-GHJK", "decision": "deny"})
grab("app", "/app")
grab("error", "/accounts/3rdparty/login/error/")
grab("cancelled", "/accounts/3rdparty/login/cancelled/")
grab("inactive", "/accounts/inactive/")
print(json.dumps(out))
