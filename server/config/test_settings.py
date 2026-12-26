import os
import tempfile
from pathlib import Path

from .settings import *  # noqa: F403

SECRET_KEY = "test"
DEBUG = True
# SQLite in memory, unless DATABASE_URL picks Postgres (CI), as in production.
if os.environ.get("DATABASE_URL"):
    DATABASES = {"default": env.db("DATABASE_URL")}  # noqa: F405
else:
    DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
STATIC_ROOT = Path(tempfile.mkdtemp(prefix="vchat-static-"))
PASSWORD_HASHERS = ["django.contrib.auth.hashers.MD5PasswordHasher"]
STORAGES = {
    "default": {"BACKEND": "django.core.files.storage.FileSystemStorage"},
    "staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"},
}
SECURE_SSL_REDIRECT = False
SECURE_HSTS_SECONDS = 0
ALLOWED_HOSTS = ["testserver", "localhost"]
PUBLIC_URL = "https://vchat.example"
WEB_ORIGIN = "https://chat.example"
FCM_SERVICE_ACCOUNT = ""
BLOB_BUCKET = ""
BLOB_ACCESS_KEY_ID = ""
BLOB_LOCAL_DIR = tempfile.mkdtemp(prefix="vchat-blobs-")
RELEASE_UPLOAD_KEY = "test-release-key"
