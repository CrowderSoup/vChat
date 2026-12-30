"""Consistent snapshot export of the old vChat Postgres database.

Every read happens inside one REPEATABLE READ READ ONLY transaction. The export
emits NDJSON in the new object's column order, row counts and the same chained
SHA-256 table digest the object verifies, plus every Postgres sequence.

Missing tables or columns fail loudly. The only expected old-schema gap is
push_notice.timer_id (an object-only column), which is written as null.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import sys
import signal
import tempfile
from contextlib import contextmanager
from pathlib import Path

try: import psycopg
except ImportError: psycopg = None  # restore.py only needs the digests

# Logical object table -> (columns in object order, primary key columns, columns holding bytes, column types)
SPECS = {
    "accounts": ("id,username,handle_fold,first_name,last_name,display_name,email,password,is_active,is_staff,is_superuser,date_joined,last_login", "id", set(), "i,s,s,s,s,s,s,s,i,i,i,s,S"),
    "account_no_link": ("account_id", "account_id", set(), "i"),
    "account_links": ("issuer,sub,account_id", "issuer,sub", set(), "s,s,i"),
    "devices_device": ("id,user_id,name,platform,token_hash,created_at,last_seen_at,revoked_at,fcm_token,fcm_token_updated_at,signature_key,approved_at,idle_hours", "id", {"signature_key"}, "s,i,s,s,s,s,S,S,s,S,B,S,I"),
    "devices_devicelogin": ("id,device_code_hash,user_code,name,platform,status,created_at,expires_at,approved_by_id,device_id,idle_hours", "id", set(), "i,s,s,s,s,s,s,s,I,S,I"),
    "mls_waiting": ("id,created_at,waiter_id,target_id", "id", set(), "i,s,i,i"),
    "mls_keypackage": ("id,device_id,data,last_resort,created_at", "id", {"data"}, "i,s,b,i,s"),
    "mls_group": ("id,epoch,created_by_id,created_at", "id", set(), "s,i,S,s"),
    "mls_groupmember": ("id,group_id,device_id", "id", set(), "i,s,s"),
    "mls_delivery": ("id,group_id,message_id,sender_id,waiting,reached,delivered_at,created_at", "id", set(), "i,s,s,i,s,i,S,s"),
    "mls_envelope": ("id,recipient_id,group_id,kind,epoch,sender_id,data,delivery_id,created_at", "id", {"data"}, "i,s,s,s,i,S,b,I,s"),
    "blobs_blob": ("id,size,created_at,uploader_id", "id", set(), "s,i,s,S"),
    "releases_release": ("id,platform,version,version_code,size,sha256,blob_key,created_at,filename", "id", set(), "i,s,s,i,i,s,s,s,s"),
    "releases_downloadlink": ("id,user_id,token,created_at", "id", set(), "i,i,s,s"),
    "push_notice": ("id,device_id,title,body,created_at,claimed_at,timer_id", "id", set(), "i,s,s,s,s,S,I"),
    "sequences": ("name,last_value,is_called", "name", set(), "s,i,i"),
}

# Load/verify order from port/DATA.md (account_links is built from the reviewed mapping).
ORDER = [
    "accounts", "devices_device", "devices_devicelogin", "mls_waiting", "mls_keypackage",
    "mls_group", "mls_groupmember", "mls_delivery", "mls_envelope", "blobs_blob",
    "releases_release", "releases_downloadlink", "push_notice",
]

# Only these old-schema gaps are tolerated; everything else missing is an error.
EXPECTED_MISSING_COLUMNS = {("push_notice", "timer_id")}

OLD_TABLE = {t: t for t in ORDER}
OLD_TABLE["accounts"] = "users_user"


def spec_pairs(table):
    cols = SPECS[table][0].split(",")
    kinds = SPECS[table][3].split(",")
    return list(zip(cols, kinds))


def canon_value(v, kind):
    if v is None:
        return "N"
    if kind in ("i", "I", "b", "B"):
        if kind in ("b", "B"):
            if isinstance(v, str):
                return "B" + v
            return "B" + base64.b64encode(bytes(v)).decode("ascii")
        return f"I{int(v)}"
    if isinstance(v, bool):
        text = "true" if v else "false"
    elif isinstance(v, (list, dict)):
        text = json.dumps(v, separators=(",", ":"), ensure_ascii=False)
    elif hasattr(v, "isoformat"):
        text = v.isoformat()
    else:
        text = str(v)
    return f"S{len(text.encode('utf-8'))}:{text}"


def canon_row(rowd, spec_cols):
    return "|".join(canon_value(rowd.get(c), k) for c, k in spec_cols)


def table_digest(rows, spec_cols):
    h = hashlib.sha256(b"").digest()
    for i in range(0, len(rows), 50):
        page = "".join(canon_row(r, spec_cols) + "\n" for r in rows[i:i + 50])
        h = hashlib.sha256(h + page.encode("utf-8")).digest()
    return h.hex()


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
        return json.dumps(json.dumps(v, separators=(",", ":"), ensure_ascii=False), ensure_ascii=False)
    return json.dumps(str(v), ensure_ascii=False)


class Snapshot:
    """One REPEATABLE READ READ ONLY Postgres transaction."""

    def __init__(self, database_url):
        self.database_url = database_url
        self.conn = None
        self.cur = None
        self.plan = {}

    def __enter__(self):
        self.conn = psycopg.connect(self.database_url, autocommit=False)
        self.conn.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        self.conn.read_only = True
        self.cur = self.conn.cursor()
        self.cur.execute("SHOW transaction_isolation")
        level = self.cur.fetchone()[0]
        if str(level).lower().replace("_", " ") != "repeatable read":
            raise RuntimeError(f"Postgres transaction is {level!r}, expected REPEATABLE READ")
        self.plan = self._inspect_schema()
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            if self.conn is not None:
                self.conn.rollback()
        finally:
            if self.conn is not None:
                self.conn.close()
        return False

    def _tables(self):
        self.cur.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")
        return {r[0] for r in self.cur.fetchall()}

    def _columns(self, table):
        self.cur.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = %s",
            (table,),
        )
        return {r[0] for r in self.cur.fetchall()}

    def _inspect_schema(self):
        tables = self._tables()
        plan = {}
        for table in ORDER:
            spec_cols = SPECS[table][0].split(",")
            if table == "accounts":
                if "accounts" in tables:
                    have = self._columns("accounts")
                    missing = set(spec_cols) - have
                    if missing:
                        raise RuntimeError(f"source table accounts is missing columns: {', '.join(sorted(missing))}")
                    plan[table] = {"source": "accounts", "columns": spec_cols, "derived": set(), "fill": {}}
                else:
                    if "users_user" not in tables:
                        raise RuntimeError("source table users_user (or accounts) is missing")
                    have = self._columns("users_user")
                    required = ["id", "username", "first_name", "last_name", "email", "password", "is_active", "is_staff", "is_superuser", "date_joined", "last_login"]
                    missing = set(required) - have
                    if missing:
                        raise RuntimeError(f"source table users_user is missing columns: {', '.join(sorted(missing))}")
                    plan[table] = {"source": "users_user", "columns": required, "derived": {"handle_fold", "display_name"}, "fill": {"handle_fold": None, "display_name": None}}
                continue
            source = OLD_TABLE[table]
            if source not in tables:
                if table in ("account_links", "account_no_link"):
                    continue
                raise RuntimeError(f"source table {source} is missing")
            have = self._columns(source)
            missing = set(spec_cols) - have
            unexpected = {m for m in missing if (table, m) not in EXPECTED_MISSING_COLUMNS}
            if unexpected:
                raise RuntimeError(f"source table {source} is missing columns: {', '.join(sorted(unexpected))}")
            plan[table] = {
                "source": source,
                "columns": [c for c in spec_cols if c not in missing],
                "derived": set(),
                "fill": {m: None for m in missing},
            }
        return plan

    def _row_dict(self, table, row):
        info = self.plan[table]
        if isinstance(row, dict):
            raw = row
        else:
            raw = dict(zip(info["columns"], row))
        if table == "accounts" and info["source"] == "users_user":
            username = raw.get("username") or ""
            raw["handle_fold"] = username.lower()
            raw["display_name"] = raw.get("first_name") or username
        for col, val in info["fill"].items():
            if col not in raw:
                raw[col] = val
        return raw

    def _select_sql(self, table):
        info = self.plan[table]
        cols = info["columns"]
        pk = [c.strip() for c in SPECS[table][1].split(",")]
        # By character code, as SQLite does: a digest depends on the order, and PostgreSQL's en_US sorts ids with letters in both cases another way.
        kinds = dict(spec_pairs(table))
        order = ", ".join('"' + c + '"' + ('::text COLLATE "C"' if kinds[c] in "sS" else "") for c in pk)
        select_cols = ", ".join('"' + c + '"' for c in cols)
        source = info["source"]
        return f'SELECT {select_cols} FROM "{source}" ORDER BY {order}'

    def iter_rows(self, table):
        if table not in self.plan:
            raise RuntimeError(f"table {table} is not in source snapshot")
        info = self.plan[table]
        sql = self._select_sql(table)
        # A named server-side cursor bounds memory for large tables like envelopes.
        name = f"vchat_export_{table}_{os.getpid()}"
        c = self.conn.cursor(name=name)
        try:
            c.itersize = 500
            c.execute(sql)
            for row in c:
                yield self._row_dict(table, row)
        finally:
            c.close()

    def table_digest(self, table):
        spec = spec_pairs(table)
        h = hashlib.sha256(b"").digest()
        block = []
        count = 0

        def flush():
            nonlocal h, block
            if not block:
                return
            page = "".join(canon_row(r, spec) + "\n" for r in block)
            h = hashlib.sha256(h + page.encode("utf-8")).digest()
            block = []

        for rowd in self.iter_rows(table):
            block.append({c: rowd.get(c) for c, _ in spec})
            count += 1
            if len(block) == 50:
                flush()
        flush()
        return count, h.hex()

    def sequences(self):
        self.cur.execute("SELECT relname FROM pg_class WHERE relkind = 'S' ORDER BY relname")
        names = [r[0] for r in self.cur.fetchall()]
        rows = []
        for name in names:
            self.cur.execute(f'SELECT last_value, is_called FROM "{name}"')
            last_value, is_called = self.cur.fetchone()
            rows.append({"name": name, "last_value": int(last_value), "is_called": 1 if is_called else 0})
        return rows

    def blob_rows(self):
        if "blobs_blob" not in self.plan:
            return []
        self.cur.execute("SELECT id, size FROM blobs_blob ORDER BY id")
        return [{"id": str(r[0]), "size": int(r[1])} for r in self.cur.fetchall()]

    def release_rows(self):
        if "releases_release" not in self.plan:
            return []
        self.cur.execute("SELECT blob_key, size, sha256, filename FROM releases_release ORDER BY id")
        return [
            {"blob_key": str(r[0]), "size": int(r[1]), "sha256": str(r[2]), "filename": str(r[3])}
            for r in self.cur.fetchall()
        ]

    def export_to(self, open_file):
        """Write every file through `open_file(name)`; returns the manifest."""
        manifest = {"format": 1, "tables": {}}

        seqs = self.sequences()
        seq_lines = [json.dumps(r, separators=(",", ":"), ensure_ascii=False) for r in seqs]
        seq_text = "\n".join(seq_lines) + ("\n" if seq_lines else "")
        open_file("sequences.ndjson").write(seq_text.encode("utf-8"))
        seq_digest = table_digest(seqs, spec_pairs("sequences"))
        manifest["sequences"] = seq_digest
        manifest["sequence_rows"] = len(seqs)
        manifest["tables"]["sequences"] = {"rows": len(seqs), "sha256": seq_digest}

        for table in ORDER:
            spec = spec_pairs(table)
            info = self.plan[table]
            cols = SPECS[table][0].split(",")
            blobs = SPECS[table][2]
            h = hashlib.sha256(b"").digest()
            block = []
            count = 0
            fh = open_file(f"{table}.ndjson")
            for rowd in self.iter_rows(table):
                line = "{" + ",".join(
                    json.dumps(c) + ":" + value_json(rowd.get(c), c, blobs) for c in cols
                ) + "}"
                fh.write((line + "\n").encode("utf-8"))
                block.append({c: rowd.get(c) for c, _ in spec})
                count += 1
                if len(block) == 50:
                    page = "".join(canon_row(r, spec) + "\n" for r in block)
                    h = hashlib.sha256(h + page.encode("utf-8")).digest()
                    block = []
            if block:
                page = "".join(canon_row(r, spec) + "\n" for r in block)
                h = hashlib.sha256(h + page.encode("utf-8")).digest()
            manifest["tables"][table] = {"rows": count, "sha256": h.hex()}
            _ = info
        open_file("manifest.json").write((json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8"))
        return manifest


def private_files():
    """Files with people's data are for their owner only, and `kill` or a closed terminal ends the
    tool like Ctrl-C does, so that it still tidies up."""
    os.umask(0o077)

    def stop(sig, _frame):
        raise SystemExit(128 + sig)
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)


def export_database(database_url, out_dir):
    """Export into files without a name (gone by themselves if the tool dies, also by `kill -9`), then
    write them to a private sibling directory and replace out_dir with it."""
    out = Path(out_dir)
    out.parent.mkdir(parents=True, exist_ok=True)
    for kind in ("tmp", "old"):  # what a `kill -9` during the short last step left
        for left in out.parent.glob(f".{out.name}.{kind}.*"):
            shutil.rmtree(left)
    files = {}
    tmp = None

    def open_file(name):
        files[name] = tempfile.TemporaryFile(dir=out.parent)
        return files[name]
    try:
        with Snapshot(database_url) as snap:
            manifest = snap.export_to(open_file)
        tmp = Path(tempfile.mkdtemp(prefix="." + out.name + ".tmp.", dir=str(out.parent)))
        for name, fh in files.items():
            fh.seek(0)
            with (tmp / name).open("wb") as dest:
                shutil.copyfileobj(fh, dest)
        if out.exists():
            old = out.with_name("." + out.name + ".old." + str(os.getpid()))
            try:
                out.rename(old)
                tmp.rename(out)
            except BaseException:
                if old.exists() and not out.exists():
                    old.rename(out)
                raise
            finally:
                if out.exists():
                    shutil.rmtree(old, ignore_errors=True)
        else:
            tmp.rename(out)
        return manifest
    finally:
        for fh in files.values():
            fh.close()
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


def main():
    if len(sys.argv) != 2:
        print("usage: export_postgres.py OUT_DIR", file=sys.stderr)
        sys.exit(2)
    db_url = os.environ.get("SOURCE_DATABASE_URL") or os.environ.get("DATABASE_URL")
    if not db_url:
        print("set DATABASE_URL or SOURCE_DATABASE_URL", file=sys.stderr)
        sys.exit(2)
    private_files()
    manifest = export_database(db_url, sys.argv[1])
    print(f"exported {len(manifest['tables'])} tables and sequences in one repeatable-read snapshot")


if __name__ == "__main__":
    main()
