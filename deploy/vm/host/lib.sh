# shellcheck shell=bash
# Shared by the FF Factory portal VM's host scripts (deploy/vm/host). Sourced, never run.
#
# DRY_RUN=1 makes every change print instead of happen: run_cmd, write_file and the helpers built on them. Reads
# (virsh list, nft list, ip route ...) still run, so a dry run reports real conflicts.

set -o errexit -o nounset -o pipefail

FFF_VM_ETC=${FFF_VM_ETC:-/etc/fff-vm}
FFF_VM_STATE=${FFF_VM_STATE:-/var/lib/fff-vm}
FFF_VM_RUN=${FFF_VM_RUN:-/run/fff-vm}
FFF_VM_MANIFEST=${FFF_VM_MANIFEST:-$FFF_VM_STATE/manifest}
# What marks a thing as ours: the nft table's comment, the network's and the domain's <description>, a ZFS property.
FFF_VM_MARK='fff-vm: FF Factory portal VM (deploy/vm/host)'
DRY_RUN=${DRY_RUN:-0}

log() { printf '%s fff-vm: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
warn() { log "WARNING: $*"; }
die() { log "ERROR: $*"; exit 1; }
# matches ARGS...: grep that reads all of its input. "grep -q" stops at the first match, and the writer of a pipe into it
# then dies of SIGPIPE, which pipefail turns into a failure (nft 1.1 on Ubuntu 26.04 hit it).
matches() { grep "$@" >/dev/null; }
# A refusal: something on the host is not ours where we would put ours. Nothing is overridden.
refuse() { log "REFUSED: $*"; exit 3; }

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root (sudo $0 ...)"; }

# run_cmd CMD ARGS...: run it, or with DRY_RUN=1 print it.
run_cmd() {
  if [ "$DRY_RUN" = 1 ]; then
    printf 'DRY-RUN would run:' >&2
    printf ' %q' "$@" >&2
    printf '\n' >&2
  else
    "$@"
  fi
}

# write_file PATH MODE [OWNER]: content from stdin; writes only when it differs (so units are not reloaded for
# nothing). Prints "changed" on stdout when it wrote (or would write).
write_file() {
  local path=$1 mode=$2 owner=${3:-root:root} tmp
  tmp=$(mktemp)
  cat >"$tmp"
  if [ -f "$path" ] && cmp -s "$tmp" "$path"; then
    rm -f "$tmp"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    log "DRY-RUN would write $path ($mode, $owner, $(wc -c <"$tmp") bytes)"
    rm -f "$tmp"
  else
    install -D -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$tmp" "$path"
    rm -f "$tmp"
  fi
  echo changed
}

# install_host_scripts SRC [LIBDIR [SBINDIR]]: the scripts the installed fff-vm runs from, copied from the checkout SRC (the
# folder of install.sh): lib.sh, pathwatch.sh, vault.sh and fff-vm.conf.example into LIBDIR (default /usr/local/lib/fff-vm),
# and fff-vm itself into SBINDIR (default /usr/local/sbin). install.sh calls it in every mode, --guest-only included: the
# installer's own vault sync runs vault.sh from the checkout, and `sudo fff-vm vault-sync` runs the installed copy, so a copy
# left behind by --guest-only read the pool files (people/<id>/claude-tokens/) as gone and removed their entries (w744,
# after w739). The files belong to HOST_SCRIPTS_OWNER (default root:root; the tests set their own). Prints the names it
# changed, one line. It also writes LIBDIR/installed.json (installed_record), which fff-vm watch copies into every status file
# it hands the portal, so anyone can tell which version runs right after an install (w4777).
install_host_scripts() {
  local src=$1 lib=${2:-/usr/local/lib/fff-vm} sbin=${3:-/usr/local/sbin} owner=${HOST_SCRIPTS_OWNER:-root:root} f changed=""
  run_cmd install -d -m 0755 "$lib" "$sbin"
  for f in lib.sh pathwatch.sh vault.sh fff-vm.conf.example; do
    [ -z "$(write_file "$lib/$f" 0644 "$owner" <"$src/$f")" ] || changed+=" $f"
  done
  [ -z "$(write_file "$sbin/fff-vm" 0755 "$owner" <"$src/fff-vm")" ] || changed+=" fff-vm"
  installed_record "$src" | write_file "$lib/installed.json" 0644 "$owner" >/dev/null
  [ -z "$changed" ] || log "host scripts updated:$changed (in $lib and $sbin)"
  return 0
}

# installed_record SRC: the JSON of installed.json for the checkout folder SRC: commit (the ff-factory commit, git rev-parse
# HEAD, "-dirty" after it when deploy/vm/host has local changes; "unknown: no git" or "unknown: not a git checkout" when it
# cannot be read), at (the install time, UTC) and pathwatchSha256 (the installed pathwatch.sh's sha256, which tells two
# versions apart even without a commit). safe.directory: install.sh runs as root in a checkout a person owns, and git refuses
# such a folder without it. No secrets: a commit id, a time and a hash.
installed_record() {
  local src=$1 commit sha
  if ! command -v git >/dev/null 2>&1; then
    commit="unknown: no git"
  elif commit=$(git -c safe.directory='*' -C "$src" rev-parse HEAD 2>/dev/null) && [ -n "$commit" ]; then
    [ -z "$(git -c safe.directory='*' -C "$src" status --porcelain -- . 2>/dev/null)" ] || commit+="-dirty"
  else
    commit="unknown: not a git checkout"
  fi
  sha=$(sha256sum "$src/pathwatch.sh" 2>/dev/null | cut -d' ' -f1) || sha=""
  printf '{"commit": "%s", "at": "%s", "pathwatchSha256": "%s"}\n' "$commit" "$(date -u +%FT%TZ)" "$sha"
}

# load_conf FILE: the operator's settings over the defaults in fff-vm.conf.example.
load_conf() {
  local file=$1 here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  # shellcheck source=fff-vm.conf.example
  . "$here/fff-vm.conf.example"
  if [ -f "$file" ]; then
    # shellcheck disable=SC1090
    . "$file"
  elif [ "$file" != "$here/fff-vm.conf.example" ]; then
    die "no config at $file (copy fff-vm.conf.example there and edit it)"
  fi
  case "$VM_DISK_MODE" in zvol | qcow2) ;; *) die "VM_DISK_MODE is zvol or qcow2, not '$VM_DISK_MODE'" ;; esac
  # install.sh asks for VM_ZVOL_PARENT when it is missing (LOAD_CONF_PARTIAL=1), and checks it after the questions.
  [ "${LOAD_CONF_PARTIAL:-0}" = 1 ] || [ "$VM_DISK_MODE" != zvol ] || [ -n "$VM_ZVOL_PARENT" ] || die "VM_DISK_MODE=zvol needs VM_ZVOL_PARENT (a dataset, e.g. tank/fff-vm)"
  case "$NIGHTLY_MODE" in always | if-required | off) ;; *) die "NIGHTLY_MODE is always, if-required or off" ;; esac
  case "$VM_FIRST_BOOT_UPGRADE" in true | false) ;; *) die "VM_FIRST_BOOT_UPGRADE is true or false, not '$VM_FIRST_BOOT_UPGRADE'" ;; esac
  if [ -n "$VM_APT_MIRROR" ]; then
    case "$VM_APT_MIRROR" in
      http://* | https://*) ;;
      *) die "VM_APT_MIRROR must be an http:// or https:// URL, not '$VM_APT_MIRROR'" ;;
    esac
    [[ "$VM_APT_MIRROR" != *[[:space:]]* ]] || die "VM_APT_MIRROR must not contain whitespace"
  fi
}

# The VM's disk, as libvirt sees it.
vm_disk_path() {
  if [ "$VM_DISK_MODE" = zvol ]; then echo "/dev/zvol/$VM_ZVOL_PARENT/disk0"; else echo "$VM_IMAGE_DIR/disk0.qcow2"; fi
}

# Manifest: what install changed, so uninstall undoes exactly that. One "key=value" per line, last one wins.
manifest_get() { if [ -f "$FFF_VM_MANIFEST" ]; then grep -E "^$1=" "$FFF_VM_MANIFEST" | tail -n 1 | cut -d= -f2- || true; fi; }
manifest_set() {
  if [ "$DRY_RUN" = 1 ]; then log "DRY-RUN would record $1=$2 in $FFF_VM_MANIFEST"; return 0; fi
  mkdir -p "$(dirname "$FFF_VM_MANIFEST")"
  echo "$1=$2" >>"$FFF_VM_MANIFEST"
}

# notify TITLE MESSAGE [PRIORITY]: an ntfy push to the topic FF Factory's outside watch uses (NTFY_URL_FILE holds the whole
# URL); PRIORITY is ntfy's (default high; urgent for what cannot wait). The URL is a secret of sorts (anyone with it can
# read the alerts): never printed.
notify() {
  local title=$1 msg=$2 prio=${3:-high}
  log "notify: $title: $msg"
  [ "$DRY_RUN" = 1 ] && return 0
  [ -r "${NTFY_URL_FILE:-}" ] || { warn "no $NTFY_URL_FILE; alert not sent"; return 0; }
  curl -fsS -m 20 -o /dev/null -H "Title: $title" -H "Priority: $prio" -H 'Tags: warning' --data-binary "$msg" "$(head -n 1 "$NTFY_URL_FILE")" ||
    warn "ntfy push failed"
}

# virsh against the system instance, never a user session's.
v() { virsh --connect qemu:///system "$@"; }

dom_exists() { v dominfo "$VM_NAME" >/dev/null 2>&1; }
# dom_state: the domain's state ("running", "shut off", ...), or "missing". It reads virsh's whole answer (w759): virsh
# prints the state, then a blank line in a second write; "| head -n 1" could exit in between, virsh died of SIGPIPE, and
# pipefail made the answer "running" and "missing" on two lines. install.sh then started a running VM and failed on
# "error: Domain is already active" (CI's 26.04 hosts, the second install).
dom_state() {
  local s
  s=$(v domstate "$VM_NAME" 2>/dev/null) || { echo missing; return 0; }
  printf '%s\n' "${s%%$'\n'*}"
}
dom_is_ours() { v dumpxml "$VM_NAME" 2>/dev/null | matches -F "$FFF_VM_MARK"; }
net_exists() { v net-info "$NET_NAME" >/dev/null 2>&1; }
net_is_ours() { v net-dumpxml "$NET_NAME" 2>/dev/null | matches -F "<bridge name='$NET_BRIDGE'" && v net-dumpxml "$NET_NAME" | matches -F "address='$NET_HOST_IP'"; }

# guest_agent JSON: a guest agent command; prints its "return" (jq), fails when the agent does not answer.
guest_agent() { v qemu-agent-command "$VM_NAME" "$1" --timeout "${2:-10}" 2>/dev/null | jq -c '.return'; }

# ssh_guest ARG...: ssh into the guest as its admin, with the host root's own key (fff-vm ssh).
ssh_guest() {
  ssh -i "$FFF_VM_ETC/ssh/id_ed25519" -o UserKnownHostsFile="$FFF_VM_ETC/ssh/known_hosts" -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=4 -o BatchMode=yes "$VM_ADMIN_USER@$NET_VM_IP" "$@"
}

# first_boot_report: what a first boot that never brought the guest agent up was doing, on stderr (w6402: CI's job
# said only "look at the serial log", and the cause, cloud-init still downloading 711 MB of linux-firmware at
# 0.3 MB/s, was in an artifact nobody opens). The serial console needs no agent, no network and no sshd; cloud-init's
# own status and log come over ssh when sshd is up (its keys are set before the packages are installed).
first_boot_report() {
  local serial=/var/log/libvirt/qemu/$VM_NAME-serial.log clean
  {
    echo "---- what the first boot was doing"
    if [ -r "$serial" ]; then
      clean=$(sed $'s/\e\\[[0-9;]*[a-zA-Z]//g; s/\r//g' "$serial")
      echo "the guest's kernel booted $(grep -c 'Linux version ' <<<"$clean") time(s); apt in cloud-init:"
      grep -E 'cloud-init\[[0-9]+\]: (Need to get|[0-9]+ upgraded,)' <<<"$clean" | tail -n 6 || echo "  (no apt run seen)"
      echo "cloud-init's last line on the console: $(grep -E 'cloud-init\[[0-9]+\]:' <<<"$clean" | tail -n 1 || true)"
      echo "---- the last 40 lines of $serial"
      tail -n 40 <<<"$clean"
    else
      echo "(no $serial)"
    fi
    echo "---- cloud-init in the guest, over ssh"
    # shellcheck disable=SC2016
    ssh_guest 'cloud-init status --long; echo; sudo tail -n 30 /var/log/cloud-init-output.log; ps -eo etimes,args | grep -E "[a]pt|[d]pkg" | head -n 5' 2>&1 ||
      echo "(no ssh into the guest)"
  } >&2
}

# guest_exec TIMEOUT PATH ARG...: run a program in the guest through the agent, wait for it; prints its stdout,
# returns its exit code (124 on timeout, 125 when the agent did not take it).
guest_exec() {
  local timeout=$1 path=$2 args pid status deadline
  shift 2
  args=$(printf '%s\n' "$@" | jq -R . | jq -sc .)
  pid=$(guest_agent "$(jq -nc --arg p "$path" --argjson a "$args" '{execute:"guest-exec",arguments:{path:$p,arg:$a,"capture-output":true}}')" 30 | jq -r '.pid // empty') || true
  [ -n "$pid" ] || return 125
  deadline=$(($(date +%s) + timeout))
  while :; do
    status=$(guest_agent "{\"execute\":\"guest-exec-status\",\"arguments\":{\"pid\":$pid}}" 10) || status='{}'
    if [ "$(jq -r '.exited // false' <<<"$status")" = true ]; then
      jq -r '."out-data" // empty' <<<"$status" | base64 -d 2>/dev/null || true
      return "$(jq -r '.exitcode // 1' <<<"$status")"
    fi
    [ "$(date +%s)" -lt "$deadline" ] || return 124
    sleep 5
  done
}

portal_healthy() { curl -fsS -m 10 -o /dev/null "http://$NET_VM_IP:$PORTAL_PORT/api/health"; }

# ---------------------------------------------------------------- the domain's definition (w537)
# Made from fff-vm.conf by domain_xml, here, for both: install.sh defines it for a new VM or one that is off, and fff-vm
# nightly applies a change to a running VM's while it is off at the cold restart, with the previous one to fall back on.
vm_seed_iso() { echo "$VM_IMAGE_DIR/seed.iso"; }

# domain_xml: the VM's libvirt definition, from fff-vm.conf.
domain_xml() {
  local disk seed_iso disk_xml
  disk=$(vm_disk_path)
  seed_iso=$(vm_seed_iso)
  if [ "$VM_DISK_MODE" = zvol ]; then
    disk_xml="<disk type='block' device='disk'><driver name='qemu' type='raw' cache='none' io='native' discard='unmap'/><source dev='$disk'/><target dev='vda' bus='virtio'/></disk>"
  else
    disk_xml="<disk type='file' device='disk'><driver name='qemu' type='qcow2' discard='unmap'/><source file='$disk'/><target dev='vda' bus='virtio'/></disk>"
  fi
  cat <<EOF
<domain type='kvm'>
  <name>$VM_NAME</name>
  <description>$FFF_VM_MARK</description>
  <memory unit='MiB'>$VM_MEMORY_MB</memory>
  <currentMemory unit='MiB'>$VM_MEMORY_MB</currentMemory>
  <vcpu placement='static'>$VM_VCPUS</vcpu>
  <os>
    <type arch='x86_64' machine='q35'>hvm</type>
    <boot dev='hd'/>
  </os>
  <features><acpi/><apic/></features>
  <cpu mode='host-passthrough' check='none'/>
  <clock offset='utc'>
    <timer name='rtc' tickpolicy='catchup'/>
    <timer name='pit' tickpolicy='delay'/>
    <timer name='hpet' present='no'/>
  </clock>
  <on_poweroff>destroy</on_poweroff>
  <on_reboot>restart</on_reboot>
  <on_crash>restart</on_crash>
  <pm><suspend-to-mem enabled='no'/><suspend-to-disk enabled='no'/></pm>
  <devices>
    $disk_xml
    <disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='$seed_iso'/><target dev='sda' bus='sata'/><readonly/></disk>
    <interface type='network'><mac address='$NET_VM_MAC'/><source network='$NET_NAME'/><model type='virtio'/></interface>
    <serial type='pty'><log file='/var/log/libvirt/qemu/$VM_NAME-serial.log' append='on'/><target port='0'/></serial>
    <console type='pty'><target type='serial' port='0'/></console>
    <channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>
    <watchdog model='i6300esb' action='reset'/>
    <panic model='isa'/>
    <rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>
    <memballoon model='virtio'/>
  </devices>
</domain>
EOF
}

# domain_define FILE: virsh define it. An existing domain keeps its uuid: libvirt refuses a definition without one for a
# name it knows ("domain 'fff-portal' already exists with uuid ..."; measured with libvirt 10.0's test driver, w537).
domain_define() {
  local file=$1 uuid tmp rc=0
  uuid=$(v domuuid "$VM_NAME" 2>/dev/null | head -n 1 | tr -d ' ' || true)
  tmp=$(mktemp)
  if [ -n "$uuid" ] && ! matches '<uuid>' "$file"; then
    sed "s|^\( *<name>.*</name>\)\$|\1\n  <uuid>$uuid</uuid>|" "$file" >"$tmp"
  else
    cat "$file" >"$tmp"
  fi
  run_cmd virsh --connect qemu:///system define "$tmp" || rc=$?
  rm -f "$tmp"
  return "$rc"
}

# dom_size [--inactive]: "MEMORY_MIB VCPUS" of the domain as it runs (or, --inactive, as it starts next); nothing when
# there is no domain. libvirt keeps the memory in KiB.
dom_size() {
  { v dumpxml "$@" "$VM_NAME" 2>/dev/null || true; } |
    awk -F'[<>]' '$2 ~ /^memory( |$)/ {m = int($3 / 1024)} $2 ~ /^vcpu( |$)/ {c = $3} END {if (m != "" && c != "") print m, c}'
}

# domain_ident: the disk, seed, network and MAC address a definition (on stdin) names. A change there is install.sh's
# to make (a disk made, a network, the guest's first-boot network config), never the nightly's.
domain_ident() { { grep -oE "<source (file|dev|network)='[^']*'|<mac address='[^']*'" || true; } | tr '[:upper:]' '[:lower:]' | sort | paste -sd' ' -; }

# domain_changes: what the definition from fff-vm.conf changes in the domain's next start, one phrase per line; nothing
# when they match or there is no domain. The size is compared with libvirt's own definition; the rest with the
# definition last given to libvirt ($FFF_VM_ETC/domain.xml), which changes only with the scripts' own template.
domain_changes() {
  local have stored=$FFF_VM_ETC/domain.xml sizes="<(memory|currentMemory|vcpu)[ >]"
  have=$(dom_size --inactive)
  [ -n "$have" ] || return 0
  [ "${have% *}" = "$VM_MEMORY_MB" ] || echo "memory ${have% *} -> $VM_MEMORY_MB MiB"
  [ "${have#* }" = "$VM_VCPUS" ] || echo "vCPUs ${have#* } -> $VM_VCPUS"
  if [ ! -f "$stored" ] || [ "$(grep -vE "$sizes" "$stored")" != "$(domain_xml | grep -vE "$sizes")" ]; then
    echo "the rest of the definition (the scripts' template, against $stored)"
  fi
}

# domain_foreign: "<now> -> <fff-vm.conf's>" when fff-vm.conf names another disk, seed, network or MAC address than the
# domain's definition; nothing when they are the same.
domain_foreign() {
  local have want
  have=$({ v dumpxml --inactive "$VM_NAME" 2>/dev/null || true; } | domain_ident)
  want=$(domain_xml | domain_ident)
  [ "$have" = "$want" ] || echo "$have -> $want"
}

# cloud_init_user_data INSTANCE_ID KEYS_YAML: render cloud-init's user-data from fff-vm.conf.
cloud_init_user_data() {
  local instance_id=$1 keys=$2 nightly_min upgrade_at update_at kernel_extra apt_mirror_yaml=""
  # The guest's apt timers run before the nightly reboot (UPGRADE_LEAD_MIN), in the reboot's time zone.
  nightly_min=$((10#${NIGHTLY_TIME%%:*} * 60 + 10#${NIGHTLY_TIME##*:}))
  upgrade_at=$(printf '%02d:%02d' $((((nightly_min - UPGRADE_LEAD_MIN + 1440) % 1440) / 60)) $((((nightly_min - UPGRADE_LEAD_MIN + 1440) % 1440) % 60)))
  update_at=$(printf '%02d:%02d' $((((nightly_min - UPGRADE_LEAD_MIN - 30 + 1440) % 1440) / 60)) $((((nightly_min - UPGRADE_LEAD_MIN - 30 + 1440) % 1440) % 60)))
  # The i6300esb watchdog's module. resolute's kernel carries it in linux-modules-<version>-generic, which the cloud image
  # and every kernel linux-image-virtual brings already install. noble's carries it in linux-modules-extra, which only
  # linux-image-extra-virtual follows, and that pulls linux-image-generic: linux-firmware and the microcode, 711 MB nobody
  # in a VM uses, downloaded on the first boot before the guest agent starts (w6402: at 0.3 MB/s from the archive it took
  # longer than install's 20 minute wait). So the extra package is noble's only.
  case "$VM_OS_RELEASE" in noble) kernel_extra=", linux-image-extra-virtual" ;; *) kernel_extra="" ;; esac
  if [ -n "$VM_APT_MIRROR" ]; then
    apt_mirror_yaml=$'apt:\n  primary:\n    - arches: [default]\n      uri: '"$VM_APT_MIRROR"$'\n'
  fi
  cat <<EOF
#cloud-config
# $FFF_VM_MARK. Generated by install.sh; read once, at the first boot of instance $instance_id.
hostname: $VM_NAME
timezone: $VM_TIMEZONE
ssh_pwauth: false
disable_root: true
users:
  - name: $VM_ADMIN_USER
    gecos: FF Factory VM admin
    groups: [sudo]
    shell: /bin/bash
    lock_passwd: true
    sudo: ["ALL=(ALL) NOPASSWD:ALL"]
    ssh_authorized_keys:
$keys
${apt_mirror_yaml}package_update: true
package_upgrade: $VM_FIRST_BOOT_UPGRADE
# When the upgrade brought a new kernel, cloud-init reboots once into it before runcmd, so i6300esb matches the kernel.
packages: [qemu-guest-agent, unattended-upgrades, nftables, jq, curl$kernel_extra]
package_reboot_if_required: $VM_FIRST_BOOT_UPGRADE
write_files:
  # The i6300esb watchdog (the domain's <watchdog action='reset'>), driven by PID 1: a hung kernel or PID 1 stops
  # petting it and the VM is reset 30 s later. A shutdown that hangs is reset after 10 minutes.
  - path: /etc/modules-load.d/fff-watchdog.conf
    content: |
      i6300esb
  - path: /etc/systemd/system.conf.d/60-fff-watchdog.conf
    content: |
      [Manager]
      RuntimeWatchdogSec=30s
      RebootWatchdogSec=10min
  # Ubuntu blacklists watchdog drivers, and systemd-modules-load honours the blacklist, so modules-load.d alone left
  # i6300esb unloaded on every boot after the first (measured in CI). An explicit modprobe loads it; then PID 1 is
  # re-executed if it started before the device existed.
  - path: /etc/systemd/system/fff-watchdog-arm.service
    content: |
      [Unit]
      Description=fff-vm: make sure PID 1 drives the watchdog device
      After=systemd-modules-load.service
      [Service]
      Type=oneshot
      ExecStart=/bin/sh -c 'modprobe i6300esb; for i in \$(seq 20); do [ -e /dev/watchdog0 ] && break; sleep 1; done; [ "\$(cat /sys/class/watchdog/watchdog0/state 2>/dev/null)" = active ] || systemctl daemon-reexec; sleep 2; echo "watchdog0: \$(cat /sys/class/watchdog/watchdog0/state 2>/dev/null || echo missing)"'
      [Install]
      WantedBy=multi-user.target
  # Security updates every day; the host reboots the VM afterwards (fff-vm nightly at $NIGHTLY_TIME $NIGHTLY_TZ).
  - path: /etc/apt/apt.conf.d/20auto-upgrades
    content: |
      APT::Periodic::Update-Package-Lists "1";
      APT::Periodic::Unattended-Upgrade "1";
  - path: /etc/apt/apt.conf.d/52fff-unattended-upgrades
    content: |
      // fff-vm: the host's nightly cycle reboots the VM after the upgrades; never in the middle of the day.
      Unattended-Upgrade::Automatic-Reboot "false";
      Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
      Unattended-Upgrade::Remove-Unused-Dependencies "true";
  - path: /etc/systemd/system/apt-daily.timer.d/60-fff.conf
    content: |
      [Timer]
      OnCalendar=
      OnCalendar=*-*-* $update_at:00 $NIGHTLY_TZ
      RandomizedDelaySec=10m
  - path: /etc/systemd/system/apt-daily-upgrade.timer.d/60-fff.conf
    content: |
      [Timer]
      OnCalendar=
      OnCalendar=*-*-* $upgrade_at:00 $NIGHTLY_TZ
      RandomizedDelaySec=10m
  - path: /etc/fff-vm-guest.env
    content: |
      # From the host's install.sh: what the guest scripts (deploy/vm/guest) need to know about the host side.
      FFF_HOST_IP=$NET_HOST_IP
      FFF_VM_IP=$NET_VM_IP
      FFF_PORTAL_PORT=$PORTAL_PORT
      FFF_ADMIN_USER=$VM_ADMIN_USER
runcmd:
  - [modprobe, i6300esb]
  - [systemctl, daemon-reload]
  - [systemctl, start, qemu-guest-agent]
  - [systemctl, enable, --now, fff-watchdog-arm.service]
  - [systemctl, restart, apt-daily.timer, apt-daily-upgrade.timer]
final_message: "fff-vm: cloud-init finished after \$UPTIME s"
EOF
}
