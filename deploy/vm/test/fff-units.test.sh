#!/usr/bin/env bash
# The portal VM's systemd units as a whole (w698), no root and no VM: run by lint.sh. What it checks:
#   - every critical unit (FFF_CRITICAL_UNITS, guest/lib.sh) has an [Install] section with the right WantedBy target, and
#     install.sh enables the whole list (so none is left disabled after an install or a fffctl update);
#   - a service that runs all the time restarts by itself (Restart=always or on-failure) with a StartLimit that is neither
#     the default nor missing; a oneshot that must stay active (RemainAfterExit) restarts on failure, rate-limited;
#   - no socket, path or timer orders itself After= or Requires= a service: with sockets.target before basic.target and
#     every service after basic.target, that is an ordering cycle, and systemd breaks it at boot by dropping the socket's
#     job (fff-ops.socket, 2026-10-08). Checked by rule, and by systemd-analyze on the whole boot graph when it is there,
#     where the old socket must fail the same check (the test proves it sees the bug);
#   - every other unit file is triggered by a timer, a path or a socket, or is a critical unit (a project cell is started by
#     fff-cell create); templates (*.in) render with fff.conf.example's values and no @TOKEN@ is left;
#   - the project cells' units (w8913 S2c): their account, key, release, hardening, start limit, and their agents' own
#     account, socket, unit and views (fff-cell agent-units, for the e2e's cell), none of which the hub's globs match.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=deploy/vm/guest
U=$G/units
fail() { echo "FAIL: $*"; exit 1; }
ok() { echo "ok: $*"; }
matches() { grep "$@" >/dev/null; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# ---------------------------------------------------------------- the units as install.sh writes them
export FFF_CONF=/nonexistent
# shellcheck disable=SC1091
. "$G/lib.sh"
load_conf
# FFF_UNITS_OUT=DIR: render into DIR and keep it (lint.sh --units verifies them with systemd-analyze).
out=${FFF_UNITS_OUT:-$tmp/units}
mkdir -p "$out"
for f in "$U"/*; do
  name=$(basename "$f")
  case $name in
    *.in) ;;
    *.conf) ;;
    *) cp "$f" "$out/$name" ;;
  esac
done
# shellcheck disable=SC2034 # the next three are render_unit's (${!name})
RESOLVERS="127.0.0.53"
# shellcheck disable=SC2034
OPS_IMAGE_DIR=$(dirname "$OPS_IMAGE")
# shellcheck disable=SC2034
OPS_ROOT_PARENT=$(dirname "$OPS_ROOT")
for f in "$U"/*.in; do
  name=$(basename "$f" .in)
  render_unit "$f" OPS_DISK_MB OPS_ROOT OPS_IMAGE OPS_USER OPS_IMAGE_DIR OPS_ROOT_PARENT FFF_LIB FFF_ROOT OPS_ALLOW_NETS RESOLVERS OPS_MEMORY_MAX OPS_RUNTIME_MAX BACKUP_TIME AGENT_USER AGENT_ROOT "BASE_PATH=${BASE_PATH:-$FFF_ROOT/base}" \
    "PORTAL_DIR=$FFF_ROOT" AGENT_UNIT=fff-agent AGENT_VIEWS=/run/fff-agent-views >"$out/$name"
done
# A project cell's agents' units (w8913 S2c), as fff-cell create writes them, for the e2e's cell; their paths as on the VM.
FFF_LIB=$PWD/$G FFF_TEST_NOROOT=1 FFF_UNITS_DIR=$out FFF_SYSTEMCTL=true FFF_CELL_LOCKED=1 bash $G/fff-cell agent-units e2e-cell >/dev/null ||
  fail "fff-cell agent-units e2e-cell failed"
# w8946: final-factory is now a valid cell id too (fff-final-factory-agent is 23 chars <= 32).
FFF_LIB=$PWD/$G FFF_TEST_NOROOT=1 FFF_UNITS_DIR=$out FFF_SYSTEMCTL=true FFF_CELL_LOCKED=1 bash $G/fff-cell agent-units final-factory >/dev/null ||
  fail "fff-cell agent-units final-factory failed"
# w8946: --memory-max rejects out-of-range values before touching any units.
! FFF_LIB=$PWD/$G FFF_TEST_NOROOT=1 FFF_UNITS_DIR=$out FFF_SYSTEMCTL=true FFF_CELL_LOCKED=1 bash $G/fff-cell create final-factory --port 3120 --memory-max 99G >/dev/null 2>&1 ||
  fail "fff-cell create accepted out-of-range --memory-max 99G"
sed -i "s#$PWD/$G#$FFF_LIB#g" "$out"/fff-e2e-cell-agent* "$out"/fff-final-factory-agent*
! grep -E '@[A-Z_]+@' "$out"/* >/dev/null || fail "a template left a token: $(grep -HE '@[A-Z_]+@' "$out"/*)"
mkdir -p "$out/tailscaled.service.d"
cp "$U/tailscaled-restart.conf" "$out/tailscaled.service.d/10-fff-restart.conf"
ok "$(find "$U" -name '*.in' | wc -l) templates render with fff.conf.example's values; no token is left"

# value UNITFILE SECTION KEY: the last value of KEY in SECTION ("" when none).
value() { awk -v sec="[$2]" -v key="$3" '/^\[/ {cur = $0} cur == sec && index($0, key "=") == 1 {v = substr($0, length(key) + 2)} END {print v}' "$1"; }
has_section() { grep -qx "\[$2\]" "$1"; }

# ---------------------------------------------------------------- install: WantedBy and enable
for u in "${FFF_CRITICAL_UNITS[@]}"; do
  case $u in
    tailscaled.service) continue ;; # Tailscale's package ships it, enabled by its postinst; install.sh enables it as well
  esac
  f=$out/$u
  [ -f "$f" ] || fail "$u is a critical unit but $U has no file for it"
  has_section "$f" Install || fail "$u has no [Install] section: it would not start at boot"
  want=$(value "$f" Install WantedBy)
  case $u in
    *.service) ok_targets="multi-user.target" ;;
    *.socket) ok_targets="sockets.target" ;;
    *.timer) ok_targets="timers.target" ;;
    *.path) ok_targets="multi-user.target paths.target" ;;
    *) fail "$u: a kind this test does not know" ;;
  esac
  [[ " $ok_targets " == *" $want "* ]] || fail "$u: WantedBy=$want, want one of: $ok_targets"
done
# shellcheck disable=SC2016 # fixed strings from install.sh, not expanded here
grep -qF 'systemctl enable "${FFF_CRITICAL_UNITS[@]}"' $G/install.sh || fail "install.sh does not enable the whole FFF_CRITICAL_UNITS list"
# shellcheck disable=SC2016
grep -qF 'enable_state_ok "$(systemctl is-enabled "$u"' $G/install.sh || fail "install.sh does not check that each critical unit is enabled afterwards"
ok "${#FFF_CRITICAL_UNITS[@]} critical units: each has an [Install] with the right WantedBy; install.sh enables all of them and checks"

# ---------------------------------------------------------------- the portal's journal group (w920)
# portal_logs reads the journal as the server's account: the systemd-journal group, for that service only, in a drop-in
# install.sh writes only where the group exists (a unit naming a missing group does not start).
dropin=$U/fff-portal-journal.conf
[ "$(value "$dropin" Service SupplementaryGroups)" = systemd-journal ] || fail "$dropin does not give fff-portal.service SupplementaryGroups=systemd-journal"
! grep -qE '^(Group|User|AmbientCapabilities|CapabilityBoundingSet|NoNewPrivileges)=' "$dropin" || fail "$dropin changes more than the supplementary group"
grep -qF 'getent group systemd-journal' $G/install.sh || fail "install.sh does not check that the systemd-journal group exists before using it"
# shellcheck disable=SC2016
grep -qF 'fff-portal.service.d/20-journal.conf 0644 <"$here/units/fff-portal-journal.conf"' $G/install.sh || fail "install.sh does not write the journal drop-in"
ok "fff-portal.service gets the systemd-journal group through a drop-in that install.sh writes only where the group exists"

# ---------------------------------------------------------------- Restart= and StartLimit
for u in "${FFF_CRITICAL_UNITS[@]}"; do
  case $u in *.service) ;; *) continue ;; esac
  f=$out/$u
  [ "$u" != tailscaled.service ] || f=$out/tailscaled.service.d/10-fff-restart.conf
  type=$(value "$f" Service Type)
  restart=$(value "$f" Service Restart)
  case $restart in
    always | on-failure) ;;
    *) fail "$u: Restart=$restart (want always or on-failure): a crash would leave it down" ;;
  esac
  if [ "$type" = oneshot ] && [ "$restart" = always ]; then fail "$u: a oneshot cannot have Restart=always (systemd refuses the unit)"; fi
  interval=$(value "$f" Unit StartLimitIntervalSec)
  [ -n "$interval" ] || fail "$u: no StartLimitIntervalSec: the default (10 s, 5 starts) gives up on a unit that crashes more slowly"
  if [ "$interval" != 0 ]; then
    burst=$(value "$f" Unit StartLimitBurst)
    [ -n "$burst" ] || fail "$u: StartLimitIntervalSec=$interval without a StartLimitBurst"
  fi
  [ -n "$(value "$f" Service RestartSec)" ] || [ "$u" = fff-portal.service ] || fail "$u: no RestartSec"
done
ok "every critical service restarts (Restart=always or on-failure) with a StartLimit of its own"

# ---------------------------------------------------------------- no socket, path or timer after a service
rule_violations() { # DIR: unit files of kinds that sit before basic.target, naming a service in After=/Requires=/BindsTo=/Wants=/Before=
  local f key
  for f in "$1"/*.socket "$1"/*.path "$1"/*.timer; do
    [ -f "$f" ] || continue
    for key in After Requires BindsTo Wants; do
      value "$f" Unit "$key" | tr ' ' '\n' | grep -E '\.service$' | sed "s|^|$(basename "$f") $key=|" || true
    done
  done
}
bad=$(rule_violations "$out")
[ -z "$bad" ] || fail "a socket, path or timer is ordered after (or requires) a service, which closes an ordering cycle at boot (basic.target > sockets.target > it > the service > basic.target):
$bad"
ok "no socket, path or timer is ordered after or requires a service"

# The boot graph, with systemd's own check: units installed as enable would (symlinks in WantedBy's .wants), the whole of
# default.target verified. The old fff-ops.socket (After/Requires fff-ops-scratch.service) must fail it: that is the bug.
graph_check() { # DIR: prints systemd-analyze's ordering-cycle lines for default.target
  local dir=$1 f want
  for f in "$dir"/*.service "$dir"/*.socket "$dir"/*.timer "$dir"/*.path; do
    [ -f "$f" ] || continue
    want=$(value "$f" Install WantedBy)
    for w in $want; do mkdir -p "$dir/$w.wants" && ln -sf "$f" "$dir/$w.wants/$(basename "$f")"; done
  done
  chmod -R a+rX "$dir"
  find "$dir" -type f -exec chmod 0644 {} +
  local verify
  verify=$(SYSTEMD_UNIT_PATH="$dir:" systemd-analyze verify --man=no default.target 2>&1 || true)
  # Only a cycle through one of ours: a throwaway runner's own units are not this test's business.
  if grep -qi 'ordering cycle' <<<"$verify" && grep -q 'fff-' <<<"$verify"; then grep -iE 'ordering cycle|dependency on|deleted' <<<"$verify"; fi
}
if command -v systemd-analyze >/dev/null; then
  cyc=$(graph_check "$out")
  [ -z "$cyc" ] || fail "the boot graph has an ordering cycle:
$cyc"
  old=$tmp/old
  mkdir -p "$old"
  cp "$out"/*.service "$out"/*.timer "$out"/*.path "$out"/fff-ops.socket "$old/"
  # the socket as it was until w698: ordered after, and requiring, the scratch service
  awk '{print} /^Description=/ {print "After=fff-ops-scratch.service"; print "Requires=fff-ops-scratch.service"}' "$old/fff-ops.socket" >"$old/fff-ops.socket.new"
  mv "$old/fff-ops.socket.new" "$old/fff-ops.socket"
  cyc=$(graph_check "$old")
  [ -n "$cyc" ] || fail "systemd-analyze does not see the ordering cycle of the old fff-ops.socket: this test would not have caught the bug"
  ok "the boot graph has no ordering cycle (systemd-analyze verify default.target); the old fff-ops.socket, ordered after the scratch service, is caught by the same check"
else
  echo "skipped: systemd-analyze is not here; the boot-graph check runs in CI"
fi

# ---------------------------------------------------------------- nothing is left to chance
for f in "$out"/*.service; do
  name=$(basename "$f")
  crit=0
  for u in "${FFF_CRITICAL_UNITS[@]}"; do [ "$u" != "$name" ] || crit=1; done
  [ "$crit" = 0 ] || continue
  base=${name%.service}
  base=${base%@}
  if [ -f "$out/$base.timer" ] || [ -f "$out/$base.path" ] || [ -f "$out/$base.socket" ]; then continue; fi
  # A project cell (w8913): fff-cell create enables and starts each one (fff-cell@<id>), checked below.
  [ "$name" != fff-cell@.service ] || continue
  # A cell's agents' views (w8913 S2c): fff-cell create enables and starts them (agents_up), checked below.
  case $name in fff-*-agent-views.service) [ "$(value "$f" Install WantedBy)" != multi-user.target ] || continue ;; esac
  # Not critical on purpose, started at boot all the same: install.sh enables it (fff-agent-views.service, w5598).
  if [ "$(value "$f" Install WantedBy)" = multi-user.target ] && grep -qE "systemctl enable .*\b$name\b" $G/install.sh; then continue; fi
  fail "$name is neither a critical unit nor triggered by a timer, path or socket: nothing starts it"
done
ok "every other service is triggered by a timer, a path or a socket"

# ---------------------------------------------------------------- credentials (w4500)
# SetCredential=ID: with an empty value is not valid systemd syntax: systemd logs "Invalid syntax, ignoring" on every
# daemon-reload and drops the line (fff-portal.service:40, 2026-11-16). lint.sh --units also fails on any such warning
# from systemd-analyze; this rule needs no systemd.
bad=$(grep -HnE '^[[:space:]]*SetCredential(Encrypted)?=[^:]*:[[:space:]]*$' "$out"/* "$U"/*.conf 2>/dev/null || true)
[ -z "$bad" ] || fail "an empty SetCredential= value, which systemd ignores as invalid syntax: $bad"
ok "no unit sets a credential to an empty value"

# ---------------------------------------------------------------- the vault key and the portal's memory (w5506)
# No process of the fff account (an orchestrator's tools, git, gh) reads the vault key: systemd opens the key file and
# hands the server a descriptor (OpenFile=), not a credential file fff may read (LoadCredential=); the server runs an
# execute-only copy of node, so its /proc/<pid>/environ, mem and fd are root's; SIGUSR1 opens no inspector.
p=$out/fff-portal.service
[ "$(value "$p" Service OpenFile)" = /etc/fff/vault.key:fff-vault-key:read-only ] || fail "fff-portal.service does not open the vault key for the server (OpenFile=/etc/fff/vault.key:fff-vault-key:read-only)"
! grep -qE '^LoadCredential(Encrypted)?=' "$p" || fail "fff-portal.service still hands the vault key over as a credential file the fff account may read"
[ "$(value "$p" Service ExecStart)" = '/usr/local/lib/fff/node-portal --disable-sigusr1 server/index.ts' ] || fail "fff-portal.service does not run the execute-only node with --disable-sigusr1: $(value "$p" Service ExecStart)"
grep -qF "install -o root -g root -m 0111 /usr/bin/node /usr/local/lib/fff/node-portal.new" "$p" || fail "fff-portal.service does not make the execute-only node (root's, 0111) before it starts"
grep -q "VAULT_CREDENTIAL = 'fff-vault-key'" server/vault.ts || fail "server/vault.ts no longer names the descriptor fff-vault-key, which OpenFile= gives it"
ok "fff-portal.service opens the vault key as a descriptor and runs an execute-only node without SIGUSR1's inspector"
# A rollback puts the older release's portal unit back: code from before w5506 reads its key from LoadCredential=.
grep -q '^portal_unit_back()' deploy/vm/guest/fff-update || fail "fff-update has no portal_unit_back (w5506)"
# shellcheck disable=SC2016 # the literal $prev of fff-update's source
sed -n '/^cmd_rollback()/,/^}/p' deploy/vm/guest/fff-update | grep -qF '  portal_unit_back "$prev"' || fail "fff-update's rollback does not put back the older release's fff-portal.service (w5506)"
ok "a rollback puts back the older release's fff-portal.service"

# ---------------------------------------------------------------- the portal's agents' own account (w5598)
# The orchestrators, the dispatcher and the judge run as AGENT_USER through fff-agent.socket; the portal names it, and
# falls back to its own account without it (server/agentAccount.ts). The agent unit sees the portal's folders only
# through the views, never the secrets folder, and only its own processes in /proc.
grep -qx 'Environment=FFF_AGENT_SOCKET=/run/fff-agent/claude.sock' "$p" || fail "fff-portal.service does not name fff-agent.socket in FFF_AGENT_SOCKET"
[ "$(value "$out/fff-agent.socket" Socket ListenStream)" = /run/fff-agent/claude.sock ] || fail "fff-agent.socket does not listen where the portal looks"
[ "$(value "$out/fff-agent.socket" Socket SocketMode)" = 0600 ] && [ "$(value "$out/fff-agent.socket" Socket SocketUser)" = "$FFF_USER" ] || fail "fff-agent.socket is not the portal account's alone (0600)"
a=$out/fff-agent@.service
[ "$(value "$a" Service User)" = "$AGENT_USER" ] || fail "fff-agent@.service does not run as $AGENT_USER"
[ "$(value "$a" Service ProtectProc)" = invisible ] || fail "fff-agent@.service shows other processes in /proc"
[ "$(value "$a" Service TemporaryFileSystem)" = "$FFF_ROOT:mode=0755" ] || fail "fff-agent@.service does not empty $FFF_ROOT before its views"
! grep -nE "secrets|/etc/fff|$FFF_ROOT/home( |$)" "$a" | grep -vE '^[0-9]+:#' | grep -q . || fail "fff-agent@.service binds the secrets folder, /etc/fff or the portal's home: $(grep -nE "secrets|/etc/fff" "$a")"
{ grep -q '^agent_setup()' $G/install.sh && grep -qF 'run_cmd systemctl disable --now fff-agent.socket' $G/install.sh; } || fail "install.sh's agent step is not the non-fatal one that stops the socket on a failure"
ok "the portal's agents run as $AGENT_USER behind fff-agent.socket, in a unit that sees only its views and its own processes; install.sh falls back"
# The lockout review (w5651): the agents never outlive their portal (its crash resume would run a second Claude Code on one
# session), and the switch the ops worker turns (fffctl agents) is named to the portal and kept off by install.sh.
grep -qx "ExecStartPre=-+/usr/bin/systemctl stop 'fff-agent@\*.service'" "$p" || fail "fff-portal.service does not stop its old agents before it starts"
grep -qx "ExecStopPost=-+/usr/bin/systemctl stop --no-block 'fff-agent@\*.service'" "$p" || fail "fff-portal.service does not stop its agents when it stops"
[ "$(value "$a" Service TimeoutStopSec)" = 15 ] || fail "fff-agent@.service has no short TimeoutStopSec"
grep -qx 'Environment=FFF_AGENT_SWITCH=/etc/fff/agent-account' "$p" || fail "fff-portal.service does not name the switch fffctl agents writes"
# The template is shared with the cells (w8913 S2c): the hub's render keeps its own names.
{ grep -qx 'Environment=FFF_ROOT=/srv/fff AGENT_ROOT=/srv/fff-agent PORTAL_DIR=/srv/fff AGENT_UNIT=fff-agent' "$a" && [ "$(value "$a" Service SyslogIdentifier)" = fff-agent ] &&
  [ "$(value "$a" Unit Requires)" = fff-agent-views.service ] && [[ "$(value "$a" Service BindPaths)" == '/run/fff-agent-views/claude:/srv/fff/home/.claude '* ]]; } ||
  fail "the hub's fff-agent@.service lost its own names (PORTAL_DIR, AGENT_UNIT, its views)"
# shellcheck disable=SC2016 # install.sh's literal arguments
grep -qF '"PORTAL_DIR=$FFF_ROOT" AGENT_UNIT=fff-agent AGENT_VIEWS=/run/fff-agent-views | write_file /etc/systemd/system/fff-agent@.service' $G/install.sh ||
  fail "install.sh does not render the hub's fff-agent@.service with its own names"
# shellcheck disable=SC2016 # a fixed string from install.sh, not expanded here
grep -qF '"$(cat "$FFF_AGENT_SWITCH" 2>/dev/null)" = off' $G/install.sh || fail "install.sh starts fff-agent.socket even when fffctl agents switched it off"
ok "the agents end with their portal (ExecStartPre and ExecStopPost, TimeoutStopSec=15), and fffctl agents' switch reaches the portal and install.sh"

# ---------------------------------------------------------------- H4 migration: a reboot or a SIGKILL never frees a half-split portal (w9971)
m=$out/fff-migrate-h4.service
[ "$(value "$m" Service ExecStopPost)" = '-/usr/local/lib/fff/fff-migrate-h4 after-stop' ] || fail "fff-migrate-h4.service has no ExecStopPost=-/usr/local/lib/fff/fff-migrate-h4 after-stop: a SIGKILL would leave the portal stopped and the watchdog paused"
grep -q '^ExecCondition=+.*test -e /srv/fff/data/migrate-h4.mutating.*touch /run/fff/portal.hold; exit 1' "$p" || fail "fff-portal.service's ExecCondition does not hold the portal (as root) while data/migrate-h4.mutating exists: a reboot mid-split would start it on half-split data"
grep -q "^ExecCondition=.*! test -e /run/fff/portal.hold'$" "$p" || fail "fff-portal.service's ExecCondition no longer honours /run/fff/portal.hold"
# shellcheck disable=SC2016 # the unit's own text
grep -qF 'test -d "$$d/data" && test -e "$$d/data.failed/migrate-h4.mutating"' "$p" || fail "fff-portal.service's ExecCondition does not hold the portal when a put-back was killed between its two moves of data/"
ok "fff-migrate-h4.service cleans up after a SIGKILL (ExecStopPost after-stop), and the portal stays held across a reboot mid-split"
# ---------------------------------------------------------------- the project cells (w8913 S2c)
# One portal per project, each its own account (fff-<id>), started by fff-cell create (systemctl enable --now
# fff-cell@<id>), never by install.sh; the hub's requests reach root through a path unit. A cell gives up after five
# crashes in ten minutes, has its own vault key as a descriptor, sees only the release and its own folder of /srv/fff,
# and runs no agent itself: nothing under /srv or /tmp executes, and the hub's agent and ops machinery is out of sight.
c=$out/fff-cell@.service
[ "$(value "$c" Service User)" = 'fff-%i' ] && [ "$(value "$c" Service Group)" = 'fff-%i' ] || fail "fff-cell@.service does not run as the cell's own account fff-%i"
# OpenFile= expands no specifier: the key is in each cell's drop-in, which fff-cell create writes (key_dropin).
[ -z "$(value "$c" Service OpenFile)" ] || fail "fff-cell@.service has an OpenFile= line: systemd does not expand %i there, so the cell would fail at step FDS"
! grep -qE '^LoadCredential(Encrypted)?=' "$c" || fail "fff-cell@.service hands the vault key over as a credential file the cell's account may read"
# shellcheck disable=SC2016 # the literal line in fff-cell
grep -qF 'OpenFile=$FFF_CELLS_ETC/$1/vault.key:fff-vault-key:read-only' deploy/vm/guest/fff-cell || fail "fff-cell does not write the cell's vault-key drop-in (OpenFile= with the cell's own path)"
[ "$(value "$c" Service Restart)" = on-failure ] && [ "$(value "$c" Unit StartLimitBurst)" = 5 ] && [ "$(value "$c" Unit StartLimitIntervalSec)" = 600 ] || fail "fff-cell@.service: want Restart=on-failure, StartLimitBurst=5, StartLimitIntervalSec=600"
# w11540: 1G until fff-cell create or restart-running sizes it; and when the VM runs short, an agent goes first, then a
# cell, the hub last. An agent's cap ends the agent's process, not the unit's others.
[ "$(value "$c" Service MemoryMax)" = 1G ] || fail "fff-cell@.service: MemoryMax is $(value "$c" Service MemoryMax), want 1G (lib.sh cell_cap_mb says the same)"
{ [ "$(value "$p" Service OOMScoreAdjust)" = -500 ] && [ "$(value "$c" Service OOMScoreAdjust)" = 300 ]; } || fail "OOMScoreAdjust: the hub must be killed after its cells"
for a in "$out/fff-agent@.service" "$out/fff-final-factory-agent@.service"; do
  { [ "$(value "$a" Service MemoryMax)" = 3G ] && [ "$(value "$a" Service OOMScoreAdjust)" = 500 ] && [ "$(value "$a" Service OOMPolicy)" = continue ]; } || fail "$a: want MemoryMax=3G, OOMScoreAdjust=500, OOMPolicy=continue"
done
[ "$(value "$c" Service ExecStart)" = "$(value "$p" Service ExecStart)" ] && [ "$(value "$c" Service WorkingDirectory)" = "$(value "$p" Service WorkingDirectory)" ] || fail "fff-cell@.service does not run the hub's release the hub's way"
{ grep -qx 'Environment=FFSB_CONFIG=/srv/fff/projects/%i/config/config.json' "$c" && grep -qx 'Environment=HOME=/srv/fff/projects/%i/home' "$c"; } || fail "fff-cell@.service's FFSB_CONFIG or HOME is not in the cell's folder"
for k in NoNewPrivileges ProtectSystem ProtectKernelTunables ProtectKernelModules ProtectControlGroups; do
  [ "$(value "$c" Service "$k")" = "$(value "$p" Service "$k")" ] || fail "fff-cell@.service lacks the hub's $k=$(value "$p" Service "$k")"
done
[ "$(value "$c" Service TemporaryFileSystem)" = '/srv/fff:mode=0755' ] && [ "$(value "$c" Service BindPaths)" = '/srv/fff/projects/%i' ] || fail "fff-cell@.service does not see only its own folder of /srv/fff"
for x in /srv /tmp /dev/shm; do [[ " $(value "$c" Service NoExecPaths) " == *" $x "* ]] || fail "fff-cell@.service may execute files under $x (an agent's Claude Code): a cell's agents run in their own unit"; done
for x in /usr/local/lib/fff/ops /etc/fff /run/fff-agent /srv/fff-cell-agents; do
  [[ " $(value "$c" Service InaccessiblePaths) " == *" -$x "* ]] || fail "fff-cell@.service does not hide $x"
done
! grep -qE '^Environment=FFF_AGENT_SWITCH=' "$c" || fail "fff-cell@.service names the hub's agent switch"
[ "$(grep -E '^Environment=FFF_AGENT_SOCKET=' "$c")" = 'Environment=FFF_AGENT_SOCKET=/run/fff-%i-agent/claude.sock' ] || fail "fff-cell@.service does not name its own agents' socket (/run/fff-%i-agent/claude.sock)"
grep -qx "ExecStartPre=-+/usr/bin/systemctl stop 'fff-%i-agent@\*.service'" "$c" || fail "fff-cell@.service does not stop its old agents before it starts"
grep -qx "ExecStopPost=-+/usr/bin/systemctl stop --no-block 'fff-%i-agent@\*.service'" "$c" || fail "fff-cell@.service does not stop its agents when it stops"
# The hub stops its own agents with a glob: it must never match a cell.
one_cell=fff-cell@e2e-cell.service
case $one_cell in fff-agent@*.service) fail "the hub's 'fff-agent@*.service' matches a cell" ;; esac
grep -qx "ExecStartPre=-+/usr/bin/systemctl stop 'fff-agent@\*.service'" "$p" || fail "the hub's agent stop is not the glob this test checks"
[ "$(value "$out/fff-cell-apply.path" Path Unit)" = fff-cell-apply.service ] && [ "$(value "$out/fff-cell-apply.path" Path PathExistsGlob)" = '/srv/fff/data/cell-requests/*.json' ] || fail "fff-cell-apply.path does not watch the hub's request folder for fff-cell-apply.service"
[ "$(value "$out/fff-cell-apply.service" Service ExecStart)" = "$FFF_LIB/fff-cell apply" ] || fail "fff-cell-apply.service does not run fff-cell apply"
{ grep -qE 'systemctl enable .*\bfff-cell-apply\.path\b' $G/install.sh && grep -qE '^for u in .*\bfff-cell@\.service\b' $G/install.sh; } || fail "install.sh does not write the cell units and enable fff-cell-apply.path"
# shellcheck disable=SC2016 # fff-cell's literal source
grep -qF 'enable --now "fff-cell@$id.service"' $G/fff-cell || fail "fff-cell create does not enable and start its cell"
{ grep -q '^cells_rollout()' deploy/vm/guest/fff-update && sed -n '/^cmd_verify()/,/^}/p' deploy/vm/guest/fff-update | grep -q cells_rollout; } || fail "fff-update does not move the cells after the hub is verified"
ok "fff-cell@.service runs each cell as its own account with its own key, the hub's release and hardening, its own folder, its agents only through its own socket (no exec of its own) and a start limit; the hub's agent glob misses it; fff-cell-apply.path answers the hub"

# ---------------------------------------------------------------- a project cell's agents (w8913 S2c)
# Each cell's agents run as fff-<id>-agent through fff-<id>-agent.socket (only the cell's account connects), one
# fff-<id>-agent@.service per connection: the hub's agent unit with the cell's account, folders and views (nothing of
# /srv/fff/data or another cell's) and the same hardening. None of the names matches the hub's fff-agent@*.service.
cs=$out/fff-e2e-cell-agent.socket
ca=$out/fff-e2e-cell-agent@.service
cv=$out/fff-e2e-cell-agent-views.service
for f in "$cs" "$ca" "$cv"; do [ -f "$f" ] || fail "fff-cell agent-units wrote no $(basename "$f")"; done
for n in fff-e2e-cell-agent@.service fff-e2e-cell-agent@3-1234-1000.service fff-e2e-cell-agent.socket fff-e2e-cell-agent-views.service; do
  case $n in fff-agent@*.service | fff-agent.socket | fff-agent-views.service) fail "$n is matched by the hub's agent units' names" ;; esac
done
[ "$(value "$cs" Socket ListenStream)" = /run/fff-e2e-cell-agent/claude.sock ] && [ "$(grep -E '^Environment=FFF_AGENT_SOCKET=' "$c" | sed 's/%i/e2e-cell/')" = 'Environment=FFF_AGENT_SOCKET=/run/fff-e2e-cell-agent/claude.sock' ] ||
  fail "fff-e2e-cell-agent.socket does not listen where fff-cell@e2e-cell.service looks"
[ "$(value "$cs" Socket SocketUser)" = fff-e2e-cell ] && [ "$(value "$cs" Socket SocketGroup)" = fff-e2e-cell ] && [ "$(value "$cs" Socket SocketMode)" = 0600 ] && [ "$(value "$cs" Socket Accept)" = yes ] ||
  fail "fff-e2e-cell-agent.socket is not the cell account's alone (0600, Accept=yes)"
[ "$(value "$cs" Install WantedBy)" = sockets.target ] || fail "fff-e2e-cell-agent.socket is not WantedBy=sockets.target"
[ "$(value "$ca" Service User)" = fff-e2e-cell-agent ] && [ "$(value "$ca" Service Group)" = fff-e2e-cell-agent ] || fail "fff-e2e-cell-agent@.service does not run as fff-e2e-cell-agent"
[ "$(value "$ca" Unit Requires)" = fff-e2e-cell-agent-views.service ] && [ "$(value "$ca" Service SyslogIdentifier)" = fff-e2e-cell-agent ] || fail "fff-e2e-cell-agent@.service does not require its own views or log as itself"
grep -qx 'Environment=FFF_ROOT=/srv/fff AGENT_ROOT=/srv/fff-cell-agents/e2e-cell PORTAL_DIR=/srv/fff/projects/e2e-cell AGENT_UNIT=fff-e2e-cell-agent' "$ca" ||
  fail "fff-e2e-cell-agent@.service does not give fff-agent-launch the cell's folders"
for k in ExecStart NoNewPrivileges RestrictSUIDSGID ProtectProc ProtectSystem PrivatePIDs ProtectHome PrivateTmp ProtectKernelTunables ProtectKernelModules ProtectKernelLogs ProtectControlGroups UMask TimeoutStopSec TemporaryFileSystem TasksMax StandardInput StandardOutput; do
  [ "$(value "$ca" Service "$k")" = "$(value "$a" Service "$k")" ] || fail "fff-e2e-cell-agent@.service lacks the hub agent's $k=$(value "$a" Service "$k")"
done
for b in $(value "$ca" Service BindReadOnlyPaths) $(value "$ca" Service BindPaths); do
  [[ $b == /run/fff-e2e-cell-agent-views/*:* ]] || fail "fff-e2e-cell-agent@.service binds $b, not one of its own views"
  case ${b#*:} in /srv/fff/app | /srv/fff/projects/e2e-cell/*) ;; *) fail "fff-e2e-cell-agent@.service puts a view at ${b#*:}, outside the release and the cell's folder" ;; esac
done
! grep -nE "/srv/fff/(data|secrets|config|home)|/srv/fff-agent( |/|$)|secrets|/etc/fff" "$ca" | grep -vE '^[0-9]+:#' | grep -q . ||
  fail "fff-e2e-cell-agent@.service names the hub's folders, a secrets folder or /etc/fff: $(grep -nE "/srv/fff/(data|secrets|config|home)|secrets|/etc/fff" "$ca" | grep -vE '^[0-9]+:#')"
[ "$(value "$cv" Service ExecStart)" = "$FFF_LIB/fff-agent-views start e2e-cell" ] && [ "$(value "$cv" Service ExecStop)" = "-$FFF_LIB/fff-agent-views stop e2e-cell" ] &&
  [ "$(value "$cv" Service Type)" = oneshot ] && [ "$(value "$cv" Service RemainAfterExit)" = yes ] || fail "fff-e2e-cell-agent-views.service does not mount the cell's views (fff-agent-views start e2e-cell)"
# shellcheck disable=SC2016 # fff-agent-views's and fff-cell's literal source
{ grep -qF 'PORTAL=$FFF_ROOT/projects/$cell' $G/fff-agent-views && grep -qF 'VIEWS=/run/fff-$cell-agent-views' $G/fff-agent-views; } || fail "fff-agent-views does not mount a cell's views of its own folder"
# shellcheck disable=SC2016
{ sed -n '/^cmd_create()/,/^}/p' $G/fff-cell | grep -qF 'agents_up "$id"' && sed -n '/^cmd_archive()/,/^}/p' $G/fff-cell | grep -qF 'agents_down "$id"' &&
  sed -n '/^agents_down()/,/^}/p' $G/fff-cell | grep -qF 'disable --now "$u.socket"'; } || fail "fff-cell create does not make the cell's agents, or archive does not stop them"
grep -qF 'units/fff-agent@.service.in' $G/lib.sh || fail "install_scripts does not install the agents' unit template fff-cell renders"
# Every $FFF_LIB/fff-* helper invoked by fffctl must exist in deploy/vm/guest/ and be installed by install_scripts (w8946).
# shellcheck disable=SC2016 # literal $FFF_LIB in fffctl
while IFS= read -r h; do
  [ -x "$G/$h" ] || fail "fffctl invokes \$FFF_LIB/$h but $G/$h is missing or not executable"
  sed -n '/^install_scripts()/,/^}/p' $G/lib.sh | grep -qE "(^|[[:space:]])$h([[:space:]]|;|$)" || fail "fffctl invokes \$FFF_LIB/$h but install_scripts in $G/lib.sh does not install it"
done < <(grep -oE '\$FFF_LIB/fff-[a-z0-9-]+' $G/fffctl | sed 's|^\$FFF_LIB/||' | sort -u)
ok "a cell's agents run as fff-<id>-agent behind its own socket, in the hub agent's hardening with only the cell's views (no /srv/fff/data); fff-cell create makes them and archive stops them; no name matches fff-agent@*"

echo "all unit checks pass"
