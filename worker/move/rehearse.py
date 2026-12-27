#!/usr/bin/env python3
"""End-to-end move rehearsal against local Postgres + MinIO + Worker Miniflare."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

import boto3
import psycopg
from botocore.config import Config

HERE = Path(__file__).resolve().parent
BLOOD_ROOT = HERE.parent.parent
WORKER = BLOOD_ROOT / "worker"
VCHAT = BLOOD_ROOT.parent / "vChat"
SERVER = VCHAT / "server"
SERVER_PY = SERVER / ".venv" / "bin" / "python"
CLI = Path(os.environ.get("VCHAT_CLI", str(VCHAT / "core" / "target" / "debug" / "vchat")))
MOVE = WORKER / "move" / "move.py"
HARNESS = WORKER / "move" / "worker_harness.mjs"

MINIO_USER = "minioadmin"
MINIO_PASS = "minioadmin123"
OLD_BUCKET = "vchat-old"
R2_BUCKET = "vchat-files"
LOAD_KEY = "move-load-key"
CRON_KEY = "move-cron-key"
DEVICES = ["alice", "bob", "carol", "dave", "erin"]


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_http(url, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=1) as r:
                if r.status < 500:
                    return
        except Exception:
            pass
        time.sleep(0.1)
    raise RuntimeError(f"timed out waiting for {url}")


def wait_port(port, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            s = socket.create_connection(("127.0.0.1", port), timeout=1)
            s.close()
            return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"timed out waiting for port {port}")


def http_get(url, timeout=5):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def run(cmd, env=None, cwd=None, input_text=None, timeout=300, check=True):
    res = subprocess.run(cmd, env=env, cwd=cwd, input=input_text, text=True, capture_output=True, timeout=timeout)
    if check and res.returncode != 0:
        raise RuntimeError(f"command failed ({res.returncode}): {' '.join(map(str, cmd))}\nSTDOUT:\n{res.stdout[-4000:]}\nSTDERR:\n{res.stderr[-4000:]}")
    return res


def s3_client(endpoint, key, secret, region="us-east-1"):
    return boto3.client(
        "s3", endpoint_url=endpoint, region_name=region,
        aws_access_key_id=key, aws_secret_access_key=secret,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )


class Rehearsal:
    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="vchat-move-rehearsal-", dir="/tmp/opencode"))
        self.timings = {}
        self.checks = []
        self.containers = []
        self.pg_dir = None
        self.pg_port = None
        self.minio_port = None
        self.django_proc = None
        self.django_port = None
        self.harness_proc = None
        self.django_env = None
        self.db_url = None
        self.old_s3_endpoint = None
        self.worker_a = None
        self.worker_b = None

    def step(self, name, fn):
        t0 = time.time()
        print(f"== {name}", flush=True)
        out = fn()
        dt = time.time() - t0
        self.timings[name] = round(dt, 2)
        print(f"   done in {dt:.2f}s", flush=True)
        return out

    def pg_bin_dir(self, name):
        if os.environ.get("PG_BIN"):
            return Path(os.environ["PG_BIN"])
        found = sorted(Path.home().glob(".local/share/mise/installs/postgres/*/bin/" + name))
        if found:
            return found[-1].parent
        w = shutil.which(name)
        if not w:
            raise RuntimeError(f"Postgres binary {name} not found")
        return Path(w).parent

    def start_postgres(self):
        pg_bin = self.pg_bin_dir("initdb")
        self.pg_port = free_port()
        self.pg_dir = self.tmp / "pg"
        sock = self.tmp / "pgsock"
        sock.mkdir(parents=True, exist_ok=True)
        data = self.pg_dir / "data"
        log = self.pg_dir / "postgres.log"
        self.pg_dir.mkdir(parents=True, exist_ok=True)
        run([str(pg_bin / "initdb"), "-D", str(data), "-A", "trust", "-U", "postgres", "-E", "UTF8", "--no-locale"])
        run([str(pg_bin / "pg_ctl"), "-D", str(data), "-l", str(log), "-o", f"-p {self.pg_port} -k {sock} -c listen_addresses=127.0.0.1 -c timezone=UTC", "start"])
        self.pg_data = data
        self.db_url = f"postgres://postgres@127.0.0.1:{self.pg_port}/vchat"
        end = time.time() + 20
        while time.time() < end:
            res = run([str(pg_bin / "pg_isready"), "-h", "127.0.0.1", "-p", str(self.pg_port), "-U", "postgres"], check=False)
            if res.returncode == 0:
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Postgres did not start")
        run([str(pg_bin / "createdb"), "-h", "127.0.0.1", "-p", str(self.pg_port), "-U", "postgres", "vchat"])

    def start_minio(self):
        self.minio_port = free_port()
        name = f"vchat-move-minio-{os.getpid()}"
        env = os.environ.copy()
        run([
            "docker", "run", "-d", "--rm", "--name", name,
            "-p", f"127.0.0.1:{self.minio_port}:9000",
            "-e", f"MINIO_ROOT_USER={MINIO_USER}",
            "-e", f"MINIO_ROOT_PASSWORD={MINIO_PASS}",
            "quay.io/minio/minio:latest", "server", "/data",
        ], env=env)
        self.containers.append(name)
        wait_http(f"http://127.0.0.1:{self.minio_port}/minio/health/live", timeout=30)
        self.old_s3_endpoint = f"http://127.0.0.1:{self.minio_port}"
        client = s3_client(self.old_s3_endpoint, MINIO_USER, MINIO_PASS)
        client.create_bucket(Bucket=OLD_BUCKET)

    def django_setup(self):
        self.django_port = free_port()
        env = os.environ.copy()
        env.update({
            "DATABASE_URL": self.db_url,
            "DEBUG": "1",
            "ALLOWED_HOSTS": "127.0.0.1,localhost",
            "SECRET_KEY": "move-rehearsal-secret",
            "PUBLIC_URL": f"http://127.0.0.1:{self.django_port}",
            "WEB_ORIGIN": "http://localhost:5175",
            "BLOB_BUCKET": OLD_BUCKET,
            "BLOB_ENDPOINT": self.old_s3_endpoint,
            "BLOB_REGION": "us-east-1",
            "BLOB_ACCESS_KEY_ID": MINIO_USER,
            "BLOB_SECRET_ACCESS_KEY": MINIO_PASS,
            "BLOB_LOCAL_DIR": str(self.tmp / "blob-local"),
            "RELEASE_UPLOAD_KEY": "rehearsal-release-key",
            "SENTRY_DSN": "",
            "PYTHONUNBUFFERED": "1",
        })
        self.django_env = env
        run([str(SERVER_PY), "manage.py", "migrate", "--noinput"], env=env, cwd=str(SERVER))
        seed_users = """
from django.contrib.auth import get_user_model
from apps.devices.models import Device, hash_secret
User = get_user_model()
for name in ["alice", "bob", "carol", "dave", "erin", "frank", "synthetic"]:
    if User.objects.filter(username=name).exists():
        continue
    email = "" if name in ("dave", "erin") else f"{name}@example.com"
    u = User.objects.create_user(username=name, first_name=name.title(), email=email)
    if name not in ("frank", "synthetic"):
        Device.objects.create(user=u, name=f"{name}-cli", platform="cli", token_hash=hash_secret(f"vct_rehearsal_{name}"))
print("seeded users/devices")
"""
        run([str(SERVER_PY), "manage.py", "shell"], env=env, cwd=str(SERVER), input_text=seed_users)
        # Mapping for every account (Antigen links are new; issuer/sub are reviewed inputs here).
        with psycopg.connect(self.db_url) as conn:
            rows = conn.execute("SELECT id, username FROM users_user ORDER BY id").fetchall()
        mapping = {
            "issuer": "https://id.crowder.cloud",
            "links": [{"account_id": r[0], "sub": f"rehearsal-sub-{r[1]}", "issuer": "https://id.crowder.cloud"} for r in rows],
        }
        self.mapping_path = self.tmp / "mapping.json"
        self.mapping_path.write_text(json.dumps(mapping, indent=2) + "\n")
        self.account_ids = {r[1]: r[0] for r in rows}

    def start_django(self):
        log = (self.tmp / "django.log").open("w")
        self.django_proc = subprocess.Popen(
            [str(SERVER_PY), "manage.py", "runserver", f"127.0.0.1:{self.django_port}", "--noreload"],
            cwd=str(SERVER), env=self.django_env, stdout=log, stderr=subprocess.STDOUT,
        )
        wait_http(f"http://127.0.0.1:{self.django_port}/", timeout=30)
        self.django_base = f"http://127.0.0.1:{self.django_port}"

    def stop_django(self):
        if self.django_proc and self.django_proc.poll() is None:
            self.django_proc.terminate()
            try:
                self.django_proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.django_proc.kill()
                self.django_proc.wait(timeout=10)
        self.django_proc = None

    def start_harness(self, name):
        proc = subprocess.Popen(
            ["node", str(HARNESS), "--port", "0", "--s3-port", "0", "--persist", str(self.tmp / f"worker-{name}-state")],
            cwd=str(WORKER), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        line = proc.stdout.readline()
        while line and not line.startswith("READY "):
            line = proc.stdout.readline()
        if not line.startswith("READY "):
            err = proc.stderr.read() if proc.poll() is not None else ""
            raise RuntimeError(f"worker harness failed: {line} {err}")
        info = json.loads(line[len("READY "):])
        info["proc"] = proc
        info["stderr"] = proc.stderr
        return info

    def stop_harness(self, h):
        if not h:
            return
        proc = h.get("proc")
        if proc and proc.poll() is None:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=10)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass

    def cli_run(self, name, server, *args, ok=True):
        state = self.tmp / "cli" / name
        env = os.environ.copy()
        env.update({
            "VCHAT_SERVER": server,
            "VCHAT_TOKEN": f"vct_rehearsal_{name}",
        })
        res = run([str(CLI), "--state", str(state), *args], env=env, check=False, timeout=120)
        if ok and res.returncode != 0:
            raise RuntimeError(f"cli {name} {args} failed: {res.stderr}")
        lines = []
        for ln in res.stdout.splitlines():
            if ln.strip():
                lines.append(json.loads(ln))
        return lines

    def seed_before_switch(self):
        base = self.django_base
        for name in DEVICES:
            self.cli_run(name, base, "whoami")
        # Real CLI conversations before the switch, including messages waiting at cutover.
        [ab] = self.cli_run("alice", base, "dm", "bob")
        self.chat_ab = ab["id"]
        self.cli_run("alice", base, "send", self.chat_ab, "waiting-at-switch-alice-to-bob")
        # Bob intentionally does not sync before the switch.
        [ab2] = self.cli_run("alice", base, "dm", "bob")
        assert ab2["id"] == self.chat_ab
        [cd] = self.cli_run("carol", base, "dm", "dave")
        self.chat_cd = cd["id"]
        self.cli_run("carol", base, "send", self.chat_cd, "pre-switch-carol-to-dave")
        ev = self.cli_run("dave", base, "sync")
        assert "pre-switch-carol-to-dave" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
        self.cli_run("dave", base, "send", self.chat_cd, "pre-switch-dave-reply")
        ev = self.cli_run("carol", base, "sync")
        assert "pre-switch-dave-reply" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
        [ea] = self.cli_run("erin", base, "dm", "alice")
        self.chat_ea = ea["id"]
        self.cli_run("erin", base, "send", self.chat_ea, "pre-switch-erin-to-alice")
        ev = self.cli_run("alice", base, "sync")
        assert "pre-switch-erin-to-alice" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
        # Waiting invite at switch (mls_waiting row) and a space/group.
        [space] = self.cli_run("alice", base, "space", "Rehearsal")
        self.space_id = space["id"]
        inv = self.cli_run("alice", base, "invite", self.space_id, "frank")
        assert inv and inv[0].get("added") is False, inv
        waiting = self.cli_run("alice", base, "waiting", self.space_id)
        assert "frank" in str(waiting), waiting
        # A real photo before the switch (old server -> MinIO presigned URL).
        photo = self.tmp / "before.jpg"
        self.pre_photo_bytes = (b"\xff\xd8 BEFORE-PHOTO " * 300) + b"\xff\xd9"
        photo.write_bytes(self.pre_photo_bytes)
        sent = self.cli_run("alice", base, "photo", self.chat_ea, str(photo), "before photo")
        assert sent and sent[0]["kind"] == "photo", sent
        # Erin syncs it and reads it back from MinIO through the old server.
        ev = self.cli_run("erin", base, "sync")
        msg = next((e["message"] for e in ev if e.get("event") == "message" and e["message"].get("kind") == "photo"), None)
        assert msg, ev
        out = self.tmp / "got-before.jpg"
        self.cli_run("erin", base, "getphoto", msg["id"], str(out))
        assert out.read_bytes() == self.pre_photo_bytes
        self.checks.append("5 real CLI devices chatted before switch; waiting message + photo verified")

    def seed_volume(self):
        code = r"""
import base64, hashlib, os
from io import BytesIO
from django.contrib.auth import get_user_model
from django.utils import timezone
from apps.devices.models import Device
from apps.mls.models import Group, GroupMember, Envelope, Delivery
from apps.blobs.models import Blob
from apps.blobs import storage
from apps.push.models import Notice
from apps.releases.models import Release, DownloadLink
User = get_user_model()
alice = User.objects.get(username="alice")
alice_dev = Device.objects.get(user=alice, name="alice-cli")
frank = User.objects.get(username="frank")
synth_dev = Device.objects.create(user=frank, name="synthetic", platform="cli", token_hash=hashlib.sha256(b"vct_rehearsal_synthetic").hexdigest())
# Synthetic group + 20,000 total envelopes (filling to the target).
gid = base64.b64encode(os.urandom(18)).decode()
g = Group.objects.create(id=gid, epoch=0, created_by=synth_dev)
GroupMember.objects.create(group=g, device=synth_dev)
existing = Envelope.objects.count()
need = max(0, 20000 - existing)
rows = [Envelope(recipient=synth_dev, group=g, kind="application", epoch=0, sender=synth_dev, data=os.urandom(96)) for _ in range(need)]
Envelope.objects.bulk_create(rows, batch_size=1000)
# Blobs: add synthetic rows/objects until 300 blobs exist (including real CLI photo).
existing_blobs = Blob.objects.count()
for i in range(max(0, 300 - existing_blobs)):
    bust = os.urandom(16)
    bid = __import__("uuid").UUID(bytes=bust)
    data = (f"synthetic-blob-{i:04d}-".encode() * 16)[:256]
    Blob.objects.create(id=bid, uploader=alice_dev, size=len(data))
    storage.put_file(f"blobs/{bid}", BytesIO(data), "application/octet-stream")
# A real release row/object and a download link.
rel_data = b"REHEARSAL-APK-" * 128
storage.put_file("releases/android/vchat-0.1.0.apk", BytesIO(rel_data), "application/octet-stream")
Release.objects.create(platform="android", version="0.1.0", version_code=1, size=len(rel_data), sha256=hashlib.sha256(rel_data).hexdigest(), blob_key="releases/android/vchat-0.1.0.apk", filename="vchat-0.1.0.apk")
DownloadLink.objects.get_or_create(user=alice, defaults={"token": "rehearsal-download-token"})
Notice.objects.create(device=alice_dev, title="vChat", body="rehearsal notice")
print("SEED_DONE", Envelope.objects.count(), Blob.objects.count())
"""
        res = run([str(SERVER_PY), "manage.py", "shell"], env=self.django_env, cwd=str(SERVER), input_text=code)
        assert "SEED_DONE" in res.stdout, res.stdout + res.stderr
        with psycopg.connect(self.db_url) as conn:
            envs = conn.execute("SELECT count(*) FROM mls_envelope").fetchone()[0]
            blobs = conn.execute("SELECT count(*) FROM blobs_blob").fetchone()[0]
            waits = conn.execute("SELECT count(*) FROM mls_waiting").fetchone()[0]
        assert envs >= 20000 and blobs >= 300 and waits >= 1, (envs, blobs, waits)
        self.checks.append(f"seeded {envs} envelopes, {blobs} blobs (MinIO), release, notice, waiting row")

    def live_mutation(self):
        # New writes after the live copy and before freeze: a changed existing object and a new blob row/object.
        import uuid
        old = s3_client(self.old_s3_endpoint, MINIO_USER, MINIO_PASS)
        with psycopg.connect(self.db_url) as conn:
            row = conn.execute("SELECT id, size FROM blobs_blob ORDER BY id LIMIT 1").fetchone()
            alice_id = conn.execute("SELECT id FROM devices_device WHERE name='alice-cli'").fetchone()[0]
        key = f"blobs/{row[0]}"
        changed = (b"CHANGED-LIVE-" * ((row[1] // 13) + 2))[: row[1]]
        old.put_object(Bucket=OLD_BUCKET, Key=key, Body=changed, ContentType="application/octet-stream")
        new_id = str(uuid.uuid4())
        data = b"NEW-AFTER-LIVE-COPY" * 8
        old.put_object(Bucket=OLD_BUCKET, Key=f"blobs/{new_id}", Body=data, ContentType="application/octet-stream")
        with psycopg.connect(self.db_url) as conn:
            conn.execute(
                "INSERT INTO blobs_blob (id, size, created_at, uploader_id) VALUES (%s, %s, NOW(), %s)",
                (new_id, len(data), str(alice_id)),
            )
            conn.commit()
        self.changed_key = key
        self.new_blob_id = new_id
        self.checks.append("made live changes before final copy (1 changed key, 1 new blob row/object)")

    def repository_live_changes(self):
        # Re-inject old live change check: object changed and new blob object now in old bucket.
        pass

    def schema_guard(self):
        # Missing unexpected column/table must fail export; timer_id gap is expected and passed.
        admin_url = f"postgres://postgres@127.0.0.1:{self.pg_port}/postgres"
        with psycopg.connect(admin_url, autocommit=True) as conn:
            conn.execute("CREATE DATABASE vchat_badcol TEMPLATE vchat")
            conn.execute("CREATE DATABASE vchat_badtable TEMPLATE vchat")
        try:
            with psycopg.connect(f"postgres://postgres@127.0.0.1:{self.pg_port}/vchat_badcol", autocommit=True) as conn:
                conn.execute("ALTER TABLE mls_group DROP COLUMN epoch")
            env = os.environ.copy()
            env["SOURCE_DATABASE_URL"] = f"postgres://postgres@127.0.0.1:{self.pg_port}/vchat_badcol"
            res = run([sys.executable, str(WORKER / "move" / "export_postgres.py"), str(self.tmp / "badcol-out")], env=env, check=False)
            assert res.returncode != 0 and "missing columns" in (res.stderr + res.stdout) and "epoch" in (res.stderr + res.stdout), (res.stdout, res.stderr)
            with psycopg.connect(f"postgres://postgres@127.0.0.1:{self.pg_port}/vchat_badtable", autocommit=True) as conn:
                conn.execute("ALTER TABLE devices_device RENAME TO devices_device_moved")
            env["SOURCE_DATABASE_URL"] = f"postgres://postgres@127.0.0.1:{self.pg_port}/vchat_badtable"
            res = run([sys.executable, str(WORKER / "move" / "export_postgres.py"), str(self.tmp / "badtable-out")], env=env, check=False)
            assert res.returncode != 0 and "source table devices_device is missing" in (res.stderr + res.stdout), (res.stdout, res.stderr)
            self.checks.append("missing unexpected column/table refused; expected timer_id gap tolerated")
        finally:
            with psycopg.connect(admin_url, autocommit=True) as conn:
                conn.execute("DROP DATABASE IF EXISTS vchat_badcol")
                conn.execute("DROP DATABASE IF EXISTS vchat_badtable")

    def move_env(self, worker, state):
        env = os.environ.copy()
        env.update({
            "SOURCE_DATABASE_URL": self.db_url,
            "OLD_S3_ENDPOINT": self.old_s3_endpoint,
            "OLD_S3_REGION": "us-east-1",
            "OLD_S3_BUCKET": OLD_BUCKET,
            "OLD_S3_ACCESS_KEY_ID": MINIO_USER,
            "OLD_S3_SECRET_ACCESS_KEY": MINIO_PASS,
            "R2_ENDPOINT": worker["s3_endpoint"],
            "R2_REGION": "us-east-1",
            "R2_BUCKET": R2_BUCKET,
            "R2_ACCESS_KEY_ID": "move-r2-key",
            "R2_SECRET_ACCESS_KEY": "move-r2-secret",
            "VCHAT_NEW_SERVER": worker["worker_url"],
            "LOAD_KEY": LOAD_KEY,
            "CRON_KEY": CRON_KEY,
        })
        return env

    def run_move(self, worker, state, *args, check=True, timeout=300):
        cmd = [sys.executable, str(MOVE), args[0], "--state", str(state), *args[1:]]
        return run(cmd, env=self.move_env(worker, state), check=check, timeout=timeout)

    def run_load_with_interrupt(self, worker, state):
        env = self.move_env(worker, state)
        cmd = [sys.executable, str(MOVE), "load", "--state", str(state), "--mapping", str(self.mapping_path)]
        proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        progress_path = Path(state) / "load_progress.json"
        killed = False
        end = time.time() + 120
        while time.time() < end:
            if proc.poll() is not None:
                break
            if progress_path.exists():
                try:
                    p = json.loads(progress_path.read_text())
                    env_prog = p.get("tables", {}).get("mls_envelope", {})
                    idx = env_prog.get("index", 0)
                    if idx > 0 and idx < 20000:
                        proc.send_signal(signal.SIGKILL)
                        proc.wait(timeout=10)
                        killed = True
                        print(f"   interrupted load after mls_envelope index {idx}", flush=True)
                        break
                except Exception:
                    pass
            time.sleep(0.02)
        if not killed:
            out, err = proc.communicate(timeout=120)
            if proc.returncode != 0:
                raise RuntimeError(f"load finished/failed before interruption: {out} {err}")
            print("   load completed too quickly to interrupt; will rerun idempotently", flush=True)
        else:
            self.checks.append("load interrupted mid-table; resuming from local progress")
        res = run(cmd, env=env, timeout=300)
        return res

    def verify_http_closed(self, worker):
        st, body = http_get(worker["worker_url"] + "/api/me")
        assert st == 503, (st, body)
        return st

    def cleanup(self):
        self.stop_harness(self.worker_a)
        self.stop_harness(self.worker_b)
        self.stop_django()
        for name in self.containers:
            subprocess.run(["docker", "rm", "-f", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if getattr(self, "pg_data", None) and self.pg_data.exists():
            pg_ctl = self.pg_bin_dir("pg_ctl") / "pg_ctl"
            subprocess.run([str(pg_ctl), "-D", str(self.pg_data), "-m", "fast", "stop"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not os.environ.get("MOVE_KEEP_TMP"):
            shutil.rmtree(self.tmp, ignore_errors=True)
        else:
            print("kept tmp:", self.tmp)


def main():
    r = Rehearsal()
    try:
        r.step("start local Postgres + MinIO + Django", lambda: (r.start_postgres(), r.start_minio(), r.django_setup()))
        r.step("start old Django and real CLI pre-switch chat", lambda: (r.start_django(), r.seed_before_switch()))
        r.step("seed 20k envelopes, 300 blobs, release, notice, waiting", r.seed_volume)
        r.step("start new Worker A (closed until finalize)", lambda: setattr(r, "worker_a", r.start_harness("a")))
        state = r.tmp / "state-a"
        r.step("move export (live)", lambda: r.run_move(r.worker_a, state, "export"))
        r.step("move copy --phase live", lambda: r.run_move(r.worker_a, state, "copy", "--phase", "live"))
        r.step("live source changes", r.live_mutation)
        r.step("freeze old server (stop Django)", r.stop_django)
        r.step("export schema guard (unexpected missing column/table refused)", r.schema_guard)
        r.step("move export (final)", lambda: r.run_move(r.worker_a, state, "export"))
        r.step("move copy --phase final", lambda: r.run_move(r.worker_a, state, "copy", "--phase", "final"))
        # Verify final copy only copied the two changed/new objects, skipped the rest.
        inv = json.loads((state / "bucket.json").read_text())
        changed_phase = [k for k, v in inv["objects"].items() if v.get("phase") == "final"]
        assert set(changed_phase) == {r.changed_key, f"blobs/{r.new_blob_id}"}, changed_phase
        assert len(inv["objects"]) >= 301, len(inv["objects"])
        r.checks.append(f"final copy only changed {len(changed_phase)} objects, skipped {len(inv['objects']) - len(changed_phase)}")
        r.step("move load (interrupt + resume)", lambda: r.run_load_with_interrupt(r.worker_a, state))
        r.step("public app is still closed before finalize", lambda: r.verify_http_closed(r.worker_a))
        r.step("move verify (old DB+bucket vs new)", lambda: r.run_move(r.worker_a, state, "verify"))
        r.checks.append("verify passed before finalize against live old DB and both buckets")

        # Failure rehearsal on a second Worker B: omit a row, omit a blob, change a byte.
        state_b = r.tmp / "state-b"
        r.step("start new Worker B for tamper refusal tests", lambda: setattr(r, "worker_b", r.start_harness("b")))
        # Build alt export omitting one envelope row (manifest is self-consistent; verify must compare OLD DB).
        shutil.copytree(state / "export", state_b / "export")
        shutil.copyfile(r.mapping_path, state_b / "mapping.json")
        env_lines = (state_b / "export" / "mls_envelope.ndjson").read_text().splitlines()
        omitted = json.loads(env_lines[-1])
        kept = env_lines[:-1]
        (state_b / "export" / "mls_envelope.ndjson").write_text("\n".join(kept) + "\n")
        manifest_b = json.loads((state_b / "export" / "manifest.json").read_text())
        from export_postgres import spec_pairs, table_digest
        kept_rows = [json.loads(x) for x in kept]
        alt_digest = table_digest(kept_rows, spec_pairs("mls_envelope"))
        real_meta = manifest_b["tables"]["mls_envelope"].copy()
        manifest_b["tables"]["mls_envelope"] = {"rows": len(kept), "sha256": alt_digest}
        (state_b / "export" / "manifest.json").write_text(json.dumps(manifest_b, indent=2, sort_keys=True) + "\n")
        r.run_move(r.worker_b, state_b, "copy", "--phase", "live")
        r.run_move(r.worker_b, state_b, "load", "--mapping", str(r.mapping_path))
        res = r.run_move(r.worker_b, state_b, "verify", check=False)
        assert res.returncode != 0 and ("mls_envelope" in res.stderr and "!=" in res.stderr), res.stderr[-1200:]
        r.checks.append("omitted row refused by verify (old DB digest differed)")
        # Repair Worker B by inserting the omitted row via the load route with original counts/digest.
        req_body = json.dumps({
            "table": "mls_envelope", "after": "", "rows": [omitted],
            "source_rows": real_meta["rows"], "digest": real_meta["sha256"],
        }).encode()
        req = urllib.request.Request(
            r.worker_b["worker_url"] + "/api/_load/step", data=req_body, method="POST",
            headers={"content-type": "application/json", "x-load-key": LOAD_KEY},
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            assert resp.status == 200, resp.status
        # Verify passes after repair, then tamper new bucket blob.
        r.run_move(r.worker_b, state_b, "verify")
        new_b = s3_client(r.worker_b["s3_endpoint"], "move-r2-key", "move-r2-secret")
        old_s3 = s3_client(r.old_s3_endpoint, MINIO_USER, MINIO_PASS)
        with psycopg.connect(r.db_url) as conn:
            blob = conn.execute("SELECT id, size FROM blobs_blob ORDER BY id LIMIT 1 OFFSET 5").fetchone()
        target_key = f"blobs/{blob[0]}"
        orig_bytes = old_s3.get_object(Bucket=OLD_BUCKET, Key=target_key)["Body"].read()
        new_b.delete_object(Bucket=R2_BUCKET, Key=target_key)
        res = r.run_move(r.worker_b, state_b, "verify", check=False)
        assert res.returncode != 0 and target_key in (res.stderr + res.stdout), res.stderr[-1200:]
        r.checks.append("omitted blob refused by verify")
        new_b.put_object(Bucket=R2_BUCKET, Key=target_key, Body=orig_bytes)
        r.run_move(r.worker_b, state_b, "verify")
        bad_bytes = bytearray(orig_bytes)
        bad_bytes[0] ^= 0xFF
        new_b.put_object(Bucket=R2_BUCKET, Key=target_key, Body=bytes(bad_bytes))
        res = r.run_move(r.worker_b, state_b, "verify", check=False)
        assert res.returncode != 0 and target_key in (res.stderr + res.stdout), res.stderr[-1200:]
        r.checks.append("changed byte refused by verify (old vs new bucket checksum)")
        new_b.put_object(Bucket=R2_BUCKET, Key=target_key, Body=orig_bytes)
        r.run_move(r.worker_b, state_b, "verify")
        r.stop_harness(r.worker_b)
        r.worker_b = None

        r.step("move finalize (full verification itself)", lambda: r.run_move(r.worker_a, state, "finalize"))
        r.checks.append("finalize passed full verification and opened the app")
        st, body = http_get(r.worker_a["worker_url"] + "/api/me")
        assert st == 401, (st, body)
        # Post-switch: all 5 real CLI devices sync from the new Worker and keep chatting.
        def post_switch():
            base = r.worker_a["worker_url"]
            ev = r.cli_run("bob", base, "sync")
            bodies = [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"]
            assert "waiting-at-switch-alice-to-bob" in bodies, ev
            for name in DEVICES:
                r.cli_run(name, base, "sync")
            r.cli_run("bob", base, "send", r.chat_ab, "post-switch-bob-to-alice")
            ev = r.cli_run("alice", base, "sync")
            assert "post-switch-bob-to-alice" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
            r.cli_run("dave", base, "send", r.chat_cd, "post-switch-dave-to-carol")
            ev = r.cli_run("carol", base, "sync")
            assert "post-switch-dave-to-carol" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
            r.cli_run("alice", base, "send", r.chat_ea, "post-switch-alice-to-erin")
            ev = r.cli_run("erin", base, "sync")
            assert "post-switch-alice-to-erin" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
            # erin writes to bob (new DM after switch)
            [eb] = r.cli_run("erin", base, "dm", "bob")
            r.cli_run("erin", base, "send", eb["id"], "post-switch-erin-to-bob")
            ev = r.cli_run("bob", base, "sync")
            assert "post-switch-erin-to-bob" in [e.get("message", {}).get("body") for e in ev if e.get("event") == "message"], ev
            # photo after switch from bob to alice
            photo = r.tmp / "after.jpg"
            after_bytes = (b"\xff\xd8 AFTER-PHOTO " * 350) + b"\xff\xd9"
            photo.write_bytes(after_bytes)
            sent = r.cli_run("bob", base, "photo", r.chat_ab, str(photo), "after photo")
            assert sent and sent[0]["kind"] == "photo", sent
            ev = r.cli_run("alice", base, "sync")
            msg = next((e["message"] for e in ev if e.get("event") == "message" and e["message"].get("kind") == "photo"), None)
            assert msg, ev
            out = r.tmp / "got-after.jpg"
            r.cli_run("alice", base, "getphoto", msg["id"], str(out))
            assert out.read_bytes() == after_bytes
            # waiting invite survived the move
            waiting = r.cli_run("alice", base, "waiting", r.space_id)
            assert "frank" in str(waiting), waiting
            r.checks.append("all 5 real CLI devices synced and chatted after switch; waiting message/photo/invite survived")
        r.step("post-switch CLI chat and photo", post_switch)

        def wayback_and_refusal():
            out = r.tmp / "wayback"
            res = r.run_move(r.worker_a, state, "wayback", "--out", str(out))
            report = json.loads((out / "report.json").read_text())
            assert report["mls_post_switch_writes"], report
            assert report["old_server_mls_rollback_safe"] is False
            assert "epoch" in report["mls_rollback_reason"].lower() and "mls" in report["mls_rollback_reason"].lower()
            assert any(o["key"].startswith("blobs/") for o in report["objects"]), report["objects"]
            old_files = list((out / "old_server_rows").glob("*.ndjson"))
            assert old_files, "no old-server-shaped post-switch rows exported"
            okey = next(o["key"] for o in report["objects"] if o["key"].startswith("blobs/"))
            assert (out / "objects" / okey).exists()
            # No force; verify/finalize/load/copy refuse after finalize.
            for cmd in (["verify"], ["finalize"], ["load", "--mapping", str(r.mapping_path)], ["copy", "--phase", "final"]):
                rr = r.run_move(r.worker_a, state, *cmd, check=False)
                assert rr.returncode != 0 and "finalized" in rr.stderr, (cmd, rr.returncode, rr.stderr)
            r.checks.append("wayback exported post-switch rows/objects and stated MLS epoch impossibility; post-finalize move commands refused")
        r.step("wayback export + post-finalize refusals", wayback_and_refusal)
        print("\nREHEARSAL PASSED", flush=True)
        print("CHECKS:", json.dumps(r.checks, indent=2), flush=True)
        print("TIMINGS:", json.dumps(r.timings, indent=2), flush=True)
        summary = {"checks": r.checks, "timings": r.timings}
        (r.tmp / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
        return 0
    except Exception as e:
        print("\nREHEARSAL FAILED:", e, flush=True)
        import traceback
        traceback.print_exc()
        return 1
    finally:
        r.cleanup()


if __name__ == "__main__":
    sys.exit(main())
