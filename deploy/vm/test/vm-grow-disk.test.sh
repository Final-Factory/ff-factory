#!/usr/bin/env bash
# the fakes' bodies are single-quoted on purpose: they expand when they run
# shellcheck disable=SC2016
# vm-grow-disk.sh (w11624) against a fake zfs, libvirt and guest: what it refuses, that a refusal and a dry run change
# nothing, and that a second run goes on from a stop. Any machine, no root (lint.sh runs it; the real thing, on a real pool
# and VM, runs in ci-vm-e2e.sh). Needs bash and jq.
#
#   deploy/vm/test/vm-grow-disk.test.sh            (from the repository root)
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
command -v jq >/dev/null || { echo "vm-grow-disk.test.sh needs jq"; exit 1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; echo "--- the last run's output:"; cat "$T/out" 2>/dev/null || true; exit 1; }
ok() { echo "ok: $*"; }
matches() { grep "$@" >/dev/null; }
G=1073741824
mkdir -p "$T/bin"

# zfs: each property is a file. Setting volsize moves a reservation along, as OpenZFS does. Every change is logged.
cat >"$T/bin/zfs" <<'EOF'
#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail
D=$FAKE_DIR
case "$1" in
  get) p=${*: -2:1}; [ "$p" != available ] || p=available-${*: -1}; cat "$D/zfs/${p//\//_}" ;;
  list) case "$*" in *snapshot*) cat "$D/snaps" ;; *) echo "${*: -1}" ;; esac ;;
  snapshot) echo "zfs $*" >>"$D/changes"; echo "$2" >>"$D/snaps" ;;
  set)
    echo "zfs $*" >>"$D/changes"
    case "$2" in
      volsize=*G)
        n=${2#volsize=}
        echo $((${n%G} * 1073741824)) >"$D/zfs/volsize"
        [ "$(cat "$D/zfs/refreservation")" = none ] || cp "$D/zfs/volsize" "$D/zfs/refreservation" ;;
      *) exit 1 ;;
    esac ;;
  *) echo "fake zfs: $1 is not faked" >&2; exit 1 ;;
esac
EOF
# virsh: blockresize shows the guest the new size; the guest's file system follows when the grow script runs in it, unless
# FAKE_GUEST_FAILS. A guest script must arrive as one argument and parse as sh.
cat >"$T/bin/virsh" <<'EOF'
#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail
D=$FAKE_DIR
shift 2
case "$1" in
  domstate) cat "$D/state" ;;
  dumpxml) echo "<description>fff-vm: FF Factory portal VM (deploy/vm/host)</description>" ;;
  domblklist) printf ' Target   Source\n----\n vda   %s\n sda   /seed.iso\n' "$(cat "$D/source")" ;;
  blockresize) echo "virsh $*" >>"$D/changes"; echo "${4%B}" >"$D/vda" ;;
  qemu-agent-command)
    case "$3" in
      *guest-exec-status*)
        jq -nc --arg o "$(base64 <"$D/reply" | tr -d '\n')" --argjson c "$(cat "$D/code")" '{return:{exited:true,exitcode:$c,"out-data":$o}}' ;;
      *guest-exec*)
        [ "$(jq '.arguments.arg | length' <<<"$3")" = 2 ] || { echo "a newline split the guest script" >&2; exit 1; }
        s=$(jq -r '.arguments.arg[1]' <<<"$3")
        sh -n -c "$s"
        echo 0 >"$D/code"
        case "$s" in
          *findmnt*)
            echo "115G 97G 18G" >"$D/reply"
            if [ -n "${FAKE_LAYOUT:-}" ]; then echo "$FAKE_LAYOUT" >"$D/reply"; echo 1 >"$D/code"; fi ;;
          *growpart*)
            echo "guest growpart, resize2fs" >>"$D/changes"
            if [ -n "${FAKE_GUEST_FAILS:-}" ]; then echo "growpart: failed" >"$D/reply"; echo 1 >"$D/code"
            else cp "$D/vda" "$D/rootfs"; echo resized >"$D/reply"; fi ;;
          *-B1*) echo " $(($(cat "$D/rootfs") * 97 / 100))" >"$D/reply" ;;
          *) echo "213G 97G 116G" >"$D/reply" ;;
        esac
        echo '{"return":{"pid":7}}' ;;
    esac ;;
  *) echo "fake virsh: $1 is not faked" >&2; exit 1 ;;
esac
EOF
printf '#!/bin/sh\ncat "$FAKE_DIR/zfs/volsize"\n' >"$T/bin/blockdev"
printf '#!/bin/sh\n[ -z "${FAKE_PORTAL_DOWN:-}" ]\n' >"$T/bin/curl"
printf '#!/bin/sh\nexit 0\n' >"$T/bin/sleep"
printf '#!/bin/sh\n[ "$1" = -u ] && echo 0 || exec /usr/bin/id "$@"\n' >"$T/bin/id"
chmod +x "$T/bin"/*
export PATH=$T/bin:$PATH

# host FREE_GIB: a fresh fake host: a 120 GiB disk with the two snapshots that must stay, a pool with FREE_GIB free.
N=0
host() {
  N=$((N + 1))
  local h=$T/host$N
  export FAKE_DIR=$h/fake FFF_VM_CONF=$h/fff-vm.conf FFF_VM_ETC=$h/etc FFF_VM_STATE=$h/state FFF_VM_RUN=$h/run
  mkdir -p "$FAKE_DIR/zfs" "$h/run"
  printf 'VM_DISK_MODE=zvol\nVM_ZVOL_PARENT=rpool/fff-vm\nVM_DISK_GB=120\n' >"$FFF_VM_CONF"
  echo yes >"$FAKE_DIR/zfs/fff-vm:managed"
  echo $((120 * G)) >"$FAKE_DIR/zfs/volsize"
  echo $((122 * G)) >"$FAKE_DIR/zfs/refreservation"
  echo $((2 * G)) >"$FAKE_DIR/zfs/written"
  echo $((90 * G)) >"$FAKE_DIR/zfs/referenced"
  echo $((13 * G)) >"$FAKE_DIR/zfs/usedbysnapshots"
  echo $(($1 * G)) >"$FAKE_DIR/zfs/available-rpool_fff-vm"
  printf 'rpool/fff-vm/disk0@%s\n' keep-before-move-20261225-1200 manual-before-fix-20261225-2312 >"$FAKE_DIR/snaps"
  echo running >"$FAKE_DIR/state"
  echo /dev/zvol/rpool/fff-vm/disk0 >"$FAKE_DIR/source"
  echo $((120 * G)) >"$FAKE_DIR/vda"
  echo $((120 * G)) >"$FAKE_DIR/rootfs"
  : >"$FAKE_DIR/changes"
}
RC=0
grow() { RC=0; bash deploy/vm/host/vm-grow-disk.sh "$@" >"$T/out" 2>&1 || RC=$?; }
says() { matches -F -- "$1" "$T/out" || fail "it does not say: $1"; }
unchanged() {
  [ ! -s "$FAKE_DIR/changes" ] || fail "$1 changed something: $(cat "$FAKE_DIR/changes")"
  matches -Fx VM_DISK_GB=120 "$FFF_VM_CONF" || fail "$1 changed fff-vm.conf"
}
# refused WHAT WORDS: the last run failed, said WORDS (so it failed for that reason) and changed nothing.
refused() { [ "$RC" != 0 ] || fail "$1 was not refused"; says "$2"; unchanged "$1"; ok "$1 is refused and changes nothing"; }

host 400
grow --check
[ "$RC" = 0 ] || fail "--check failed"
unchanged --check
says 'pool rpool  400.0 GiB free'
says 'largest     --to 309 '
ok "--check reads only"
grow --dry-run --to 220
[ "$RC" = 0 ] || fail "the dry run failed"
unchanged "the dry run"
says 'zfs set volsize=220G rpool/fff-vm/disk0'
says 'dry run done; nothing was changed'
ok "a dry run changes nothing"

grow --to 220; refused "a grow without --yes" 'Add --yes'
grow --yes; refused "no size" 'in whole GiB'
grow --yes --to 220G; refused "a size that is not a number" 'in whole GiB'
grow --yes --to 119; refused "a shrink" 'would shrink it'
grow --yes --to 310; refused "one GiB more than --check's largest" 'not 402.0; nothing was changed'
host 130; grow --yes --to 220; refused "a pool with room for the reservation alone" 'has 130.0 GiB free, not 222.0'
host 0; grow --check; says 'largest     --to 120 '
host 235; echo none >"$FAKE_DIR/zfs/refreservation"; grow --yes --to 220; refused "a disk with no reservation, in a pool short of the 30 GiB it has not written," "not 252.0"
host 400; echo no >"$FAKE_DIR/zfs/fff-vm:managed"; grow --yes --to 220; refused "a volume that is not fff-vm's" "is not fff-vm's"
host 400; echo "shut off" >"$FAKE_DIR/state"; grow --yes --to 220; refused "a VM that is off" 'is shut off'
host 400; echo /dev/zvol/rpool/other >"$FAKE_DIR/source"; grow --yes --to 220; refused "a VM on another disk" 'does not run on'
host 400; touch "$FFF_VM_RUN/maintenance"; grow --yes --to 220; refused "a grow during a nightly restart" 'under way'
host 400; FAKE_LAYOUT="/ is not ext4 on /dev/vda1" grow --yes --to 220; refused "a guest laid out otherwise" '/ is not ext4'
host 400; echo VM_DISK_MODE=qcow2 >>"$FFF_VM_CONF"; grow --yes --to 220; refused "a qcow2 disk" 'only a zvol'

host 400
grow --yes --to 309
[ "$RC" = 0 ] || fail "--check's largest size did not pass"
host 400
grow --yes --to 220
[ "$RC" = 0 ] || fail "the grow failed"
says 'the guest uses it, the portal answers'
sed -E 's/grow-[0-9]+-[0-9]+/grow-TIME/' "$FAKE_DIR/changes" >"$T/order"
cat >"$T/expected" <<EOF
zfs snapshot rpool/fff-vm/disk0@fff-before-grow-TIME
zfs set volsize=220G rpool/fff-vm/disk0
virsh blockresize fff-portal vda $((220 * G))B
guest growpart, resize2fs
EOF
diff "$T/expected" "$T/order" || fail "not the expected steps"
matches -Fx VM_DISK_GB=220 "$FFF_VM_CONF" || fail "fff-vm.conf does not have the new size"
[ "$(grep -c -e keep-before-move -e manual-before-fix "$FAKE_DIR/snaps")" = 2 ] || fail "a kept snapshot is gone"
ok "it grows the volume, the VM and the guest, in that order, and keeps the snapshots"

host 400
FAKE_GUEST_FAILS=1 grow --yes --to 220
[ "$RC" != 0 ] || fail "a guest that did not grow was reported as done"
says 'run this again'
: >"$FAKE_DIR/changes"
echo $((50 * G)) >"$FAKE_DIR/zfs/available-rpool_fff-vm"
grow --yes --to 220
[ "$RC" = 0 ] || fail "the second run failed"
! matches zfs "$FAKE_DIR/changes" || fail "the second run touched the volume again"
[ "$(cat "$FAKE_DIR/rootfs")" = $((220 * G)) ] || fail "the second run did not grow the guest"
ok "a second run goes on from where the first stopped"

host 400
FAKE_PORTAL_DOWN=1 grow --yes --to 220
[ "$RC" != 0 ] || fail "a portal that does not answer was reported as done"
says 'does not answer /api/health'
ok "a portal that does not answer afterwards is an error"
echo "vm-grow-disk.test.sh: all passed"
