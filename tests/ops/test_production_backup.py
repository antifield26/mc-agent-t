"""Linux operator regression checks, using simulated services and a temporary DB."""
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "backup-production.sh"


@unittest.skipUnless(sys.platform.startswith("linux"), "production uses Linux systemd")
class BackupGuards(unittest.TestCase):
    def run_backup(self, scenario):
        with tempfile.TemporaryDirectory() as temp:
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
            if scenario == "linked credentials":
                secret = home / "outside-shared-fixture"
                secret.touch()
                (root / "shared/credentials.env").symlink_to(secret)
            with sqlite3.connect(data / "agent.sqlite") as db:
                db.execute("create table goals (json text not null)")
                if scenario in ("handoff", "garden"):
                    db.execute("create table settings (key text primary key, json text not null)")
                    db.execute("insert into settings values (?,?)", (
                        json.dumps(["camp." + ("handoffs" if scenario == "handoff" else "garden"), "fixture", "worker"]), '{"pending":{"terms":{}}}'))
                if scenario == "ration":
                    db.execute("create table settings (key text primary key, json text not null)")
                    db.execute("insert into settings values (?,?)", (
                        '["survival.rations","fixture","worker"]', '{"pending":{"id":"claim"}}'))
                if scenario == "unconfirmed":
                    g = {"id": "older-order", "state": "paused", "order": {"attempted": True}}
                    db.execute("insert into goals values (?)", (json.dumps(g),))
                db.executemany("insert into goals values (?)", [('{"state":"succeeded"}',)] * 101)

            if scenario in ("fabric handoff", "fabric garden"):
                journal = home / "minecraft/mc-agent-orders" / ("garden" if scenario == "fabric garden" else "handoffs")
                journal.mkdir(parents=True)
                (journal / "pending.json").write_text('{"status":"prepared"}')
            if scenario == "late login":
                (home / "late-login").touch()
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
  "-n tar "*) cd "$HOME/minecraft" || exit 1
    mkdir -p mc-agent-orders
    tar -czf - world mods mc-agent-orders ;;
esac""",
                "node": """if [ "$1" = -p ]; then echo 0.8.0; else
echo '{"active":null,"session":{"count":0,"state":"empty"},"restock":{"batch":null},"patrol":{"outstanding":[]}}'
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
            self.assertIn("systemctl --user stop mc-agent-t", calls)
            self.assertEqual("execute unless entity @a run stop" in calls, scenario not in ("unconfirmed", "ration", "handoff", "garden"))
            if scenario == "complete":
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
            if scenario == "garden":
                self.assertIn("unsettled garden action", result.stderr)
            if scenario == "fabric garden":
                self.assertIn("unsettled Fabric garden action", result.stderr)
            if scenario == "handoff":
                self.assertIn("unsettled player handoff", result.stderr)
            if scenario == "fabric handoff":
                self.assertIn("unsettled Fabric handoff", result.stderr)
            if scenario == "ration":
                self.assertIn("unsettled ration claim", result.stderr)
            if scenario == "unconfirmed":
                self.assertIn("older-order", result.stderr)
            if scenario == "wrong source":
                self.assertIn("archive commit mismatch", result.stderr)
            if scenario == "linked credentials":
                self.assertIn("unverified symlink", result.stderr)
            if scenario == "linked world":
                self.assertIn("link or special file", result.stderr)
            if scenario == "empty world":
                self.assertIn("missing game data", result.stderr)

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

    def test_complete_offline_snapshot(self):
        self.run_backup("complete")

    def test_source_and_manifest_must_share_the_full_commit(self):
        self.run_backup("wrong source")

    def test_shared_credentials_must_be_recoverable_from_snapshot(self):
        self.run_backup("linked credentials")

    def test_linked_world_does_not_pass_by_filename(self):
        self.run_backup("linked world")

    def test_zero_byte_world_does_not_pass_by_filename(self):
        self.run_backup("empty world")

    def test_live_world_metadata_must_be_in_archive(self):
        self.run_backup("missing world")


if __name__ == "__main__":
    unittest.main()
