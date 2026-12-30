#!/usr/bin/env python3
"""Resumable vChat move: old Postgres + Spaces -> new SQLite object + R2.

Subcommands:
  export    consistent REPEATABLE READ snapshot of old Postgres
  copy      --phase live|final: copy old bucket objects to new R2 with SHA-256 checks
  load      --mapping FILE: idempotent batch load into the new object's load routes
  reset     give up a started load, so that a newer export can be loaded (only before finalize)
  verify    full verification against live OLD DB/bucket and new object/bucket
  finalize  run full verify itself, then atomically open the new app
  status    read load/finalize/closed status (allowed after finalize)
  close     close the new app again (503, scheduled jobs and push off)
  reopen    undo a close without going back (idempotent; inside the object)
  back [--dry-run]: copy the complete new state back to old Postgres/Spaces, verify, ready old server

Every forward command that mutates or verifies the move refuses once the new
object is finalized; there is no --force. `close` and `back` are the explicit
way-back commands and require an open, then closed, new app.

Environment (no production credentials belong in the repo):
  SOURCE_DATABASE_URL (or DATABASE_URL)
  OLD_S3_ENDPOINT OLD_S3_REGION OLD_S3_BUCKET OLD_S3_ACCESS_KEY_ID OLD_S3_SECRET_ACCESS_KEY
  R2_ENDPOINT R2_REGION R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
  VCHAT_NEW_SERVER LOAD_KEY
"""
from __future__ import annotations

import base64
import concurrent.futures
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

import psycopg
from datetime import datetime, timezone
from pathlib import Path

from export_postgres import (
    ORDER, SPECS, Snapshot, export_database, private_files, spec_pairs, table_digest, canon_row, value_json,
)

LOAD_ORDER = [
    "accounts", "account_links", "devices_device", "devices_devicelogin", "mls_waiting",
    "mls_keypackage", "mls_group", "mls_groupmember", "mls_delivery", "mls_envelope",
    "blobs_blob", "releases_release", "releases_downloadlink", "push_notice", "sequences",
]
BACK_TABLES = [
    "accounts", "devices_device", "devices_devicelogin", "mls_waiting", "mls_keypackage",
    "mls_group", "mls_groupmember", "mls_delivery", "mls_envelope", "blobs_blob",
    "releases_release", "releases_downloadlink", "push_notice",
]
BACK_DELETE_ORDER = [
    "mls_envelope", "mls_delivery", "mls_groupmember", "mls_waiting", "mls_keypackage",
    "mls_group", "push_notice", "devices_devicelogin", "blobs_blob",
    "releases_downloadlink", "releases_release", "devices_device",
]
BACK_INSERT_ORDER = [
    "accounts", "devices_device", "devices_devicelogin", "mls_keypackage", "mls_group",
    "mls_groupmember", "mls_delivery", "mls_envelope", "mls_waiting", "blobs_blob",
    "releases_release", "releases_downloadlink", "push_notice",
]
SEQ_TABLE = {
    "users_user_id_seq": "users_user", "devices_devicelogin_id_seq": "devices_devicelogin",
    "mls_groupmember_id_seq": "mls_groupmember", "mls_keypackage_id_seq": "mls_keypackage",
    "mls_envelope_id_seq": "mls_envelope", "mls_delivery_id_seq": "mls_delivery",
    "mls_waiting_id_seq": "mls_waiting", "push_notice_id_seq": "push_notice",
    "releases_release_id_seq": "releases_release", "releases_downloadlink_id_seq": "releases_downloadlink",
}


AT_ONCE = 8  # files at a time


class MoveError(RuntimeError):
    pass


def log(msg):
    print(msg, flush=True)


def require_env(*names):
    for name in names:
        v = os.environ.get(name, "").strip()
        if v:
            return v
    raise MoveError("missing environment: " + " or ".join(names))


def state_paths(state):
    # The folder holds the old database in plain text: only its owner may read it.
    private_files()
    root = Path(state)
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o700)
    return {
        "root": root,
        "export": root / "export",
        "manifest": root / "export" / "manifest.json",
        "mapping": root / "mapping.json",
        "bucket": root / "bucket.json",
        "progress": root / "load_progress.json",
        "verify": root / "verify.json",
        "finalized": root / "finalized.json",
        "closed": root / "closed.json",
        "back": root / "back.json",
        "back_dry": root / "back_dry_run.json",
        "backups": root / "backups",
    }


def write_json_atomic(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(obj, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def server_url():
    return require_env("VCHAT_NEW_SERVER").rstrip("/")


def load_key():
    return require_env("LOAD_KEY")


def http_json(method, path, body=None, headers=None, timeout=180):
    base = server_url()
    data = None
    # Cloudflare refuses urllib's own name (403, error 1010).
    hdrs = {"accept": "application/json", "user-agent": "vchat-move/1"}
    if body is not None:
        data = json.dumps(body, separators=(",", ":")).encode("utf-8")
        hdrs["content-type"] = "application/json"
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(base + path, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            text = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        status = e.code
    try:
        parsed = json.loads(text)
    except Exception:
        parsed = None
    return status, parsed, text


def http_get(path, timeout=30):
    req = urllib.request.Request(server_url() + path, method="GET", headers={"user-agent": "vchat-move/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode("utf-8", "replace")


def load_status():
    st, js, txt = http_json("POST", "/api/_load/status", {}, {"x-load-key": load_key()})
    if st != 200 or not isinstance(js, dict):
        raise MoveError(f"could not read load status: HTTP {st} {txt[:200]}")
    return js


def check_not_finalized():
    st = load_status()
    if st.get("finalized") is True:
        raise MoveError("new app is already finalized; move refuses to run again (no force option)")
    if st.get("finalized") is not False:
        raise MoveError(f"ambiguous load status: {st!r}")


def check_finalized():
    st = load_status()
    if st.get("finalized") is not True:
        raise MoveError("new app is not finalized")
    return st


def make_s3(which):
    import boto3
    from botocore.config import Config

    if which == "old":
        endpoint = require_env("OLD_S3_ENDPOINT", "SOURCE_S3_ENDPOINT")
        bucket = require_env("OLD_S3_BUCKET", "SOURCE_S3_BUCKET")
        access = require_env("OLD_S3_ACCESS_KEY_ID", "SOURCE_S3_ACCESS_KEY_ID")
        secret = require_env("OLD_S3_SECRET_ACCESS_KEY", "SOURCE_S3_SECRET_ACCESS_KEY")
        region = os.environ.get("OLD_S3_REGION") or os.environ.get("SOURCE_S3_REGION") or "us-east-1"
    else:
        endpoint = require_env("R2_ENDPOINT", "NEW_S3_ENDPOINT")
        bucket = require_env("R2_BUCKET", "NEW_S3_BUCKET")
        access = require_env("R2_ACCESS_KEY_ID", "NEW_S3_ACCESS_KEY_ID")
        secret = require_env("R2_SECRET_ACCESS_KEY", "NEW_S3_SECRET_ACCESS_KEY")
        region = os.environ.get("R2_REGION") or os.environ.get("NEW_S3_REGION") or "auto"
    client = boto3.client(
        "s3", endpoint_url=endpoint, region_name=region,
        aws_access_key_id=access, aws_secret_access_key=secret,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                      max_pool_connections=2 * AT_ONCE, retries={"max_attempts": 5, "mode": "standard"}),
    )
    return client, bucket


def s3_list(client, bucket, prefix=""):
    out = []
    token = None
    while True:
        kwargs = {"Bucket": bucket, "Prefix": prefix}
        if token:
            kwargs["ContinuationToken"] = token
        res = client.list_objects_v2(**kwargs)
        for obj in res.get("Contents", []) or []:
            out.append({
                "key": obj["Key"],
                "size": int(obj["Size"]),
                "etag": str(obj.get("ETag", "")).strip('"'),
                "last_modified": obj.get("LastModified").isoformat() if obj.get("LastModified") else "",
            })
        if not res.get("IsTruncated"):
            break
        token = res.get("NextContinuationToken")
        if not token:
            raise MoveError("S3 list was truncated without a continuation token")
    return sorted(out, key=lambda x: x["key"])


def s3_stream_hash(client, bucket, key, sink=None, expected_size=None):
    try:
        res = client.get_object(Bucket=bucket, Key=key)
    except Exception as e:
        raise MoveError(f"S3 get {bucket}/{key} failed: {e}")
    body = res["Body"]
    h = hashlib.sha256()
    n = 0
    try:
        while True:
            chunk = body.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
            n += len(chunk)
            if sink is not None:
                sink.write(chunk)
    finally:
        body.close()
    if expected_size is not None and n != expected_size:
        raise MoveError(f"S3 object {key} size {n} != expected {expected_size}")
    return n, h.hexdigest()


def s3_head(client, bucket, key):
    try:
        res = client.head_object(Bucket=bucket, Key=key)
        return int(res["ContentLength"]), str(res.get("ETag", "")).strip('"')
    except Exception as e:
        code = getattr(e, "response", {}).get("Error", {}).get("Code", "")
        if code in ("404", "NoSuchKey", "NotFound"):
            return None
        raise MoveError(f"S3 head {bucket}/{key} failed: {e}")


def cmd_export(args, paths):
    check_not_finalized()
    db_url = require_env("SOURCE_DATABASE_URL", "DATABASE_URL")
    manifest = export_database(db_url, paths["export"])
    rows = sum(v["rows"] for v in manifest["tables"].values())
    log(f"exported {len(manifest['tables'])} tables / {rows} rows to {paths['export']} in one REPEATABLE READ snapshot")


def at_once(work, items):
    """work(item) for all, several at a time; answers as they come. Stops at the first error."""
    with concurrent.futures.ThreadPoolExecutor(AT_ONCE) as pool:
        jobs = [pool.submit(work, i) for i in items]
        try:
            for job in concurrent.futures.as_completed(jobs):
                yield job.result()
        except BaseException:
            pool.shutdown(wait=False, cancel_futures=True)
            raise


def cmd_copy(args, paths):
    check_not_finalized()
    phase = args.phase if args and args.phase else "live"
    if phase not in ("live", "final"):
        raise MoveError("--phase must be live or final")
    old_client, old_bucket = make_s3("old")
    new_client, new_bucket = make_s3("new")
    inv_path = paths["bucket"]
    inv = json.loads(inv_path.read_text()) if inv_path.exists() else {"objects": {}}
    inv.setdefault("objects", {})
    source = s3_list(old_client, old_bucket)
    there = {o["key"]: o["size"] for o in s3_list(new_client, new_bucket)}
    todo = []
    for item in source:
        prev = inv["objects"].get(item["key"])
        same = prev and prev.get("source_etag") == item["etag"] and prev.get("size") == item["size"] and prev.get("sha256")
        # Same source fingerprint and destination object present; final copies only changes.
        if not (same and there.get(item["key"]) == item["size"]):
            todo.append(item)

    def record(item, size, sha):
        return {
            "size": size,
            "sha256": sha,
            "source_etag": item["etag"],
            "source_last_modified": item["last_modified"],
            "phase": phase,
            "copied_at": datetime.now(timezone.utc).isoformat(),
        }

    def same_there(key, size, sha, ctype):
        try:
            head = new_client.head_object(Bucket=new_bucket, Key=key)
            return head.get("ContentType") == ctype and s3_stream_hash(new_client, new_bucket, key) == (size, sha)
        except Exception:
            return False  # then it's sent again, and checked after that

    def copy(item):
        key = item["key"]
        with tempfile.TemporaryFile(dir=paths["root"]) as tmp:  # no name: gone by itself if the tool dies
            # Re-read source metadata and stream once, hashing as we go.
            try:
                res = old_client.get_object(Bucket=old_bucket, Key=key)
            except Exception as e:
                raise MoveError(f"source get {key} failed: {e}")
            body = res["Body"]
            h = hashlib.sha256()
            size = 0
            while chunk := body.read(1024 * 1024):
                h.update(chunk)
                tmp.write(chunk)
                size += len(chunk)
            body.close()
            if size != item["size"]:
                raise MoveError(f"source object {key} changed size while copying: {size} != {item['size']}")
            src_sha = h.hexdigest()
            ctype = str(res.get("ContentType") or "application/octet-stream")
            # An earlier copy may have brought the same bytes already: reading them is much faster than sending them again.
            if there.get(key) == size and same_there(key, size, src_sha, ctype):
                return key, record(item, size, src_sha)
            tmp.seek(0)
            try:
                new_client.put_object(Bucket=new_bucket, Key=key, Body=tmp, ContentLength=size, ContentType=ctype)
            except Exception as e:
                raise MoveError(f"destination put {key} failed: {e}")
        new_size, new_sha = s3_stream_hash(new_client, new_bucket, key, expected_size=size)
        if new_size != size or new_sha != src_sha:
            raise MoveError(f"checksum mismatch after copy {key}: source {src_sha}/{size}, dest {new_sha}/{new_size}")
        return key, record(item, size, src_sha)

    try:
        for n, (key, done) in enumerate(at_once(copy, todo), 1):
            inv["objects"][key] = done
            if n % 50 == 0:
                write_json_atomic(inv_path, inv)
    finally:  # also what was done before an error or a stop: the next run goes on from there
        write_json_atomic(inv_path, inv)
    log(f"copy {phase}: copied {len(todo)}, skipped unchanged {len(source) - len(todo)}, total source objects {len(source)}")


def load_mapping(mapping_arg, paths):
    if mapping_arg:
        src = Path(mapping_arg)
    elif paths["mapping"].exists():
        src = paths["mapping"]
    else:
        raise MoveError("--mapping FILE is required")
    data = json.loads(Path(src).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise MoveError("mapping file must be a JSON object with issuer and links")
    issuer = str(data.get("issuer") or "").strip()
    links = []
    for item in data.get("links", []) or []:
        if not isinstance(item, dict):
            raise MoveError("mapping links entries must be objects")
        iss = str(item.get("issuer") or issuer).strip()
        sub = str(item.get("sub") or "").strip()
        if not iss or not sub or "account_id" not in item:
            raise MoveError("mapping link needs issuer, sub and account_id")
        links.append({"issuer": iss, "sub": sub, "account_id": int(item["account_id"])})
    no_links = []
    raw_nl = data.get("no_link", data.get("no_links", [])) or []
    for item in raw_nl:
        if isinstance(item, dict):
            no_links.append(int(item["account_id"]))
        else:
            no_links.append(int(item))
    if paths["root"]:
        write_json_atomic(paths["mapping"], data)
    return links, no_links


def mapping_payload(paths, mapping_arg=None):
    links, no_links = load_mapping(mapping_arg, paths)
    links_sorted = sorted(links, key=lambda r: (r["issuer"], r["sub"]))
    digest = table_digest(links_sorted, spec_pairs("account_links"))
    rows = list(links_sorted) + [{"no_link": True, "account_id": x} for x in sorted(set(no_links))]
    if len(rows) > 200:
        raise MoveError("mapping has more than 200 rows; the load step accepts at most 200; split/raise carefully")
    return rows, len(links_sorted), digest


def load_step(table, after, rows, source_rows, digest, timeout=180):
    st, js, txt = http_json(
        "POST", "/api/_load/step",
        {"table": table, "after": after, "rows": rows, "source_rows": int(source_rows), "digest": digest},
        {"x-load-key": load_key()},
        timeout=timeout,
    )
    if st != 200 or not isinstance(js, dict):
        raise MoveError(f"load step {table} failed: HTTP {st} {txt[:500]}")
    return js


def cmd_load(args, paths):
    check_not_finalized()
    if not paths["manifest"].exists():
        raise MoveError("no export manifest; run export first")
    manifest = json.loads(paths["manifest"].read_text())
    manifest_hash = hashlib.sha256(paths["manifest"].read_bytes()).hexdigest()
    progress = {}
    if paths["progress"].exists():
        try:
            progress = json.loads(paths["progress"].read_text())
        except Exception:
            progress = {}
    if progress.get("manifest_sha256") != manifest_hash:
        progress = {"manifest_sha256": manifest_hash, "tables": {}}
    progress.setdefault("tables", {})

    def save_progress():
        write_json_atomic(paths["progress"], progress)

    for table in LOAD_ORDER:
        if table == "account_links":
            rows, source_rows, digest = mapping_payload(paths, args.mapping if args else None)
            res = load_step("account_links", "", rows, source_rows, digest)
            log(f"load account_links: inserted={res.get('inserted')} skipped={res.get('skipped')} total={res.get('total')}")
            progress["tables"][table] = {"done": True, "after": res.get("next", "")}
            save_progress()
            continue
        if table not in manifest["tables"]:
            raise MoveError(f"manifest has no table {table}")
        meta = manifest["tables"][table]
        source_rows = int(meta["rows"])
        digest = str(meta["sha256"])
        file_path = paths["export"] / f"{table}.ndjson"
        if not file_path.exists():
            raise MoveError(f"missing export file {file_path}")
        raw_lines = [ln for ln in file_path.read_text(encoding="utf-8").split("\n") if ln.strip()]  # not splitlines(): it also splits on U+2028 and U+0085
        if len(raw_lines) != source_rows:
            raise MoveError(f"export file {table} has {len(raw_lines)} rows, manifest says {source_rows}")
        rows_parsed = [json.loads(ln) for ln in raw_lines]
        prog = progress["tables"].get(table, {"index": 0, "after": ""})
        idx = int(prog.get("index", 0))
        after = str(prog.get("after", ""))
        if idx > len(rows_parsed):
            raise MoveError(f"progress for {table} is past the export rows")
        if len(rows_parsed) == 0:
            if not prog.get("done"):
                res = load_step(table, "", [], source_rows, digest)
                progress["tables"][table] = {"done": True, "index": 0, "after": res.get("next", "")}
                save_progress()
            log(f"load {table}: 0 rows")
            continue
        if prog.get("done"):
            log(f"load {table}: already complete ({source_rows} rows)")
            continue
        batch = []
        batch_bytes = 0
        while idx < len(rows_parsed):
            row = rows_parsed[idx]
            row_bytes = len(json.dumps(row, separators=(",", ":")))
            if batch and (len(batch) >= 500 or batch_bytes + row_bytes > 4 * 1024 * 1024):
                res = load_step(table, after, batch, source_rows, digest)
                after = str(res.get("next", after) or after)
                progress["tables"][table] = {"index": idx, "after": after}
                save_progress()
                log(f"load {table}: {idx}/{source_rows} (inserted={res.get('inserted')}, skipped={res.get('skipped')})")
                batch = []
                batch_bytes = 0
            batch.append(row)
            batch_bytes += row_bytes
            idx += 1
            if len(batch) >= 500 or batch_bytes >= 4 * 1024 * 1024:
                res = load_step(table, after, batch, source_rows, digest)
                after = str(res.get("next", after) or after)
                progress["tables"][table] = {"index": idx, "after": after}
                save_progress()
                log(f"load {table}: {idx}/{source_rows} (inserted={res.get('inserted')}, skipped={res.get('skipped')})")
                batch = []
                batch_bytes = 0
        if batch:
            res = load_step(table, after, batch, source_rows, digest)
            after = str(res.get("next", after) or after)
            progress["tables"][table] = {"index": idx, "after": after}
            save_progress()
            log(f"load {table}: {idx}/{source_rows} (inserted={res.get('inserted')}, skipped={res.get('skipped')})")
        progress["tables"][table] = {"done": True, "index": idx, "after": after}
        save_progress()


def cmd_reset(args, paths):
    check_not_finalized()
    st, js, txt = http_json("POST", "/api/_load/reset", {}, {"x-load-key": load_key()})
    if st != 200 or not isinstance(js, dict) or js.get("reset") is not True:
        raise MoveError(f"reset failed: HTTP {st} {txt[:300]}")
    # The object is empty again, so local progress of the given-up load no longer holds.
    paths["progress"].unlink(missing_ok=True)
    log("reset: the started load is given up and the object is empty; the app stays closed")


def object_digest(table):
    st, js, txt = http_json("POST", "/api/_load/digest", {"table": table}, {"x-load-key": load_key()})
    if st != 200 or not isinstance(js, dict):
        raise MoveError(f"object digest {table} failed: HTTP {st} {txt[:300]}")
    return int(js["rows"]), str(js["digest"])


def verify_all(paths, missing_ok, opening=False):
    # missing_ok: photos whose upload never finished. The row is there and the bytes were never anywhere; each is confirmed by its key.
    errors = []
    if not opening:  # the object does this itself in the call that opens it; see cmd_finalize
        st, js, txt = http_json("POST", "/api/_load/verify", {"finalize": False, "missing_ok": missing_ok}, {"x-load-key": load_key()})
        if st != 200 or not isinstance(js, dict) or js.get("status") != "verified" or js.get("finalized") is not False:
            raise MoveError(f"object verification failed: HTTP {st} {txt[:1000]}")
    if not paths["export"].exists() or not paths["mapping"].exists():
        raise MoveError("state needs export/ and mapping.json (run export and load --mapping first)")
    links, _ = load_mapping(None, paths)
    links_sorted = sorted(links, key=lambda r: (r["issuer"], r["sub"]))
    link_digest = table_digest(links_sorted, spec_pairs("account_links"))
    new_rows, new_digest = object_digest("account_links")
    if (new_rows, new_digest) != (len(links_sorted), link_digest):
        errors.append(f"account_links old mapping rows={len(links_sorted)} digest={link_digest} != new rows={new_rows} digest={new_digest}")

    db_url = require_env("SOURCE_DATABASE_URL", "DATABASE_URL")
    old_client, old_bucket = make_s3("old")
    new_client, new_bucket = make_s3("new")
    checked_objects = 0
    with Snapshot(db_url) as snap:
        for table in ORDER:
            old_count, old_digest = snap.table_digest(table)
            new_count, new_digest = object_digest(table)
            if (old_count, old_digest) != (new_count, new_digest):
                errors.append(f"{table}: old DB rows={old_count} digest={old_digest} != new rows={new_count} digest={new_digest}")
        seq = snap.sequences()
        old_seq_digest = table_digest(seq, spec_pairs("sequences"))
        new_seq_rows, new_seq_digest = object_digest("sequences")
        if (len(seq), old_seq_digest) != (new_seq_rows, new_seq_digest):
            errors.append(f"sequences: old DB rows={len(seq)} digest={old_seq_digest} != new rows={new_seq_rows} digest={new_seq_digest}")

        old_blobs = snap.blob_rows()
        old_rels = snap.release_rows()
        old_objects = s3_list(old_client, old_bucket)
        old_by_key = {o["key"]: o for o in old_objects}
        old_hashes = {}

        def compare(obj):
            key = obj["key"]
            old = s3_stream_hash(old_client, old_bucket, key, expected_size=obj["size"])
            try:
                new = s3_stream_hash(new_client, new_bucket, key)
            except MoveError as e:
                return key, old, f"new bucket missing/unreadable object {key}: {e}"
            return key, old, None if new == old else f"bucket object mismatch {key}: old {old[0]}/{old[1]} != new {new[0]}/{new[1]}"

        for key, old, wrong in at_once(compare, old_objects):
            old_hashes[key] = old
            checked_objects += 1
            if wrong:
                errors.append(wrong)

        for blob in old_blobs:
            key = f"blobs/{blob['id']}"
            if key not in old_by_key:
                if key not in missing_ok:
                    errors.append(f"{key} isn't in the old bucket either: its upload never finished, or it was lost there. To go on without it: --missing-ok {key}")
                continue
            if old_by_key[key]["size"] != blob["size"]:
                errors.append(f"old bucket blob {key} size {old_by_key[key]['size']} != row {blob['size']}")
            if key in old_hashes and old_hashes[key][0] != blob["size"]:
                errors.append(f"old blob hash size {old_hashes[key][0]} != row {blob['size']} for {key}")
        for rel in old_rels:
            key = rel["blob_key"]
            if key not in old_by_key:
                errors.append(f"old bucket missing release object {key}")
                continue
            if old_by_key[key]["size"] != rel["size"]:
                errors.append(f"old release {key} size {old_by_key[key]['size']} != row {rel['size']}")
            if key in old_hashes:
                sz, sha = old_hashes[key]
                if sz != rel["size"] or sha != rel["sha256"]:
                    errors.append(f"old release {key} bytes {sz}/{sha} != row {rel['size']}/{rel['sha256']}")
            try:
                new_obj = new_client.head_object(Bucket=new_bucket, Key=key)
                if int(new_obj["ContentLength"]) != rel["size"]:
                    errors.append(f"new release {key} size {new_obj['ContentLength']} != row {rel['size']}")
            except Exception:
                errors.append(f"new bucket missing release {key}")
    if errors:
        raise MoveError("verification failed:\n  - " + "\n  - ".join(errors))
    report = {
        "verified_at": datetime.now(timezone.utc).isoformat(),
        "tables": len(ORDER),
        "objects": checked_objects,
        "old_db": "repeatable-read live snapshot",
        "old_bucket": old_bucket,
        "new_bucket": new_bucket,
    }
    write_json_atomic(paths["verify"], report)
    log(f"verified old DB + bucket against new object + bucket: {len(ORDER)} tables, {checked_objects} bucket objects")
    return report


def cmd_verify(args, paths):
    check_not_finalized()
    verify_all(paths, args.missing_ok)


def cmd_finalize(args, paths):
    check_not_finalized()
    # Old database and bucket against the new ones; then the object's own checks (counts, digests, sequences, rows that point
    # nowhere, files in R2), and only if all of that is right it opens, in the same call. Running `verify` just before adds nothing.
    verify_all(paths, args.missing_ok, opening=True)
    st, js, txt = http_json("POST", "/api/_load/verify", {"finalize": True, "missing_ok": args.missing_ok}, {"x-load-key": load_key()})
    if st != 200 or not isinstance(js, dict) or js.get("status") != "verified" or js.get("finalized") is not True:
        raise MoveError(f"finalize failed: HTTP {st} {txt[:500]}")
    final = {
        "finalized_at": datetime.now(timezone.utc).isoformat(),
        "manifest_sha256": hashlib.sha256(paths["manifest"].read_bytes()).hexdigest(),
        "verify": json.loads(paths["verify"].read_text()),
    }
    write_json_atomic(paths["finalized"], final)
    log("finalized: new app verification passed and import_finalized is set")


def cmd_status(args, paths):
    print(json.dumps(load_status(), indent=2))


def export_latest_new(new_client, new_bucket):
    try:
        res = new_client.get_object(Bucket=new_bucket, Key="exports/latest.json")
        latest = json.loads(res["Body"].read().decode("utf-8"))
    except Exception as e:
        raise MoveError(f"no new export found in R2: {e}")
    if not isinstance(latest, dict) or latest.get("version") != 1:
        raise MoveError("new exports/latest.json is not version 1")
    manifest_key = latest.get("manifest")
    if not isinstance(manifest_key, str) or not manifest_key.startswith("exports/"):
        raise MoveError("exports/latest.json has bad manifest key")
    res = new_client.get_object(Bucket=new_bucket, Key=manifest_key)
    manifest_raw = res["Body"].read()
    manifest_sha = hashlib.sha256(manifest_raw).hexdigest()
    if latest.get("manifest_sha256") != manifest_sha:
        raise MoveError("new export manifest checksum does not match latest manifest_sha256")
    manifest = json.loads(manifest_raw.decode("utf-8"))
    if manifest.get("version") != 2 or manifest.get("run") != latest.get("run") or not manifest.get("created_at"):
        raise MoveError("new export manifest is not FORMAT.md version 2 matching latest")
    rows_by_table = {}
    total = 0
    seen_tables = set()
    for entry in manifest.get("tables", []):
        table = entry.get("table")
        if not table or table in seen_tables or not isinstance(entry.get("rows"), int) or entry["rows"] < 0:
            raise MoveError(f"new export bad table entry {table!r}")
        seen_tables.add(table)
        if not isinstance(entry.get("row_digest"), str) or len(entry["row_digest"]) != 64:
            raise MoveError(f"new export table {table} missing row_digest")
        rows = []
        piece_rows = 0
        for pc in entry.get("pieces", []):
            key = pc.get("key")
            if not isinstance(key, str) or not key.startswith(f"exports/{latest['run']}/"):
                raise MoveError(f"new export piece key invalid {key!r}")
            obj = new_client.get_object(Bucket=new_bucket, Key=key)
            data = obj["Body"].read()
            if len(data) != pc.get("bytes") or hashlib.sha256(data).hexdigest() != pc.get("file_sha256"):
                raise MoveError(f"new export piece checksum mismatch {key}")
            for ln in data.decode("utf-8").split("\n"):  # not splitlines(), see cmd_load
                if ln.strip():
                    try:
                        rows.append(json.loads(ln))
                    except Exception as e:
                        raise MoveError(f"new export piece {key} has invalid JSON: {e}")
            piece_rows += len(rows) - piece_rows
        if piece_rows != entry["rows"] or len(rows) != entry["rows"]:
            raise MoveError(f"new export table {table} rows {len(rows)} != {entry['rows']}")
        total += len(rows)
        rows_by_table[table] = rows
    if manifest.get("rows") != total:
        raise MoveError(f"new export manifest rows {manifest.get('rows')} != {total}")
    return latest, manifest, rows_by_table


def fresh_new_export():
    st, js, txt = http_json("POST", "/api/_load/export", {}, {"x-load-key": load_key()}, timeout=600)
    if st != 200:
        raise MoveError(f"new export failed: HTTP {st} {txt[:300]}")
    new_client, new_bucket = make_s3("new")
    return (new_client, new_bucket) + export_latest_new(new_client, new_bucket)


def row_key(table, row):
    if table == "account_no_link":
        return str(row.get("account_id"))
    if table == "account_links":
        return f"{row.get('issuer')}|{row.get('sub')}"
    if table == "sequences":
        return str(row.get("name"))
    pk = SPECS[table][1].split(",")
    return "|".join(str(row.get(c)) for c in pk)


def row_canon(table, row):
    if table == "account_no_link":
        return "I" + str(row.get("account_id"))
    if table in SPECS:
        return canon_row(row, spec_pairs(table))
    return json.dumps(row, sort_keys=True, separators=(",", ":"))


def old_table_columns(conn, table):
    with conn.cursor() as cur:
        cur.execute(
            "SELECT column_name, data_type, udt_name FROM information_schema.columns "
            "WHERE table_schema = current_schema() AND table_name = %s ORDER BY ordinal_position",
            (table,),
        )
        return cur.fetchall()


def convert_pg_value(v, data_type, col):
    if v is None:
        return None
    if data_type == "uuid":
        return str(v)
    if data_type == "bytea":
        return base64.b64decode(v)
    if data_type == "boolean":
        return bool(int(v))
    if data_type in ("integer", "bigint", "smallint"):
        return int(v)
    if data_type in ("text", "character varying", "character"):
        return str(v)
    if data_type == "timestamp with time zone":
        return str(v)
    if data_type in ("jsonb", "json"):
        return v if isinstance(v, str) else json.dumps(v, separators=(",", ":"))
    raise MoveError(f"unsupported old PostgreSQL type {data_type} for {col}")


def pg_insert_sql(table, cols, upsert_key=None):
    parts = []
    for col, dtype, _udt in cols:
        if dtype in ("uuid",):
            parts.append(f"%s::{dtype}")
        elif dtype in ("timestamp with time zone",):
            parts.append("%s::timestamptz")
        elif dtype in ("jsonb", "json"):
            parts.append("%s::jsonb")
        else:
            parts.append("%s")
    sql = f'INSERT INTO "{table}" (' + ",".join(f'"{c[0]}"' for c in cols) + ") VALUES (" + ",".join(parts) + ")"
    if upsert_key:
        updates = ",".join(f'"{c[0]}" = EXCLUDED."{c[0]}"' for c in cols if c[0] != upsert_key)
        sql += f' ON CONFLICT ("{upsert_key}") DO UPDATE SET {updates}'
    return sql


def pg_dump_tool():
    if os.environ.get("PG_DUMP"):
        return os.environ["PG_DUMP"]
    if os.environ.get("PG_BIN"):
        cand = Path(os.environ["PG_BIN"]) / "pg_dump"
        if cand.exists():
            return str(cand)
    installed = sorted(Path.home().glob(".local/share/mise/installs/postgres/*/bin/pg_dump"))
    if installed:
        return str(installed[-1])
    w = shutil.which("pg_dump")
    if w:
        return w
    raise MoveError("pg_dump not found; set PG_BIN or PG_DUMP")


def dump_old_database(db_url, paths):
    backups = paths["backups"]
    backups.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    dump_path = backups / f"old-postgres-{stamp}.dump"
    with tempfile.TemporaryFile(dir=backups) as tmp:  # no name: gone by itself if the tool dies
        res = subprocess.run([pg_dump_tool(), "--format=custom", "--no-owner", "--no-privileges", db_url], stdout=tmp, stderr=subprocess.PIPE)
        if res.returncode != 0 or tmp.tell() == 0:
            raise MoveError(f"pg_dump failed: {res.stderr.decode('utf-8', 'replace')[-500:]}")
        tmp.seek(0)
        try:
            with dump_path.open("wb") as dest:
                shutil.copyfileobj(tmp, dest)
        except BaseException:
            dump_path.unlink(missing_ok=True)
            raise
    return dump_path


def read_old_account_state(db_url):
    with psycopg.connect(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, username, email FROM users_user ORDER BY id")
            old_users = {int(r[0]): {"username": r[1], "email": r[2]} for r in cur.fetchall()}
            social_ids = set()
            cur.execute("SELECT to_regclass('socialaccount_socialaccount')")
            has_social = cur.fetchone()[0] is not None
            if has_social:
                cur.execute("SELECT DISTINCT user_id FROM socialaccount_socialaccount")
                social_ids = {int(r[0]) for r in cur.fetchall() if r[0] is not None}
    return old_users, social_ids, has_social


def required_back_objects(new_rows, missing_ok):
    objects = {}
    for row in new_rows.get("blobs_blob", []):
        key = f"blobs/{row['id']}"
        if key in missing_ok:
            continue
        objects[key] = {"table": "blobs_blob", "row": row, "size": int(row["size"]), "sha256": None}
    for row in new_rows.get("releases_release", []):
        key = row["blob_key"]
        prev = objects.get(key)
        size = int(row["size"])
        sha = str(row["sha256"])
        if prev and (prev["size"] != size or (prev["sha256"] is not None and prev["sha256"] != sha)):
            raise MoveError(f"new export has conflicting rows for object {key}")
        objects[key] = {"table": "releases_release", "row": row, "size": size, "sha256": sha}
    return objects


def back_account_plan(new_rows, old_users, social_ids):
    new_accounts = new_rows.get("accounts", [])
    new_ids = {int(r["id"]) for r in new_accounts}
    old_ids = set(old_users)
    removed = sorted(old_ids - new_ids)
    added = [r for r in new_accounts if int(r["id"]) not in old_ids]
    no_old_link = []
    links_by_account = {}
    for lr in new_rows.get("account_links", []):
        links_by_account.setdefault(int(lr["account_id"]), []).append({"issuer": lr["issuer"], "sub": lr["sub"]})
    for r in new_accounts:
        uid = int(r["id"])
        if uid not in social_ids:
            no_old_link.append({"id": uid, "username": r["username"], "email": r.get("email", "")})
    return {
        "old_accounts": len(old_ids),
        "new_accounts": len(new_ids),
        "added_accounts": [
            {"id": int(r["id"]), "username": r["username"], "email": r.get("email", ""), "links": links_by_account.get(int(r["id"]), [])}
            for r in added
        ],
        "removed_accounts_in_new_state": removed,
        "accounts_without_old_pocketid_socialaccount": no_old_link,
        "note": (
            "Old users keep their ids and old allauth Pocket ID socialaccount rows, so they still sign in on the old web UI. "
            "Accounts created after the move have users_user rows restored (device tokens work) but no old Pocket ID "
            "socialaccount; they cannot sign in on the old web UI until manually linked there. They are listed here."
        ),
    }


def back_plan(db_url, new_rows, new_client, new_bucket, old_client, old_bucket, missing_ok):
    old_users, social_ids, has_social = read_old_account_state(db_url)
    acct = back_account_plan(new_rows, old_users, social_ids)
    old_objects = {o["key"]: o for o in s3_list(old_client, old_bucket)}
    required = required_back_objects(new_rows, missing_ok)
    copy_needed = []
    # Before anything is written: afterwards the old database would be replaced already.
    gone = sorted(set(required) - {o["key"] for o in s3_list(new_client, new_bucket)})
    if gone:
        raise MoveError(f"{len(gone)} files aren't in the new bucket: their upload never finished, or they are lost. To go back without them: " + " ".join(f"--missing-ok {k}" for k in gone))
    size_conflicts = []
    present = 0
    for key, info in sorted(required.items()):
        old = old_objects.get(key)
        if old is None:
            copy_needed.append(key)
        elif old["size"] != info["size"]:
            size_conflicts.append({"key": key, "old_size": old["size"], "new_size": info["size"]})
        else:
            present += 1
    if size_conflicts:
        raise MoveError(f"old Spaces has conflicting object sizes for keys: {size_conflicts[:10]}")
    if acct["removed_accounts_in_new_state"]:
        raise MoveError(f"new state is missing old account ids {acct['removed_accounts_in_new_state']}; back refuses (no merge)")
    return {
        "accounts": acct,
        "tables": {t: len(new_rows.get(t, [])) for t in BACK_TABLES},
        "sequences": new_rows.get("sequences", []),
        "objects_required": len(required),
        "objects_already_present_same_size": present,
        "objects_to_copy": copy_needed,
        "objects_to_copy_count": len(copy_needed),
        "objects_in_old_bucket_before": len(old_objects),
    }


def replace_old_database(db_url, new_rows):
    with psycopg.connect(db_url, autocommit=False) as conn:
        try:
            with conn.cursor() as cur:
                # Validate every old table and column before deleting anything.
                meta = {}
                for table in BACK_TABLES:
                    old_table = "users_user" if table == "accounts" else table
                    cols = old_table_columns(conn, old_table)
                    if not cols:
                        raise MoveError(f"old database table {old_table} is missing")
                    rows = new_rows.get(table, [])
                    if rows:
                        keys = set(rows[0].keys())
                        missing = [c[0] for c in cols if c[0] not in keys]
                        if missing:
                            raise MoveError(f"old table {old_table} columns not in new export: {missing}")
                    meta[table] = (old_table, cols)

                cur.execute("SELECT id FROM users_user ORDER BY id")
                old_user_ids = {int(r[0]) for r in cur.fetchall()}
                new_user_rows = new_rows.get("accounts", [])
                new_user_ids = {int(r["id"]) for r in new_user_rows}
                if old_user_ids - new_user_ids:
                    raise MoveError(f"old accounts missing in new state: {sorted(old_user_ids - new_user_ids)}")
                if not new_user_rows:
                    raise MoveError("new export has no accounts")

                # Delete/replace every vChat-owned old table in FK-safe order.
                for table in BACK_DELETE_ORDER:
                    old_table = "users_user" if table == "accounts" else table
                    cur.execute(f'DELETE FROM "{old_table}"')
                # Users_user is shared with allauth: keep old socialaccount FKs intact,
                # upsert existing ids and insert new accounts.
                user_table, user_cols = meta["accounts"]
                user_sql = pg_insert_sql(user_table, user_cols, upsert_key="id")
                user_params = []
                for row in new_user_rows:
                    user_params.append(tuple(convert_pg_value(row.get(c), dt, c) for c, dt, _ in user_cols))
                cur.executemany(user_sql, user_params)

                for table in BACK_INSERT_ORDER:
                    if table == "accounts":
                        continue
                    old_table, cols = meta[table]
                    rows = new_rows.get(table, [])
                    if not rows:
                        continue
                    sql = pg_insert_sql(old_table, cols)
                    params = []
                    for row in rows:
                        params.append(tuple(convert_pg_value(row.get(c), dt, c) for c, dt, _ in cols))
                    cur.executemany(sql, params)

                # Raise/replace the old Postgres sequences from the new object's sequences.
                cur.execute("SELECT relname FROM pg_class WHERE relkind = 'S' ORDER BY relname")
                old_seqs = {r[0] for r in cur.fetchall()}
                seq_report = []
                for seq in new_rows.get("sequences", []):
                    name = seq["name"]
                    if name not in old_seqs:
                        raise MoveError(f"old database has no sequence {name}")
                    table = SEQ_TABLE.get(name)
                    if table is None:
                        continue
                    max_id = 0
                    if table in BACK_TABLES:
                        old_table = "users_user" if table == "accounts" else table
                        cur.execute(f'SELECT COALESCE(MAX(id), 0) FROM "{old_table}"')
                        max_id = int(cur.fetchone()[0])
                    new_last = int(seq["last_value"])
                    new_called = bool(int(seq["is_called"]))
                    new_next = new_last + 1 if new_called else new_last
                    target_next = max(new_next, max_id + 1)
                    if target_next <= 1:
                        cur.execute("SELECT setval(%s::regclass, 1, false)", (name,))
                    else:
                        cur.execute("SELECT setval(%s::regclass, %s, true)", (name, target_next - 1))
                    seq_report.append({"name": name, "table": table, "max_id": max_id, "next": target_next})
            conn.commit()
            return seq_report
        except Exception:
            conn.rollback()
            raise


def old_head(client, bucket, key):
    try:
        res = client.head_object(Bucket=bucket, Key=key)
        return int(res["ContentLength"])
    except Exception as e:
        code = getattr(e, "response", {}).get("Error", {}).get("Code", "")
        if code in ("404", "NoSuchKey", "NotFound"):
            return None
        raise MoveError(f"old Spaces head {key} failed: {e}")


def copy_objects_to_old(new_client, new_bucket, old_client, old_bucket, required, tmpdir):
    def copy(item):
        key, info = item
        with tempfile.TemporaryFile(dir=tmpdir) as tmp:  # no name: gone by itself if the tool dies
            new_size, new_sha = s3_stream_hash(new_client, new_bucket, key, sink=tmp)
            if new_size != info["size"]:
                raise MoveError(f"new object {key} size {new_size} != row {info['size']}")
            if info["sha256"] is not None and new_sha != info["sha256"]:
                raise MoveError(f"new object {key} sha256 {new_sha} != row {info['sha256']}")
            if old_head(old_client, old_bucket, key) is not None:
                if s3_stream_hash(old_client, old_bucket, key) != (new_size, new_sha):
                    raise MoveError(f"old Spaces object {key} differs from new object; refusing to overwrite")
                return key, None
            ctype = str(new_client.head_object(Bucket=new_bucket, Key=key).get("ContentType") or "application/octet-stream")
            tmp.seek(0)
            old_client.put_object(Bucket=old_bucket, Key=key, Body=tmp, ContentLength=new_size, ContentType=ctype)
        if s3_stream_hash(old_client, old_bucket, key) != (new_size, new_sha):
            raise MoveError(f"old Spaces copy checksum mismatch for {key}")
        return key, {"key": key, "size": new_size, "sha256": new_sha}

    done = sorted(at_once(copy, sorted(required.items())), key=lambda d: d[0])
    return {"copied": [d for _, d in done if d], "already_present_verified": [k for k, d in done if not d]}


def same_times(row):
    """The Worker writes a whole second as 12:00:00.000000+00:00, Python's isoformat() as 12:00:00+00:00. Only these columns are times."""
    return {k: v.replace(".000000+", "+") if (k.endswith("_at") or k in ("date_joined", "last_login")) and isinstance(v, str) else v for k, v in row.items()}


def verify_back(db_url, new_rows, new_client, new_bucket, old_client, old_bucket, old_keys_before, missing_ok):
    errors = []
    table_report = {}
    with Snapshot(db_url) as snap:
        for table in ORDER:
            old_count, old_digest = snap.table_digest(table)
            rows = [same_times(r) for r in new_rows.get(table, [])]
            new_digest = table_digest(rows, spec_pairs(table))
            table_report[table] = {"rows": old_count, "digest": old_digest}
            if old_count != len(rows) or old_digest != new_digest:
                errors.append(f"{table}: old DB rows={old_count} digest={old_digest} != new state rows={len(rows)} digest={new_digest}")
        old_seq = {r["name"]: r for r in snap.sequences()}
        seq_report = []
        for seq in new_rows.get("sequences", []):
            name = seq["name"]
            table = SEQ_TABLE.get(name)
            if table is None:
                continue
            if name not in old_seq:
                errors.append(f"sequence {name} missing in old DB")
                continue
            old = old_seq[name]
            old_next = int(old["last_value"]) + (1 if int(old["is_called"]) else 0)
            max_id = 0
            if table in BACK_TABLES:
                old_table = "users_user" if table == "accounts" else table
                with snap.conn.cursor() as cur:
                    cur.execute(f'SELECT COALESCE(MAX(id), 0) FROM "{old_table}"')
                    max_id = int(cur.fetchone()[0])
            new_last = int(seq["last_value"])
            new_called = int(seq["is_called"])
            new_next = new_last + 1 if new_called else new_last
            expected_next = max(new_next, max_id + 1)
            seq_report.append({"name": name, "old_next": old_next, "expected_next": expected_next})
            if old_next != expected_next:
                errors.append(f"sequence {name}: old next={old_next} expected={expected_next}")
    required = required_back_objects(new_rows, missing_ok)
    obj_report = []

    def compare(item):
        key, info = item
        try:
            new_size, new_sha = s3_stream_hash(new_client, new_bucket, key)
        except Exception as e:
            errors.append(f"new R2 missing/unreadable {key}: {e}")
            return
        if new_size != info["size"] or (info["sha256"] is not None and new_sha != info["sha256"]):
            errors.append(f"new R2 {key} size/sha {new_size}/{new_sha} != row {info['size']}/{info['sha256']}")
        try:
            old_size, old_sha = s3_stream_hash(old_client, old_bucket, key)
        except Exception as e:
            errors.append(f"old Spaces missing/unreadable {key}: {e}")
            return
        if old_size != new_size or old_sha != new_sha:
            errors.append(f"object mismatch both ways {key}: new {new_size}/{new_sha} old {old_size}/{old_sha}")
        obj_report.append({"key": key, "size": new_size, "sha256": new_sha})

    for _ in at_once(compare, sorted(required.items())):
        pass
    obj_report.sort(key=lambda o: o["key"])
    old_now = {o["key"]: o for o in s3_list(old_client, old_bucket)}
    for key, size in old_keys_before.items():
        if key not in old_now:
            errors.append(f"old Spaces key was deleted during back: {key}")
        elif old_now[key]["size"] != size:
            errors.append(f"old Spaces key size changed during back: {key}")
    if errors:
        raise MoveError("back verification failed:\n  - " + "\n  - ".join(errors))
    return {"tables": table_report, "sequences": seq_report, "objects": obj_report, "old_bucket_keys_preserved": len(old_keys_before)}


def cmd_close(args, paths):
    st = load_status()
    if st.get("finalized") is not True:
        raise MoveError("new app is not finalized; close is only for an open app")
    code, js, txt = http_json("POST", "/api/_load/close", {}, {"x-load-key": load_key()})
    if code != 200 or not isinstance(js, dict) or js.get("closed") is not True:
        raise MoveError(f"close failed: HTTP {code} {txt[:300]}")
    st2 = load_status()
    if st2.get("finalized") is not True or st2.get("closed") is not True:
        raise MoveError(f"close did not stick: {st2!r}")
    pub_status, pub_headers, pub_text = http_get("/api/me")
    if pub_status != 503 or pub_headers.get("retry-after") != "60":
        raise MoveError(f"public route not closed after close: {pub_status} {pub_headers} {pub_text[:100]}")
    write_json_atomic(paths["closed"], {"closed_at": datetime.now(timezone.utc).isoformat(), "public_status": pub_status})
    log("closed: public routes 503 with Retry-After, scheduled jobs and push disabled")


def cmd_reopen(args, paths):
    st = load_status()
    if st.get("finalized") is not True:
        raise MoveError("new app is not finalized; reopen is only for an opened app")
    code, js, txt = http_json("POST", "/api/_load/reopen", {}, {"x-load-key": load_key()})
    if code != 200 or not isinstance(js, dict) or js.get("closed") is not False:
        raise MoveError(f"reopen failed: HTTP {code} {txt[:300]}")
    st2 = load_status()
    if st2.get("finalized") is not True or st2.get("closed") is not False:
        raise MoveError(f"reopen did not stick: {st2!r}")
    try:
        paths["closed"].unlink()
    except FileNotFoundError:
        pass
    write_json_atomic(paths["root"] / "reopened.json", {"reopened_at": datetime.now(timezone.utc).isoformat()})
    log("reopened: object serves public routes again; closed flag cleared inside the object")


def cmd_back(args, paths):
    st = load_status()
    if st.get("finalized") is not True or st.get("closed") is not True:
        raise MoveError("back requires an open, then closed new app (run close first)")
    db_url = require_env("SOURCE_DATABASE_URL", "DATABASE_URL")
    new_client, new_bucket, latest, manifest, new_rows = fresh_new_export()
    # Old Django has no display_name; Snapshot derives it from the first name. Do the same here, because
    # sign-ins before the M7 fix changed only first_name in the new app.
    for row in new_rows.get("accounts", []):
        row["display_name"] = row["first_name"] or row["username"]
    old_client, old_bucket = make_s3("old")
    plan = back_plan(db_url, new_rows, new_client, new_bucket, old_client, old_bucket, args.missing_ok)
    if args.dry_run:
        report = {"dry_run": True, "new_export_run": latest.get("run"), **plan}
        write_json_atomic(paths["back_dry"], report)
        print(json.dumps(report, indent=2, sort_keys=True))
        log(f"back dry-run: {plan['accounts']['new_accounts']} accounts, {plan['objects_to_copy_count']} objects to copy, "
            f"{len(plan['accounts']['added_accounts'])} accounts created after the old snapshot")
        return
    old_keys_before = {o["key"]: o["size"] for o in s3_list(old_client, old_bucket)}
    dump_path = dump_old_database(db_url, paths)
    log(f"back: saved old Postgres dump {dump_path}")
    seq_report = replace_old_database(db_url, new_rows)
    log(f"back: replaced old Postgres tables and raised {len(seq_report)} sequences in one transaction")
    objects_report = copy_objects_to_old(new_client, new_bucket, old_client, old_bucket, required_back_objects(new_rows, args.missing_ok), paths["root"])
    log(f"back: copied {len(objects_report['copied'])} new objects to Spaces, verified {len(objects_report['already_present_verified'])} existing; nothing deleted")
    verification = verify_back(db_url, new_rows, new_client, new_bucket, old_client, old_bucket, old_keys_before, args.missing_ok)
    report = {
        "back_at": datetime.now(timezone.utc).isoformat(),
        "dump": str(dump_path),
        "new_export_run": latest.get("run"),
        "accounts": plan["accounts"],
        "tables": verification["tables"],
        "sequences": verification["sequences"],
        "objects": objects_report,
        "object_count_verified_both_ways": len(verification["objects"]),
        "old_bucket_keys_preserved": verification["old_bucket_keys_preserved"],
    }
    write_json_atomic(paths["back"], report)
    log(f"back verified both ways: {len(verification['tables'])} tables, {len(verification['sequences'])} sequences, "
        f"{len(verification['objects'])} objects; old Spaces keys preserved {verification['old_bucket_keys_preserved']}; "
        f"old server may start")
    if plan["accounts"]["added_accounts"]:
        log("accounts created after the move (old web sign-in needs manual Pocket ID socialaccount): " +
            ", ".join(f"{a['username']}(id={a['id']})" for a in plan["accounts"]["added_accounts"]))


class Args:
    def __init__(self, argv):
        self.command = argv[0]
        self.state = None
        self.phase = None
        self.mapping = None
        self.out = None
        self.dry_run = False
        self.missing_ok = []
        i = 1
        while i < len(argv):
            a = argv[i]
            if a == "--state":
                i += 1
                self.state = argv[i]
            elif a == "--phase":
                i += 1
                self.phase = argv[i]
            elif a == "--mapping":
                i += 1
                self.mapping = argv[i]
            elif a == "--out":
                i += 1
                self.out = argv[i]
            elif a == "--missing-ok":
                i += 1
                self.missing_ok.append(argv[i])
            elif a == "--dry-run":
                self.dry_run = True
            else:
                raise MoveError(f"unknown argument {a}")
            i += 1
        if not self.state:
            raise MoveError("--state DIR is required")


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    try:
        args = Args(argv)
        paths = state_paths(args.state)
        cmd = args.command
        if cmd == "export":
            cmd_export(args, paths)
        elif cmd == "copy":
            cmd_copy(args, paths)
        elif cmd == "load":
            cmd_load(args, paths)
        elif cmd == "reset":
            cmd_reset(args, paths)
        elif cmd == "verify":
            cmd_verify(args, paths)
        elif cmd == "finalize":
            cmd_finalize(args, paths)
        elif cmd == "status":
            cmd_status(args, paths)
        elif cmd == "close":
            cmd_close(args, paths)
        elif cmd == "reopen":
            cmd_reopen(args, paths)
        elif cmd == "back":
            cmd_back(args, paths)
        else:
            raise MoveError(f"unknown command {cmd}")
        return 0
    except MoveError as e:
        print(f"move: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
