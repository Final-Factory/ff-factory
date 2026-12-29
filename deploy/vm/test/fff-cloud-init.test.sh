#!/usr/bin/env bash
# cloud_init_user_data and load_conf validation for VM_FIRST_BOOT_UPGRADE and VM_APT_MIRROR (w11831).
# No root, no network: run by lint.sh.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
H=deploy/vm/host
fail() { echo "FAIL: $*"; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# shellcheck source=../host/lib.sh
. "$H/lib.sh"

# ---- 1. Default fff-vm.conf.example: production behavior intact
(
  LOAD_CONF_PARTIAL=1 load_conf "$H/fff-vm.conf.example"
  [ "$VM_FIRST_BOOT_UPGRADE" = true ] || fail "default VM_FIRST_BOOT_UPGRADE is '$VM_FIRST_BOOT_UPGRADE', want true"
  [ -z "$VM_APT_MIRROR" ] || fail "default VM_APT_MIRROR is '$VM_APT_MIRROR', want empty"
  out=$(cloud_init_user_data "fff-portal-20261229" "      - ssh-ed25519 AAAA-test root@host")
  printf '%s\n' "$out" | matches -xF 'package_update: true' || fail "default: missing package_update: true"
  printf '%s\n' "$out" | matches -xF 'package_upgrade: true' || fail "default: missing package_upgrade: true"
  printf '%s\n' "$out" | matches -xF 'package_reboot_if_required: true' || fail "default: missing package_reboot_if_required: true"
  if printf '%s\n' "$out" | matches -xF 'apt:'; then fail "default: unexpected apt: mirror block"; fi
  printf '%s\n' "$out" | matches -xF 'packages: [qemu-guest-agent, unattended-upgrades, nftables, jq, curl]' || fail "default resolute: unexpected packages line"
  printf '%s\n' "$out" | matches -xF '      OnCalendar=*-*-* 10:30:00 UTC' || fail "default: apt-daily update_at wrong"
  printf '%s\n' "$out" | matches -xF '      OnCalendar=*-*-* 11:00:00 UTC' || fail "default: apt-daily-upgrade upgrade_at wrong"
)

# ---- 2. CI fast mode: VM_FIRST_BOOT_UPGRADE=false + VM_APT_MIRROR set
cat >"$tmp/fast.conf" <<'EOF'
VM_DISK_MODE=qcow2
VM_FIRST_BOOT_UPGRADE=false
VM_APT_MIRROR=http://azure.archive.ubuntu.com/ubuntu/
EOF
(
  load_conf "$tmp/fast.conf"
  out=$(cloud_init_user_data "fff-portal-ci" "      - ssh-ed25519 AAAA-ci root@host")
  printf '%s\n' "$out" | matches -xF 'apt:' || fail "fast: missing apt: block"
  printf '%s\n' "$out" | matches -xF '      uri: http://azure.archive.ubuntu.com/ubuntu/' || fail "fast: missing mirror uri"
  printf '%s\n' "$out" | matches -xF 'package_update: true' || fail "fast: missing package_update: true"
  printf '%s\n' "$out" | matches -xF 'package_upgrade: false' || fail "fast: missing package_upgrade: false"
  printf '%s\n' "$out" | matches -xF 'package_reboot_if_required: false' || fail "fast: missing package_reboot_if_required: false"
  printf '%s\n' "$out" | matches -xF 'packages: [qemu-guest-agent, unattended-upgrades, nftables, jq, curl]' || fail "fast: missing packages"
  # Validate YAML if PyYAML is available.
  if python3 -c 'import yaml' 2>/dev/null; then
    printf '%s\n' "$out" | python3 -c '
import sys, yaml
doc = yaml.safe_load(sys.stdin)
assert doc["apt"]["primary"] == [{"arches": ["default"], "uri": "http://azure.archive.ubuntu.com/ubuntu/"}], doc["apt"]
assert doc["package_update"] is True
assert doc["package_upgrade"] is False
assert doc["package_reboot_if_required"] is False
assert "qemu-guest-agent" in doc["packages"]
'
  fi
)

# ---- 3. noble includes linux-image-extra-virtual
cat >"$tmp/noble.conf" <<'EOF'
VM_DISK_MODE=qcow2
VM_OS_RELEASE=noble
EOF
(
  load_conf "$tmp/noble.conf"
  out=$(cloud_init_user_data "fff-portal-noble" "      - ssh-ed25519 AAAA-noble root@host")
  printf '%s\n' "$out" | matches -xF 'packages: [qemu-guest-agent, unattended-upgrades, nftables, jq, curl, linux-image-extra-virtual]' || fail "noble: missing linux-image-extra-virtual"
)

# ---- 4. load_conf rejects invalid VM_FIRST_BOOT_UPGRADE and VM_APT_MIRROR
for bad in 'VM_FIRST_BOOT_UPGRADE=yes' 'VM_FIRST_BOOT_UPGRADE=0' 'VM_FIRST_BOOT_UPGRADE=' \
  'VM_APT_MIRROR=ftp://mirror.example/ubuntu' 'VM_APT_MIRROR="http://mirror.example/ubuntu extra"'; do
  printf 'VM_DISK_MODE=qcow2\n%s\n' "$bad" >"$tmp/bad.conf"
  if (load_conf "$tmp/bad.conf") >/dev/null 2>&1; then
    fail "load_conf accepted invalid setting: $bad"
  fi
done

echo "fff-cloud-init: ok"
