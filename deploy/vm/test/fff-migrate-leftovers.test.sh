#!/usr/bin/env bash
# `fffctl migrate --leftovers` and `--remove-leftovers` (w11650) through fffctl and fff-migrate: what server/migrateLeftovers.ts
# is started with. No root and no VM: run by lint.sh, on a machine without node_modules, so the release here is a stand-in that
# prints its arguments. The command itself, what it compares and refuses: server/migrateLeftovers.test.ts.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
root=$(readlink -f "$tmp")/srv/fff
app=$root/app/current
mkdir -p "$app/scripts" "$app/server" "$tmp/bin"
echo 'console.log("the move:", process.argv.slice(2).join(" "));' >"$app/scripts/fff-migrate.ts"
echo 'console.log("leftovers:", process.argv.slice(3).join(" "));' >"$app/server/migrateLeftovers.ts"
printf 'FFF_ROOT=%s\nFFF_USER=fff-no-such-user\n' "$root" >"$tmp/fff.conf"
# lib.sh sets a PATH of its own: node, and stand-ins for what needs root (a scope) or would wait on a busy machine (nice).
# shellcheck disable=SC2016 # the stand-ins expand them
{
  printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "$(command -v node)" >"$tmp/bin/node"
  printf '#!/usr/bin/env bash\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n' >"$tmp/bin/systemd-run"
  printf '#!/usr/bin/env bash\nshift 2\nexec "$@"\n' | tee "$tmp/bin/nice" >"$tmp/bin/ionice"
}
chmod +x "$tmp/bin/"*
ctl() { FFF_PATH_PREFIX=$tmp/bin FFF_TEST_NOROOT=1 FFF_LIB=$G FFF_CONF=$tmp/fff.conf bash $G/fffctl migrate "$@" 2>&1; }
# starts WANT ARG...: `fffctl migrate ARG...` prints exactly WANT.
starts() {
  local want=$1 out
  shift
  out=$(ctl "$@") || fail "migrate $*: $out"
  [ "$out" = "$want" ] || fail "migrate $*: started '$out', not '$want'"
}
id=0123456789abcdef
starts 'leftovers: ' --leftovers
starts 'leftovers: --all' --leftovers --all
starts "leftovers: --remove --by ben --seen $id --lose 1" --remove-leftovers --by ben --seen "$id" --lose 1
starts "leftovers: --remove --by ben --seen $id --archive 2" --remove-leftovers --by ben --seen "$id" --archive 2
# The check can never become the removal.
for bad in "--leftovers --remove --by ben --seen $id" '--leftovers x' '--leftovers --all --remove'; do
  # shellcheck disable=SC2086 # the words are the arguments
  if out=$(ctl $bad); then fail "'migrate $bad' was not refused: $out"; fi
  [[ $out != *leftovers:* ]] || fail "'migrate $bad' started it: $out"
done
# The move itself starts as before.
out=$(ctl --help) || fail "migrate --help: $out"
[[ $out == "the move: --root "*"/srv/fff --port "*" --help" ]] || fail "migrate --help started '$out'"
# A release older than w11650 says so.
rm "$app/server/migrateLeftovers.ts"
if out=$(ctl --leftovers); then fail "an older release was not refused: $out"; fi
[[ $out == *'older than w11650'* ]] || fail "an older release: $out"
echo "ok: fffctl migrate --leftovers starts only the comparison, --remove-leftovers the removal, the rest the move"
