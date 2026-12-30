#!/usr/bin/env python3
"""Verify an app's nightly export layout (see FORMAT.md). Exit 0 and print export ok: ... ;
any missing/corrupt file, bad checksum, wrong row count, bad JSON line or bad pointer fails."""
import argparse, hashlib, json, os, re, sys
from pathlib import Path

class ExportError(RuntimeError): pass

DEFAULT_APPS_CONFIG = Path(__file__).resolve().parent / "apps.json"

def expected_tables_for(app_name, config_path=None):
    """The exact table list apps.json expects for an app, or None when the app isn't configured."""
    if not app_name: return None
    path = Path(config_path) if config_path else DEFAULT_APPS_CONFIG
    try: entries = json.loads(path.read_text(encoding="utf-8"))
    except Exception as e: raise ExportError(f"cannot read apps config {path}: {e}")
    if not isinstance(entries, list): raise ExportError(f"apps config {path} is not a list")
    for entry in entries:
        if isinstance(entry, dict) and entry.get("name") == app_name:
            tables = entry.get("tables")
            if not isinstance(tables, list) or not tables or not all(isinstance(x, str) and x for x in tables) or len(set(tables)) != len(tables):
                raise ExportError(f"{app_name}: apps config needs a non-empty unique table list")
            return list(tables)
    return None

def sha256(data): return hashlib.sha256(data).hexdigest()
def is_hex64(v): return isinstance(v, str) and re.fullmatch(r"[0-9a-f]{64}", v) is not None

def safe_key(key, prefix):
    if not isinstance(key, str) or not key.startswith(prefix): return False
    return all(p not in ("", ".", "..") for p in key.split("/"))

def _digest_field(obj, new_name, legacy_name, where):
    has_new = new_name in obj; has_old = legacy_name in obj
    if has_new and has_old and obj[new_name] != obj[legacy_name]:
        raise ExportError(f"{where}: {new_name} and legacy {legacy_name} disagree")
    v = obj.get(new_name, obj.get(legacy_name))
    if not is_hex64(v): raise ExportError(f"{where}: {new_name} is missing or not 64 lowercase hex characters")
    return v

def check_export_files(files, prefix="exports/", app_name="", expected_run=None, expected_tables=None):
    if not isinstance(files, dict) or not all(isinstance(k, str) and isinstance(v, (bytes, bytearray)) for k, v in files.items()):
        raise ExportError("export files must map keys to bytes")
    if not prefix.endswith("/"): prefix += "/"
    latest_key = prefix + "latest.json"
    if latest_key not in files: raise ExportError(f"{app_name}: {latest_key} is missing")
    try: latest = json.loads(bytes(files[latest_key]).decode("utf-8"))
    except Exception as e: raise ExportError(f"{app_name}: latest pointer is not JSON: {e}")
    if not isinstance(latest, dict): raise ExportError(f"{app_name}: latest pointer must be an object")
    run = latest.get("run")
    if not isinstance(run, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,200}", run) or run in (".", ".."):
        raise ExportError(f"{app_name}: latest pointer has an invalid run")
    if expected_run is not None and run != expected_run: raise ExportError(f"{app_name}: latest run {run!r} != expected {expected_run!r}")
    mkey = latest.get("manifest")
    if not safe_key(mkey, prefix + run + "/"):
        raise ExportError(f"{app_name}: manifest key must be under {prefix}{run}/")
    if mkey not in files: raise ExportError(f"{app_name}: manifest file {mkey} is missing")
    msha = _digest_field(latest, "manifest_sha256", "sha256", f"{app_name}: latest pointer")
    if sha256(bytes(files[mkey])) != msha: raise ExportError(f"{app_name}: manifest_sha256 does not match manifest file")
    try: manifest = json.loads(bytes(files[mkey]).decode("utf-8"))
    except Exception as e: raise ExportError(f"{app_name}: manifest is not JSON: {e}")
    if not isinstance(manifest, dict): raise ExportError(f"{app_name}: manifest must be an object")
    if manifest.get("version") != 2: raise ExportError(f"{app_name}: manifest version must be 2")
    if manifest.get("run") != run: raise ExportError(f"{app_name}: manifest run differs from latest")
    if not isinstance(manifest.get("created_at"), str) or not manifest["created_at"]:
        raise ExportError(f"{app_name}: manifest created_at is missing")
    tables = manifest.get("tables")
    if not isinstance(tables, list): raise ExportError(f"{app_name}: manifest tables must be a list")
    total_rows = 0
    seen_tables = set()
    for t in tables:
        if not isinstance(t, dict): raise ExportError(f"{app_name}: table entry must be an object")
        name = t.get("table")
        if not isinstance(name, str) or not name or name in seen_tables:
            raise ExportError(f"{app_name}: table name missing or duplicated")
        seen_tables.add(name)
        rows = t.get("rows")
        if not isinstance(rows, int) or isinstance(rows, bool) or rows < 0:
            raise ExportError(f"{app_name}: table {name} rows must be a non-negative integer")
        # row_digest is a digest of the table's canonical rows (not the file). vChat's legacy
        # table sha256 is this row digest; never compare it with piece file bytes.
        _digest_field(t, "row_digest", "sha256", f"{app_name}: table {name} row digest")
        pieces = t.get("pieces")
        if not isinstance(pieces, list): raise ExportError(f"{app_name}: table {name} pieces must be a list")
        if rows > 0 and not pieces: raise ExportError(f"{app_name}: table {name} has rows but no pieces")
        piece_rows = 0; seen_keys = set()
        for p in pieces:
            if not isinstance(p, dict): raise ExportError(f"{app_name}: table {name} piece must be an object")
            key = p.get("key")
            if not safe_key(key, prefix + run + "/") or key in seen_keys:
                raise ExportError(f"{app_name}: table {name} piece key invalid or duplicated")
            seen_keys.add(key)
            nbytes = p.get("bytes"); pr = p.get("rows")
            if not isinstance(nbytes, int) or isinstance(nbytes, bool) or nbytes < 0 or not isinstance(pr, int) or isinstance(pr, bool) or pr < 0:
                raise ExportError(f"{app_name}: table {name} piece {key} bytes/rows must be non-negative integers")
            fsha = _digest_field(p, "file_sha256", "sha256", f"{app_name}: table {name} piece {key} file digest")
            if key not in files: raise ExportError(f"{app_name}: piece file {key} is missing")
            data = bytes(files[key])
            if len(data) != nbytes: raise ExportError(f"{app_name}: piece {key} size {len(data)} != {nbytes}")
            if sha256(data) != fsha: raise ExportError(f"{app_name}: piece {key} file_sha256 mismatch")
            try: text = data.decode("utf-8")
            except UnicodeDecodeError as e: raise ExportError(f"{app_name}: piece {key} is not UTF-8: {e}")
            count = 0
            for line in text.split("\n"):
                if not line.strip(): continue
                try: json.loads(line)
                except Exception as e: raise ExportError(f"{app_name}: piece {key} line {count + 1} is not JSON: {e}")
                count += 1
            if count != pr: raise ExportError(f"{app_name}: piece {key} has {count} rows, manifest says {pr}")
            piece_rows += pr
        if piece_rows != rows: raise ExportError(f"{app_name}: table {name} pieces total {piece_rows} rows, manifest says {rows}")
        total_rows += rows
    if expected_tables is None: expected_tables = expected_tables_for(app_name)
    if expected_tables is not None:
        want = set(expected_tables); got = set(seen_tables)
        missing = sorted(want - got); extra = sorted(got - want)
        if missing or extra:
            parts = []
            if missing: parts.append("missing " + ", ".join(missing))
            if extra: parts.append("unexpected " + ", ".join(extra))
            raise ExportError(f"{app_name}: export tables differ from the expected list: " + "; ".join(parts))
    if "rows" in manifest:
        if not isinstance(manifest["rows"], int) or isinstance(manifest["rows"], bool) or manifest["rows"] != total_rows:
            raise ExportError(f"{app_name}: manifest rows {manifest['rows']!r} != {total_rows}")
    return {"run": run, "rows": total_rows, "tables": len(tables), "files": len(files), "manifest_key": mkey}

def check_export_dir(root, prefix="exports/", app_name="", expected_tables=None, config_path=None):
    root = Path(root)
    if not prefix.endswith("/"): prefix += "/"
    files = {}
    base = root / prefix.rstrip("/")
    if not base.exists(): raise ExportError(f"{app_name}: export directory {base} is missing")
    for p in base.rglob("*"):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            files[rel] = p.read_bytes()
    if expected_tables is None: expected_tables = expected_tables_for(app_name, config_path)
    return check_export_files(files, prefix, app_name, expected_tables=expected_tables)

def main(argv=None):
    ap = argparse.ArgumentParser(description="Verify a vSuite nightly export directory (see FORMAT.md)")
    ap.add_argument("root", help="directory holding exports/...")
    ap.add_argument("--prefix", default="exports/")
    ap.add_argument("--app", default="")
    ap.add_argument("--config", default=str(DEFAULT_APPS_CONFIG))
    args = ap.parse_args(argv)
    try:
        info = check_export_dir(args.root, args.prefix, args.app, config_path=args.config)
        print(f"export ok: run={info['run']} tables={info['tables']} rows={info['rows']} files={info['files']}")
        return 0
    except Exception as e:
        print(f"check_export: {e}", file=sys.stderr)
        return 1

if __name__ == "__main__":
    sys.exit(main())
