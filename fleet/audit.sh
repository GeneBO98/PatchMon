#!/bin/bash
set -euo pipefail
umask 077
cd /var/lib/fleet-audit
curl -fsS --compressed --max-time 180 https://security-tracker.debian.org/tracker/data/json -o tracker.json
curl -fsS --compressed --max-time 60 https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json -o kev.json
python3 audit.py >report.tmp
mv report.tmp report.json
