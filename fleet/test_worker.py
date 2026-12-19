import datetime as dt, unittest, tempfile, pathlib, json
from unittest.mock import patch
import worker, discover, collect


class Tests(unittest.TestCase):
    def setUp(self):
        t = worker.now()
        self.h = dict(
            id="x",
            name="canary",
            last_update=t.isoformat(),
            status="active",
            package_manager="apt",
            rule=dict(auto=True, scope="both", exclude=["hold"]),
            reboot=False,
        )
        self.ev = dict(
            inventory=dict(
                data=discover.join(
                    [dict(type="qemu", vmid=9, node="test", status="running")],
                    [
                        {
                            "backup-id": 9,
                            "backup-type": "vm",
                            "backup-time": int(t.timestamp()) - 60,
                            "verification": {"state": "ok"},
                        }
                    ],
                    t,
                )
            )
        )
        self.g = self.ev["inventory"]["data"]["guests"][0]
        self.g["host"] = "x"
        worker.cfg = dict(nonproduction=["x"], bindings={"x": 9})

    def test_closed(self):
        self.assertTrue(worker.autopass(self.h, self.ev))
        for field, value in [
            ("reboot", True),
            ("last_update", None),
            ("status", "offline"),
            ("package_manager", "rpm"),
        ]:
            self.assertFalse(worker.autopass({**self.h, field: value}, self.ev))
        self.assertFalse(worker.autopass(self.h, {}))
        worker.cfg["nonproduction"] = []
        self.assertFalse(worker.autopass(self.h, self.ev))

    def test_age(self):
        self.g["backup"] = (worker.now() - dt.timedelta(days=3)).isoformat()
        self.assertFalse(worker.autopass(self.h, self.ev))

    def test_scope(self):
        data = dict(security=["a", "hold"], regular=["b", "a"])
        self.assertEqual(worker.plan(self.h, data), ["a", "b"])
        self.h["rule"]["scope"] = "security"
        self.assertEqual(worker.plan(self.h, data), ["a"])

    def test_roll_stops(self):
        snap = dict(
            hosts=[self.h],
            runs=[dict(host_id="x", id="r", status="pending_approval")],
            evidence=self.ev,
        )
        with (
            patch.object(worker, "api", return_value=snap) as api,
            patch.object(worker, "mark", return_value=""),
        ):
            worker.rolling(dict(kind="roll", targets=["r"]))
            self.assertTrue(
                all(c.args[0] == "fleet/overview" for c in api.call_args_list)
            )

    def test_kev(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "scan"
            p.write_text(
                json.dumps(
                    dict(
                        Results=[
                            dict(
                                Class="os-pkgs",
                                Vulnerabilities=[
                                    dict(
                                        PkgName="test", VulnerabilityID="CVE-2025-1000"
                                    )
                                ],
                            )
                        ]
                    )
                )
            )
            self.assertTrue(
                collect.risks(
                    [dict(file=p, host="x", target="vm", os=True)], {"CVE-2025-1000"}
                )[0]["kev"]
            )
