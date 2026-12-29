#!/usr/bin/env bash
# Run on the Pi before replacing either half of a release. On success both
# services are stopped and stdout contains the private backup directory.
set -Eeuo pipefail
umask 077
version=${1:?supply the incoming version}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
root="$HOME/.local/share/mc-agent-t"
exec 8>"$root/incoming/production-backup.lock"
flock -n 8
db="$root/shared/data/agent.sqlite"
old=$(readlink -e "$root/current")
cd "$old"
previous=$(node -p 'require("./package.json").version')
[[ "$previous" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
incoming="$root/incoming/$(basename "$old")"
archive="mc-agent-t-$previous.tar.gz"
jar="mc-agent-orders-$previous.jar"
manifest="mc-agent-t-$previous.json"
unit="$HOME/.config/systemd/user/mc-agent-t.service"
systemctl --user is-active --quiet mc-agent-t
systemctl is-active --quiet minecraft
test "$(systemctl show minecraft -p Restart --value)" = on-failure
sudo -n test -p /run/minecraft-console/input
test "$(sudo -n find /srv/minecraft/mods -maxdepth 1 -name 'mc-agent-orders*.jar' -printf '%f')" = "$jar"
test -f "$incoming/$archive"
test -f "$incoming/$manifest"
check_idle() {
node --env-file="$root/shared/agent.env" --env-file="$root/shared/credentials.env" dist/apps/cli/main.js status |
  python3 -c '
import json, sys, time
s = json.load(sys.stdin)
farm = s.get("supplies", {}).get("garden", {}).get("farm", {})
if (farm.get("active") or farm.get("serverBusy") or farm.get("blocked")
        or (farm.get("enabled") and (not farm.get("connected") or
            (not farm.get("paused") and (farm.get("windowEnds") or
                farm.get("next", 0) <= time.time() * 1000 + 120000))))):
    sys.exit("farm shift active, imminent or unconfirmed")
if (s["session"]["state"] != "empty" or s["session"]["count"] != 0
        or s["active"] or s["restock"]["batch"] or s["patrol"]["outstanding"] or s.get("pilot", {}).get("pending")
        or s.get("survival", {}).get("rations", {}).get("pending")
        or s.get("supplies", {}).get("garden", {}).get("pending")
        or s.get("supplies", {}).get("garden", {}).get("blocked")
        or s.get("supplies", {}).get("handoff", {}).get("pending")
        or s.get("supplies", {}).get("handoff", {}).get("blocked")):
    sys.exit("production has players, pending work or unconfirmed actions")
'
connections=$(ss -Htn state established '( sport = :25565 )')
test -z "$connections"
}
check_idle
# Check the running server before interruption and repeat against the stopped
# game's actual archive. A receipt can be outstanding on only one side.
check_world() {
  python3 -c '
import hashlib, json, sys, tarfile, uuid
from pathlib import Path, PurePosixPath
jar = sys.argv[1] if len(sys.argv) > 1 else None
required = {"world/level.dat", "mods/" + jar} if jar else set()
garden = {}
seen = set()
found = False


def valid_farm(data):
    if not isinstance(data, dict) or set(data) != {"id", "world", "agent", "version", "policy", "stamp"}:
        return False
    if not all(isinstance(data[k], str) and data[k] for k in ("id", "world", "agent", "version")):
        return False
    try:
        if str(uuid.UUID(data["id"])) != data["id"]:
            return False
    except ValueError:
        return False
    policy, stamp = data["policy"], data["stamp"]
    fields = {"hours", "minute", "duration", "requireSync"}
    switches = {"retreat", "phantomWatch", "phantomPair", "phantomRecheck", "canopyWait"}
    if (not isinstance(policy, dict) or set(policy) - switches != fields
            or not isinstance(stamp, dict) or set(stamp) != {"start", "count"}):
        return False
    hours, minute, duration = policy["hours"], policy["minute"], policy["duration"]
    start, count = stamp["start"], stamp["count"]
    # Check the saved schedule, which may predate the current configuration.
    return (all(type(policy.get(k, False)) is bool for k in switches | {"requireSync"})
            and (policy.get("phantomWatch") is True or
                 not (policy.get("phantomPair") or policy.get("phantomRecheck")))
            and isinstance(hours, list) and 1 <= len(hours) <= 4
            and all(type(h) is int and 0 <= h < 24 for h in hours) and sorted(set(hours)) == hours
            and type(minute) is int and type(duration) is int and 1 <= duration <= 20
            and 0 <= minute <= 60 - duration and type(count) is int and 1 <= count <= len(hours)
            and type(start) is int and start > 0 and start % 60000 == 0
            and (start // 3600000 + 8) % 24 in hours and start // 60000 % 60 == minute)


def check_record(path, raw):
    if path == "garden/pending.json":
        sys.exit("unsettled Fabric garden action")
    if path == "handoffs/pending.json":
        sys.exit("unsettled Fabric handoff")
    data = json.loads(raw)
    if path == "farm-shift.json" and not valid_farm(data):
        sys.exit("invalid Fabric farm shift marker")
    category = path.split("/")[0]
    expected = {"receipts": "delivered", "gifts": "delivered", "handoffs": "received"}
    if category in expected and data.get("status") != expected[category]:
        sys.exit("unsettled Fabric " + category)
    if category == "restock":
        receipts = data["receipts"]
        if "pending" in data or any(r.get("status") != "delivered" for r in receipts.values()):
            sys.exit("unsettled Fabric restock")
        used = 0
        for r in sorted(receipts.values(), key=lambda r: r["used"]):
            n = r["count"]
            used += n
            if not (0 < n <= r["maximum"] <= 64 and r["debited"] == r["deposited"] == n
                    and r["used"] == used and r["rule"] == data["id"] and r["stockAfter"] >= n):
                sys.exit("inconsistent Fabric restock receipt")
        if data["used"] != used:
            sys.exit("inconsistent Fabric restock usage")
    if path == "rations.json" and any(r.get("status") != "claimed" for r in data["claims"].values()):
        sys.exit("unsettled Fabric ration")
    if path == "garden/ledger.json":
        if any(r.get("status") != "verified" for r in data["receipts"]):
            sys.exit("unsettled Fabric garden receipt")
        garden["actual"] = hashlib.sha256(raw).hexdigest()
    if path == "garden/head.json":
        garden["expected"] = data["sha256"]


with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as game:
    for m in game:
        if not (m.isfile() or m.isdir()):
            sys.exit("world archive contains a link or special file")
        name = PurePosixPath(m.name)
        if name.is_absolute() or ".." in name.parts or name in seen:
            sys.exit("unsafe or duplicate game archive member")
        seen.add(name)
        if jar:
            print(m.name + ("/" if m.isdir() else ""))
        if m.name in required:
            if not m.isfile() or m.size == 0:
                sys.exit("missing game data: " + m.name)
            if m.name == "mods/" + jar and game.extractfile(m).read() != Path(jar).read_bytes():
                sys.exit("archive mod does not match the rollback pair")
            required.remove(m.name)
        if name.parts and name.parts[0] == "mc-agent-orders":
            found = True
            if name.as_posix() == "mc-agent-orders/farm-shift.json" and (not m.isfile() or m.size > 4096):
                sys.exit("invalid Fabric farm shift marker file")
            if m.isdir() and name.as_posix() == "mc-agent-orders/garden":
                garden["exists"] = True
            if m.isfile() and name.suffix == ".json":
                check_record("/".join(name.parts[1:]), game.extractfile(m).read())
if required or not found:
    sys.exit("missing game data or Fabric journal")
if garden and (not garden.get("actual") or garden["actual"] != garden.get("expected")):
    sys.exit("Fabric garden ledger digest mismatch")
' "$@"
}
sudo -n tar -cf - -C /srv/minecraft mc-agent-orders | check_world
# Reading a large journal can cross a window boundary. Recheck before any outage.
check_idle
mkdir -p "$root/backups"
backup=$(mktemp -d "$root/backups/pre-v$version-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
restore_services() {
  local rc=$?
  trap - EXIT
  if (( rc != 0 )); then
    echo "Backup incomplete at $backup, restoring the original services" >&2
    sudo -n systemctl start minecraft || echo 'Minecraft restart failed' >&2
    systemctl --user start mc-agent-t || echo 'Agent restart failed' >&2
  fi
  exit "$rc"
}
trap restore_services EXIT
trap 'exit 1' HUP INT TERM
systemctl --user stop mc-agent-t
test "$(systemctl --user show mc-agent-t -p MainPID --value)" = 0
# The dashboard caps its task list at 100. Inspect all persisted tasks after
# the writer exits so a late submission cannot race the final check.
python3 - "$db" <<'PY'
import json, sqlite3, sys
from contextlib import closing
from pathlib import Path


def check_shift(report):
    if (not isinstance(report, dict) or
            any(type(report.get(k)) is not int or report[k] <= 0 for k in ("start", "until", "finished"))
            or report["start"] % 60000 or report["until"] <= report["start"]
            or any(k in report and (type(report[k]) is not int or not 1 <= report[k] <= 4)
                   for k in ("count", "serverCount"))):
        sys.exit("unsettled farm shift")
    incidents = ("unsafe", "hurt", "environment", "hostile", "hostiles", "phantom",
                 "approaching", "watchLost", "watchOccluded", "watchMissing", "watchStale",
                 "watchTimeout", "noRoute", "interrupted",
                 "targetLost", "additional", "deviation", "corridor", "again")
    if "exit" in report and report["exit"] not in ("arrival", *incidents):
        sys.exit("unsettled farm shift exit")
    growth = report.get("growthMs", 0)
    if type(growth) is not int or not 0 <= growth <= report["until"] - report["start"]:
        sys.exit("unsettled farm shift growth")
    if "canopy" in report:
        edge = report["canopy"]
        if (not isinstance(edge, dict) or set(edge) != {"since", "status"}
                or edge["status"] not in ("stopped", "sheltered") or type(edge["since"]) is not int
                or not report["start"] <= edge["since"] < report["until"] or not growth
                or type(report.get("steps")) is not int or report["steps"] <= 0
                or any(key in report and (not isinstance(report[key], dict) or report[key].get("status") != status)
                       for key, status in (("watch", "clear"), ("retreat", "clear"), ("recovery", "ready")))):
            sys.exit("unsettled farm shift canopy")
    # The triggering report may have rotated out of the three-entry history.
    # Check the saved facts, never reconstruct them from the current policy.
    recovery = report.get("recovery")
    if "recovery" in report and (
            not isinstance(recovery, dict) or set(recovery) != {"from", "cause", "status"}
            or type(recovery["from"]) is not int or recovery["from"] <= 0 or recovery["from"] % 60000
            or not 0 < report["start"] - recovery["from"] <= 86400000
            or recovery["cause"] not in incidents or recovery["status"] not in ("ready", "stopped")):
        sys.exit("unsettled farm shift recovery")
    if "watch" in report and "retreat" in report:
        sys.exit("unsettled farm shift with conflicting responses")
    for kind, fields in (("watch", {"since", "status"}), ("retreat", {"since", "status", "moved"})):
        if kind not in report:
            continue
        r = report[kind]
        # Single-target reports omit the count. Never persist either entity ID.
        if kind == "watch" and isinstance(r, dict) and "targets" in r:
            if type(r["targets"]) is not int or r["targets"] != 2:
                sys.exit("unsettled farm shift watch targets")
            fields.add("targets")
        if kind == "watch" and isinstance(r, dict) and "recheck" in r:
            if (r["recheck"] is not True or "targets" in r
                    or not recovery or recovery["cause"] != "watchOccluded"):
                sys.exit("unsettled farm shift visibility recheck")
            fields.add("recheck")
        if (not isinstance(r, dict) or set(r) != fields or r["status"] not in ("stopped", "clear")
                or type(r["since"]) is not int or not report["start"] <= r["since"] < report["until"]
                or type(report.get("steps")) is not int or report["steps"] < 0):
            sys.exit("unsettled farm shift " + kind)
        # A watch can start only on login. Retreat can occur later, after
        # a clear login has already passed its recovery check.
        if kind == "watch" and recovery and recovery["status"] == "ready" and r["status"] != "clear":
            sys.exit("unsettled farm shift recovery watch")
        if kind == "retreat" and (type(r["moved"]) is not int
                or not 0 <= r["moved"] <= min(12, report["steps"] - int("canopy" in report))
                or (r["status"] == "clear" and not r["moved"])):
            sys.exit("unsettled farm shift retreat")


def check_farm(state):
    if not isinstance(state, dict):
        sys.exit("unsettled farm shift record")
    recent = state.get("recent", [])
    if not isinstance(recent, list) or len(recent) > 3 or (recent and "last" not in state):
        sys.exit("unsettled farm shift history")
    if "last" in state:
        previous = None
        for report in [state["last"], *recent]:
            check_shift(report)
            if previous is not None and report["start"] >= previous:
                sys.exit("unsettled farm shift history order")
            previous = report["start"]


with closing(sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True)) as db:
    if db.execute("select 1 from sqlite_master where type='table' and name='settings'").fetchone():
        for key, value in db.execute("select key, json from settings where key like ?", ('["camp.farm",%',)):
            check_farm(json.loads(value))
        for key, value in db.execute("select key, json from settings where key like ?", ('["camp.garden",%',)):
            if json.loads(value).get("pending"):
                sys.exit("unsettled garden action")
        for key, value in db.execute("select key, json from settings where key like ?", ('["camp.handoffs",%',)):
            if json.loads(value).get("pending"):
                sys.exit("unsettled player handoff")
        for key, value in db.execute("select key, json from settings where key like ?", ('["survival.rations",%',)):
            if json.loads(value).get("pending"):
                sys.exit("unsettled ration claim")
    if db.execute("select 1 from sqlite_master where type='table' and name='actions'").fetchone():
        pending = db.execute("select id from actions where state='pending' limit 1").fetchone()
        if pending:
            sys.exit("unsettled production action: " + pending[0])
    if db.execute("select 1 from sqlite_master where type='table' and name='charges'").fetchone():
        if db.execute("select 1 from charges where state='held' limit 1").fetchone():
            sys.exit("unsettled production allowance")
    for row, in db.execute("select json from goals"):
        g = json.loads(row)
        order = g.get("order") or {}
        restock = g.get("restock") or {}
        aid = g.get("assistance") or {}
        if ((restock.get("attempt") is not None and not restock.get("receipt"))
                or (aid.get("attempted") and not aid.get("received") and g["state"] not in ("succeeded", "cancelled", "archived"))
                or g["state"] == "running" or g.get("actionCheckpoint") or g.get("legacyReview") or (g.get("shelter") or {}).get("pending") or (g.get("maintenance") or {}).get("stage") == "attempted"
                or (order.get("attempted") and not order.get("receipt")
                    and g["state"] not in ("succeeded", "cancelled", "archived"))):
            sys.exit("unsettled production goal: " + g["id"])
PY
sudo -n -u minecraft timeout 5 bash -c 'echo "execute unless entity @a run stop" > /run/minecraft-console/input'
for ((n=0; n<70; n++)); do
  [[ "$(systemctl show minecraft -p ActiveState --value)" == inactive ]] && break
  sleep 1
done
test "$(systemctl show minecraft -p ActiveState --value)" = inactive
test "$(systemctl show minecraft -p MainPID --value)" = 0
date -Is > "$backup/stopped-at"
python3 - "$db" <<'PY'
import sqlite3, sys
from contextlib import closing
from pathlib import Path
with closing(sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=rw", uri=True)) as db:
    if db.execute("pragma wal_checkpoint(truncate)").fetchone()[0] != 0:
        sys.exit("SQLite checkpoint busy")
PY
cp -a "$root/shared" "$backup/"
cp -p "$unit" "$incoming/$archive" "$incoming/$manifest" "$backup/"
sudo -n cat "/srv/minecraft/mods/$jar" > "$backup/$jar"
printf '%s\n' "$old" > "$backup/release-path"
sudo -n tar -czf - -C /srv/minecraft world config mods mc-agent-orders EasyAuth server.properties ops.json whitelist.json banned-ips.json banned-players.json usercache.json > "$backup/minecraft.tgz"
cd "$backup"
tar -tzf minecraft.tgz > /dev/null
check_world "$jar" < minecraft.tgz > minecraft.index
python3 - "$backup/shared/data/agent.sqlite" "$manifest" "$previous" "$archive" "$jar" <<'PY'
import hashlib, json, re, sqlite3, sys, tarfile
from itertools import chain
from pathlib import Path
dbpath, manifest, version, archive, jar = sys.argv[1:]
# cp -a preserves links. A snapshot that reads the live shared directory via
# a link can pass SQLite integrity checks and still be impossible to restore.
shared = Path.cwd() / "shared"
for path in chain((shared,), shared.rglob("*")):
    if path.is_symlink():
        sys.exit("shared backup contains an unverified symlink: " + str(path.relative_to(Path.cwd())))
    if not (path.is_file() or path.is_dir()):
        sys.exit("shared backup contains a special file: " + str(path.relative_to(Path.cwd())))
# The systemd unit loads both files, including an empty credentials.env.
for name in ("agent.env", "credentials.env"):
    if not (shared / name).is_file():
        sys.exit("missing shared configuration: " + name)
from contextlib import closing
with closing(sqlite3.connect(Path(dbpath).as_uri() + "?mode=ro", uri=True)) as db:
    if db.execute("pragma integrity_check").fetchall() != [("ok",)]:
        sys.exit("backup database damaged")
m = json.loads(Path(manifest).read_text())
commit = m.get("commit", "")
release = Path(Path("release-path").read_text().strip()).name
digests = {entry["file"]: entry["sha256"] for entry in m["artifacts"]}
if (m["version"] != version or not re.fullmatch(r"[0-9a-f]{40}", commit)
        or release != "v" + version + "-" + commit[:7]
        or len(m["artifacts"]) != 2 or set(digests) != {archive, jar}):
    sys.exit("previous release manifest mismatch")
with tarfile.open(archive, "r:gz") as src:
    if src.pax_headers.get("comment") != commit:
        sys.exit("previous source archive commit mismatch")
for name, expected in digests.items():
    with open(name, "rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != expected:
            sys.exit("previous release checksum mismatch: " + name)
PY
find shared -type f -print0 | sort -z | xargs -0 sha256sum > shared.sha256
sha256sum minecraft.tgz "$archive" "$jar" "$manifest" release-path mc-agent-t.service shared.sha256 > backup.sha256
sha256sum --check --status backup.sha256
sha256sum --check --status shared.sha256
printf '%s\n' "$backup"
