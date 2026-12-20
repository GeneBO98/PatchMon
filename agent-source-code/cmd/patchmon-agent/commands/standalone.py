"""Local Docker replacement. Only invoked for an explicitly requested container ID."""
import copy
import http.client
import json
import re
import socket
import subprocess
import sys
import time
from urllib.parse import quote


def engine(path, body=None, method="POST"):
    conn = http.client.HTTPConnection("localhost", timeout=90)
    conn.sock = socket.socket(socket.AF_UNIX)
    conn.sock.settimeout(90)
    try:
        conn.sock.connect("/var/run/docker.sock")
        conn.request(method, "/v1.44/" + path, json.dumps(body) if body else None,
                     {"Content-Type": "application/json"})
        response = conn.getresponse()
        data = response.read()
        if response.status >= 300:
            raise RuntimeError("Docker operation failed")
        return json.loads(data) if data else None
    finally:
        conn.close()


def inspect(cid):
    return engine("containers/" + cid + "/json", method="GET")


def plan(old):
    cfg = copy.deepcopy(old["Config"])
    host = copy.deepcopy(old["HostConfig"])
    labels = cfg.get("Labels") or {}
    ref = cfg["Image"]
    name = old["Name"].lstrip("/")
    networks = old["NetworkSettings"]["Networks"]
    if (not old["State"]["Running"] or host["AutoRemove"] or host["Privileged"]
            or host.get("VolumesFrom") or host.get("Links") or len(networks) != 1
            or host["NetworkMode"] not in networks or host["NetworkMode"] in ("none", "host")
            or any(k.startswith(("com.docker.compose.", "com.docker.swarm.")) for k in labels)
            or name.startswith("nextcloud-aio-") or "nextcloud/all-in-one" in ref
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:/-]*", ref)
            or ref.startswith("sha256:") or re.fullmatch("[0-9a-f]{64}", ref)):
        raise ValueError("unsupported")
    if cfg["Hostname"] == old["Id"][:12]:
        cfg.pop("Hostname")
    # Reattach even anonymous volumes. Never allocate a fresh data directory.
    binds = host.get("Binds") or []
    mounted = {b.split(":")[1] for b in binds if ":" in b}
    mounted.update(m["Target"] for m in host.get("Mounts") or [])
    for m in old["Mounts"]:
        if m["Type"] == "volume" and m["Destination"] not in mounted:
            binds.append(m["Name"] + ":" + m["Destination"] + (":rw" if m["RW"] else ":ro"))
        elif m["Type"] not in ("volume", "bind", "tmpfs"):
            raise ValueError("unsupported mount")
    host["Binds"] = binds
    for port, bindings in (host.get("PortBindings") or {}).items():
        if any(b.get("HostPort") in ("", "0") for b in bindings or []):
            host["PortBindings"][port] = old["NetworkSettings"]["Ports"][port]
    cfg["HostConfig"] = host
    cfg["NetworkingConfig"] = {"EndpointsConfig": {
        key: {k: v for k, v in ep.items() if k in ("Aliases", "IPAMConfig", "DriverOpts", "GwPriority") and v}
        for key, ep in networks.items()}}
    if re.fullmatch(r"(?:docker.io/library/)?postgres(?::latest)?", ref):
        major = next((x[9:] for x in cfg["Env"] if x.startswith("PG_MAJOR=")), "")
        if not major.isdigit():
            raise ValueError("unknown database version")
        cfg["Image"] = "postgres:" + major
    return cfg


def replace(old, cfg):
    cid = old["Id"]
    path = "containers/" + cid
    name = quote(old["Name"].lstrip("/"), safe="")
    ref = cfg["Image"]
    subprocess.run(["docker", "pull", ref], check=True, stdout=subprocess.DEVNULL)
    image = engine("images/" + quote(ref, safe="/:") + "/json", method="GET")
    for key in ("PG_MAJOR=",):
        current = next((v for v in old["Config"].get("Env") or [] if v.startswith(key)), None)
        if current and current not in image["Config"]["Env"]:
            return "unsupported"
    # Inherit updated image defaults while preserving user overrides.
    prior = engine("images/" + old["Image"] + "/json", method="GET")["Config"]
    for field in ("Cmd", "Entrypoint", "Healthcheck", "WorkingDir", "User"):
        if cfg.get(field) == prior.get(field):
            cfg.pop(field, None)
    cfg["Env"] = [v for v in cfg.get("Env") or [] if v not in (prior.get("Env") or [])]
    if image["Id"] == old["Image"] and ref == old["Config"]["Image"]:
        return "deployed"
    if inspect(name)["Id"] != cid or not inspect(cid)["State"]["Running"]:
        return "busy"
    new = None
    renamed = False
    engine(path + "/stop?t=60")
    try:
        engine(path + "/rename?name=pm-old-" + cid)
        renamed = True
        new = engine("containers/create?name=" + name, cfg)["Id"]
        check = inspect(new)
        mounts = lambda c: sorted((m["Destination"], m["Source"], m["RW"]) for m in c["Mounts"])
        if check["Image"] != image["Id"] or mounts(check) != mounts(old):
            raise RuntimeError("configuration drift")
        engine("containers/" + new + "/start")
        for i in range(60):
            time.sleep(2)
            current = inspect(new)
            state = current["State"]
            if not state["Running"] or current["RestartCount"]:
                break
            if i >= 7 and state.get("Health", {}).get("Status", "healthy") == "healthy":
                break
        else:
            raise RuntimeError("timeout")
        if not state["Running"] or current["RestartCount"] or state.get("Health", {}).get("Status","healthy") != "healthy":
            raise RuntimeError("startup failed")
    except Exception:
        if new:
            engine("containers/" + new + "?force=1", method="DELETE")
        if renamed:
            engine(path + "/rename?name=" + name)
        engine(path + "/start")
        return "unhealthy"
    engine(path, method="DELETE")
    return "deployed"


if __name__ == "__main__":
    try:
        target = inspect(sys.argv[1])
        config = plan(target)
        print("ready" if sys.argv[2] == "check" else replace(target, config))
    except ValueError:
        print("unsupported")
    except Exception:
        print("failed")
