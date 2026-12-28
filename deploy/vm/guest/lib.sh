# shellcheck shell=bash
# Shared by the portal VM's guest scripts (deploy/vm/guest; installed in /usr/local/lib/fff). Sourced, never run.
set -o errexit -o nounset -o pipefail

# A root PATH of its own: fff-update also runs as fff-portal.service's ExecStartPre, which inherits that unit's PATH
# (no sbin), and runuser is in /usr/sbin.
# (FFF_PATH_PREFIX: only the unit tests set it, for a jq that is not in the system folders.)
export PATH=${FFF_PATH_PREFIX:+$FFF_PATH_PREFIX:}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
FFF_LIB=${FFF_LIB:-/usr/local/lib/fff}
FFF_CONF=${FFF_CONF:-/etc/fff/fff.conf}
# The token vault's key (docs/vault.md): root only, outside the data folder; fff-portal.service loads it as a credential.
FFF_VAULT_KEY=${FFF_VAULT_KEY:-/etc/fff/vault.key}
# The portal's agents' account switch (w5651, fffctl agents): off, warn or on; fff-portal.service names it (FFF_AGENT_SWITCH).
FFF_AGENT_SWITCH=${FFF_AGENT_SWITCH:-/etc/fff/agent-account}
# The project cells' registry (w8913 S2c, fff-cell): root's, one folder per cell with its vault key, outside /srv/fff.
FFF_CELLS_ETC=${FFF_CELLS_ETC:-/etc/fff/cells}
DRY_RUN=${DRY_RUN:-0}

log() { printf '%s fff: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
warn() { log "WARNING: $*"; }
die() { log "ERROR: $*"; exit 1; }
# matches ARGS...: grep that reads all of its input. "grep -q" stops at the first match, and the writer of a pipe into it
# then dies of SIGPIPE, which pipefail turns into a failure (nft 1.1 on Ubuntu 26.04 hit it).
matches() { grep "$@" >/dev/null; }
# FFF_TEST_NOROOT=1: the unit tests (deploy/vm/test) run the scripts as themselves, against fakes.
need_root() { [ "$(id -u)" -eq 0 ] || [ "${FFF_TEST_NOROOT:-}" = 1 ] || die "run as root (sudo $0 ...)"; }

run_cmd() {
  if [ "$DRY_RUN" = 1 ]; then
    printf 'DRY-RUN would run:' >&2
    printf ' %q' "$@" >&2
    printf '\n' >&2
  else
    "$@"
  fi
}

# key_primary_fprs FILE: the fingerprint of every primary key in an OpenPGP key file (armored or not), one per line.
# Subkeys' fingerprints are left out: a vendor pins its primary keys.
key_primary_fprs() {
  gpg --batch --show-keys --with-colons "$1" 2>/dev/null | awk -F: '$1 == "pub" { p = 1; next } $1 == "fpr" && p { print $10; p = 0 }'
}

# verify_key_fprs FILE FPR...: dies unless FILE holds at least one key and every primary key in it is one of the pinned
# fingerprints (w5530: an apt signing key fetched over the network is trusted only by its fingerprint). An unlisted key,
# an extra key in the file, an unreadable file and a wrong fingerprint all fail, naming what was found.
verify_key_fprs() {
  local file=$1 found f p ok
  shift
  found=$(key_primary_fprs "$file")
  [ -n "$found" ] || die "apt key check FAILED: $file holds no readable OpenPGP key"
  for f in $found; do
    ok=0
    for p in "$@"; do [ "$f" = "$p" ] && ok=1; done
    [ "$ok" = 1 ] || die "apt key check FAILED: $file has the key $f, expected one of: $* (the vendor's key changed, or the download was tampered with; nothing was installed)"
  done
}

# write_file PATH MODE [OWNER]: stdin to PATH when it differs; prints "changed" when it wrote (or would).
write_file() {
  local path=$1 mode=$2 owner=${3:-root:root} tmp
  tmp=$(mktemp "${TMPDIR:-/tmp}/fff-write.XXXXXX")
  cat >"$tmp"
  if [ -f "$path" ] && cmp -s "$tmp" "$path"; then rm -f "$tmp"; return 0; fi
  if [ "$DRY_RUN" = 1 ]; then
    log "DRY-RUN would write $path ($mode, $owner, $(wc -c <"$tmp") bytes)"
  else
    install -D -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$tmp" "$path"
  fi
  rm -f "$tmp"
  echo changed
}

# install_scripts SRC: every helper script from SRC (a deploy/vm/guest folder) to where the VM runs it: fffctl in
# /usr/local/sbin, the rest in $FFF_LIB. install.sh does it from its clone; fff-update from each release it switches to,
# so "fffctl update" keeps fffctl and its helpers as new as the portal. Prints the names it changed. write_file replaces
# a file by a new one (install), so a script running from the old copy reads on undisturbed.
install_scripts() {
  local src=$1 f c=""
  run_cmd install -d -m 0755 "$FFF_LIB"
  for f in lib.sh fff.conf.example config.vm.example.json machines.ssh fff-ops-shell-env; do [ -z "$(write_file "$FFF_LIB/$f" 0644 <"$src/$f")" ] || c+=" $f"; done
  for f in fff-update fff-health fff-stop-note fff-watchdog fff-backup fff-backup-drill fff-base-refresh fff-migrate fff-migrate-h4 fff-machine-ssh fff-ops-launch fff-ops-priv fff-ops-ssh fff-ops-scp-ssh fff-ops-sync fff-ops-agy fff-ops-mcp-relay fff-agent-launch fff-agent-views fff-cell; do [ -z "$(write_file "$FFF_LIB/$f" 0755 <"$src/$f")" ] || c+=" $f"; done
  # The orchestration worker's PATH (w597): its ssh and fffctl, each one sudo call to a wrapper above; its scp and sftp
  # (w612), /usr/bin/scp and sftp as itself over fff-ops-scp-ssh; its fff-machine-ssh (w676), through fff-ops-priv.
  for f in ssh fffctl scp sftp fff-machine-ssh; do [ -z "$(write_file "$FFF_LIB/ops-bin/$f" 0755 <"$src/ops-bin/$f")" ] || c+=" ops-bin/$f"; done
  [ -z "$(write_file /usr/local/sbin/fffctl 0755 <"$src/fffctl")" ] || c+=" fffctl"
  # The agents' unit template: fff-cell renders each project cell's fff-<id>-agent@.service from it (w8913 S2c).
  [ -z "$(write_file "$FFF_LIB/units/fff-agent@.service.in" 0644 <"$src/units/fff-agent@.service.in")" ] || c+=" units/fff-agent@.service.in"
  echo "${c# }"
}

# tailnet_url: this VM's own https address on the tailnet (https://<node>.<tailnet>.ts.net, the Funnel URL), or nothing
# while Tailscale has not joined.
tailnet_url() {
  command -v tailscale >/dev/null || return 0
  tailscale status --json 2>/dev/null | jq -r 'if .BackendState == "Running" then (.Self.DNSName // "" | rtrimstr(".")) else "" end' 2>/dev/null |
    sed -nE 's#^(.+)$#https://\1#p' || true
}

# sync_public_url: config.json publicUrl (machines and the outside watchdog reach the portal there) set to tailnet_url
# when it is empty or another ts.net address (a renamed node, a copy from another portal). A URL off ts.net was set by
# a person on purpose and stays. Succeeds when it changed the file, so the caller restarts the portal.
sync_public_url() {
  local cfg=$FFF_ROOT/config/config.json want have
  [ -f "$cfg" ] || return 1
  want=$(tailnet_url)
  if [ -z "$want" ]; then log "publicUrl: Tailscale has not joined yet, so it stays as it is (fffctl tailscale-join sets it)"; return 1; fi
  have=$(jq -r '.publicUrl // ""' "$cfg" 2>/dev/null || true)
  have=${have%/}
  [ "$have" != "$want" ] || return 1
  if [ -n "$have" ] && ! printf '%s' "$have" | matches -E '^https://[^/]+\.ts\.net$'; then
    log "publicUrl: $have is not on ts.net, so it stays (this VM's tailnet address is $want)"
    return 1
  fi
  if [ "$DRY_RUN" = 1 ]; then log "DRY-RUN would set config.json publicUrl to $want (was ${have:-empty})"; return 1; fi
  # fff edits its own config (w5531: root writing in fff's folder would follow a link fff put there).
  no_link "$cfg" "setting publicUrl" || return 1
  # shellcheck disable=SC2016 # expands in the inner sh, as fff
  as_fff sh -c 'umask 077 && t=$(mktemp "${1%/*}/.config.XXXXXX") && jq --arg url "$2" ".publicUrl = \$url" "$1" >"$t" &&
    cp -p --remove-destination "$1" "$1.prev" && mv -f "$t" "$1" || { rm -f "$t"; exit 1; }' _ "$cfg" "$want" ||
    { warn "could not edit $cfg"; return 1; }
  log "publicUrl: set to $want (was ${have:-empty})"
}

load_conf() {
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  # shellcheck source=fff.conf.example
  . "$here/fff.conf.example"
  # shellcheck disable=SC1090
  [ ! -f "$FFF_CONF" ] || . "$FFF_CONF"
  # What the host's install.sh told the guest (cloud-init): its address, ours, the portal's port.
  # shellcheck disable=SC1091
  [ ! -f /etc/fff-vm-guest.env ] || . /etc/fff-vm-guest.env
  FFF_HOST_IP=${FFF_HOST_IP:-}
  FFF_ADMIN_USER=${FFF_ADMIN_USER:-}
  # Read by the scripts that source this.
  # shellcheck disable=SC2034
  DATA=$FFF_ROOT/data APP=$FFF_ROOT/app REPO=$FFF_ROOT/app/repo.git RELEASES=$FFF_ROOT/app/releases \
    CURRENT=$FFF_ROOT/app/current PREVIOUS=$FFF_ROOT/app/previous PREPARED=$FFF_ROOT/app/update.prepared.json     BROWSERS=$FFF_ROOT/app/browsers
}

# as_fff CMD...: run as the service account, in its home, with git's LFS smudge off (no LFS downloads anywhere here).
# It starts in /, not the caller's folder: the admin's home is closed to fff, and git and gh fail on a cwd they cannot
# stat ("fatal: failed to stat '/home/fffadmin/ff-factory': Permission denied" from fffctl gh-login).
as_fff() { as_fff_in / "$@"; }
# as_fff_in DIR CMD...: the same, started in DIR.
# Already the service account (the unit tests, which run as themselves): no runuser, which refuses a caller that is not root.
as_fff_in() {
  local dir=$1 run=(runuser -u "$FFF_USER" --)
  shift
  [ "$(id -un)" != "$FFF_USER" ] || run=()
  (cd "$dir" && "${run[@]}" env PATH="$PATH" HOME="$FFF_ROOT/home" GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0 "$@")
}

# The release build's account (w5523): FFF_BUILD_USER with its own home, or fff when that account cannot be made fit
# (pick_builder, fff-update). as_build_in DIR CMD... runs CMD in DIR as it, with a clean environment: its PATH
# (lib.sh's fixed one), its home (its TMPDIR too, not a /tmp fff shares) and nothing of the caller's (NODE_ENV=production from fff-portal.service's ExecStartPre
# would leave out the web build's tools).
BUILD_AS='' BUILD_HOME=''
as_build_in() {
  local dir=$1; shift
  (cd "$dir" && runuser -u "${BUILD_AS:-$FFF_USER}" -- env -i PATH="$PATH" HOME="${BUILD_HOME:-$FFF_ROOT/home}" TMPDIR="${BUILD_HOME:-$FFF_ROOT/home}" LANG=C.UTF-8 \
    npm_config_update_notifier=false GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0 "$@")
}

# ensure_build_user: FFF_BUILD_USER is there and fit to build a release, made when missing: an account of its own (not
# root, not fff, not in fff's group, no password, no login shell), its home (FFF_BUILD_HOME: its npm cache) its own and
# closed (0700) in a folder root's and closed to fff's writes, so fff cannot plant an .npmrc or a cached package there;
# and an ACL entry on $FFF_ROOT (root:fff 1770) that lets it pass through to $RELEASES and read nothing there. Prints why
# it is not fit, and fails.
ensure_build_user() {
  local b=${FFF_BUILD_USER:-} h=${FFF_BUILD_HOME:-} uid
  case $b in '' | root | "$FFF_USER") echo "FFF_BUILD_USER is '$b': it must be an account of its own"; return 1 ;; esac
  [[ $h == /?* ]] && [[ $h != */ ]] || { echo "FFF_BUILD_HOME '$h' is not an absolute folder"; return 1; }
  case "$h/" in "$FFF_ROOT"/*) echo "FFF_BUILD_HOME $h is inside $FFF_ROOT, where fff makes folders"; return 1 ;; esac
  root_owned "$(dirname "$h")" || { echo "$(dirname "$h") is not root's, or is writable by others"; return 1; }
  if ! id "$b" >/dev/null 2>&1; then
    # A group of its name may be left from an earlier account (userdel keeps a group with other members): use it.
    local grp=(--user-group)
    if getent group "$b" >/dev/null 2>&1; then grp=(-g "$b"); fi
    useradd --system "${grp[@]}" --home-dir "$h" --no-create-home --shell /usr/sbin/nologin --comment 'FF Factory release builds (w5523)' "$b" >&2 ||
      { echo "useradd $b failed"; return 1; }
    log "made the build account $b"
  fi
  uid=$(id -u "$b") || { echo "no account $b"; return 1; }
  [ "$uid" != 0 ] || { echo "$b has uid 0"; return 1; }
  [ "$uid" != "$(id -u "$FFF_USER")" ] || { echo "$b has $FFF_USER's uid"; return 1; }
  if id -nG "$b" | tr ' ' '\n' | matches -xF "$FFF_USER"; then echo "$b is in $FFF_USER's group"; return 1; fi
  passwd -l "$b" >/dev/null 2>&1 || true
  [ ! -L "$h" ] || { echo "$h is a symbolic link"; return 1; }
  install -d -m 0700 -o "$b" -g "$b" "$h" || { echo "could not make $h"; return 1; }
  { chown "$b:$b" "$h" && chmod 0700 "$h"; } || { echo "could not make $h $b's alone"; return 1; }
  command -v setfacl >/dev/null || { echo "setfacl is missing (the acl package: the guest install.sh installs it)"; return 1; }
  setfacl -m "u:$b:--x" "$FFF_ROOT" || { echo "setfacl on $FFF_ROOT failed"; return 1; }
  # shellcheck disable=SC2016 # $1 is expanded by the inner sh
  runuser -u "$b" -- sh -c 'cd "$1"' _ "$RELEASES" 2>/dev/null || { echo "$b cannot reach $RELEASES"; return 1; }
  # shellcheck disable=SC2016
  if runuser -u "$b" -- sh -c 'ls "$1" || test -w "$1"' _ "$FFF_ROOT" >/dev/null 2>&1; then echo "$b can read or write $FFF_ROOT"; return 1; fi
}

# end_build_processes: whatever the build account still runs after a build (a watcher npm left behind) is ended, so
# nothing of it writes into the release once it is root's. Only for the build account, never fff, whose portal runs.
end_build_processes() {
  [ -n "$BUILD_AS" ] && [ "$BUILD_AS" != "$FFF_USER" ] || return 0
  pkill -KILL -u "$BUILD_AS" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -u "$BUILD_AS" >/dev/null 2>&1 || return 0; sleep 0.5; done
  warn "the build account $BUILD_AS still runs: $(pgrep -u "$BUILD_AS" -l | head -n 3 | paste -sd' ' -)"
}

# ---------------------------------------------------------------- root in fff's folders (w5531)
# fff owns $DATA, config, home and its other folders, and can rename anything in them (and them, in the sticky $FFF_ROOT)
# and put a symbolic link in its place, at any moment. Root that wrote, chowned or chmodded there by name would follow
# the link to whatever it points at (/etc/shadow, /root/.ssh): so root does none of that. What lands in fff's folders is
# written by fff (as_fff, through fff's own permissions, so a link only leads fff to what fff could reach anyway); root
# changes only the owner of a folder, with chown -h from inside its checked parent; and a symbolic link on the way is
# refused and logged first, so a swap shows in the journal.

# real_dir DIR: DIR is a folder reached through no symbolic link (DIR itself included).
real_dir() { [ "$(cd -P -- "$1" 2>/dev/null && pwd -P)" = "$1" ]; }

# no_link PATH WHAT: PATH and every folder above it are no symbolic link (PATH may be missing); else logs and fails.
no_link() {
  local p=$1 up=${1%/*}
  [ -L "$p" ] || ! real_dir "$up" || return 0
  if [ ! -L "$p" ] && [ ! -e "$up" ] && [ ! -L "$up" ]; then
    warn "$2 refused: $up does not exist"
  else
    warn "$2 refused: $p, or a folder above it, is a symbolic link (to $(readlink -m -- "$p" 2>/dev/null || echo '?')), which root does not follow into fff's folders (w5531)"
  fi
  return 1
}

# fff_dir DIR...: each DIR a folder of fff's with mode 0700, made in order (a parent before its child), never by root
# following a link: a symbolic link at DIR or above it is refused (no_link); a folder there that is not fff's gets fff
# as owner by root's chown -h from inside its parent (checked real, so a later swap of a folder above changes nothing);
# fff makes it and sets its mode.
fff_dir() {
  local d p
  for d in "$@"; do
    if [ "$DRY_RUN" = 1 ]; then log "DRY-RUN would make $d fff's folder (0700)"; continue; fi
    no_link "$d" "making $d fff's folder" || return 1
    p=${d%/*}
    if [ -e "$d" ] && [ -z "$(find "$d" -maxdepth 0 -user "$FFF_USER" 2>/dev/null)" ]; then
      (cd -P -- "$p" && [ "$(pwd -P)" = "$p" ] && chown -h "$FFF_USER:$FFF_USER" -- "./${d##*/}") || { warn "could not give $d to $FFF_USER"; return 1; }
    fi
    as_fff mkdir -p -- "$d"
    as_fff chmod 0700 -- "$d"
  done
}

# fff_write FILE: stdin to FILE, in a folder of fff's, whole (a temp file and a rename), 0600, written by fff (w5531:
# root writes nothing in fff's folders). Fails, logged, when FILE or a folder above it is a symbolic link.
fff_write() {
  no_link "$1" "writing $1" || return 1
  # shellcheck disable=SC2016 # expands in the inner sh, as fff
  as_fff sh -c 'umask 077 && t=$(mktemp "${1%/*}/.${1##*/}.XXXXXX") && cat >"$t" && mv -f "$t" "$1" || { rm -f "$t"; exit 1; }' _ "$1"
}

# data_write NAME: stdin to $DATA/NAME (fff_write), which the server needs to read and remove.
data_write() {
  [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "data_write: not a file name: $1"
  fff_write "$DATA/$1"
}

# tell_dispatcher TEXT: a system message to the dispatcher through data/orchestrator-inbox (server/index.ts reads
# *.txt there every 5 s and sends each once), for what happens outside the server: a failed build, a rollback.
# fff makes the folder and writes the file (w5531: root's install -d -o fff and chown there followed a link fff could
# have put in place of the folder or of the temp file).
tell_dispatcher() {
  local dir=$DATA/orchestrator-inbox
  fff_dir "$dir" || return 1
  printf '%s\n' "$1" | fff_write "$dir/$(date -u +%Y%m%dT%H%M%SZ)-$$.txt"
}

# config_host_state FILE: "set" when the portal config names "host", "missing" when it is valid JSON without one, and
# "unreadable: <why>" otherwise (no jq, no file, not JSON). install.sh warns on the last two with different words (w5538,
# docs/portal-bind-address.md): only "missing" means the portal falls back to 127.0.0.1.
config_host_state() {
  command -v jq >/dev/null 2>&1 || { echo "unreadable: jq is not installed"; return 0; }
  [ -r "$1" ] || { echo "unreadable: no readable file"; return 0; }
  local out
  out=$(jq -r 'if type != "object" then "not an object" elif has("host") then "set" else "missing" end' "$1" 2>/dev/null) || {
    echo "unreadable: not valid JSON"
    return 0
  }
  case "$out" in set | missing) echo "$out" ;; *) echo "unreadable: $out" ;; esac
}

health_json() { curl -fsS -m 10 "http://127.0.0.1:$FFF_PORT/api/health"; }
# As fff: root running git in fff's repository trips git's safe.directory check.
# Empty (and status 0) when there is no such release, so an assignment from it never stops a set -e script.
# A root-owned release (w5505) is read by root, an older one fff made by fff.
release_sha() {
  [ -n "$1" ] || return 0
  if root_owned "$1"; then git_root -C "$1" rev-parse HEAD 2>/dev/null || true; else as_fff git -C "$1" rev-parse HEAD 2>/dev/null || true; fi
}
portal_active() { sc is-active --quiet fff-portal.service; }

# ---------------------------------------------------------------- the critical units (w698)
# Every unit the portal VM needs running, in the order they depend on each other. One list for all of it: install.sh
# enables each one (and fails if one stays disabled), fff-health restarts any that is failed or stopped, fffctl status
# shows them, and deploy/vm/test/fff-units.test.sh checks that each has an [Install] section and is enabled by install.sh.
# A new unit the portal cannot do without goes here and nowhere else.
#   fff-guest-firewall   the VM's own nftables table: without it nothing is filtered
#   tailscaled           the tailnet and Funnel: without it the portal is unreachable
#   fff-ops-scratch      the orchestration worker's scratch file system
#   fff-ops.socket       the orchestration worker's door (/run/fff-ops/claude.sock)
#   fff-portal           the portal
#   fff-update.path      starts fff-update.service when an update is asked for
#   fff-health.timer     the watchdog itself (only the FFBox host's fff-vm watch can notice it stopped)
#   fff-backup.timer fff-base-refresh.timer   the daily backup and the base clone's refresh
# shellcheck disable=SC2034 # read by the scripts that source this
FFF_CRITICAL_UNITS=(
  fff-guest-firewall.service
  tailscaled.service
  fff-ops-scratch.service
  fff-ops.socket
  fff-portal.service
  fff-update.path
  fff-health.timer
  fff-backup.timer
  fff-base-refresh.timer
)

# sc ARGS...: systemctl (FFF_SYSTEMCTL replaces it in the tests).
sc() { "${FFF_SYSTEMCTL:-systemctl}" "$@"; }
# unit_get UNIT PROPERTY: one property of a unit ("" when systemctl does not know it).
unit_get() { sc show -p "$2" --value "$1" 2>/dev/null || true; }
# cell_why ID: why the cell's unit stopped, for its answer and the admin's page: the last line its journal holds this boot
# that is not systemd's routine (starting, stopping, restart counts), cut to 200 characters; empty when there is none.
cell_why() {
  local lines line
  lines=$(journalctl -u "fff-cell@$1.service" -b --no-pager -o cat -n 80 2>/dev/null |
    grep -Ev '^(Started|Starting|Stopped|Stopping|Consumed) |Scheduled restart job|Start request repeated too quickly|^fff-cell@.*: (Deactivated successfully|Failed with result|Main process exited)|Failed to start fff-cell@|^Node\.js v|^[[:space:]]+at |^[[:space:]]*[{}^]?[[:space:]]*$' || true)
  # An error's own line (Node's "Error: EACCES ...", systemd's "Failed at step CHDIR ...") before the last line of all.
  line=$(printf '%s\n' "$lines" | grep -E 'Error|error|ERR_|EACCES|EPERM|ENOENT|denied|Failed at step|status=' | tail -n 1)
  [ -n "$line" ] || line=$(printf '%s\n' "$lines" | tail -n 1)
  printf '%s' "$line" | tr -d '\000-\037' | cut -c 1-200
}
# cell_cause ID [RESULT]: why a cell is down, in words a person reads: out of memory with its cap when systemd's result (or
# its journal) says so, else its last error line, else the result itself.
cell_cause() {
  local u=fff-cell@$1.service result=${2:-} line
  [ -n "$result" ] || result=$(unit_get "$u" Result)
  if [ "$result" = oom-kill ] || journalctl -u "$u" -b --no-pager -o cat -n "${3:-40}" 2>/dev/null | matches -F "result 'oom-kill'"; then
    echo "it ran out of memory: the system stopped it at its cap of $(cell_cap_mb "$1") MB"
    return 0
  fi
  line=$(cell_why "$1")
  if [ -n "$line" ]; then echo "its last error: $line"; else echo "systemd's result is ${result:-unknown}"; fi
}
# size_mb SIZE: <number>[M|G] as whole MB.
size_mb() { awk -v s="$1" 'BEGIN { u = substr(s, length(s), 1); n = substr(s, 1, length(s) - 1) + 0; printf "%d", (u == "G" ? n * 1024 : n) }'; }
# cell_cap_mb ID: the cell's recorded memory cap, else fff-cell@.service's own 1G.
cell_cap_mb() {
  local m
  m=$(jq -r '.memoryMax // empty' "$FFF_CELLS_ETC/$1/cell.json" 2>/dev/null || true)
  size_mb "${m:-1G}"
}
# mem_mb KEY: MemTotal or MemAvailable of this VM in MB (FFF_MEMINFO: the tests' own file).
mem_mb() { awk -v k="$1:" '$1 == k { printf "%d", $2 / 1024 }' "${FFF_MEMINFO:-/proc/meminfo}"; }
# unit_cgroup UNIT: the folder of the unit's cgroup, or nothing while it has none.
unit_cgroup() {
  local p
  p=$(unit_get "$1" ControlGroup)
  case $p in /?*) echo "${FFF_CGROUP_ROOT:-/sys/fs/cgroup}$p" ;; esac
}
# cg_stat_mb FOLDER KEY: KEY of the cgroup's memory.stat in whole MB (anon: its programs' own memory; file: file cache, which
# the kernel takes back), or nothing when it cannot be read.
cg_stat_mb() { awk -v k="$2" '$1 == k { printf "%d", $2 / 1048576 }' "$1/memory.stat" 2>/dev/null || true; }
# enable_state_ok STATE: UnitFileState values that start at boot (static and indirect units are pulled in by another).
enable_state_ok() { case "$1" in enabled | enabled-runtime | static | indirect | generated | alias | transient) return 0 ;; *) return 1 ;; esac; }

# render_unit FILE VAR|VAR=VALUE...: FILE (a units/*.in template) with every @VAR@ replaced by the value of the shell variable
# VAR, or by VALUE for VAR=VALUE.
# A token left over means the template names a variable the caller did not give: an error, never a half-written unit.
render_unit() {
  local file=$1 text arg
  shift
  # bash 5.2: "&" in a replacement would mean the matched text
  shopt -u patsub_replacement 2>/dev/null || true
  text=$(cat "$file")
  for arg in "$@"; do
    case $arg in
      *=*) text=${text//@${arg%%=*}@/${arg#*=}} ;;
      *) text=${text//@$arg@/${!arg}} ;;
    esac
  done
  if printf '%s' "$text" | grep -Eo '@[A-Z_]+@' >/dev/null; then
    die "$file: no value for $(printf '%s' "$text" | grep -Eo '@[A-Z_]+@' | sort -u | paste -sd' ' -)"
  fi
  printf '%s\n' "$text"
}

# ---------------------------------------------------------------- release trees root runs code from (w5505)
# fff-update runs as root and runs a release's guest install.sh and installs its fffctl and helpers (fff-update activate,
# rollback, request). So the record of the prepared release, the bare clone, the release folders and the current and
# previous links are root's and read-only to fff ($APP, 0755), and root takes a release only after release_problem finds
# nothing wrong with it: code running as fff (the portal, its agents) can ask for an update of a commit on
# origin/$FFF_BRANCH (data/update.wanted, fff-update.path) and nothing more. docs/portal-on-ffbox-host.md, "Releases".

# github_step STEP CMD...: a command that talks to GitHub (w11642, docs/vault.md 13.10): with the portal's vault token first,
# then, when there is none or CMD fails with it, once more with the login this machine already has. So a vault that is
# locked, gone or holds a bad token, or a release whose code is broken, never stops an update. Each step says on stderr
# which login it used: lines "github login: STEP: ... (w11642)". server/githubStep.ts is the same for the Node scripts.
# The token comes over a pipe from the current release's reader (server/deployToken.ts, as root, like fffctl vault), stays
# in this shell and goes to CMD in its environment only: never in an argument, a file or a line. CMD may be a function.
github_step() {
  local step=$1 got="" why="" label="" mark rc=0 said cap=() nl=$'\n' line
  shift
  set +x # and it stays off: a trace would print the token
  mark=$(mktemp) || mark=/dev/null
  local -x FF_GITHUB_MARK=$mark
  # git's helpers run as whichever account CMD runs git as, and write only the words get, store and erase in it.
  [ "$mark" = /dev/null ] || chmod 0666 "$mark"
  if [ ! -e "${CURRENT:-}/server/deployToken.ts" ]; then
    why="no current release that can read the vault (first-time set-up, or a release from before w11642)"
  else
    ! command -v timeout >/dev/null || cap=(timeout -k 5 20)
    got=$(cd "$CURRENT" && FF_TOKEN_FD=3 FFF_VAULT_KEY_FILE=$FFF_VAULT_KEY FFSB_CONFIG=$FFF_ROOT/config/config.json \
      ${cap[@]+"${cap[@]}"} node server/deployToken.ts 3>&1 >/dev/null 2>/dev/null) || got=""
    case "$got" in
      "token "*GH_TOKEN=*) label=${got%%"$nl"*} label=${label#token } ;;
      "missing "*) why=${got#missing } ;;
      *) why="the vault reader failed or did not answer in time" ;;
    esac
  fi
  if [ -n "$label" ]; then
    if (
      got=${got#*"$nl"}
      while [ -n "$got" ]; do # not a here-string: an older bash puts one in a file
        line=${got%%"$nl"*}
        export "${line?}"
        case "$got" in *"$nl"*) got=${got#*"$nl"} ;; *) got="" ;; esac
      done
      "$@"
    ); then
      if [ -s "$mark" ]; then log "github login: $step: vault token $label (w11642)"
      else log "github login: $step: no login asked for (a public repository); vault token $label was ready (w11642)"; fi
      [ "$mark" = /dev/null ] || rm -f "$mark"
      return 0
    fi
    said=$(cat "$mark")
    case "$said" in
      *erase*) why="GitHub refused vault token $label" ;;
      "") why="it failed with vault token $label, which was not asked for" ;;
      *) why="it failed with vault token $label" ;;
    esac
    [ "$mark" = /dev/null ] || : >"$mark"
  fi
  got=""
  log "github login: $step: FALLBACK to this machine's own login: $why (w11642)"
  (
    n=${GIT_CONFIG_COUNT:-0}
    export "GIT_CONFIG_KEY_$n=credential.https://github.com.helper" GIT_CONFIG_COUNT=$((n + 1))
    # shellcheck disable=SC2016 # git's shell expands it
    export "GIT_CONFIG_VALUE_$n"='!f() { echo "$1" 2>/dev/null >>"$FF_GITHUB_MARK"; }; f'
    "$@"
  ) || rc=$?
  said=$(cat "$mark")
  if [ "$rc" = 0 ]; then
    case "$said" in
      *store*) log "github login: $step: this machine's own login (w11642)" ;;
      *) log "github login: $step: no login asked for (a public repository) (w11642)" ;;
    esac
  elif [ -n "$said" ]; then log "github login: $step: failed with this machine's own login too (w11642)"
  else log "github login: $step: failed, and no login was asked for (w11642)"; fi
  [ "$mark" = /dev/null ] || rm -f "$mark"
  return "$rc"
}

# git_root ARGS...: git as root, in root's clone and release trees only, with no hooks and no fsmonitor command.
git_root() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }

# repo_corrupt: why root's bare clone ($REPO) cannot be fetched into, or nothing: an empty loose object or pack file, or
# a store git's fsck finds broken. w7240: the portal's unclean restarts (SIGTERM mid-fetch) left empty loose objects, and
# every fetch after failed ("object file ... is empty", "failed to read delta-pack base object", "unpack-objects
# failed"), so no update could land, the one that would fix it included. Only a fetch that failed asks it (fsck is slow).
repo_corrupt() {
  local f
  f=$(cd "$REPO/objects" && find . -type f -empty \( -path './[0-9a-f][0-9a-f]/*' -o -name '*.pack' -o -name '*.idx' \) -print -quit 2>/dev/null) || f=""
  [ -z "$f" ] || { echo "the object file objects/${f#./} is empty"; return 0; }
  git_root -C "$REPO" fsck --connectivity-only --no-progress >/dev/null 2>&1 || echo "git fsck --connectivity-only finds it broken"
}

# reclone_repo WHY: a new clone of $FFF_REPO_URL in place of root's corrupt one (w7240). It is cloned and fetched beside
# the old one ($REPO.new), takes every release's worktree record from it (root's, in root's clone: HEAD, index and the
# rest, so each release stays a clean worktree of $REPO for release_problem), and only then is swapped in; a clone or
# fetch that fails leaves the old clone as it was. A release whose commit is no longer on origin stops being fit
# (release_problem says so) and is built again or pruned as usual.
reclone_repo() {
  local why=$1 new=$REPO.new old w
  warn "root's clone $REPO is corrupt ($why); cloning $FFF_REPO_URL again beside it"
  rm -rf "$new"
  github_step "app: clone again" git_root clone --bare --quiet "$FFF_REPO_URL" "$new" >&2 || { rm -rf "$new"; die "git clone of $FFF_REPO_URL failed; the corrupt clone $REPO is left as it was"; }
  git_root -C "$new" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  github_step "app: fetch into the new clone" git_root -C "$new" fetch --prune --quiet origin >&2 || { rm -rf "$new"; die "git fetch of $FFF_REPO_URL into a new clone failed; the corrupt clone $REPO is left as it was"; }
  for w in "$REPO"/worktrees/*; do
    [ -d "$w" ] && [ ! -L "$w" ] || continue
    mkdir -p "$new/worktrees"
    cp -a "$w" "$new/worktrees/" || { rm -rf "$new"; die "could not carry the worktree record $w into the new clone; the corrupt clone $REPO is left as it was"; }
  done
  old=$(mktemp -d "$APP/.repo-corrupt.XXXXXX")
  mv -T "$REPO" "$old/repo.git"
  mv -T "$new" "$REPO"
  rm -rf "$old"
  log "replaced the corrupt clone with a new one of $FFF_REPO_URL"
  tell_dispatcher "[app update] root's clone of ff-factory in the portal VM was corrupt ($why), so fff-update cloned it again and the update goes on (w7240)." || true
}

# fetch_repo: fetch origin into root's clone; a fetch that fails on a corrupt clone clones it again (reclone_repo), one
# that fails otherwise (the network, GitHub) dies as before.
fetch_repo() {
  local why
  github_step "app: fetch" git_root -C "$REPO" fetch --prune --quiet origin >&2 && return 0
  why=$(repo_corrupt)
  [ -n "$why" ] || die "git fetch of $FFF_REPO_URL failed"
  reclone_repo "$why"
}

# root_owned PATH...: each exists, is root's and is writable by nobody else (a symbolic link: root's).
# FFF_TRUSTED_UID: the tests' stand-in for root's uid 0.
root_owned() {
  local p uid=${FFF_TRUSTED_UID:-0}
  for p in "$@"; do
    if [ -L "$p" ]; then
      [ -n "$(find "$p" -maxdepth 0 -user "$uid" 2>/dev/null)" ] || return 1
    else
      [ -e "$p" ] || return 1
      [ -n "$(find "$p" -maxdepth 0 -user "$uid" ! -perm -020 ! -perm -002 2>/dev/null)" ] || return 1
    fi
  done
}

# release_admin DIR: the name of DIR's worktree folder in the bare clone ($REPO/worktrees/NAME, whose gitdir names
# DIR/.git), or nothing.
release_admin() {
  local w
  for w in "$REPO"/worktrees/*; do
    [ -f "$w/gitdir" ] && [ "$(cat "$w/gitdir")" = "$1/.git" ] && { basename "$w"; return 0; }
  done
  return 0
}

# release_problem DIR SHA: what makes DIR not the release of commit SHA that root may run code from, or nothing (and
# status 0) when it is: the folder of that commit under $RELEASES with no symbolic link on the way, root's and read-only
# to everyone else throughout, marked ready for SHA by root, a worktree of root's bare clone at SHA, and clean (nothing
# changed, added or ignored beyond the dependencies and the web build).
release_problem() {
  local dir=$1 sha=$2 admin gitdir bad head st
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "no full commit id was recorded for it (${sha:-none})"; return 0; }
  [ "$dir" = "$RELEASES/${sha:0:12}" ] || { echo "$dir is not $RELEASES/${sha:0:12}, the folder of ${sha:0:12}"; return 0; }
  [ -d "$dir" ] && [ ! -L "$dir" ] || { echo "$dir is not a folder"; return 0; }
  [ "$(readlink -f "$dir")" = "$dir" ] || { echo "$dir leads through a symbolic link (to $(readlink -f "$dir"))"; return 0; }
  [ "$(readlink -f "$REPO")" = "$REPO" ] || { echo "$REPO leads through a symbolic link"; return 0; }
  for bad in "$APP" "$RELEASES" "$REPO" "$dir" "$dir/.git" "$dir.ready"; do
    root_owned "$bad" || { echo "$bad is missing, not root's, or writable by others"; return 0; }
  done
  [ "$(cat "$dir.ready")" = "$sha" ] || { echo "$dir.ready does not name $sha"; return 0; }
  bad=$(find "$dir" \( ! -user "${FFF_TRUSTED_UID:-0}" -o \( ! -type l \( -perm -020 -o -perm -002 -o -perm -4000 -o -perm -2000 \) \) \) -print -quit 2>/dev/null) ||
    { echo "$dir cannot be read through"; return 0; }
  [ -z "$bad" ] || { echo "$bad is not root's, or is writable by others or setuid"; return 0; }
  # A link may lead only inside the release (node_modules/.bin has many), never to a file fff can change.
  bad=$(find "$dir" -type l -exec realpath -m -- {} + 2>/dev/null | grep -vE "^$dir(/|$)" | head -n 1) || true
  [ -z "$bad" ] || { echo "a symbolic link in $dir leads out of it, to $bad"; return 0; }
  admin=$(release_admin "$dir")
  if [ -z "$admin" ] || ! root_owned "$REPO/worktrees/$admin"; then echo "$dir is not a worktree of $REPO"; return 0; fi
  gitdir=$(cat "$dir/.git")
  [ "$gitdir" = "gitdir: $REPO/worktrees/$admin" ] || { echo "$dir/.git does not point at $REPO/worktrees/$admin"; return 0; }
  head=$(git_root -C "$dir" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null) || head=""
  [ "$head" = "$sha" ] || { echo "$dir is at ${head:-no commit}, not $sha"; return 0; }
  st=$(git_root -C "$dir" status --porcelain=v1 --ignored --untracked-files=normal 2>&1) || { echo "git status in $dir failed: $st"; return 0; }
  st=$(printf '%s\n' "$st" | grep -vxE '!! (node_modules|web/node_modules|web/dist)/' | grep . | head -n 5 | paste -sd' ' -) || true
  [ -z "$st" ] || { echo "$dir is not clean: $st"; return 0; }
}

# release_ok DIR: DIR passes release_problem for the commit its root-owned .ready names.
release_ok() {
  [ -n "$1" ] && root_owned "$1.ready" && [ -z "$(release_problem "$1" "$(cat "$1.ready")")" ]
}

# harden_release DIR SHA: after the build (fff's npm ci and web build), DIR becomes root's and read-only to everyone
# else, every tracked file is written again by root (a new file, so nothing fff opened during the build writes into it),
# its .git link is rewritten, and DIR.ready names SHA. Fails, saying why, unless release_problem then finds nothing.
harden_release() {
  local dir=$1 sha=$2 admin p
  rm -f "$dir.ready" "$dir.builder"
  chown -R -h -P root:root "$dir"
  chmod -R go-w,ug-s "$dir"
  admin=$(release_admin "$dir")
  [ -n "$admin" ] || { log "ERROR: $dir is not a worktree of $REPO"; return 1; }
  rm -f "$dir/.git"
  printf 'gitdir: %s\n' "$REPO/worktrees/$admin" >"$dir/.git"
  chmod 0644 "$dir/.git"
  git_root -C "$dir" checkout-index --force --all || { log "ERROR: could not write $dir's tracked files again"; return 1; }
  git_root -C "$dir" update-index -q --refresh >/dev/null 2>&1 || true
  p=$(writers_in "$dir")
  [ -z "$p" ] || { log "ERROR: $p still writes into $dir, opened before it became root's"; return 1; }
  printf '%s\n' "$sha" >"$dir.ready.new"
  chmod 0644 "$dir.ready.new"
  mv -f "$dir.ready.new" "$dir.ready"
  p=$(release_problem "$dir" "$sha")
  [ -z "$p" ] || { rm -f "$dir.ready"; log "ERROR: release ${sha:0:12} is not fit to run: $p"; return 1; }
}

# writers_in DIR: a process that holds a file under DIR open for writing, or mapped shared and writable, or nothing.
# Write access is checked when a file is opened, so one fff opened during the build would outlast harden_release.
writers_in() {
  local fd pid fl
  while IFS= read -r fd; do
    case $(readlink "$fd" 2>/dev/null) in *' (deleted)') continue ;; esac
    pid=${fd#/proc/}; pid=${pid%%/*}
    fl=$(sed -n 's/^flags:[[:space:]]*//p' "/proc/$pid/fdinfo/${fd##*/}" 2>/dev/null) || continue
    [ -n "$fl" ] && [ $((8#$fl & 3)) -ne 0 ] || continue
    echo "process $pid ($(cat "/proc/$pid/comm" 2>/dev/null))"
    return 0
  done < <(find /proc/[0-9]*/fd -maxdepth 1 -lname "$1/*" 2>/dev/null)
  for fd in /proc/[0-9]*/maps; do
    grep -qF " $1/" "$fd" 2>/dev/null || continue
    if awk -v d="$1/" '$2 ~ /^.w.s/ && index($6, d) == 1 { f = 1 } END { exit !f }' "$fd" 2>/dev/null; then
      pid=${fd#/proc/}; echo "process ${pid%%/*} (a shared writable mapping)"; return 0
    fi
  done
}

# own_app: $FFF_ROOT root's with fff's group and the sticky bit (1770: fff makes its own folders there, and cannot rename
# or replace $APP), $APP and $RELEASES root's (0755), and nothing in $APP left that fff made before w5505 except the
# release folders: the current and previous links made again as root's, anything else (a record, a log, a link left in
# place of one) removed, so root never writes through a symbolic link fff put there.
own_app() {
  local e t
  [ ! -L "$FFF_ROOT" ] && [ ! -L "$APP" ] || die "$FFF_ROOT or $APP is a symbolic link: not touching it"
  chown "root:$FFF_USER" "$FFF_ROOT"
  chmod 1770 "$FFF_ROOT"
  install -d -m 0755 -o root -g root "$APP" "$RELEASES"
  chown root:root "$APP" "$RELEASES"
  chmod 0755 "$APP" "$RELEASES"
  for e in "$APP"/* "$APP"/.[!.]*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    [ "$e" != "$RELEASES" ] && [ "$e" != "$REPO" ] || continue
    root_owned "$e" && continue
    if [ "$e" = "$CURRENT" ] || [ "$e" = "$PREVIOUS" ]; then
      t=$(readlink "$e" 2>/dev/null || true)
      rm -f "$e"
      [ -z "$t" ] || ln -s "$t" "$e"
    else
      rm -rf "$e"
    fi
  done
}

# ---------------------------------------------------------------- backups (fff-backup, fff-backup-drill; w5529)
# What the backup and the drill wrote last, read by fffctl status and the portal's system_status (server/backupStatus.ts):
# root-owned, world-readable, no secrets in them.
FFF_STATE_DIR=${FFF_STATE_DIR:-/var/lib/fff}
# The backup target's pinned host key: root:root, not group- or other-writable, one line "fff-backup-target <type> <key>"
# (fffctl backup-config --host-key). ssh checks the target against it under that alias and nothing else; a changed key
# fails the backup loudly and is never re-trusted by itself.
FFF_BACKUP_KNOWN_HOSTS=${FFF_BACKUP_KNOWN_HOSTS:-/etc/fff/backup_known_hosts}
FFF_BACKUP_HOST_ALIAS=fff-backup-target

# backup_pin_problem: why the pinned host key cannot be used (one line), or nothing when it can.
backup_pin_problem() {
  local kh=$FFF_BACKUP_KNOWN_HOSTS perm
  if [ ! -f "$kh" ]; then echo "no pinned host key for the backup target ($kh is missing; sudo fffctl backup-config --host-key FILE)"; return; fi
  if [ "${FFF_TEST_NOROOT:-}" != 1 ] && [ "$(stat -c %u "$kh")" != 0 ]; then echo "$kh is not owned by root"; return; fi
  perm=$(stat -c %a "$kh")
  if (((8#$perm & 8#022) != 0)); then echo "$kh can be written by others than root (mode $perm)"; return; fi
  grep -q "^$FFF_BACKUP_HOST_ALIAS " "$kh" || echo "no pinned host key for the backup target in $kh (sudo fffctl backup-config --host-key FILE)"
}

# backup_sftp BATCH ERR: one sftp batch file to BACKUP_SSH_TARGET, checked only against the pinned key; stderr to ERR.
backup_sftp() {
  sftp -q -b "$1" -i "$BACKUP_SSH_KEY" -o BatchMode=yes -o HostKeyAlias="$FFF_BACKUP_HOST_ALIAS" \
    -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o CheckHostIP=no \
    -o UserKnownHostsFile="$FFF_BACKUP_KNOWN_HOSTS" -o GlobalKnownHostsFile=/dev/null "$BACKUP_SSH_TARGET" 2>"$2"
}

# backup_sftp_why ERR: one line saying why an sftp batch failed; a host key that changed is said so plainly.
backup_sftp_why() {
  if grep -qE 'REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No [A-Za-z0-9-]+ host key is known' "$1" 2>/dev/null; then
    echo "the backup target's host key does not match the pinned one in $FFF_BACKUP_KNOWN_HOSTS: check the target's key out of band and re-pin it (sudo fffctl backup-config --host-key FILE); it is never re-trusted by itself"
  else
    echo "sftp to $BACKUP_SSH_TARGET failed: $(grep -v '^sftp>' "$1" 2>/dev/null | tail -n 1 | cut -c1-200)"
  fi
}

# state_write NAME: stdin (JSON) to $FFF_STATE_DIR/NAME, whole, 0644 root.
state_write() {
  local tmp
  install -d -m 0755 "$FFF_STATE_DIR"
  tmp=$(mktemp "$FFF_STATE_DIR/.$1.XXXXXX")
  cat >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$FFF_STATE_DIR/$1"
}
