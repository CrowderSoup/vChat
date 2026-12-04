from django.contrib import admin
from django.http import HttpResponse
from django.shortcuts import render
from django.urls import include, path
from django.views.generic import RedirectView


def healthz(request):
    return HttpResponse("ok", content_type="text/plain")


def home(request):
    """The only web page that isn't sign-in: where to get the app."""
    return render(request, "home.html")


def local_blob(request, key):
    """Development and tests only (no bucket): stands in for presigned URLs."""
    from pathlib import Path

    from django.conf import settings
    from django.http import Http404, HttpResponse
    from django.views.decorators.csrf import csrf_exempt

    from apps.blobs import storage

    if storage.configured() or ".." in key:
        raise Http404
    path = Path(settings.BLOB_LOCAL_DIR) / key
    if request.method == "PUT":
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(request.body)
        return HttpResponse(status=200)
    if not path.exists():
        raise Http404
    return HttpResponse(path.read_bytes(), content_type="application/octet-stream")


local_blob.csrf_exempt = True

urlpatterns = [
    path("_local_blobs/<path:key>", local_blob),
    path("healthz", healthz),
    path("", home, name="home"),
    path("", include("apps.accounts.urls")),
    path("accounts/login/", RedirectView.as_view(url="/login/", query_string=True)),
    path("accounts/", include("allauth.urls")),
    path("", include("apps.devices.urls")),
    path("", include("apps.push.urls")),
    path("", include("apps.mls.urls")),
    path("", include("apps.releases.urls")),
    path("", include("apps.blobs.urls")),
    path("admin/", admin.site.urls),
]
