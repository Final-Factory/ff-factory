#!/usr/bin/env bash
# Grow the portal VM's disk while it runs: the ZFS volume, the running VM's view of it, the guest's root partition and
# its file system. No restart. A disk only grows: there is no way to shrink one.
#
#   sudo deploy/vm/host/vm-grow-disk.sh --check              read only: the disk, the host's free space, the snapshots
#   sudo deploy/vm/host/vm-grow-disk.sh --dry-run --to 220   every check, and what it would run
#   sudo deploy/vm/host/vm-grow-disk.sh --yes --to 220       grow it to 220 GiB in total (not by 220)
#
# It stopped half way? Run the same command again: it goes on from where it stopped.
# Snapshots stay, and keep the size the disk had then: vm-rollback.sh to one from before the grow brings the smaller disk
# back (then grow it again). Before the grow it takes fff-before-grow-<time>, which the nightly prunes with its own.
set -o errexit -o nounset -o pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"
CONF=${FFF_VM_CONF:-/etc/fff-vm/fff-vm.conf}
GIB=1073741824
# Left free in the pool on top of what the grow can come to use.
MARGIN_GB=20
YES=0
CHECK=0
TO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --yes) YES=1 ;;
    --to) [ $# -ge 2 ] || die "--to needs a size in GiB"; TO=$2; shift ;;
    --config) [ $# -ge 2 ] || die "--config needs a file"; CONF=$2; shift ;;
    -h | --help) sed -n '2,12p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done
need_root
load_conf "$CONF"
[ "$VM_DISK_MODE" = zvol ] || die "only a zvol is grown by this script (VM_DISK_MODE=$VM_DISK_MODE)"
vol=$VM_ZVOL_PARENT/disk0
pool=${VM_ZVOL_PARENT%%/*}
disk=$(vm_disk_path)

zget() { zfs get -H -p -o value "$1" "$2"; }
# gib BYTES: GiB with one decimal.
gib() { awk -v b="$1" 'BEGIN {printf "%.1f", b / 1073741824}'; }
snaps() { zfs list -H -t snapshot -o name -s creation "$vol"; }
# guest_sh TIMEOUT SCRIPT: a shell script as root in the guest, its stderr with its stdout. guest_exec takes a newline as the
# end of an argument, so every line of SCRIPT must be a whole command.
guest_sh() { guest_exec "$1" /bin/sh -c "exec 2>&1; ${2//$'\n'/; }"; }

zfs list -H -o name "$vol" >/dev/null 2>&1 || die "no volume $vol"
[ "$(zget fff-vm:managed "$vol")" = yes ] || refuse "$vol is not fff-vm's"
size=$(zget volsize "$vol")
# What the pool can still give the VM's dataset: a volume's own "available" counts its unused reservation too.
pool_avail=$(zget available "$VM_ZVOL_PARENT")
reserv=$(zget refreservation "$vol")
case "$reserv" in none | -) reserv=0 ;; esac
written=$(zget written "$vol")
[[ "$size" =~ ^[0-9]+$ && "$pool_avail" =~ ^[0-9]+$ && "$reserv" =~ ^[0-9]+$ && "$written" =~ ^[0-9]+$ ]] || die "zfs did not answer with numbers for $vol"

echo "disk        $vol: $(gib "$size") GiB, reserved $(gib "$reserv") GiB, holds $(gib "$(zget referenced "$vol")") GiB"
echo "snapshots   $(snaps | wc -l | tr -d ' ') using $(gib "$(zget usedbysnapshots "$vol")") GiB that only they hold"
echo "pool $pool  $(gib "$pool_avail") GiB free for new reservations"
[ "$reserv" -gt 0 ] || warn "$vol has no reservation (a rollback leaves it so): the pool can fill under it"
# Without a reservation, what the guest has not written yet still has to come out of the pool's free space.
unreserved=0
if [ "$reserv" = 0 ]; then unreserved=$((size - $(zget referenced "$vol"))); fi
[ "$unreserved" -gt 0 ] || unreserved=0
# The largest size the free-space rule below allows.
most=$(((pool_avail - written - unreserved - MARGIN_GB * GIB) / 2 / GIB))
[ "$most" -gt 0 ] || most=0
echo "largest     --to $((size / GIB + most)) passes the free-space check"
if [ "$CHECK" = 1 ]; then exit 0; fi

[[ "$TO" =~ ^[1-9][0-9]{0,5}$ ]] || die "--to SIZE: the disk's new total size, in whole GiB"
want=$((TO * GIB))
[ "$want" -ge "$size" ] || refuse "$vol is $(gib "$size") GiB; $TO GiB would shrink it and destroy data"
[ "$DRY_RUN" = 1 ] || [ "$YES" = 1 ] || die "this grows the VM's disk to $TO GiB, and it cannot be made smaller again. Add --yes (or --dry-run)"

# Growing reserves the difference now. Once the guest has filled it and a snapshot holds that data, ZFS charges it a second
# time, because the reservation must still cover a full rewrite of the disk.
delta=$((want - size))
need=$((delta * 2 + written + unreserved + MARGIN_GB * GIB))
if [ "$delta" -gt 0 ]; then
  echo "needs       $(gib "$need") GiB free: 2 x $(gib "$delta") for the new space and its snapshots, $(gib "$written") for the snapshot taken now, $(gib "$unreserved") not reserved today, $MARGIN_GB kept free"
  [ "$pool_avail" -ge "$need" ] || refuse "pool $pool has $(gib "$pool_avail") GiB free, not $(gib "$need"); nothing was changed"
fi

[ "$(dom_state)" = running ] || die "$VM_NAME is $(dom_state); it is grown while it runs"
dom_is_ours || refuse "the domain $VM_NAME is not fff-vm's"
target=$(v domblklist "$VM_NAME" | awk -v d="$disk" '$2 == d {print $1}')
[ "$target" = vda ] || die "$VM_NAME does not run on $disk as vda (virsh domblklist $VM_NAME)"
[ -z "$(find "$FFF_VM_RUN/maintenance" -mmin -120 2>/dev/null)" ] || die "a nightly restart or a rollback is under way ($FFF_VM_RUN/maintenance); try again after it"

# Only the layout this script knows how to grow: the root file system, ext4, on vda1, the last partition, with /srv/fff on it.
# shellcheck disable=SC2016
guest_check='for c in growpart resize2fs; do command -v $c >/dev/null || { echo "no $c in the guest"; exit 1; }; done
[ "$(findmnt -n -o SOURCE,FSTYPE / | tr -s " ")" = "/dev/vda1 ext4" ] || { echo "/ is not ext4 on /dev/vda1: $(findmnt -n -o SOURCE,FSTYPE /)"; exit 1; }
[ "$(findmnt -n -o TARGET -T /srv/fff)" = / ] || { echo "/srv/fff is not on /"; exit 1; }
s=$(cat /sys/block/vda/vda1/start)
for p in /sys/block/vda/vda[0-9]*; do [ "$(cat $p/start)" -le "$s" ] || { echo "$p lies after vda1"; exit 1; }; done
df -h --output=size,used,avail / | tail -n 1'
out=$(guest_sh 60 "$guest_check") || die "the guest is not as expected, nothing was changed: ${out:-its agent did not answer}"
echo "guest /     size, used, free: $(echo "$out" | tr -s ' ')"

snaps_before=$(snaps)
if [ "$delta" -gt 0 ]; then
  run_cmd zfs snapshot "$vol@fff-before-grow-$(date -u +%Y%m%d-%H%M%S)"
  run_cmd zfs set volsize="${TO}G" "$vol"
else
  log "$vol is $TO GiB already; checking the VM and the guest"
fi
if [ "$DRY_RUN" != 1 ]; then
  [ "$(zget volsize "$vol")" = "$want" ] || die "$vol is not $TO GiB after zfs set volsize"
  # zfs moves a full reservation along with the size; one that did not follow would leave the new space unreserved.
  if [ "$reserv" -gt 0 ] && [ "$(zget refreservation "$vol")" -lt "$want" ]; then zfs set refreservation=auto "$vol"; fi
  for _ in $(seq 30); do [ "$(blockdev --getsize64 "$disk")" = "$want" ] && break; sleep 1; done
  [ "$(blockdev --getsize64 "$disk")" = "$want" ] || die "$disk does not show $TO GiB yet; run this again"
fi
run_cmd virsh --connect qemu:///system blockresize "$VM_NAME" vda "${want}B"

# growpart exits 1 with NOCHANGE when the partition fills the disk already.
# shellcheck disable=SC2016
guest_grow='n=0; until [ "$(($(cat /sys/block/vda/size) * 512))" -ge '$want' ]; do n=$((n + 1)); [ $n -lt 30 ] || { echo "the guest does not see the new size"; exit 1; }; sleep 1; done
o=$(growpart /dev/vda 1 2>&1) || case "$o" in *NOCHANGE*) ;; *) echo "growpart: $o"; exit 1 ;; esac
echo "$o"
resize2fs /dev/vda1'
if [ "$DRY_RUN" = 1 ]; then
  log "DRY-RUN would run in the guest: growpart /dev/vda 1; resize2fs /dev/vda1"
  log "DRY-RUN would set VM_DISK_GB=$TO in $CONF"
  log "dry run done; nothing was changed"
  exit 0
fi
out=$(guest_sh 300 "$guest_grow") || die "the disk is $TO GiB, but the guest did not take it: ${out:-its agent did not answer}. The portal runs on as before; run this again"
log "guest: ${out//$'\n'/ | }"

# ---------------------------------------------------------------- afterwards
fs=$(guest_sh 60 'df -B1 --output=size / | tail -n 1' | tr -d ' ') || fs=0
# The boot partitions take about 1 GiB, ext4's own tables about 2 percent.
[ "${fs:-0}" -ge $((want * 95 / 100 - 2 * GIB)) ] || die "the guest's / is $(gib "${fs:-0}") GiB, too small for a $TO GiB disk"
while IFS= read -r s; do
  [ -z "$s" ] || snaps | matches -xF "$s" || die "the snapshot $s is gone"
done <<<"$snaps_before"
# What a rebuilt VM would get (install.sh reads it only when it makes a disk).
if grep -q '^VM_DISK_GB=' "$CONF"; then sed -i.before-grow "s/^VM_DISK_GB=.*/VM_DISK_GB=$TO/" "$CONF"; else echo "VM_DISK_GB=$TO" >>"$CONF"; fi
echo "guest /     size, used, free: $(guest_sh 60 'df -h --output=size,used,avail / | tail -n 1' | tr -s ' ')"
echo "snapshots   all $(grep -c . <<<"$snaps_before" || true) from before are still there"
echo "pool $pool  $(gib "$(zget available "$VM_ZVOL_PARENT")") GiB free for new reservations"
portal_healthy || die "the disk is grown, but the portal does not answer /api/health; look: sudo fff-vm status"
log "done: $vol is $TO GiB, the guest uses it, the portal answers, nothing was restarted"
