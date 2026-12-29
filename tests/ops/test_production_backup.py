"""Linux operator regression checks, using simulated services and a temporary DB."""
from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "backup-production.sh"


class FarmBackupChecks(unittest.TestCase):
    """Run the embedded validators directly, including on non-systemd hosts."""

    def test_recheck_policy_in_saved_marker(self):
        body = SCRIPT.read_text(encoding="utf-8").split("check_world() {", 1)[1].split("\n}", 1)[0]
        python, flag, validator, args = shlex.split(body)
        self.assertEqual((python, flag, args), ("python3", "-c", "$@"))
        schedule = {"hours": [9, 13], "minute": 15, "duration": 20, "requireSync": True}
        valid = [{"canopyWait": True}, {"phantomRecheck": False}, {"phantomWatch": True, "phantomRecheck": True},
                 {"phantomWatch": True, "phantomPair": True, "phantomRecheck": True}]
        invalid = [{"canopyWait": 1}, {"phantomRecheck": True}, {"phantomWatch": False, "phantomRecheck": True}]
        invalid.extend({"phantomWatch": True, "phantomRecheck": value}
                       for value in (None, 0, 1, "true", "false"))
        for expected, cases in ((True, valid), (False, invalid)):
            for options in cases:
                with self.subTest(options=options):
                    marker = {"id": "a52037b1-c152-4438-8b1d-abbcd744cc21", "world": "fixture",
                              "agent": "worker", "version": "garden", "policy": schedule | options,
                              "stamp": {"count": 1, "start": 1800062100000}}
                    archive = io.BytesIO()
                    with tarfile.open(fileobj=archive, mode="w") as tar:
                        entry = tarfile.TarInfo("mc-agent-orders/farm-shift.json")
                        data = json.dumps(marker).encode()
                        entry.size = len(data)
                        tar.addfile(entry, io.BytesIO(data))
                    result = subprocess.run([sys.executable, "-I", "-c", validator],
                                            input=archive.getvalue(), capture_output=True, timeout=10)
                    self.assertEqual(result.returncode == 0, expected, result.stderr)
                    if not expected:
                        self.assertIn(b"invalid Fabric farm shift marker", result.stderr)

    def check_report(self, report, valid):
        script = SCRIPT.read_text(encoding="utf-8")
        body = script.split("""python3 - "$db" <<'PY'""", 1)[1].split("\nPY\n", 1)[0]
        with tempfile.TemporaryDirectory(prefix="farm#") as directory:
            path = Path(directory).resolve() / "agent.sqlite"
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("create table goals (json text)")
                db.execute("create table settings (key text, json text)")
                record = {"paused": False, "last": BackupGuards.watch_record(), "recent": [report]}
                db.execute("insert into settings values (?, ?)", (
                    '["camp.farm","fixture","worker"]', json.dumps(record)))
            result = subprocess.run([sys.executable, "-I", "-", str(path)], input=body,
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode == 0, valid, result.stderr)
            if not valid:
                self.assertIn("unsettled farm shift", result.stderr)

    def test_canopy_requires_a_settled_charged_step(self):
        report = {**BackupGuards.watch_record(4, "clear"), "steps": 1, "growthMs": 2400}
        edge = {"since": report["start"] + 6000, "status": "sheltered"}
        self.check_report({**report, "canopy": edge}, True)
        self.check_report({**report, "canopy": {**edge, "status": "stopped"}}, True)
        self.check_report({**report, "canopy": edge, "steps": 0}, False)
        for bad in (None, {"status": "planned"}, {"since": report["until"]}, {"target": {}}):
            self.check_report({**report, "canopy": bad and {**edge, **bad}}, False)

    def test_stored_recovery_and_growth_survive_history_rotation(self):
        report = BackupGuards.watch_record(4, "clear")
        report["watch"]["recheck"] = True
        report["recovery"] = {"from": report["start"] - 86400000, "cause": "watchOccluded", "status": "ready"}
        self.check_report({**report, "growthMs": 1200}, True)
        stopped = BackupGuards.watch_record(4)
        stopped["watch"]["recheck"] = True
        self.check_report({**stopped, "recovery": {**report["recovery"], "status": "stopped"}}, True)
        self.check_report({**stopped, "recovery": report["recovery"]}, False)
        del stopped["watch"]
        retreat = {"since": stopped["start"] + 6000, "status": "stopped", "moved": 0}
        self.check_report({**stopped, "exit": "noRoute", "recovery": report["recovery"], "retreat": retreat}, True)
        for growth in (-1, 1200001, None, False, "100"):
            with self.subTest(growth=growth):
                self.check_report({**report, "growthMs": growth}, False)

    def test_rejects_unsettled_or_malformed_recovery(self):
        report = BackupGuards.watch_record(4)
        report["watch"]["recheck"] = True
        recovery = {"from": report["start"] - 14400000, "cause": "watchOccluded", "status": "stopped"}
        self.check_report(report, False)
        for changes in ({"status": "planned"}, {"status": "checking"}, {"status": "unknown"},
                        {"cause": "arrival"}, {"cause": "watchMissing"}, {"cause": "unknown"},
                        {"from": report["start"]}, {"from": report["start"] - 1},
                        {"from": report["start"] - 86460000}, {"from": True}, {"entity": 7}):
            with self.subTest(changes=changes):
                self.check_report({**report, "recovery": recovery | changes}, False)
        for changes in ({"targets": 2}, {"recheck": 1}, {"recheck": False}, {"recheck": "true"}):
            with self.subTest(watch=changes):
                self.check_report({**report, "recovery": recovery, "watch": report["watch"] | changes}, False)


@unittest.skipUnless(sys.platform.startswith("linux"), "production uses Linux systemd")
class BackupGuards(unittest.TestCase):
    def run_backup(self, scenario, *, farm_record=None, farm_options=None):
        # A literal "#" in the path must not truncate the SQLite file URI.
        with tempfile.TemporaryDirectory(prefix="backup#") as temp:
            home = Path(temp)
            root = home / ".local/share/mc-agent-t"
            commit = "deadbee" + "a" * 33
            release = root / ("releases/v0.8.0-" + commit[:7])
            incoming = root / "incoming" / release.name
            data = root / "shared/data"
            bins = home / "bin"
            mods = home / "minecraft/mods"
            world = home / "minecraft/world"
            units = home / ".config/systemd/user"
            for directory in (release, incoming, data, bins, mods, world, units):
                directory.mkdir(parents=True)
            (root / "current").symlink_to(release)
            (units / "mc-agent-t.service").write_text("[Unit]\n")
            jar = mods / "mc-agent-orders-0.8.0.jar"
            jar.write_bytes(b"isolated Fabric fixture")
            if scenario != "missing world":
                (world / "level.dat").write_bytes(b"isolated world fixture")
            if scenario == "linked world":
                (world / "level.dat").unlink()
                (world / "level.dat").symlink_to(jar)
            if scenario == "empty world":
                (world / "level.dat").write_bytes(b"")
            archive = incoming / "mc-agent-t-0.8.0.tar.gz"
            source = commit if scenario != "wrong source" else commit[:7] + "b" * 33
            with tarfile.open(archive, "w:gz", pax_headers={"comment": source}) as tar:
                member = tarfile.TarInfo("mc-agent-t-0.8.0/package.json")
                contents = b'{"version":"0.8.0"}'
                member.size = len(contents)
                tar.addfile(member, io.BytesIO(contents))
            artifacts = [{"file": f.name, "sha256": hashlib.sha256(f.read_bytes()).hexdigest()}
                         for f in (jar, archive)]
            (incoming / "mc-agent-t-0.8.0.json").write_text(json.dumps({
                "version": "0.8.0", "commit": commit, "artifacts": artifacts,
            }))
            if scenario != "missing agent":
                (root / "shared/agent.env").write_text("MC_AGENT=worker\n")
            if scenario == "linked credentials":
                secret = home / "outside-shared-fixture"
                secret.touch()
                (root / "shared/credentials.env").symlink_to(secret)
            elif scenario != "missing credentials":
                (root / "shared/credentials.env").touch()
            if scenario == "special shared":
                os.mkfifo(root / "shared/fixture.pipe")
            with closing(sqlite3.connect(data / "agent.sqlite")) as db, db:
                db.execute("create table goals (json text not null)")
                if scenario in ("handoff", "garden"):
                    db.execute("create table settings (key text primary key, json text not null)")
                    db.execute("insert into settings values (?,?)", (
                        json.dumps(["camp." + ("handoffs" if scenario == "handoff" else "garden"), "fixture", "worker"]), '{"pending":{"terms":{}}}'))
                if scenario in ("interrupted retreat", "contradictory retreat", "wrong window retreat", "complete retreat"):
                    db.execute("create table settings (key text primary key, json text not null)")
                    retreat = {"since": 1800062100100, "moved": 4,
                               "status": "checking" if scenario == "interrupted retreat" else "clear"}
                    if scenario == "wrong window retreat":
                        retreat["since"] = 1800062099999
                    last = {"start": 1800062100000, "until": 1800063300000, "finished": 1800062110000,
                            "steps": 3 if scenario == "contradictory retreat" else 4, "retreat": retreat}
                    db.execute("insert into settings values (?,?)", (
                        '["camp.farm","fixture","worker"]', json.dumps({"last": last})))
                if scenario == "unfinished farm":
                    db.execute("create table settings (key text primary key, json text not null)")
                    db.execute("insert into settings values (?,?)", (
                        '["camp.farm","fixture","worker"]', '{"last":{"start":1800000000000}}'))
                if farm_record is not None:
                    db.execute("create table settings (key text primary key, json text not null)")
                    db.execute("insert into settings values (?,?)", (
                        '["camp.farm","fixture","worker"]', json.dumps(farm_record)))
                if scenario == "ration":
                    db.execute("create table settings (key text primary key, json text not null)")
                    db.execute("insert into settings values (?,?)", (
                        '["survival.rations","fixture","worker"]', '{"pending":{"id":"claim"}}'))
                if scenario == "orphan hold":
                    db.execute("create table charges (state text)")
                    db.execute("insert into charges values ('held')")
                if scenario == "pending restock":
                    db.execute("insert into goals values (?)", (json.dumps({
                        "id": "batch", "state": "paused", "restock": {"attempt": 1},
                    }),))
                if scenario == "unconfirmed":
                    g = {"id": "older-order", "state": "paused", "order": {"attempted": True}}
                    db.execute("insert into goals values (?)", (json.dumps(g),))
                db.executemany("insert into goals values (?)", [('{"state":"succeeded"}',)] * 101)

            if scenario in ("fabric handoff", "fabric garden"):
                journal = home / "minecraft/mc-agent-orders" / ("garden" if scenario == "fabric garden" else "handoffs")
                journal.mkdir(parents=True)
                (journal / "pending.json").write_text('{"status":"prepared"}')
            journals = home / "minecraft/mc-agent-orders"
            journals.mkdir(exist_ok=True)
            if scenario == "fabric farm":
                (journals / "farm-shift.json").write_text('{"stamp":{"count":5,"start":1800000000000}}')
            if scenario == "fabric farm directory":
                (journals / "farm-shift.json").mkdir()
            if farm_options is not None or scenario in (
                    "fabric farm flag", "fabric farm slot", "fabric farm id", "fabric farm size",
                    "complete", "complete retreat"):
                policy = {"hours": [9, 13], "minute": 15, "duration": 20, "requireSync": True}
                if farm_options is not None:
                    policy.update(farm_options)
                elif scenario != "complete":
                    policy["retreat"] = "true" if scenario == "fabric farm flag" else True
                stamp = {"count": 1, "start": 1800062100000 + (60000 if scenario == "fabric farm slot" else 0)}
                marker = {"id": "a52037b1-c152-4438-8b1d-abbcd744cc21", "world": "fixture",
                          "agent": "worker", "version": "garden", "policy": policy, "stamp": stamp}
                if scenario == "fabric farm id":
                    marker["id"] = "broken"
                raw = json.dumps(marker)
                (journals / "farm-shift.json").write_text(raw.ljust(4097) if scenario == "fabric farm size" else raw)
            if scenario == "fabric ration":
                (journals / "rations.json").write_text('{"claims":{"id":{"status":"prepared"}}}')
            if scenario in ("fabric restock", "fabric usage"):
                (journals / "restock").mkdir()
                state = {"id": "example", "used": 1, "receipts": {}}
                if scenario == "fabric restock":
                    state["pending"] = "unfinished"
                (journals / "restock/current.json").write_text(json.dumps(state))
            if scenario in ("fabric gifts", "fabric receipts"):
                folder = journals / scenario.split()[1]
                folder.mkdir()
                (folder / "id.json").write_text('{"status":"prepared"}')
            if scenario in ("fabric digest", "complete"):
                (journals / "garden").mkdir()
                payload = b'{"receipts":[]}'
                checksum = hashlib.sha256(payload).hexdigest() if scenario == "complete" else "0" * 64
                (journals / "garden/ledger.json").write_bytes(payload)
                (journals / "garden/head.json").write_text(json.dumps({"sha256": checksum}))
            if scenario == "late fabric":
                (home / "late-fabric").touch()
            if scenario == "late login":
                (home / "late-login").touch()
            if scenario in ("farm soon", "farm race", "farm bridge", "farm today"):
                (home / "farm").write_text(json.dumps({
                    "enabled": True, "connected": True, "paused": False,
                    "next": 0 if scenario == "farm soon" else 9999999999999,
                    "serverBusy": scenario in ("farm race", "farm bridge"),
                    "windowEnds": 9999999999998 if scenario == "farm today" else None,
                }))
            if scenario == "farm race":
                (home / "delay").touch()
            commands = {
                "systemctl": """echo "systemctl $*" >> "$HOME/calls"
case "$*" in
  *Restart*) echo on-failure ;;
  *ActiveState*) if [ -e "$HOME/late-login" ]; then echo active; else echo inactive; fi ;;
  *MainPID*) echo 0 ;;
esac""",
                "sudo": """echo "sudo $*" >> "$HOME/calls"
case "$*" in
  "-n find "*) echo mc-agent-orders-0.8.0.jar ;;
  "-n cat "*) cat "$HOME/minecraft/mods/mc-agent-orders-0.8.0.jar" ;;
  "-n tar -cf "*) cd "$HOME/minecraft" || exit 1
    tar -cf - mc-agent-orders ;;
  "-n tar -czf "*) cd "$HOME/minecraft" || exit 1
    if [ -e "$HOME/late-fabric" ]; then
        mkdir -p mc-agent-orders/handoffs
        echo "{}" > mc-agent-orders/handoffs/pending.json
    fi
    tar -czf - world mods mc-agent-orders ;;
esac""",
                "node": """if [ "$1" = -p ]; then echo 0.8.0; else
farm='{}'
if [ -e "$HOME/delay" ]; then
    unlink "$HOME/delay"
elif [ -e "$HOME/farm" ]; then
    farm=$(cat "$HOME/farm")
fi
printf '{"active":null,"session":{"count":0,"state":"empty"},"restock":{"batch":null},"patrol":{"outstanding":[]},"supplies":{"garden":{"farm":%s}}}\\n' "$farm"
fi""",
                "ss": "exit 0",
                "sleep": "exit 0",
            }
            for name, body in commands.items():
                path = bins / name
                path.write_text("#!/bin/sh\n" + body + "\n")
                path.chmod(0o700)
            env = dict(os.environ, HOME=temp, PATH=str(bins) + ":" + os.environ["PATH"])
            result = subprocess.run(["bash", SCRIPT, "0.9.1"], env=env, capture_output=True,
                                    text=True, timeout=15)
            calls = (home / "calls").read_text()
            if scenario.startswith("farm "):
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("farm shift", result.stderr)
                self.assertNotIn("systemctl --user stop", calls)
                self.assertNotIn("execute unless entity @a run stop", calls)
                return
            preflight = scenario.startswith("fabric ")
            if preflight:
                self.assertNotIn("systemctl --user stop", calls)
                self.assertNotIn("systemctl --user start", calls)
                self.assertNotIn("execute unless entity @a run stop", calls)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Fabric", result.stderr)
                self.assertIn({"digest": "digest mismatch", "usage": "usage",
                               "handoff": "handoff", "garden": "garden action"}.get(
                    scenario.split()[1], scenario.split()[1]), result.stderr)
                return
            self.assertIn("systemctl --user stop mc-agent-t", calls)
            self.assertEqual("execute unless entity @a run stop" in calls, scenario not in (
                "unconfirmed", "ration", "handoff", "garden", "orphan hold", "pending restock",
                "unfinished farm", "interrupted retreat", "contradictory retreat", "wrong window retreat",
                "invalid watch"))
            if scenario in ("complete", "complete retreat"):
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("systemctl --user start mc-agent-t", calls)
                backup = Path(result.stdout.strip())
                self.assertEqual((backup / "release-path").read_text().strip(), str(release))
                for digest in ("backup.sha256", "shared.sha256"):
                    subprocess.run(["sha256sum", "--check", "--status", digest], cwd=backup, check=True)
                return
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("systemctl --user start mc-agent-t", calls)
            if scenario in ("late login", "unconfirmed", "ration", "handoff", "garden"):
                self.assertNotIn("tar -czf", calls)
            if scenario in ("unfinished farm", "interrupted retreat", "contradictory retreat",
                            "wrong window retreat", "invalid watch"):
                self.assertIn("unsettled farm shift", result.stderr)
            if scenario == "garden":
                self.assertIn("unsettled garden action", result.stderr)
            if scenario == "handoff":
                self.assertIn("unsettled player handoff", result.stderr)
            if scenario == "late fabric":
                self.assertIn("unsettled Fabric handoff", result.stderr)
            if scenario == "orphan hold":
                self.assertIn("unsettled production allowance", result.stderr)
            if scenario == "pending restock":
                self.assertIn("unsettled production goal", result.stderr)
            if scenario == "ration":
                self.assertIn("unsettled ration claim", result.stderr)
            if scenario == "unconfirmed":
                self.assertIn("older-order", result.stderr)
            if scenario == "wrong source":
                self.assertIn("archive commit mismatch", result.stderr)
            if scenario == "linked credentials":
                self.assertIn("unverified symlink", result.stderr)
            if scenario in ("missing agent", "missing credentials"):
                self.assertIn("missing shared configuration", result.stderr)
            if scenario == "special shared":
                self.assertIn("special file", result.stderr)
            if scenario == "linked world":
                self.assertIn("link or special file", result.stderr)
            if scenario == "empty world":
                self.assertIn("missing game data", result.stderr)

    def test_farm_starts_during_journal_check(self):
        self.run_backup("farm race")

    def test_farm_window_is_imminent(self):
        self.run_backup("farm soon")

    def test_farm_window_open_without_worker(self):
        self.run_backup("farm today")

    def test_farm_lease_without_online_agent(self):
        self.run_backup("farm bridge")

    def test_retreat_checks_before_game_shutdown(self):
        for case in ("interrupted retreat", "contradictory retreat", "wrong window retreat", "complete retreat"):
            with self.subTest(case=case):
                self.run_backup(case)

    def test_bad_saved_retreat_policy_or_slot_prevents_interruption(self):
        for case in ("fabric farm flag", "fabric farm slot", "fabric farm id",
                     "fabric farm directory", "fabric farm size"):
            with self.subTest(case=case):
                self.run_backup(case)

    def test_watch_fields_are_strict_before_services_stop(self):
        for options in ({"phantomWatch": "true"}, {"phantomWatch": None},
                        {"phantomWatch": 1}, {"phantomWatch": True, "retreat": 1},
                        {"phantomWatch": False, "other": True}, {"phantomPair": True},
                        {"phantomWatch": False, "phantomPair": True},
                        {"phantomWatch": True, "phantomPair": 1},
                        {"phantomWatch": True, "phantomPair": "false"},
                        {"phantomWatch": True, "phantomPair": None},
                        {"phantomPair": False, "phantomRecheck": True}):
            with self.subTest(options=options):
                self.run_backup("fabric farm options", farm_options=options)

    @staticmethod
    def watch_record(hours_ago=0, status="stopped"):
        start = 1800062100000 - hours_ago * 3600000
        return {"start": start, "count": 2, "serverCount": 1, "until": start + 1200000,
                "finished": start + 12000, "steps": 0, "meals": 0, "cleared": 0, "planted": 0,
                "harvested": 0, "bread": 0, "reason": "done", "exit": "watchLost" if status == "stopped" else "again",
                "watch": {"since": start + 100, "status": status}}

    def test_finished_observations_and_older_history_are_recoverable(self):
        for options in ({"phantomWatch": True}, {"phantomWatch": False, "retreat": True},
                        {"phantomWatch": True, "retreat": True}, {"phantomPair": False},
                        {"phantomWatch": True, "phantomPair": True, "phantomRecheck": True}):
            with self.subTest(options=options):
                state = {"paused": False, "last": self.watch_record(),
                         "recent": [self.watch_record(4, "clear"), self.watch_record(16),
                                    self.watch_record(20)]}
                self.run_backup("complete", farm_record=state, farm_options=options)

    def test_pair_reports_can_share_history_with_older_observations(self):
        last, previous, older = self.watch_record(), self.watch_record(4), self.watch_record(16)
        last["exit"], previous["exit"], older["exit"] = "watchMissing", "watchOccluded", "watchStale"
        clear = self.watch_record(20, "clear")
        for report in (last, previous, clear):
            report["watch"]["targets"] = 2
        state = {"paused": False, "last": last, "recent": [previous, older, clear]}
        self.run_backup("complete", farm_record=state, farm_options={"phantomWatch": True, "phantomPair": True})

    def test_recheck_snapshot_is_complete_only_after_settlement(self):
        policy = {"phantomWatch": True, "phantomPair": True, "phantomRecheck": True}
        last, prior = self.watch_record(), self.watch_record(4)
        prior["exit"] = "watchOccluded"
        last["watch"]["recheck"] = True
        last["recovery"] = {"from": prior["start"], "cause": prior["exit"], "status": "stopped"}
        state = {"paused": False, "last": last, "recent": [prior]}
        self.run_backup("complete", farm_record=state, farm_options=policy)
        last["recovery"]["status"] = "checking"
        self.run_backup("invalid watch", farm_record=state, farm_options=policy)

    def test_pair_reports_reject_invalid_counts_and_identifiers(self):
        for fields in ({"targets": 1}, {"targets": 3}, {"targets": "2"}, {"targets": 2.0},
                       {"targets": None}, {"targets": True}, {"targets": 2, "second": 7}, {"entity": 7}):
            with self.subTest(fields=fields):
                older = self.watch_record(4)
                older["watch"].update(fields)
                state = {"paused": False, "last": self.watch_record(), "recent": [older]}
                self.run_backup("invalid watch", farm_record=state)

    def test_bad_watch_cancels_shutdown_before_stopping_game(self):
        last = self.watch_record()
        watch = last["watch"]
        for change in ({"watch": {**watch, "status": "watching"}}, {"watch": {**watch, "status": "checking"}},
                       {"watch": {**watch, "entity": 42}}, {"watch": {**watch, "since": last["start"] - 1}},
                       {"watch": {**watch, "since": last["until"]}}, {"watch": None}, {"finished": True},
                       {"serverCount": 0}, {"serverCount": 5}, {"serverCount": True}, {"exit": "unknown"},
                       {"retreat": {**watch, "moved": 0}}):
            with self.subTest(change=change):
                self.run_backup("invalid watch", farm_record={"paused": False, "last": {**last, **change}})

    def test_damaged_farm_history_cancels_shutdown(self):
        last = self.watch_record()
        older = self.watch_record(4)
        for recent in ([last], [older, older], [self.watch_record(16), older],
                       [self.watch_record(4, "checking")], [{**older, "finished": None}],
                       [self.watch_record(h) for h in (4, 16, 20, 24)], None):
            with self.subTest(recent=recent):
                self.run_backup("invalid watch", farm_record={"paused": False, "last": last, "recent": recent})

    def test_unfinished_farm_report(self):
        self.run_backup("unfinished farm")

    def test_fabric_farm_marker_damaged(self):
        self.run_backup("fabric farm")

    def test_player_arrives_before_stop(self):
        self.run_backup("late login")

    def test_unconfirmed_order_outside_dashboard_page(self):
        self.run_backup("unconfirmed")

    def test_pending_ration_before_stopping_world(self):
        self.run_backup("ration")

    def test_pending_garden_in_sqlite_before_stopping_world(self):
        self.run_backup("garden")

    def test_pending_garden_on_game_server_without_agent_record(self):
        self.run_backup("fabric garden")

    def test_pending_handoff_in_sqlite_before_stopping_world(self):
        self.run_backup("handoff")

    def test_pending_handoff_on_game_server_without_agent_record(self):
        self.run_backup("fabric handoff")

    def test_unsettled_fabric_ration(self):
        self.run_backup("fabric ration")

    def test_unsettled_fabric_delivery(self):
        self.run_backup("fabric receipts")

    def test_unsettled_fabric_gift(self):
        self.run_backup("fabric gifts")

    def test_unsettled_fabric_restock(self):
        self.run_backup("fabric restock")

    def test_fabric_restock_receipt_counter_drift(self):
        self.run_backup("fabric usage")

    def test_fabric_garden_digest_mismatch(self):
        self.run_backup("fabric digest")

    def test_orphan_allowance_without_action(self):
        self.run_backup("orphan hold")

    def test_unsettled_restock_batch(self):
        self.run_backup("pending restock")

    def test_pending_fabric_after_initial_check(self):
        self.run_backup("late fabric")

    def test_complete_offline_snapshot(self):
        self.run_backup("complete")

    def test_source_and_manifest_must_share_the_full_commit(self):
        self.run_backup("wrong source")

    def test_shared_credentials_must_be_recoverable_from_snapshot(self):
        for case in ("linked credentials", "missing agent", "missing credentials", "special shared"):
            with self.subTest(case=case):
                self.run_backup(case)

    def test_linked_world_does_not_pass_by_filename(self):
        self.run_backup("linked world")

    def test_zero_byte_world_does_not_pass_by_filename(self):
        self.run_backup("empty world")

    def test_live_world_metadata_must_be_in_archive(self):
        self.run_backup("missing world")


if __name__ == "__main__":
    unittest.main()
