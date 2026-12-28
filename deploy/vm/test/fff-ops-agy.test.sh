#!/usr/bin/env bash
# The operations worker on the Antigravity CLI in its real sandbox (w11734, docs/ops-worker.md): the guest's own scripts,
# account, scratch file system, fff-ops@.service and fff-ops.socket as install.sh sets them up, the pinned agy that
# fff-ops-agy downloads, and the portal's own code (fff-ops-agy.driver.ts) with a stand-in for Google. It changes no
# setting of anyone and needs no sign-in, so it cannot cover Google's side or the portal's choice of CLI (opsRun).
# Needs root, systemd, jq and node with the repository's node_modules. It makes accounts and system units, so it runs only on
# a throwaway machine (.github/workflows/ops-socket.yml) and refuses one that has the worker already:
#   sudo --preserve-env=PATH deploy/vm/test/fff-ops-agy.test.sh
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
fail() { echo "FAIL: $*"; exit 1; }
[ "$(id -u)" = 0 ] || fail "run as root (sudo), on a throwaway machine"
user=${SUDO_USER:?run it with sudo, as the account that will connect}
group=$(id -gn "$user")
if id fff-ops >/dev/null 2>&1 || [ -e /srv/fff ] || [ -e /srv/fff-ops ] || [ -e /usr/local/lib/fff ]; then
  fail "this machine has the operations worker or the portal already: throwaway machines only"
fi
path=$PATH # lib.sh sets its own, without node
guest=deploy/vm/guest
# shellcheck source=deploy/vm/guest/lib.sh
DRY_RUN=0 . "$guest/lib.sh"
# shellcheck source=deploy/vm/guest/fff.conf.example
. "$guest/fff.conf.example"

echo "--- as install.sh: scripts, account, scratch, units, agy"
install_scripts "$guest" >/dev/null
install -d -m 0755 "$FFF_ROOT"
useradd --system --user-group --home-dir "$OPS_ROOT/home" --no-create-home --shell /bin/bash "$OPS_USER"
install -d -m 0700 "$(dirname "$OPS_IMAGE")"
fallocate -l "${OPS_DISK_MB}M" "$OPS_IMAGE"
mkfs.ext4 -q -F -m 0 -L fff-ops "$OPS_IMAGE"
units=/etc/systemd/system
render_unit "$guest/units/fff-ops-scratch.service.in" OPS_DISK_MB OPS_ROOT OPS_IMAGE OPS_USER "OPS_IMAGE_DIR=$(dirname "$OPS_IMAGE")" "OPS_ROOT_PARENT=$(dirname "$OPS_ROOT")" >"$units/fff-ops-scratch.service"
resolvers=$(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf | paste -sd' ' -)
render_unit "$guest/units/fff-ops@.service.in" OPS_USER FFF_LIB OPS_ROOT FFF_ROOT OPS_ALLOW_NETS "RESOLVERS=$resolvers" OPS_MEMORY_MAX OPS_RUNTIME_MAX >"$units/fff-ops@.service"
cp "$guest/units/fff-ops.socket" "$units/fff-ops.socket"
# The one difference from the VM: the socket belongs to the account that runs the driver, not to the portal's fff.
install -d "$units/fff-ops.socket.d"
printf '[Socket]\nSocketUser=%s\nSocketGroup=%s\n' "$user" "$group" >"$units/fff-ops.socket.d/ci.conf"
systemctl daemon-reload
systemctl start fff-ops-scratch.service fff-ops.socket
"$FFF_LIB/fff-ops-agy" server/uvGhPin.ts

address=$(ip -4 -o route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
ping -c1 -W2 "$address" >/dev/null || fail "$address, this machine's own, answers no ping: the network check would prove nothing"

echo "--- the driver"
status=0
sudo -u "$user" env PATH="$path" node deploy/vm/test/fff-ops-agy.driver.ts /run/fff-ops/claude.sock "$address" || status=$?
if [ "$status" != 0 ]; then
  journalctl --no-pager -o short-precise -n 60 -t fff-ops || true
  systemctl status --no-pager 'fff-ops@*' fff-ops.socket || true
  fail "the driver failed (above)"
fi
[ "$(stat -c '%U %a' "$OPS_ROOT/scratch/ci.txt")" = "$OPS_USER 600" ] || fail "the scratch file is not $OPS_USER's own: $(stat -c '%U %a' "$OPS_ROOT/scratch/ci.txt")"
[ ! -e /usr/local/fff-ops-ci ] && [ ! -e "$FFF_ROOT/fff-ops-ci" ] || fail "it wrote outside its scratch"
agydir=$OPS_ROOT/home/.gemini/antigravity-cli
grep -qF w11734-listed-through-the-relay "$agydir/mcp/portal/probe.json" || fail "agy did not list the portal's tools through the relay"
if grep -rhF 'failed to verify certificate' "$agydir/log"; then fail "agy does not trust the run's certificate everywhere (above)"; fi
# The sign-in file is there (the placeholder), and the real one is in no file and not in the unit's log.
[ -n "$(find "$OPS_ROOT/home/.gemini" -name antigravity-oauth-token)" ] || fail "no sign-in file: the search below would prove nothing"
if grep -rlF w11734-real-sign-in "$OPS_ROOT"; then fail "the real sign-in is in the sandbox's files (above)"; fi
if journalctl --no-pager -t fff-ops | matches -F w11734-real-sign-in; then fail "the real sign-in is in the unit's log"; fi
echo "fff-ops-agy.test.sh: pass"
