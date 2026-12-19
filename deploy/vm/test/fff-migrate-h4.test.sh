#!/usr/bin/env bash
# the fake node script is single-quoted on purpose
# shellcheck disable=SC2016
# `fff-migrate-h4 dry-run` (w8946): scratch lives under $FFF_ROOT (main /srv disk and inside fff-ops@.service's
# ReadWritePaths, not the 16 MB /var/tmp tmpfs), EXIT trap cleans up under `set -u` on both success and failure,
# and any stale legacy /var/tmp/fff-h4-dryrun leftover is removed at start. No root and no VM: run by lint.sh.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
matches() { grep "$@" >/dev/null; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

root=$tmp/srv/fff
mkdir -p "$root/config" "$root/data/attachments" "$root/data/agy-home/s1" "$root/data/backups" "$root/secrets" "$root/home/.claude/projects" "$root/app/current" "$tmp/bin"
printf '{"port":7410}\n' >"$root/config/config.json"
printf '{"entries":{}}\n' >"$root/data/vault.json"
printf 'big-upload\n' >"$root/data/attachments/big.bin"
printf 'ephemeral-token\n' >"$root/data/agy-home/s1/antigravity-oauth-token"
printf 'old-backup\n' >"$root/data/backups/old.json"
printf '{"schema":1}\n' >"$root/data/unit-watchdog.json"
printf 'secret-value\n' >"$root/secrets/token"
printf 'session-data\n' >"$root/home/.claude/projects/s1.jsonl"
printf 'dummy-vault-key\n' >"$tmp/vault.key"
printf 'FFF_ROOT=%q\n' "$root" >"$tmp/fff.conf"

# Fake node: logs its invocations, checks that scratch is under $FFF_ROOT (not /var/tmp) and contains the snapshot,
# and fails on demand when FAKE_NODE_FAIL_ON matches the script argument.
cat >"$tmp/bin/node" <<EOF
#!/usr/bin/env bash
set -euo pipefail
echo "\$*" >>"$tmp/node.log"
if [ -n "\${FAKE_NODE_FAIL_ON:-}" ] && [ "\${1:-}" = "\$FAKE_NODE_FAIL_ON" ]; then
  echo "fake node failure on \$1" >&2
  exit 1
fi
if [ "\${1:-}" = "server/h4FinalFactoryCell.ts" ] && [ "\${2:-}" != "--join" ]; then
  hub=\$2
  cell=\$3
  case "\$hub" in
    "$root"/.h4-dryrun.*/hub) ;;
    *) echo "unexpected scratch path: \$hub" >&2; exit 2 ;;
  esac
  [ -f "\$hub/config/config.json" ] || { echo "missing config snapshot" >&2; exit 3; }
  [ -f "\$hub/data/vault.json" ] || { echo "missing data snapshot" >&2; exit 4; }
  [ -f "\$hub/secrets/token" ] || { echo "missing secrets snapshot" >&2; exit 5; }
  [ -f "\$hub/home/.claude/projects/s1.jsonl" ] || { echo "missing claude projects snapshot" >&2; exit 6; }
  [ ! -e "\$hub/data/attachments" ] || { echo "dry-run copied untouched data/attachments" >&2; exit 7; }
  [ ! -e "\$hub/data/agy-home" ] || { echo "dry-run copied ephemeral data/agy-home" >&2; exit 8; }
  [ ! -e "\$hub/data/backups" ] || { echo "dry-run copied untouched data/backups" >&2; exit 9; }
  [ ! -e "\$hub/data/unit-watchdog.json" ] || { echo "dry-run copied ephemeral unit-watchdog.json" >&2; exit 10; }
  mkdir -p "\$cell/config" "\$cell/data"
  cp "\$hub/config/config.json" "\$cell/config/config.json"
  cp "\$hub/data/vault.json" "\$cell/data/vault.json"
fi
EOF
chmod +x "$tmp/bin/node"

# No port is in use on this machine, whatever it really runs.
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/bin/ss"
chmod +x "$tmp/bin/ss"
mkdir -p "$tmp/dry-cells"

legacy=$tmp/legacy-var-tmp-dryrun
run_dry() {
  FFF_TEST_NOROOT=1 FFF_LIB=$G FFF_CONF=$tmp/fff.conf FFF_VAULT_KEY=$tmp/vault.key \
    FFF_CELLS_ETC=$tmp/dry-cells FFF_H4_LEGACY_SCRATCH=$legacy FFF_PATH_PREFIX=$tmp/bin \
    bash "$G/fff-migrate-h4" dry-run "$@" 2>&1
}

# 1. Success path: uses $FFF_ROOT/.h4-dryrun.*, removes stale legacy scratch, cleans up on exit without unbound var.
mkdir -p "$legacy/hub"
printf 'stale\n' >"$legacy/hub/leftover"
: >"$tmp/node.log"
out=$(run_dry --port 7411 --agy-owner hub) || fail "dry-run failed: $out"
! printf '%s\n' "$out" | matches -i "unbound variable" || fail "unbound variable on success: $out"
printf '%s\n' "$out" | matches -F "ALL CHECKS PASSED" || fail "missing pass message: $out"
[ ! -e "$legacy" ] || fail "stale legacy scratch $legacy was not removed"
leftover=$(find "$root" -maxdepth 1 -name '.h4-dryrun.*' -print)
[ -z "$leftover" ] || fail "scratch left behind after success: $leftover"
matches -F "server/h4FinalFactoryCell.ts $root/.h4-dryrun." "$tmp/node.log" || fail "h4FinalFactoryCell.ts not called with $root scratch: $(cat "$tmp/node.log")"
matches -F "server/h4FinalFactoryCell.ts --join $root/.h4-dryrun." "$tmp/node.log" || fail "--join not called: $(cat "$tmp/node.log")"
matches -F "server/vaultCli.ts verify" "$tmp/node.log" || fail "vaultCli.ts verify not called: $(cat "$tmp/node.log")"
[ "$(cat "$root/data/vault.json")" = '{"entries":{}}' ] || fail "live data modified"
echo "ok: dry-run uses \$FFF_ROOT scratch, removes stale legacy dir, and cleans up cleanly under set -u"

# 2. Failure path: mid-run error still cleans up scratch under set -u with no unbound variable error.
mkdir -p "$legacy/hub"
: >"$tmp/node.log"
if fail_out=$(FAKE_NODE_FAIL_ON=server/vaultCli.ts run_dry); then
  fail "expected dry-run to fail when vaultCli.ts fails"
fi
! printf '%s\n' "$fail_out" | matches -i "unbound variable" || fail "unbound variable on failure: $fail_out"
[ ! -e "$legacy" ] || fail "stale legacy scratch $legacy was not removed before failure"
leftover=$(find "$root" -maxdepth 1 -name '.h4-dryrun.*' -print)
[ -z "$leftover" ] || fail "scratch left behind after failure: $leftover"
echo "ok: dry-run failure cleans up scratch under set -u without unbound variable"

# 2b. A port another cell has fails the dry run (2026-12-19: it passed, and the live cut-over failed on it).
mkdir -p "$tmp/dry-cells/legal"
printf '{"id":"legal","port":7411}\n' >"$tmp/dry-cells/legal/cell.json"
if port_out=$(run_dry --port 7411); then fail "dry-run passed with cell legal's port: $port_out"; fi
printf '%s\n' "$port_out" | matches -F "port 7411 is cell legal's (7412 is free)" || fail "dry-run did not name the port's owner: $port_out"
run_dry --port 7412 >/dev/null || fail "dry-run refused the free port 7412"
echo "ok: dry-run refuses a port another cell has, and names a free one"

# 3. Async apply + run-request (off-VM SSH backup + sha256 verify + watchdog pause/resume + portal/cell lifecycle) & rollback (--join).
h4root=$tmp/h4/srv/fff
h4etc=$tmp/h4/etc/fff/cells
h4run=$tmp/h4/run/fff
h4lib=$tmp/h4/lib
h4remote=$tmp/h4/remote-home
mkdir -p "$h4root/config" "$h4root/data" "$h4root/secrets" "$h4root/home/.claude/projects" "$h4root/app/current" "$h4etc" "$h4run" "$h4lib" "$h4remote"
cp "$G/lib.sh" "$G/fff.conf.example" "$h4lib/"
printf '{"port":7410,"publicUrl":"https://fff.example.ts.net"}\n' >"$h4root/config/config.json"
printf '{"entries":{}}\n' >"$h4root/data/vault.json"
printf '{"pid":123}\n' >"$h4root/data/alive.json"
printf 'secret-value\n' >"$h4root/secrets/token"
printf 'session-data\n' >"$h4root/home/.claude/projects/s1.jsonl"
printf 'FFF_ROOT=%q\nFFF_USER=%q\nFFF_PORT=7410\nBACKUP_SSH_TARGET=\n' "$h4root" "$(id -un)" >"$tmp/h4.conf"

# Fake systemctl: tracks active units in $tmp/h4/units/ and logs calls.
mkdir -p "$tmp/h4/units"
touch "$tmp/h4/units/fff-portal.service"
cat >"$tmp/bin/fake-systemctl" <<EOF
#!/usr/bin/env bash
set -euo pipefail
echo "\$*" >>"$tmp/sc.log"
cmd=\${1:-}
shift || true
case "\$cmd" in
  is-active)
    [ "\${1:-}" = --quiet ] && shift
    [ -f "$tmp/h4/units/\$1" ]
    ;;
  stop)
    rm -f "$tmp/h4/units/\$1"
    ;;
  start)
    [ "\${1:-}" = --no-block ] && shift
    touch "$tmp/h4/units/\$1"
    ;;
  enable)
    ;;
  show)
    unit=\${*: -1}
    if [ -f "$tmp/h4/units/\$unit" ]; then echo active; else echo inactive; fi
    ;;
esac
EOF
chmod +x "$tmp/bin/fake-systemctl"

# Fake curl: answers /api/health with JSON when requested.
cat >"$tmp/bin/fake-curl" <<'EOF'
#!/usr/bin/env bash
printf '{"ok":true,"sha":"abc1234"}\n'
EOF
chmod +x "$tmp/bin/fake-curl"

# Fake fff-ops-ssh: runs remote command against $h4remote as HOME.
cat >"$tmp/bin/fake-ops-ssh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
target=\$1; shift
echo "ssh \$target: \$*" >>"$tmp/ssh.log"
if [ -n "\${FAKE_SSH_FAIL:-}" ]; then
  echo "ssh failed" >&2
  exit 255
fi
HOME="$h4remote" bash -c "\$*"
EOF
chmod +x "$tmp/bin/fake-ops-ssh"

# Fake fff-cell and fff-agent-views in $h4lib.
cat >"$h4lib/fff-cell" <<EOF
#!/usr/bin/env bash
set -euo pipefail
# The port check is the real one.
[ "\$1" != check-port ] || exec bash "$PWD/$G/fff-cell" "\$@"
echo "\$*" >>"$tmp/cell.log"
if [ "\$1" = create ] && [ -n "\${FAKE_CREATE_FAIL:-}" ]; then echo "fake create failure" >&2; exit 1; fi
if [ "\$1" = create ]; then
  mkdir -p "$h4etc/\$2" "$h4root/projects/\$2/config" "$h4root/projects/\$2/data"
  printf '{"id":"%s"}\n' "\$2" >"$h4etc/\$2/cell.json"
  printf 'cell-key\n' >"$h4etc/\$2/vault.key"
fi
EOF
cat >"$h4lib/fff-agent-views" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$tmp/views.log"
EOF
chmod +x "$h4lib/fff-cell" "$h4lib/fff-agent-views"

# Fake node for apply/rollback: writes cell config/data on --apply and logs --join.
cat >"$tmp/bin/node" <<EOF
#!/usr/bin/env bash
set -euo pipefail
echo "\$*" >>"$tmp/h4-node.log"
if [ "\${1:-}" = "server/h4FinalFactoryCell.ts" ] && [ "\${2:-}" != "--join" ]; then
  hub=\$2; cell=\$3
  [ ! -f "\$hub/data/alive.json" ] || { echo "alive.json still exists" >&2; exit 9; }
  [ -e "$h4run/portal.hold" ] || { echo "portal not held during the split" >&2; exit 10; }
  [ -z "\${FAKE_SPLIT_FAIL:-}" ] || { echo "fake split failure" >&2; exit 11; }
  mkdir -p "\$cell/config" "\$cell/data"
  cp "\$hub/config/config.json" "\$cell/config/config.json"
  cp "\$hub/data/vault.json" "\$cell/data/vault.json"
fi
EOF
chmod +x "$tmp/bin/node"

run_h4() {
  FFF_TEST_NOROOT=1 FFF_LIB=$h4lib FFF_CONF=$tmp/h4.conf FFF_VAULT_KEY=$tmp/vault.key \
    FFF_CELLS_ETC=$h4etc FFF_RUN_DIR=$h4run FFF_SYSTEMCTL=$tmp/bin/fake-systemctl \
    FFF_CURL=$tmp/bin/fake-curl FFF_OPS_SSH_WRAPPER=$tmp/bin/fake-ops-ssh \
    FFF_PATH_PREFIX=$tmp/bin FFF_H4_HEALTH_TIMEOUT_SEC=5 \
    bash "$G/fff-migrate-h4" "$@" 2>&1
}

# 3a. Refuses apply --no-wait when backups are off and no --backup-target is passed.
if bad_out=$(run_h4 apply --no-wait --by ben); then
  fail "expected apply --no-wait without backup target to fail when BACKUP_SSH_TARGET is empty: $bad_out"
fi
printf '%s\n' "$bad_out" | matches -F "backups are off" || fail "unexpected error: $bad_out"

# 3b. apply --no-wait writes request and starts fff-migrate-h4.service.
out=$(run_h4 apply --no-wait --port 7411 --agy-owner hub --backup-target biscuit --backup-dir fff-h4-backups --by ben) || fail "apply --no-wait failed: $out"
[ -f "$h4root/data/migrate-h4.request" ] || fail "migrate-h4.request not written"
matches -F "start --no-block fff-migrate-h4.service" "$tmp/sc.log" || fail "service not started: $(cat "$tmp/sc.log")"

# 3c. run-request executes off-VM backup, pauses watchdog, stops portal, runs apply, starts cell+portal, resumes watchdog.
out=$(run_h4 run-request) || fail "run-request apply failed: $out"
[ ! -f "$h4root/data/migrate-h4.request" ] || fail "migrate-h4.request was not consumed"
[ ! -e "$h4run/watchdog.pause" ] || fail "watchdog.pause was not removed after apply"
[ -f "$tmp/h4/units/fff-portal.service" ] || fail "fff-portal.service not restarted"
[ -f "$tmp/h4/units/fff-cell@final-factory.service" ] || fail "fff-cell@final-factory.service not started"
[ -f "$h4root/data/migrate-h4.result.json" ] || fail "migrate-h4.result.json not written"
[ "$(jq -r '.ok' "$h4root/data/migrate-h4.result.json")" = true ] || fail "result not ok: $(cat "$h4root/data/migrate-h4.result.json")"
[ "$(jq -r '.backup.verified' "$h4root/data/migrate-h4.result.json")" = sha256 ] || fail "backup not sha256-verified: $(cat "$h4root/data/migrate-h4.result.json")"
remote_tar=$(find "$h4remote/fff-h4-backups" -name 'fff-h4-*.tar.gz' -print | head -n 1)
[ -n "$remote_tar" ] && [ -s "$remote_tar" ] || fail "off-VM backup tarball not created in $h4remote/fff-h4-backups"
echo "ok: apply --no-wait and run-request verify off-VM backup, pause/resume watchdog, stop/start portal+cell, and write result"

# 3d. status prints service state and last result.
st_out=$(run_h4 status) || fail "status failed: $st_out"
printf '%s\n' "$st_out" | matches -F '"action": "apply"' || fail "status missing result: $st_out"
echo "ok: status reports service states and last result"

# 3e. Failure before mutation (unreachable backup target) keeps portal running and resumes watchdog.
run_h4 apply --no-wait --port 7411 --agy-owner hub --backup-target biscuit --by ben >/dev/null
if FAKE_SSH_FAIL=1 run_h4 run-request >/dev/null 2>&1; then
  fail "expected run-request to fail when backup target is unreachable"
fi
[ ! -e "$h4run/watchdog.pause" ] || fail "watchdog.pause left behind after pre-flight failure"
[ -f "$tmp/h4/units/fff-portal.service" ] || fail "portal was stopped on pre-flight failure"
[ "$(jq -r '.ok' "$h4root/data/migrate-h4.result.json")" = false ] || fail "expected ok=false in result"
echo "ok: pre-flight backup failure leaves portal up, watchdog unpaused, and records error"

# 3f. rollback --no-wait + run-request runs --join, archives cell, restarts portal, resumes watchdog.
out=$(run_h4 rollback --no-wait --by ben) || fail "rollback --no-wait failed: $out"
[ -f "$h4root/data/migrate-h4.request" ] || fail "rollback request not written"
out=$(run_h4 run-request) || fail "run-request rollback failed: $out"
[ ! -e "$h4run/watchdog.pause" ] || fail "watchdog.pause left behind after rollback"
[ -f "$tmp/h4/units/fff-portal.service" ] || fail "portal not restarted after rollback"
[ ! -f "$tmp/h4/units/fff-cell@final-factory.service" ] || fail "final-factory cell still active after rollback"
matches -F "server/h4FinalFactoryCell.ts --join $h4root $h4root/projects/final-factory" "$tmp/h4-node.log" || fail "--join not invoked: $(cat "$tmp/h4-node.log")"
[ "$(jq -r '.ok' "$h4root/data/migrate-h4.result.json")" = true ] || fail "rollback result not ok: $(cat "$h4root/data/migrate-h4.result.json")"
[ "$(jq -r '.action' "$h4root/data/migrate-h4.result.json")" = rollback ] || fail "rollback action mismatch"
echo "ok: rollback --no-wait and run-request run --join, archive cell, restart portal, and resume watchdog"

# 3g. w9538: off_vm_backup excludes ephemeral unit-watchdog.json, tolerates GNU tar exit 1 (file changed while read),
# and records the specific error in migrate-h4.result.json when backup verification fails.
printf '{"schema":1}\n' >"$h4root/data/unit-watchdog.json"
mkdir -p "$tmp/tar1-bin"
cat >"$tmp/tar1-bin/tar" <<'EOF'
#!/usr/bin/env bash
/usr/bin/tar "$@"
rc=$?
# Simulate GNU tar exit 1 ("file changed as we read it") when archiving to stdout (-czf -)
for a in "$@"; do
  if [ "$a" = "-czf" ]; then exit 1; fi
done
exit "$rc"
EOF
chmod +x "$tmp/tar1-bin/tar"
cp "$tmp/bin/node" "$tmp/tar1-bin/node"
cp "$tmp/bin/ss" "$tmp/tar1-bin/ss"
cp "$tmp/bin/fake-systemctl" "$tmp/tar1-bin/fake-systemctl"
cp "$tmp/bin/fake-curl" "$tmp/tar1-bin/fake-curl"
cp "$tmp/bin/fake-ops-ssh" "$tmp/tar1-bin/fake-ops-ssh"
run_h4 apply --no-wait --port 7411 --agy-owner hub --backup-target biscuit --backup-dir fff-h4-backups --by ben >/dev/null
out=$(FFF_TEST_NOROOT=1 FFF_LIB=$h4lib FFF_CONF=$tmp/h4.conf FFF_VAULT_KEY=$tmp/vault.key \
  FFF_CELLS_ETC=$h4etc FFF_RUN_DIR=$h4run FFF_SYSTEMCTL=$tmp/bin/fake-systemctl \
  FFF_CURL=$tmp/bin/fake-curl FFF_OPS_SSH_WRAPPER=$tmp/bin/fake-ops-ssh \
  FFF_PATH_PREFIX=$tmp/tar1-bin FFF_H4_HEALTH_TIMEOUT_SEC=5 \
  bash "$G/fff-migrate-h4" run-request 2>&1) || fail "run-request failed on tar exit 1: $out"
[ "$(jq -r '.ok' "$h4root/data/migrate-h4.result.json")" = true ] || fail "expected ok=true on tar exit 1: $(cat "$h4root/data/migrate-h4.result.json")"
latest_tar=$(find "$h4remote/fff-h4-backups" -name 'fff-h4-*.tar.gz' -print | sort | tail -n 1)
if tar -tzf "$latest_tar" | matches -F "data/unit-watchdog.json"; then
  fail "off-VM backup tarball unexpectedly included data/unit-watchdog.json"
fi
echo "ok: off_vm_backup excludes unit-watchdog.json and succeeds on GNU tar exit 1"

# Backup sha256 mismatch records the concrete error in migrate-h4.result.json (never generic exit 1) and restarts portal.
cat >"$tmp/bin/fake-ops-ssh-badsha" <<EOF
#!/usr/bin/env bash
set -euo pipefail
target=\$1; shift
if [ "\$*" = "uname -s" ]; then echo Linux; exit 0; fi
HOME="$h4remote" bash -c "\$*" | sed '2s/^[0-9a-f]*/0000000000000000000000000000000000000000000000000000000000000000/'
EOF
chmod +x "$tmp/bin/fake-ops-ssh-badsha"
run_h4 apply --no-wait --port 7411 --agy-owner hub --backup-target biscuit --backup-dir fff-h4-backups --by ben >/dev/null
if FFF_TEST_NOROOT=1 FFF_LIB=$h4lib FFF_CONF=$tmp/h4.conf FFF_VAULT_KEY=$tmp/vault.key \
  FFF_CELLS_ETC=$h4etc FFF_RUN_DIR=$h4run FFF_SYSTEMCTL=$tmp/bin/fake-systemctl \
  FFF_CURL=$tmp/bin/fake-curl FFF_OPS_SSH_WRAPPER=$tmp/bin/fake-ops-ssh-badsha \
  FFF_PATH_PREFIX=$tmp/bin FFF_H4_HEALTH_TIMEOUT_SEC=5 \
  bash "$G/fff-migrate-h4" run-request >/dev/null 2>&1; then
  fail "expected run-request to fail on sha256 mismatch"
fi
[ "$(jq -r '.ok' "$h4root/data/migrate-h4.result.json")" = false ] || fail "expected ok=false on sha256 mismatch"
jq -r '.error' "$h4root/data/migrate-h4.result.json" | matches -F "sha256 mismatch" || fail "result error hid concrete cause: $(cat "$h4root/data/migrate-h4.result.json")"
[ -f "$tmp/h4/units/fff-portal.service" ] || fail "portal was not restarted after backup verification failure"
echo "ok: off_vm_backup failure records concrete error in migrate-h4.result.json and restarts portal"

# 4. The 2026-12-19 outage: a failed cut-over left the portal stopped and the watchdog paused.
res=$h4root/data/migrate-h4.result.json
request() { run_h4 apply --no-wait --port "$1" --agy-owner hub --backup-target biscuit --by ben; }
portal_up() {
  [ -f "$tmp/h4/units/fff-portal.service" ] || fail "$1: the portal was left stopped"
  [ ! -e "$h4run/watchdog.pause" ] || fail "$1: the watchdog was left paused"
  [ ! -e "$h4run/portal.hold" ] || fail "$1: the portal was left held"
}
failed_with() {
  [ "$(jq -r '.state' "$res")" = failed ] || fail "result is not failed: $(cat "$res")"
  jq -r '.error' "$res" | matches -F "$1" || fail "result does not say '$1': $(cat "$res")"
}
portal_up "before section 4"

# 4a. Another cell's port is refused when asked for, and again by run-request (it may be taken meanwhile), with the portal
# never stopped.
rm -rf "$h4etc/final-factory"
mkdir -p "$h4etc/legal"
printf '{"id":"legal","port":7411}\n' >"$h4etc/legal/cell.json"
if out=$(request 7411); then fail "apply --no-wait took cell legal's port: $out"; fi
printf '%s\n' "$out" | matches -F "port 7411 is cell legal's (7412 is free)" || fail "unexpected refusal: $out"
[ ! -e "$h4root/data/migrate-h4.request" ] || fail "a refused apply left a request"
request 7412 >/dev/null || fail "apply --no-wait refused the free port 7412"
printf '{"id":"legal","port":7412}\n' >"$h4etc/legal/cell.json"
: >"$tmp/sc.log"
if out=$(run_h4 run-request); then fail "run-request took cell legal's port: $out"; fi
! matches -F "stop fff-portal.service" "$tmp/sc.log" || fail "the portal was stopped for a port that was taken"
portal_up "port taken"
failed_with "port 7412 is cell legal's"
printf '{"id":"legal","port":7411}\n' >"$h4etc/legal/cell.json"
echo "ok: a port another cell has is refused before the portal stops"

# 4b. The cell's creation fails after the stop: the portal and the watchdog come back.
request 7412 >/dev/null
if out=$(FAKE_CREATE_FAIL=1 run_h4 run-request); then fail "expected a failed create to fail: $out"; fi
! printf '%s\n' "$out" | matches -F "unbound variable" || fail "unbound variable in the exit trap: $out"
portal_up "create failed"
failed_with "fff-cell create final-factory failed"
echo "ok: a failure before the split starts the portal and resumes the watchdog"

# 4c. SIGTERM (what TimeoutStartSec sends) during the backup.
cat >"$tmp/bin/fake-ops-ssh-slow" <<EOF
#!/usr/bin/env bash
if [ "\$2" = "uname -s" ]; then echo Linux; exit 0; fi
touch "$tmp/backup-started"
cat >/dev/null
for _ in \$(seq 100); do [ ! -e "$tmp/backup-release" ] || exit 1; sleep 0.1; done
exit 1
EOF
chmod +x "$tmp/bin/fake-ops-ssh-slow"
request 7412 >/dev/null
FFF_TEST_NOROOT=1 FFF_LIB=$h4lib FFF_CONF=$tmp/h4.conf FFF_VAULT_KEY=$tmp/vault.key \
  FFF_CELLS_ETC=$h4etc FFF_RUN_DIR=$h4run FFF_SYSTEMCTL=$tmp/bin/fake-systemctl \
  FFF_CURL=$tmp/bin/fake-curl FFF_OPS_SSH_WRAPPER=$tmp/bin/fake-ops-ssh-slow \
  FFF_PATH_PREFIX=$tmp/bin FFF_H4_HEALTH_TIMEOUT_SEC=5 \
  bash "$G/fff-migrate-h4" run-request >"$tmp/term.out" 2>&1 &
pid=$!
for _ in $(seq 100); do [ ! -e "$tmp/backup-started" ] || break; sleep 0.1; done
[ -e "$tmp/backup-started" ] || fail "the slow backup never started: $(cat "$tmp/term.out")"
[ ! -f "$tmp/h4/units/fff-portal.service" ] || fail "the portal was not stopped for the backup"
kill -TERM "$pid"
touch "$tmp/backup-release" # systemd signals the whole control group; here the child ends by itself
if wait "$pid"; then fail "run-request succeeded after SIGTERM: $(cat "$tmp/term.out")"; fi
portal_up "SIGTERM"
failed_with "stopped by a signal"
echo "ok: SIGTERM during the backup starts the portal and resumes the watchdog"

# 4d. A failure in the split: the portal stays down and held (half-split data), the watchdog is back, the result says what
# to do, and a rollback clears the hold.
request 7412 >/dev/null
if out=$(FAKE_SPLIT_FAIL=1 run_h4 run-request); then fail "expected a failed split to fail: $out"; fi
! printf '%s\n' "$out" | matches -F "unbound variable" || fail "unbound variable in the exit trap: $out"
[ ! -f "$tmp/h4/units/fff-portal.service" ] || fail "the portal was started on half-split data"
[ -e "$h4run/portal.hold" ] || fail "the portal is not held after a failed split"
[ ! -e "$h4run/watchdog.pause" ] || fail "the watchdog was left paused after a failed split"
failed_with "the portal is HELD"
run_h4 rollback --no-wait --by ben >/dev/null || fail "rollback request failed"
out=$(run_h4 run-request) || fail "rollback failed: $out"
portal_up "rollback"
echo "ok: a failure in the split holds the portal, and a rollback brings it back"

# 5. w9971: what the exit trap cannot cover. A reboot clears /run (the hold), and a SIGKILL skips the trap.
mark=$h4root/data/migrate-h4.mutating
# fff-portal.service's own ExecCondition, pointed at this test's folders.
portal_condition() {
  local cond
  cond=$(sed -n 's/^ExecCondition=+//p' "$G/units/fff-portal.service" | sed -e "s#/srv/fff/data#$h4root/data#g" -e "s#/run/fff#$h4run#g")
  [ -n "$cond" ] || fail "fff-portal.service has no root ExecCondition"
  eval "$cond"
}
after_stop() { # SERVICE_RESULT EXIT_CODE EXIT_STATUS: what systemd hands fff-migrate-h4.service's ExecStopPost
  SERVICE_RESULT=$1 EXIT_CODE=$2 EXIT_STATUS=$3 run_h4 after-stop
}
grep -qx 'ExecStopPost=-/usr/local/lib/fff/fff-migrate-h4 after-stop' "$G/units/fff-migrate-h4.service" ||
  fail "fff-migrate-h4.service does not run after-stop when it stops"
portal_up "before section 5"
[ ! -e "$mark" ] || fail "a rollback left the mid-split marker"
portal_condition || fail "the portal's ExecCondition refuses a portal with no hold and no marker"

# 5a. kill -9 during the backup, before any data changed: the trap never runs, and after-stop brings everything back.
rm -f "$tmp/backup-started" "$tmp/backup-release"
request 7412 >/dev/null
FFF_TEST_NOROOT=1 FFF_LIB=$h4lib FFF_CONF=$tmp/h4.conf FFF_VAULT_KEY=$tmp/vault.key \
  FFF_CELLS_ETC=$h4etc FFF_RUN_DIR=$h4run FFF_SYSTEMCTL=$tmp/bin/fake-systemctl \
  FFF_CURL=$tmp/bin/fake-curl FFF_OPS_SSH_WRAPPER=$tmp/bin/fake-ops-ssh-slow \
  FFF_PATH_PREFIX=$tmp/bin FFF_H4_HEALTH_TIMEOUT_SEC=5 \
  bash "$G/fff-migrate-h4" run-request >"$tmp/kill.out" 2>&1 &
pid=$!
for _ in $(seq 100); do [ ! -e "$tmp/backup-started" ] || break; sleep 0.1; done
[ -e "$tmp/backup-started" ] || fail "the slow backup never started: $(cat "$tmp/kill.out")"
kill -KILL "$pid"
touch "$tmp/backup-release" # systemd's SIGKILL takes the whole control group; here the child ends by itself
{ wait "$pid"; } 2>/dev/null && fail "run-request survived SIGKILL"
[ ! -f "$tmp/h4/units/fff-portal.service" ] || fail "the portal was not stopped for the backup"
[ -e "$h4run/watchdog.pause" ] || fail "SIGKILL ran the exit trap (the watchdog is resumed): the test proves nothing"
[ "$(jq -r .state "$res")" = running ] || fail "SIGKILL left a result other than running: $(cat "$res")"
[ ! -e "$mark" ] || fail "a kill before the split left the mid-split marker"
: >"$tmp/sc.log"
out=$(after_stop signal killed KILL) || fail "after-stop failed: $out"
matches -Fx "start --no-block fff-portal.service" "$tmp/sc.log" || fail "after-stop did not start the portal without waiting: $(cat "$tmp/sc.log")"
portal_up "SIGKILL before the split"
failed_with "before its exit trap ran"
jq -e '.action == "apply" and .by == "ben"' "$res" >/dev/null || fail "after-stop lost the request's action or by: $(cat "$res")"
# Once the result is written (here, or by the trap), and after a success, after-stop does nothing.
: >"$tmp/sc.log"
after_stop signal killed KILL >/dev/null || fail "after-stop failed on a recorded failure"
after_stop success exited 0 >/dev/null || fail "after-stop failed on a success"
[ ! -s "$tmp/sc.log" ] || fail "after-stop acted on a run its trap had already recorded: $(cat "$tmp/sc.log")"
echo "ok: a SIGKILL before the split: after-stop starts the portal, resumes the watchdog and records the failure"

# 5b. The split fails, then the VM reboots (the nightly restart): the hold comes back from the marker on /srv.
request 7412 >/dev/null
if out=$(FAKE_SPLIT_FAIL=1 run_h4 run-request); then fail "expected a failed split to fail: $out"; fi
[ -e "$h4run/portal.hold" ] || fail "the portal is not held after a failed split"
[ -e "$mark" ] || fail "a failed split left no mid-split marker on /srv"
jq -e '.action == "apply" and .by == "ben"' "$mark" >/dev/null || fail "the marker does not say what split: $(cat "$mark")"
rm -f "$h4run/portal.hold" "$h4run/watchdog.pause" # the reboot: /run is empty
if portal_condition; then fail "after a reboot the portal's ExecCondition lets it start on half-split data"; fi
[ -e "$h4run/portal.hold" ] || fail "the portal's ExecCondition did not put the hold back after the reboot"
run_h4 status | matches -F "portal HELD: a migration stopped mid-split" || fail "status does not say why the portal is held: $(run_h4 status)"
echo "ok: a reboot after a failed split keeps the portal held (the ExecCondition restores the hold from the marker)"

# 5c. A SIGKILL mid-split (the trap never ran, the result still says running): after-stop keeps the portal held.
jq '.state = "running" | del(.error)' "$res" >"$tmp/res.json" && cp "$tmp/res.json" "$res"
: >"$tmp/sc.log"
out=$(after_stop timeout killed KILL) || fail "after-stop failed: $out"
! matches -F "fff-portal.service" "$tmp/sc.log" || fail "after-stop started the portal on half-split data: $(cat "$tmp/sc.log")"
[ -e "$h4run/portal.hold" ] || fail "after-stop dropped the hold mid-split"
failed_with "the portal is HELD"
# A rollback clears both, and the portal may start again, after a reboot too.
run_h4 rollback --no-wait --by ben >/dev/null || fail "rollback request failed"
out=$(run_h4 run-request) || fail "rollback failed: $out"
portal_up "rollback after a reboot"
[ ! -e "$mark" ] || fail "a rollback left the mid-split marker"
portal_condition || fail "the portal's ExecCondition still refuses after a rollback"
echo "ok: a SIGKILL mid-split keeps the portal held, and a rollback clears the hold and the marker"
