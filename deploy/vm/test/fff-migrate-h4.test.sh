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
mkdir -p "$root/config" "$root/data" "$root/secrets" "$root/home/.claude/projects" "$root/app/current" "$tmp/bin"
printf '{"port":7410}\n' >"$root/config/config.json"
printf '{"entries":{}}\n' >"$root/data/vault.json"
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
  mkdir -p "\$cell/config" "\$cell/data"
  cp "\$hub/config/config.json" "\$cell/config/config.json"
  cp "\$hub/data/vault.json" "\$cell/data/vault.json"
fi
EOF
chmod +x "$tmp/bin/node"

legacy=$tmp/legacy-var-tmp-dryrun
run_dry() {
  FFF_TEST_NOROOT=1 FFF_LIB=$G FFF_CONF=$tmp/fff.conf FFF_VAULT_KEY=$tmp/vault.key \
    FFF_H4_LEGACY_SCRATCH=$legacy FFF_PATH_PREFIX=$tmp/bin \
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
