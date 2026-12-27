"""Export old vChat Postgres tables and every sequence for the repeatable load.

Usage: uv run python ../worker/move/export_postgres.py OUT_DIR
Reads DATABASE_URL (never production credentials in this repo). Each table is NDJSON in
the object's column order plus its row count and SHA-256 digest; sequences.ndjson has
name, last_value and is_called for every sequence in the database (pg_class relkind='S').
"""
import base64
import hashlib
import json
import os
import sys
from pathlib import Path

import psycopg

SPECS = {
    "accounts": ("id,username,handle_fold,first_name,last_name,display_name,email,password,is_active,is_staff,is_superuser,date_joined,last_login", "id", set()),
    "account_links": ("issuer,sub,account_id", "issuer,sub", set()),
    "devices_device": ("id,user_id,name,platform,token_hash,created_at,last_seen_at,revoked_at,fcm_token,fcm_token_updated_at,signature_key,approved_at,idle_hours", "id", {"signature_key"}),
    "devices_devicelogin": ("id,device_code_hash,user_code,name,platform,status,created_at,expires_at,approved_by_id,device_id,idle_hours", "id", set()),
    "mls_waiting": ("id,created_at,waiter_id,target_id", "id", set()),
    "mls_keypackage": ("id,device_id,data,last_resort,created_at", "id", {"data"}),
    "mls_group": ("id,epoch,created_by_id,created_at", "id", set()),
    "mls_groupmember": ("id,group_id,device_id", "id", set()),
    "mls_delivery": ("id,group_id,message_id,sender_id,waiting,reached,delivered_at,created_at", "id", set()),
    "mls_envelope": ("id,recipient_id,group_id,kind,epoch,sender_id,data,delivery_id,created_at", "id", {"data"}),
    "blobs_blob": ("id,size,created_at,uploader_id", "id", set()),
    "releases_release": ("id,platform,version,version_code,size,sha256,blob_key,created_at,filename", "id", set()),
    "releases_downloadlink": ("id,user_id,token,created_at", "id", set()),
    "push_notice": ("id,device_id,title,body,created_at,claimed_at,timer_id", "id", set()),
}
ORDER = ["accounts", "devices_device", "devices_devicelogin", "mls_waiting", "mls_keypackage", "mls_group", "mls_groupmember", "mls_delivery", "mls_envelope", "blobs_blob", "releases_release", "releases_downloadlink", "push_notice"]


def value_json(v, col, blobs):
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        return json.dumps(base64.b64encode(bytes(v)).decode("ascii"), ensure_ascii=False)
    if hasattr(v, "isoformat"):
        return json.dumps(v.isoformat(), ensure_ascii=False)
    if col in blobs:
        return json.dumps(base64.b64encode(bytes(v)).decode("ascii"), ensure_ascii=False)
    if isinstance(v, (list, dict)):
        return json.dumps(json.dumps(v, separators=(",", ":")), ensure_ascii=False)
    return json.dumps(str(v), ensure_ascii=False)


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    manifest = {"tables": {}, "sequences": ""}
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        with conn.cursor() as cur:
            # Every Postgres sequence, including empty/unused ones, with last_value and is_called.
            cur.execute("SELECT relname FROM pg_class WHERE relkind = 'S' ORDER BY relname")
            names = [r[0] for r in cur.fetchall()]
            seq_lines = []
            valid = []
            for name in names:
                cur.execute(f'SELECT last_value, is_called FROM "{name}"')
                last_value, is_called = cur.fetchone()
                row = {"name": name, "last_value": int(last_value), "is_called": 1 if is_called else 0}
                seq_lines.append(json.dumps(row, separators=(",", ":")))
                valid.append(row)
            seq_path = out / "sequences.ndjson"
            seq_text = "\n".join(seq_lines) + ("\n" if seq_lines else "")
            seq_path.write_text(seq_text)
            manifest["sequences"] = hashlib.sha256(seq_text.encode()).hexdigest()
            manifest["sequence_rows"] = len(valid)
            for table in ORDER:
                cols, pk, blobs = SPECS[table]
                colnames = cols.split(",")
                # Old schema lacks a few vChat-only columns; select only columns that exist.
                cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name = %s", (table,))
                have = {r[0] for r in cur.fetchall()}
                present = [c for c in colnames if c in have]
                if not present:
                    manifest["tables"][table] = {"rows": 0, "sha256": hashlib.sha256(b"").hexdigest(), "missing": True}
                    (out / f"{table}.ndjson").write_text("")
                    continue
                pkcols = [c.strip() for c in pk.split(",") if c.strip() in have]
                order = ", ".join(f'"{c}"' for c in pkcols) if pkcols else "1"
                cur.execute(f'SELECT {", ".join(chr(34)+c+chr(34) for c in present)} FROM "{table}" ORDER BY {order}')
                lines = []
                for dbrow in cur:
                    rowd = dict(zip(present, dbrow))
                    # Missing source columns become null so rows fit the object's expected columns.
                    pairs = []
                    for c in colnames:
                        v = rowd.get(c)
                        pairs.append(f'"{c}":{value_json(v, c, blobs)}')
                    lines.append("{" + ",".join(pairs) + "}")
                text = "\n".join(lines) + ("\n" if lines else "")
                (out / f"{table}.ndjson").write_text(text)
                manifest["tables"][table] = {"rows": len(lines), "sha256": hashlib.sha256(text.encode()).hexdigest()}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"exported {len(manifest['tables'])} tables and sequences to {out}")


if __name__ == "__main__":
    main()
