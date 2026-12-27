#!/usr/bin/env bash
# the fake scripts are single-quoted on purpose
# shellcheck disable=SC2016
# fff-migrate-h4 (w8946; made safe to retry by w9964), no root and no VM: run by lint.sh.
#  1-2. dry-run: scratch under $FFF_ROOT, cleaned on success and failure under set -u, stale /var/tmp scratch removed.
#  3.   dry-run catches a port another cell holds (w9964: 7411 was cell legal's) and names the free one; without --port
#       it takes the free one; apply refuses the held port before anything stops.
#  4.   the two-pass apply: the first backup pass while the portal runs, the final pass (what changed) while it is
#       stopped; both parts restore to the hub as it was at the stop; the downtime is recorded.
#  4b.  the computers: refused until each is named; the result and status name those not connected yet (w11545).
#  5.   a failure forced at every stage of run-request: the portal runs again, the watchdog is resumed, the hub's
#       config/ and data/ are as before, a cell this run made is archived, the result names the stage. Real failures
#       too: errexit deep in a function (w9964's "started: unbound variable"), a half-done split, a port taken mid-run,
#       a sha256 mismatch, a portal that never answers.
#  6.   an earlier try's hub secret is reused; a bad one fails the checks.
#  5c.  the watch over the new cell (w11540): one that restarts, is killed for memory, nears its cap or stops answering
#       is undone before the portal starts; after that it is reported and nothing is put back.
#  7.   rollback, status, and fff-cell check / free-port themselves.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=deploy/vm/guest
REAL_CELL=$PWD/$G/fff-cell
REAL_NODE=$(command -v node) || { echo "FAIL: node is required"; exit 1; }
REAL_COMPUTERS=$PWD/server/h4Computers.ts
fail() { echo "FAIL: $*"; exit 1; }
matches() { grep "$@" >/dev/null; }
tmp=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/fff-migrate-h4-test.XXXXXX")" && pwd -P) # the real path: data_write refuses a path through a link (macOS: /var -> /private/var)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/tmp"
export TMPDIR=$tmp/tmp # what a run cut off by SIGKILL leaves goes with this test

# GNU tar: the two-pass backup needs --listed-incremental. CI (ubuntu) has it as tar; on a Mac set FFF_TEST_GNU_TAR.
gnu_tar=""
for t in "${FFF_TEST_GNU_TAR:-}" tar gtar; do
  [ -n "$t" ] || continue
  if "$t" --version 2>/dev/null | grep -qi 'gnu tar'; then gnu_tar=$(command -v "$t"); break; fi
done
if [ -n "$gnu_tar" ]; then ln -sf "$gnu_tar" "$tmp/bin/tar"; fi
# GNU cp, mv, chown and chmod (cp -al, mv -T, --reference): on a Mac set FFF_TEST_GNU_COREUTILS to the folder that has them.
for t in cp mv chown chmod; do
  [ -z "${FFF_TEST_GNU_COREUTILS:-}" ] || ln -sf "$FFF_TEST_GNU_COREUTILS/$t" "$tmp/bin/$t"
done
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

# Fake ss: a listener only on $FAKE_SS_LISTEN.
cat >"$tmp/bin/ss" <<'EOF'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in "sport = :${FAKE_SS_LISTEN:-none}") echo "LISTEN 0 511 127.0.0.1:$FAKE_SS_LISTEN 0.0.0.0:* users:((\"python3\",pid=1,fd=3))" ;; esac
done
EOF

# Fake systemctl: active units are files in $UNITS; logs every call to $SC_LOG. On stop of the portal it can play the
# portal's last writes ($FAKE_STOP_WRITES: a late file, a deletion) so the final backup pass has something to take.
cat >"$tmp/bin/fake-systemctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$SC_LOG"
cmd=${1:-}
shift || true
case "$cmd" in
  is-active) [ "${1:-}" = --quiet ] && shift; [ -f "$UNITS/$1" ] ;;
  stop)
    if [ "$1" = fff-portal.service ] && [ -f "$UNITS/$1" ] && [ -n "${FAKE_STOP_WRITES:-}" ]; then
      printf 'late\n' >"$FAKE_STOP_WRITES/data/late.json"
      rm -f "$FAKE_STOP_WRITES/data/gone.json"
    fi
    rm -f "$UNITS/$1" ;;
  start) [ "${1:-}" = --no-block ] && shift; touch "$UNITS/$1" ;;
  show)
    unit=${*: -1} up=inactive
    [ ! -f "$UNITS/$unit" ] || up=active
    # $FAKE_CELL_RESTARTS: systemd restarted the cell that often; with $FAKE_CELL_LATE only once the portal is back.
    n=${FAKE_CELL_RESTARTS:-0}
    [ -z "${FAKE_CELL_LATE:-}" ] || [ -f "$UNITS/fff-portal.service" ] || n=0
    case "$*" in
      *NRestarts*) echo "$n" ;;
      *MainPID*) echo 4242 ;;
      *ControlGroup*) echo "/$unit" ;;
      *"-p Result"*) echo success ;;
      *) echo "$up" ;;
    esac ;;
esac
EOF

# Fake systemd-run: logs its arguments to $SR_LOG, then runs what follows -- (as --scope does: same cwd, env and stdio).
cat >"$tmp/bin/fake-systemd-run" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$SR_LOG"
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
exec "$@"
EOF

# Fake curl: /api/health answers while the unit for that port is active ($FAKE_CURL_DOWN: never).
cat >"$tmp/bin/fake-curl" <<'EOF'
#!/usr/bin/env bash
[ -z "${FAKE_CURL_DOWN:-}" ] || exit 7
# $FAKE_CELL_SILENT N: the cell (7412) answers N times, then never.
if [ -n "${FAKE_CELL_SILENT:-}" ] && [[ $* == *:7412/* ]]; then
  echo x >>"$UNITS/../cell-asked"
  [ "$(wc -l <"$UNITS/../cell-asked")" -le "$FAKE_CELL_SILENT" ] || exit 7
fi
printf '{"ok":true,"sha":"abc1234"}\n'
EOF

# Fake fff-ops-ssh: the remote command with $REMOTE as HOME. $FAKE_SSH_FAIL: unreachable. $FAKE_SSH_BADSHA: the remote
# answers a wrong sha256. $FAKE_SSH_TAKE_PORT: while part 0 is sent, another cell takes that port (cell "late").
cat >"$tmp/bin/fake-ops-ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
target=$1; shift
echo "ssh $target: $*" >>"$SSH_LOG"
[ -z "${FAKE_SSH_FAIL:-}" ] || { echo "ssh: connect to host $target: No route to host" >&2; exit 255; }
case "$*" in
  *".0.tar.gz.part"*)
    if [ -n "${FAKE_SSH_TAKE_PORT:-}" ]; then
      mkdir -p "$CELLS_ETC/late"
      printf '{"id":"late","port":%s,"state":"active"}\n' "$FAKE_SSH_TAKE_PORT" >"$CELLS_ETC/late/cell.json"
    fi ;;
esac
if [ -n "${FAKE_SSH_BADSHA:-}" ] && [[ $* == *tar.gz.part* ]]; then
  HOME="$REMOTE" bash -c "$*" | sed '2s/^[0-9a-f]*/0000000000000000000000000000000000000000000000000000000000000000/'
else
  HOME="$REMOTE" bash -c "$*"
fi
EOF

# Fake node. h4FinalFactoryCell.ts HUB CELL --apply: the split as the real one makes it, by new files, temp+rename
# and deletions in the hub: moves data/ff-only.json to the cell, rewrites config.json, writes the marker.
# $FAKE_SPLIT_FAIL=partial: dies half way (the hub has lost ff-only.json, the marker is not written). Live runs refuse
# alive.json. --on-copy runs must be in $FFF_ROOT/.h4-dryrun.*/hub and never see the excluded folders.
# vaultCli.ts verify fails on the live vaults with $FAKE_VERIFY_FAIL_LIVE, everywhere with $FAKE_VERIFY_FAIL.
cat >"$tmp/bin/node" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$NODE_LOG"
case "${1:-}" in
  server/h4Computers.ts) shift; exec "$REAL_NODE" "$REAL_COMPUTERS" "$@" ;; # the real one: it only reads
  server/h4FinalFactoryCell.ts)
    if [ "${2:-}" = --join-undo ]; then
      [ -z "${FAKE_UNDO_HANG:-}" ] || { touch "$FAKE_UNDO_HANG"; sleep 30; }
      for j in "$3"/.h4-join-*/journal.json; do # only what ran on that snapshot, and the journal stays, as in h4Join.ts
        if [ ! -f "$j" ] || [ "$(jq -r .snapshot "$j")" != "$5" ] || [ "$(jq -r .phase "$j")" = undone ]; then continue; fi
        rm -f "$3/home/joined.txt"
        jq '.phase = "undone"' "$j" >"$j.new"
        mv "$j.new" "$j"
      done
      exit 0
    fi
    if [ "${2:-}" = --join ]; then
      case "$3 $*" in
        */.h4-dryrun.*/hub\ *--on-copy*) [ "${FAKE_JOIN_FAIL:-}" != copy ] || { echo "h4FinalFactoryCell: the cell's work.json cannot be read as JSON" >&2; exit 1; } ;;
        *) [ -z "${FAKE_JOIN_LOG:-}" ] || { mkdir -p "$3/data/h4-duplicates"; echo '{"state":"removed"}' >"$3/data/h4-duplicates/removed.jsonl"; }
          [ "${FAKE_JOIN_FAIL:-}" != live ] || { mkdir -p "$3/.h4-join-x"; echo joined >"$3/home/joined.txt"; printf '{"phase":"placing","snapshot":"%s"}' "${*: -1}" >"$3/.h4-join-x/journal.json"; rm -f "$3/data/h4-final-factory-cell.md"; echo "fake join died" >&2; exit 1; } ;;
      esac
      exit 0
    fi
    hub=$2 cell=$3
    copy=0
    for a in "$@"; do [ "$a" != --on-copy ] || copy=1; done
    if [ "$copy" = 1 ]; then
      case "$hub" in */.h4-dryrun.*/hub) ;; *) echo "unexpected scratch path: $hub" >&2; exit 2 ;; esac
      for x in attachments agy-home backups unit-watchdog.json; do
        [ ! -e "$hub/data/$x" ] || { echo "dry-run copied data/$x" >&2; exit 7; }
      done
    else
      [ ! -f "$hub/data/alive.json" ] || { echo "alive.json still exists" >&2; exit 9; }
    fi
    mkdir -p "$cell/config" "$cell/data"
    [ ! -f "$hub/data/ff-only.json" ] || cp "$hub/data/ff-only.json" "$cell/data/ff-only.json"
    rm -f "$hub/data/ff-only.json"
    # $FAKE_PROJECTS: the project record the real split writes for --computers.
    [ -z "${FAKE_PROJECTS:-}" ] || printf '%s\n' "$FAKE_PROJECTS" >"$hub/data/projects.json"
    if [ "$copy" = 0 ] && [ "${FAKE_SPLIT_FAIL:-}" = partial ]; then echo "fake split died half way" >&2; exit 1; fi
    if [ "$copy" = 0 ] && [ -n "${FAKE_SPLIT_HANG:-}" ]; then # DIR: say so, wait for DIR/split-release, then fail
      touch "$FAKE_SPLIT_HANG/split-started"
      for _ in $(seq 150); do [ ! -e "$FAKE_SPLIT_HANG/split-release" ] || break; sleep 0.1; done
      echo "fake split released" >&2; exit 1
    fi
    port=7412
    while [ $# -gt 0 ]; do [ "$1" != --port ] || port=$2; shift; done
    jq --argjson port "$port" '.port = $port' "$hub/config/config.json" >"$cell/config/config.json"
    cp "$hub/data/vault.json" "$cell/data/vault.json"
    jq '. + {split: true}' "$hub/config/config.json" >"$hub/config/.config.json.tmp"
    mv "$hub/config/.config.json.tmp" "$hub/config/config.json"
    printf 'split\n' >"$hub/data/h4-final-factory-cell.md"
    ;;
  server/h4Reports.ts | server/h4CopyFiles.ts)
    [ -z "${FAKE_NODE_KILLED:-}" ] || kill -9 $$
    [[ $2 == */srv/fff ]] && [ "$3" = "$2/projects/final-factory" ] || { echo "unexpected roots: $*" >&2; exit 2; }
    echo '{"toRestore": 3}'
    ;;
  server/h4Chats.ts) # the archive's own rules are server/h4Chats.test.ts's; here: what is listed and fetched
    [[ $2 == */srv/fff ]] && [ "$3" = "$2/projects/final-factory" ] || { echo "unexpected roots: $*" >&2; exit 2; }
    [ "$4" = --undo ] || cat "$5"/*.list >"$CHATS_SEEN.list"
    case "$4" in
      --check) echo '{"toRestore": 1}' ;;
      --plan) printf '%s\n' data/transcripts/s-gone.jsonl data/uploads/s-gone/p1.png >"$5/0.names" ;;
      --apply) (cd "$5/0" && find . -type f | sort) >"$CHATS_SEEN.files"; cat "$5/0/data/transcripts/s-gone.jsonl" >"$CHATS_SEEN.text" ;;
    esac
    ;;
  server/vaultCli.ts)
    file=${*: -1}
    [ -z "${FAKE_VERIFY_FAIL:-}" ] || { echo "fake vault verify failed" >&2; exit 1; }
    case "$file" in */.h4-dryrun.*) ;; *) [ -z "${FAKE_VERIFY_FAIL_LIVE:-}" ] || { echo "fake live vault verify failed" >&2; exit 1; } ;; esac
    ;;
esac
EOF

# Fake fff-cell: check and free-port are the real ones (the port rules under test); create and archive are played on
# the fake /etc/fff/cells. create refuses a port the real check refuses, as the real create does.
cat >"$tmp/bin/fake-fff-cell" <<EOF
#!/usr/bin/env bash
set -euo pipefail
echo "\$*" >>"\$CELL_LOG"
case "\$1" in
  check | free-port | memory-for) exec bash "$REAL_CELL" "\$@" ;;
  create)
    id=\$2 port="" start=1
    shift 2
    while [ \$# -gt 0 ]; do case "\$1" in --port) port=\$2; shift ;; --no-start) start=0 ;; esac; shift; done
    bash "$REAL_CELL" check "\$id" --port "\$port" >/dev/null
    [ -z "\${FAKE_CREATE_FAIL:-}" ] || { echo "fake create failed" >&2; exit 1; }
    mkdir -p "\$FFF_CELLS_ETC/\$id" "\$CELL_ROOT_BASE/\$id/config" "\$CELL_ROOT_BASE/\$id/data"
    printf '{"id":"%s","port":%s,"state":"active"}\n' "\$id" "\$port" >"\$FFF_CELLS_ETC/\$id/cell.json"
    printf 'cell-key\n' >"\$FFF_CELLS_ETC/\$id/vault.key"
    [ "\$start" = 0 ] || touch "\$UNITS/fff-cell@\$id.service"
    ;;
  archive)
    jq '.state = "archived"' "\$FFF_CELLS_ETC/\$2/cell.json" >"\$FFF_CELLS_ETC/\$2/cell.json.t"
    mv "\$FFF_CELLS_ETC/\$2/cell.json.t" "\$FFF_CELLS_ETC/\$2/cell.json"
    ;;
esac
EOF
find "$tmp/bin" -type f -exec chmod +x {} + # not through the link to tar
printf 'dummy-vault-key\n' >"$tmp/vault.key"

# world NAME: a fresh hub (FFF_ROOT, /etc/fff/cells with cell legal on 7411, run dir, remote home, logs). Sets W.
world() {
  W=$tmp/$1
  local r=$W/srv/fff
  mkdir -p "$r/config" "$r/data/attachments" "$r/data/agy-home/s1" "$r/data/backups" "$r/secrets" "$r/home/.claude/projects" \
    "$r/app/current/server" "$W/etc/legal" "$W/run" "$W/lib" "$W/remote" "$W/units"
  : >"$r/app/current/server/h4FinalFactoryCell.ts"
  : >"$r/app/current/server/vaultCli.ts"
  : >"$r/app/current/server/h4Computers.ts"
  printf '{"port":7410,"publicUrl":"https://fff.example.ts.net"}\n' >"$r/config/config.json"
  printf '{"entries":{}}\n' >"$r/data/vault.json"
  printf '{"ff":1}\n' >"$r/data/ff-only.json"
  printf 'to be deleted at the stop\n' >"$r/data/gone.json"
  printf '{"pid":123}\n' >"$r/data/alive.json"
  printf 'big-upload\n' >"$r/data/attachments/big.bin"
  printf 'ephemeral-token\n' >"$r/data/agy-home/s1/antigravity-oauth-token"
  printf 'old-backup\n' >"$r/data/backups/old.json"
  printf '{"schema":1}\n' >"$r/data/unit-watchdog.json"
  mkdir -p "$r/data/transcripts"
  printf 'what it said\n' >"$r/data/transcripts/s-gone.jsonl"
  mkdir -p "$r/data/uploads/s-gone"
  echo picture >"$r/data/uploads/s-gone/p1.png"
  printf 'still there\n' >"$r/data/transcripts/s-kept.jsonl"
  printf 'secret-value\n' >"$r/secrets/token"
  printf 'session-data\n' >"$r/home/.claude/projects/s1.jsonl"
  printf '{"id":"legal","port":7411,"state":"active"}\n' >"$W/etc/legal/cell.json"
  cp "$G/lib.sh" "$G/fff.conf.example" "$W/lib/"
  cp "$tmp/bin/fake-fff-cell" "$W/lib/fff-cell"
  printf '#!/usr/bin/env bash\necho "$*" >>"%s"\n' "$W/views.log" >"$W/lib/fff-agent-views"
  printf '#!/usr/bin/env bash\nexit 1\n' >"$W/lib/fff-backup"
  chmod +x "$W/lib/"*
  printf 'FFF_ROOT=%q\nFFF_USER=%q\nFFF_PORT=7410\nBACKUP_SSH_TARGET=%s\n' "$r" "$(id -un)" "${2:-}" >"$W/fff.conf"
  touch "$W/units/fff-portal.service"
  # The VM's memory, and the cell's own cgroup: 500 MB in use of a cap of 1,024.
  printf 'MemTotal: 8000000 kB\nMemAvailable: 6000000 kB\n' >"$W/meminfo"
  mkdir -p "$W/cgroup/fff-cell@final-factory.service"
  cell_memory 500 0
}
# cell_memory MB KILLS: what the cell's cgroup reads.
cell_memory() {
  local d=$W/cgroup/fff-cell@final-factory.service
  printf 'anon %s\nfile 1048576\n' "$(($1 * 1048576))" >"$d/memory.stat"
  echo $((1024 * 1048576)) >"$d/memory.max"
  printf 'oom 0\noom_kill %s\n' "$2" >"$d/memory.events"
}

# h4 ARGS...: fff-migrate-h4 in world $W.
h4() {
  FFF_TEST_NOROOT=1 FFF_LIB=$W/lib FFF_CONF=$W/fff.conf FFF_VAULT_KEY=$tmp/vault.key FFF_CELLS_ETC=$W/etc \
    FFF_RUN_DIR=$W/run FFF_SYSTEMCTL=$tmp/bin/fake-systemctl FFF_CURL=$tmp/bin/fake-curl FFF_SYSTEMD_RUN=$tmp/bin/fake-systemd-run SR_LOG=$W/sr.log \
    FFF_OPS_SSH_WRAPPER=${SSH_WRAPPER:-$tmp/bin/fake-ops-ssh} FFF_PATH_PREFIX=$tmp/bin FFF_H4_HEALTH_TIMEOUT_SEC=2 \
    FFF_H4_WATCH_SEC=1 FFF_H4_WATCH_AFTER_SEC=1 FFF_H4_WATCH_STEP_SEC=1 FFF_H4_WATCH_MISS_SEC=2 FFF_MEMINFO=$W/meminfo FFF_CGROUP_ROOT=$W/cgroup \
    FFF_H4_LEGACY_SCRATCH=$W/legacy-var-tmp \
    REAL_NODE=$REAL_NODE REAL_COMPUTERS=$REAL_COMPUTERS UNITS=$W/units SC_LOG=$W/sc.log SSH_LOG=$W/ssh.log NODE_LOG=$W/node.log CHATS_SEEN=$W/chats CELL_LOG=$W/cell.log \
    REMOTE=$W/remote CELLS_ETC=$W/etc CELL_ROOT_BASE=$W/srv/fff/projects \
    bash "$G/fff-migrate-h4" "$@" 2>&1
}
res() { jq -r "$1" "$W/srv/fff/data/migrate-h4.result.json"; }
# hub_sum: the hub's config/ and data/ as the split and its undo see them (minus the run's own result and messages).
hub_sum() {
  (cd "$W/srv/fff" && find config data -type f ! -name 'migrate-h4*' ! -name '.migrate-h4*' ! -name alive.json \
    ! -path 'data/orchestrator-inbox/*' -print | LC_ALL=C sort | while IFS= read -r f; do printf '%s ' "$f"; sha256sum <"$f"; done)
}
no_unbound() { ! printf '%s\n' "$1" | matches -i "unbound variable" || fail "$2: unbound variable: $1"; }

# ---- 1-2. dry-run scratch ----
world dry biscuit
mkdir -p "$W/legacy-var-tmp/hub"
out=$(h4 dry-run --agy-owner hub) || fail "dry-run failed: $out"
no_unbound "$out" "dry-run success"
printf '%s\n' "$out" | matches -F "ALL CHECKS PASSED" || fail "missing pass message: $out"
[ ! -e "$W/legacy-var-tmp" ] || fail "stale legacy scratch was not removed"
[ -z "$(find "$W/srv/fff" -maxdepth 1 -name '.h4-*' -print)" ] || fail "scratch left behind after success"
matches -F "server/h4FinalFactoryCell.ts $W/srv/fff/.h4-dryrun." "$W/node.log" || fail "split not run on the scratch copy: $(cat "$W/node.log")"
matches -F "server/h4FinalFactoryCell.ts --join $W/srv/fff/.h4-dryrun." "$W/node.log" || fail "--join not run on the copy"
matches -F "server/vaultCli.ts verify" "$W/node.log" || fail "vaultCli.ts verify not called"
[ -f "$W/srv/fff/data/ff-only.json" ] && [ -f "$W/srv/fff/data/alive.json" ] || fail "dry-run changed live data"
{ [ -f "$W/units/fff-portal.service" ] && ! matches -F stop "$W/sc.log" 2>/dev/null; } || fail "dry-run stopped something"
echo "ok: dry-run uses \$FFF_ROOT scratch, removes stale legacy dir, cleans up under set -u, changes nothing live"

# w8946: the copy check's writes (the snapshot's extract, the split and --join on the copy) run in a scope capped at
# 40 MB/s on $FFF_ROOT's disk; nothing else does (the steps while the portal is stopped stay at full speed).
[ "$(grep -c -F -- "-p IOWriteBandwidthMax=$W/srv/fff 40M -- " "$W/sr.log")" = 3 ] || fail "copy check writes not capped: $(cat "$W/sr.log")"
matches -F -- "-- tar -C $W/srv/fff/.h4-dryrun." "$W/sr.log" || fail "the snapshot extract is not capped: $(cat "$W/sr.log")"
matches -F -- "-- node server/h4FinalFactoryCell.ts $W/srv/fff/.h4-dryrun." "$W/sr.log" || fail "the split on the copy is not capped"
matches -F -- "-- node server/h4FinalFactoryCell.ts --join $W/srv/fff/.h4-dryrun." "$W/sr.log" || fail "--join on the copy is not capped"
rm -f "$W/sr.log"
cp "$W/fff.conf" "$W/fff.conf.before-cap"
echo H4_COPY_WRITE_MBPS=0 >>"$W/fff.conf"
out=$(h4 dry-run --agy-owner hub) || fail "dry-run with the cap off failed: $out"
! matches -F -- IOWriteBandwidthMax "$W/sr.log" || fail "H4_COPY_WRITE_MBPS=0 still caps the writes: $(cat "$W/sr.log")"
[ "$(grep -c -F -- "-p MemoryMax=3G -- " "$W/sr.log")" = 3 ] || fail "the memory cap went with the write cap: $(cat "$W/sr.log")"
echo H4_COPY_WRITE_MBPS=25 >>"$W/fff.conf"
out=$(h4 dry-run --agy-owner hub) || fail "dry-run at 25 MB/s failed: $out"
mv "$W/fff.conf.before-cap" "$W/fff.conf"
matches -F -- "IOWriteBandwidthMax=$W/srv/fff 25M" "$W/sr.log" || fail "fff.conf's H4_COPY_WRITE_MBPS not used: $(cat "$W/sr.log")"
printf '%s\n' "$out" | matches -F "writes capped at 25 MB/s" || fail "the log does not name the cap: $out"
echo "ok: the copy check's writes are capped (H4_COPY_WRITE_MBPS, default 40; 0 is off)"

mkdir -p "$W/legacy-var-tmp/hub"
if out=$(FAKE_VERIFY_FAIL=1 h4 dry-run); then fail "dry-run passed though a vault failed to verify: $out"; fi
no_unbound "$out" "dry-run failure"
printf '%s\n' "$out" | matches -F "CHECK(S) FAILED" || fail "dry-run failure not reported as a failed check: $out"
[ ! -e "$W/legacy-var-tmp" ] || fail "stale legacy scratch was not removed before failure"
[ -z "$(find "$W/srv/fff" -maxdepth 1 -name '.h4-*' -print)" ] || fail "scratch left behind after failure"
echo "ok: dry-run failure cleans up scratch under set -u without unbound variable"

# ---- 3. the port (w9964: port 7411 is cell legal's) ----
if out=$(h4 dry-run --port 7411); then fail "dry-run passed with port 7411, cell legal's: $out"; fi
printf '%s\n' "$out" | matches -F "check: FAIL fff-cell check: port 7411 is cell legal's (7412 is free)" || fail "dry-run did not name the clash and the free port: $out"
printf '%s\n' "$out" | matches -F "the first: fff-cell check: port 7411" || fail "dry-run summary does not lead with the port: $out"
out=$(h4 dry-run) || fail "dry-run without --port failed: $out"
printf '%s\n' "$out" | matches -F "the apply would take port 7412" || fail "dry-run did not pick the free port 7412: $out"
matches -F -- "--port 7412" "$W/node.log" || fail "the copy split did not use the picked port"
out=$(FAKE_SS_LISTEN=7412 h4 dry-run) || fail "dry-run with 7412 listened on failed: $out"
printf '%s\n' "$out" | matches -F "the apply would take port 7413" || fail "dry-run took a port something listens on: $out"
if out=$(h4 dry-run --public-url https://other.example/p/legal); then fail "dry-run passed a URL fff-cell create refuses"; fi
printf '%s\n' "$out" | matches -F -- "--public-url is exactly" || fail "URL check not mirrored: $out"
if out=$(h4 apply --no-wait --port 7411 --backup-target biscuit --by ben); then fail "apply --port 7411 was accepted: $out"; fi
printf '%s\n' "$out" | matches -F "port 7411 is cell legal's (7412 is free)" || fail "apply did not name the free port: $out"
[ ! -f "$W/srv/fff/data/migrate-h4.request" ] || fail "a request was written for a held port"
# A request naming the held port (written before w9964) is refused by the pre-flight, the portal never stopped.
jq -n '{action: "apply", port: 7411, publicUrl: "https://fff.example.ts.net/p/final-factory", agyOwner: "hub", backupTarget: "biscuit", backupDir: "fff-h4-backups", by: "ben"}' >"$W/srv/fff/data/migrate-h4.request"
: >"$W/sc.log"
if out=$(h4 run-request); then fail "run-request applied on port 7411: $out"; fi
no_unbound "$out" "run-request port clash"
! matches -F "stop fff-portal.service" "$W/sc.log" || fail "the portal was stopped though the port check fails: $(cat "$W/sc.log")"
[ "$(res .stage)" = preflight ] && [ "$(res .ok)" = false ] || fail "result does not name the pre-flight: $out"
res .error | matches -F "port 7411 is cell legal's" || fail "result hides the port clash: $(res .error)"
[ ! -e "$W/srv/fff/secrets/cells/final-factory" ] || fail "the hub secret was made before the checks passed"
echo "ok: the port clash is caught by the dry run and before the portal stops; without --port the free port is taken"

if [ -z "$gnu_tar" ]; then
  echo "SKIP: the two-pass backup and the failure tests need GNU tar (set FFF_TEST_GNU_TAR on a Mac; CI's tar is GNU)"
  exit 0
fi

# ---- the dry run's downtime measure ----
world measure
out=$(h4 dry-run --backup-target biscuit) || fail "dry-run with a backup target failed: $out"
printf '%s\n' "$out" | matches -F "measure: estimated portal downtime for an apply" || fail "no downtime estimate: $out"
printf '%s\n' "$out" | matches -F "backup target biscuit answers ssh" || fail "the target was not probed: $out"
[ -z "$(find "$W/remote" -mindepth 1 -print)" ] || fail "the dry run wrote on the backup target: $(find "$W/remote")"
[ -z "$(find "$W/srv/fff" -maxdepth 1 -name '.h4-*' -print)" ] || fail "measure scratch left behind"
echo "ok: the dry run measures the final pass and the link, and writes nothing on the target"

# ---- 4. the two-pass apply ----
world apply
out=$(h4 apply --no-wait --backup-target biscuit --by ben) || fail "apply --no-wait failed: $out"
[ "$(jq -r .port "$W/srv/fff/data/migrate-h4.request")" = 7412 ] || fail "request did not record the free port: $(cat "$W/srv/fff/data/migrate-h4.request")"
matches -F "start --no-block fff-migrate-h4.service" "$W/sc.log" || fail "service not started"
before=$W/before
cp -Rp "$W/srv/fff" "$before"
: >"$W/sc.log"
out=$(FAKE_STOP_WRITES=$W/srv/fff h4 run-request) || fail "run-request apply failed: $out"
no_unbound "$out" "run-request apply"
[ "$(res .ok)" = true ] && [ "$(res .port)" = 7412 ] || fail "result not ok on 7412: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[[ $(res .downtimeSec) =~ ^[0-9]+$ ]] || fail "no downtime recorded: $(res .downtimeSec)"
[ "$(res '.backup.parts | length')" = 2 ] && [ "$(res .backup.verified)" = sha256 ] || fail "backup parts: $(res .backup)"
[ ! -e "$W/run/watchdog.pause" ] || fail "watchdog.pause left after apply"
[ -f "$W/units/fff-portal.service" ] && [ -f "$W/units/fff-cell@final-factory.service" ] || fail "portal or cell not running"
[ -f "$W/srv/fff/projects/final-factory/data/ff-only.json" ] && [ ! -e "$W/srv/fff/data/ff-only.json" ] || fail "split not applied"
[ -z "$(find "$W/srv/fff" -maxdepth 1 -name '.h4-*' -print)" ] || fail "undo snapshot or scratch left after success"
# Part 0 began before the stop; part 1 (after the stop) holds only what changed. Order in sc.log: the stop comes after
# part 0 was sent and before part 1.
p0_line=$(grep -n '\.0\.tar\.gz\.part' "$W/ssh.log" | head -n 1 | cut -d: -f1)
p1_line=$(grep -n '\.1\.tar\.gz\.part' "$W/ssh.log" | head -n 1 | cut -d: -f1)
[ -n "$p0_line" ] && [ -n "$p1_line" ] && [ "$p0_line" -lt "$p1_line" ] || fail "parts not sent in order: $(cat "$W/ssh.log")"
p0=$(find "$W/remote/fff-h4-backups" -name '*.0.tar.gz')
p1=$(find "$W/remote/fff-h4-backups" -name '*.1.tar.gz')
"$gnu_tar" -tzf "$p1" | matches -F "data/late.json" || fail "the final pass lacks the file written at the stop"
! "$gnu_tar" -tzf "$p1" | matches -F "data/ff-only.json" || fail "the final pass re-sent an unchanged file"
"$gnu_tar" -tzf "$p0" | matches -F "data/ff-only.json" || fail "the first pass lacks the hub's data"
! "$gnu_tar" -tzf "$p0" | matches -E "data/(alive.json|unit-watchdog.json|attachments/)" || fail "the backup holds an excluded file"
mkdir -p "$W/restore"
"$gnu_tar" -C "$W/restore" -xzf "$p0" --listed-incremental=/dev/null
"$gnu_tar" -C "$W/restore" -xzf "$p1" --listed-incremental=/dev/null
[ -f "$W/restore/data/late.json" ] && [ ! -e "$W/restore/data/gone.json" ] || fail "restore does not match the hub at the stop (late.json kept, gone.json removed)"
{ cmp -s "$W/restore/data/ff-only.json" "$before/data/ff-only.json" && cmp -s "$W/restore/config/config.json" "$before/config/config.json"; } ||
  fail "restore differs from the hub before the split"
echo "ok: two-pass apply: part 0 while the portal runs, part 1 only what changed at the stop, both restore exactly; downtime $(res .downtimeSec)s recorded"

[ "$(res '.cellWatch | "\(.peakMb) \(.capMb) \(.restarts)"')" = "500 1024 0" ] || fail "the result lacks the watch's numbers: $(res .cellWatch)"
grep -q "^create final-factory .*--memory-max [0-9]*M " "$W/cell.log" || fail "the cell was not made with a cap from memory-for: $(cat "$W/cell.log")"
echo "ok: the new cell is watched before and after the portal starts; the result has its memory and restarts"

st_out=$(h4 status) || fail "status failed: $st_out"
printf '%s\n' "$st_out" | matches -F '"action": "apply"' || fail "status missing result: $st_out"
echo "ok: status reports service states and last result"

# rehearse-rollback (w11547): the join on copies while both portals run; nothing stops or changes.
sum0=$(hub_sum)
: >"$W/sc.log"
: >"$W/node.log"
out=$(h4 rehearse-rollback) || fail "rehearse-rollback failed: $out"
matches -E -- "--join $W/srv/fff/.h4-dryrun\.[^ ]*/hub $W/srv/fff/.h4-dryrun\.[^ ]*/ff-cell --on-copy" "$W/node.log" || fail "rehearse-rollback did not join the copies: $(cat "$W/node.log")"
! matches -F -- "--join $W/srv/fff " "$W/node.log" || fail "rehearse-rollback joined the live data"
! matches -E "^(stop|start|restart) " "$W/sc.log" || fail "rehearse-rollback touched a service: $(cat "$W/sc.log")"
[ "$sum0" = "$(hub_sum)" ] || fail "rehearse-rollback changed the hub"
! compgen -G "$W/srv/fff/.h4-dryrun.*" >/dev/null || fail "rehearse-rollback left its copies"
if out=$(FAKE_JOIN_FAIL=copy h4 rehearse-rollback); then fail "rehearse-rollback passed though the join refused"; fi
printf '%s\n' "$out" | matches -F "work.json cannot be read" || fail "rehearse-rollback does not say why: $out"
echo "ok: rehearse-rollback joins copies, stops nothing, leaves nothing and says why when the join refuses"

# in_scope COMMAND...: the last command ran in its own scope, memory and writes capped, not in the caller's (the ops worker's).
in_scope() {
  matches -F -- "-p MemoryMax=1G -p IOWriteBandwidthMax=$W/srv/fff 40M -- node $*" "$W/sr.log" || fail "not in a capped scope: $* ($(cat "$W/sr.log"))"
  : >"$W/sr.log"
}

# check-reports and restore-reports (w11551): beside the running portals.
: >"$W/sr.log"
: >"$W/sc.log"
: >"$W/node.log"
out=$(h4 check-reports) || fail "check-reports failed: $out"
printf '%s\n' "$out" | matches -F '"toRestore": 3' || fail "check-reports prints no counts: $out"
! matches -F -- --apply "$W/node.log" || fail "check-reports restored"
in_scope "server/h4Reports.ts $W/srv/fff $W/srv/fff/projects/final-factory"
for bad in 'check-reports x' 'restore-reports' 'restore-reports --by' 'restore-reports --by ben x'; do
  # shellcheck disable=SC2086 # the words are the arguments
  if out=$(h4 $bad); then fail "'$bad' was accepted"; fi
done
for f in migrate-h4.mutating migrate-h4.request; do
  touch "$W/srv/fff/data/$f"
  if out=$(h4 restore-reports --by lothsahn); then fail "restore-reports ran beside $f"; fi
  rm -f "$W/srv/fff/data/$f"
done
! matches -F -- --apply "$W/node.log" || fail "a refused restore-reports restored"
out=$(h4 restore-reports --by lothsahn) || fail "restore-reports failed: $out"
matches -F -- "server/h4Reports.ts $W/srv/fff $W/srv/fff/projects/final-factory --apply" "$W/node.log" || fail "restore-reports did not restore: $(cat "$W/node.log")"
in_scope "server/h4Reports.ts $W/srv/fff $W/srv/fff/projects/final-factory --apply"
printf '%s\n' "$out" | matches -F "by lothsahn" || fail "restore-reports does not say who asked: $out"
! matches -E "^(stop|start|restart) " "$W/sc.log" || fail "the reports commands touched a service: $(cat "$W/sc.log")"
echo "ok: check-reports only counts; restore-reports needs a name, waits for no migration to be pending, and stops nothing"

# check-files, copy-files and undo-copy-files (w11564): beside the running portals.
: >"$W/sc.log"
: >"$W/node.log"
files_js="server/h4CopyFiles.ts $W/srv/fff $W/srv/fff/projects/final-factory"
out=$(h4 check-files) || fail "check-files failed: $out"
h4 check-files --missing >/dev/null || fail "check-files --missing failed"
matches -F -- "$files_js --missing" "$W/node.log" || fail "check-files --missing: $(cat "$W/node.log")"
in_scope "$files_js --missing"
for bad in 'check-files x' 'check-files --apply' 'copy-files' 'copy-files --by' 'copy-files --by ben x' 'undo-copy-files' 'undo-copy-files --missing' 'free-originals --apply' 'free-originals --by ben' 'free-originals --apply --by ben' 'free-originals --apply --plan x --by ben' 'free-originals --apply --plan 20261227T050000Z-abc123 --by' 'free-originals --apply --plan 20261227T050000Z-abc123 --by ben --batches 0' 'free-originals --apply --plan 20261227T050000Z-abc123 --by ben --batches'; do
  # shellcheck disable=SC2086 # the words are the arguments
  if out=$(h4 $bad); then fail "'$bad' was accepted"; fi
done
for f in migrate-h4.mutating migrate-h4.request; do
  touch "$W/srv/fff/data/$f"
  if out=$(h4 copy-files --by lothsahn); then fail "copy-files ran beside $f"; fi
  if out=$(h4 undo-copy-files --by lothsahn); then fail "undo-copy-files ran beside $f"; fi
  if out=$(h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn); then fail "free-originals --apply ran beside $f"; fi
  rm -f "$W/srv/fff/data/$f"
done
out=$(h4 free-originals) || fail "free-originals failed: $out"
matches -F -- "$files_js --originals" "$W/node.log" || fail "free-originals did not count: $(cat "$W/node.log")"
in_scope "$files_js --originals"
! matches -E -- '--(apply|undo|free)' "$W/node.log" || fail "a check or a refused command copied: $(cat "$W/node.log")"
out=$(h4 copy-files --by lothsahn) || fail "copy-files failed: $out"
matches -F -- "$files_js --apply" "$W/node.log" || fail "copy-files did not copy: $(cat "$W/node.log")"
in_scope "$files_js --apply"
printf '%s\n' "$out" | matches -F "by lothsahn" || fail "copy-files does not say who asked: $out"
h4 undo-copy-files --by lothsahn >/dev/null || fail "undo-copy-files failed"
matches -F -- "$files_js --undo" "$W/node.log" || fail "undo-copy-files did not undo: $(cat "$W/node.log")"
in_scope "$files_js --undo"
out=$(h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn --batches 3) || fail "free-originals --apply failed: $out"
matches -F -- "$files_js --free-originals 20261227T050000Z-abc123 lothsahn 3" "$W/node.log" || fail "free-originals --apply did not delete: $(cat "$W/node.log")"
in_scope "$files_js --free-originals 20261227T050000Z-abc123 lothsahn 3"
! matches -E "^(stop|start|restart) " "$W/sc.log" || fail "the files commands touched a service: $(cat "$W/sc.log")"
echo "ok: check-files and free-originals only count; copy-files, undo-copy-files and free-originals --apply need a name (the last a plan too), wait for no migration to be pending, and stop nothing"

# check-chats, restore-chats and undo-restore-chats (w11564): beside the running portals, from the archive this apply made.
: >"$W/sc.log"
: >"$W/node.log"
: >"$W/ssh.log"
chats_js="server/h4Chats.ts $W/srv/fff $W/srv/fff/projects/final-factory"
out=$(h4 check-chats) || fail "check-chats failed: $out"
printf '%s\n' "$out" | matches -F '"toRestore": 1' || fail "check-chats prints no counts: $out"
in_scope "$chats_js --check"
matches -F data/transcripts/s-gone.jsonl "$W/chats.list" || fail "check-chats did not list the chats: $(cat "$W/chats.list")"
matches -F data/uploads/s-gone/p1.png "$W/chats.list" || fail "check-chats did not list the pictures: $(cat "$W/chats.list")"
! matches -vE ' data/(transcripts|uploads)/|^whole-archive$' "$W/chats.list" || fail "check-chats listed more than the chats and pictures: $(cat "$W/chats.list")"
h4 check-chats --missing >/dev/null || fail "check-chats --missing failed"
! matches -F -- ' -xzf ' "$W/ssh.log" || fail "check-chats took files out of the archive"
for bad in 'check-chats x' 'restore-chats' 'restore-chats --by' 'restore-chats --by ben x' 'undo-restore-chats' 'undo-restore-chats --missing'; do
  # shellcheck disable=SC2086 # the words are the arguments
  if out=$(h4 $bad); then fail "'$bad' was accepted"; fi
done
for f in migrate-h4.mutating migrate-h4.request; do
  touch "$W/srv/fff/data/$f"
  if out=$(h4 restore-chats --by lothsahn); then fail "restore-chats ran beside $f"; fi
  if out=$(h4 undo-restore-chats --by lothsahn); then fail "undo-restore-chats ran beside $f"; fi
  rm -f "$W/srv/fff/data/$f"
done
cp "$W/srv/fff/data/migrate-h4.result.json" "$W/result.keep"
jq '.backup.parts[0].sha256 = "0000"' "$W/result.keep" >"$W/srv/fff/data/migrate-h4.result.json"
if out=$(h4 restore-chats --by lothsahn); then fail "restore-chats took another archive"; fi
printf '%s\n' "$out" | matches -F "is not the archive the split made" || fail "restore-chats does not say why: $out"
jq '.backup.parts[0].path = "~/x; touch y"' "$W/result.keep" >"$W/srv/fff/data/migrate-h4.result.json"
if out=$(h4 check-chats); then fail "check-chats took an odd path"; fi
cp "$W/result.keep" "$W/srv/fff/data/migrate-h4.result.json"
! matches -E -- '--(apply|undo)' "$W/node.log" || fail "a check or a refused command restored: $(cat "$W/node.log")"
out=$(h4 restore-chats --by lothsahn) || fail "restore-chats failed: $out"
[ "$(cat "$W/chats.files")" = "$(printf '%s\n' ./data/transcripts/s-gone.jsonl ./data/uploads/s-gone/p1.png)" ] || fail "restore-chats fetched something else: $(cat "$W/chats.files")"
[ "$(cat "$W/chats.text")" = "what it said" ] || fail "restore-chats fetched another text: $(cat "$W/chats.text")"
printf '%s\n' "$out" | matches -F "by lothsahn" || fail "restore-chats does not say who asked: $out"
h4 undo-restore-chats --by lothsahn >/dev/null || fail "undo-restore-chats failed"
matches -F -- "$chats_js --undo" "$W/node.log" || fail "undo-restore-chats did not undo: $(cat "$W/node.log")"
! compgen -G "$W/srv/fff/.h4-dryrun.*" >/dev/null || fail "the chats commands left their scratch"
! matches -E "^(stop|start|restart) " "$W/sc.log" || fail "the chats commands touched a service: $(cat "$W/sc.log")"
echo "ok: check-chats lists only the chats and pictures of the split's archive; restore-chats checks the archive, fetches only the named ones and needs a name"

if out=$(FAKE_NODE_KILLED=1 h4 check-files 2>&1); then fail "a killed check-files passed"; fi
printf '%s\n' "$out" | matches -F "node was killed: most likely it needed more than its 1G of memory" || fail "a killed check-files does not say why: $out"
echo "ok: a check over its memory cap ends alone and says so"

# A rollback whose join refuses on the copies stops nothing.
h4 rollback --no-wait --by ben >/dev/null || fail "refused rollback: request failed"
: >"$W/sc.log"
if out=$(FAKE_JOIN_FAIL=copy h4 run-request); then fail "a rollback ran though its trial refused: $out"; fi
! matches -E "^stop " "$W/sc.log" || fail "a refused rollback stopped a service: $(cat "$W/sc.log")"
[ "$sum0" = "$(hub_sum)" ] && [ "$(res .ok)" = false ] || fail "a refused rollback changed the hub or did not say it failed"
echo "ok: a rollback whose join would refuse stops and changes nothing"

# The live join dies half way: the snapshot and the join's own journal put everything back.
h4 rollback --no-wait --by ben >/dev/null || fail "died rollback: request failed"
if out=$(FAKE_JOIN_FAIL=live h4 run-request); then fail "a rollback passed though its join died: $out"; fi
no_unbound "$out" died-rollback
matches -E -- "--join-undo $W/srv/fff --snapshot $W/srv/fff/.h4-undo\." "$W/node.log" || fail "the join was not told to undo what it did outside config/ and data/: $(cat "$W/node.log")"
[ "$sum0" = "$(hub_sum)" ] || fail "a died rollback changed the hub"
[ -f "$W/units/fff-portal.service" ] && [ ! -e "$W/run/portal.hold" ] || fail "a died rollback left the portal down"
echo "ok: a join that dies is taken back, inside and outside config/ and data/, and the portal starts again"

# A deletion still at work holds a rollback off (w11651); a dead one, or a number another process has now, does not.
sum0=$(hub_sum)
printf '{"who":"free-originals","pid":%s}' "$$" >"$W/srv/fff/projects/final-factory/data/media-deletion.lock"
h4 rollback --no-wait --by ben >/dev/null || fail "rollback beside a deletion: request failed"
: >"$W/cell.log"
if out=$(FFF_MEDIA_WAIT=0 h4 run-request); then fail "a rollback ran beside free-originals: $out"; fi
printf '%s\n' "$out" | matches -F "still deletes files: roll back after it" || fail "the rollback does not say what it waited for: $out"
[ "$sum0" = "$(hub_sum)" ] || fail "a rollback held off changed the hub"
# The hold is there while it waits, and no snapshot yet (w11656): one taken beside the batch could miss a file it deletes.
no_early_snapshot() { [ ! -e "$W/early-snapshot" ] || fail "$1: the rollback took its snapshot while a deletion was at work: $(cat "$W/early-snapshot")"; }
log_when_held() {
  local n=0
  until [ -e "$W/run/portal.hold" ] || [ $((n += 1)) -gt 600 ]; do sleep 0.1; done
  sleep 0.5
  ! compgen -G "$W/srv/fff/.h4-undo.*/data" >"$W/early-snapshot" || return 0
  rm -f "$W/early-snapshot"
  mkdir -p "$W/srv/fff/data/h4-duplicates"
  echo '{"state":"removed"}' >"$W/srv/fff/data/h4-duplicates/removed.jsonl"
}
{ matches "^create final-factory --port " "$W/cell.log" && ! matches "^archive" "$W/cell.log"; } || fail "a rollback held off left the cell down"
[ -f "$W/units/fff-portal.service" ] && [ ! -e "$W/run/portal.hold" ] && [ ! -e "$W/srv/fff/data/migrate-h4.mutating" ] || fail "a rollback held off left the portal down or held"
! compgen -G "$W/srv/fff/.h4-undo.*/data" >/dev/null || fail "a rollback held off left a snapshot"
# A batch that begins the log of what went while the rollback waits for it: put back, the hub still has that log.
sleep 300 & held=$!
printf '{"who":"free-originals","pid":%s}' "$held" >"$W/srv/fff/projects/final-factory/data/media-deletion.lock"
{ log_when_held; kill "$held"; } &
h4 rollback --no-wait --by ben >/dev/null || fail "rollback beside a first batch: request failed"
if out=$(FFF_MEDIA_WAIT=60 FFF_MEDIA_POLL=1 FAKE_JOIN_FAIL=live h4 run-request); then fail "a rollback passed though its join died: $out"; fi
wait
no_early_snapshot "a first batch"
[ -s "$W/srv/fff/data/h4-duplicates/removed.jsonl" ] || fail "a rollback put back lost the log of the files that went: $out"
rm -r "$W/srv/fff/data/h4-duplicates"
[ "$sum0" = "$(hub_sum)" ] || fail "a rollback put back after a first batch changed more than its log"
# The same when the wait runs out while the batch is still at work.
sleep 300 & held=$!
printf '{"who":"free-originals","pid":%s}' "$held" >"$W/srv/fff/projects/final-factory/data/media-deletion.lock"
log_when_held & logs=$!
h4 rollback --no-wait --by ben >/dev/null || fail "rollback whose wait runs out: request failed"
if out=$(FFF_MEDIA_WAIT=5 FFF_MEDIA_POLL=1 h4 run-request); then fail "a rollback ran beside a first batch: $out"; fi
wait "$logs"
no_early_snapshot "a wait that ran out"
[ -s "$W/srv/fff/data/h4-duplicates/removed.jsonl" ] || fail "a rollback whose wait ran out lost the log of the files that went: $out"
rm -r "$W/srv/fff/data/h4-duplicates"
[ "$sum0" = "$(hub_sum)" ] || fail "a rollback whose wait ran out changed more than the log"
# And when the rollback is killed in its wait: nothing is changed, the portal stays held, and the next rollback goes on.
h4 rollback --no-wait --by ben >/dev/null || fail "rollback killed in its wait: request failed"
(export FFF_MEDIA_WAIT=60 FFF_MEDIA_POLL=1; h4 run-request >"$W/killed.out" 2>&1) & bg=$!
log_when_held
no_early_snapshot "a rollback to kill"
kid=$(pgrep -P "$bg" -f fff-migrate-h4 | head -n 1 || true)
[ -n "$kid" ] || fail "no rollback to kill in its wait: $(cat "$W/killed.out")"
kill -KILL "$kid"
wait "$bg" 2>/dev/null || true
kill "$held"
wait "$held" 2>/dev/null || true
jq -e '.action == "rollback" and .waiting == true and .undo == ""' "$W/srv/fff/data/migrate-h4.mutating" >/dev/null || fail "the marker of a rollback killed in its wait: $(cat "$W/srv/fff/data/migrate-h4.mutating")"
out=$(SERVICE_RESULT=signal EXIT_CODE=killed EXIT_STATUS=KILL h4 after-stop) || fail "after-stop after a rollback killed in its wait: $out"
[ -e "$W/run/portal.hold" ] || fail "after-stop let the portal start after a rollback killed in its wait"
res .error | matches -F "the hub's data is whole" || fail "after-stop does not say that nothing was changed: $(res .error)"
h4 rollback --no-wait --by ben >/dev/null || fail "rollback after a killed one: request failed"
if out=$(FAKE_JOIN_FAIL=live h4 run-request); then fail "a rollback after a killed one passed though its join died: $out"; fi
[ -f "$W/units/fff-portal.service" ] && [ ! -e "$W/run/portal.hold" ] && [ ! -e "$W/srv/fff/data/migrate-h4.mutating" ] || fail "a rollback after a killed one left the portal down or held: $out"
[ -s "$W/srv/fff/data/h4-duplicates/removed.jsonl" ] || fail "a rollback after a killed one lost the log of the files that went: $out"
rm -r "$W/srv/fff/data/h4-duplicates"
[ "$sum0" = "$(hub_sum)" ] || fail "a rollback after a killed one changed more than the log"
echo "ok: a rollback put back keeps the log of a deletion that began while it waited"
printf '{"who":"free-originals","pid":%s,"began":"1"}' "$$" >"$W/srv/fff/projects/final-factory/data/media-deletion.lock"
echo "ok: a rollback waits for a deletion at work, then gives up and puts the hub back"

# What free-originals logs after the snapshot is carried into it, through a link made by hand too (w11656).
died_after_log() { # NAME LINKTARGET REALFOLDER
  ln -s "$2" "$W/srv/fff/data/h4-duplicates"
  h4 rollback --no-wait --by ben >/dev/null || fail "$1: request failed"
  if out=$(FAKE_JOIN_LOG=1 FAKE_JOIN_FAIL=live h4 run-request); then fail "$1: a rollback passed though its join died: $out"; fi
  [ -s "$W/srv/fff/data/h4-duplicates/removed.jsonl" ] && [ -s "$3/removed.jsonl" ] || fail "$1: the log was lost: $out"
  [ -L "$W/srv/fff/data/h4-duplicates" ] || fail "$1: the link is gone"
  rm "$W/srv/fff/data/h4-duplicates" "$3/removed.jsonl"
  [ "$sum0" = "$(hub_sum)" ] || fail "$1: more than the log changed"
}
rm -f "$W/srv/fff/projects/final-factory/data/media-deletion.lock"
mkdir -p "$W/srv/fff/data/kept/dups" "$W/srv/fff/config/dups" "$W/outside"
sum0=$(hub_sum)
died_after_log "a relative link inside data/" kept/dups "$W/srv/fff/data/kept/dups"
died_after_log "a relative link by data/'s own name" ../data/kept/dups "$W/srv/fff/data/kept/dups"
died_after_log "an absolute link inside data/" "$W/srv/fff/data/kept/dups" "$W/srv/fff/data/kept/dups"
died_after_log "a link into config/" ../config/dups "$W/srv/fff/config/dups"
died_after_log "a link outside both" "$W/outside" "$W/outside"
rm -r "$W/srv/fff/data/kept" "$W/srv/fff/config/dups" "$W/outside"
h4 rollback --no-wait --by ben >/dev/null || fail "no link: request failed"
if out=$(FAKE_JOIN_LOG=1 FAKE_JOIN_FAIL=live h4 run-request); then fail "a rollback passed though its join died: $out"; fi
[ -s "$W/srv/fff/data/h4-duplicates/removed.jsonl" ] || fail "a log begun after the snapshot was lost: $out"
rm -r "$W/srv/fff/data/h4-duplicates"
[ "$sum0" = "$(hub_sum)" ] || fail "no link: more than the log changed: $out"
echo "ok: a rollback put back carries the log, through a link made by hand too"

# An earlier run left the portal held and its snapshot is gone: a rollback that fails too does not let the portal start (w11656).
printf '{"action":"apply","by":"ben","undo":"%s"}' "$W/srv/fff/.h4-undo.gone00" >"$W/srv/fff/data/migrate-h4.mutating"
h4 rollback --no-wait --by ben >/dev/null || fail "rollback of a held portal: request failed"
if out=$(FAKE_JOIN_FAIL=live h4 run-request); then fail "a rollback passed though its join died: $out"; fi
[ "$(jq -r .undo "$W/srv/fff/data/migrate-h4.mutating")" = "$W/srv/fff/.h4-undo.gone00" ] && [ -e "$W/run/portal.hold" ] || fail "a failed rollback dropped an earlier run's hold: $out"
[ ! -f "$W/units/fff-portal.service" ] && [ "$(res .portal)" = held ] || fail "a failed rollback started a portal an earlier run left held: $out"
rm "$W/srv/fff/data/migrate-h4.mutating" "$W/run/portal.hold"
touch "$W/units/fff-portal.service"
[ "$sum0" = "$(hub_sum)" ] || fail "a failed rollback of a held portal changed the hub"
echo "ok: a rollback that fails leaves a portal held that an earlier run left held"

# --restore-backup: a folder that is not there is seen before anything is archived or stopped (w11656); one that fails later
# leaves the hub as it was, though the snapshot is hard links to the files it writes over (cp -a unlinks those first).
mv "$W/units/fff-portal.service" "$W/portal.unit"
cp "$W/etc/final-factory/cell.json" "$W/cell.before"
: >"$W/cell.log"
for bad in "$W/no-backup" ""; do
  if out=$(h4 rollback --restore-backup "$bad" --by ben); then fail "--restore-backup '$bad' ran: $out"; fi
  { [ ! -s "$W/cell.log" ] && cmp -s "$W/cell.before" "$W/etc/final-factory/cell.json"; } || fail "--restore-backup '$bad' archived the cell before it looked for the folder: $out"
  [ "$sum0" = "$(hub_sum)" ] && [ ! -e "$W/srv/fff/data/migrate-h4.mutating" ] || fail "--restore-backup '$bad' changed the hub: $out"
done
if PATH="$tmp/bin:$PATH" cp --version >/dev/null 2>&1; then
  mkdir -p "$W/old-backup/data"
  printf '{"entries":{"old":1}}\n' >"$W/old-backup/data/vault.json"
  if out=$(FAKE_VERIFY_FAIL_LIVE=1 h4 rollback --restore-backup "$W/old-backup" --by ben); then fail "--restore-backup passed though the vault does not verify: $out"; fi
  [ "$sum0" = "$(hub_sum)" ] || fail "a --restore-backup that failed left the hub changed: $out"
  rm -r "$W/old-backup"
fi
cp "$W/cell.before" "$W/etc/final-factory/cell.json"
mv "$W/portal.unit" "$W/units/fff-portal.service"
echo "ok: --restore-backup looks for its folder first, and one that fails leaves the hub as it was"

# A backup does not bring back what free-originals deleted (w11651): refused before anything is stopped or written.
mkdir -p "$W/srv/fff/data/h4-duplicates" "$W/old-backup/data"
printf '{}\n' >"$W/srv/fff/data/h4-duplicates/removed.jsonl"
sum0=$(hub_sum)
: >"$W/sc.log"
if out=$(h4 rollback --restore-backup "$W/old-backup" --by ben); then fail "--restore-backup ran after free-originals: $out"; fi
printf '%s\n' "$out" | matches -F "use a plain rollback, or add --without-freed-files" || fail "--restore-backup does not say why it refuses: $out"
if [ "$sum0" != "$(hub_sum)" ] || matches -E "^(stop|start) " "$W/sc.log"; then fail "a refused --restore-backup changed something"; fi
if out=$(h4 rollback --restore-backup "$W/old-backup" --without-freed-files --by ben); then fail "--restore-backup ran beside the portal: $out"; fi
printf '%s\n' "$out" | matches -F "stop fff-portal.service before rollback" || fail "--without-freed-files did not lift the refusal: $out"
# Asked again after the wait: the batch that it waited for was the first to delete anything.
rm -r "$W/srv/fff/data/h4-duplicates"
sum0=$(hub_sum)
echo from-backup >"$W/old-backup/data/from-backup.txt"
mv "$W/units/fff-portal.service" "$W/portal.unit"
sleep 300 & held=$!
printf '{"who":"free-originals","pid":%s}' "$held" >"$W/srv/fff/projects/final-factory/data/media-deletion.lock"
{ log_when_held; kill "$held"; } & logs=$!
if out=$(FFF_MEDIA_WAIT=60 FFF_MEDIA_POLL=1 h4 rollback --restore-backup "$W/old-backup" --by ben); then fail "--restore-backup ran after the batch it waited for: $out"; fi
wait "$logs"
wait "$held" 2>/dev/null || true
printf '%s\n' "$out" | matches -F "use a plain rollback, or add --without-freed-files" || fail "--restore-backup does not say why it refuses after its wait: $out"
[ ! -e "$W/srv/fff/data/from-backup.txt" ] && [ -s "$W/srv/fff/data/h4-duplicates/removed.jsonl" ] || fail "--restore-backup wrote the backup or lost the log after its wait: $out"
rm -r "$W/srv/fff/data/h4-duplicates" "$W/old-backup"
[ "$sum0" = "$(hub_sum)" ] || fail "a --restore-backup refused after its wait changed the hub"
mv "$W/portal.unit" "$W/units/fff-portal.service"
echo "ok: --restore-backup refuses after free-originals, unless told to leave the freed files"

# rollback --no-wait + run-request: --join, the cell archived, the portal back, the watchdog resumed.
out=$(h4 rollback --no-wait --by ben) || fail "rollback --no-wait failed: $out"
out=$(h4 run-request) || fail "run-request rollback failed: $out"
[ ! -e "$W/run/watchdog.pause" ] || fail "watchdog.pause left after rollback"
[ -f "$W/units/fff-portal.service" ] && [ ! -f "$W/units/fff-cell@final-factory.service" ] || fail "portal/cell state after rollback"
matches -F "server/h4FinalFactoryCell.ts --join $W/srv/fff $W/srv/fff/projects/final-factory" "$W/node.log" || fail "--join not invoked"
[ "$(res .ok)" = true ] && [ "$(res .action)" = rollback ] || fail "rollback result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[ "$(jq -r .state "$W/etc/final-factory/cell.json")" = archived ] || fail "cell not archived by rollback"
echo "ok: rollback runs --join, archives the cell, restarts the portal and resumes the watchdog"

# ---- 4b. the computers (w11545) ----
world computers
printf '{"machines":[{"id":"beast"},{"id":"lothlaptop"}]}\n' >"$W/srv/fff/data/state.json"
if out=$(h4 dry-run); then fail "dry-run passed though nothing says what happens to the computers: $out"; fi
printf '%s\n' "$out" | matches -F "check: FAIL computers: say what happens to each computer Final Factory has (beast, lothlaptop)" || fail "dry-run did not name the computers: $out"
for bad in "" beast=12/6 beast=12/6,lothlaptop=out,m9=1/1 beast=1/2,lothlaptop=out; do
  if out=$(h4 apply --no-wait --computers "$bad" --backup-target biscuit --by ben); then fail "apply --computers '$bad' was accepted: $out"; fi
  [ ! -e "$W/srv/fff/data/migrate-h4.request" ] || fail "apply --computers '$bad' wrote a request"
done
! matches -F "fff-migrate-h4.service" "$W/sc.log" 2>/dev/null || fail "a refused apply started the service"
out=$(h4 dry-run --computers beast=12/6,lothlaptop=out --backup-target biscuit) || fail "dry-run with the computers named failed: $out"
printf '%s\n' "$out" | matches -F "connected after the split: beast (at most 12 agents, 6 kept); left with the main portal: lothlaptop" || fail "dry-run did not list the computers: $out"
out=$(h4 apply --no-wait --computers beast=12/6,lothlaptop=out --backup-target biscuit --by ben) || fail "apply with the computers named failed: $out"
share='"cap":12,"reserve":6,"profile":"full"'
out=$(FAKE_PROJECTS="{\"projects\":[{\"id\":\"final-factory\",\"machines\":{\"beast\":{$share,\"pendingAssign\":true}}}]}" h4 run-request) || fail "run-request with computers failed: $out"
no_unbound "$out" "run-request with computers"
[ "$(grep -c -- '--apply.* --computers beast=12/6,lothlaptop=out' "$W/node.log")" -ge 2 ] || fail "the split was not told of the computers: $(cat "$W/node.log")"
[ "$(res .ok)" = true ] && [ "$(res .complete)" = false ] && [ "$(res '.computers.waiting[0].id')" = beast ] || fail "the result calls the move complete with a computer missing: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
out=$(h4 status) || fail "status failed: $out"
printf '%s\n' "$out" | matches -F "computers now: 0 of 1 connected; NOT COMPLETE, waiting for beast (queued" || fail "status does not name the missing computer: $out"
printf '{"projects":[{"id":"final-factory","machines":{"beast":{%s}}}]}\n' "$share" >"$W/srv/fff/data/projects.json"
printf '{"machines":[{"id":"beast","online":true}]}\n' >"$W/srv/fff/projects/final-factory/data/state.json"
out=$(h4 status) || fail "status failed: $out"
printf '%s\n' "$out" | matches -x "computers now: 1 of 1 connected" || fail "status does not say the computer is connected: $out"
echo "ok: every computer is named before the move, and the result and status say which are still missing"

# ---- 5. a failure at every stage ----
# expect_put_back NAME STAGE [ENV...]: run-request fails at STAGE; everything is as before the run.
expect_put_back() {
  local name=$1 stage=$2 sum0 sum1 out
  shift 2
  world "fail-$name"
  h4 apply --no-wait --backup-target biscuit --by ben >/dev/null || fail "$name: apply --no-wait failed"
  sum0=$(hub_sum)
  : >"$W/sc.log"
  if out=$(for kv in "$@"; do export "${kv?}"; done; h4 run-request); then fail "$name: run-request succeeded: $out"; fi
  no_unbound "$out" "$name"
  [ "$(res .ok)" = false ] || fail "$name: result ok: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
  [ "$(res .stage)" = "$stage" ] || fail "$name: stage $(res .stage), want $stage: $out"
  [ -f "$W/units/fff-portal.service" ] || fail "$name: the portal is not running: $(cat "$W/sc.log")"
  [ ! -e "$W/run/watchdog.pause" ] || fail "$name: the watchdog is still paused"
  [ ! -e "$W/run/portal.hold" ] || fail "$name: the portal is left held"
  [ ! -f "$W/units/fff-cell@final-factory.service" ] || fail "$name: the half-made cell runs"
  if [ -f "$W/etc/final-factory/cell.json" ]; then
    [ "$(jq -r .state "$W/etc/final-factory/cell.json")" = archived ] || fail "$name: the cell this run made is not archived"
  fi
  [ ! -e "$W/srv/fff/data/h4-final-factory-cell.md" ] || fail "$name: the hub still carries the split's marker"
  sum1=$(hub_sum)
  [ "$sum0" = "$sum1" ] || fail "$name: the hub's config/data differ from before the run:
$(diff <(echo "$sum0") <(echo "$sum1"))"
  [ -z "$(find "$W/srv/fff" -maxdepth 1 -name '.h4-dryrun.*' -print)" ] || fail "$name: scratch left behind"
  # (lib.sh fff_dir runs GNU chmod -- ; BSD chmod has no --, so a Mac run skips this one.)
  ! chmod --version >/dev/null 2>&1 || [ -n "$(find "$W/srv/fff/data/orchestrator-inbox" -name '*.txt' -print 2>/dev/null)" ] || fail "$name: the dispatcher was not told: $out"
  echo "ok: failure at $stage ($name): portal running, watchdog resumed, hub as before, result names the stage"
}
for s in preflight copy-check backup-first stop-portal backup-final port-recheck provision undo-snapshot split verify start-cell start-portal; do
  expect_put_back "forced-$s" "$s" FFF_H4_TEST_FAIL_AT="$s"
done
# Real failures, not the test hook:
expect_put_back target-unreachable preflight FAKE_SSH_FAIL=1
expect_put_back copy-split-fails copy-check FAKE_VERIFY_FAIL=1
expect_put_back badsha backup-first FAKE_SSH_BADSHA=1
expect_put_back port-taken-mid-run port-recheck FAKE_SSH_TAKE_PORT=7412
expect_put_back create-fails provision FAKE_CREATE_FAIL=1
# w9964's crash: errexit in a nested function (the split half done, then vault verify) unwinds locals before the trap.
expect_put_back split-half-done split FAKE_SPLIT_FAIL=partial
expect_put_back live-verify-fails verify FAKE_VERIFY_FAIL_LIVE=1
# The portal never answers after the cut-over: everything goes back (and the portal's start is still attempted).
world fail-portal-down
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
sum0=$(hub_sum)
if out=$(FAKE_CURL_DOWN=1 h4 run-request); then fail "portal-down: run-request succeeded"; fi
no_unbound "$out" "portal-down"
[ "$(res .stage)" = start-cell ] && [ "$(res .portal)" = restart-failed ] && [ "$(res .hubRestored)" = yes ] || fail "portal-down result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[ "$sum0" = "$(hub_sum)" ] || fail "portal-down: hub not put back"
[ ! -e "$W/run/watchdog.pause" ] || fail "portal-down: watchdog still paused (it must take over the portal)"
echo "ok: a cell that never answers: the hub is put back, the portal started, the watchdog resumed to take it from there"
# A real SIGTERM (what TimeoutStartSec sends) while the portal is stopped for the final backup pass (lothsahn's w8946 case).
world fail-sigterm
cat >"$tmp/bin/fake-ops-ssh-slow" <<EOF
#!/usr/bin/env bash
if [ "\$2" != "uname -s" ] && [ ! -f "$W/units/fff-portal.service" ]; then
  touch "$W/backup-started"
  for _ in \$(seq 100); do [ ! -e "$W/backup-release" ] || break; sleep 0.1; done
fi
exec "$tmp/bin/fake-ops-ssh" "\$@"
EOF
chmod +x "$tmp/bin/fake-ops-ssh-slow"
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
sum0=$(hub_sum)
SSH_WRAPPER=$tmp/bin/fake-ops-ssh-slow h4 run-request >"$W/term.out" 2>&1 &
pid=$!
for _ in $(seq 150); do [ ! -e "$W/backup-started" ] || break; sleep 0.1; done
[ -e "$W/backup-started" ] || fail "sigterm: the final backup pass never started: $(cat "$W/term.out")"
# h4 is a function: the script runs in a child of the background subshell; signal it, as systemd would.
kid=$(pgrep -P "$pid" -f fff-migrate-h4 | head -n 1)
[ -n "$kid" ] || fail "sigterm: no fff-migrate-h4 process under $pid"
kill -TERM "$kid"
touch "$W/backup-release" # systemd signals the whole control group; here the child ends by itself
if wait "$pid"; then fail "sigterm: run-request succeeded after SIGTERM: $(cat "$W/term.out")"; fi
no_unbound "$(cat "$W/term.out")" sigterm
[ "$(res .ok)" = false ] && [ "$(res .stage)" = backup-final ] || fail "sigterm result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[ -f "$W/units/fff-portal.service" ] || fail "sigterm: the portal was left stopped"
[ ! -e "$W/run/watchdog.pause" ] || fail "sigterm: the watchdog was left paused"
[ ! -e "$W/run/portal.hold" ] || fail "sigterm: the portal was left held"
[ "$sum0" = "$(hub_sum)" ] || fail "sigterm: the hub changed"
echo "ok: SIGTERM while the portal is stopped for the final backup: the portal starts, the watchdog resumes, the hub is as before"

# ---- 5b. what the exit trap cannot cover (w9971): a SIGKILL skips it, and a reboot clears /run (the hold) ----
mark_of() { echo "$W/srv/fff/data/migrate-h4.mutating"; }
# fff-portal.service's own ExecCondition, pointed at this world's folders.
portal_condition() {
  local cond
  cond=$(sed -n 's/^ExecCondition=+//p' "$G/units/fff-portal.service" | sed -e "s#/srv/fff/data#$W/srv/fff/data#g" -e "s#/run/fff#$W/run#g" -e "s#/srv/fff/\.h4#$W/srv/fff/.h4#g" -e 's/\$\$/$/g')
  [ -n "$cond" ] || fail "fff-portal.service has no root ExecCondition"
  eval "$cond"
}
after_stop() { SERVICE_RESULT=$1 EXIT_CODE=$2 EXIT_STATUS=$3 h4 after-stop; } # what systemd hands ExecStopPost
grep -qx 'ExecStopPost=-/usr/local/lib/fff/fff-migrate-h4 after-stop' "$G/units/fff-migrate-h4.service" ||
  fail "fff-migrate-h4.service does not run after-stop when it stops"
# bg_run FLAG ENV...: run-request in the background until FLAG appears; sets KID, the script's own process.
bg_run() {
  local flag=$1 pid
  shift
  (for kv in "$@"; do export "${kv?}"; done; h4 run-request >"$W/bg.out" 2>&1) &
  pid=$!
  for _ in $(seq 150); do [ ! -e "$flag" ] || break; sleep 0.1; done
  [ -e "$flag" ] || fail "bg_run: $flag never appeared: $(cat "$W/bg.out")"
  KID=$(pgrep -P "$pid" -f fff-migrate-h4 | head -n 1 || true)
  [ -n "$KID" ] || fail "bg_run: no fff-migrate-h4 process"
  BG=$pid
}

# A SIGKILL while the portal is stopped for the final backup, before any data changed: after-stop brings everything back.
world kill-before-split
sed "s#$tmp/fail-sigterm/#$W/#g" "$tmp/bin/fake-ops-ssh-slow" >"$tmp/bin/fake-ops-ssh-slow2" && chmod +x "$tmp/bin/fake-ops-ssh-slow2"
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
sum0=$(hub_sum)
bg_run "$W/backup-started" SSH_WRAPPER="$tmp/bin/fake-ops-ssh-slow2"
kill -KILL "$KID"
touch "$W/backup-release" # systemd's SIGKILL takes the whole control group; here the child ends by itself
wait "$BG" 2>/dev/null || true
[ -e "$W/run/watchdog.pause" ] || fail "kill-before-split: the trap ran (the watchdog is resumed): the test proves nothing"
[ "$(res .state)" = running ] || fail "kill-before-split: result is not running: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[ ! -e "$(mark_of)" ] || fail "kill-before-split: a kill before the split left the mid-split marker"
: >"$W/sc.log"
out=$(after_stop signal killed KILL) || fail "after-stop failed: $out"
matches -Fx "start --no-block fff-portal.service" "$W/sc.log" || fail "after-stop did not start the portal without waiting: $(cat "$W/sc.log")"
[ -f "$W/units/fff-portal.service" ] && [ ! -e "$W/run/watchdog.pause" ] && [ ! -e "$W/run/portal.hold" ] || fail "kill-before-split: portal, watchdog or hold not back"
{ [ "$(res .state)" = failed ] && res .error | matches -F "before its exit trap ran"; } || fail "kill-before-split result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[ "$(res .action)" = apply ] && [ "$(res .by)" = ben ] || fail "after-stop lost the request's action or by"
[ "$sum0" = "$(hub_sum)" ] || fail "kill-before-split: the hub changed"
: >"$W/sc.log"
after_stop signal killed KILL >/dev/null || fail "after-stop failed on a recorded failure"
after_stop success exited 0 >/dev/null || fail "after-stop failed on a success"
[ ! -s "$W/sc.log" ] || fail "after-stop acted on a run already recorded: $(cat "$W/sc.log")"
echo "ok: a SIGKILL before the split: after-stop starts the portal, resumes the watchdog and records the failure; then does nothing"

# The undo itself fails (its snapshot is gone): the portal stays held, on disk too, and a reboot keeps it held.
world undo-fails
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
bg_run "$W/split-started" FAKE_SPLIT_HANG="$W"
[ -e "$(mark_of)" ] && [ -e "$W/run/portal.hold" ] || fail "undo-fails: no marker or hold during the split"
jq -e '.action == "apply" and .by == "ben" and (.undo | length > 0)' "$(mark_of)" >/dev/null || fail "the marker does not say what split: $(cat "$(mark_of)")"
rm -rf "$(jq -r .undo "$(mark_of)")"
touch "$W/split-release"
if wait "$BG"; then fail "undo-fails: run-request succeeded"; fi
no_unbound "$(cat "$W/bg.out")" undo-fails
[ "$(res .hubRestored)" = failed ] && [ "$(res .portal)" = held ] || fail "undo-fails result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
[ ! -f "$W/units/fff-portal.service" ] || fail "undo-fails: the portal was started on half-split data"
[ -e "$W/run/portal.hold" ] && [ -e "$(mark_of)" ] || fail "undo-fails: the portal is not held, on /run and on disk"
[ ! -e "$W/run/watchdog.pause" ] || fail "undo-fails: the watchdog was left paused"
rm -f "$W/run/portal.hold" # the reboot: /run is empty
if portal_condition; then fail "after a reboot the portal's ExecCondition lets it start on half-split data"; fi
[ -e "$W/run/portal.hold" ] || fail "the portal's ExecCondition did not put the hold back after the reboot"
h4 status | matches -F "portal HELD: a migration stopped mid-split" || fail "status does not say why the portal is held"
out=$(h4 rollback --no-wait --by ben) || fail "undo-fails: rollback request failed: $out"
out=$(h4 run-request) || fail "undo-fails: rollback failed: $out"
[ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] && [ ! -e "$W/run/portal.hold" ] || fail "undo-fails: a rollback did not clear the hold and the marker"
portal_condition || fail "the portal's ExecCondition still refuses after a rollback"
echo "ok: when the undo fails the portal stays held (a reboot too), status says why, and a rollback clears it"

# A SIGKILL mid-split (the trap never runs): after-stop keeps the portal held and names the undo snapshot.
world kill-mid-split
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
bg_run "$W/split-started" FAKE_SPLIT_HANG="$W"
kill -KILL "$KID"
touch "$W/split-release"
wait "$BG" 2>/dev/null || true
[ "$(res .state)" = running ] && [ -e "$(mark_of)" ] || fail "kill-mid-split: no running result or no marker"
: >"$W/sc.log"
out=$(after_stop timeout killed KILL) || fail "after-stop failed: $out"
! matches -F "fff-portal.service" "$W/sc.log" || fail "after-stop started the portal on half-split data: $(cat "$W/sc.log")"
[ -e "$W/run/portal.hold" ] && [ ! -e "$W/run/watchdog.pause" ] || fail "kill-mid-split: hold dropped or watchdog paused"
{ res .error | matches -F "the portal is HELD" && res .error | matches -F ".h4-undo."; } || fail "kill-mid-split result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
echo "ok: a SIGKILL mid-split: after-stop keeps the portal held, resumes the watchdog and names the undo snapshot"

# A SIGKILL between a put-back's two moves of data/ (w11656): no data/ at all. The portal stays held over a reboot, and
# after-stop or the next rollback takes the first move back and goes on.
kill_between_moves() {
  world "$1"
  h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
  sum0=$(hub_sum)
  bg_run "$W/between-moves" FAKE_SPLIT_FAIL=partial FFF_H4_TEST_HANG_MOVES="$W/between-moves"
  local kids pid
  kids=$(pgrep -P "$KID" || true)
  kill -KILL "$KID" 2>/dev/null || true # it first: with its sleep gone it would go on to the second move
  for pid in $kids; do kill -KILL "$pid" 2>/dev/null || true; done
  wait "$BG" 2>/dev/null || true
  { [ ! -e "$W/srv/fff/data" ] && compgen -G "$W/srv/fff/.h4-undo.*/data.failed" >/dev/null; } || fail "$1: the kill was not between the two moves: $(cat "$W/bg.out")"
}
rolled_back() {
  out=$(h4 rollback --no-wait --by ben) || fail "$1: rollback request failed: $out"
  out=$(h4 run-request) || fail "$1: rollback failed: $out"
  [ "$sum0" = "$(hub_sum)" ] || fail "$1: the hub is not as before the split: $out"
  [ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] && [ ! -e "$W/run/portal.hold" ] || fail "$1: the rollback left the portal held: $out"
  portal_condition || fail "$1: the portal's ExecCondition still refuses after the rollback"
}
kill_between_moves kill-between-moves
rm -rf "$W/run/portal.hold" # the reboot
if portal_condition; then fail "kill-between-moves: after a reboot the portal's ExecCondition lets it start without its data"; fi
[ -e "$W/run/portal.hold" ] || fail "kill-between-moves: the ExecCondition did not put the hold back"
mkdir -p "$W/srv/fff/data/orchestrator-inbox" # what a message to the dispatcher makes again
echo hello >"$W/srv/fff/data/orchestrator-inbox/m.txt"
if portal_condition; then fail "kill-between-moves: the portal may start on a data/ that only a message made"; fi
rolled_back kill-between-moves
[ "$(cat "$W/srv/fff"/.h4-stray-data.*/data/orchestrator-inbox/m.txt)" = hello ] || fail "kill-between-moves: the stray data/ was not kept"
kill_between_moves kill-between-moves-stop
out=$(after_stop signal killed KILL) || fail "after-stop failed: $out"
[ -e "$(mark_of)" ] && [ -e "$W/run/portal.hold" ] && [ ! -e "$W/run/watchdog.pause" ] || fail "kill-between-moves: after-stop did not bring data/ back held: $out"
res .error | matches -F "the portal is HELD" || fail "kill-between-moves result: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
rolled_back kill-between-moves-stop
echo "ok: a SIGKILL between the two moves of data/: the portal stays held over a reboot, and the next rollback finishes by itself"

# ---- 5b2. what the independent review of w11656 found ----
# applied NAME: a world whose split is done, both portals up.
applied() {
  world "$1"
  h4 apply --no-wait --backup-target biscuit --by ben >/dev/null || fail "$1: apply request failed"
  h4 run-request >"$W/apply.out" || fail "$1: apply failed: $(cat "$W/apply.out")"
  touch "$W/units/fff-cell@final-factory.service"
  : >"$W/cell.log"
  sum0=$(hub_sum)
}
# kill_all PID...: SIGKILL, the script before its children, as systemd's takes them together.
kill_all() {
  local p kids
  for p in "$@"; do
    kids=$(pgrep -P "$p" || true)
    kill -KILL "$p" 2>/dev/null || true
    # shellcheck disable=SC2086 # one word per child
    [ -z "$kids" ] || kill_all $kids
  done
}
# killed_split NAME: an apply killed in its split, and after-stop has run.
killed_split() {
  world "$1"
  h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
  sum0=$(hub_sum)
  bg_run "$W/split-started" FAKE_SPLIT_HANG="$W"
  kill_all "$KID"
  wait "$BG" 2>/dev/null || true
  after_stop signal killed KILL >/dev/null || fail "$1: after-stop failed"
  : >"$W/cell.log"
}

# A TERM just as the marker names the new snapshot: that snapshot is put back or deleted whole, never half deleted under its name.
applied term-at-marker
D=$W/srv/fff/data
printf '{"action":"rollback","by":"ben","undo":"%s"}' "$W/srv/fff/.h4-undo.gone00" >"$D/migrate-h4.mutating"
cat >"$tmp/bin/sync" <<X
#!/bin/bash
if [ -e "$W/arm" ] && grep -q '"undo": "$W/srv/fff/.h4-undo\.' "$D/migrate-h4.mutating"; then
  ls -d "$W/srv/fff"/.h4-undo.* >"$W/named"
  /bin/rm "$W/arm"
  kill -TERM \$PPID
fi
exit 0
X
cat >"$tmp/bin/rm" <<X
#!/bin/bash
case "\$*" in *"-rf"*"$W/srv/fff/.h4-undo."*) echo "\$*" >>"$W/rm-undo" ;; esac
exec /bin/rm "\$@"
X
chmod +x "$tmp/bin/sync" "$tmp/bin/rm"
touch "$W/arm"
h4 rollback --no-wait --by ben >/dev/null
if out=$(h4 run-request); then fail "term-at-marker: the rollback passed: $out"; fi
/bin/rm "$tmp/bin/sync" "$tmp/bin/rm"
[ -s "$W/named" ] || fail "term-at-marker: no TERM was sent: the test proves nothing: $out"
printf '%s\n' "$out" | matches -F "are back as before the split" || fail "term-at-marker: the snapshot the marker named was not put back: $out"
[ ! -e "$W/rm-undo" ] || fail "term-at-marker: a snapshot was deleted under its own name: $(cat "$W/rm-undo")"
[ "$sum0" = "$(hub_sum)" ] || fail "term-at-marker: the hub changed: $out"
[ "$(jq -r .undo "$D/migrate-h4.mutating")" = "$W/srv/fff/.h4-undo.gone00" ] || fail "term-at-marker: the earlier run's marker is gone: $out"
echo "ok: a TERM as the marker names the snapshot puts the hub back, and no snapshot is deleted under its name"

# --restore-backup with an older list of what free-originals deleted: the live list goes on, and a failure keeps it too.
if PATH="$tmp/bin:$PATH" cp --version >/dev/null 2>&1; then
  applied older-freed-log
  rm -f "$W/units/"*
  L=$W/srv/fff/data/h4-duplicates/removed.jsonl
  mkdir -p "$W/bk/data/h4-duplicates" "${L%/*}"
  printf '{"n":1}\n' >"$W/bk/data/h4-duplicates/removed.jsonl"
  printf '{"entries":{}}\n' >"$W/bk/data/vault.json"
  printf '{"n":1}\n{"n":2}\n{"n":3}\n' >"$L"
  cp "$L" "$W/log.before"
  if out=$(FAKE_VERIFY_FAIL_LIVE=1 h4 rollback --restore-backup "$W/bk" --without-freed-files --by ben); then fail "older-freed-log: passed though the vault does not verify"; fi
  cmp -s "$L" "$W/log.before" || fail "a failed --restore-backup lost lines of removed.jsonl: $(cat "$L")"
  out=$(h4 rollback --restore-backup "$W/bk" --without-freed-files --by ben) || fail "older-freed-log: --restore-backup failed: $out"
  cmp -s "$L" "$W/log.before" || fail "--restore-backup lost lines of removed.jsonl: $(cat "$L")"
  [ "$(cat "$W/bk/data/h4-duplicates/removed.jsonl")" = '{"n":1}' ] || fail "--restore-backup changed the backup"
  echo "ok: --restore-backup never shortens the list of what free-originals deleted"
fi

# A SIGKILL in --join-undo: the portal stays held over a reboot, and the next rollback takes the rest back first.
applied kill-join-undo
h4 rollback --no-wait --by ben >/dev/null
bg_run "$W/undo-hang" FAKE_JOIN_FAIL=live FAKE_UNDO_HANG="$W/undo-hang"
kill_all "$KID"
wait "$BG" 2>/dev/null || true
[ -e "$W/srv/fff/home/joined.txt" ] && [ -f "$W/srv/fff/data/h4-final-factory-cell.md" ] || fail "kill-join-undo: the kill was not in --join-undo: $(cat "$W/bg.out")"
rm -f "$W/run/portal.hold"
if portal_condition; then fail "kill-join-undo: the portal may start while files of the join are still in home/"; fi
after_stop signal killed KILL >/dev/null || fail "kill-join-undo: after-stop failed"
[ ! -f "$W/units/fff-portal.service" ] || fail "kill-join-undo: after-stop started the portal"
h4 rollback --no-wait --by ben >/dev/null
out=$(h4 run-request) || fail "kill-join-undo: the next rollback failed: $out"
[ ! -e "$W/srv/fff/home/joined.txt" ] || fail "kill-join-undo: the next rollback left the join's files: $out"
{ [ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] && portal_condition; } || fail "kill-join-undo: still held after the rollback: $out"
echo "ok: a SIGKILL while the join's own files are taken back keeps the portal held, and the next rollback finishes that"

# A put-back beside the journal of an earlier, finished join, cut off after its last move: the next rollback only lets go.
applied kill-old-journal
mkdir -p "$W/srv/fff/.h4-join-old"
printf '{"phase":"done","snapshot":"%s"}' "$W/srv/fff/.h4-undo.old000" >"$W/srv/fff/.h4-join-old/journal.json"
h4 rollback --no-wait --by ben >/dev/null
bg_run "$W/undo-hang" FAKE_VERIFY_FAIL_LIVE=1 FAKE_UNDO_HANG="$W/undo-hang"
kill_all "$KID"
wait "$BG" 2>/dev/null || true
after_stop signal killed KILL >/dev/null || fail "kill-old-journal: after-stop failed"
jq -r .error "$W/srv/fff/data/migrate-h4.result.json" | matches -F "put back the undo snapshot" && fail "kill-old-journal: after-stop offers a snapshot that is already back"
undo=$(jq -r .undo "$(mark_of)" 2>/dev/null) || fail "kill-old-journal: no marker: the test proves nothing: $(cat "$W/bg.out")"
{ [ ! -e "$undo/data" ] && [ -d "$undo/data.failed" ]; } || fail "kill-old-journal: the kill was not after the last move"
h4 rollback --no-wait --by ben >/dev/null
out=$(h4 run-request) || fail "kill-old-journal: the next rollback failed: $out"
{ [ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] && portal_condition; } || fail "kill-old-journal: still held after the rollback: $out"
echo "ok: a put-back cut off after its last move, beside an older join's journal, leaves nothing held after the next rollback"

# A split apply cut off at the same place: the hub is whole, so the next rollback joins nothing.
world kill-old-journal-apply
mkdir -p "$W/srv/fff/.h4-join-old"
printf '{"phase":"done","snapshot":"%s"}' "$W/srv/fff/.h4-undo.old000" >"$W/srv/fff/.h4-join-old/journal.json"
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
bg_run "$W/undo-hang" FAKE_SPLIT_FAIL=partial FAKE_UNDO_HANG="$W/undo-hang"
kill_all "$KID"
wait "$BG" 2>/dev/null || true
after_stop signal killed KILL >/dev/null || fail "kill-old-journal-apply: after-stop failed"
[ -e "$(mark_of)" ] || fail "kill-old-journal-apply: no marker: the test proves nothing: $(cat "$W/bg.out")"
: >"$W/node.log"
h4 rollback --no-wait --by ben >/dev/null
out=$(h4 run-request) || fail "kill-old-journal-apply: the next rollback failed: $out"
if grep -e '--join ' "$W/node.log" | matches -vF .h4-dryrun; then fail "kill-old-journal-apply: a whole hub was joined"; fi
{ [ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] && portal_condition; } || fail "kill-old-journal-apply: still held after the rollback: $out"
echo "ok: an apply's put-back cut off after its last move is finished by the next rollback, with nothing joined"

# No room for the marker: the put-back goes on.
applied full-disk-mark
mkdir -p "$W/srv/fff/.h4-join-old"
echo '{"phase":"done","snapshot":"x"}' >"$W/srv/fff/.h4-join-old/journal.json"
printf '#!/bin/bash\ncase "$*" in *migrate-h4.mutating*) exit 1 ;; esac\nexec /bin/ln "$@"\n' >"$tmp/bin/ln"
printf '#!/bin/bash\ncase "$*" in *marker.new*) echo "$*" >>"%s"; exit 1 ;; esac\nexec "%s" "$@"\n' "$W/mark-failed" "$(PATH="$tmp/bin:$PATH" command -v mv)" >"$tmp/mv.fake"
MV=$tmp/bin/mv # a link to the GNU one on a Mac: moved aside, never written through
if [ -e "$MV" ] || [ -L "$MV" ]; then mv "$MV" "$tmp/mv.real"; sed -i.bak "s#^exec .*#exec \"$tmp/mv.real\" \"\$@\"#" "$tmp/mv.fake"; fi
cp "$tmp/mv.fake" "$MV"
/bin/chmod +x "$tmp/bin/ln" "$MV"
h4 rollback --no-wait --by ben >/dev/null
if out=$(FAKE_VERIFY_FAIL_LIVE=1 h4 run-request); then fail "full-disk-mark: passed though the vault does not verify"; fi
/bin/rm "$tmp/bin/ln" "$MV"
[ ! -e "$tmp/mv.real" ] && [ ! -L "$tmp/mv.real" ] || /bin/mv "$tmp/mv.real" "$MV"
[ -s "$W/mark-failed" ] || fail "full-disk-mark: the marker did not fail: the test proves nothing: $out"
[ "$sum0" = "$(hub_sum)" ] || fail "full-disk-mark: the hub was not put back: $out"
printf '%s\n' "$out" | matches -F "are back as before the split" || fail "full-disk-mark: the put-back stopped: $out"
echo "ok: a snapshot that cannot get its marker (a full disk) is put back all the same"

# A forged "whole": a hub that says it is split is joined.
applied forged-whole
echo '{"action":"rollback","undo":"","waiting":true,"cellRan":true,"whole":true}' >"$(mark_of)"
rm -f "$W/units/"*
: >"$W/node.log"
out=$(h4 rollback --by ben) || fail "forged-whole: rollback failed: $out"
grep -e '--join ' "$W/node.log" | matches -vF .h4-dryrun || fail "forged-whole: a split hub was archived without the join: $out"
echo "ok: a marker that calls a split hub whole does not skip the join"

# The list as a link: root never copies what it points at.
applied linked-log
rm -f "$W/units/"*
mkdir -p "$W/bk/data" "$W/srv/fff/data/h4-duplicates"
echo '{"entries":{}}' >"$W/bk/data/vault.json"
echo root-only >"$W/secret"
ln -s "$W/secret" "$W/srv/fff/data/h4-duplicates/removed.jsonl"
if out=$(h4 rollback --restore-backup "$W/bk" --without-freed-files --by ben); then fail "linked-log: a link was taken for the list"; fi
printf '%s\n' "$out" | matches -F "is a link" || fail "linked-log: does not say why: $out"
[ ! -s "$W/cell.log" ] || fail "linked-log: the cell was touched: $(cat "$W/cell.log")"
h4 rollback --no-wait --by ben >/dev/null
if out=$(FAKE_VERIFY_FAIL_LIVE=1 h4 run-request); then fail "linked-log: passed though the vault does not verify"; fi
[ "$sum0" != "" ] && [ ! -e "$(mark_of)" ] || fail "linked-log: the put-back stopped at the link: $out"
if find "$W/srv/fff" -type f -name 'removed.jsonl*' -exec grep -l root-only {} + | matches .; then fail "linked-log: the file behind the link was copied"; fi
echo "ok: a list of deleted originals that is a link is refused, never read through"

# The marker is fff's to write: a path through .. or a link in it is no snapshot.
applied marker-path
P=$W/srv/fff/projects/legal
mkdir -p "$P/config" "$P/data" "$W/srv/fff/.h4-undo.x"
echo '{"legal":"secret"}' >"$P/data/vault.json"
ln -s "$P" "$W/srv/fff/.h4-undo.link"
for undo in "$W/srv/fff/.h4-undo.x/../projects/legal" "$W/srv/fff/.h4-undo.link"; do
  printf '{"action":"apply","by":"ben","undo":"%s"}' "$undo" >"$(mark_of)"
  h4 rollback --no-wait --by ben >/dev/null
  if out=$(FAKE_JOIN_FAIL=live h4 run-request); then fail "marker-path: passed though the join died"; fi
  [ "$(cat "$P/data/vault.json")" = '{"legal":"secret"}' ] && [ "$sum0" = "$(hub_sum)" ] || fail "a marker naming $undo moved another project's data: $out"
done
echo "ok: a marker that names a folder through .. or a link moves nothing"

# After an apply killed in its split, a rollback that fails does not start the half-made cell, nor the held portal.
for at in stop-portal rollback-finish-undo rollback; do
  killed_split "half-cell-$at"
  h4 rollback --no-wait --by ben >/dev/null
  if out=$(FFF_H4_TEST_FAIL_AT=$at h4 run-request); then fail "half-cell-$at: the rollback passed: $out"; fi
  ! grep '^create ' "$W/cell.log" | matches -v -e --no-start || fail "half-cell-$at: a failed rollback started the half-made cell: $(cat "$W/cell.log")"
  h4 rollback --no-wait --by ben >/dev/null
  out=$(h4 run-request) || fail "half-cell-$at: the next rollback failed: $out"
  [ "$sum0" = "$(hub_sum)" ] && [ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] || fail "half-cell-$at: not as before the split: $out"
done
echo "ok: a failed rollback never starts a cell that a cut-off split left half made"

# Killed as it takes its snapshot. Of a hub whose split was done: tried on copies again. After a cut-off split was put back:
# nothing to join, so no trial that must refuse; and after-stop does not suggest to start the half-made cell.
kill_in_take_undo() {
  mv "$tmp/bin/cp" "$tmp/bin/cp.real" 2>/dev/null || ln -s "$(command -v cp)" "$tmp/bin/cp.real"
  printf '#!/bin/bash\ncase "$*" in *.h4-undo.*) if [ -e "%s" ]; then /bin/rm "%s"; kill -KILL $PPID; exit 1; fi ;; esac\nexec "%s" "$@"\n' "$W/arm" "$W/arm" "$tmp/bin/cp.real" >"$tmp/bin/cp"
  chmod +x "$tmp/bin/cp"
  touch "$W/arm"
  h4 rollback --no-wait --by ben >/dev/null
  h4 run-request >"$W/killed.out" 2>&1 || true
  mv "$tmp/bin/cp.real" "$tmp/bin/cp"
  [ ! -e "$W/arm" ] || fail "kill_in_take_undo: nothing was killed: $(cat "$W/killed.out")"
  after_stop signal killed KILL >/dev/null || fail "after-stop failed"
  : >"$W/node.log"
}
applied kill-snapshot
kill_in_take_undo
res .error | matches -F "or start fff-cell@final-factory.service" || fail "kill-snapshot: after-stop does not say the cell may start: $(res .error)"
h4 rollback --no-wait --by ben >/dev/null
if out=$(FAKE_JOIN_FAIL=copy h4 run-request); then fail "kill-snapshot: no trial on copies: $out"; fi
[ "$(res .stage)" = rollback-trial ] && [ -e "$(mark_of)" ] || fail "kill-snapshot: refused elsewhere, or the hold is gone: $(res .stage)"
: >"$W/cell.log"
h4 rollback --no-wait --by ben >/dev/null
if out=$(FFF_H4_TEST_FAIL_AT=rollback h4 run-request); then fail "kill-snapshot: passed at a failing stage"; fi
{ matches '^create final-factory' "$W/cell.log" && ! matches -e '--no-start' "$W/cell.log"; } || fail "kill-snapshot: the cell that ran before was not started again: $(cat "$W/cell.log")"
killed_split kill-snapshot-whole
kill_in_take_undo
res .error | matches -F "do not start fff-cell@final-factory.service" || fail "kill-snapshot-whole: after-stop suggests to start a half-made cell: $(res .error)"
h4 rollback --no-wait --by ben >/dev/null
out=$(h4 run-request) || fail "kill-snapshot-whole: the next rollback failed: $out"
! matches -e '--join ' "$W/node.log" || fail "kill-snapshot-whole: a join with no split to take back: $(cat "$W/node.log")"
[ "$sum0" = "$(hub_sum)" ] && [ -f "$W/units/fff-portal.service" ] && [ ! -e "$(mark_of)" ] || fail "kill-snapshot-whole: not as before the split: $out"
echo "ok: a rollback killed as it takes its snapshot is tried on copies again, or finished when there is nothing to join"

# Something makes data/ again between the put-back's two moves: the hub's data never ends up inside it.
if PATH="$tmp/bin:$PATH" mv --version >/dev/null 2>&1; then
  world remade-data
  h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
  sum0=$(hub_sum)
  bg_run "$W/between-moves" FAKE_SPLIT_FAIL=partial FFF_H4_TEST_HANG_MOVES="$W/between-moves"
  mkdir -p "$W/srv/fff/data/orchestrator-inbox"
  echo hello >"$W/srv/fff/data/orchestrator-inbox/m.txt"
  pkill -P "$KID" sleep || fail "remade-data: no hook to end"
  wait "$BG" 2>/dev/null || true
  [ ! -e "$W/srv/fff/data/data" ] || fail "remade-data: the hub's data was put inside the new data/"
  [ ! -f "$W/units/fff-portal.service" ] || fail "remade-data: the portal was started without its data"
  rolled_back remade-data
  echo "ok: a data/ made again between the two moves never swallows the hub's data"
fi

# An apply beside an earlier run's marker is refused: its snapshot and marker would take that one's place.
world apply-marked
echo '{"action":"apply","by":"ben","since":"x","undo":"/nowhere"}' >"$(mark_of)"
if out=$(h4 apply --no-wait --backup-target biscuit --by ben); then fail "an apply was accepted beside a marker: $out"; fi
printf '%s\n' "$out" | matches -F "roll it back first" || fail "apply does not say why it refuses: $out"
echo '{"action":"apply","by":"ben","port":7412,"publicUrl":"https://ff.example.ts.net"}' >"$W/srv/fff/data/migrate-h4.request"
if out=$(h4 run-request); then fail "a requested apply ran beside a marker: $out"; fi
[ "$(jq -r .undo "$(mark_of)")" = /nowhere ] && [ -f "$W/units/fff-portal.service" ] || fail "a refused apply changed the marker or the portal: $out"
echo "ok: apply is refused while an earlier run's marker is there"

# ---- 5c. the watch over the new cell (w11540) ----
# expect_watch_undone NAME WORDS [ENV...]: the cell does not hold before the portal starts: undone, the cause in the result.
expect_watch_undone() {
  local name=$1 words=$2 sum0 out
  shift 2
  world "watch-$name"
  [ "$name" != oom ] || cell_memory 500 1
  [ "$name" != near-cap ] || cell_memory 940 0
  h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
  sum0=$(hub_sum)
  if out=$(for kv in "$@"; do export "${kv?}"; done; h4 run-request); then fail "watch $name: run-request succeeded: $out"; fi
  no_unbound "$out" "watch $name"
  { [ "$(res .stage)" = start-cell ] && [ "$(res .hubRestored)" = yes ]; } || fail "watch $name: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
  res .error | matches -F "$words" || fail "watch $name: the cause is missing: $(res .error)"
  [ "$sum0" = "$(hub_sum)" ] || fail "watch $name: the hub was not put back"
  { [ -f "$W/units/fff-portal.service" ] && [ ! -f "$W/units/fff-cell@final-factory.service" ]; } || fail "watch $name: portal or cell state"
  echo "ok: watch: a cell that does not hold ($name) is undone before the portal starts, with the cause"
}
expect_watch_undone restarts "it stopped and was restarted 1 time(s)" FAKE_CELL_RESTARTS=1
expect_watch_undone oom "it ran out of memory: 1 process(es) killed at its cap of 1024 MB"
expect_watch_undone near-cap "it uses 940 MB of its cap of 1024 MB"
expect_watch_undone silent "it has not answered /api/health for" FAKE_CELL_SILENT=1

# It fails once the portal is back: the hub has new data, so nothing is put back; the snapshot is kept and named.
world watch-late
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
if out=$(FAKE_CELL_RESTARTS=2 FAKE_CELL_LATE=1 h4 run-request); then fail "watch late: run-request succeeded: $out"; fi
no_unbound "$out" "watch late"
{ [ "$(res .ok)" = false ] && [ "$(res .stage)" = watch-cell ] && [ "$(res .hubRestored)" = no ] && [ "$(res .portal)" = running ]; } ||
  fail "watch late: $(cat "$W/srv/fff/data/migrate-h4.result.json")"
res .error | matches -F "restarted 2 time(s)" || fail "watch late: the cause is missing: $(res .error)"
[ -d "$(res .undoSnapshot)" ] || fail "watch late: the undo snapshot is not kept: $(res .undoSnapshot)"
{ [ -f "$W/srv/fff/data/h4-final-factory-cell.md" ] && [ -f "$W/units/fff-portal.service" ]; } || fail "watch late: the hub was put back or is stopped"
{ [ ! -e "$W/run/watchdog.pause" ] && [ ! -e "$W/run/portal.hold" ]; } || fail "watch late: paused or held"
echo "ok: watch: a cell that fails after the portal is back is reported; the hub keeps its data and the snapshot is kept"

# ---- 6. the hub secret ----
world secret-reused
mkdir -p "$W/srv/fff/secrets/cells"
printf '%s\n' "$(printf 'a%.0s' $(seq 64))" >"$W/srv/fff/secrets/cells/final-factory"
sec0=$(sha256sum <"$W/srv/fff/secrets/cells/final-factory")
out=$(h4 dry-run --backup-target biscuit) || fail "dry-run with an earlier try's secret failed: $out"
printf '%s\n' "$out" | matches -F "exists from an earlier try and is reused" || fail "secret not reported as reused: $out"
h4 apply --no-wait --backup-target biscuit --by ben >/dev/null
out=$(h4 run-request) || fail "apply with an earlier try's secret failed: $out"
printf '%s\n' "$out" | matches -F "exists: reused" || fail "secret not reused: $out"
[ "$sec0" = "$(sha256sum <"$W/srv/fff/secrets/cells/final-factory")" ] || fail "the existing secret was replaced"
world secret-bad
mkdir -p "$W/srv/fff/secrets/cells"
printf 'not-a-secret\n' >"$W/srv/fff/secrets/cells/final-factory"
if out=$(h4 dry-run); then fail "dry-run passed a secret fff-cell refuses: $out"; fi
printf '%s\n' "$out" | matches -F "is not 64 hex digits" || fail "bad secret not caught: $out"
echo "ok: an earlier try's hub secret is reused unchanged; a bad one fails the checks"

# ---- 7. fff-cell check and free-port, the real script ----
world cellcmd
cell() {
  FFF_TEST_NOROOT=1 FFF_LIB=$W/lib FFF_CONF=$W/fff.conf FFF_CELLS_ETC=$W/etc FFF_SYSTEMCTL=$tmp/bin/fake-systemctl FFF_MEMINFO=$W/meminfo \
    FFF_PATH_PREFIX=$tmp/bin UNITS=$W/units SC_LOG=$W/sc.log bash "$REAL_CELL" "$@" 2>&1
}
[ "$(cell free-port final-factory)" = 7412 ] || fail "free-port: $(cell free-port final-factory)"
mkdir -p "$W/etc/old"
printf '{"id":"old","port":7412,"state":"archived"}\n' >"$W/etc/old/cell.json"
[ "$(cell free-port final-factory)" = 7413 ] || fail "free-port gave an archived cell's port"
mkdir -p "$W/etc/final-factory"
printf '{"id":"final-factory","port":7420,"state":"archived"}\n' >"$W/etc/final-factory/cell.json"
[ "$(cell free-port final-factory)" = 7420 ] || fail "free-port did not keep the cell's own port"
cell check final-factory --port 7420 --public-url https://fff.example.ts.net/p/final-factory --memory-max 1.5G >/dev/null || fail "check refused the cell's own port"
if out=$(cell check final-factory --port 7410); then fail "check accepted the hub's port"; fi
printf '%s\n' "$out" | matches -F "is not in 7411-7499" || fail "hub port: $out"
if out=$(cell check final-factory --port 7420 --memory-max 3500M); then fail "check accepted a cap the VM has no room for"; fi
if out=$(cell check final-factory --port 7420 --memory-max 9G); then fail "check accepted 9G"; fi
mkdir -p "$W/srv/fff/projects/final-factory/config"
printf '{"port":7430}\n' >"$W/srv/fff/projects/final-factory/config/config.json"
if out=$(cell check final-factory --port 7420); then fail "check accepted a port the cell's config.json disagrees with"; fi
printf '%s\n' "$out" | matches -F "has port 7430" || fail "config port: $out"
# memory-for: 1 GB and 256 MB per 1,000 sessions, never more than the VM has beside the hub and cell legal (MemoryMax 1G).
sessions() { jq -n --argjson n "$1" '{sessions: [range($n)]}' >"$W/srv/fff/data/state.json"; }
for want in "0 1024M" "2000 1536M" "14000 2436M" "40000 2436M"; do
  sessions "${want% *}"
  [ "$(cell memory-for final-factory --from-hub)" = "${want#* }" ] || fail "memory-for ${want% *} sessions: $(cell memory-for final-factory --from-hub), want ${want#* }"
done
echo "ok: memory-for grows with the sessions and stops at what the hub and the other cells leave"
echo "ok: fff-cell check mirrors create's checks; free-port keeps a cell's own port, skips held and archived ones"
