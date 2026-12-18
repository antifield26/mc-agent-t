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
node --env-file="$root/shared/agent.env" --env-file="$root/shared/credentials.env" dist/apps/cli/main.js status |
  python3 -c '
import json, sys
s = json.load(sys.stdin)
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
with sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True) as db:
    if db.execute("select 1 from sqlite_master where type='table' and name='settings'").fetchone():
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
    for row, in db.execute("select json from goals"):
        g = json.loads(row)
        order = g.get("order") or {}
        if (g["state"] == "running" or g.get("actionCheckpoint") or g.get("legacyReview") or (g.get("shelter") or {}).get("pending") or (g.get("maintenance") or {}).get("stage") == "attempted"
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
with sqlite3.connect("file:" + sys.argv[1] + "?mode=rw", uri=True) as db:
    if db.execute("pragma wal_checkpoint(truncate)").fetchone()[0] != 0:
        sys.exit("SQLite checkpoint busy")
PY
cp -a "$root/shared" "$backup/"
cp -p "$unit" "$incoming/$archive" "$incoming/$manifest" "$backup/"
sudo -n cat "/srv/minecraft/mods/$jar" > "$backup/$jar"
printf '%s\n' "$old" > "$backup/release-path"
sudo -n tar -czf - -C /srv/minecraft world config mods mc-agent-orders EasyAuth server.properties ops.json whitelist.json banned-ips.json banned-players.json usercache.json > "$backup/minecraft.tgz"
cd "$backup"
tar -tzf minecraft.tgz > minecraft.index
grep -Fxq "world/level.dat" minecraft.index
grep -Fxq "mods/$jar" minecraft.index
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
# A tar entry by name does not establish that it contains the actual data.
with tarfile.open("minecraft.tgz", "r:gz") as game:
    if "mc-agent-orders/garden/pending.json" in game.getnames():
        sys.exit("unsettled Fabric garden action")
    if "mc-agent-orders/handoffs/pending.json" in game.getnames():
        sys.exit("unsettled Fabric handoff")
    if any(not (m.isfile() or m.isdir()) for m in game):
        sys.exit("world archive contains a link or special file")
    for name in ("world/level.dat", "mods/" + jar):
        m = game.getmember(name)
        if not m.isfile() or m.size == 0:
            sys.exit("missing game data: " + name)
    with game.extractfile("mods/" + jar) as stream:
        if hashlib.file_digest(stream, "sha256").digest() != hashlib.sha256(Path(jar).read_bytes()).digest():
            sys.exit("archive mod does not match the rollback pair")
with sqlite3.connect(Path(dbpath).as_uri() + "?mode=ro", uri=True) as db:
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
