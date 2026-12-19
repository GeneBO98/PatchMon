"""Read-only Proxmox and PBS inventory. Writes sanitized JSON to stdout."""

import json, subprocess, os, pathlib, datetime as dt, re


def get(*cmd, env=None):
    return json.loads(subprocess.check_output(cmd, timeout=90, env=env))


def snapshots(storage):
    # Use the configured PVE storage, retaining the most recent snapshot even when unverified.
    source = pathlib.Path("/etc/pve/storage.cfg").read_text()
    block = re.search(
        r"^pbs: " + re.escape(storage) + r"\s*\n((?:[ \t]+[^\n]*\n?)+)", source, re.M
    )
    opts = dict(line.split(None, 1) for line in block[1].splitlines() if line.strip())
    env = dict(
        os.environ,
        PBS_PASSWORD_FILE="/etc/pve/priv/storage/" + storage + ".pw",
        PBS_FINGERPRINT=opts["fingerprint"],
    )
    repo = opts["username"] + "@" + opts["server"] + ":" + opts["datastore"]
    args = ["--ns", opts["namespace"]] if opts.get("namespace") else []
    return get(
        "proxmox-backup-client",
        "snapshot",
        "list",
        "--repository",
        repo,
        "--output-format",
        "json",
        *args,
        env=env,
    )


def join(guests, records, now):
    latest = {}
    for s in records:
        k = (
            (s["backup-type"], int(s["backup-id"]))
            if s["backup-type"] in ("vm", "ct")
            else None
        )
        if k and s["backup-time"] > latest.get(k, {}).get("backup-time", 0):
            latest[k] = s
    result = []
    for g in guests:
        kind = "ct" if g["type"] == "lxc" else "vm"
        s = latest.get((kind, g["vmid"]), {})
        at = s.get("backup-time")
        status = (s.get("verification") or {}).get("state", "unknown")
        result.append(
            dict(
                id=g["vmid"],
                type=kind,
                node=g["node"],
                name=g.get("name"),
                power=g["status"],
                vlan=g.get("vlan"),
                tags=list(filter(None, g.get("tags", "").split(";"))),
                verification=status,
                backup=dt.datetime.fromtimestamp(at, dt.timezone.utc).isoformat()
                if at
                else None,
                verified=bool(
                    at and status == "ok" and 0 <= now.timestamp() - at < 172800
                ),
            )
        )
    return dict(checked=now.isoformat(), guests=result)


if __name__ == "__main__":
    guests = get(
        "pvesh", "get", "/cluster/resources", "--type", "vm", "--output-format", "json"
    )
    for g in guests:
        if g.get("template"):
            continue
        directory = "lxc" if g["type"] == "lxc" else "qemu-server"
        path = (
            pathlib.Path("/etc/pve/nodes")
            / g["node"]
            / directory
            / (str(int(g["vmid"])) + ".conf")
        )
        if path.exists():
            active = path.read_text().split("[", 1)[0]
            g["vlan"] = ",".join(
                sorted(set(re.findall(r"^net[0-9]+: .*?[, ]tag=(\d+)", active, re.M)))
            )
    print(json.dumps(join(guests, snapshots("PBS"), dt.datetime.now(dt.timezone.utc))))
