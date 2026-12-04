"""The vChat bucket (DigitalOcean Spaces, crowder-cloud's terraform/vchat.tf).

- `blobs/…`: photos, encrypted on the phone before upload (M4). Deleted by the
  bucket after 30 days.
- `releases/…`: the Android app's APKs, for the download page.

Phones talk to the bucket through short-lived presigned URLs; the server
never handles photo bytes. Without BLOB_* settings (development, tests) a
directory stands in (BLOB_LOCAL_DIR) and URLs point back at the server.
"""

from __future__ import annotations

from pathlib import Path

from django.conf import settings

EXPIRES = 300


def _client():
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url=settings.BLOB_ENDPOINT,
        region_name=settings.BLOB_REGION,
        aws_access_key_id=settings.BLOB_ACCESS_KEY_ID,
        aws_secret_access_key=settings.BLOB_SECRET_ACCESS_KEY,
        config=Config(signature_version="s3v4"),
    )


def configured() -> bool:
    return bool(settings.BLOB_BUCKET and settings.BLOB_ACCESS_KEY_ID)


def _local(key: str) -> Path:
    path = Path(settings.BLOB_LOCAL_DIR) / key
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def put_file(key: str, fileobj, content_type: str) -> None:
    if not configured():
        with open(_local(key), "wb") as out:
            for chunk in iter(lambda: fileobj.read(1 << 20), b""):
                out.write(chunk)
        return
    _client().upload_fileobj(fileobj, settings.BLOB_BUCKET, key, ExtraArgs={"ContentType": content_type})


def get_url(key: str, filename: str | None = None) -> str:
    """A short-lived URL to download `key`."""
    if not configured():
        return f"{settings.PUBLIC_URL}/_local_blobs/{key}"
    params = {"Bucket": settings.BLOB_BUCKET, "Key": key}
    if filename:
        params["ResponseContentDisposition"] = f'attachment; filename="{filename}"'
    return _client().generate_presigned_url("get_object", Params=params, ExpiresIn=EXPIRES)


def put_url(key: str, size: int) -> str:
    """A short-lived URL the phone PUTs exactly `size` bytes to."""
    if not configured():
        return f"{settings.PUBLIC_URL}/_local_blobs/{key}"
    return _client().generate_presigned_url(
        "put_object",
        Params={"Bucket": settings.BLOB_BUCKET, "Key": key, "ContentLength": size, "ContentType": "application/octet-stream"},
        ExpiresIn=EXPIRES,
    )


def exists(key: str) -> int | None:
    """The object's size, or None."""
    if not configured():
        path = Path(settings.BLOB_LOCAL_DIR) / key
        return path.stat().st_size if path.exists() else None
    from botocore.exceptions import ClientError

    try:
        return _client().head_object(Bucket=settings.BLOB_BUCKET, Key=key)["ContentLength"]
    except ClientError:
        return None


def delete(key: str) -> None:
    if not configured():
        (Path(settings.BLOB_LOCAL_DIR) / key).unlink(missing_ok=True)
        return
    _client().delete_object(Bucket=settings.BLOB_BUCKET, Key=key)
