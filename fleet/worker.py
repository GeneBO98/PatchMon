"""Single-instance Community Edition fleet controller. Install on the Compose host."""

import base64, datetime as dt, fcntl, json, os, pathlib, subprocess, sys, time
import urllib.request as http

ROOT = pathlib.Path("/etc/patchmon-fleet")
STATE = pathlib.Path("/var/lib/patchmon-fleet")
UTC = dt.timezone.utc


def now():
    return dt.datetime.now(UTC)


def age(value):
    if not value:
        return float("inf")
    stamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not stamp.tzinfo:
        stamp = stamp.replace(tzinfo=UTC)
    return (now() - stamp).total_seconds()


def load(path):
    return json.loads(pathlib.Path(path).read_text())


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(path)


def encoded(data):
    return (
        "convert_from(decode('"
        + base64.b64encode(json.dumps(data).encode()).decode()
        + "','base64'),'UTF8')::jsonb"
    )


def sql(statement):
    out = subprocess.run(
        [
            "docker",
            "exec",
            "-i",
            cfg["database"],
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            cfg["user"],
            cfg["db"],
        ],
        input=statement + ";\n",
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=20,
        check=True,
    )
    return out.stdout.strip()


def evidence(key, data):
    sql(
        "INSERT INTO fleet_evidence VALUES ("
        + encoded(key)
        + "#>>'{}',"
        + encoded(data)
        + ",now()) ON CONFLICT(id) DO UPDATE SET data=excluded.data,collected=now()"
    )


class LocalOnly(http.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Redirect blocked")


def request(url, body=None, headers=None):
    req = http.Request(
        url,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json", **(headers or {})},
    )
    with http.build_opener(http.ProxyHandler({}), LocalOnly()).open(
        req, timeout=30
    ) as response:
        return response.read()


def api(path, body=None):
    global token
    cache = STATE / "token"
    if not token and cache.exists() and time.time() - cache.stat().st_mtime < 300:
        token = load(cache)
    if not token:
        auth = load(cfg["login"])
        token = json.loads(
            request(base + "auth/login", {k: auth[k] for k in ("username", "password")})
        )["token"]
        save(cache, token)
    try:
        return json.loads(
            request(base + path, body, {"Authorization": "Bearer " + token})
        )
    except Exception:
        cache.unlink(missing_ok=True)
        raise


def notify(message):
    if not cfg.get("discord"):
        return
    url = pathlib.Path(cfg["discord"]).read_text().strip()
    if url.startswith('"'):
        url = json.loads(url)
    if not url.startswith("https://discord.com/api/webhooks/"):
        raise ValueError("Unexpected webhook origin")
    request(
        url,
        {
            "content": message[:1600] + "\n" + cfg["public"] + "/fleet?tab=Approvals",
            "allowed_mentions": {"parse": []},
        },
        headers={"User-Agent": "PatchMonFleet/1.0"},
    )


def healthy(h):
    return h["status"] == "active" and 0 <= age(h["last_update"]) < 7200


def backed(h, ev):
    expected = cfg.get("bindings", {}).get(h["id"])
    inv = ev.get("inventory", {}).get("data", {})
    if not expected or not 0 <= age(inv.get("checked")) < 7200:
        return False
    rows = [g for g in inv.get("guests", []) if g.get("host") == h["id"]]
    return (
        len(rows) == 1
        and rows[0]["id"] == expected
        and rows[0]["verified"]
        and rows[0]["power"] == "running"
        and 0 <= age(rows[0]["backup"]) < 172800
    )


def autopass(h, ev):
    return (
        h["rule"].get("auto")
        and h["id"] in cfg.get("nonproduction", [])
        and h["package_manager"] == "apt"
        and healthy(h)
        and not h["reboot"]
        and backed(h, ev)
    )


def probe(h):
    url = cfg.get("health", {}).get(h["id"])
    if url:
        if not url.startswith("https://"):
            raise ValueError("Health check requires TLS")
        request(url)


def mark(job, state, message):
    return sql(
        "UPDATE fleet_jobs SET state="
        + encoded(state)
        + "#>>'{}', progress="
        + encoded(message)
        + "#>>'{}',changed=now() WHERE id="
        + encoded(job["id"])
        + "#>>'{}' AND state='running' RETURNING id"
    )


def wait_for(h, run, reboot=False):
    start = time.monotonic()
    while time.monotonic() - start < 1800:
        time.sleep(12)
        evidence("worker", {"online": True})
        if reboot:
            state = api("fleet/" + run + "/status")["status"]
            if state not in ("sent", "running", "reboot-requested"):
                raise RuntimeError("Reboot rejected")
            if state != "reboot-requested":
                continue
        else:
            state = api("patching/runs/" + run)["status"]
            if state in (
                "queued",
                "running",
                "pending_validation",
                "agent_disconnected",
            ):
                continue
            if state != "completed":
                raise RuntimeError("Patch failure")
        current = next(x for x in api("fleet/overview")["hosts"] if x["id"] == h["id"])
        if reboot and (
            not current["boot_time"] or age(current["boot_time"]) >= age(h["boot_time"])
        ):
            continue
        if healthy(current) and age(current["last_update"]) < age(h["last_update"]):
            probe(current)
            return
    raise TimeoutError("Recovery not verified")


def rolling(job):
    report = api("fleet/overview")
    hosts = {h["id"]: h for h in report["hosts"]}
    pending = {
        r["id"]: r["host_id"]
        for r in report["runs"]
        if r["status"] == "pending_approval"
    }
    reboot = job["kind"] == "restart"
    targets = [(hosts[i if reboot else pending[i]], i) for i in job["targets"]]
    targets.sort(key=lambda pair: pair[0]["rule"].get("wave", 1))
    for index, (old, i) in enumerate(targets):
        snap = api("fleet/overview")
        h = next(x for x in snap["hosts"] if x["id"] == old["id"])
        if not healthy(h) or not backed(h, snap["evidence"]):
            raise ValueError("Readiness or backup check failed")
        if not mark(
            job, "running", str(index + 1) + "/" + str(len(targets)) + " · " + h["name"]
        ):
            return
        probe(h)
        if reboot:
            if not h["boot_time"] or not h["reboot"]:
                raise ValueError("Reboot evidence missing")
            run = api("fleet/reboot", {"host": h["id"], "confirm": "reboot", "manual": True})["id"]
        else:
            row = next(
                r
                for r in snap["runs"]
                if r["id"] == i and r["status"] == "pending_approval"
            )
            if age(row.get("until_at")) < 0 or h["reboot"]:
                raise ValueError("Deferred or needs restart")
            run = api(
                "patching/runs/" + i + "/approve", {"schedule_override": "immediate"}
            )["patch_run_id"]
        wait_for(h, run, reboot)
    mark(job, "completed", "All targets recovered")


def plan(h, packages):
    rule = h["rule"]
    return sorted(
        {
            p
            for k in ("security", "regular")
            if rule["scope"] in (k, "both")
            for p in packages[k]
        }
        - set(rule.get("exclude", []))
    )[:100]


def policies(snap, cache, path):
    today = now()
    busy = {
        r["host_id"]
        for r in snap["runs"]
        if r["status"]
        in (
            "pending_approval",
            "running",
            "queued",
            "agent_disconnected",
            "pending_validation",
        )
    }
    for h in sorted(snap["hosts"], key=lambda x: x["rule"].get("wave", 1)):
        r = h["rule"]
        hid = h["id"]
        if (
            r.get("scope", "off") == "off"
            or r["day"] not in (-1, today.isoweekday() % 7)
            or r["hour"] != now().hour
        ):
            continue
        if (
            hid in busy
            or not healthy(h)
            or h["package_manager"] != "apt"
            or cache.get(hid) == today.date().isoformat()
        ):
            continue
        names = plan(h, api("fleet/packages/" + hid))
        if not names:
            continue
        cache[hid] = today.date().isoformat()
        save(path, cache)
        result = api(
            "patching/trigger",
            {
                "host_id": hid,
                "patch_type": "patch_package",
                "package_names": names,
                "pending_approval": True,
            },
        )
        if result.get("pending_approval") is not True:
            raise RuntimeError("Expected pending request")
        current = api("fleet/overview")
        h = next(item for item in current["hosts"] if item["id"] == hid)
        if (
            h["rule"] == r
            and autopass(h, current["evidence"])
            and now().hour == r["hour"]
        ):
            probe(h)
            run = api(
                "patching/runs/" + result["patch_run_id"] + "/approve",
                {"schedule_override": "immediate"},
            )["patch_run_id"]
            wait_for(h, run)


def tick():
    evidence("worker", {"online": True})
    sql(
        "UPDATE fleet_jobs SET state='interrupted',progress='Inspect activity before resubmitting',changed=now() WHERE state='running'"
    )
    sql(
        "UPDATE fleet_jobs SET state='expired',changed=now() WHERE state='scheduled' AND due<now()-interval '15 minutes'"
    )
    job = sql(
        "UPDATE fleet_jobs SET state='running',changed=now() WHERE id=(SELECT id FROM fleet_jobs WHERE state='scheduled' AND due<=now() ORDER BY due LIMIT 1) RETURNING row_to_json(fleet_jobs)"
    )
    if job:
        job = json.loads(job)
        try:
            rolling(job)
        except Exception:
            mark(
                job,
                "failed",
                "Stopped. Check backup, agent, run history and service health.",
            )
            raise
    snap = api("fleet/overview")
    path = STATE / "state.json"
    cache = load(path) if path.exists() else {}
    policies(snap, cache, path)
    snap = api("fleet/overview")
    failed = [
        r
        for r in snap["runs"]
        if r["status"] in ("failed", "timed_out") and age(r["updated_at"]) < 86400
    ]
    failed += [
        a
        for a in snap["actions"]
        if a["status"]
        in (
            "failed",
            "disabled",
            "unknown",
            "unhealthy",
            "offline",
            "unsupported",
            "no-checkpoint",
            "not-configured",
        )
        and age(a["updated_at"]) < 86400
    ]
    pending = [
        r
        for r in snap["runs"]
        if r["status"] == "pending_approval" and not age(r.get("until_at")) < 0
    ]
    hosts = snap["hosts"]
    seen = [r["id"] for r in failed + pending]
    if cache.get("digest") != now().date().isoformat() or set(seen) - set(
        cache.get("seen", [])
    ):
        notify(
            f"PatchMon fleet · {len(hosts)} hosts · {len(pending)} approvals · {len(failed)} failures in 24h · {sum(h['security'] for h in hosts)} security updates · {sum(bool(h['reboot']) for h in hosts)} reboots · {sum(h['docker'] for h in hosts)} Docker updates"
        )
        cache.update(digest=now().date().isoformat(), seen=seen)
        save(path, cache)


if __name__ == "__main__":
    os.umask(0o077)
    cfg = load(ROOT / "config.json")
    STATE.mkdir(mode=0o700, exist_ok=True)
    lock = (STATE / "lock").open("w")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    base = "http://127.0.0.1:" + str(int(cfg["port"])) + "/api/v1/"
    token = None
    try:
        if sys.argv[1:] == ["collect"]:
            from collect import collect

            collect(cfg, evidence, request)
        else:
            tick()
    except Exception as e:
        print("Fleet stopped:", type(e).__name__, file=sys.stderr)
        flag = STATE / "alert"
        if not flag.exists() or time.time() - flag.stat().st_mtime > 3600:
            try:
                notify(
                    "Fleet worker stopped on an error. Inspect Activity and the system journal."
                )
                flag.touch()
            except Exception:
                pass
        sys.exit(1)
