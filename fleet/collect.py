"""Only trusted local files and operator configured Portainer origins are read."""

import datetime as dt, json, pathlib, re, urllib.parse


def load(p):
    return json.loads(pathlib.Path(p).read_text())


def risks(reports, kev):
    rows = []
    for report in reports:
        data = load(report["file"])
        for item in data.get("Results") or []:
            for v in item.get("Vulnerabilities") or []:
                cve = v["VulnerabilityID"]
                if not re.fullmatch("CVE-[0-9]{4}-[0-9]+", cve):
                    continue
                rows.append(
                    dict(
                        host=report["host"],
                        target=report["target"],
                        os=report.get("os", False) and item.get("Class") == "os-pkgs",
                        package=v["PkgName"],
                        installed=v.get("InstalledVersion"),
                        fixed=v.get("FixedVersion"),
                        cve=cve,
                        severity=v.get("Severity"),
                        kev=cve in kev,
                    )
                )
    return sorted(
        rows, key=lambda x: (not x["kev"], x["severity"] != "CRITICAL", x["cve"])
    )


def collect(cfg, evidence, request):
    if cfg.get("inventory"):
        data = load(cfg["inventory"])
        ids = cfg.get("bindings", {})
        if len(set(ids.values())) != len(ids):
            raise ValueError("Duplicate guest mapping")
        rev = {v: k for k, v in ids.items()}
        for g in data["guests"]:
            g["host"] = rev.get(g["id"])
        evidence("inventory", data)
    if cfg.get("reports"):
        kev = (
            {x["cveID"] for x in load(cfg["kev"])["vulnerabilities"]}
            if cfg.get("kev")
            else set()
        )
        evidence("risks", risks(cfg["reports"], kev))
    if cfg.get("portainer"):
        rows = []
        for instance in cfg["portainer"]:
            origin = instance["origin"].rstrip("/")
            parsed = urllib.parse.urlsplit(origin)
            if (
                parsed.scheme != "https"
                or parsed.username
                or parsed.path
                or parsed.query
                or parsed.fragment
            ):
                raise ValueError("Invalid Portainer origin")
            key = pathlib.Path(instance["keyFile"]).read_text().strip()
            for s in json.loads(
                request(origin + "/api/stacks", headers={"X-API-Key": key})
            ):
                endpoint = int(s["EndpointId"])
                rows.append(
                    dict(
                        instance=instance["name"],
                        stack=s["Name"],
                        endpoint=endpoint,
                        url=origin + "/#!/" + str(endpoint) + "/docker/stacks",
                    )
                )
        evidence("portainer", rows)
