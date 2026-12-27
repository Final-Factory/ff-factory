#!/usr/bin/env bash
# `fffctl base-clone` (w11649) against a fixture /srv/fff and a bare repository for GitHub; no root and no VM: run by
# lint.sh. What is found and refused is server/baseCloneRemoval.test.ts's; this is the command around it: the arguments it
# takes, check -> save -> remove, the refresh and status with no clone on purpose, and the way back.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=$PWD/deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
matches() { grep "$@" >/dev/null; }
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=$tmp/gitconfig
git config --global user.email t@t
git config --global user.name t
git config --global init.defaultBranch develop
root=$tmp/srv/fff
mkdir -p "$root/data" "$root/home" "$root/projects/final-factory" "$root/app"
ln -s "$PWD" "$root/app/current"
git init -q --bare "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/work" 2>/dev/null
echo one >"$tmp/work/a"
git -C "$tmp/work" add a
git -C "$tmp/work" commit -q -m one
git -C "$tmp/work" push -q origin HEAD:develop
git clone -q "$tmp/origin.git" "$root/projects/final-factory/base"
cat >"$tmp/fff.conf" <<CONF
FFF_ROOT=$root
FFF_USER=$(id -un)
BASE_PATH=$root/base
BASE_REPO_URL=$tmp/origin.git
BASE_BRANCH=develop
systemctl() { :; }
install() { :; } # its owner and group are the server's
CONF
mkdir "$tmp/bin"
ln -s "$(command -v node)" "$tmp/bin/node" # lib.sh sets PATH to the system's folders
ctl() { FFF_PATH_PREFIX=$tmp/bin FFF_TEST_NOROOT=1 FFF_LIB=$G FFF_CONF=$tmp/fff.conf bash "$G/fffctl" "$@" 2>&1; }

out=$(ctl base-clone) || fail "base-clone: $out"
[ -d "$root/base/.git" ] || fail "base-clone made no clone: $out"
for bad in 'check x' 'check --by ben' 'remove' 'remove --plan' 'remove --plan 0123456789ab' 'remove --plan 0123456789ab --by kyle' 'remove --plan .. --by ben' 'save --by ben' 'restore' 'restore --by ben --plan 0123456789ab' 'delete' '/srv/fff/projects'; do
  # shellcheck disable=SC2086 # the words are the arguments
  if out=$(ctl base-clone $bad); then fail "base-clone $bad was taken: $out"; fi
  [ -d "$root/base/.git" ] || fail "base-clone $bad touched the clone"
done
echo mine >"$root/base/only-here"
if out=$(ctl base-clone check); then fail "check passed with an unsaved file: $out"; fi
plan=$(printf '%s\n' "$out" | sed -n 's/.*save --plan \([0-9a-f]*\) .*/\1/p')
[ -n "$plan" ] || fail "check gave no plan: $out"
if out=$(ctl base-clone remove --plan "$plan" --by lothsahn); then fail "remove ran with an unsaved file: $out"; fi
out=$(ctl base-clone save --plan "$plan" --by lothsahn) || fail "save: $out"
out=$(ctl base-clone check) || fail "check after the save: $out"
out=$(ctl base-clone remove --plan "$plan" --by lothsahn) || fail "remove: $out"
printf '%s' "$out" | matches '^freed: ' || fail "remove does not say what it freed: $out"
if [ ! -d "$root/base" ] || [ -n "$(ls -A "$root/base")" ]; then fail "the folder is not there and empty"; fi
[ -f "$root/projects/final-factory/base/a" ] || fail "Final Factory's clone was touched"
out=$(ctl base-clone restore --by lothsahn) || fail "restore: $out"
if [ ! -d "$root/base/.git" ] || [ -e "$root/data/base-clone-none.json" ]; then fail "restore did not bring the clone back: $out"; fi
echo "ok: fffctl base-clone: check, save, remove with check's plan and a name, restore; the folder stays"
