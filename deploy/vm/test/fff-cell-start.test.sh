#!/usr/bin/env bash
# the fakes written below are single-quoted on purpose: they read their variables when they run
# shellcheck disable=SC2016
# Starting a project's stopped portal (w11544, `fff-cell start` and the hub's "start" request), against a fake systemctl, ss
# and curl: no root, no VM, run by lint.sh. What it checks:
#   a failed cell starts with the cap its data needs, its failed state and the watchdog's count cleared, its port, name,
#   config, key and data byte for byte as they were; a cap asked for is applied when the server can spare it and refused
#   when not; --check changes nothing; a running, unknown, archived, damaged or held cell is refused, and so is a taken
#   port; `apply` takes a start request once, refuses an old one, and leaves root's own record for `status`.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=$PWD/deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
matches() { grep "$@" >/dev/null; }
command -v jq >/dev/null || fail "jq is needed"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

export FAKE=$tmp/fake
mkdir -p "$FAKE" "$tmp/bin"
# One unit's state is a file's text; `starts` says what a start makes of it.
cat >"$tmp/bin/systemctl" <<'SH'
#!/bin/bash
echo "$*" >>"$FAKE/calls"
state() { cat "$FAKE/state" 2>/dev/null || echo inactive; }
case $1 in
  show)
    case $3 in
      ActiveState) state ;;
      ActiveEnterTimestamp) echo "Fri 2026-12-25 10:00:00 UTC" ;;
      NRestarts) echo 0 ;;
      ControlGroup) echo /cell ;;
      *) echo ;;
    esac ;;
  is-active) [ "$(state)" = active ] ;;
  is-failed) [ "$(state)" = failed ] ;;
  is-enabled) cat "$FAKE/enabled" ;;
  disable) echo disabled >"$FAKE/enabled" ;;
  enable) echo enabled >"$FAKE/enabled"; cat "$FAKE/starts" >"$FAKE/state"; [ ! -e "$FAKE/enable-fails" ] || { echo "Job failed" >&2; exit 1; } ;;
  start | reset-failed | daemon-reload) ;;
  *) echo "fake systemctl: $1" >&2; exit 1 ;;
esac
SH
printf '#!/bin/sh\ncat "$FAKE/ss" 2>/dev/null || true\n' >"$tmp/bin/ss"
printf '#!/bin/sh\n[ "$(cat "$FAKE/state")" = active ]\n' >"$tmp/bin/curl"
printf '#!/bin/sh\nshift 3\nexec "$@"\n' >"$tmp/bin/runuser"
printf '#!/bin/sh\nexit 0\n' >"$tmp/bin/journalctl"
# install without the owners, which only root can give.
cat >"$tmp/bin/install" <<'SH'
#!/bin/bash
dir=0 mode=0755 args=()
while [ $# -gt 0 ]; do
  case $1 in -d) dir=1 ;; -D) ;; -m) mode=$2; shift ;; -o | -g) shift ;; *) args+=("$1") ;; esac
  shift
done
if [ "$dir" = 1 ]; then mkdir -p "${args[@]}"; else mkdir -p "$(dirname "${args[1]}")" && cp "${args[0]}" "${args[1]}" && chmod "$mode" "${args[1]}"; fi
SH
chmod +x "$tmp/bin/"*

cat >"$tmp/fff.conf.in" <<CONF
FFF_ROOT=@W@/srv
FFF_USER=$(id -un)
CONF
FFF_PATH_PREFIX=$tmp/bin:$(dirname "$(command -v jq)")
export FFF_PATH_PREFIX FFF_SYSTEMCTL=$tmp/bin/systemctl FFF_LIB=$G FFF_TEST_NOROOT=1 FFF_CELL_LOCKED=1 CELL_HEALTH_WAIT_SEC=3
export FFF_RUN_DIR FFF_CELLS_ETC FFF_CONF FFF_UNITS_DIR FFF_MEMINFO FFF_CGROUP_ROOT

U=fff-cell@shop.service
n=0
memory() { printf 'MemTotal: %d kB\nMemAvailable: %d kB\n' $(($1 * 1024)) $(($2 * 1024)) >"$FFF_MEMINFO"; }
# fresh: a new server of 7934 MB with a cell that failed: 3750 chats (1024 + 960 MB wanted), recorded at 1536M, given up by
# the watchdog.
fresh() {
  n=$((n + 1))
  W=$tmp/w$n ROOT=$tmp/w$n/srv
  FFF_RUN_DIR=$W/run FFF_CELLS_ETC=$W/cells FFF_CONF=$W/fff.conf FFF_UNITS_DIR=$W/units FFF_MEMINFO=$W/meminfo FFF_CGROUP_ROOT=$W/cgroup
  ETC=$FFF_CELLS_ETC WD=$W/run/watchdog/$U.json CAP=$W/units/$U.d/memory.conf REQ=$ROOT/data/cell-requests RES=$ROOT/data/cell-results
  mkdir -p "$REQ" "$ROOT/config" "$ROOT/projects/shop/config" "$ROOT/projects/shop/data" "$ETC/shop" "$ETC/legal" "$W/run/watchdog" "$W/units" "$W/cgroup/cell"
  sed "s|@W@|$W|" "$tmp/fff.conf.in" >"$FFF_CONF"
  echo '{"id":"shop","port":7412,"name":"The Shop","state":"active","memoryMax":"1536M"}' >"$ETC/shop/cell.json"
  echo '{"id":"legal","port":7411,"name":"Legal","state":"active"}' >"$ETC/legal/cell.json"
  echo '{"a":1}' >"$ROOT/projects/shop/config/config.json"
  echo key >"$ETC/shop/vault.key"
  jq -cn '{sessions: [range(3750)]}' >"$ROOT/projects/shop/data/state.json"
  echo '{"attempts":3,"nextAt":1766700000,"healthySince":0,"downSince":1766690000,"missSince":0}' >"$WD"
  echo 1048576000 >"$W/cgroup/cell/memory.current"
  echo 1572864000 >"$W/cgroup/cell/memory.peak"
  # The lines whose names start like the two read, too: neither may be taken for them.
  printf 'anon 314572800\nfile 681574400\nanon_thp 1048576\nfile_mapped 2097152\n' >"$W/cgroup/cell/memory.stat"
  echo failed >"$FAKE/state"
  echo active >"$FAKE/starts"
  echo enabled >"$FAKE/enabled"
  rm -f "$FAKE/enable-fails"
  : >"$FAKE/ss"
  : >"$FAKE/calls"
  memory 7934 6129
}
cell() { bash "$G/fff-cell" "$@" 2>&1; }
kept() {
  cat "$ROOT/projects/shop/config/config.json" "$ETC/shop/vault.key" "$ROOT/projects/shop/data/state.json" "$ETC/legal/cell.json" | cksum
  jq -c '[.id, .port, .name, .state]' "$ETC/shop/cell.json"
}
started() { matches "^enable --now" "$FAKE/calls"; }
# refused WORDS ARGS...: a start that must be refused, saying WORDS, with nothing changed.
refused() {
  local words=$1 out before after
  shift
  before=$(cat "$ETC/shop/cell.json" "$WD" | cksum)
  if out=$(cell start "$@"); then fail "start $* was not refused: $out"; fi
  printf '%s' "$out" | matches -- "$words" || fail "start $*: not '$words': $out"
  after=$(cat "$ETC/shop/cell.json" "$WD" | cksum)
  [ "$before" = "$after" ] || fail "start $*: a refusal changed the record or the watchdog's count"
  if started; then fail "start $*: a refused start started the unit"; fi
  [ ! -e "$CAP" ] || fail "start $*: a refused start wrote a memory cap"
}

fresh
before=$(kept)
out=$(cell start shop --check) || fail "--check: $out"
printf '%s' "$out" | matches 'can be started, with a memory cap of 1984 MB' || fail "--check: $out"
if started; then fail "--check started the unit"; fi
if [ ! -e "$WD" ] || [ -e "$CAP" ]; then fail "--check changed something"; fi
out=$(cell start shop) || fail "start: $out"
printf '%s' "$out" | matches 'answers on 127.0.0.1:7412' || fail "start: $out"
matches -x 'MemoryMax=1984M' "$CAP" || fail "start kept the old cap: $(cat "$CAP")"
[ "$(jq -r .memoryMax "$ETC/shop/cell.json")" = 1984M ] || fail "the new cap was not recorded"
[ ! -e "$WD" ] || fail "the watchdog's count was kept"
matches -x "reset-failed $U" "$FAKE/calls" || fail "the failed state was not cleared"
[ "$(kept)" = "$before" ] || fail "start changed the cell's port, name, config, key, data or another cell"
echo "ok: a failed cell starts with the cap its data needs, and only its cap changes"

fresh
out=$(cell start shop --memory-max 2G) || fail "start --memory-max 2G: $out"
matches -x 'MemoryMax=2G' "$CAP" || fail "the cap asked for was not applied"
fresh
refused 'more than this VM can give shop' shop --memory-max 3G
refused 'more than this VM can give shop' shop --memory-max 4G
refused 'too small' shop --memory-max 100M
refused 'must match' shop --memory-max 'lots'
memory 7934 1500
refused '1500 MB free' shop
fresh
memory 12000 9000
out=$(cell start shop --memory-max 4G) || fail "a cap over 3G on a server with the room: $out"
matches -x 'MemoryMax=4G' "$CAP" || fail "a cap over 3G was not applied"
echo "ok: a cap asked for is applied, or refused when it is too small or more than the server can spare"

fresh
out=$(cell start shop --memory-max 1G --check) || fail "a low cap: $out"
printf '%s' "$out" | matches 'less than its data needs (1984M)' || fail "a cap below what the data needs was not warned about: $out"
fresh
echo '{"id":"shop","port":7412,"name":"The Shop","state":"active","memoryMax":"3G"}' >"$ETC/shop/cell.json"
out=$(cell start shop) || fail "a recorded cap over the room: $out"
matches -x 'MemoryMax=2558M' "$CAP" || fail "a recorded cap of 3G was not cut to the 2558M the server can spare: $(cat "$CAP")"
echo "ok: a low cap is warned about, and a recorded cap is never more than the server can spare"

for how in dies enable-fails; do
  fresh
  echo failed >"$FAKE/starts"
  [ "$how" = dies ] || touch "$FAKE/enable-fails"
  echo disabled >"$FAKE/enabled"
  mkdir -p "${CAP%/*}"
  printf '[Service]\nMemoryMax=1536M\n' >"$CAP"
  before=$(cat "$CAP" "$ETC/shop/cell.json")
  if out=$(cell start shop --memory-max 2G); then fail "$how: a failed start passed: $out"; fi
  started || fail "$how: the start was not tried: $out"
  [ "$(cat "$CAP" "$ETC/shop/cell.json")" = "$before" ] || fail "$how: a failed start left the new cap: $(cat "$CAP" "$ETC/shop/cell.json")"
  [ "$(cat "$FAKE/enabled")" = disabled ] || fail "$how: a failed start left the unit enabled"
done
fresh
echo failed >"$FAKE/starts"
if out=$(cell start shop); then fail "a failed start passed: $out"; fi
[ ! -e "$CAP" ] || fail "a failed start left a cap file where there was none"
[ "$(cat "$FAKE/enabled")" = enabled ] || fail "a failed start disabled a unit that was enabled"
echo "ok: a start that fails puts the cap, the record and the unit's enabling back"

fresh
echo active >"$FAKE/state"
refused 'is not stopped' shop
echo activating >"$FAKE/state"
refused 'is not stopped' shop
echo failed >"$FAKE/state"
refused 'there is no cell nosuch' nosuch
refused 'the id is' '../shop'
refused 'fff-cell start ID' shop --wipe
echo LISTEN >"$FAKE/ss"
refused 'port 7412 is in use' shop
fresh
touch "$FFF_RUN_DIR/portal.hold"
refused 'the server is held' shop
fresh
mv "$ETC/shop/vault.key" "$W/key"
refused 'vault.key is missing' shop
fresh
echo '{"id":"shop","port":7412,"name":"The Shop","state":"archived"}' >"$ETC/shop/cell.json"
refused 'recorded as archived' shop
echo "ok: a running, unknown, archived, damaged or held cell is refused, and so is a taken port"

# request AT [MEM]: the request fff-ops-priv leaves for shop.
request() {
  jq -cn --arg at "$1" --arg mem "${2:-}" '{v: 1, action: "start", id: "shop", by: "lothsahn", at: $at} + (if $mem == "" then {} else {memoryMax: $mem} end)' >"$REQ/shop.json"
}
fresh
request "$(date -u +%FT%TZ)" 2G
out=$(cell apply) || fail "apply: $out"
[ "$(jq -c '[.action, .id, .ok]' "$RES/shop.json")" = '["start","shop",true]' ] || fail "apply's answer: $(cat "$RES/shop.json"); $out"
[ ! -e "$REQ/shop.json" ] || fail "apply kept the request"
matches -x 'MemoryMax=2G' "$CAP" || fail "apply left the request's cap out"
out=$(cell status shop)
printf '%s' "$out" | matches 'memory:  own memory (anon) 300 MB, cap 2048 MB; act now when own memory is over 1365 MB' || fail "status: own memory: $out"
printf '%s' "$out" | matches 'memory:  file cache 650 MB,' || fail "status: file cache: $out"
printf '%s' "$out" | matches 'memory:  total now 1000 MB, peak total since it started 1500 MB; both count the file cache' || fail "status: total memory: $out"
rm "$W/cgroup/cell/memory.stat"
out=$(cell status shop) || fail "status without memory.stat: $out"
printf '%s' "$out" | matches 'own memory (anon) unknown, cap 2048 MB' || fail "status without memory.stat: $out"
printf '%s' "$out" | matches 'by lothsahn: it answered' || fail "status: the last start: $out"
fresh
echo failed >"$FAKE/starts"
request "$(date -u +%FT%TZ)"
cell apply >/dev/null
[ "$(jq -c '.ok' "$RES/shop.json")" = false ] || fail "a start that failed was answered as ok"
out=$(cell status shop)
printf '%s' "$out" | matches 'by lothsahn: failed: .*failed before it answered' || fail "status: a failed start: $out"
for at in 2020-01-01T00:00:00Z 2099-01-01T00:00:00Z yesterday ''; do
  fresh
  request "$at"
  cell apply >/dev/null
  jq -r .error "$RES/shop.json" | matches 'good for 15 minutes' || fail "a start from '$at': $(cat "$RES/shop.json")"
  if started; then fail "a start from '$at' was acted on"; fi
  [ "$(jq -r .action "$RES/shop.json")" = start ] || fail "a refused start's answer does not say it was a start: $(cat "$RES/shop.json")"
  out=$(cell status shop)
  printf '%s' "$out" | matches 'by lothsahn: failed: a start is good for 15 minutes' || fail "status does not show the refused start: $out"
  [ ! -e "$REQ/shop.json" ] || fail "a start from '$at' was kept"
done
# Two requests in one file name no single action: refused, never taken for the archive.
fresh
request "$(date -u +%FT%TZ)"
twice=$(cat "$REQ/shop.json" "$REQ/shop.json")
printf '%s\n' "$twice" >"$REQ/shop.json"
before=$(cat "$ETC/shop/cell.json")
cell apply >/dev/null || true
[ "$(jq -c '[.action, .ok]' "$RES/shop.json")" = '["",false]' ] || fail "a file with two requests was answered: $(cat "$RES/shop.json")"
[ "$(cat "$ETC/shop/cell.json")" = "$before" ] || fail "a file with two requests changed the cell"
if started; then fail "a file with two requests started the cell"; fi
echo "ok: apply acts on a start request once, refuses an old one, and status shows how the start went"
