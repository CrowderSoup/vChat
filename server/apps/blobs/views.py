import json
from datetime import timedelta

from django.http import JsonResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET, require_POST

from apps.devices.auth import device_required

from . import storage
from .models import Blob

MAX_BYTES = 15 * 1024 * 1024
# The bucket deletes blobs/… after 30 days (crowder-cloud terraform/vchat.tf).
KEEP = timedelta(days=30)
# A device can't fill the bucket: uploads in the last day, per device.
DAILY_BYTES = 500 * 1024 * 1024


@csrf_exempt
@require_POST
@device_required
def create(request):
    """Room for one encrypted photo: an id and a URL to PUT exactly `size` bytes to."""
    try:
        size = int(json.loads(request.body or b"{}").get("size"))
    except (TypeError, ValueError, AttributeError):
        return JsonResponse({"error": "size is required"}, status=400)
    if not 0 < size <= MAX_BYTES:
        return JsonResponse({"error": "too big"}, status=400)
    since = timezone.now() - timedelta(days=1)
    used = sum(Blob.objects.filter(uploader=request.device, created_at__gte=since).values_list("size", flat=True))
    if used + size > DAILY_BYTES:
        return JsonResponse({"error": "slow_down"}, status=429)
    blob = Blob.objects.create(uploader=request.device, size=size)
    return JsonResponse({"id": str(blob.id), "put_url": storage.put_url(blob.key, size)}, status=201)


@require_GET
@device_required
def get(request, blob_id):
    """A short-lived URL to download an encrypted photo. Any signed-in
    device may ask: the id is unguessable and the bytes are ciphertext."""
    blob = Blob.objects.filter(id=blob_id, created_at__gte=timezone.now() - KEEP).first()
    if blob is None:
        return JsonResponse({"error": "not found"}, status=404)
    return JsonResponse({"get_url": storage.get_url(blob.key)})
