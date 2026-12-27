#!/usr/bin/env bash
# `fffctl migrate --leftovers` and `--remove-leftovers` (w11650) through fff-migrate, against a fixture /srv/fff; no root and no
# VM: run by lint.sh. What is compared and refused is server/migrateLeftovers.test.ts's.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
root=$(readlink -f "$tmp")/srv/fff
umask 077
mkdir -p "$root/app" "$root/data" "$root/projects/final-factory/data" "$root/migrate/stage/beast/data/uploads/s" "$root/migrate/before-cutover-1" "$tmp/bin"
ln -s "$PWD" "$root/app/current"
echo one >"$root/migrate/stage/beast/data/uploads/s/a.png"
echo keep >"$root/migrate/before-cutover-1/x"
printf 'FFF_ROOT=%s\nFFF_USER=fff-no-such-user\n' "$root" >"$tmp/fff.conf"
# No scope of systemd's: this runs without root.
# shellcheck disable=SC2016 # the stub expands them
printf '#!/usr/bin/env bash\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n' >"$tmp/bin/systemd-run"
chmod +x "$tmp/bin/systemd-run"
# lib.sh sets a PATH of its own.
ln -s "$(command -v node)" "$tmp/bin/node"
ctl() { FFF_PATH_PREFIX=$tmp/bin FFF_TEST_NOROOT=1 FFF_LIB=$G FFF_CONF=$tmp/fff.conf bash $G/fffctl migrate "$@" 2>&1; }
out=$(ctl --leftovers) || fail "--leftovers: $out"
grep -F 'uploads/s/a.png' <<<"$out" >/dev/null || fail "--leftovers does not name what is only there: $out"
seen=$(sed -n 's/^Seen: \([0-9a-f]*\), only here: 1\..*/\1/p' <<<"$out")
[ -n "$seen" ] || fail "--leftovers printed no ID: $out"
for bad in "--leftovers --remove --by ben --seen $seen --lose 1" '--leftovers x' '--remove-leftovers' "--remove-leftovers --by ben --seen $seen"; do
  # shellcheck disable=SC2086 # the words are the arguments
  if out=$(ctl $bad); then fail "'$bad' was not refused: $out"; fi
  [ -e "$root/migrate/stage/beast/data/uploads/s/a.png" ] || fail "'$bad' removed the stage"
done
out=$(ctl --remove-leftovers --by ben --seen "$seen" --lose 1) || fail "--remove-leftovers: $out"
[ ! -e "$root/migrate/stage" ] || fail "the stage is still there: $out"
[ "$(cat "$root/migrate/before-cutover-1/x")" = keep ] || fail "it touched what is beside the stage"
echo "ok: fffctl migrate --leftovers only reads; --remove-leftovers takes the stage alone, as it was seen"
