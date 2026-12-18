#!/usr/bin/env bash
# The host side of the token vault (deploy/vm/host/vault.sh, w744): `sudo fff-vm vault-sync` and the installer's own sync
# are the same function and agree. Against a fake ssh into a fake VM vault, no root and no VM, run by lint.sh.
#   - a person with only claude-tokens/<name> (the pool), alone and beside claude-token, is added and never removed;
#   - the standalone `fff-vm vault-sync` and the function the installer calls (guest.sh) end in the same vault;
#   - an entry whose file exists is never removed, even when the file is not a token now; one whose file is gone is;
#   - a scan that finds no token file at all removes nothing unless --prune says so;
#   - install_host_scripts (lib.sh) puts the checkout's vault.sh, lib.sh, pathwatch.sh and fff-vm where the installed fff-vm
#     runs them, and install.sh calls it in every mode, --guest-only included (w744: it did not, and the installed older
#     vault.sh removed the entries the installer had just added);
#   - the entries named before w748 (host-<person>-claude[-<n>], host-<person>-github) are renamed to vault-<person>[-<n>] /
#     vault-<person>-github by the portal's put (its meters, owner and token stay), never removed while their file exists, kept
#     with a warning while the portal is too old to rename, and dropped when a changed file made a second entry;
#   - no token value reaches any output.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
ROOT=$PWD
H=$ROOT/deploy/vm/host
fail() { echo "FAIL: $*"; exit 1; }
ok() { echo "ok: $*"; }
matches() { grep "$@" >/dev/null; }
command -v sha256sum >/dev/null || fail "sha256sum is needed"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/etc/secrets/people" "$T/etc/ssh" "$T/vm/vault" "$T/state" "$T/run"
chmod 0700 "$T/etc" "$T/etc/secrets" "$T/etc/secrets/people"
export FAKE=$T/vm

# --- the fake VM: ssh runs the few commands vault.sh sends, over a vault folder with one file per entry (owner|sha256 of the value)
# shellcheck disable=SC2016 # the fake ssh below is written single-quoted on purpose: it reads its variables when it runs
cat >"$T/bin/ssh" <<'EOF'
#!/usr/bin/env bash
# fake ssh: drop the options up to user@host, the rest is the remote command line
while [ $# -gt 0 ]; do case "$1" in -i | -o) shift 2 ;; *@*) shift; break ;; *) shift ;; esac; done
cmd="$*"
V=$FAKE/vault
mkdir -p "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"
# an option of `vault put`: --NAME VALUE (a value in single quotes loses them)
opt() { sed -nE "s/.* --$1 ('[^']*'|[^ ]+).*/\1/p" <<<"$cmd" | tr -d "'"; }
case "$cmd" in
  'sudo fffctl vault list --names') ls "$V" ;;
  'sudo fffctl vault export --manifest')
    [ -z "${FAKE_NO_EXPORT:-}" ] || { echo "vault: unknown command export (list, add, rotate, grant, rename, remove, new-key, machine-credential)" >&2; exit 2; }
    for m in "$FAKE"/meta/*; do
      [ -f "$m" ] || continue
      n=$(basename "$m")
      [ -f "$V/$n" ] || continue
      IFS='|' read -r kind env owner share roles machines dis <"$m"
      v=$(tr -d '[:space:]' <"$FAKE/values/$n")
      fp=$(printf %s "$v" | sha256sum | cut -c1-12)
      l4=${v: -4}; [ "$kind" = antigravity ] && l4=${fp: -4}
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$kind" "${env:--}" "${owner:--}" "$share" "$roles" "$machines" "$fp" "$l4" "${dis:-0}"
    done
    # a line as a hostile VM could send it
    [ -z "${FAKE_MANIFEST_EXTRA:-}" ] || printf '%b\n' "$FAKE_MANIFEST_EXTRA" ;;
  'sudo fffctl vault export --deleted')
    [ -z "${FAKE_NO_EXPORT:-}" ] && [ -z "${FAKE_NO_DELETED:-}" ] || { echo "vault: unknown option '--deleted'" >&2; exit 2; }
    for d in "$FAKE"/deleted/*; do
      [ -f "$d" ] || continue
      cat "$d"
    done
    [ -z "${FAKE_DELETED_EXTRA:-}" ] || printf '%b\n' "$FAKE_DELETED_EXTRA" ;;
  'sudo fffctl vault export '*)
    [ -z "${FAKE_NO_EXPORT:-}" ] || exit 2
    name=${cmd##* }
    [ -f "$FAKE/values/$name" ] || exit 1
    # an entry the VM lists whose value it will not give (a portal error on that one entry)
    [ "$name" != "${FAKE_EXPORT_FAIL:-}" ] || exit 1
    echo "export $name" >>"$FAKE/calls"
    if [ -n "${FAKE_EXPORT_WRONG:-}" ]; then printf 'sk-ant-oat01-%s\n' "$(head -c 96 /dev/urandom | base64 -w0 | tr -dc 'A-Za-z0-9' | head -c 44)"; else cat "$FAKE/values/$name"; fi ;;
  'sudo fffctl vault put '*)
    name=$(sed -E 's/.*--name ([^ ]+).*/\1/' <<<"$cmd")
    owner=$(sed -E 's/.*--owner ([^ ]+).*/\1/' <<<"$cmd")
    val=$(cat)
    new=$(printf '%s\n' "$val" | sha256sum | cut -d' ' -f1)
    want="$owner|$new"
    # the portal's rename (w748): no entry of this name, a host-… one holding this very token: it takes the new name
    if [ ! -f "$V/$name" ] && [ "${name#vault-}" != "$name" ]; then
      for old in "$V"/host-*; do
        [ -f "$old" ] || continue
        if [ "$(cut -d'|' -f2 "$old")" = "$new" ] && [ -z "${FAKE_OLD_PORTAL:-}" ]; then mv "$old" "$V/$name"; echo "renamed: $name (was $(basename "$old"))"; echo "renamed $name" >>"$FAKE/calls"; exit 0; fi
        if [ "$(cut -d'|' -f2 "$old")" = "$new" ]; then echo "vault: that value is already in the vault as $(basename "$old")" >&2; exit 1; fi
      done
    fi
    was_dis=0
    if [ -f "$FAKE/meta/$name" ]; then
      was_dis=$(awk -F'|' '{print ($7 == "" ? 0 : $7)}' "$FAKE/meta/$name")
    fi
    dis=$was_dis
    case "$cmd" in *" --disable"*) dis=1 ;; *" --enable"*) dis=0 ;; esac
    rm -f "$FAKE/deleted/$name"
    printf '%s\n' "$val" >"$FAKE/values/$name"
    printf '%s|%s|%s|%s|%s|%s|%s\n' "$(opt kind)" "$(opt env)" "$(opt owner)" "$(opt share)" "$(opt roles)" "$(opt machines)" "$dis" >"$FAKE/meta/$name"
    if [ -f "$V/$name" ]; then
      if [ "$(cat "$V/$name")" = "$want" ] && [ "$dis" = "$was_dis" ]; then echo "unchanged: $name"; else echo "$want" >"$V/$name"; echo "rotated: $name"; fi
    else
      echo "$want" >"$V/$name"
      echo "added: $name"
    fi
    echo "put $name" >>"$FAKE/calls" ;;
  'sudo fffctl vault remove '*)
    name=${cmd##* }
    # a remove the VM's portal refuses (w8145)
    [ "$name" != "${FAKE_REMOVE_FAIL:-}" ] || { echo "vault: could not remove $name (fake)" >&2; exit 1; }
    if [ -f "$FAKE/meta/$name" ] && [ -f "$FAKE/values/$name" ]; then
      IFS='|' read -r rkind _renv rowner _rshare _rroles _rmachines _rdis <"$FAKE/meta/$name"
      rfp=$(tr -d '[:space:]' <"$FAKE/values/$name" | sha256sum | cut -c1-12)
      printf '%s\t%s\t%s\t%s\t2026-12-18T08:00:00.000Z\n' "$name" "$rkind" "${rowner:--}" "$rfp" >"$FAKE/deleted/$name"
    fi
    rm -f "$V/$name" "$FAKE/values/$name" "$FAKE/meta/$name"; echo "removed $name" >>"$FAKE/calls"; echo "removed $name" ;;
  'sudo sha256sum /etc/fff/vault.key'*) echo "$(sha256sum <"$FAKE/vault.key" | cut -d' ' -f1)  /etc/fff/vault.key" ;;
  'sudo cat /etc/fff/vault.key') cat "$FAKE/vault.key" ;;
  *) echo "fake ssh: $cmd is not faked" >&2; exit 1 ;;
esac
EOF
chmod +x "$T/bin/ssh"
# shellcheck disable=SC2016 # a script written single-quoted: it reads its arguments when it runs
printf '#!/bin/sh\n[ "$1" = -u ] && echo 0 || exec /usr/bin/id "$@"\n' >"$T/bin/id"
chmod +x "$T/bin/id"
# fff-vm refuses to run as a non-root account; its conf only has to exist
printf 'VM_DISK_MODE=qcow2\n' >"$T/fff-vm.conf"
printf 'the key of the fake VM\n' >"$FAKE/vault.key"
cp "$FAKE/vault.key" "$T/etc/secrets/vault.key"
export PATH=$T/bin:$PATH
export VM_ADMIN_USER=fffadmin NET_VM_IP=10.213.41.10
export FFF_VM_LIB=$H FFF_VM_CONF=$T/fff-vm.conf FFF_VM_ETC=$T/etc FFF_VM_STATE=$T/state FFF_VM_RUN=$T/run TMPDIR=$T
# the key vssh names; the fake ssh never reads it, but vault_pull looks for it
touch "$T/etc/ssh/id_ed25519"

rnd() { local s; s=$(head -c 96 /dev/urandom | base64 -w0 | tr -dc 'A-Za-z0-9'); printf '%s' "${s:0:$1}"; }
tok() { printf 'sk-ant-oat01-%s' "$(rnd 44)"; }
put() { # PERSON RELATIVE-PATH VALUE
  mkdir -p "$T/etc/secrets/people/$1/$(dirname "$2")"
  printf '%s\n' "$3" >"$T/etc/secrets/people/$1/$2"
  chmod 0600 "$T/etc/secrets/people/$1/$2"
}
fresh() {
  rm -rf "$T/etc/secrets/people" "$T/etc/secrets/vault-extra" "$T/etc/secrets/vault-synced" "$T/etc/secrets/vault-disabled" "$T/etc/secrets/vault-tombstones" "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted" "$FAKE/calls"
  mkdir -p "$T/etc/secrets/people" "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"
  chmod 0700 "$T/etc/secrets/people"
  : >"$FAKE/calls"
}
# vm_add NAME KIND OWNER VALUE [ENV [SHARE [ROLES [MACHINES [DISABLED]]]]]: an entry made in the VM (fffctl vault add-claude, or by hand): the
# portal holds it, the host has no file for it
vm_add() {
  rm -f "$FAKE/deleted/$1"
  printf '%s|%s
' "$3" "$(printf '%s
' "$4" | sha256sum | cut -d' ' -f1)" >"$FAKE/vault/$1"
  printf '%s
' "$4" >"$FAKE/values/$1"
  printf '%s|%s|%s|%s|%s|%s|%s
' "$2" "${5:-}" "$3" "${6:-owner}" "${7:-workers,standing}" "${8:-*}" "${9:-0}" >"$FAKE/meta/$1"
}
# vm_remove NAME [AT]: simulate DELETE /api/vault/<name> in the VM (removes entry and records a tombstone)
vm_remove() {
  local name=$1 at=${2:-2026-12-18T07:53:00.000Z} rkind _renv rowner _rshare _rroles _rmachines _rdis rfp
  IFS='|' read -r rkind _renv rowner _rshare _rroles _rmachines _rdis <"$FAKE/meta/$name"
  rfp=$(tr -d '[:space:]' <"$FAKE/values/$name" | sha256sum | cut -c1-12)
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$rkind" "${rowner:--}" "$rfp" "$at" >"$FAKE/deleted/$name"
  rm -f "$FAKE/vault/$name" "$FAKE/values/$name" "$FAKE/meta/$name"
}
vm_disabled() { awk -F'|' '{print ($7 == "" ? 0 : $7)}' "$FAKE/meta/$1"; }
people_file() { echo "$T/etc/secrets/people/$1"; }
vm_value() { cat "$FAKE/values/$1"; }
# the host's nightly copy alone: fff-vm vault-pull
pull() { bash "$H/fff-vm" vault-pull 2>&1 || true; }
mode() { stat -c %a "$1"; }
# modeis FILE MODE: the file has that mode (checked where the file system keeps modes: Linux, as CI is; not NTFS under Git Bash)
touch "$T/modeprobe" && chmod 0600 "$T/modeprobe"
MODES=1
[ "$(mode "$T/modeprobe")" = 600 ] || MODES=0
modeis() { [ "$MODES" = 0 ] || [ "$(mode "$1")" = "$2" ]; }
names() { find "$FAKE/vault" -type f -printf '%f\n' | sort | paste -sd' ' -; }
calls() { grep -c "^$1" "$FAKE/calls" || true; }
# the standalone path: the installed command, as lothsahn runs it
standalone() { bash "$H/fff-vm" vault-sync "$@" 2>&1 || true; }
# the installer's path: guest.sh sources vault.sh from the checkout and calls vault_sync (a subshell, like a run of install.sh)
installer() {
  (
    # shellcheck source=../host/lib.sh
    . "$H/lib.sh"
    # shellcheck source=../host/vault.sh
    . "$H/vault.sh"
    DRY_RUN=0
    vault_sync 2>&1
  ) || true
}
secret=""
noleak() { local v; for v in "$@"; do if printf '%s' "$secret" | matches -F "${v:13:30}"; then fail "a token value reached the output"; fi; done; }

# ---------------------------------------------------------------- a person with only claude-tokens/ (lothsahn's host, 2026-10-09)
fresh
b1=$(tok); b2=$(tok); l1=$(tok)
put ben claude-tokens/1 "$b1"; put ben claude-tokens/2 "$b2"; put lothsahn claude-tokens/1 "$l1"
out=$(standalone); secret=$out; noleak "$b1" "$b2" "$l1"
[ "$(names)" = "vault-ben-1 vault-ben-2 vault-lothsahn-1" ] || fail "pool-only: the standalone sync made: $(names): $out"
printf '%s' "$out" | matches -F 'added vault-ben-1' || fail "pool-only: no 'added': $out"
if printf '%s' "$out" | matches 'removed'; then fail "pool-only: the standalone sync removed something: $out"; fi
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1 vault-ben-2 vault-lothsahn-1" ] || fail "pool-only: a second sync changed the vault: $(names)"
printf '%s' "$out" | matches -F 'unchanged vault-ben-2' || fail "pool-only: a second sync was not a no-op: $out"
[ "$(calls removed)" = 0 ] || fail "pool-only: something was removed"
# the installer's function, from a fresh vault, ends in the same vault
set_a=$(names)
rm -rf "$FAKE/vault"; mkdir -p "$FAKE/vault"
out=$(installer); secret=$out; noleak "$b1" "$b2" "$l1"
[ "$(names)" = "$set_a" ] || fail "pool-only: the installer's sync made: $(names), the standalone: $set_a"
# and the standalone sync right after the installer's removes none of it: the exact sequence of the report
out=$(standalone); secret=$out
[ "$(names)" = "$set_a" ] || fail "pool-only: install.sh then fff-vm vault-sync left: $(names)"
ok "claude-tokens/<name> alone: the standalone sync and the installer's make the same three entries, and the sync after the installer removes none"

# ---------------------------------------------------------------- beside claude-token, and the owner of each entry
fresh
c=$(tok); c1=$(tok)
put ben claude-token "$c"; put ben claude-tokens/1 "$c1"; put ben claude-tokens/Second "$(tok)"
out=$(standalone); secret=$out; noleak "$c" "$c1"
[ "$(names)" = "vault-ben vault-ben-1 vault-ben-second" ] || fail "beside claude-token: $(names): $out"
for n in vault-ben vault-ben-1 vault-ben-second; do
  [ "$(cut -d'|' -f1 "$FAKE/vault/$n")" = ben ] || fail "$n is not ben's"
done
out=$(standalone)
[ "$(names)" = "vault-ben vault-ben-1 vault-ben-second" ] && [ "$(calls removed)" = 0 ] || fail "beside claude-token: a second sync changed the vault"
ok "claude-tokens/<name> beside claude-token: all in as the person's, a name in upper case read as lower, none removed on the next sync"

# ---------------------------------------------------------------- never remove an entry whose file exists; remove one whose file is gone
fresh
a=$(tok); b=$(tok)
put ben claude-token "$a"; put ben claude-tokens/2 "$b"; put sam github-token "github_pat_$(rnd 40)"
standalone >/dev/null
echo "x|y" >"$FAKE/vault/max-discord"            # not a vault-*/host-* entry: never touched
put sam claude-tokens/gone "$(tok)"           # a pool file that is deleted below: its entry goes with it
standalone >/dev/null
[ -f "$FAKE/vault/vault-sam-gone" ] || fail "setup: the entry of the file to delete is not in the vault"
rm -f "$T/etc/secrets/people/sam/claude-tokens/gone"
out=$(standalone); secret=$out
[ -f "$FAKE/vault/vault-sam-gone" ] && fail "an entry whose file was removed stayed: $out"
[ -e "$T/etc/secrets/people/sam/claude-tokens/gone" ] && fail "the pull copied a removed file back from the VM: $out"
printf '%s' "$out" | matches -F 'removed vault-sam-gone' || fail "the removal is not logged: $out"
printf '%s' "$out" | matches -F 'not copied: vault-sam-gone' || fail "the pull does not say it left the removed file's entry out: $out"
[ -f "$FAKE/vault/max-discord" ] || fail "an entry that is not vault-*/host-* was removed"
[ -f "$FAKE/vault/vault-ben-2" ] && [ -f "$FAKE/vault/vault-ben" ] && [ -f "$FAKE/vault/vault-sam-github" ] || fail "an entry whose file exists was removed: $(names)"
# its file turns into garbage (a bad paste): the entry stays, the warning says why, the exit is 1
printf '%s\n' 'not a token at all' >"$T/etc/secrets/people/ben/claude-tokens/2"
out=$(standalone); secret=$out
[ -f "$FAKE/vault/vault-ben-2" ] || fail "a file that is not a token now got its entry removed: $out"
printf '%s' "$out" | matches 'is not one' || fail "no warning for the bad file: $out"
if printf '%s' "$out" | matches 'not at all'; then fail "the bad content was printed"; fi
# the file is deleted: now the entry goes
rm -f "$T/etc/secrets/people/ben/claude-tokens/2"
standalone >/dev/null
[ -f "$FAKE/vault/vault-ben-2" ] && fail "an entry whose file is gone stayed"
[ -f "$FAKE/vault/vault-ben" ] || fail "the other entry of the person went too"
ok "an entry whose file exists is never removed (a bad paste included); one whose file is gone is; others' entries are left"

# ---------------------------------------------------------------- a scan that finds nothing removes nothing, unless --prune
fresh
put ben claude-tokens/1 "$(tok)"; put lothsahn claude-token "$(tok)"
standalone >/dev/null
[ "$(names)" = "vault-ben-1 vault-lothsahn" ] || fail "setup: $(names)"
rm -rf "$T/etc/secrets/people" && mkdir -p "$T/etc/secrets/people" && chmod 0700 "$T/etc/secrets/people"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1 vault-lothsahn" ] || fail "a scan that found no file removed entries: $(names): $out"
printf '%s' "$out" | matches 'found no token file' || fail "no warning that nothing was removed: $out"
printf '%s' "$out" | matches -F 'sudo fff-vm vault-sync --prune' || fail "the warning does not name --prune: $out"
out=$(standalone --prune)
[ -z "$(names)" ] || fail "--prune did not remove them: $(names)"
out=$(standalone --nope); printf '%s' "$out" | matches 'unknown option --nope' || fail "an unknown option is not refused: $out"
ok "no token file found at all: nothing removed and --prune named; --prune removes them"

# ---------------------------------------------------------------- w748: the old names carry over to the new ones
# an entry as the sync made it before w748: its owner and the hash of the token file
old_entry() { # NAME PERSON RELATIVE-PATH
  printf '%s|%s
' "$2" "$(sha256sum <"$T/etc/secrets/people/$2/$3" | cut -d' ' -f1)" >"$FAKE/vault/$1"
}
fresh
b1=$(tok); b2=$(tok); l1=$(tok); bs=$(tok)
put ben claude-tokens/1 "$b1"; put ben claude-tokens/2 "$b2"; put lothsahn claude-tokens/1 "$l1"
put ben claude-token "$bs"; put ben github-token "github_pat_$(rnd 40)"
old_entry host-ben-claude-1 ben claude-tokens/1; old_entry host-ben-claude-2 ben claude-tokens/2; old_entry host-lothsahn-claude-1 lothsahn claude-tokens/1
old_entry host-ben-claude ben claude-token; old_entry host-ben-github ben github-token
before=$(cat "$FAKE"/vault/host-* | sort | paste -sd' ' -)
out=$(standalone); secret=$out; noleak "$b1" "$b2" "$l1" "$bs"
[ "$(names)" = "vault-ben vault-ben-1 vault-ben-2 vault-ben-github vault-lothsahn-1" ] || fail "rename: the vault holds: $(names): $out"
[ "$(cat "$FAKE"/vault/vault-* | sort | paste -sd' ' -)" = "$before" ] || fail "rename: an entry's owner or token changed"
printf '%s' "$out" | matches -F 'renamed vault-ben-1' || fail "rename: not logged: $out"
[ "$(calls removed)" = 0 ] && [ "$(calls renamed)" = 5 ] || fail "rename: removed $(calls removed), renamed $(calls renamed) (five entries rename, none is removed)"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben vault-ben-1 vault-ben-2 vault-ben-github vault-lothsahn-1" ] && [ "$(calls removed)" = 0 ] || fail "rename: the second sync changed the vault: $(names)"
printf '%s' "$out" | matches -F 'unchanged vault-ben-2' || fail "rename: a second sync was not a no-op: $out"
# the installer's sync from the old names ends in the same vault
for n in 1 2; do old_entry "host-ben-claude-$n" ben "claude-tokens/$n"; rm -f "$FAKE/vault/vault-ben-$n"; done
out=$(installer); secret=$out
[ "$(names)" = "vault-ben vault-ben-1 vault-ben-2 vault-ben-github vault-lothsahn-1" ] || fail "rename: the installer's sync left: $(names): $out"
ok "host-<person>-claude[-<n>] and host-<person>-github are renamed to vault-<person>[-<n>] and vault-<person>-github, owner and token unchanged, none removed"

# a portal too old to rename: the old entries stay, with a warning, and nothing is added beside them
fresh
b1=$(tok); put ben claude-tokens/1 "$b1"; old_entry host-ben-claude-1 ben claude-tokens/1
out=$(FAKE_OLD_PORTAL=1 standalone); secret=$out; noleak "$b1"
[ "$(names)" = "host-ben-claude-1" ] || fail "old portal: the vault holds: $(names): $out"
printf '%s' "$out" | matches 'host-ben-claude-1 stays' || fail "old portal: no warning that the old entry stays: $out"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1" ] || fail "old portal: after the portal update the sync left: $(names): $out"
ok "a portal that cannot rename yet keeps the old entries and says so; the next sync renames them"

# the file changed since: the old entry holds the old token, so the new entry is made and the old one goes
fresh
put ben claude-tokens/1 "$(tok)"; old_entry host-ben-claude-1 ben claude-tokens/1
put ben claude-tokens/1 "$(tok)"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1" ] || fail "changed file: the vault holds: $(names): $out"
printf '%s' "$out" | matches -F 'removed host-ben-claude-1 (its file now feeds vault-ben-1)' || fail "changed file: the old entry's removal is not logged: $out"
ok "an old entry left beside its new one (the file holds another token now) is removed"

# two files that make one entry name: the first wins, the second is said
fresh
put ben github-token "github_pat_$(rnd 40)"; put ben claude-tokens/github "$(tok)"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-github" ] || fail "name clash: the vault holds: $(names): $out"
printf '%s' "$out" | matches 'would make the entry vault-ben-github' || fail "name clash: no warning: $out"
ok "two files that would make one entry: the first wins and the other is said"

# ---------------------------------------------------------------- w749: entries made in the VM are copied to the host, and a sync keeps them
# An add in the VM (fffctl vault add-claude ben, fffctl vault add-claude sam 7), then the nightly copy.
fresh
b1=$(tok); b2=$(tok); s7=$(tok)
put ben claude-tokens/1 "$b1"
standalone >/dev/null
vm_add vault-ben-2 claude ben "$b2"
vm_add vault-sam-7 claude sam "$s7"
out=$(pull); secret=$out; noleak "$b2" "$s7"
[ -f "$(people_file ben/claude-tokens/2)" ] && [ -f "$(people_file sam/claude-tokens/7)" ] || fail "nightly copy: the files are not there: $(find "$T/etc/secrets/people" -type f | sort | paste -sd' ' -): $out"
[ "$(cat "$(people_file ben/claude-tokens/2)")" = "$b2" ] && [ "$(cat "$(people_file sam/claude-tokens/7)")" = "$s7" ] || fail "nightly copy: a file does not hold the VM's token"
modeis "$(people_file ben/claude-tokens/2)" 600 || fail "nightly copy: ben's token file is not 0600"
modeis "$(people_file sam/claude-tokens/7)" 600 || fail "nightly copy: sam's token file is not 0600"
for d in "$T/etc/secrets" "$T/etc/secrets/people" "$(people_file sam)" "$(people_file sam/claude-tokens)" "$(people_file ben/claude-tokens)"; do modeis "$d" 700 || fail "nightly copy: $d is $(mode "$d"), not 0700"; done
printf '%s' "$out" | matches -F "copied vault-ben-2 (…${b2: -4}, " || fail "nightly copy: no log line with the entry's name and last four characters: $out"
printf '%s' "$out" | matches -F "copied vault-sam-7 (…${s7: -4}, " || fail "nightly copy: no log line for sam's: $out"
printf '%s' "$out" | matches '1 already here' || fail "nightly copy: the summary does not count the entry the host already had: $out"
[ "$(calls export)" = 2 ] || fail "nightly copy: $(calls export) values left the VM, not 2 (the one the host had stays)"
out=$(pull); secret=$out; noleak "$b1" "$b2" "$s7"
[ "$(calls export)" = 2 ] || fail "nightly copy: a second run fetched a value again"
printf '%s' "$out" | matches '0 copied, 3 already here' || fail "nightly copy: a second run copied again: $out"
ok "an entry added in the VM is copied to people/<id>/claude-tokens/<n> (0600 in 0700 folders), with a log of its name and last four characters, once"

# ... and the sync after it keeps the entry, and so does a sync that comes before any copy
out=$(standalone); secret=$out; noleak "$b1" "$b2" "$s7"
[ "$(names)" = "vault-ben-1 vault-ben-2 vault-sam-7" ] && [ "$(calls removed)" = 0 ] || fail "sync after the copy: $(names), removed $(calls removed): $out"
[ "$(vm_value vault-ben-2)" = "$b2" ] || fail "sync after the copy: the entry's token changed"
fresh
b1=$(tok); b2=$(tok)
put ben claude-tokens/1 "$b1"
standalone >/dev/null
vm_add vault-ben-2 claude ben "$b2"
out=$(standalone); secret=$out; noleak "$b1" "$b2"
[ "$(names)" = "vault-ben-1 vault-ben-2" ] && [ "$(calls removed)" = 0 ] || fail "sync with no copy before it: $(names), removed $(calls removed): $out"
[ -f "$(people_file ben/claude-tokens/2)" ] || fail "sync with no copy before it: the sync did not copy first"
ok "a vault-sync keeps an entry that only the VM has (it copies it first), before or after the nightly copy"

# a VM whose portal cannot export yet: the sync removes nothing, the entry stays, the copy says why
fresh
b2=$(tok)
put ben claude-tokens/1 "$(tok)"
standalone >/dev/null
vm_add vault-ben-2 claude ben "$b2"
out=$(FAKE_NO_EXPORT=1 standalone); secret=$out; noleak "$b2"
[ -f "$FAKE/vault/vault-ben-2" ] && [ "$(calls removed)" = 0 ] || fail "old portal: the VM-only entry was removed: $out"
printf '%s' "$out" | matches 'nothing was removed' || fail "old portal: no warning that nothing was removed: $out"
printf '%s' "$out" | matches -F "fffctl update" || fail "old portal: no hint to update the portal: $out"
[ ! -f "$(people_file ben/claude-tokens/2)" ] || fail "old portal: something was copied"
ok "a portal that cannot export yet: the VM-only entry is not copied, and the sync removes nothing"

# a value that does not arrive as listed is not kept
fresh
b2=$(tok)
vm_add vault-ben-2 claude ben "$b2"
out=$(FAKE_EXPORT_WRONG=1 pull); secret=$out; noleak "$b2"
[ ! -e "$(people_file ben/claude-tokens/2)" ] || fail "a value that differs from its fingerprint was kept"
printf '%s' "$out" | matches 'did not arrive as listed' || fail "no warning for a value that differs from its fingerprint: $out"
[ -z "$(find "$T/etc/secrets" -name '.pull.*')" ] || fail "a temporary copy was left behind"
ok "a value that does not match the fingerprint the VM listed is dropped, with nothing left behind"

# ---------------------------------------------------------------- w749: the conflict rule, the host file wins
fresh
h=$(tok); m=$(tok)
put ben claude-tokens/2 "$h"
vm_add vault-ben-2 claude ben "$m"            # the VM holds another token under the same name
out=$(pull); secret=$out; noleak "$h" "$m"
[ "$(cat "$(people_file ben/claude-tokens/2)")" = "$h" ] || fail "conflict: the host file was changed by the copy"
printf '%s' "$out" | matches -F "conflict on vault-ben-2: the VM holds …${m: -4}" || fail "conflict: not logged with the VM's last four characters: $out"
printf '%s' "$out" | matches -F "the host file holds …${h: -4}" || fail "conflict: not logged with the host file's last four characters: $out"
printf '%s' "$out" | matches 'host file wins' || fail "conflict: the rule is not said: $out"
[ "$(calls export)" = 0 ] || fail "conflict: a value left the VM although the host file wins"
# the alert the nightly sends carries names and last four characters only
# shellcheck source=../host/lib.sh
# shellcheck disable=SC2030,SC2031 # a subshell on purpose: it sources the scripts and keeps nothing
news=$( . "$H/lib.sh"; . "$H/vault.sh"; DRY_RUN=0; vault_pull >/dev/null 2>&1; printf '%s' "$VAULT_PULL_NEWS" )
secret=$news; noleak "$h" "$m"
printf '%s' "$news" | matches -F "vault-ben-2 differs between the VM (…${m: -4}) and the host file (…${h: -4})" || fail "conflict: the alert text: $news"
out=$(standalone); secret=$out; noleak "$h" "$m"
[ "$(vm_value vault-ben-2)" = "$h" ] || fail "conflict: the sync did not rotate the VM entry to the host file"
printf '%s' "$out" | matches -F 'rotated vault-ben-2' || fail "conflict: the rotation is not logged: $out"
[ "$(cat "$(people_file ben/claude-tokens/2)")" = "$h" ] || fail "conflict: the host file changed"
ok "same name, two values: the host file wins and is never changed, the VM entry is rotated to it by the sync, the conflict is logged with last four characters and nothing else"

# ---------------------------------------------------------------- w749: removing for good
# deleting the file here: the entry goes at the next sync and is not copied back by the copy in front of it
fresh
b1=$(tok); b2=$(tok)
put ben claude-tokens/1 "$b1"; put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm -f "$(people_file ben/claude-tokens/2)"
out=$(pull); secret=$out
[ ! -e "$(people_file ben/claude-tokens/2)" ] || fail "removal: the nightly copy brought a deleted file back: $out"
out=$(standalone)
[ "$(names)" = "vault-ben-1" ] || fail "removal: after deleting the file and a sync the vault holds $(names): $out"
vm_add vault-ben-2 claude ben "$b2"                  # the same name added again in the VM later is a new entry: copied
out=$(pull)
[ -f "$(people_file ben/claude-tokens/2)" ] || fail "removal: an entry added again under a removed name was not copied: $out"
# removing in the VM only: the host file stays, the next sync adds the entry again (that is what the host file is for)
rm -f "$FAKE/vault/vault-ben-2" "$FAKE/values/vault-ben-2" "$FAKE/meta/vault-ben-2"
standalone >/dev/null
[ -f "$FAKE/vault/vault-ben-2" ] || fail "removal in the VM only: the next sync did not put the entry back from the host file"
ok "removing for good = delete the host file, then vault-sync: the entry goes and is not copied back; removed in the VM alone, the host file brings it back"

# ---------------------------------------------------------------- w749: GitHub tokens and the other kinds
fresh
gh=github_pat_$(rnd 40); classic=ghp_$(rnd 36); disc=$(rnd 60)
vm_add vault-ben-github github ben "$gh"
vm_add vault-sam-github github sam "$classic"
vm_add max-discord env "" "$disc" FFDISCORD_APP_TOKEN anyone workers lothdesktop
out=$(pull); secret=$out; noleak "$gh" "$classic" "$disc"
[ "$(cat "$(people_file ben/github-token)")" = "$gh" ] || fail "github: a fine-grained token did not go to people/ben/github-token"
modeis "$(people_file ben/github-token)" 600 || fail "github: github-token is not 0600"
[ ! -e "$(people_file sam/github-token)" ] || fail "github: a classic token went to github-token, which the sync refuses"
X=$T/etc/secrets/vault-extra
[ "$(cat "$(people_file sam/extras/vault-sam-github/value)")" = "$classic" ] || fail "github: the classic token was not kept under people/sam/extras/"
[ ! -e "$X/vault-sam-github" ] || fail "github: owned classic token should not be in vault-extra"
[ "$(cat "$X/max-discord/value")" = "$disc" ] || fail "extras: the value is not the VM's"
modeis "$X/max-discord/value" 600 || fail "extras: value is not 0600"
modeis "$X/max-discord" 700 || fail "extras: the entry folder is not 0700"
modeis "$X" 700 || fail "extras: vault-extra is not 0700"
[ "$(cat "$X/max-discord/meta")" = "$(printf 'kind=env\nenv=FFDISCORD_APP_TOKEN\nowner=-\nshare=anyone\nroles=workers\nmachines=lothdesktop\ndisabled=0')" ] || fail "extras: meta: $(cat "$X/max-discord/meta")"
printf '%s' "$out" | matches -F 'copied max-discord (…' || fail "extras: not logged: $out"
# the VM's own entry changes: the copy follows it (an extra has no other editor), the old one is kept as value.prev
disc2=$(rnd 60)
vm_add max-discord env "" "$disc2" FFDISCORD_APP_TOKEN anyone workers lothdesktop
out=$(pull); secret=$out; noleak "$disc2"
[ "$(cat "$X/max-discord/value")" = "$disc2" ] && [ "$(cat "$X/max-discord/value.prev")" = "$disc" ] || fail "extras: a changed value did not replace the copy and keep the old one"
printf '%s' "$out" | matches 'updated the copy of max-discord' || fail "extras: the update is not logged: $out"
# a sync never removes an extra (even one named vault-…), and a rebuilt VM gets them back, with their grants
vm_add vault-weird claude "" "$(tok)" "" anyone workers '*'
pull >/dev/null
out=$(standalone); secret=$out
[ -f "$FAKE/vault/max-discord" ] && [ -f "$FAKE/vault/vault-weird" ] && [ "$(calls removed)" = 0 ] || fail "extras: a sync removed an entry kept as an extra: $(names)"
rm -rf "$FAKE/vault" "$FAKE/values" "$FAKE/meta"; mkdir -p "$FAKE/vault"      # the VM is rebuilt: its vault is empty
out=$(standalone); secret=$out; noleak "$gh" "$classic" "$disc2"
[ "$(names)" = "max-discord vault-ben-github vault-sam-github vault-weird" ] || fail "rebuild: the vault holds $(names): $out"
[ "$(vm_value max-discord)" = "$disc2" ] && [ "$(cat "$FAKE/meta/max-discord")" = "env|FFDISCORD_APP_TOKEN||anyone|workers|lothdesktop|0" ] || fail "rebuild: max-discord came back as: $(cat "$FAKE/meta/max-discord")"
printf '%s' "$out" | matches -F 'restored max-discord' || fail "rebuild: not logged: $out"
# an extra the VM has is never changed from here
echo "kept" >"$FAKE/values/max-discord"
standalone >/dev/null
[ "$(cat "$FAKE/values/max-discord")" = kept ] || fail "an extra in the VM was overwritten by the restore"
ok "GitHub tokens go to github-token (classic ones are kept as extras), other kinds to vault-extra/<name>/{value,meta}; the copy follows the VM's changes, a sync keeps them, a rebuilt VM gets them back"

# ---------------------------------------------------------------- w749: the VM is the less trusted side of the copy
fresh
good=$(tok)
vm_add vault-ben-1 claude ben "$good"
fp12=$(printf %s "$good" | sha256sum | cut -c1-12)
evil=$(printf 'vault-../../x\tclaude\t-\tben\towner\tworkers\t*\t%s\tabcd\t0\n' "$fp12")
evil+=$(printf '\nvault-ben-2\tclaude\t-\t../../etc\towner\tworkers\t*\t%s\tabcd\t0' "$fp12")
evil+=$(printf '\nvault-ben-3\tclaude\t-\tben\towner\tworkers; touch /tmp/pwned\t*\t%s\tabcd\t0' "$fp12")
evil+=$(printf '\nvault-ben-4\tclaude\t-\tben\towner\tworkers\t*; id\t%s\tabcd\t0' "$fp12")
evil+=$(printf '\nvault-ben-5\tclaude\t-\tben\towner\treleases;id\t*\t%s\tabcd\t0' "$fp12")
evil+=$(printf '\nvault-ben-6\tgemini\t-\tben\towner\tworkers\t../x\t%s\tabcd\t0' "$fp12")
out=$(FAKE_MANIFEST_EXTRA=$evil pull); secret=$out; noleak "$good"
[ "$(find "$T/etc/secrets" -type f | sort | sed "s|$T/etc/secrets/||" | paste -sd' ' -)" = "people/ben/claude-tokens/1 vault.key" ] || fail "hostile manifest: files exist that should not: $(find "$T/etc/secrets" -type f | sort | paste -sd' ' -)"
[ ! -e "$T/etc/secrets/x" ] && [ ! -e /tmp/pwned ] || fail "hostile manifest: something outside the secrets folder was written"
[ "$(printf '%s' "$out" | grep -c 'is not shaped like a vault entry')" = 6 ] || fail "hostile manifest: the six bad lines are not each said: $out"
printf '%s' "$out" | matches -F 'skipped (vault-ben-5: its roles field does not match)' || fail "hostile manifest: the field that failed is not named: $out"
printf '%s' "$out" | matches -F 'skipped (vault-ben-6: its machines field does not match)' || fail "hostile manifest: ../ in the machines is not refused by name: $out"
ok "a listing from the VM is checked before any of it becomes a path or a command: a path in a name or an owner, a command in the grants are skipped"

# ---------------------------------------------------------------- w8078: a Steam build-account entry (role releases) and a gemini key
# lothsahn's case on Loth2400, 2026-12-04: vault-ben-2's file was deleted on purpose, and the VM also holds lothsahn-steam (kind env,
# FFSTEAM_PASSWORD, role releases since w5551), which the host's shape check refused, so the copy "failed" and nothing was removed.
fresh
b1=$(tok); b2=$(tok); steam=$(rnd 24); gem="AIza$(rnd 35)"
put ben claude-tokens/1 "$b1"
put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm "$(people_file ben/claude-tokens/2)"
vm_add lothsahn-steam env lothsahn "$steam" FFSTEAM_PASSWORD anyone releases beast,lothdesktop
vm_add vault-ben-gemini gemini ben "$gem" "" owner workers,standing '*'
out=$(standalone); secret=$out; noleak "$b1" "$b2" "$steam" "$gem"
printf '%s' "$out" | matches 'not shaped like a vault entry' && fail "releases/gemini: still refused: $out"
[ "$(names)" = "lothsahn-steam vault-ben-1 vault-ben-gemini" ] || fail "releases/gemini: the vault holds $(names), not the steam and gemini entries without vault-ben-2: $out"
[ "$(cat "$X/lothsahn-steam/value")" = "$steam" ] && [ ! -e "$(people_file lothsahn/extras/lothsahn-steam)" ] || fail "releases: lothsahn-steam (build account) should stay in vault-extra"
[ "$(cat "$(people_file ben/extras/vault-ben-gemini/value)")" = "$gem" ] && [ ! -e "$X/vault-ben-gemini" ] || fail "gemini: personal vault-ben-gemini should go under people/ben/extras/"
[ "$(cat "$X/lothsahn-steam/meta")" = "$(printf 'kind=env\nenv=FFSTEAM_PASSWORD\nowner=lothsahn\nshare=anyone\nroles=releases\nmachines=beast,lothdesktop\ndisabled=0')" ] || fail "releases: meta: $(cat "$X/lothsahn-steam/meta")"
printf '%s' "$out" | matches -F 'removed vault-ben-2' || fail "releases/gemini: the deleted entry was not removed: $out"
# recovery: a rebuilt VM gets both back, the role and the kind kept
rm -f "$FAKE/vault/lothsahn-steam" "$FAKE/values/lothsahn-steam" "$FAKE/meta/lothsahn-steam" "$FAKE/vault/vault-ben-gemini" "$FAKE/values/vault-ben-gemini" "$FAKE/meta/vault-ben-gemini"
out=$(standalone); secret=$out; noleak "$b1" "$steam" "$gem"
[ "$(names)" = "lothsahn-steam vault-ben-1 vault-ben-gemini" ] || fail "rebuild: the vault holds $(names): $out"
[ "$(vm_value lothsahn-steam)" = "$steam" ] && [ "$(cat "$FAKE/meta/lothsahn-steam")" = "env|FFSTEAM_PASSWORD|lothsahn|anyone|releases|beast,lothdesktop|0" ] || fail "rebuild: lothsahn-steam came back as: $(cat "$FAKE/meta/lothsahn-steam")"
[ "$(vm_value vault-ben-gemini)" = "$gem" ] && [ "$(cut -d'|' -f1 "$FAKE/meta/vault-ben-gemini")" = gemini ] || fail "rebuild: vault-ben-gemini came back as: $(cat "$FAKE/meta/vault-ben-gemini")"
ok "an entry with role releases (the Steam build account) and a gemini key are copied as extras, do not block a deliberate removal, and come back into a rebuilt VM"

# One entry still malformed (w8097, enforcing w8078's warn-only rule): the field is named, and the entry deleted here on purpose is
# removed all the same; the VM-only one is copied and kept, and nothing else goes.
fresh
b1=$(tok); b2=$(tok); b3=$(tok)
put ben claude-tokens/1 "$b1"
put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm "$(people_file ben/claude-tokens/2)"
vm_add vault-ben-3 claude ben "$b3"
fp12=$(printf %s "$b3" | sha256sum | cut -c1-12)
bad=$(printf 'vault-ben-9\tclaude\t-\tben\towner\twizards\t*\t%s\tabcd\t0' "$fp12")
out=$(FAKE_MANIFEST_EXTRA=$bad standalone); secret=$out; noleak "$b1" "$b2" "$b3"
[ "$(calls removed)" = 1 ] && [ "$(names)" = "vault-ben-1 vault-ben-3" ] || fail "a skipped entry: the vault holds $(names), not vault-ben-1 and vault-ben-3: $out"
printf '%s' "$out" | matches -F 'skipped (vault-ben-9: its roles field does not match)' || fail "a skipped entry: the field is not named: $out"
printf '%s' "$out" | matches -F 'removed vault-ben-2 (its file is gone from' || fail "a skipped entry: the removal is not logged: $out"
printf '%s' "$out" | matches -F 'only entries deleted here on purpose were removed; kept: none' || fail "a skipped entry: no warning that only deletions went: $out"
printf '%s' "$out" | matches 'nothing was removed from the VM|warn-only' && fail "a skipped entry: the old blocking or warn-only line is still said: $out"
[ -f "$(people_file ben/claude-tokens/3)" ] || fail "a skipped entry: the VM-only entry was not copied"
ok "one entry still not shaped like an entry: its failing field named, the entry deleted here on purpose removed, nothing else"

# w8097 (the gap w8081's review of #1924 found): entries the VM's `vault list --names` does list, with no host file, that the copy
# skipped (a role the host does not know) or could not fetch. Only the copy's own "deleted here on purpose" list keeps them out of
# the removal: without it they look exactly like vault-ben-2.
fresh
b1=$(tok); b2=$(tok); b4=$(tok); b9=$(tok)
put ben claude-tokens/1 "$b1"
put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm "$(people_file ben/claude-tokens/2)"
vm_add vault-ben-9 claude ben "$b9" "" owner wizards
vm_add vault-ben-4 claude ben "$b4"
out=$(FAKE_EXPORT_FAIL=vault-ben-4 standalone); secret=$out; noleak "$b1" "$b2" "$b4" "$b9"
printf '%s' "$out" | matches -F 'skipped (vault-ben-9: its roles field does not match)' || fail "listed but skipped: the field is not named: $out"
printf '%s' "$out" | matches -F 'would not export vault-ben-4' || fail "listed but not fetched: not said: $out"
[ ! -e "$(people_file ben/claude-tokens/4)" ] && [ ! -e "$(people_file ben/claude-tokens/9)" ] || fail "listed but skipped or not fetched: copied anyway"
[ -f "$FAKE/vault/vault-ben-9" ] && [ -f "$FAKE/vault/vault-ben-4" ] || fail "listed but skipped or not fetched: removed from the VM: $out"
[ "$(calls removed)" = 1 ] && [ "$(names)" = "vault-ben-1 vault-ben-4 vault-ben-9" ] || fail "listed but skipped or not fetched: the vault holds $(names), not all but vault-ben-2: $out"
printf '%s' "$out" | matches -F 'only entries deleted here on purpose were removed; kept: vault-ben-4 vault-ben-9' || fail "listed but skipped or not fetched: the kept ones are not named: $out"
if grep -qxF vault-ben-2 "$T/etc/secrets/vault-synced" || ! grep -qxF vault-ben-1 "$T/etc/secrets/vault-synced"; then fail "the removed name is still in vault-synced (or the rest of it was lost): $(cat "$T/etc/secrets/vault-synced")"; fi
ok "an entry the VM lists that the copy skipped or could not fetch is never removed; only the one deleted here on purpose goes"
# The same name added in the VM again afterwards (a new token for ben's slot 2): copied here as new, never taken for a deletion.
b2b=$(tok)
vm_add vault-ben-2 claude ben "$b2b"
out=$(FAKE_EXPORT_FAIL=vault-ben-4 standalone); secret=$out; noleak "$b1" "$b2b" "$b4" "$b9"
[ "$(cat "$(people_file ben/claude-tokens/2)" 2>/dev/null)" = "$b2b" ] && [ -f "$FAKE/vault/vault-ben-2" ] || fail "re-added in the VM after the removal: not copied, or removed again: $out"
ok "a name removed that way and added in the VM again is copied here, not removed again"
# The list cannot be read at all: nothing is removed, whatever was deleted here.
rm "$(people_file ben/claude-tokens/2)"
out=$(FAKE_NO_EXPORT=1 standalone); secret=$out
[ "$(calls removed)" = 1 ] && [ -f "$FAKE/vault/vault-ben-2" ] || fail "an unreadable list: something was removed: $out"
printf '%s' "$out" | matches 'nothing was removed from the VM' || fail "an unreadable list: no warning that nothing was removed: $out"
ok "when the VM's list cannot be read at all, nothing is removed"
# A scan that finds no token file at all while the copy also failed: nothing is removed (w744); --prune removes only the entries
# the copy found deleted here on purpose, never the skipped or unfetched ones.
fresh
b1=$(tok); b4=$(tok); b9=$(tok)
put ben claude-tokens/1 "$b1"
standalone >/dev/null
rm -rf "$(people_file ben)"
vm_add vault-ben-9 claude ben "$b9" "" owner wizards
vm_add vault-ben-4 claude ben "$b4"
out=$(FAKE_EXPORT_FAIL=vault-ben-4 standalone); secret=$out; noleak "$b1" "$b4" "$b9"
[ "$(calls removed)" = 0 ] || fail "no token file and a failed copy: something was removed: $out"
printf '%s' "$out" | matches -F 'found no token file' || fail "no token file and a failed copy: not said: $out"
out=$(FAKE_EXPORT_FAIL=vault-ben-4 standalone --prune); secret=$out; noleak "$b1" "$b4" "$b9"
[ "$(names)" = "vault-ben-4 vault-ben-9" ] || fail "--prune with a failed copy: the vault holds $(names), not the skipped and unfetched ones alone: $out"
ok "no token file at all and a failed copy: nothing removed; --prune then removes only the entries deleted here on purpose"

# ---------------------------------------------------------------- w8145: a remove the VM refuses, and a vault-synced that cannot be rewritten
# A whole copy, a remove that fails: said, the exit is 1, the entry stays, and its name stays in vault-synced, so the next copy
# takes it for a deletion (not for an entry to copy back) and the next sync removes it.
fresh
b1=$(tok); b2=$(tok)
put ben claude-tokens/1 "$b1"
put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm "$(people_file ben/claude-tokens/2)"
rc=0; out=$(FAKE_REMOVE_FAIL=vault-ben-2 bash "$H/fff-vm" vault-sync 2>&1) || rc=$?; secret=$out; noleak "$b1" "$b2"
[ "$rc" != 0 ] || fail "a failed remove: the sync exited 0: $out"
printf '%s' "$out" | matches -F 'could not remove vault-ben-2 from the VM' || fail "a failed remove: not said: $out"
if ! { [ -f "$FAKE/vault/vault-ben-2" ] && grep -qxF vault-ben-2 "$T/etc/secrets/vault-synced"; }; then fail "a failed remove: the entry or its vault-synced line is gone: $(cat "$T/etc/secrets/vault-synced")"; fi
out=$(standalone); secret=$out; noleak "$b1" "$b2"
[ ! -e "$(people_file ben/claude-tokens/2)" ] && [ "$(names)" = vault-ben-1 ] || fail "after a failed remove: the next sync copied it back or left it: $(names): $out"
ok "a remove the VM refuses is said (exit 1), the entry kept, and the next sync removes it instead of copying it back"

# The same after a copy that skipped an entry: the failed one is named among the kept, and stays in vault-synced.
fresh
b1=$(tok); b2=$(tok); b9=$(tok)
put ben claude-tokens/1 "$b1"
put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm "$(people_file ben/claude-tokens/2)"
vm_add vault-ben-9 claude ben "$b9" "" owner wizards
out=$(FAKE_REMOVE_FAIL=vault-ben-2 standalone); secret=$out; noleak "$b1" "$b2" "$b9"
printf '%s' "$out" | matches -F 'could not remove vault-ben-2 from the VM' || fail "a failed remove after a skipped entry: not said: $out"
printf '%s' "$out" | matches -F 'kept: vault-ben-2 vault-ben-9' || fail "a failed remove after a skipped entry: not named among the kept: $out"
if ! { [ -f "$FAKE/vault/vault-ben-2" ] && grep -qxF vault-ben-2 "$T/etc/secrets/vault-synced"; }; then fail "a failed remove after a skipped entry: the entry or its vault-synced line is gone"; fi
out=$(standalone); secret=$out; noleak "$b1" "$b2" "$b9"
[ "$(names)" = "vault-ben-1 vault-ben-9" ] || fail "after a failed remove and a skipped entry: the next sync left $(names): $out"
ok "after a copy that skipped an entry, a refused remove is said and kept, and the next sync removes it"

# vault-synced cannot be rewritten (grep errors, exit 2): it is kept as it was, never emptied, and that is said.
real_grep=$(command -v grep)
cat >"$T/bin/grep" <<EOF
#!/usr/bin/env bash
# fails like a read error on the vault-synced rewrite only, when asked to
if [ -n "\${FAKE_GREP_FAIL:-}" ] && [ "\$1" = -vxF ]; then echo "grep: read error (fake)" >&2; exit 2; fi
exec "$real_grep" "\$@"
EOF
chmod +x "$T/bin/grep"
fresh
b1=$(tok); b2=$(tok); b9=$(tok)
put ben claude-tokens/1 "$b1"
put ben claude-tokens/2 "$b2"
standalone >/dev/null
rm "$(people_file ben/claude-tokens/2)"
vm_add vault-ben-9 claude ben "$b9" "" owner wizards
seen0=$(cat "$T/etc/secrets/vault-synced")
out=$(FAKE_GREP_FAIL=1 standalone); secret=$out; noleak "$b1" "$b2" "$b9"
rm -f "$T/bin/grep"
printf '%s' "$out" | matches -F 'vault-synced; it is kept as it was' || fail "a grep error: not said: $out"
[ "$(cat "$T/etc/secrets/vault-synced")" = "$seen0" ] && [ ! -e "$T/etc/secrets/vault-synced.tmp" ] || fail "a grep error: vault-synced changed or a .tmp was left: $(cat "$T/etc/secrets/vault-synced")"
printf '%s' "$out" | matches -F 'removed vault-ben-2' || fail "a grep error: the removal itself did not happen: $out"
ok "when vault-synced cannot be rewritten it is kept as it was (never emptied), and that is said"

# vault_restore_extras with an extra whose meta is not a vault entry's grants: that one is not put into the VM (said, by field),
# the host copy stays as it was, and a good extra beside it is still restored.
fresh
b1=$(tok); disc=$(rnd 40); junk=$(rnd 40)
put ben claude-tokens/1 "$b1"
mkdir -p "$X/max-discord" "$X/odd-extra"
printf '%s\n' "$disc" >"$X/max-discord/value"
printf 'kind=env\nenv=DISCORD_TOKEN\nowner=-\nshare=anyone\nroles=standing\nmachines=*\n' >"$X/max-discord/meta"
printf '%s\n' "$junk" >"$X/odd-extra/value"
printf 'kind=env\nenv=ODD\nowner=-\nshare=anyone\nroles=wizards; id\nmachines=*\n' >"$X/odd-extra/meta"
meta0=$(cat "$X/odd-extra/meta")
out=$(standalone); secret=$out; noleak "$b1" "$disc" "$junk"
[ "$(names)" = "max-discord vault-ben-1" ] || fail "malformed extra: the vault holds $(names): $out"
printf '%s' "$out" | matches -F "odd-extra/meta is not a vault entry's grants (roles); odd-extra not restored" || fail "malformed extra: not said by field: $out"
printf '%s' "$out" | matches -F 'restored max-discord' || fail "malformed extra: the good extra beside it was not restored: $out"
[ "$(cat "$X/odd-extra/value")" = "$junk" ] && [ "$(cat "$X/odd-extra/meta")" = "$meta0" ] || fail "malformed extra: the host copy was changed"
ok "an extra whose meta is not a vault entry's grants is not restored (the field said), its host copy is kept, and the others are restored"

# ---------------------------------------------------------------- w9697: Antigravity (Gemini) sign-ins in people/<id>/gemini-tokens/<slot> -> vault-<id>-<slot>
agy_bundle() {
  local tok_b64 scope_b64
  tok_b64=$(printf '{"refresh_token":"%s"}' "$1" | base64 | tr -d '\r\n')
  scope_b64=$(printf 'user' | base64 | tr -d '\r\n')
  printf '{"v":1,"files":{".gemini/antigravity-cli/antigravity-oauth-token":"%s",".config/antigravity/credential-user-scope":"%s"}}' "$tok_b64" "$scope_b64"
}
# Live-like layout: Ben's Claude pool (1, 3) + GitHub token + Gemini sign-in vault-ben-4 (kind antigravity, share anyone), lothsahn's Claude token.
fresh
b1=$(tok); b3=$(tok); l1=$(tok); gh="github_pat_$(rnd 40)"; asec1=$(rnd 36); asec2=$(rnd 36)
agy1=$(agy_bundle "$asec1"); agy2=$(agy_bundle "$asec2")
put ben claude-tokens/1 "$b1"; put ben claude-tokens/3 "$b3"; put ben github-token "$gh"; put lothsahn claude-tokens/1 "$l1"
standalone >/dev/null
vm_add vault-ben-4 antigravity ben "$agy1" "" anyone workers,standing '*'
out=$(pull); secret=$out; noleak "$b1" "$b3" "$l1" "$gh"
if printf '%s' "$out" | matches -F "$asec1"; then fail "gemini-tokens: a bundle secret reached the output"; fi
gf=$(people_file ben/gemini-tokens/4)
gm=${gf}.meta
[ -f "$gf" ] && [ -f "$gm" ] || fail "gemini-tokens: vault-ben-4 or its .meta was not copied to people/ben/gemini-tokens/4: $out"
[ "$(cat "$gf")" = "$agy1" ] || fail "gemini-tokens: host file does not hold the VM's bundle"
[ ! -e "$X/vault-ben-4" ] || fail "gemini-tokens: vault-ben-4 went to vault-extra instead of people/ben/gemini-tokens/4"
if ! { modeis "$gf" 600 && modeis "$gm" 600 && modeis "$(people_file ben/gemini-tokens)" 700; }; then fail "gemini-tokens: permissions are not 0600 in 0700 folder"; fi
[ "$(cat "$gm")" = "$(printf 'type=gemini\nkind=antigravity\nshare=anyone\nroles=workers,standing\nmachines=*')" ] || fail "gemini-tokens: unexpected .meta: $(cat "$gm")"
printf '%s' "$out" | matches -F "copied vault-ben-4 (…" || fail "gemini-tokens: copy not logged: $out"
# Second pull is a no-op; sync keeps vault-ben-4 with share=anyone and records it in vault-synced.
out=$(pull); secret=$out
printf '%s' "$out" | matches '0 copied, 5 already here' || fail "gemini-tokens: second pull copied again: $out"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1 vault-ben-3 vault-ben-4 vault-ben-github vault-lothsahn-1" ] && [ "$(calls removed)" = 0 ] || fail "gemini-tokens: sync changed the vault: $(names): $out"
[ "$(cat "$FAKE/meta/vault-ben-4")" = "antigravity||ben|anyone|workers,standing|*|0" ] || fail "gemini-tokens: sync changed vault-ben-4's grants: $(cat "$FAKE/meta/vault-ben-4")"
grep -qxF vault-ben-4 "$T/etc/secrets/vault-synced" || fail "gemini-tokens: vault-ben-4 not recorded in vault-synced"
ok "antigravity sign-ins copy to people/<id>/gemini-tokens/<slot> + <slot>.meta (type=gemini, 0600 in 0700) as vault-<id>-<slot> and sync unchanged"

# Collision guard: gemini-tokens/1 beside claude-tokens/1 refuses to collide with vault-ben-1 (Claude wins, Gemini skipped with warning).
put ben gemini-tokens/1 "$agy2"
out=$(standalone); secret=$out
printf '%s' "$out" | matches 'would make the entry vault-ben-1' || fail "gemini-tokens collision: no warning: $out"
[ "$(cut -d'|' -f1 "$FAKE/meta/vault-ben-1")" = claude ] || fail "gemini-tokens collision: overwrote Claude entry vault-ben-1"
rm -f "$(people_file ben/gemini-tokens/1)"
ok "gemini-tokens/<slot> never collides with claude-tokens/<slot> (first wins, duplicate skipped with warning)"

# VM OAuth refresh (agyAccounts rotates vault-ben-4 in the VM): pull updates host file, keeps .prev and .meta, no conflict alert, sync does not revert.
vm_add vault-ben-4 antigravity ben "$agy2" "" anyone workers,standing '*'
# shellcheck source=../host/lib.sh
# shellcheck disable=SC1091,SC2030,SC2031 # a subshell on purpose: it sources the scripts and keeps nothing
news=$( . "$H/lib.sh"; . "$H/vault.sh"; DRY_RUN=0; vault_pull >/dev/null 2>&1; printf '%s' "$VAULT_PULL_NEWS" )
[ -z "$news" ] || fail "gemini-tokens refresh: raised a conflict alert: $news"
[ "$(cat "$gf")" = "$agy2" ] && [ "$(cat "${gf}.prev")" = "$agy1" ] || fail "gemini-tokens refresh: host file not updated or .prev not kept"
[ "$(cat "$gm")" = "$(printf 'type=gemini\nkind=antigravity\nshare=anyone\nroles=workers,standing\nmachines=*')" ] || fail "gemini-tokens refresh: .meta changed"
out=$(standalone); secret=$out
if printf '%s' "$out" | matches -F "$asec2"; then fail "gemini-tokens refresh: secret leaked"; fi
[ "$(vm_value vault-ben-4)" = "$agy2" ] || fail "gemini-tokens refresh: sync reverted the refreshed VM bundle"
[ "$(names)" = "vault-ben-1 vault-ben-3 vault-ben-4 vault-ben-github vault-lothsahn-1" ] || fail "gemini-tokens refresh: .meta or .prev became a vault entry: $(names)"
ok "antigravity OAuth refresh in VM updates host file (keeping .prev and .meta) with no conflict alert, and sync never reverts it"

# Host-side .meta edit (share change) pushes to VM; bad bundle or bad .meta warns and never removes vault-ben-4.
printf 'type=gemini\nkind=antigravity\nshare=owner\nroles=workers,standing\nmachines=*\n' >"$gm"
out=$(standalone); secret=$out
[ "$(cat "$FAKE/meta/vault-ben-4")" = "antigravity||ben|owner|workers,standing|*|0" ] || fail "gemini-tokens: host .meta grant edit did not sync: $(cat "$FAKE/meta/vault-ben-4")"
printf 'type=gemini\nkind=antigravity\nshare=anyone\nroles=workers,standing\nmachines=*\n' >"$gm"
standalone >/dev/null
printf 'type=claude\nkind=antigravity\nshare=anyone\nroles=workers,standing\nmachines=*\n' >"$gm"
out=$(standalone); secret=$out
[ -f "$FAKE/vault/vault-ben-4" ] || fail "gemini-tokens: bad .meta removed vault-ben-4: $out"
printf '%s' "$out" | matches -F 'not a gemini-tokens entry'\''s metadata (type)' || fail "gemini-tokens: bad .meta not warned by field: $out"
printf 'type=gemini\nkind=antigravity\nshare=anyone\nroles=workers,standing\nmachines=*\n' >"$gm"
printf 'not-a-bundle\n' >"$gf"
out=$(standalone); secret=$out
[ -f "$FAKE/vault/vault-ben-4" ] || fail "gemini-tokens: bad bundle removed vault-ben-4: $out"
printf '%s\n' "$agy2" >"$gf"
standalone >/dev/null
ok "gemini-tokens .meta edits sync to VM; bad .meta or bad bundle warns and never removes the entry"

# Restore after VM rebuild: wipe VM vault completely, sync restores vault-ben-4 with exact bundle, name, owner, share=anyone.
rm -rf "$FAKE/vault" "$FAKE/values" "$FAKE/meta"; mkdir -p "$FAKE/vault"
out=$(standalone); secret=$out
if printf '%s' "$out" | matches -F "$asec2"; then fail "gemini-tokens rebuild: secret leaked"; fi
[ "$(names)" = "vault-ben-1 vault-ben-3 vault-ben-4 vault-ben-github vault-lothsahn-1" ] || fail "gemini-tokens rebuild: $(names): $out"
[ "$(vm_value vault-ben-4)" = "$agy2" ] && [ "$(cat "$FAKE/meta/vault-ben-4")" = "antigravity||ben|anyone|workers,standing|*|0" ] || fail "gemini-tokens rebuild: vault-ben-4 came back wrong: $(cat "$FAKE/meta/vault-ben-4")"
ok "rebuilt VM gets vault-ben-4 back from people/ben/gemini-tokens/4 with its exact bundle, name, owner and share=anyone"

# Removal rule: delete host bundle file (even leaving .meta behind) -> pull does not copy back, sync removes from VM; re-adding in VM copies again.
rm -f "$gf"
out=$(pull); secret=$out
[ ! -e "$gf" ] || fail "gemini-tokens removal: pull copied deleted file back: $out"
printf '%s' "$out" | matches -F 'not copied: vault-ben-4' || fail "gemini-tokens removal: pull did not log deletion: $out"
out=$(standalone); secret=$out
[ ! -f "$FAKE/vault/vault-ben-4" ] || fail "gemini-tokens removal: sync did not remove vault-ben-4: $out"
printf '%s' "$out" | matches -F 'removed vault-ben-4' || fail "gemini-tokens removal: removal not logged: $out"
! grep -qxF vault-ben-4 "$T/etc/secrets/vault-synced" || fail "gemini-tokens removal: vault-ben-4 still in vault-synced"
vm_add vault-ben-4 antigravity ben "$agy1" "" anyone workers,standing '*'
out=$(pull); secret=$out
[ -f "$gf" ] && [ "$(cat "$gf")" = "$agy1" ] || fail "gemini-tokens re-add: re-signed-in vault-ben-4 was not copied: $out"
ok "deleting people/<id>/gemini-tokens/<slot> removes the VM entry (even with .meta left behind); a new sign-in afterwards copies back"

# Migration from pre-rename agy-ben (backed up in vault-extra/agy-ben) -> renamed vault-ben-4 in people/ben/gemini-tokens/4:
# 1) Pre-rename: vault-pull backs up agy-ben to vault-extra/agy-ben/; sync and --prune never delete agy-ben (even on export/manifest failure).
fresh
put ben claude-tokens/1 "$b1"
vm_add agy-ben antigravity ben "$agy1" "" anyone workers,standing '*'
out=$(FAKE_EXPORT_FAIL=agy-ben standalone); secret=$out
[ -f "$FAKE/vault/agy-ben" ] && [ "$(vm_value agy-ben)" = "$agy1" ] || fail "mid-migration export fail: agy-ben was lost: $out"
out=$(FAKE_EXPORT_FAIL=agy-ben standalone --prune); secret=$out
[ -f "$FAKE/vault/agy-ben" ] && [ "$(vm_value agy-ben)" = "$agy1" ] || fail "mid-migration export fail --prune: agy-ben was lost: $out"
out=$(FAKE_NO_EXPORT=1 standalone --prune); secret=$out
[ -f "$FAKE/vault/agy-ben" ] && [ "$(vm_value agy-ben)" = "$agy1" ] || fail "mid-migration manifest fail --prune: agy-ben was lost: $out"
out=$(pull); secret=$out
[ -f "$(people_file ben/extras/agy-ben/value)" ] && [ "$(cat "$(people_file ben/extras/agy-ben/value)")" = "$agy1" ] || fail "pre-rename pull: agy-ben not backed up to people/ben/extras/agy-ben: $out"
# 2) Rename agy-ben -> vault-ben-4 in VM while people/ben/extras/agy-ben stays intact until Gemini run is verified:
rm -f "$FAKE/vault/agy-ben" "$FAKE/values/agy-ben" "$FAKE/meta/agy-ben"
vm_add vault-ben-4 antigravity ben "$agy1" "" anyone workers,standing '*'
out=$(standalone); secret=$out
[ -f "$gf" ] && [ -f "$gm" ] && [ "$(cat "$gf")" = "$agy1" ] || fail "post-rename sync: vault-ben-4 did not land in people/ben/gemini-tokens/4: $out"
[ "$(names)" = "vault-ben-1 vault-ben-4" ] || fail "post-rename sync: people/ben/extras/agy-ben double-restored agy-ben: $(names): $out"
[ -f "$(people_file ben/extras/agy-ben/value)" ] || fail "post-rename sync: people/ben/extras/agy-ben backup was prematurely removed"
printf '%s' "$out" | matches -F 'is a backup of the sign-in now at' || fail "post-rename sync: did not log skipping pre-migration backup: $out"
# 3) --prune before any prior pull on vault-ben-4 still copies vault-ben-4 first and keeps it.
rm -f "$gf" "$gm" "$T/etc/secrets/vault-synced"
out=$(standalone --prune); secret=$out
[ -f "$FAKE/vault/vault-ben-4" ] && [ "$(vm_value vault-ben-4)" = "$agy1" ] && [ -f "$gf" ] || fail "mid-migration --prune: vault-ben-4 was lost: $out"
# 4) After Gemini run succeeds, removing people/ben/extras/agy-ben leaves clean sync.
rm -rf "$(people_file ben/extras/agy-ben)"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1 vault-ben-4" ] || fail "post-cleanup sync: $(names): $out"
# 5) Stale vault-extra/vault-ben-4 left behind when people/ben/gemini-tokens/4 is deleted must NOT resurrect it.
mkdir -p "$X/vault-ben-4"
printf '%s\n' "$agy1" >"$X/vault-ben-4/value"
printf 'kind=antigravity\nenv=-\nowner=ben\nshare=anyone\nroles=workers,standing\nmachines=*\n' >"$X/vault-ben-4/meta"
rm -f "$gf"
out=$(standalone); secret=$out
[ ! -f "$FAKE/vault/vault-ben-4" ] || fail "migration deletion: stale vault-extra/vault-ben-4 resurrected deleted vault-ben-4: $out"
ok "mid-migration & rename safety: agy-ben -> vault-ben-4 never loses the key, skips pre-migration vault-extra/agy-ben without double-restore, and never resurrects a deletion"

# ---------------------------------------------------------------- w9741: portal delete stays deleted across sync, and disabled stays disabled
# 1) Deleting an extra (like ff-factory-ben-github / ben-pw) or a people/ entry in the VM records a tombstone;
#    vault-pull removes the matching host copy so vault-sync and even a VM rebuild never resurrect it.
fresh
X=$T/etc/secrets/vault-extra
gh_old="github_pat_$(rnd 40)"; pw_old=$(rnd 32); c1=$(tok); c2=$(tok)
vm_add ff-factory-ben-github github ben "$gh_old" "" owner workers,standing '*' 1
vm_add ben-pw env ben "$pw_old" BEN_PASSWORD owner workers,standing '*' 0
put ben claude-tokens/1 "$c1"; put ben claude-tokens/2 "$c2"
out=$(standalone); secret=$out; noleak "$gh_old" "$pw_old" "$c1" "$c2"
[ -f "$(people_file ben/extras/ff-factory-ben-github/value)" ] && [ -f "$(people_file ben/extras/ben-pw/value)" ] || fail "w9741 setup: personal extras not copied under people/ben/extras/"
[ ! -e "$X/ff-factory-ben-github" ] && [ ! -e "$X/ben-pw" ] || fail "w9741 setup: owned entries should not be in vault-extra"
grep -qx 'disabled=1' "$(people_file ben/extras/ff-factory-ben-github/meta)" || fail "w9741 setup: disabled=1 not saved in extra meta"
# Delete ff-factory-ben-github, ben-pw, and vault-ben-2 in the portal (VM).
vm_remove ff-factory-ben-github 2026-12-18T07:53:00.000Z
vm_remove ben-pw 2026-12-18T07:53:01.000Z
vm_remove vault-ben-2 2026-12-18T07:53:02.000Z
out=$(standalone); secret=$out; noleak "$gh_old" "$pw_old" "$c1" "$c2"
[ ! -e "$FAKE/vault/ff-factory-ben-github" ] || fail "w9741: deleted extra ff-factory-ben-github came back on sync: $out"
[ ! -e "$FAKE/vault/ben-pw" ] || fail "w9741: deleted extra ben-pw came back on sync: $out"
[ ! -e "$FAKE/vault/vault-ben-2" ] || fail "w9741: deleted people entry vault-ben-2 came back on sync: $out"
[ ! -e "$(people_file ben/extras/ff-factory-ben-github)" ] && [ ! -e "$(people_file ben/extras/ben-pw)" ] || fail "w9741: host people/ben/extras copies were not removed"
[ ! -e "$(people_file ben/claude-tokens/2)" ] || fail "w9741: host people copy was not removed"
[ -f "$FAKE/vault/vault-ben-1" ] && [ -f "$(people_file ben/claude-tokens/1)" ] || fail "w9741: unrelated entry vault-ben-1 was affected"
# A rebuilt VM (empty vault, no tombstones) does NOT resurrect any of the deleted entries either.
rm -rf "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"; mkdir -p "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"
out=$(standalone); secret=$out
[ "$(names)" = "vault-ben-1" ] || fail "w9741 rebuild: deleted entries came back after rebuild: $(names): $out"
# Adding a new token under the previously deleted name in the VM copies to the host again (vault-synced was cleaned).
c2_new=$(tok)
vm_add vault-ben-2 claude ben "$c2_new"
out=$(standalone); secret=$out; noleak "$c2_new"
[ -f "$FAKE/vault/vault-ben-2" ] && [ "$(cat "$(people_file ben/claude-tokens/2)")" = "$c2_new" ] || fail "w9741: re-added entry was not kept/copied: $out"
# Re-placing the exact same value on the host AFTER a VM deletion: the already-applied tombstone does not delete it.
vm_remove vault-ben-2 2026-12-18T07:55:00.000Z
pull >/dev/null
[ ! -e "$(people_file ben/claude-tokens/2)" ] || fail "w9741: pull did not remove vault-ben-2 host copy"
put ben claude-tokens/2 "$c2_new"
out=$(standalone); secret=$out; noleak "$c2_new"
[ -f "$FAKE/vault/vault-ben-2" ] && [ -f "$(people_file ben/claude-tokens/2)" ] || fail "w9741: re-placed host file was deleted by an already-applied tombstone: $out"
# Host has a DIFFERENT value than the tombstone: kept and synced.
c2_other=$(tok)
vm_remove vault-ben-2 2026-12-18T07:56:00.000Z
put ben claude-tokens/2 "$c2_other"
out=$(standalone); secret=$out; noleak "$c2_other"
[ -f "$FAKE/vault/vault-ben-2" ] && [ "$(vm_value vault-ben-2)" = "$c2_other" ] || fail "w9741: host file with different fingerprint was removed instead of synced: $out"
ok "w9741: portal deletes (vault-extra and people/) stay deleted across sync and VM rebuild, while re-adds and new host tokens still work"

# 2) Disabled entries (both people/ and vault-extra/) stay disabled across sync AND across a VM rebuild,
#    and re-enabling in the portal sticks across sync.
fresh
X=$T/etc/secrets/vault-extra
c1=$(tok); ex1=$(rnd 40)
put ben claude-tokens/1 "$c1"
vm_add my-extra env ben "$ex1" MY_EXTRA_TOKEN owner workers,standing '*' 0
standalone >/dev/null
# Disable both in the VM (without rotating their values).
sed -i 's/|0$/|1/' "$FAKE/meta/vault-ben-1" "$FAKE/meta/my-extra"
out=$(standalone); secret=$out; noleak "$c1" "$ex1"
[ "$(vm_disabled vault-ben-1)" = 1 ] || fail "w9741: sync flipped disabled people entry vault-ben-1 back on: $out"
[ "$(vm_disabled my-extra)" = 1 ] || fail "w9741: sync flipped disabled extra my-extra back on: $out"
grep -qx 'disabled=1' "$(people_file ben/extras/my-extra/meta)" || fail "w9741: pull did not update my-extra/meta to disabled=1"
grep -qx 'vault-ben-1' "$T/etc/secrets/vault-disabled" || fail "w9741: pull did not record vault-ben-1 in vault-disabled"
# Rebuilt VM: both entries come back DISABLED.
rm -rf "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"; mkdir -p "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"
out=$(standalone); secret=$out; noleak "$c1" "$ex1"
[ "$(vm_disabled vault-ben-1)" = 1 ] || fail "w9741 rebuild: vault-ben-1 came back enabled instead of disabled: $out"
[ "$(vm_disabled my-extra)" = 1 ] || fail "w9741 rebuild: my-extra came back enabled instead of disabled: $out"
# Re-enable both in the VM: pull clears disabled state and sync keeps them enabled.
sed -i 's/|1$/|0/' "$FAKE/meta/vault-ben-1" "$FAKE/meta/my-extra"
out=$(standalone); secret=$out
[ "$(vm_disabled vault-ben-1)" = 0 ] && [ "$(vm_disabled my-extra)" = 0 ] || fail "w9741: re-enabled entries were flipped back to disabled: $out"
grep -qx 'disabled=0' "$(people_file ben/extras/my-extra/meta)" || fail "w9741: my-extra/meta did not update back to disabled=0"
! grep -qx 'vault-ben-1' "$T/etc/secrets/vault-disabled" 2>/dev/null || fail "w9741: vault-ben-1 was not dropped from vault-disabled"
# Malformed tombstone from hostile VM is skipped with warning, and older portal without --deleted still succeeds.
out=$(FAKE_DELETED_EXTRA="../evil\tclaude\tben\t0123456789ab\t2026-12-18T08:00:00Z" pull)
printf '%s' "$out" | matches 'deletion record from the VM is malformed' || fail "w9741: malformed tombstone was not warned: $out"
out=$(FAKE_NO_DELETED=1 standalone)
[ -f "$FAKE/vault/vault-ben-1" ] || fail "w9741: older portal without --deleted failed sync: $out"
ok "w9741: disabled entries (people/ and people/extras/) stay disabled across sync and VM rebuild, re-enabling sticks, malformed tombstones skipped, older portals compatible"

# 3) Personal entries live under people/<id>/extras/<name>/ and legacy vault-extra/ copies (finalfactory-git-ben)
#    auto-migrate without creating duplicates; shared/build accounts (lothsahn-steam, max-discord) stay in vault-extra/
#    even when owner names a person.
fresh
X=$T/etc/secrets/vault-extra
gh_ben="github_pat_$(rnd 40)"; steam_pw=$(rnd 30); disc=$(rnd 40)
# Simulate pre-w9741 host state: finalfactory-git-ben, lothsahn-steam, and max-discord all sitting in vault-extra/.
mkdir -p "$X/finalfactory-git-ben" "$X/lothsahn-steam" "$X/max-discord"
printf '%s\n' "$gh_ben" >"$X/finalfactory-git-ben/value"
printf 'kind=github\nenv=-\nowner=ben\nshare=owner\nroles=workers,standing\nmachines=*\ndisabled=0\n' >"$X/finalfactory-git-ben/meta"
printf '%s\n' "$steam_pw" >"$X/lothsahn-steam/value"
printf 'kind=env\nenv=FFSTEAM_PASSWORD\nowner=lothsahn\nshare=anyone\nroles=releases\nmachines=beast,lothdesktop\ndisabled=0\n' >"$X/lothsahn-steam/meta"
printf '%s\n' "$disc" >"$X/max-discord/value"
printf 'kind=env\nenv=FFDISCORD_APP_TOKEN\nowner=-\nshare=anyone\nroles=workers\nmachines=lothdesktop\ndisabled=0\n' >"$X/max-discord/meta"
# Case A: live VM with all three entries -> vault-pull auto-migrates finalfactory-git-ben; lothsahn-steam (shared build account) and max-discord stay in vault-extra/.
vm_add finalfactory-git-ben github ben "$gh_ben" "" owner workers,standing '*' 0
vm_add lothsahn-steam env lothsahn "$steam_pw" FFSTEAM_PASSWORD anyone releases beast,lothdesktop 0
vm_add max-discord env "" "$disc" FFDISCORD_APP_TOKEN anyone workers lothdesktop 0
out=$(pull); secret=$out; noleak "$gh_ben" "$steam_pw" "$disc"
[ -f "$(people_file ben/extras/finalfactory-git-ben/value)" ] && [ ! -e "$X/finalfactory-git-ben" ] || fail "w9741 migrate pull: finalfactory-git-ben not migrated: $out"
[ -f "$X/lothsahn-steam/value" ] && [ ! -e "$(people_file lothsahn/extras/lothsahn-steam)" ] || fail "w9741 migrate pull: build account lothsahn-steam must stay in vault-extra: $out"
[ -f "$X/max-discord/value" ] || fail "w9741 migrate pull: ownerless max-discord should remain in vault-extra"
modeis "$(people_file ben/extras/finalfactory-git-ben/value)" 600 || fail "w9741 migrate: value not 0600"
modeis "$(people_file ben/extras/finalfactory-git-ben)" 700 || fail "w9741 migrate: folder not 0700"
printf '%s' "$out" | matches -F 'migrated finalfactory-git-ben' || fail "w9741 migrate: finalfactory-git-ben migration not logged: $out"
# Sync makes no duplicates and leaves all three intact.
out=$(standalone); secret=$out
[ "$(names)" = "finalfactory-git-ben lothsahn-steam max-discord" ] || fail "w9741 migrate sync: $(names): $out"
# Rebuilt VM restores all three from their locations with exact grants (including FFSTEAM_PASSWORD, releases, share=anyone).
rm -rf "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"; mkdir -p "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"
out=$(standalone); secret=$out; noleak "$gh_ben" "$steam_pw" "$disc"
[ "$(names)" = "finalfactory-git-ben lothsahn-steam max-discord" ] || fail "w9741 migrate rebuild: $(names): $out"
[ "$(cat "$FAKE/meta/lothsahn-steam")" = "env|FFSTEAM_PASSWORD|lothsahn|anyone|releases|beast,lothdesktop|0" ] || fail "w9741 rebuild lothsahn-steam meta: $(cat "$FAKE/meta/lothsahn-steam")"
[ "$(cat "$FAKE/meta/finalfactory-git-ben")" = "github||ben|owner|workers,standing|*|0" ] || fail "w9741 rebuild finalfactory-git-ben meta: $(cat "$FAKE/meta/finalfactory-git-ben")"
# Case B: rebuilt VM BEFORE vault-pull migrated a legacy personal vault-extra/ entry -> vault_restore_extras auto-migrates finalfactory-git-ben and leaves lothsahn-steam in vault-extra/.
rm -rf "$(people_file ben/extras)" "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted"
mkdir -p "$FAKE/vault" "$FAKE/values" "$FAKE/meta" "$FAKE/deleted" "$X/finalfactory-git-ben"
printf '%s\n' "$gh_ben" >"$X/finalfactory-git-ben/value"
printf 'kind=github\nenv=-\nowner=ben\nshare=owner\nroles=workers,standing\nmachines=*\ndisabled=0\n' >"$X/finalfactory-git-ben/meta"
out=$(standalone); secret=$out; noleak "$gh_ben" "$steam_pw" "$disc"
[ -f "$(people_file ben/extras/finalfactory-git-ben/value)" ] && [ ! -e "$X/finalfactory-git-ben" ] || fail "w9741 migrate rebuild-first: finalfactory-git-ben not migrated: $out"
[ -f "$X/lothsahn-steam/value" ] && [ ! -e "$(people_file lothsahn/extras/lothsahn-steam)" ] || fail "w9741 migrate rebuild-first: lothsahn-steam must stay in vault-extra: $out"
[ "$(names)" = "finalfactory-git-ben lothsahn-steam max-discord" ] || fail "w9741 migrate rebuild-first: $(names): $out"
ok "w9741: personal entries (finalfactory-git-ben) live under people/<id>/extras/<name>/ and auto-migrate from vault-extra/; shared/build accounts (lothsahn-steam, max-discord) stay in vault-extra/"

# ---------------------------------------------------------------- w749: the nightly's copy is in fff-vm, before the VM stops
awk '/^cmd_nightly\(\) \{/ {n = 1} n && /nightly_vault_copy$/ {c = NR} n && /prepare-shutdown/ {p = NR} END {exit !(c && p && c < p)}' "$H/fff-vm" || fail "fff-vm nightly does not copy the vault entries before it drains and stops the VM"
ok "fff-vm nightly runs the copy before the drain and the shutdown"



# ---------------------------------------------------------------- the installed scripts follow the checkout in every mode
# shellcheck source=../host/lib.sh
. "$H/lib.sh"
LIBD=$T/inst/lib
SBIN=$T/inst/sbin
mkdir -p "$LIBD" "$SBIN"
HOST_SCRIPTS_OWNER="$(id -un):$(id -gn)"
export HOST_SCRIPTS_OWNER DRY_RUN=0
# an older install: a vault.sh that predates the pool (reads claude-token only), and an old fff-vm
printf '# old vault.sh\n' >"$LIBD/vault.sh"
printf '#!/bin/sh\n# old fff-vm\n' >"$SBIN/fff-vm"
out=$(install_host_scripts "$H" "$LIBD" "$SBIN" 2>&1)
for f in lib.sh pathwatch.sh vault.sh fff-vm.conf.example; do cmp -s "$H/$f" "$LIBD/$f" || fail "install_host_scripts left an old $f"; done
cmp -s "$H/fff-vm" "$SBIN/fff-vm" || fail "install_host_scripts left an old fff-vm"
[ -x "$SBIN/fff-vm" ] || fail "fff-vm is not executable"
printf '%s' "$out" | matches 'host scripts updated: .*vault.sh' || fail "the update is not logged: $out"
out=$(install_host_scripts "$H" "$LIBD" "$SBIN" 2>&1)
[ -z "$out" ] || fail "a second call said something: $out"
# the call is in install.sh for the host part (step 10) and, before the guest part, for --guest-only
# shellcheck disable=SC2016 # the pattern is install.sh's own text, with its literal $here
[ "$(grep -c '^ *install_host_scripts "\$here"' "$H/install.sh")" = 2 ] || fail "install.sh must call install_host_scripts in the host part and for --guest-only: $(grep -n 'install_host_scripts' "$H/install.sh")"
awk '/^fi # HOST$/ {host_end = NR} /^if \[ "\$HOST" = 0 \]; then$/ && host_end && !seen {seen = 1; guest_only = NR} /^if \[ "\$GUEST" = 1 \]; then$/ && host_end {if (guest_only && guest_only < NR) ok = 1; exit} END {exit ok ? 0 : 1}' "$H/install.sh" ||
  fail "install.sh's --guest-only call is not between the host part and the guest part"
ok "install_host_scripts replaces an older vault.sh and fff-vm, changes nothing the second time, and install.sh calls it for --guest-only"

# ---------------------------------------------------------------- w4777: which install the watch runs
# install_host_scripts leaves installed.json beside the scripts: the checkout's commit, the install time (UTC) and the
# installed pathwatch.sh's hash; fff-vm watch copies commit and time into every status file (fff-vm-path.test.sh).
rec=$LIBD/installed.json
[ -f "$rec" ] || fail "install_host_scripts left no installed.json"
jq -e . "$rec" >/dev/null || fail "installed.json is not JSON: $(cat "$rec")"
jq -r .at "$rec" | grep -Eqx '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z' || fail "installed.json's at is not a UTC time: $(cat "$rec")"
[ "$(jq -r .pathwatchSha256 "$rec")" = "$(sha256sum "$H/pathwatch.sh" | cut -d' ' -f1)" ] || fail "installed.json's pathwatchSha256 is not pathwatch.sh's: $(cat "$rec")"
if head=$(git -c safe.directory='*' -C "$ROOT" rev-parse HEAD 2>/dev/null); then
  jq -r .commit "$rec" | grep -Eqx "$head(-dirty)?" || fail "installed.json's commit is not the checkout's $head: $(cat "$rec")"
else
  jq -r .commit "$rec" | grep -q '^unknown' || fail "installed.json's commit outside git: $(cat "$rec")"
fi
mkdir -p "$T/nogit"
cp "$H/pathwatch.sh" "$T/nogit/"
[ "$(GIT_CEILING_DIRECTORIES=$T installed_record "$T/nogit" | jq -r .commit)" = "unknown: not a git checkout" ] || fail "installed_record outside a checkout: $(installed_record "$T/nogit")"
[ "$(PATH=$T/nogit installed_record "$T/nogit" 2>/dev/null | "$(command -v jq)" -r .commit)" = "unknown: no git" ] || fail "installed_record without git: $(PATH=$T/nogit installed_record "$T/nogit" 2>&1)"
ok "install_host_scripts records the commit, the install time and pathwatch.sh's hash in installed.json, and says unknown without git"
echo "all fff-vault-sync scenarios pass"
