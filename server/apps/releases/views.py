import hashlib
import hmac

from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.http import Http404, HttpResponse, HttpResponseRedirect, JsonResponse
from django.shortcuts import get_object_or_404, render
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from apps.blobs import storage

from .models import DownloadLink, Release


@csrf_exempt
@require_POST
def upload(request):
    """CI publishes a signed APK: `X-Release-Key`, multipart `apk`,
    `version`, `version_code`."""
    key = settings.RELEASE_UPLOAD_KEY
    given = request.headers.get("X-Release-Key", "")
    if not key or not hmac.compare_digest(given, key):
        return JsonResponse({"error": "unauthorized"}, status=401)
    apk = request.FILES.get("apk")
    version = (request.POST.get("version") or "").strip()
    try:
        code = int(request.POST.get("version_code") or "")
    except ValueError:
        code = -1
    if apk is None or not version or len(version) > 40 or code < 0 or apk.size > settings.RELEASE_MAX_BYTES:
        return JsonResponse({"error": "apk, version and version_code are required"}, status=400)
    digest = hashlib.sha256()
    for chunk in apk.chunks():
        digest.update(chunk)
    apk.seek(0)
    blob_key = f"releases/vchat-{version}.apk"
    storage.put_file(blob_key, apk, "application/vnd.android.package-archive")
    release, _ = Release.objects.update_or_create(
        version=version,
        defaults={"version_code": code, "size": apk.size, "sha256": digest.hexdigest(), "blob_key": blob_key},
    )
    return JsonResponse({"version": release.version, "sha256": release.sha256}, status=201)


@login_required
def app_page(request):
    """Get the app: the latest APK, and this person's link for Obtainium."""
    link, _ = DownloadLink.objects.get_or_create(user=request.user)
    return render(
        request,
        "releases/app.html",
        {
            "release": Release.objects.first(),
            "obtainium": f"{settings.PUBLIC_URL}/dl/{link.token}/",
        },
    )


@login_required
def download_latest(request):
    release = Release.objects.first()
    if release is None:
        raise Http404
    return HttpResponseRedirect(storage.get_url(release.blob_key, release.filename))


def _link(token):
    return get_object_or_404(DownloadLink.objects.select_related("user"), token=token, user__is_active=True)


def obtainium_index(request, token):
    """A bare page Obtainium's HTML source reads: one link to the latest APK,
    its version in the file name."""
    _link(token)
    release = Release.objects.first()
    body = "<!doctype html><title>vChat</title>"
    if release:
        body += f'<a href="{release.filename}">{release.filename}</a>'
    response = HttpResponse(body)
    response["X-Robots-Tag"] = "noindex"
    response["Referrer-Policy"] = "no-referrer"
    return response


def obtainium_file(request, token, filename):
    _link(token)
    release = get_object_or_404(Release, version=filename.removeprefix("vchat-").removesuffix(".apk"))
    return HttpResponseRedirect(storage.get_url(release.blob_key, release.filename))
