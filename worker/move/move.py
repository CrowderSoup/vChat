#!/usr/bin/env python3
"""Resumable vChat move: old Postgres + Spaces -> new SQLite object + R2.

Subcommands:
  export    consistent REPEATABLE READ snapshot of old Postgres
  copy      --phase live|final: copy old bucket objects to new R2 with SHA-256 checks
  load      --mapping FILE: idempotent batch load into the new object's load routes
  verify    full verification against live OLD DB/bucket and new object/bucket
  finalize  run full verify itself, then atomically open the new app
  status    read load/finalize status (allowed after finalize)
  wayback   --out DIR: export post-switch writes for the old server + MLS-epoch report

Every command that mutates or verifies the move refuses once the new object is
finalized; there is no --force. `wayback` is the only post-switch command.

Environment (no production credentials belong in the repo):
  SOURCE_DATABASE_URL (or DATABASE_URL)
  OLD_S3_ENDPOINT OLD_S3_REGION OLD_S3_BUCKET OLD_S3_ACCESS_KEY_ID OLD_S3_SECRET_ACCESS_KEY
  R2_ENDPOINT R2_REGION R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
  VCHAT_NEW_SERVER LOAD_KEY [CRON_KEY]
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from export_postgres import (
    ORDER, SPECS, Snapshot, export_database, spec_pairs, table_digest, canon_row, value_json,
)

LOAD_ORDER = [
    "accounts", "account_links", "devices_device", "devices_devicelogin", "mls_waiting",
    "mls_keypackage", "mls_group", "mls_groupmember", "mls_delivery", "mls_envelope",
    "blobs_blob", "releases_release", "releases_downloadlink", "push_notice", "sequences",
]
MLS_TABLES = ["mls_group", "mls_groupmember", "mls_keypackage", "mls_envelope", "mls_delivery", "mls_waiting"]
WAYBACK_NOTE = (
    "A post-switch MLS write cannot be safely applied back to the old server. "
    "MLS epochs and group secrets/ratchets live in the clients, not on either server; "
    "the old server is stuck at its pre-cutover epoch and membership. New clients "
    "already advanced past commits that were acknowledged and deleted on the new server "
    "and spent one-time key packages; old-server clients never saw those epochs. Copying "
    "new mls_group epochs/members/envelopes into the old Postgres cannot give old-server "
    "clients the missing MLS commit/welcome state, and would put two divergent epoch "
    "histories behind the same group id. The rows below are exported for inspection/audit; "
    "do not reopen the old server for MLS traffic after post-switch MLS writes."
)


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
    root = Path(state)
    root.mkdir(parents=True, exist_ok=True)
    return {
        "root": root,
        "export": root / "export",
        "manifest": root / "export" / "manifest.json",
        "mapping": root / "mapping.json",
        "bucket": root / "bucket.json",
        "progress": root / "load_progress.json",
        "verify": root / "verify.json",
        "finalized": root / "finalized.json",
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
    hdrs = {"accept": "application/json"}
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
        raise MoveError("new app is not finalized; wayback is only for post-switch writes")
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
                      retries={"max_attempts": 5, "mode": "standard"}),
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
    copied = skipped = 0
    tmpdir = paths["root"]
    for item in source:
        key = item["key"]
        prev = inv["objects"].get(key)
        need = True
        if prev and prev.get("source_etag") == item["etag"] and prev.get("size") == item["size"] and prev.get("sha256"):
            head = s3_head(new_client, new_bucket, key)
            if head is not None and head[0] == item["size"]:
                # Same source fingerprint and destination object present; final copies only changes.
                need = False
        if not need:
            skipped += 1
            continue
        tmp = tempfile.NamedTemporaryFile(prefix="copy-", dir=str(tmpdir), delete=False)
        tmp_name = tmp.name
        try:
            with open(tmp_name, "wb") as sink:
                # Re-read source metadata and stream once, hashing as we go.
                try:
                    res = old_client.get_object(Bucket=old_bucket, Key=key)
                except Exception as e:
                    raise MoveError(f"source get {key} failed: {e}")
                body = res["Body"]
                h = hashlib.sha256()
                size = 0
                while True:
                    chunk = body.read(1024 * 1024)
                    if not chunk:
                        break
                    h.update(chunk)
                    sink.write(chunk)
                    size += len(chunk)
                body.close()
            if size != item["size"]:
                raise MoveError(f"source object {key} changed size while copying: {size} != {item['size']}")
            src_sha = h.hexdigest()
            ctype = str(res.get("ContentType") or "application/octet-stream")
            with open(tmp_name, "rb") as src:
                try:
                    new_client.put_object(Bucket=new_bucket, Key=key, Body=src, ContentLength=size, ContentType=ctype)
                except Exception as e:
                    raise MoveError(f"destination put {key} failed: {e}")
            new_size, new_sha = s3_stream_hash(new_client, new_bucket, key, expected_size=size)
            if new_size != size or new_sha != src_sha:
                raise MoveError(f"checksum mismatch after copy {key}: source {src_sha}/{size}, dest {new_sha}/{new_size}")
            inv["objects"][key] = {
                "size": size,
                "sha256": src_sha,
                "source_etag": item["etag"],
                "source_last_modified": item["last_modified"],
                "phase": phase,
                "copied_at": datetime.now(timezone.utc).isoformat(),
            }
            write_json_atomic(inv_path, inv)
            copied += 1
        finally:
            try:
                os.unlink(tmp_name)
            except FileNotFoundError:
                pass
    log(f"copy {phase}: copied {copied}, skipped unchanged {skipped}, total source objects {len(source)}")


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
        raw_lines = [ln for ln in file_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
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
            if batch and (len(batch) >= 100 or batch_bytes + row_bytes > 4 * 1024 * 1024):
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
            if len(batch) >= 100 or batch_bytes >= 4 * 1024 * 1024:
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


def object_digest(table):
    st, js, txt = http_json("POST", "/api/_load/digest", {"table": table}, {"x-load-key": load_key()})
    if st != 200 or not isinstance(js, dict):
        raise MoveError(f"object digest {table} failed: HTTP {st} {txt[:300]}")
    return int(js["rows"]), str(js["digest"])


def verify_all(paths):
    errors = []
    st, js, txt = http_json("POST", "/api/_load/verify", {"finalize": False}, {"x-load-key": load_key()})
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

        for obj in old_objects:
            key = obj["key"]
            old_size, old_sha = s3_stream_hash(old_client, old_bucket, key, expected_size=obj["size"])
            old_hashes[key] = (old_size, old_sha)
            try:
                new_size, new_sha = s3_stream_hash(new_client, new_bucket, key)
            except MoveError as e:
                errors.append(f"new bucket missing/unreadable object {key}: {e}")
                continue
            if new_size != old_size or new_sha != old_sha:
                errors.append(f"bucket object mismatch {key}: old {old_size}/{old_sha} != new {new_size}/{new_sha}")
            checked_objects += 1

        for blob in old_blobs:
            key = f"blobs/{blob['id']}"
            if key not in old_by_key:
                errors.append(f"old bucket missing blob object {key} for blob row size {blob['size']}")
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
    verify_all(paths)


def cmd_finalize(args, paths):
    check_not_finalized()
    verify_all(paths)
    st, js, txt = http_json("POST", "/api/_load/verify", {"finalize": True}, {"x-load-key": load_key()})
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
        raise MoveError(f"no new export found in R2 (need CRON_KEY or existing export): {e}")
    manifest_key = latest.get("manifest")
    if not isinstance(manifest_key, str) or not manifest_key.startswith("exports/"):
        raise MoveError("exports/latest.json has bad manifest key")
    res = new_client.get_object(Bucket=new_bucket, Key=manifest_key)
    manifest_raw = res["Body"].read()
    manifest_sha = hashlib.sha256(manifest_raw).hexdigest()
    if latest.get("sha256") and latest["sha256"] != manifest_sha:
        raise MoveError("new export manifest checksum does not match latest.json")
    manifest = json.loads(manifest_raw.decode("utf-8"))
    rows_by_table = {}
    for entry in manifest.get("tables", []):
        table = entry["table"]
        rows = []
        for pc in entry.get("pieces", []):
            obj = new_client.get_object(Bucket=new_bucket, Key=pc["key"])
            data = obj["Body"].read()
            if len(data) != pc.get("bytes") or hashlib.sha256(data).hexdigest() != pc.get("sha256"):
                raise MoveError(f"new export piece checksum mismatch {pc['key']}")
            for ln in data.decode("utf-8").splitlines():
                if ln.strip():
                    rows.append(json.loads(ln))
        if len(rows) != entry.get("rows"):
            raise MoveError(f"new export table {table} rows {len(rows)} != {entry.get('rows')}")
        rows_by_table[table] = rows
    return latest, manifest, rows_by_table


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


OLD_COLS = {
    "accounts": ("users_user", ["id", "password", "last_login", "is_superuser", "username", "first_name", "last_name", "email", "is_staff", "is_active", "date_joined"]),
    "push_notice": ("push_notice", ["id", "device_id", "title", "body", "created_at", "claimed_at"]),
}
for _t in ORDER:
    if _t not in OLD_COLS:
        OLD_COLS[_t] = (_t, SPECS[_t][0].split(","))


def cmd_wayback(args, paths):
    check_finalized()
    if not paths["export"].exists():
        raise MoveError("missing baseline export state; need the move state directory")
    out = Path(args.out) if args and args.out else paths["root"] / "wayback"
    out.mkdir(parents=True, exist_ok=True)
    new_client, new_bucket = make_s3("new")
    cron_key = os.environ.get("CRON_KEY", "").strip()
    if cron_key:
        st, js, txt = http_json(
            "POST", "/api/_cron", {"action": "export"}, {"x-cron-key": cron_key}, timeout=300
        )
        if st != 200:
            raise MoveError(f"new export failed: HTTP {st} {txt[:300]}")
    latest, new_manifest, new_rows = export_latest_new(new_client, new_bucket)
    baseline_manifest = json.loads(paths["manifest"].read_text())
    baseline_tables = list(baseline_manifest["tables"].keys())
    base_rows = {}
    for table in baseline_tables:
        p = paths["export"] / f"{table}.ndjson"
        rows = []
        if p.exists():
            rows = [json.loads(ln) for ln in p.read_text(encoding="utf-8").splitlines() if ln.strip()]
        base_rows[table] = rows
    # Account links come from the reviewed mapping, not the old database.
    if paths["mapping"].exists():
        links, no_links = load_mapping(None, paths)
        base_rows["account_links"] = sorted(links, key=lambda r: (r["issuer"], r["sub"]))
        base_rows["account_no_link"] = [{"account_id": x} for x in sorted(set(no_links))]
    if new_rows.get("sequences") is not None:
        names = {r.get("name") for r in new_rows["sequences"]}
        base_rows["sequences"] = [r for r in base_rows.get("sequences", []) if r.get("name") in names]
    baseline_keys = {}
    for table in set(baseline_tables) | set(new_rows.keys()):
        base = base_rows.get(table, [])
        bmap = {row_key(table, r): row_canon(table, r) for r in base}
        nmap = {row_key(table, r): r for r in new_rows.get(table, [])}
        baseline_keys[table] = set(bmap)
        added = []
        changed = []
        removed = []
        for k, row in nmap.items():
            if k not in bmap:
                added.append(row)
            elif row_canon(table, row) != bmap[k]:
                changed.append(row)
        for k in bmap:
            if k not in nmap:
                removed.append(k)
        if table in baseline_tables or new_rows.get(table):
            rows_out = added + changed
            if rows_out:
                d = out / "rows" / table
                d.mkdir(parents=True, exist_ok=True)
                (d / "new_or_changed.ndjson").write_text(
                    "\n".join(json.dumps(r, separators=(",", ":"), ensure_ascii=False) for r in rows_out) + "\n",
                    encoding="utf-8",
                )
            # Also shape added/changed rows for the old Postgres schema.
            if rows_out and table in OLD_COLS:
                old_table, old_cols = OLD_COLS[table]
                d = out / "old_server_rows"
                d.mkdir(parents=True, exist_ok=True)
                with (d / f"{old_table}.ndjson").open("a", encoding="utf-8") as fh:
                    for row in rows_out:
                        old_row = {c: row.get(c) for c in old_cols}
                        fh.write(json.dumps(old_row, separators=(",", ":"), ensure_ascii=False) + "\n")
        baseline_keys[table] = {"base": bmap, "new_map": nmap, "added": added, "changed": changed, "removed": removed}
    # Export new/changed blob and release objects from new R2.
    objects = []
    obj_keys = []
    for r in baseline_keys.get("blobs_blob", {}).get("added", []) + baseline_keys.get("blobs_blob", {}).get("changed", []):
        obj_keys.append(("blobs_blob", r, f"blobs/{r['id']}"))
    for r in baseline_keys.get("releases_release", {}).get("added", []) + baseline_keys.get("releases_release", {}).get("changed", []):
        obj_keys.append(("releases_release", r, r["blob_key"]))
    seen_keys = set()
    for table, row, key in obj_keys:
        if key in seen_keys:
            continue
        seen_keys.add(key)
        target = out / "objects" / key
        target.parent.mkdir(parents=True, exist_ok=True)
        res = new_client.get_object(Bucket=new_bucket, Key=key)
        data = res["Body"].read()
        target.write_bytes(data)
        sha = hashlib.sha256(data).hexdigest()
        if table == "releases_release" and (row.get("size") != len(data) or row.get("sha256") != sha):
            raise MoveError(f"new release object {key} does not match its row")
        if table == "blobs_blob" and row.get("size") != len(data):
            raise MoveError(f"new blob object {key} size {len(data)} != row {row.get('size')}")
        objects.append({"table": table, "key": key, "size": len(data), "sha256": sha})
    mls_changes = {}
    for table in MLS_TABLES:
        info = baseline_keys.get(table)
        if info and (info["added"] or info["changed"] or info["removed"]):
            mls_changes[table] = {
                "added": len(info["added"]), "changed": len(info["changed"]), "removed": len(info["removed"])
            }
    epoch_changed = []
    for r in baseline_keys.get("mls_group", {}).get("added", []) + baseline_keys.get("mls_group", {}).get("changed", []):
        epoch_changed.append({"group_id": r.get("id"), "epoch": r.get("epoch")})
    table_report = {}
    for table, info in baseline_keys.items():
        if isinstance(info, dict) and "added" in info:
            table_report[table] = {
                "added": len(info["added"]), "changed": len(info["changed"]), "removed": len(info["removed"])
            }
    removed = {t: info["removed"] for t, info in baseline_keys.items() if isinstance(info, dict) and info.get("removed")}
    report = {
        "created_at": datetime.now(timezone.utc).isoformat(),
        "new_export_run": latest.get("run"),
        "tables": table_report,
        "removed_keys_not_deleted_on_old_server": removed,
        "objects": objects,
        "mls_post_switch_writes": mls_changes,
        "mls_groups_with_changed_epoch": epoch_changed,
        "old_server_mls_rollback_safe": len(mls_changes) == 0,
        "mls_rollback_reason": WAYBACK_NOTE if mls_changes else "",
        "note": "Post-switch object rows are in rows/ and old-server-shaped rows in old_server_rows/; bucket objects in objects/. Nothing was changed on the old server.",
    }
    write_json_atomic(out / "report.json", report)
    (out / "WAYBACK.txt").write_text(
        "Way back export\n"
        "===============\n"
        "This directory contains post-switch writes from the new app for the old server:\n"
        "- rows/<table>/new_or_changed.ndjson: object-shaped added/changed rows\n"
        "- old_server_rows/<old_table>.ndjson: those rows shaped for old Postgres tables\n"
        "- objects/<key>: new/changed blobs and releases copied from new R2, with SHA-256\n"
        "- report.json: counts, removed keys (nothing is deleted on the old server), and MLS analysis\n\n"
        + (WAYBACK_NOTE + "\n" if mls_changes else "No post-switch MLS writes were found.\n"),
        encoding="utf-8",
    )
    log(f"wayback: exported {len(list((out / 'rows').rglob('*.ndjson')))} row files, {len(objects)} objects to {out}; mls_safe={report['old_server_mls_rollback_safe']}")


class Args:
    def __init__(self, argv):
        self.command = argv[0]
        self.state = None
        self.phase = None
        self.mapping = None
        self.out = None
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
        elif cmd == "verify":
            cmd_verify(args, paths)
        elif cmd == "finalize":
            cmd_finalize(args, paths)
        elif cmd == "status":
            cmd_status(args, paths)
        elif cmd == "wayback":
            cmd_wayback(args, paths)
        else:
            raise MoveError(f"unknown command {cmd}")
        return 0
    except MoveError as e:
        print(f"move: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
