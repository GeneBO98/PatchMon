"""Correlate installed Debian source versions with published fixes and KEV."""

import apt_pkg, json, os, re, subprocess

apt_pkg.init()
release = dict(
    line.strip().split("=", 1) for line in open("/etc/os-release") if "=" in line
)
if release["ID"] != "debian":
    raise SystemExit(1)
suite = release["VERSION_CODENAME"]
kev = {v["cveID"] for v in json.load(open("kev.json"))["vulnerabilities"]}
tracker = json.load(open("tracker.json"))
rows = []
packages = subprocess.check_output(
    [
        "dpkg-query",
        "-W",
        "-f",
        "${db:Status-Status}\t${Package}\t${source:Package}\t${source:Version}\\n",
    ],
    text=True,
)
for line in packages.splitlines():
    state, pkg, source, version = line.split("\t")
    if state != "installed":
        continue
    for cve, entry in tracker.get(source, {}).items():
        detail = entry.get("releases", {}).get(suite, {})
        if not re.fullmatch("CVE-[0-9]{4}-[0-9]+", cve):
            continue
        fixed = detail.get("fixed_version")
        if (
            not fixed
            or fixed == "0"
            or detail.get("status") != "resolved"
            or apt_pkg.version_compare(version, fixed) >= 0
        ):
            continue
        rows.append(
            dict(
                cve=cve,
                package=pkg,
                installed=version,
                fixed=fixed,
                os=True,
                kev=cve in kev,
                target=suite,
                severity=detail.get("urgency", "unknown"),
            )
        )
print(json.dumps(sorted(rows, key=lambda row: not row["kev"])))
