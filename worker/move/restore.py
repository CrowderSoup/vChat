#!/usr/bin/env python3
"""vChat back from the backup alone, into a new, empty Durable Object and bucket. The form, the runbook and what it checks are in
vSuite-blood/common/backup/README.md, "Restoring an app to Cloudflare"; what is vChat's own, above all what it means for
end-to-end encrypted chats, is in port/RESTORE.md. Read that first.

    LOAD_KEY=... python3 worker/move/restore.py --backup FOLDER --target worker=https://ADDRESS,bucket=NAME [--identity KEY]
"""
import argparse, json, os, sys, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__)); WORKER = os.path.dirname(HERE)
sys.path[:0] = [os.path.join(os.path.dirname(os.path.dirname(WORKER)), "vSuite-blood/common/backup"), HERE]  # this order: this file is called restore too
import restore
from export_postgres import SPECS, spec_pairs, table_digest

# What a row refers to goes in before it.
ORDER = ["accounts", "account_no_link", "account_links", "devices_device", "devices_devicelogin", "mls_waiting", "mls_keypackage", "mls_group",
         "mls_groupmember", "mls_delivery", "mls_envelope", "blobs_blob", "releases_release", "releases_downloadlink", "push_notice", "sequences"]
SEQUENCE_OF = {"users_user_id_seq": "accounts"}


class Object:
    """The app's one Durable Object, through the load routes of its Worker."""
    def __init__(self, url, missing_ok):
        self.url, self.missing_ok, self.key = url.rstrip("/"), missing_ok, os.environ.get("LOAD_KEY", "")
        if not self.key: raise restore.RestoreError("LOAD_KEY isn't set: the new Worker's own key for its load routes")

    def call(self, path, body):
        def once():
            ask = urllib.request.Request(f"{self.url}/api/_load/{path}", json.dumps(body).encode(), {"content-type": "application/json", "x-load-key": self.key, "user-agent": "vsuite-restore"})
            try:
                with urllib.request.urlopen(ask, timeout=300) as r: return json.load(r)
            except urllib.error.HTTPError as e:
                said = e.read().decode("utf-8", "replace")[:3000]
                if e.code < 500: raise restore.RestoreError(f"{path}: {e.code} {said}") from None
                raise restore.S3Error(f"{path} answered {e.code}: {said}") from None
        return restore.again(once)

    def refuse_unless_empty(self, rows):
        if set(rows) != set(ORDER): raise restore.RestoreError(f"the export has other tables than this app: {sorted(set(rows) ^ set(ORDER))}")
        self.call("restore", {"action": "begin"})

    def load(self, rows, sequences):
        for t in ORDER:
            digest, batch, size = table_digest(rows[t], spec_pairs(t)), [], 0
            def send(): self.call("step", {"table": t, "after": "", "rows": batch, "source_rows": len(rows[t]), "digest": digest})
            for r in rows[t]:
                n = len(json.dumps(r))
                if batch and (len(batch) == 500 or size + n > 4 << 20): send(); batch, size = [], 0
                batch.append(r); size += n
            send()

    def differences(self, rows, sequences):
        """The digest is over every column of every row, in order, so when it is the same, the rows are."""
        wrong = []
        for t in ORDER:
            got = self.call("digest", {"table": t})
            if (got["rows"], got["digest"]) != (len(rows[t]), table_digest(rows[t], spec_pairs(t))): wrong.append(f"{t}: {got['rows']} rows there, {len(rows[t])} in the backup, and they differ")
        have = self.call("restore", {})["sequences"]
        return wrong + [f"{t}: the sequence is at {have.get(t)} and should be at {n}" for t, n in sequences.items() if have.get(t) != n]

    def open(self, row):
        """The object checks everything once more, and the Worker that its own bucket has every file. Then, in one atomic call, it
        makes what devices need after a restore (Load_restored) and opens."""
        self.call("verify", {"finalize": True, "missing_ok": self.missing_ok})
        if self.call("status", {}) != {"finalized": True, "closed": False}: raise restore.RestoreError("the app didn't open")


class VChat(restore.App):
    name, worker = "vchat", WORKER
    marker = "meta"  # not in the export: the object writes it itself, last

    def __init__(self, missing_ok): self.missing_ok = missing_ok

    def sequences(self, tables):
        return {SEQUENCE_OF.get(s["name"], s["name"].removesuffix("_id_seq")): s["last_value"] - (0 if s["is_called"] else 1) for s in tables["sequences"]}

    def objects(self, tables):
        return {**{f"blobs/{b['id']}": (True, None, b["size"]) for b in tables["blobs_blob"]},
                **{r["blob_key"]: (True, r["sha256"], r["size"]) for r in tables["releases_release"]}}

    def connect(self, said):
        if "worker" not in said: raise restore.RestoreError("--target needs worker=https://<address of the new Worker>")
        return Object(said.pop("worker"), self.missing_ok)


if __name__ == "__main__":
    p = argparse.ArgumentParser(add_help=False, allow_abbrev=False); p.add_argument("--missing-ok", action="append", default=[])
    sys.exit(restore.main(VChat(p.parse_known_args()[0].missing_ok)))
