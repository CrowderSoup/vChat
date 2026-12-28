#!/usr/bin/env python3
"""M14: vChat comes back from the backup alone, and what that means for people whose devices are further than the backup.

Real clients (vchat-cli) chat, the nightly job exports, the export is backed up (encrypted), people go on for a while, and then
the object and the bucket are lost. move/restore.py puts everything into a new, empty Worker. After that the same devices go on.
What port/RESTORE.md says about chats that are stuck or unsafe is checked here, also where it isn't nice.

    python3 worker/move/rehearse_restore.py      (about a minute; needs node_modules, a build and core/target/debug/vchat)
"""
import glob, json, os, shutil, sqlite3, subprocess, sys, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[2] / "vSuite-blood/common/backup"), str(HERE)]
import rehearse
from rehearse import CRON_KEY, LOAD_KEY, OPS_KEY, http_req
from export_postgres import spec_pairs, table_digest
import rehearsal

rehearse.CLI = Path(os.environ.get("VCHAT_CLI", HERE.parents[1] / "core/target/debug/vchat"))
PEOPLE = ["alice", "bob", "carol", "dave", "erin", "frank", "gina", "hal"]
# Not in the export, and why that's fine: port/RESTORE.md, "What isn't in the backup".
NOT_IN_EXPORT = {"sessions", "push_timers", "work_outbox", "release_uploads", "oauth_tokens", "job_state", "export_snapshots", "import_state", "expired_blobs",
                 "source_sequences", "meta", "typing_rate", "vsuite_receipts"}
failed = []


def ok(name, good, more=""):
    if good: print("PASS", name, flush=True)
    else: failed.append(name); print("FAIL", name, str(more)[:1800], flush=True)


r = rehearse.Rehearsal()


def load(worker, path, body, status=200):
    st, _, _, text = http_req("POST", f"{worker['worker_url']}/api/_load/{path}", body, {"x-load-key": LOAD_KEY})
    assert st == status, (path, st, text)
    return json.loads(text)


def step(worker, table, rows): return load(worker, "step", {"table": table, "after": "", "rows": rows, "source_rows": len(rows), "digest": table_digest(rows, spec_pairs(table))})
def cron(worker): return json.loads(http_req("POST", worker["worker_url"] + "/__cron")[3])
def account(i, name): return {"id": i, "username": name, "handle_fold": name, "first_name": name.title(), "last_name": "", "display_name": name.title(), "email": f"{name}@example.com", "password": "", "is_active": 1, "is_staff": 0, "is_superuser": 0, "date_joined": "2026-01-01T00:00:00+00:00", "last_login": None}


def sql(name, ask, *values):
    """Straight from the object's own file, past the app."""
    f = next(x for x in glob.glob(f"{r.tmp}/worker-{name}-state/do/**/*.sqlite", recursive=True) if "metadata" not in x)
    c = sqlite3.connect(f"file:{f}?mode=ro", uri=True, timeout=20)
    try: return c.execute(ask, values).fetchall()
    finally: c.close()


def everything(name):
    tables = [t for t, in sql(name, "SELECT name FROM sqlite_master WHERE type = 'table'") if not t.startswith(("_cf_", "sqlite_", "vsuite_", "live_", "export_snap")) and t not in NOT_IN_EXPORT]
    return {**{t: sorted(map(repr, sql(name, f'SELECT * FROM "{t}"'))) for t in tables}, "sequences": {n: s for n, s in sql(name, "SELECT name, seq FROM sqlite_sequence") if n in tables}}


def cli(who, *args):
    """(worked, answers, the reason when it didn't)"""
    env = {**os.environ, "VCHAT_SERVER": now["worker_url"], "VCHAT_TOKEN": r.cli_tokens[who]}
    p = subprocess.run([str(rehearse.CLI), "--state", str(r.tmp / "cli" / who), *args], env=env, capture_output=True, text=True, timeout=120)
    return p.returncode == 0, [json.loads(x) for x in p.stdout.split("\n") if x.strip()], p.stderr.strip()


def do(who, *args):
    worked, said, why = cli(who, *args)
    assert worked, (who, args, why)
    return said


def device(who, handle):
    """Signs in on a new device, as a person would."""
    _, r.ids[who] = r.create_device_via_ops(now, handle, who, who)
    do(who, "whoami"); do(who, "sync")


def got(who):
    """(texts, how many it couldn't read) of a sync"""
    said = do(who, "sync")
    return r.message_bodies(said), sum(e.get("event") == "undecryptable" for e in said)


def revoke(who):
    st, _, _, text = http_req("POST", now["worker_url"] + "/api/_ops", {"action": "revoke_device", "device_id": r.ids[who]}, {"x-ops-key": OPS_KEY})
    assert st == 200, text


def epoch(who, chat): return do(who, "epoch", chat)[0]["epoch"]


r.ids = {}
try:
    # --- an app that people use ---
    now = r.worker_a = r.start_harness("a")
    step(now, "accounts", [account(i, n) for i, n in enumerate(PEOPLE, 1)])
    step(now, "account_links", [{"issuer": "https://id.rehearsal", "sub": f"sub-{n}", "account_id": i} for i, n in enumerate(PEOPLE, 1)])
    step(now, "sequences", [{"name": n, "last_value": 8 if n == "users_user_id_seq" else 1, "is_called": int(n == "users_user_id_seq")} for n in
                            sorted(["devices_devicelogin_id_seq", "mls_delivery_id_seq", "mls_envelope_id_seq", "mls_groupmember_id_seq", "mls_keypackage_id_seq", "mls_waiting_id_seq", "push_notice_id_seq", "releases_downloadlink_id_seq", "releases_release_id_seq", "users_user_id_seq"])])
    load(now, "verify", {"finalize": True})
    device("old", "alice")                      # Alice's old phone
    device("alice", "alice"); do("old", "approve", r.ids["alice"]); do("alice", "sync")
    device("tablet", "alice"); do("alice", "sync"); do("alice", "approve", r.ids["tablet"]); do("tablet", "sync"); do("alice", "sync")
    for n in PEOPLE[1:7]: device(n, n)
    ab, cd, fg = do("alice", "dm", "bob")[0]["id"], do("carol", "dm", "dave")[0]["id"], do("frank", "dm", "gina")[0]["id"]
    for who, chat in (("alice", ab), ("carol", cd), ("frank", fg)): do(who, "send", chat, "hello")
    for n in PEOPLE[1:7] + ["tablet", "old", "alice"]: do(n, "sync")
    for n in ("tablet", "bob", "old"): do(n, "sync")  # Alice's sync let her other devices in
    assert epoch("tablet", ab) == epoch("alice", ab) == epoch("bob", ab)
    (r.tmp / "photo.jpg").write_bytes(b"\xff\xd8 PHOTO \xff\xd9" * 99)
    photo = do("alice", "photo", ab, str(r.tmp / "photo.jpg"), "a photo")[0]["id"]; do("bob", "sync")
    bearer = {"authorization": f"Bearer {r.cli_tokens['bob']}"}
    st = http_req("POST", now["worker_url"] + "/api/devices/current/push", {"fcm_token": "bobs-phone"}, bearer)[0]
    started = http_req("POST", now["worker_url"] + "/api/blobs", {"size": 1234}, bearer)
    do("alice", "send", ab, "waiting at the time of the export")
    ok("people chat, a phone has push, and one photo's upload never finished", st == 200 and started[0] in (200, 201), (st, started))
    never = "blobs/" + json.loads(started[3])["id"]

    # --- the night, and what happens after it ---
    night = cron(now); lost = everything("a"); T = int(time.time())
    os.environ["LOAD_KEY"] = LOAD_KEY
    R = rehearsal.Rehearsal(f"{r.tmp}/backup", "vchat", "vchat-files"); print("with the real age" if R.real_age else "with a stand-in for age")
    # B3: the unfinished photo upload leaves a blobs_blob row whose bytes never existed; the
    # nightly backup must fail loudly and name it, while still keeping the verified export and
    # every object it could fetch for the restore proof below.
    try:
        said = R.backup(now["s3_endpoint"], T + 3600)
    except RuntimeError as e:
        said = str(e)
    ok("B3: nightly backup fails naming the unfinished photo's missing object",
       never in said and "objects named by rows" in said and "missing 1 required objects" in said, said)
    ok("an encrypted backup of the night keeps the verified export and fetched objects",
       night["outcome"] == "ok" and (R.state / "vchat/index.json").exists() and sum(map(len, lost.values())) > 50, (night, said))
    ok("Bob reads what was waiting and answers", got("bob")[0] == ["waiting at the time of the export"] and do("bob", "send", ab, "an answer that is lost") and got("alice")[0] == ["an answer that is lost"])
    revoke("old"); do("alice", "sync"); do("bob", "sync")           # Alice sells her old phone
    do("alice", "update", ab); do("bob", "sync")                    # the tablet is in a drawer and sees none of it
    do("carol", "update", cd)                                       # Dave's phone is off
    do("frank", "update", fg)                                       # and so is Gina's
    made_after = do("frank", "dm", "erin")[0]["id"]; do("frank", "send", made_after, "hi Erin"); got("erin")
    device("gina's laptop", "gina")
    ahead = epoch("alice", ab)
    r.stop_harness(r.worker_a); shutil.rmtree(r.tmp / "worker-a-state"); shutil.rmtree(R.state)

    # --- everything is lost. A new, empty Worker ---
    now = r.worker_b = r.start_harness("b"); base = now["worker_url"]
    script = HERE / "restore.py"; target = f"worker={base},bucket=vchat-files"
    restore = lambda *more: R.restore(script, target, now["s3_endpoint"], *more)
    s3 = rehearsal.client(now["s3_endpoint"])
    cron(now)
    ok("the new app answers 503, and its nightly job leaves the bucket alone", http_req("GET", base + "/api/me")[0] == 503 and not list(s3.list_all("vchat-files")), list(s3.list_all("vchat-files")))
    x = restore(); ok("refused before anything is written while a file is missing that a row names", x.returncode == 1 and never in x.stderr and not everything("b")["accounts"], x.stderr)
    step(now, "accounts", [account(77, "somebody")]); before = everything("b")
    x = restore("--missing-ok", never); ok("refused for an object with one row, and nothing changes", x.returncode == 1 and "accounts has 1 rows" in x.stderr and everything("b") == before, x.stderr)
    load(now, "reset", {})
    rehearsal.put(rehearsal.client(now["s3_endpoint"]), "vchat-files", "blobs/x", b"x")
    x = restore("--missing-ok", never); ok("refused for a bucket with one object", x.returncode == 1 and "bucket vchat-files has objects" in x.stderr and not everything("b")["accounts"], x.stderr)
    r.stop_harness(r.worker_b); shutil.rmtree(r.tmp / "worker-b-state"); now = r.worker_b = r.start_harness("b"); base = now["worker_url"]; target = f"worker={base},bucket=vchat-files"
    t0 = time.time(); x = restore("--missing-ok", never); print(x.stdout + f"({time.time() - t0:.1f} s)")
    ok("restored from the off-site copy alone, nothing left on this computer", x.returncode == 0 and "RESTORED vchat" in x.stdout and not R.left_behind(), (x.stdout, x.stderr, R.left_behind()))
    back = everything("b")
    again = restore("--missing-ok", never); ok("a second time is refused", again.returncode == 1 and "has been open" in again.stderr and everything("b") == back, again.stderr)

    # --- the same, apart from the two things that devices need ---
    packages = {t: back.pop(t) for t in ["mls_keypackage"]}["mls_keypackage"]; had = lost.pop("mls_keypackage")
    jump = back["sequences"].pop("mls_envelope") - lost["sequences"].pop("mls_envelope")
    ok("every table has every row and every sequence its number: accounts, links, devices, push tokens, chats, members, waiting messages",
       back == lost and len(back) == 15, [(t, lost[t], back.get(t)) for t in lost if lost[t] != back.get(t)][:2] or sorted(back))
    ok("the envelope numbers go on far above what any device has seen, and only last-resort key packages are left",
       jump == 10**9 and packages and set(packages) < set(had) and sql("b", "SELECT MIN(last_resort) FROM mls_keypackage") == [(1,)], (jump, len(packages), len(had)))

    # --- signing in ---
    r.sign_in_antigen_account(now, "alice", "sub-alice", "alice@example.com", "Alice")
    ok("signing in finds the same account", sql("b", "SELECT COUNT(*) FROM accounts") == [(len(PEOPLE),)])
    ok("DANGER: a phone that was signed out after the backup is let in again", cli("old", "sync")[0])
    revoke("old"); ok("until the runbook's step signs it out once more", "401" in cli("old", "sync")[2] or "signed" in cli("old", "sync")[2].lower() or not cli("old", "sync")[0], cli("old", "sync"))
    x = cli("gina's laptop", "sync"); ok("a device made after the backup has to sign in again", not x[0], x)

    # --- a chat whose devices are further than the server ---
    ok("the server is behind Alice and Bob", sql("b", "SELECT epoch FROM mls_group WHERE id = ?", ab)[0][0] < ahead == epoch("bob", ab))
    do("alice", "sync"); sent = cli("alice", "send", ab, "are you still there?")
    ok("Bob gets a new message, once, and nothing that he had already", sent[0] and got("bob") == (["are you still there?"], 0), sent)
    ok("and Alice his answer", cli("bob", "send", ab, "yes")[0] and got("alice") == (["yes"], 0))
    ok("a photo from before the export is there", cli("bob", "getphoto", photo, str(r.tmp / "got.jpg"))[0] and (r.tmp / "got.jpg").read_bytes() == (r.tmp / "photo.jpg").read_bytes())
    ok("the signed-out phone isn't put back into the chat", epoch("alice", ab) == ahead, (epoch("alice", ab), ahead))
    raw = do("tablet", "sync"); tried = cli("tablet", "send", ab, "from the tablet")
    ok("STUCK: the tablet missed changes that are lost: it can't read the chat, and can't write in it", any(e.get("event") == "undecryptable" for e in raw) and not tried[0], (raw, tried))
    revoke("tablet"); device("tablet again", "alice"); do("alice", "sync"); do("alice", "approve", r.ids["tablet again"]); do("alice", "sync"); do("tablet again", "sync"); do("bob", "sync")
    ok("signing out and in on it, and letting it in, repairs that", cli("tablet again", "send", ab, "from the tablet")[0] and got("bob")[0] == ["from the tablet"])

    # --- the other person's only device is the one that is behind ---
    do("carol", "sync"); do("carol", "send", cd, "Dave?")
    ok("STUCK: Dave can't read Carol and can't answer", got("dave")[1] > 0 and not cli("dave", "send", cd, "yes?")[0])
    ok("Carol, who is ahead, can leave that chat and start it again", cli("carol", "leave", cd)[0])
    anew = do("carol", "dm", "dave")[0]["id"]; do("carol", "send", anew, "now?")
    ok("and there both can write", anew != cd and got("dave")[0] == ["now?"] and cli("dave", "send", anew, "now it works")[0] and got("carol")[0] == ["now it works"])
    # Gina, who is behind, changes something before Frank says a word.
    do("gina", "update", fg); do("frank", "sync")
    ok("SILENT: when the device that is behind changes the chat first, both can send, and neither can read the other",
       cli("frank", "send", fg, "to nobody")[0] and got("gina") == ([], 1) and cli("gina", "send", fg, "to nobody either")[0] and got("frank") == ([], 1), (epoch("frank", fg), epoch("gina", fg)))

    # --- a chat that was made after the backup ---
    ok("DEAD: a chat from after the backup can't be written in or left", not cli("erin", "send", made_after, "hello?")[0] and not cli("erin", "leave", made_after)[0] and do("erin", "dm", "frank")[0]["id"] == made_after)
    device("hal", "hal"); early = cli("hal", "dm", "erin"); do("erin", "sync")
    ok("nobody can start a chat with Erin until her device has been online again and made new key packages (no client accepts a last-resort one)", not early[0] and "UnsupportedExtension" in early[2], early)
    hello = do("hal", "dm", "erin")[0]["id"]; do("hal", "send", hello, "I'm new")
    ok("somebody new reaches Erin, whose used key package isn't given out again", got("erin")[0] == ["I'm new"])
    device("frank again", "frank"); fresh = do("frank again", "dm", "erin")[0]["id"]; do("frank again", "send", fresh, "from my new sign-in")
    ok("one of the two signs out and in, and starts the chat anew", got("erin")[0] == ["from my new sign-in"])
    ok("devices have made new key packages by themselves", sql("b", "SELECT COUNT(*) FROM mls_keypackage WHERE last_resort = 0 AND device_id = ?", r.ids["bob"])[0][0] >= 5)
    night = cron(now); keys = [k["key"] for k in rehearsal.client(now["s3_endpoint"]).list_all("vchat-files")]
    ok("and the restored app makes its own nightly export", night["outcome"] == "ok" and "exports/latest.json" in keys, (night, keys))
finally: r.cleanup()

if failed: print(f"\n{len(failed)} FAILED: {failed}"); sys.exit(1)
print("\nRESTORE REHEARSAL PASSED")
