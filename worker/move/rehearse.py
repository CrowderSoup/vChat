#!/usr/bin/env python3
"""End-to-end move/back rehearsal against local Postgres + MinIO + Worker Miniflare.

One command from this worktree (dependencies self-bootstrap through uv when needed):

    python3 worker/move/rehearse.py

Before starting Postgres/MinIO it finds or builds the real vchat CLI, locates
the old Django venv, checks docker/MinIO, node/miniflare and Postgres tools,
and prints exactly what is missing if anything is.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import signal
import sqlite3
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

def _bootstrap_deps():
    needed = []
    try:
        import boto3  # noqa: F401
    except ImportError:
        needed.append("boto3")
    try:
        import psycopg  # noqa: F401
    except ImportError:
        needed.append("psycopg")
    if not needed:
        return
    if os.environ.get("VCHAT_REHEARSAL_REEXEC") != "1" and shutil.which("uv"):
        os.environ["VCHAT_REHEARSAL_REEXEC"] = "1"
        cmd = ["uv", "run"]
        for dep in needed:
            cmd += ["--with", dep]
        cmd += ["python", str(Path(sys.argv[0]).resolve()), *sys.argv[1:]]  # also for rehearse_restore.py
        os.execvp("uv", cmd)
    print("rehearsal missing Python dependencies: " + ", ".join(needed) +
          "\nrun with: uv run --with psycopg --with boto3 python " + str(Path(__file__).resolve()), file=sys.stderr)
    raise SystemExit(2)

_bootstrap_deps()
import boto3
import psycopg
from botocore.config import Config

HERE = Path(__file__).resolve().parent
BLOOD_ROOT = HERE.parent.parent
WORKER = BLOOD_ROOT / "worker"
UNFINISHED = "11111111-2222-4333-8444-555555555555"
MOVE = WORKER / "move" / "move.py"
HARNESS = WORKER / "move" / "worker_harness.mjs"
SERVER = Path(os.environ.get("VCHAT_OLD_SERVER", str(BLOOD_ROOT.parent / "vChat" / "server"))).resolve()
VCHAT = SERVER.parent
SERVER_PY = SERVER / ".venv" / "bin" / "python"
CLI = None
PG_BIN_DIR = None

MINIO_USER = "minioadmin"
MINIO_PASS = "minioadmin123"
OLD_BUCKET = "vchat-old"
R2_BUCKET = "vchat-files"
LOAD_KEY = "move-load-key"
CRON_KEY = "move-cron-key"
OPS_KEY = "move-ops-key"
DEVICES = ["alice", "bob", "carol", "dave", "erin"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_req(method, url, body=None, headers=None, redirect=True, timeout=60):
    hdrs = {"user-agent": "vchat-move/1", **(headers or {})}
    data = None
    if body is not None:
        if isinstance(body, (bytes, bytearray)):
            data = bytes(body)
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = json.dumps(body, separators=(",", ":")).encode("utf-8")
            hdrs.setdefault("content-type", "application/json")
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    opener = urllib.request.build_opener() if redirect else urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.headers.get_all("Set-Cookie") or [], resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.headers.get_all("Set-Cookie") or [], e.read().decode("utf-8", "replace")


def cookie_value(set_cookies, name):
    for sc in set_cookies or []:
        first = sc.split(";", 1)[0]
        if first.startswith(name + "="):
            return first.split("=", 1)[1]
    return ""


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


def find_pg_tool(name):
    if os.environ.get("PG_BIN"):
        cand = Path(os.environ["PG_BIN"]) / name
        if cand.exists():
            return cand
    installed = sorted(Path.home().glob(f".local/share/mise/installs/postgres/*/bin/{name}"))
    if installed:
        return installed[-1]
    w = shutil.which(name)
    if w:
        return Path(w)
    return None


def preflight():
    global CLI, PG_BIN_DIR
    missing = []
    # Real vchat-cli: VCHAT_CLI, or find/build from a core checkout.
    cli_env = os.environ.get("VCHAT_CLI")
    if cli_env:
        cand = Path(cli_env)
        if cand.is_file() and os.access(cand, os.X_OK):
            CLI = cand
        else:
            missing.append(f"VCHAT_CLI={cli_env} is not an executable")
    else:
        core_candidates = []
        if os.environ.get("VCHAT_CORE"):
            core_candidates.append(Path(os.environ["VCHAT_CORE"]))
        core_candidates += [
            BLOOD_ROOT / "core", BLOOD_ROOT / "vChat" / "core",
            BLOOD_ROOT.parent / "vChat" / "core", BLOOD_ROOT.parent / "core",
            Path.cwd() / "core", Path.cwd().parent / "vChat" / "core",
        ]
        seen = set()
        core_roots = []
        for c in core_candidates:
            c = c.resolve()
            if c in seen:
                continue
            seen.add(c)
            if (c / "Cargo.toml").exists() and (c / "crates" / "vchat-cli").exists():
                core_roots.append(c)
        found = None
        for root in core_roots:
            exe = root / "target" / "debug" / "vchat"
            if exe.is_file() and os.access(exe, os.X_OK):
                found = exe
                break
        if not found and core_roots:
            cargo = shutil.which("cargo")
            if not cargo:
                missing.append("cargo (needed to build vchat-cli under " + str(core_roots[0]) + ") or set VCHAT_CLI")
            else:
                print(f"preflight: building real vchat CLI in {core_roots[0]} ...", flush=True)
                res = subprocess.run([cargo, "build", "-p", "vchat-cli"], cwd=str(core_roots[0]), capture_output=True, text=True)
                if res.returncode != 0:
                    missing.append(f"cargo build -p vchat-cli failed: {(res.stderr or res.stdout)[-800:]}")
                else:
                    exe = core_roots[0] / "target" / "debug" / "vchat"
                    if exe.is_file() and os.access(exe, os.X_OK):
                        found = exe
                    else:
                        missing.append(f"vchat CLI was built but not found at {exe}")
        if found:
            CLI = found
        elif not missing:
            missing.append("real vchat CLI: set VCHAT_CLI or VCHAT_CORE (no core/Cargo.toml with crates/vchat-cli found in this worktree or sibling checkouts)")

    # Old Django server + venv.
    if not SERVER_PY.is_file():
        missing.append(f"old Django venv python at {SERVER_PY} (set VCHAT_OLD_SERVER or run `uv sync` in {SERVER})")
    else:
        chk = subprocess.run([str(SERVER_PY), "-c", "import django, psycopg, boto3"], capture_output=True, text=True)
        if chk.returncode != 0:
            missing.append(f"old Django venv missing packages (django/psycopg/boto3): {chk.stderr.strip()[-300:]}")

    # Postgres tools.
    pg_names = ["initdb", "pg_ctl", "pg_isready", "createdb", "pg_dump"]
    pg_paths = {n: find_pg_tool(n) for n in pg_names}
    absent = [n for n, p in pg_paths.items() if p is None]
    if absent:
        missing.append("Postgres tools not found: " + ", ".join(absent) + " (install Postgres or set PG_BIN)")
    elif pg_paths["initdb"]:
        PG_BIN_DIR = pg_paths["initdb"].parent

    # Docker + MinIO image.
    if not shutil.which("docker"):
        missing.append("docker command not found (needed to run local MinIO)")
    else:
        img = subprocess.run(["docker", "image", "inspect", "quay.io/minio/minio:latest"], capture_output=True, text=True)
        if img.returncode != 0:
            missing.append("docker image quay.io/minio/minio:latest missing (run: docker pull quay.io/minio/minio:latest)")

    # Node + miniflare.
    if not shutil.which("node"):
        missing.append("node not found")
    elif not (WORKER / "node_modules" / "miniflare" / "package.json").exists():
        missing.append(f"worker/node_modules/miniflare missing (run: cd {WORKER} && npm ci)")

    if missing:
        print("rehearsal preflight failed before starting any service:", file=sys.stderr)
        for m in missing:
            print("  - " + m, file=sys.stderr)
        raise SystemExit(2)
    print(f"preflight ok: CLI={CLI}; old server={SERVER}; Postgres={PG_BIN_DIR}; docker MinIO image present; node miniflare present", flush=True)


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
        self.worker_c = None
        self.cli_tokens = {}
        self.extra_id = None
        self.temp_id = None
        self.newbie_token = None
        self.newbie_id = None
        self.post_after_bytes = None
        self.post_after_msg_id = None
        self.new_space = None
        self.post_epoch = None

    def step(self, name, fn):
        t0 = time.time()
        print(f"== {name}", flush=True)
        out = fn()
        dt = time.time() - t0
        self.timings[name] = round(dt, 2)
        print(f"   done in {dt:.2f}s", flush=True)
        return out

    def pg_bin(self, name):
        p = find_pg_tool(name)
        if not p:
            raise RuntimeError(f"Postgres tool {name} missing")
        return p

    def start_postgres(self):
        self.pg_port = free_port()
        self.pg_dir = self.tmp / "pg"
        sock = self.tmp / "pgsock"
        sock.mkdir(parents=True, exist_ok=True)
        data = self.pg_dir / "data"
        log = self.pg_dir / "postgres.log"
        self.pg_dir.mkdir(parents=True, exist_ok=True)
        run([str(self.pg_bin("initdb")), "-D", str(data), "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=en_US.UTF-8"])
        run([str(self.pg_bin("pg_ctl")), "-D", str(data), "-l", str(log), "-o", f"-p {self.pg_port} -k {sock} -c listen_addresses=127.0.0.1 -c timezone=UTC", "start"])
        self.pg_data = data
        self.db_url = f"postgres://postgres@127.0.0.1:{self.pg_port}/vchat"
        end = time.time() + 20
        while time.time() < end:
            res = run([str(self.pg_bin("pg_isready")), "-h", "127.0.0.1", "-p", str(self.pg_port), "-U", "postgres"], check=False)
            if res.returncode == 0:
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Postgres did not start")
        run([str(self.pg_bin("createdb")), "-h", "127.0.0.1", "-p", str(self.pg_port), "-U", "postgres", "vchat"])

    def start_minio(self):
        self.minio_port = free_port()
        name = f"vchat-move-minio-{os.getpid()}"
        run([
            "docker", "run", "-d", "--rm", "--name", name,
            "-p", f"127.0.0.1:{self.minio_port}:9000",
            "-e", f"MINIO_ROOT_USER={MINIO_USER}",
            "-e", f"MINIO_ROOT_PASSWORD={MINIO_PASS}",
            "quay.io/minio/minio:latest", "server", "/data",
        ])
        self.containers.append(name)
        wait_http(f"http://127.0.0.1:{self.minio_port}/minio/health/live", timeout=30)
        self.old_s3_endpoint = f"http://127.0.0.1:{self.minio_port}"
        s3_client(self.old_s3_endpoint, MINIO_USER, MINIO_PASS).create_bucket(Bucket=OLD_BUCKET)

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
    u = User.objects.create_user(username=name, first_name=name.title() + ("\u2028Line\u0085Two" if name == "carol" else ""), email=email)
    if name not in ("frank", "synthetic"):
        Device.objects.create(user=u, name=f"{name}-cli", platform="cli", token_hash=hash_secret(f"vct_rehearsal_{name}"))
print("seeded users/devices")
"""
        run([str(SERVER_PY), "manage.py", "shell"], env=env, cwd=str(SERVER), input_text=seed_users)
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
        log = (self.tmp / "django.log").open("a")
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
        return info

    def stop_harness(self, h):
        if not h:
            return
        proc = h.get("proc")
        if proc and proc.poll() is None:
            try: proc.stdin.close()
            except Exception: pass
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
        token = self.cli_tokens.get(name, f"vct_rehearsal_{name}")
        env = os.environ.copy()
        env.update({"VCHAT_SERVER": server, "VCHAT_TOKEN": token})
        res = run([str(CLI), "--state", str(state), *args], env=env, check=False, timeout=120)
        if ok and res.returncode != 0:
            raise RuntimeError(f"cli {name} {args} failed: {res.stderr}")
        lines = [json.loads(ln) for ln in res.stdout.split("\n") if ln.strip()]
        return lines

    @staticmethod
    def message_bodies(events):
        return [e.get("message", {}).get("body") for e in events if e.get("event") == "message"]

    def sign_in_antigen_account(self, worker, username, sub, email, name):
        base = worker["worker_url"]
        st, hdrs, cookies, body = http_req("GET", base + "/login/")
        assert st == 200, (st, body)
        csrf = cookie_value(cookies, "csrftoken")
        assert csrf
        form = urllib.parse.urlencode({"csrfmiddlewaretoken": csrf})
        st, hdrs, cookies, body = http_req(
            "POST", base + "/accounts/oidc/pocketid/login/?next=/", form,
            {"content-type": "application/x-www-form-urlencoded", "cookie": f"csrftoken={csrf}", "origin": base},
            redirect=False,
        )
        assert st == 302, (st, body)
        loc = urllib.parse.urlparse(hdrs.get("location", ""))
        qs = urllib.parse.parse_qs(loc.query)
        state = qs.get("state", [""])[0]
        nonce = qs.get("nonce", [""])[0]
        trip = cookie_value(cookies, "vchat_oidc_trip")
        assert state and nonce and trip, (loc, cookies)
        st, hdrs, _, body = http_req("POST", base + "/__oidc/claims", {
            "nonce": nonce, "sub": sub, "email": email, "email_verified": True,
            "name": name, "given_name": name, "preferred_username": username,
        })
        assert st == 200, (st, body)
        st, hdrs, cookies, body = http_req(
            "GET", base + f"/accounts/oidc/pocketid/login/callback/?code=code-1&state={urllib.parse.quote(state)}",
            None, {"cookie": f"vchat_oidc_trip={trip}"}, redirect=False,
        )
        assert st == 302 and hdrs.get("location") == "/", (st, hdrs, body)
        session = cookie_value(cookies, "sessionid")
        assert session, cookies

    def create_device_via_ops(self, worker, handle, name, state_name):
        base = worker["worker_url"]
        st, _, _, body = http_req("POST", base + "/api/login/start", {"name": name, "platform": "cli"})
        assert st == 200, (st, body)
        start = json.loads(body)
        st, _, _, body = http_req(
            "POST", base + "/api/_ops",
            {"action": "approve_login", "code": start["user_code"], "handle": handle},
            {"x-ops-key": OPS_KEY},
        )
        assert st == 200, (st, body)
        st, _, _, body = http_req("POST", base + "/api/login/poll", {"device_code": start["device_code"]})
        assert st == 200, (st, body)
        poll = json.loads(body)
        assert poll.get("status") == "approved" and poll.get("token"), poll
        self.cli_tokens[state_name] = poll["token"]
        return poll["token"], poll["device"]["id"]

    def seed_before_switch(self):
        base = self.django_base
        for name in DEVICES:
            self.cli_run(name, base, "whoami")
        [ab] = self.cli_run("alice", base, "dm", "bob")
        self.chat_ab = ab["id"]
        self.cli_run("alice", base, "send", self.chat_ab, "waiting-at-switch-alice-to-bob")
        [ab2] = self.cli_run("alice", base, "dm", "bob")
        assert ab2["id"] == self.chat_ab
        [cd] = self.cli_run("carol", base, "dm", "dave")
        self.chat_cd = cd["id"]
        self.cli_run("carol", base, "send", self.chat_cd, "pre-switch-carol-to-dave")
        ev = self.cli_run("dave", base, "sync")
        assert "pre-switch-carol-to-dave" in self.message_bodies(ev), ev
        self.cli_run("dave", base, "send", self.chat_cd, "pre-switch-dave-reply")
        ev = self.cli_run("carol", base, "sync")
        assert "pre-switch-dave-reply" in self.message_bodies(ev), ev
        [ea] = self.cli_run("erin", base, "dm", "alice")
        self.chat_ea = ea["id"]
        self.cli_run("erin", base, "send", self.chat_ea, "pre-switch-erin-to-alice")
        ev = self.cli_run("alice", base, "sync")
        assert "pre-switch-erin-to-alice" in self.message_bodies(ev), ev
        [space] = self.cli_run("alice", base, "space", "Rehearsal")
        self.space_id = space["id"]
        inv = self.cli_run("alice", base, "invite", self.space_id, "frank")
        assert inv and inv[0].get("added") is False, inv
        waiting = self.cli_run("alice", base, "waiting", self.space_id)
        assert "frank" in str(waiting), waiting
        photo = self.tmp / "before.jpg"
        self.pre_photo_bytes = (b"\xff\xd8 BEFORE-PHOTO " * 300) + b"\xff\xd9"
        photo.write_bytes(self.pre_photo_bytes)
        sent = self.cli_run("alice", base, "photo", self.chat_ea, str(photo), "before photo")
        assert sent and sent[0]["kind"] == "photo", sent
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
from apps.devices.models import Device
from apps.mls.models import Group, GroupMember, Envelope
from apps.blobs.models import Blob
from apps.blobs import storage
from apps.push.models import Notice
from apps.releases.models import Release, DownloadLink
User = get_user_model()
alice = User.objects.get(username="alice")
alice_dev = Device.objects.get(user=alice, name="alice-cli")
frank = User.objects.get(username="frank")
synth_dev = Device.objects.create(user=frank, name="synthetic", platform="cli", token_hash=hashlib.sha256(b"vct_rehearsal_synthetic").hexdigest())
gid = base64.b64encode(os.urandom(18)).decode()
g = Group.objects.create(id=gid, epoch=0, created_by=synth_dev)
GroupMember.objects.create(group=g, device=synth_dev)
existing = Envelope.objects.count()
need = max(0, int(os.environ.get("VCHAT_ENVELOPES", "20000")) - existing)
rows = [Envelope(recipient=synth_dev, group=g, kind="application", epoch=0, sender=synth_dev, data=os.urandom(96)) for _ in range(need)]
Envelope.objects.bulk_create(rows, batch_size=1000)
existing_blobs = Blob.objects.count()
for i in range(max(0, int(os.environ.get("VCHAT_PHOTOS", "300")) - existing_blobs)):
    bid = __import__("uuid").UUID(bytes=os.urandom(16))
    data = (f"synthetic-blob-{i:04d}-".encode() * 16)[:256]
    Blob.objects.create(id=bid, uploader=alice_dev, size=len(data))
    storage.put_file(f"blobs/{bid}", BytesIO(data), "application/octet-stream")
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
            # A phone that lost its connection halfway through a photo: Django has the row, the bucket never got the bytes.
            conn.execute("INSERT INTO blobs_blob (id, size, created_at, uploader_id) VALUES (%s, 4321, NOW(), %s)", (UNFINISHED, str(alice_id)))
            conn.execute("UPDATE users_user SET last_name = 'Changed' WHERE username = 'synthetic'")
            conn.commit()
        self.changed_key = key
        self.new_blob_id = new_id
        self.checks.append("made live changes before final copy (1 changed key, 1 new blob row/object)")

    def schema_guard(self):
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

    def private_exports(self, state):
        """M19: the old database in plain text only in a private folder, never left behind half-written."""
        def files(folder):
            return sorted(str(p.relative_to(folder)) for p in Path(folder).rglob("*") if p.is_file())
        def stopped(state, how, *args):
            """Start the tool, hold it halfway through reading the old database, then stop it."""
            admin = psycopg.connect(self.db_url, autocommit=True)
            lock = psycopg.connect(self.db_url)
            lock.execute("LOCK TABLE push_notice IN ACCESS EXCLUSIVE MODE")
            waiting = lambda: admin.execute("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = 'vchat'").fetchone()[0]
            proc = subprocess.Popen([sys.executable, str(MOVE), args[0], "--state", str(state), *args[1:]], env=self.move_env(self.worker_a, state),
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            try:
                end = time.time() + 60
                while not waiting() and proc.poll() is None and time.time() < end:
                    time.sleep(0.05)
                assert waiting() and proc.poll() is None, "the tool was not held halfway"
                if how == signal.SIGINT:
                    os.killpg(proc.pid, how)  # Ctrl-C reaches the whole group
                else:
                    proc.send_signal(how)
                time.sleep(0.5)
            finally:
                lock.rollback(); lock.close()
                proc.wait(timeout=60)
                time.sleep(0.5)  # a child that outlives a killed tool ends here
                admin.close()
        modes = {oct(p.stat().st_mode & 0o777) for p in [Path(state), *Path(state).rglob("*")]}
        assert modes <= {"0o700", "0o600"}, f"the move's folder is readable by others: {modes}"
        for how in (signal.SIGTERM, signal.SIGINT, signal.SIGKILL):
            half = self.tmp / f"half-{how.name}"
            stopped(half, how, "export")
            assert files(half) == [], f"export stopped by {how.name} left {files(half)[:5]}"
        self.checks.append("M19: the export folder is 0700; export stopped by kill, Ctrl-C and kill -9 leaves nothing")

    def private_way_back(self, state):
        """M19: the dump of the old database that `back` saves first."""
        import resource
        temp = self.tmp / "watched-temp"
        temp.mkdir()
        env = {**self.move_env(self.worker_a, state), "TMPDIR": str(temp)}
        res = subprocess.run([sys.executable, str(MOVE), "back", "--state", str(state), "--missing-ok", f"blobs/{UNFINISHED}"], env=env, capture_output=True, text=True, timeout=120,
                             preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_FSIZE, (200_000, 200_000)))
        assert res.returncode != 0, res.stdout
        left = [p for p in (Path(state) / "backups").glob("*") ] + list(temp.iterdir()) + [p for g in ("copy-*", "back-*") for p in Path(state).glob(g)]
        assert left == [], f"a dump that failed halfway was left behind: {left}"
        self.checks.append("M19: a failed dump during back leaves nothing")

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
            "PG_BIN": str(PG_BIN_DIR),
        })
        return env

    def run_move(self, worker, state, *args, check=True, timeout=300, plain=False):
        confirmed = ("--missing-ok", f"blobs/{UNFINISHED}") if args[0] in ("verify", "finalize", "back") and not plain else ()
        cmd = [sys.executable, str(MOVE), args[0], "--state", str(state), *args[1:], *confirmed]
        return run(cmd, env=self.move_env(worker, state), check=check, timeout=timeout)

    def export_now(self, state):
        """The runbook's command; the harness has no clock of its own, so the minute timer is rung here."""
        import threading
        ring = threading.Timer(5, lambda: http_req("POST", self.worker_a["worker_url"] + "/__cron", b"", {"x-cron": "* * * * *"}))
        ring.start()
        res = run([sys.executable, str(MOVE.with_name("export_now.py")), "--url", self.worker_a["worker_url"], "--bucket", R2_BUCKET], env=self.move_env(self.worker_a, state), check=False)
        ring.join()
        assert res.returncode == 0 and "export ok: vchat run=" in res.stdout, (res.stdout, res.stderr)
        self.checks.append("an export made right after opening passes check_export.py")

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
        return run(cmd, env=env, timeout=300)

    def verify_http_closed(self, worker, error="loading"):
        st, hdrs, _, body = http_req("GET", worker["worker_url"] + "/api/me")
        assert st == 503, (st, body)
        assert hdrs.get("retry-after") == "60", hdrs
        return st

    def cleanup(self):
        self.stop_harness(getattr(self, "worker_a", None))
        self.stop_harness(getattr(self, "worker_b", None))
        self.stop_harness(getattr(self, "worker_c", None))
        self.stop_django()
        for name in self.containers:
            subprocess.run(["docker", "rm", "-f", "-v", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if getattr(self, "pg_data", None) and self.pg_data.exists():
            subprocess.run([str(self.pg_bin("pg_ctl")), "-D", str(self.pg_data), "-m", "fast", "stop"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not os.environ.get("MOVE_KEEP_TMP"):
            shutil.rmtree(self.tmp, ignore_errors=True)
        else:
            print("kept tmp:", self.tmp)

    def post_switch_changes(self, state):
        base = self.worker_a["worker_url"]
        ev = self.cli_run("bob", base, "sync")
        assert "waiting-at-switch-alice-to-bob" in self.message_bodies(ev), ev
        for name in DEVICES:
            self.cli_run(name, base, "sync")
        # Existing chats both ways.
        self.cli_run("bob", base, "send", self.chat_ab, "post-switch-bob-to-alice")
        assert "post-switch-bob-to-alice" in self.message_bodies(self.cli_run("alice", base, "sync"))
        self.cli_run("dave", base, "send", self.chat_cd, "post-switch-dave-to-carol")
        assert "post-switch-dave-to-carol" in self.message_bodies(self.cli_run("carol", base, "sync"))
        self.cli_run("alice", base, "send", self.chat_ea, "post-switch-alice-to-erin")
        assert "post-switch-alice-to-erin" in self.message_bodies(self.cli_run("erin", base, "sync"))
        # New group + member added and removed.
        [space] = self.cli_run("alice", base, "space", "After Move")
        self.new_space = space["id"]
        inv = self.cli_run("alice", base, "invite", self.new_space, "bob")
        assert inv and inv[0].get("added") is True, inv
        self.cli_run("bob", base, "sync")
        self.cli_run("bob", base, "leave", self.new_space)
        self.cli_run("alice", base, "sync")
        inv2 = self.cli_run("alice", base, "invite", self.new_space, "carol")
        assert inv2 and inv2[0].get("added") is True, inv2
        self.cli_run("carol", base, "sync")
        members = self.cli_run("alice", base, "members", self.new_space)
        assert "carol" in str(members) and "bob" not in str(members), members
        # Key update.
        upd = self.cli_run("alice", base, "update", self.chat_ab)
        self.post_epoch = upd[0]["epoch"]
        self.cli_run("bob", base, "sync")
        # Antigen sign-up after the move (old server cannot web-sign them in; back must list).
        self.sign_in_antigen_account(self.worker_a, "newbie", "sub-newbie", "newbie@example.com", "Newbie")
        # M7: an existing person signs in with another name at Antigen.
        self.sign_in_antigen_account(self.worker_a, "alice", "rehearsal-sub-alice", "alice@example.com", "Alicia")
        self.newbie_token, self.newbie_id = self.create_device_via_ops(self.worker_a, "newbie", "Newbie CLI", "newbie")
        self.cli_run("newbie", base, "whoami")
        # New device for alice; approve it through the real CLI flow; spend key packages.
        self.extra_token, self.extra_id = self.create_device_via_ops(self.worker_a, "alice", "Extra CLI", "extra")
        self.cli_run("extra", base, "whoami")
        self.cli_run("alice", base, "approve", self.extra_id)
        self.cli_run("extra", base, "sync")
        self.cli_run("extra", base, "send", self.chat_ab, "post-switch-extra-to-alice")
        assert "post-switch-extra-to-alice" in self.message_bodies(self.cli_run("alice", base, "sync"))
        # Another new device, then revoked; it must stay revoked after back.
        _, self.temp_id = self.create_device_via_ops(self.worker_a, "alice", "Temp CLI", "temp")
        self.cli_run("temp", base, "whoami")
        self.cli_run("alice", base, "approve", self.temp_id)
        self.cli_run("temp", base, "sync")
        st, _, _, body = http_req("POST", base + "/api/_ops", {"action": "revoke_device", "device_id": self.temp_id}, {"x-ops-key": OPS_KEY})
        assert st == 200, (st, body)
        bad = self.cli_run("temp", base, "sync", ok=False)
        assert bad is not None
        # Photo after the move (new blob object + row).
        photo = self.tmp / "after.jpg"
        self.post_after_bytes = (b"\xff\xd8 AFTER-PHOTO " * 350) + b"\xff\xd9"
        photo.write_bytes(self.post_after_bytes)
        sent = self.cli_run("bob", base, "photo", self.chat_ab, str(photo), "after photo")
        assert sent and sent[0]["kind"] == "photo", sent
        ev = self.cli_run("alice", base, "sync")
        msg = next((e["message"] for e in ev if e.get("event") == "message" and e["message"].get("kind") == "photo"), None)
        assert msg, ev
        self.post_after_msg_id = msg["id"]
        out = self.tmp / "got-after.jpg"
        self.cli_run("alice", base, "getphoto", msg["id"], str(out))
        assert out.read_bytes() == self.post_after_bytes
        # Message waiting for offline dave at close/back time.
        self.cli_run("carol", base, "send", self.chat_cd, "waiting-after-move-carol-to-dave")
        # Erin/bob new DM after move.
        [eb] = self.cli_run("erin", base, "dm", "bob")
        self.cli_run("erin", base, "send", eb["id"], "post-switch-erin-to-bob")
        assert "post-switch-erin-to-bob" in self.message_bodies(self.cli_run("bob", base, "sync"))
        waiting = self.cli_run("alice", base, "waiting", self.space_id)
        assert "frank" in str(waiting), waiting
        # After all group-affecting changes, alice and bob agree on the final old/new epoch.
        self.cli_run("alice", base, "sync")
        self.cli_run("bob", base, "sync")
        ea = self.cli_run("alice", base, "epoch", self.chat_ab)[0]["epoch"]
        eb = self.cli_run("bob", base, "epoch", self.chat_ab)[0]["epoch"]
        assert ea == eb and ea > self.post_epoch, (self.post_epoch, ea, eb)
        self.final_chat_epoch = ea
        self.checks.append("post-switch changes made: new group, add/remove member, key update, Antigen signup, new/revoked devices, photo, waiting message, spent key package")

    def leave_stale_name(self):
        """M7: before its fix a sign-in with another name changed first_name only. The app can't make such an account
        any more, so it is put into the stopped object's own database, as the unfixed app would have left it.
        And now and then a row is made on a whole second (trial of 2026-12-28), which can't be waited for."""
        self.stop_harness(self.worker_a)
        found = []
        for f in (self.tmp / "worker-a-state").rglob("*.sqlite"):
            with sqlite3.connect(f) as db:
                if db.execute("SELECT 1 FROM sqlite_master WHERE name = 'mls_envelope'").fetchone():
                    whole = "substr({0}, 1, 19) || '.000000+00:00'"
                    assert db.execute(f"UPDATE accounts SET date_joined = {whole.format('date_joined')} WHERE username = 'newbie'").rowcount == 1
                    assert db.execute(f"UPDATE mls_envelope SET created_at = {whole.format('created_at')} WHERE id = (SELECT max(id) FROM mls_envelope)").rowcount == 1
                    found.append(db.execute("UPDATE accounts SET first_name = 'Erinna' WHERE username = 'erin' AND display_name = first_name").rowcount)
        assert found == [1], found
        self.worker_a = self.start_harness("a")

    def back_dry_and_back(self, state):
        old_s3 = s3_client(self.old_s3_endpoint, MINIO_USER, MINIO_PASS)
        before_keys = sorted(o["Key"] for o in old_s3.list_objects_v2(Bucket=OLD_BUCKET).get("Contents", []))
        with psycopg.connect(self.db_url) as conn:
            before_counts = conn.execute("SELECT (SELECT count(*) FROM mls_envelope), (SELECT count(*) FROM users_user), (SELECT count(*) FROM mls_group)").fetchone()
        self.run_move(self.worker_a, state, "close")
        # M13: closing doesn't make the app a started load again; by the tool and by the route itself.
        res = self.run_move(self.worker_a, state, "reset", check=False)
        assert res.returncode != 0 and "finalized" in res.stderr, (res.returncode, res.stderr)
        st, _, _, body = http_req("POST", self.worker_a["worker_url"] + "/api/_load/reset", {}, {"x-load-key": LOAD_KEY})
        assert st == 503 and "closed" in body, (st, body)
        self.checks.append("M13: reset is refused after close, by the tool and by the object")
        orphan_key = "blobs/orphan-after-close"
        new_s3 = s3_client(self.worker_a["s3_endpoint"], "move-r2-key", "move-r2-secret")
        new_s3.put_object(Bucket=R2_BUCKET, Key=orphan_key, Body=b"orphan after close")
        res = self.run_move(self.worker_a, state, "back", check=False, plain=True)
        assert res.returncode != 0 and f"--missing-ok blobs/{UNFINISHED}" in res.stderr and not list((state / "backups").glob("*.dump")), res.stderr[-1200:]
        self.checks.append("the way back names it too, before it writes anything")
        dry = self.run_move(self.worker_a, state, "back", "--dry-run")
        dry_report = json.loads((Path(state) / "back_dry_run.json").read_text())
        assert dry_report["dry_run"] is True
        assert orphan_key not in dry_report["objects_to_copy"], "back must follow DB rows, not an R2 listing"
        assert any(a["username"] == "newbie" for a in dry_report["accounts"]["added_accounts"]), dry_report["accounts"]
        assert dry_report["objects_to_copy_count"] >= 1, dry_report
        assert dry_report["objects_already_present_same_size"] >= 300, dry_report
        after_dry_keys = sorted(o["Key"] for o in old_s3.list_objects_v2(Bucket=OLD_BUCKET).get("Contents", []))
        assert after_dry_keys == before_keys
        with psycopg.connect(self.db_url) as conn:
            after_dry_counts = conn.execute("SELECT (SELECT count(*) FROM mls_envelope), (SELECT count(*) FROM users_user), (SELECT count(*) FROM mls_group)").fetchone()
        assert after_dry_counts == before_counts
        self.checks.append("back dry-run changed no old DB rows or Spaces keys; listed newbie as post-move account")
        self.private_way_back(state)
        self.run_move(self.worker_a, state, "back")
        modes = {oct(p.stat().st_mode & 0o777) for p in (Path(state) / "backups").rglob("*")}
        assert modes == {"0o600"}, modes
        report = json.loads((Path(state) / "back.json").read_text())
        assert Path(report["dump"]).exists() and Path(report["dump"]).stat().st_size > 0
        assert any(a["username"] == "newbie" for a in report["accounts"]["added_accounts"]), report["accounts"]
        assert report["old_bucket_keys_preserved"] == len(before_keys)
        assert len(report["tables"]) == 13 and len(report["sequences"]) >= 10
        assert report["object_count_verified_both_ways"] >= 301
        assert any(k["key"].startswith("blobs/") for k in report["objects"]["copied"])
        # Spot-check materialized old DB state.
        with psycopg.connect(self.db_url) as conn:
            newbie = conn.execute("SELECT id FROM users_user WHERE username='newbie'").fetchone()
            assert newbie is not None
            names = dict(conn.execute("SELECT username, first_name FROM users_user WHERE username IN ('alice', 'carol', 'erin')").fetchall())
            assert names == {"alice": "Alicia", "erin": "Erinna", "carol": "Carol\u2028Line\u0085Two"}, names
            temp_rev = conn.execute("SELECT revoked_at FROM devices_device WHERE id=%s", (self.temp_id,)).fetchone()
            assert temp_rev and temp_rev[0] is not None
            extra_rev = conn.execute("SELECT revoked_at FROM devices_device WHERE id=%s", (self.extra_id,)).fetchone()
            assert extra_rev and extra_rev[0] is None
            spent = conn.execute("SELECT count(*) FROM mls_keypackage WHERE device_id=%s AND last_resort=false", (self.extra_id,)).fetchone()[0]
            assert spent < 20, f"expected spent one-time key packages for extra device, got {spent}"
            group_epoch = conn.execute("SELECT epoch FROM mls_group WHERE id=(SELECT group_id FROM mls_groupmember WHERE device_id=%s LIMIT 1)", (self.extra_id,)).fetchone()
            assert group_epoch is not None
        self.after_back_old_keys = [o["Key"] for o in old_s3.list_objects_v2(Bucket=OLD_BUCKET).get("Contents", [])]
        for k in before_keys:
            assert k in self.after_back_old_keys
        assert orphan_key not in self.after_back_old_keys, "unreferenced R2 object written after close must not be copied back"
        self.dump_path = report["dump"]
        self.checks.append("back saved pg_dump, replaced old tables in one transaction, raised sequences, copied new blobs without deleting old keys, verified both ways")

    def chat_after_back(self):
        self.start_django()
        base = self.django_base
        # Waiting message delivered exactly once on the old server.
        ev = self.cli_run("dave", base, "sync")
        assert self.message_bodies(ev).count("waiting-after-move-carol-to-dave") == 1, ev
        ev2 = self.cli_run("dave", base, "sync")
        assert "waiting-after-move-carol-to-dave" not in self.message_bodies(ev2), ev2
        for name in DEVICES + ["extra", "newbie"]:
            self.cli_run(name, base, "sync")
        # Post-switch changes survived and old server serves them.
        ev = self.cli_run("alice", base, "sync")
        assert self.cli_run("alice", base, "epoch", self.chat_ab)[0]["epoch"] == self.final_chat_epoch
        assert self.cli_run("bob", base, "epoch", self.chat_ab)[0]["epoch"] == self.final_chat_epoch
        members = self.cli_run("alice", base, "members", self.new_space)
        assert "carol" in str(members) and "bob" not in str(members), members
        out = self.tmp / "got-after-back.jpg"
        self.cli_run("alice", base, "getphoto", self.post_after_msg_id, str(out))
        assert out.read_bytes() == self.post_after_bytes
        # All five original devices still chat both ways on old Django, no duplicates.
        convs = [
            ("alice", "bob", self.chat_ab, "back-alice-to-bob", "back-bob-to-alice"),
            ("carol", "dave", self.chat_cd, "back-carol-to-dave", "back-dave-to-carol"),
            ("erin", "alice", self.chat_ea, "back-erin-to-alice", "back-alice-to-erin"),
        ]
        for first, second, chat, m1, m2 in convs:
            self.cli_run(first, base, "send", chat, m1)
            ev = self.cli_run(second, base, "sync")
            assert self.message_bodies(ev).count(m1) == 1, (first, second, ev)
            ev_again = self.cli_run(second, base, "sync")
            assert m1 not in self.message_bodies(ev_again), ev_again
            self.cli_run(second, base, "send", chat, m2)
            ev = self.cli_run(first, base, "sync")
            assert self.message_bodies(ev).count(m2) == 1, (first, second, ev)
            assert m2 not in self.message_bodies(self.cli_run(first, base, "sync"))
        # New active device chats after back.
        self.cli_run("extra", base, "send", self.chat_ab, "back-extra-to-alice")
        assert self.message_bodies(self.cli_run("alice", base, "sync")).count("back-extra-to-alice") == 1
        self.cli_run("alice", base, "send", self.chat_ab, "back-alice-to-extra")
        assert self.message_bodies(self.cli_run("extra", base, "sync")).count("back-alice-to-extra") == 1
        # New Antigen account's device token works on old server; old web login cannot link them (listed).
        [na] = self.cli_run("newbie", base, "dm", "alice")
        self.chat_newbie_alice = na["id"]
        self.cli_run("newbie", base, "send", na["id"], "back-newbie-to-alice")
        assert self.message_bodies(self.cli_run("alice", base, "sync")).count("back-newbie-to-alice") == 1
        self.cli_run("alice", base, "send", na["id"], "back-alice-to-newbie")
        assert self.message_bodies(self.cli_run("newbie", base, "sync")).count("back-alice-to-newbie") == 1
        # Revoked device stays revoked.
        self.cli_run("temp", base, "sync", ok=False)
        self.checks.append("after back, old Django: all 5 original devices + new extra + newbie device chat both ways, waiting message exactly once, photo/key update/membership/revoke preserved, revoked device refused")

    def reopen_after_back(self, state):
        self.run_move(self.worker_a, state, "reopen")
        st, _, _, body = http_req("GET", self.worker_a["worker_url"] + "/api/me")
        assert st != 503, (st, body)
        status_code, _, _, status_body = http_req("POST", self.worker_a["worker_url"] + "/api/_load/status", body=None, headers={"x-load-key": LOAD_KEY, "content-type": "application/json"})
        assert status_code == 200 and json.loads(status_body).get("closed") is False, (status_code, status_body)
        self.checks.append("reopen after back cleared the closed flag inside the object and public routes no longer answer 503")

    def second_forward_and_chat(self):
        # Rebuild mapping for every account now in old Postgres (including post-move newbie).
        with psycopg.connect(self.db_url) as conn:
            rows = conn.execute("SELECT id, username FROM users_user ORDER BY id").fetchall()
        links = []
        for uid, username in rows:
            sub = "sub-newbie" if username == "newbie" else f"rehearsal-sub-{username}"
            links.append({"account_id": uid, "sub": sub, "issuer": "https://id.crowder.cloud"})
        mapping2 = self.tmp / "mapping2.json"
        mapping2.write_text(json.dumps({"issuer": "https://id.crowder.cloud", "links": links}, indent=2) + "\n")
        state_c = self.tmp / "state-c"
        self.worker_c = self.start_harness("c")
        self.run_move(self.worker_c, state_c, "copy", "--phase", "live")
        self.stop_django()
        self.run_move(self.worker_c, state_c, "export")
        self.run_move(self.worker_c, state_c, "copy", "--phase", "final")
        self.run_move(self.worker_c, state_c, "load", "--mapping", str(mapping2))
        self.run_move(self.worker_c, state_c, "verify")
        self.run_move(self.worker_c, state_c, "finalize")
        base = self.worker_c["worker_url"]
        for name in DEVICES + ["extra", "newbie"]:
            self.cli_run(name, base, "sync")
        self.cli_run("alice", base, "send", self.chat_ab, "second-move-alice-to-bob")
        assert self.message_bodies(self.cli_run("bob", base, "sync")).count("second-move-alice-to-bob") == 1
        self.cli_run("bob", base, "send", self.chat_ab, "second-move-bob-to-alice")
        assert self.message_bodies(self.cli_run("alice", base, "sync")).count("second-move-bob-to-alice") == 1
        self.cli_run("extra", base, "send", self.chat_ab, "second-move-extra-to-alice")
        assert self.message_bodies(self.cli_run("alice", base, "sync")).count("second-move-extra-to-alice") == 1
        self.cli_run("newbie", base, "send", self.chat_newbie_alice, "second-move-newbie-to-alice")
        assert self.message_bodies(self.cli_run("alice", base, "sync")).count("second-move-newbie-to-alice") == 1
        self.cli_run("alice", base, "send", self.chat_ea, "second-move-alice-to-erin")
        assert self.message_bodies(self.cli_run("erin", base, "sync")).count("second-move-alice-to-erin") == 1
        self.cli_run("temp", base, "sync", ok=False)
        # No force: forward commands refuse on the finalized new object.
        for cmd in (["reset"], ["verify"], ["finalize"], ["load", "--mapping", str(mapping2)], ["copy", "--phase", "final"]):
            rr = self.run_move(self.worker_c, state_c, *cmd, check=False)
            assert rr.returncode != 0 and "finalized" in rr.stderr, (cmd, rr.returncode, rr.stderr)
        self.checks.append("second forward move verified/finalized and all active devices (5 + extra + newbie) chatted again; revoked device still refused")


def main():
    preflight()
    r = Rehearsal()
    try:
        r.step("start local Postgres + MinIO + Django", lambda: (r.start_postgres(), r.start_minio(), r.django_setup()))
        r.step("start old Django and real CLI pre-switch chat", lambda: (r.start_django(), r.seed_before_switch()))
        r.step("seed 20k envelopes, 300 blobs, release, notice, waiting", r.seed_volume)
        r.step("start new Worker A (closed until finalize)", lambda: setattr(r, "worker_a", r.start_harness("a")))
        state = r.tmp / "state-a"
        r.step("move export (live)", lambda: r.run_move(r.worker_a, state, "export"))
        r.step("exports are private and never left behind", lambda: r.private_exports(state))
        http_req("GET", r.worker_a["worker_url"] + "/__s3")
        r.step("move copy --phase live", lambda: r.run_move(r.worker_a, state, "copy", "--phase", "live"))
        most = int(http_req("GET", r.worker_a["worker_url"] + "/__s3")[3])
        assert most >= 4, f"files are copied one after another (at most {most} at a time)"
        r.checks.append(f"up to {most} files are copied at a time")
        r.step("move load of the live export (given up later)", lambda: r.run_move(r.worker_a, state, "load", "--mapping", str(r.mapping_path)))
        r.step("live source changes", r.live_mutation)
        r.step("freeze old server (stop Django)", r.stop_django)
        r.step("export schema guard (unexpected missing column/table refused)", r.schema_guard)
        r.step("move export (final)", lambda: r.run_move(r.worker_a, state, "export"))
        r.step("move copy --phase final", lambda: r.run_move(r.worker_a, state, "copy", "--phase", "final"))
        inv = json.loads((state / "bucket.json").read_text())
        changed_phase = [k for k, v in inv["objects"].items() if v.get("phase") == "final"]
        assert set(changed_phase) == {r.changed_key, f"blobs/{r.new_blob_id}"}, changed_phase
        assert len(inv["objects"]) >= 301, len(inv["objects"])
        r.checks.append(f"final copy only changed {len(changed_phase)} objects, skipped {len(inv['objects']) - len(changed_phase)}")
        res = r.run_move(r.worker_a, state, "load", "--mapping", str(r.mapping_path), check=False)
        assert res.returncode != 0 and "differs" in res.stderr, res.stderr[-600:]
        r.step("move reset (a newer export replaces a started load)", lambda: r.run_move(r.worker_a, state, "reset"))
        assert not (state / "load_progress.json").exists()
        r.checks.append("a newer export is refused over a started load until reset gives that load up")
        r.step("move load (interrupt + resume)", lambda: r.run_load_with_interrupt(r.worker_a, state))
        r.step("public app is still closed before finalize", lambda: r.verify_http_closed(r.worker_a))
        r.step("move verify (old DB+bucket vs new)", lambda: r.run_move(r.worker_a, state, "verify"))
        r.checks.append("verify passed before finalize against live old DB and both buckets")

        state_b = r.tmp / "state-b"
        r.step("start new Worker B for tamper refusal tests", lambda: setattr(r, "worker_b", r.start_harness("b")))
        shutil.copytree(state / "export", state_b / "export")
        shutil.copyfile(r.mapping_path, state_b / "mapping.json")
        env_lines = (state_b / "export" / "mls_envelope.ndjson").read_text().rstrip("\n").split("\n")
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
        res = r.run_move(r.worker_b, state_b, "finalize", check=False); r.verify_http_closed(r.worker_b)
        assert res.returncode != 0 and ("mls_envelope" in res.stderr and "!=" in res.stderr), res.stderr[-1200:]
        r.checks.append("omitted row refused by finalize alone, and the app stays closed (old DB digest differed)")
        req_body = json.dumps({
            "table": "mls_envelope", "after": "", "rows": [omitted],
            "source_rows": real_meta["rows"], "digest": real_meta["sha256"],
        }).encode()
        req = urllib.request.Request(
            r.worker_b["worker_url"] + "/api/_load/step", data=req_body, method="POST",
            headers={"content-type": "application/json", "x-load-key": LOAD_KEY, "user-agent": "vchat-move/1"},
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            assert resp.status == 200, resp.status
        r.run_move(r.worker_b, state_b, "verify")
        new_b = s3_client(r.worker_b["s3_endpoint"], "move-r2-key", "move-r2-secret")
        old_s3 = s3_client(r.old_s3_endpoint, MINIO_USER, MINIO_PASS)
        with psycopg.connect(r.db_url) as conn:
            blob = conn.execute("SELECT id, size FROM blobs_blob ORDER BY id LIMIT 1 OFFSET 5").fetchone()
        target_key = f"blobs/{blob[0]}"
        orig_bytes = old_s3.get_object(Bucket=OLD_BUCKET, Key=target_key)["Body"].read()
        new_b.delete_object(Bucket=R2_BUCKET, Key=target_key)
        res = r.run_move(r.worker_b, state_b, "finalize", check=False); r.verify_http_closed(r.worker_b)
        assert res.returncode != 0 and target_key in (res.stderr + res.stdout), res.stderr[-1200:]
        r.checks.append("omitted blob refused by finalize alone, and the app stays closed")
        new_b.put_object(Bucket=R2_BUCKET, Key=target_key, Body=orig_bytes)
        r.run_move(r.worker_b, state_b, "verify")
        bad_bytes = bytearray(orig_bytes)
        bad_bytes[0] ^= 0xFF
        new_b.put_object(Bucket=R2_BUCKET, Key=target_key, Body=bytes(bad_bytes))
        res = r.run_move(r.worker_b, state_b, "finalize", check=False); r.verify_http_closed(r.worker_b)
        assert res.returncode != 0 and target_key in (res.stderr + res.stdout), res.stderr[-1200:]
        r.checks.append("changed byte refused by finalize alone, and the app stays closed (old vs new bucket checksum)")
        new_b.put_object(Bucket=R2_BUCKET, Key=target_key, Body=orig_bytes)
        r.run_move(r.worker_b, state_b, "verify")
        r.stop_harness(r.worker_b)
        r.worker_b = None

        res = r.run_move(r.worker_a, state, "finalize", check=False, plain=True); r.verify_http_closed(r.worker_a)
        assert res.returncode != 0 and f"--missing-ok blobs/{UNFINISHED}" in res.stderr, res.stderr[-1200:]
        r.checks.append("a photo whose upload never finished is named, and the app opens only once it is confirmed")
        r.step("move finalize (full verification itself)", lambda: r.run_move(r.worker_a, state, "finalize"))
        r.checks.append("finalize passed full verification and opened the app")
        closed = {k: r.timings[k] for k in ("move export (final)", "move copy --phase final", "move load (interrupt + resume)", "move finalize (full verification itself)")}
        print(f"CLOSED {sum(closed.values()):.1f} s: {closed}", flush=True)
        st, _, _, body = http_req("GET", r.worker_a["worker_url"] + "/api/me")
        assert st == 401, (st, body)
        r.step("the nightly export right after opening", lambda: r.export_now(state))
        r.step("post-switch changes (all kinds) on new app", lambda: r.post_switch_changes(state))
        r.step("an account whose name the unfixed app left half-changed", r.leave_stale_name)
        r.step("close, back dry-run, pg_dump, back transaction, Spaces copy, both-way verify", lambda: r.back_dry_and_back(state))
        r.step("chat after back on real old Django", r.chat_after_back)
        r.step("reopen new app after back with its state", lambda: r.reopen_after_back(state))
        r.step("second forward move and chat again", r.second_forward_and_chat)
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
