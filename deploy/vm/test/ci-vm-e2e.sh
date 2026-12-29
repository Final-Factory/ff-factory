#!/usr/bin/env bash
# commands for the guest are single-quoted on purpose: they expand there
# shellcheck disable=SC2016
# End-to-end test of the portal VM's host and guest scripts, on a THROWAWAY Ubuntu machine with KVM (CI's
# ubuntu-24.04 and ubuntu-26.04 runners). Never on the FFBox host or any machine that matters: it installs libvirt, creates and
# destroys a VM, loads an nftables table and resets the VM on purpose.
#
#   sudo deploy/vm/test/ci-vm-e2e.sh qcow2|zvol      (from the repository root, as root)
#
# What it proves, in order: a missing token stops the install before any change, the host install (twice: idempotent), the isolation (who reaches whom), the watchdog
# armed in the guest, the guest install and the portal's health, an update (build beside, drain, switch, verify), an
# automatic rollback of a broken update, the health restart of a hung server, the nightly drain + cold restart +
# snapshot, a size change in fff-vm.conf applied by the nightly and one it goes back from, the hang detection's reset,
# the watchdog device's reset, and the uninstall.
set -o errexit -o nounset -o pipefail
MODE=${1:?qcow2 or zvol}
# fast (the default: pull requests, main): the watch, health and update-verify timers short, so the scenarios that wait
# on them take seconds; set only here, in the test's own settings and drop-ins, never in the shipped defaults.
# production (nightly): the shipped defaults, as the FFBox host runs them (deploy/vm/host/fff-vm.conf.example,
# deploy/vm/guest/fff.conf.example, the units as installed).
TIMING=${CI_TIMING:-fast}
case "$TIMING" in fast | production) ;; *) echo "CI_TIMING is fast or production" >&2; exit 2 ;; esac
cd "$(dirname "$0")/../../.."
ROOT=$PWD
[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 1; }
[ -n "${CI:-}" ] || [ "${FFF_E2E_I_AM_A_THROWAWAY:-}" = yes ] || { echo "refusing outside CI (set FFF_E2E_I_AM_A_THROWAWAY=yes on a throwaway machine)"; exit 1; }

step() { printf '\n==== %s %s\n' "$(date -u +%T)" "$*"; }
fail() {
  echo "FAIL: $*"
  # What names the cause, read without ssh (w5608: a 900 s wait on ssh into the guest ended with only "not within").
  if [ -x /usr/local/sbin/fff-vm ] && virsh domstate "$VM" >/dev/null 2>&1; then
    echo "---- fff-vm status"
    /usr/local/sbin/fff-vm status 2>&1 || true
    echo "---- the host's watch and events (last 40 lines)"
    journalctl --no-pager -u fff-vm-watch -u fff-vm-events | grep -v 'Deactivated successfully\|Starting fff-vm-watch\|Finished fff-vm-watch' | tail -n 40 || true
    echo "---- fff-vm guest-logs (through the guest agent)"
    timeout 180 /usr/local/sbin/fff-vm guest-logs 2>&1 || true
  fi
  exit 1
}
# matches ARGS...: grep that reads all of its input. "grep -q" stops at the first match, and the writer of a pipe into it
# then dies of SIGPIPE, which pipefail turns into a failure (nft 1.1 on Ubuntu 26.04 hit it).
matches() { grep "$@" >/dev/null; }
VM=fff-portal
IP=10.213.41.10
HOSTIP=10.213.41.1
g() { /usr/local/sbin/fff-vm ssh "$@"; }
# The bundle's main must be HEAD. On a push to main the checkout IS main (git refuses to force-move the branch a worktree
# has checked out, which failed every main run from #108 to w505), and it is already HEAD.
main_at_head() { [ "$(git -C "$ROOT" branch --show-current)" = main ] || git -C "$ROOT" branch -f main HEAD; }
# Read in the guest: only there, on the tailnet and signed in does the health check name the commit (w10947).
health() { g 'curl -fsS -m 10 http://127.0.0.1:8790/api/health'; }
wait_for() { # SECONDS DESCRIPTION CMD...
  local secs=$1 what=$2 t0 p0
  shift 2
  t0=$(date +%s)
  until p0=$(date +%s); "$@" >/dev/null 2>&1; do
    [ $(($(date +%s) - p0)) -lt 15 ] || echo "  $what: one check took $(($(date +%s) - p0)) s"
    [ $(($(date +%s) - t0)) -lt "$secs" ] || fail "$what: not within $secs s"
    sleep 5
  done
  echo "ok: $what ($(($(date +%s) - t0)) s)"
}
boot_id() { g cat /proc/sys/kernel/random/boot_id; }
# rebooted_since BOOT_ID: the guest answers with another boot id. Each look has 20 s: an ssh that is open when the VM
# is reset can hear nothing more and wait on TCP for minutes (hang detection took 382-988 s in 6 of 61 runs, against
# 99-120 s in the rest; w636).
rebooted_since() {
  local now
  now=$(timeout 20 /usr/local/sbin/fff-vm ssh cat /proc/sys/kernel/random/boot_id 2>/dev/null) && [ -n "$now" ] && [ "$now" != "$1" ]
}
sha_of() { health | jq -r .sha; }
runs_commit() { [ "$(sha_of)" = "$1" ]; }

step "host dry run before anything is installed"
mkdir -p /etc/fff-vm
# Use the runner host's Ubuntu apt mirror (on GitHub's Azure runners: http://azure.archive.ubuntu.com/ubuntu/) so the
# guest does not stall behind archive.ubuntu.com throttling (w11831: 229 kB/s took 19m37s and timed out install.sh's
# 20-minute guest-agent wait). Fall back to azure.archive.ubuntu.com in CI if the host uses archive.ubuntu.com.
ci_apt_mirror=$(awk '/^URIs:/ && $2 ~ /^https?:\/\// && $2 !~ /security\.ubuntu\.com/ {print $2; exit}' /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null || true)
case "$ci_apt_mirror" in
  "" | *://archive.ubuntu.com/*) ci_apt_mirror=http://azure.archive.ubuntu.com/ubuntu/ ;;
esac
# The answers install.sh would ask for (answers.sh), stored as a person's first run stores them; no Tailscale or GitHub
# in CI. The ntfy URL points nowhere, so CI's resets send no real alerts.
cat >/etc/fff-vm/fff-vm.conf <<EOF
VM_DISK_MODE=$MODE
VM_ZVOL_PARENT=fffci/fff-vm
VM_ZFS_MOUNTPOINT=/fffci/fff-vm
VM_TIMEZONE=America/Denver
PORTAL_OWNER_NAME=CI
GUEST_TAILSCALE=skip
GUEST_GITHUB=skip
# No Tailscale in CI, so nothing of the path from the internet to the portal can be checked here (fff-vm-path.test.sh does).
PW_CHECKS=off
GUEST_BACKUP_SSH_TARGET=
# The sizes are the defaults (D12: 2 vCPUs, 4 GiB), so CI boots the size the FFBox host runs; only the disk is small.
VM_DISK_GB=16
VM_APT_MIRROR=$ci_apt_mirror
$(if [ "$TIMING" = fast ]; then printf 'VM_FIRST_BOOT_UPGRADE=false\nWATCH_INTERVAL_SEC=10\nWATCH_FAILS_BEFORE_RESET=2\nWATCH_BOOT_GRACE_SEC=90\n'; fi)
NIGHTLY_MODE=always
# The nightly timer half a day from now: the steps run fff-vm nightly --now themselves, and the default 12:00 UTC fired a real
# nightly in the hang-detection step of a run that crossed noon, a reboot the watch did not make (w5538, run 45605794807).
NIGHTLY_TIME=$(date -u -d '+12 hours' +%H:%M)
NIGHTLY_TZ=UTC
SNAPSHOTS_KEEP=2
EOF
if [ "$MODE" = zvol ]; then
  apt-get install -y -q zfsutils-linux >/dev/null
  modprobe zfs
  truncate -s 80G /var/tmp/fffci.img
  zpool create -f fffci /var/tmp/fffci.img
fi
ssh-keygen -q -t ed25519 -N '' -C ci-admin -f /root/ci-admin
cp /root/ci-admin.pub /etc/fff-vm/admin_authorized_keys
echo 'https://127.0.0.1:9/fff-ci' >/etc/fff-vm/ntfy-url
chmod 600 /etc/fff-vm/ntfy-url
deploy/vm/host/install.sh --dry-run
if [ -e /var/lib/fff-vm/manifest ] || [ -e /usr/local/sbin/fff-vm ] || nft list table inet fff_vm >/dev/null 2>&1; then
  fail "the dry run changed something"
fi
echo "ok: the dry run changed nothing"

step "a missing answer stops the install before it changes anything"
# The owner's name is the required answer left out here (w1078: the Claude subscription token it was is gone).
sed -i '/^PORTAL_OWNER_NAME=/d' /etc/fff-vm/fff-vm.conf
conf_before=$(sha256sum /etc/fff-vm/fff-vm.conf)
rc=0
deploy/vm/host/install.sh --yes >/tmp/no-answer.log 2>&1 || rc=$?
cat /tmp/no-answer.log
[ "$rc" = 2 ] || fail "a run without the owner's name exited $rc, not 2"
matches 'PORTAL_OWNER_NAME' /tmp/no-answer.log || fail "the refusal does not name the missing owner name"
if [ -e /var/lib/fff-vm/manifest ] || [ -e /usr/local/sbin/fff-vm ] || nft list table inet fff_vm >/dev/null 2>&1 ||
  dpkg -l libvirt-daemon-system 2>/dev/null | grep '^ii' >/dev/null || [ "$(sha256sum /etc/fff-vm/fff-vm.conf)" != "$conf_before" ]; then
  fail "the refused run changed something"
fi
echo "ok: refused before any change, naming what is missing"
echo 'PORTAL_OWNER_NAME=CI' >>/etc/fff-vm/fff-vm.conf
# The stored answers a person's first run leaves (answers.sh): root's, 0700.
install -d -m 0700 /etc/fff-vm/secrets

step "host install"
deploy/vm/host/install.sh --host-only --wait
/usr/local/sbin/fff-vm status
nft list table inet fff_vm | matches 'fff-vm: FF Factory portal VM' || fail "firewall table"
! pgrep -af dnsmasq | matches fff-isolated || fail "a dnsmasq serves the VM's network"
default_before=$(virsh net-info default 2>/dev/null | awk '/^Autostart:/ {print $2}' || true)
echo "MEASURE manifest: $(tr '\n' ' ' </var/lib/fff-vm/manifest)"
# shellcheck disable=SC1091
. /etc/os-release
echo "MEASURE host: $PRETTY_NAME, kernel $(uname -r); $(virsh version --daemon 2>/dev/null | grep -E 'library|hypervisor' | tr -s ' ' | tr '\n' ';'); $(nft --version); AppArmor $(dpkg-query -W -f='${Version}' apparmor 2>/dev/null)"
qpid=$(cat /run/libvirt/qemu/$VM.pid)
echo "MEASURE qemu process: user $(ps -o user= -p "$qpid"), AppArmor $(cat "/proc/$qpid/attr/current" 2>/dev/null || echo none)"
echo "libvirt default network autostart after install: ${default_before:-none}"

step "host install again: idempotent, the VM keeps running"
pid1=$(cat /run/libvirt/qemu/$VM.pid)
# As on Loth2400 (w497), where --no-install-recommends left it uncreated: the install must make it, or the VM's next
# start (the nightly cold restart below) fails on "Failed to create file '/var/lib/libvirt/dnsmasq/virbr-fff.macs.new'".
rm -rf /var/lib/libvirt/dnsmasq
deploy/vm/host/install.sh --host-only 2>&1 | tee /tmp/second-install.log
[ "$(cat /run/libvirt/qemu/$VM.pid)" = "$pid1" ] || fail "the second install restarted the VM"
[ -d /var/lib/libvirt/dnsmasq ] || fail "the install did not create /var/lib/libvirt/dnsmasq"

step "first boot: cloud-init, the watchdog"
wait_for 900 "ssh as the admin user" g true
# 0 done, 2 done with recoverable warnings, 1 failed.
wait_for 900 "cloud-init done" g 'cloud-init status --wait >/dev/null; test $? -ne 1'
g cloud-init status --long || true
g 'cat /etc/apt/sources.list.d/ubuntu.sources' | matches -F "$ci_apt_mirror" || fail "cloud-init did not configure VM_APT_MIRROR ($ci_apt_mirror)"
echo "ok: cloud-init configured apt mirror ($ci_apt_mirror)"
# The reboot cloud-init asks for after its first upgrade is not a hang: the watch's boot grace starts again on it
# (w5608: it reset the guest 11 s into that reboot, CI run 45567844311).
first_boot_watch=$(journalctl -u fff-vm-watch --no-pager)
if grep 'resetting' <<<"$first_boot_watch"; then fail "the watch reset the guest during its first boot"; fi
grep 'booting (' <<<"$first_boot_watch" | tail -n 3 || true
echo "ok: the watch left the first boot alone"
wait_for 300 "watchdog0 armed by PID 1" g 'test "$(cat /sys/class/watchdog/watchdog0/state)" = active'
g 'cat /sys/class/watchdog/watchdog0/identity /sys/class/watchdog/watchdog0/timeout'

step "isolation"
g 'curl -fsS -m 20 -o /dev/null https://github.com' || fail "the VM cannot reach the internet"
echo "ok: the VM reaches the internet"
g "timeout 5 bash -c '</dev/tcp/$HOSTIP/22'" && fail "the VM reached the host's sshd on its bridge address"
echo "ok: the VM does not reach the host's sshd ($HOSTIP:22)"
lan=$(ip -4 route get 1.1.1.1 | awk '{for (i=1;i<=NF;i++) if ($i=="src") print $(i+1)}')
g "timeout 5 bash -c '</dev/tcp/$lan/22'" && fail "the VM reached the host's LAN address $lan:22"
echo "ok: the VM does not reach the host's LAN address ($lan:22)"
gw=$(ip -4 route show default | awk '{print $3; exit}')
g "timeout 5 bash -c '</dev/tcp/$gw/53' || timeout 5 bash -c '</dev/tcp/$gw/80'" && fail "the VM reached the LAN gateway $gw"
echo "ok: the VM does not reach the LAN gateway ($gw)"
runuser -u nobody -- timeout 5 bash -c "</dev/tcp/$IP/22" && fail "a non-root host account reached the VM"
echo "ok: a non-root account on the host does not reach the VM"
if command -v docker >/dev/null; then
  # FFBox's Docker is rootless: its containers' processes are FFBox's own uids on the host, never root. The runner's
  # Docker is rootful, so a non-root --user stands in for that; a bridged container is forwarded through the host.
  # busybox nc -w bounds the connect itself (a shell's /dev/tcp waited out the kernel's 2-minute connect timeout).
  docker run --rm --network host --user 1000:1000 busybox:stable nc -w 3 "$IP" 22 </dev/null &&
    fail "a non-root container on the host's network reached the VM"
  docker run --rm busybox:stable nc -w 3 "$IP" 22 </dev/null && fail "a bridged container reached the VM"
  echo "ok: containers (non-root on the host's network, and bridged) do not reach the VM"
fi
nft list table inet fff_vm | grep -E 'counter packets [1-9]' || true

step "guest install, from the host (install.sh --guest-only: the stored answers, no questions)"
main_at_head
git -C "$ROOT" bundle create /tmp/ff.bundle HEAD main
t0=$(date +%s)
deploy/vm/host/install.sh --guest-only --yes --guest-repo-bundle /tmp/ff.bundle 2>&1 | tee /tmp/guest-install.log
echo "MEASURE guest install (packages, npm ci, web build, start, settings) in a $(g nproc)-vCPU VM: $(($(date +%s) - t0)) s"
# Every Claude process runs on a vault token (w1078): no token file, and config.json names no Claude credential.
g 'sudo test ! -e /srv/fff/secrets/claude-oauth-token' || fail "the install made the retired Claude token file"
g 'sudo jq -e ".ownerName == \"CI\" and .claudeTokenFile == null and .claudeEnv == null" /srv/fff/config/config.json' >/dev/null ||
  fail "config.json was not set: $(g 'sudo jq -c "{ownerName, claudeAccounts}" /srv/fff/config/config.json')"
matches 'Tailscale: skipped' /tmp/guest-install.log || fail "the end of the install does not list the skipped Tailscale join"
echo "ok: the guest is set up from the host, config.json set and holding no Claude credential"
# The machines' ssh (w537): the guest install wrote the portal account's aliases and pinned host keys (machines.ssh).
# No machine answers here: each is pinned anyway, and nothing is accepted on first use.
out=$(g 'sudo -H -u fff /usr/local/lib/fff/fff-machine-ssh --check' 2>&1 || true)
echo "$out"
for m in m3 m5 Loth2800 beast; do
  printf '%s\n' "$out" | matches "^$m: alias ok; known_hosts: pinned; tailnet: no answer" || fail "fff-machine-ssh: $m is not set up after the guest install"
done
[ "$(g 'sudo stat -c "%a %U" /srv/fff/home/.ssh/config /srv/fff/home/.ssh/known_hosts' | sort -u)" = "600 fff" ] || fail "the portal's ssh config or known_hosts is not 0600 fff"
if printf '%s' "$out" | matches 'PRIVATE KEY'; then fail "fff-machine-ssh printed a private key"; fi
echo "ok: the portal's ssh aliases and pinned host keys for the machines"
# An installed machine's host keys are pinned in the portal's own ~/.ssh/known_hosts2 (w568, server/machineSsh.ts): the
# guest's ssh must read it by default, beside known_hosts.
ukh=$(g 'sudo -H -u fff ssh -G no-such-machine.invalid' | awk '$1 == "userknownhostsfile"')
echo "MEASURE the portal account's ssh known_hosts files: $ukh"
printf '%s
' "$ukh" | matches '/srv/fff/home/.ssh/known_hosts2' || fail "the guest's ssh does not read ~/.ssh/known_hosts2"
[ "$MODE" != zvol ] || [ "$(zfs get -H -o value mountpoint fffci/fff-vm)" = /fffci/fff-vm ] || fail "the dataset's mountpoint is not the stored answer"
g 'printf "BASE_REPO_URL=https://github.com/Final-Factory/ff-factory.git\nBASE_BRANCH=main\n" | sudo tee -a /etc/fff/fff.conf'
if [ "$TIMING" = fast ]; then
  # A new release has 45 s to answer; a hung server is restarted after 2 failed checks 10 s apart, 20 s after its start,
  # and killed 15 s after SIGTERM. The same code paths as the defaults (5 min, 4 x 30 s, 300 s, 75 s), sooner.
  g 'printf "UPDATE_VERIFY_SEC=45\nHEALTH_FAILS_BEFORE_RESTART=2\nHEALTH_START_GRACE_SEC=20\n" | sudo tee -a /etc/fff/fff.conf'
  g 'sudo mkdir -p /etc/systemd/system/fff-health.timer.d /etc/systemd/system/fff-portal.service.d &&
     printf "[Timer]\nOnUnitActiveSec=10s\n" | sudo tee /etc/systemd/system/fff-health.timer.d/ci-fast.conf >/dev/null &&
     printf "[Service]\nTimeoutStopSec=15\n" | sudo tee /etc/systemd/system/fff-portal.service.d/ci-fast.conf >/dev/null &&
     sudo systemctl daemon-reload && sudo systemctl restart fff-health.timer'
fi
wait_for 120 "the portal answers the host" health
health
[ "$(sha_of)" = "$(git -C "$ROOT" rev-parse --short=7 HEAD)" ] || fail "the portal runs $(sha_of), not HEAD"
g 'sudo fffctl status'
# Production timing only: the idle memory needs a minute to settle; the fast run measures it at once.
[ "$TIMING" != production ] || sleep 60
g 'echo "MEASURE guest memory (MiB), portal idle with empty data:"; free -m; echo "MEASURE node server RSS (KiB): $(ps -o rss= -p $(systemctl show -p MainPID --value fff-portal))"; echo "MEASURE release on disk: $(sudo sh -c "du -sh /srv/fff/app/releases/*/" | head -n 1)"; echo "MEASURE npm cache: $(sudo du -sh /var/lib/fff-build/.npm | cut -f1)"; echo "MEASURE bare repo: $(sudo du -sh /srv/fff/app/repo.git | cut -f1)"; echo "MEASURE root filesystem:"; df -h /'
deploy/vm/host/install.sh --guest-only --yes --guest-repo-bundle /tmp/ff.bundle 2>&1 | tail -n 12
echo "ok: the guest install ran twice"
g 'sudo fffctl base-clone' && g 'sudo systemctl start fff-base-refresh.service && sudo journalctl -u fff-base-refresh -n 3 --no-pager'
g 'sudo nft list table inet fff_guest' >/dev/null || fail "the guest's firewall table"
# config.json to read (w1078): every setting, no secret; the check names what holds one, by key only.
out=$(g 'sudo fffctl config')
printf '%s' "$out" | jq -e '.ownerName == "CI"' >/dev/null || fail "fffctl config does not show the settings: $out"
out=$(g 'sudo fffctl config --check') || fail "fffctl config --check says config.json holds a secret: $out"
echo "$out"
printf '%s' "$out" | matches '^config.json: no secret' || fail "fffctl config --check does not check config.json: $out"
if g 'sudo fffctl claude-token --file /dev/null' >/dev/null 2>&1; then fail "fffctl claude-token still exists (w1078 removed it)"; fi
echo "ok: fffctl config shows the settings, and config.json holds no secret"
# The token vault (w512, docs/vault.md): the key is root's alone and reaches the portal as a descriptor systemd opened
# (OpenFile=, w5506), never as a file the portal's account may read; a value added with fffctl is never printed, sealed on
# disk, and the vault file stays the portal user's.
[ "$(g 'sudo stat -c "%a %U" /etc/fff/vault.key')" = "600 root" ] || fail "the vault key is not 0600 root"
if g 'sudo -u fff cat /etc/fff/vault.key' >/dev/null 2>&1; then fail "the fff user can read the vault key file"; fi
if g 'sudo test -e /run/credentials/fff-portal.service/fff-vault-key'; then fail "the portal still has the vault key as a credential file its account may read (w5506)"; fi
g 'sudo journalctl -u fff-portal.service -b --no-pager -o cat' | matches -F 'vault key: from the descriptor systemd opened (fff-vault-key)' || fail "the portal did not load the vault key from the descriptor systemd opened (w5506): $(g 'sudo journalctl -u fff-portal.service -b --no-pager -o cat | grep "vault key" | tail -n 3')"
# No process of the portal's account reads the key or the portal's memory (w5506): the portal runs an execute-only node,
# which is not dumpable where fs.suid_dumpable is 0 or 2 (1 would leave it dumpable).
[ "$(g 'cat /proc/sys/fs/suid_dumpable')" != 1 ] || fail "fs.suid_dumpable is 1: the portal's execute-only node stays dumpable"
[ "$(g 'sudo stat -c "%a %U" /usr/local/lib/fff/node-portal')" = "111 root" ] || fail "the portal's node is not 0111 root"
[ "$(g 'sudo readlink /proc/$(systemctl show -p MainPID --value fff-portal.service)/exe')" = /usr/local/lib/fff/node-portal ] || fail "the portal does not run the execute-only node"
# A stand-in Claude login in the portal's home (w5841): a person's would sit in the agents' read-write view without
# fff-agent@'s InaccessiblePaths=. A dummy, fff's and 0600 like the real one; removed right after the check.
cicred=/srv/fff/home/.claude/.credentials.json
if g "sudo test -e $cicred"; then cicred=""; else g "sudo -u fff sh -c 'umask 077; echo ci-stand-in-not-a-login >$cicred'"; fi
g 'sudo test -s /srv/fff/data/vapid.json' || fail "the portal wrote no push key (vapid.json), so its fence probe proves nothing"
rc=0; out=$(g 'sudo fffctl fence-check' 2>&1) || rc=$?
[ -z "$cicred" ] || g "sudo rm -f $cicred"
[ "$rc" = 0 ] || fail "fffctl fence-check (w5506): $out"
echo "$out"
for f in environ mem fd; do printf '%s' "$out" | matches -E "^refused: the portal's $f " || fail "the portal's $f is open to its account (w5506): $out"; done
printf '%s' "$out" | matches -E '^refused: the vault key ' || fail "the vault key is open to the portal's account: $out"
printf '%s' "$out" | matches -x 'fence: holds' || fail "fffctl fence-check: $out"
# The portal's agents' own account (w5598, docs/vault.md "In the VM"): the orchestrators, the dispatcher and the judge run
# as fff-agent through fff-agent.socket, in a unit that sees the portal's folders through idmapped views. As fff-agent, the
# key, the portal's environ, mem and fd, a running git stand-in's environ and every fff process's environ are refused.
if ! g 'systemctl is-active fff-agent.socket' | matches -x active; then
  g 'journalctl -u fff-agent-views.service -u fff-agent.socket -n 30 --no-pager -o cat' || true
  fail "fff-agent.socket is not listening (w5598)"
fi
[ "$(g 'sudo stat -c "%a %U %G" /run/fff-agent/claude.sock')" = "600 fff fff" ] || fail "fff-agent.socket is not 0600 fff"
g 'sudo /usr/local/lib/fff/fff-agent-views check' || fail "the agents' views are not mounted, or not shown as fff-agent's"
g 'systemctl show -p Environment fff-portal.service' | matches -F 'FFF_AGENT_SOCKET=/run/fff-agent/claude.sock' || fail "the portal does not name fff-agent.socket"
printf '%s' "$out" | matches -x "== as fff-agent, the portal's agents' account (w5598), outside the portal's process tree" || fail "fence-check did not probe as fff-agent: $out"
printf '%s' "$out" | sed -n '/^== as fff-agent/,$p' >/tmp/agent-fence.out
for f in "the vault key" "the portal's environ" "the portal's mem" "the portal's fd" "the stand-in git or gh child's environ"; do
  matches -F "refused: $f (" /tmp/agent-fence.out || fail "$f is not refused to fff-agent: $(cat /tmp/agent-fence.out)"
done
matches -E '^a stand-in for the portal.s git and gh: pid [0-9]+, as fff; fff itself opens its environ$' /tmp/agent-fence.out || fail "the git stand-in is not open to fff, so its probe proves nothing: $(cat /tmp/agent-fence.out)"
if matches '^OPENED' /tmp/agent-fence.out; then fail "something of the portal's is open to fff-agent: $(cat /tmp/agent-fence.out)"; fi
# From inside an fff-agent@ instance (w5841), where the views show the portal's files as fff-agent's: the login and the
# push key are hidden (InaccessiblePaths=), and it runs in its own pid namespace (PrivatePIDs=).
matches -x '== inside fff-agent@ as fff-agent (w5841)' /tmp/agent-fence.out || fail "fence-check did not probe from inside fff-agent@: $(cat /tmp/agent-fence.out)"
for f in "the vault key" "a Claude login in the portal's home" "the push private key"; do
  matches -F "refused: $f (" /tmp/agent-fence.out || fail "$f is not refused inside fff-agent@: $(cat /tmp/agent-fence.out)"
done
matches -x 'its own pid namespace: yes' /tmp/agent-fence.out || fail "fff-agent@ does not run in its own pid namespace: $(cat /tmp/agent-fence.out)"
echo "ok: inside fff-agent@ a Claude login in the portal's home and the push key are refused, in its own pid namespace"
# A file fff-agent writes through a view is the portal's (fff) on disk, so the portal reads its agents' transcripts.
g 'sudo systemd-run --quiet --wait --collect -p User=fff-agent -p BindPaths=/run/fff-agent-views/claude:/mnt/ci-claude touch /mnt/ci-claude/ci-agent-probe' || fail "fff-agent cannot write Claude Code's folder through its view"
[ "$(g 'sudo stat -c %U /srv/fff/home/.claude/ci-agent-probe')" = fff ] || fail "a file fff-agent wrote through its view is not fff's on disk"
g 'sudo rm -f /srv/fff/home/.claude/ci-agent-probe'
# The launcher through the socket, as the portal's account: OK, then Claude Code, as fff-agent.
cat >/tmp/fff-agent-sock.js <<'EOF'
const net = require('node:net');
const fs = require('node:fs');
const v = fs.readFileSync('/usr/local/lib/fff/ops/claude.version', 'utf8').trim();
const s = net.createConnection({ path: '/run/fff-agent/claude.sock', allowHalfOpen: true });
s.write(JSON.stringify({ v: 1, sdkVersion: v, args: ['--version'], env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ci-dummy-not-a-token' }, cwd: process.argv[2] || '/srv/fff/base', configDir: '/srv/fff/home/.claude' }) + '\n');
s.end();
let out = '';
s.on('data', (d) => (out += d));
s.on('close', () => process.stdout.write(out, () => process.exit(0)));
s.on('error', (e) => process.stdout.write('ERROR ' + e.message, () => process.exit(0)));
setTimeout(() => process.stdout.write(out + ' TIMEOUT', () => process.exit(0)), 30000).unref();
EOF
b64=$(base64 -w0 /tmp/fff-agent-sock.js)
out=$(g "echo $b64 | base64 -d >/tmp/fff-agent-sock.js && sudo -u fff node /tmp/fff-agent-sock.js" || true)
echo "$out"
printf '%s\n' "$out" | head -n 1 | matches -x OK || fail "the agents' launcher did not answer OK: $out"
printf '%s' "$out" | matches 'Claude Code' || fail "Claude Code did not run as the agents' account: $out"
g 'sudo journalctl -t fff-agent --no-pager -n 20 -o cat' | matches -E 'starting Claude Code .* as fff-agent in /srv/fff/base' || fail "the journal does not show Claude Code started as fff-agent"
out=$(g 'sudo -u fff node /tmp/fff-agent-sock.js /etc' || true)
printf '%s' "$out" | matches '^ERR .*not under /srv/fff' || fail "the agents' launcher ran outside the portal's folders: $out"
echo "ok: the portal's agents run as fff-agent, see the portal's folders as their own, write them as fff, and the key, the portal's memory and every fff process's environ are refused to them"
# One real agent turn through the socket (w5651 (e), the lockout review of w5598): the portal's own code (agentAccount.ts)
# and the Agent SDK as fff, against a stand-in for Anthropic's API on 127.0.0.1 (no credential: CI is public). The turn
# calls an in-process MCP tool and writes the memory folder, then a resume and an interrupt (fff-agent-turn.driver.ts).
drv=/srv/fff/app/current/deploy/vm/test/fff-agent-turn.driver.ts
as_portal='sudo -u fff env HOME=/srv/fff/home CLAUDE_CONFIG_DIR=/srv/fff/home/.claude FFF_AGENT_SOCKET=/run/fff-agent/claude.sock FFF_AGENT_SWITCH=/etc/fff/agent-account'
cimem=/srv/fff/data/orchestrator-memory/ci-turn
starts() { g 'sudo journalctl -t fff-agent --no-pager -o cat' | grep -c 'starting Claude Code' || true; }
instances() { g "systemctl list-units 'fff-agent@*' --state=active --no-legend --plain" | grep -c . || true; }
agent_running() { [ "$(instances)" -ge 1 ]; }
no_agent() { [ "$(instances)" = 0 ]; }
turn() { g "$as_portal node $drv turn $cimem /srv/fff/base 2>&1" | grep -E '^(mode|ok|FAIL|alert|session|agent account)' || true; }
# What Claude Code said as fff-agent: its stderr goes to the journal, not to the portal (CI's token is a stand-in).
agent_journal() {
  echo "---- fff-agent's journal (last 60 lines)"
  g "sudo journalctl -t fff-agent -u 'fff-agent@*' --no-pager -n 60 -o cat" || true
  echo "---- Claude Code's folder, on disk and as fff-agent's view"
  g "sudo ls -la /srv/fff/home/.claude /run/fff-agent-views/claude /srv/fff-agent/home" || true
}
turn_ok() { # OUT WHAT
  [ "$(printf '%s\n' "$1" | grep -c '^ok: ')" = 3 ] || { agent_journal; fail "$2: not a turn, a resume and an interrupt: $1"; }
  if printf '%s\n' "$1" | matches -E '^(FAIL|alert):'; then agent_journal; fail "$2: $1"; fi
  [ "$(g "sudo stat -c %U $cimem/ci-agent-turn.md")" = fff ] || fail "$2: the turn's memory note is not fff's on disk"
  g "sudo rm -f $cimem/ci-agent-turn.md"
}
g "sudo -u fff mkdir -p $cimem"
n0=$(starts)
out=$(turn)
echo "$out"
printf '%s\n' "$out" | matches -x 'mode: on; via: socket' || fail "the agent turn did not go through fff-agent.socket: $out"
turn_ok "$out" "an agent turn as fff-agent"
[ $(($(starts) - n0)) -ge 3 ] || fail "the agent turn's three starts are not fff-agent's ($n0 before, $(starts) after)"
sid=$(printf '%s\n' "$out" | sed -n 's/^session: //p')
[ "$(g "sudo find /srv/fff/home/.claude/projects -name '$sid.jsonl' -printf '%u\n'")" = fff ] || fail "the turn's transcript $sid.jsonl is not in the portal's Claude folder as fff's"
echo "ok: a real agent turn ran as fff-agent: an MCP call back to the portal's process, a permission ask, a memory write and a transcript stored as fff's, a resume and an interrupt"
# The portal stopped mid-turn (the review's gap (b)): fff-portal.service stops every fff-agent@ instance (ExecStopPost=,
# ExecStartPre=), so a restarted portal never meets a turn of its old self. Then, with the portal still up, an instance
# ends once the process that started it ends (its socket hangs up): fff-agent-launch's watcher (w5841; before it, 3 of 3
# runs measured one still running 120 s on).
hang() { g "nohup $as_portal node $drv hang $cimem /srv/fff/base >/tmp/ci-hang.out 2>&1 </dev/null &"; }
hang
wait_for 60 "an agent instance mid-turn" agent_running
g 'cat /tmp/ci-hang.out' | matches -x 'hanging' || fail "the hung turn did not start: $(g 'cat /tmp/ci-hang.out')"
pid=$(g 'systemctl show -p MainPID --value fff-portal.service')
g 'sudo systemctl restart fff-portal.service'
wait_for 60 "the portal's restart ended the agent instance mid-turn" no_agent
wait_for 300 "the portal answers after its restart mid-turn" health
g 'sudo pkill -TERM -f "fff-agent-turn[.]driver"' || true
hang
wait_for 60 "a second agent instance mid-turn" agent_running
g 'sudo pkill -TERM -f "fff-agent-turn[.]driver"'
t0=$(date +%s)
until no_agent || [ $(($(date +%s) - t0)) -ge 120 ]; do sleep 5; done
if no_agent; then echo "measured: an agent instance ended $(($(date +%s) - t0)) s after the process that started it ended"; else
  agent_journal
  g "sudo systemctl stop 'fff-agent@*.service'"
  fail "an agent instance still ran 120 s after the process that started it ended (its socket hung up)"
fi
g "sudo journalctl -t fff-agent --no-pager -n 40 -o cat" | matches -F 'the portal hung up: ending Claude Code' || fail "the instance did not end through fff-agent-launch's hang-up watcher"
# The ops worker's switch (the review's (b)): no orchestrator and no person. Off: every agent starts as the portal's
# account and fff-agent.socket stops; warn: as the portal's account, with a check of the socket in the background.
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl agents off 2>&1') || fail "the ops worker's fffctl agents off: $out"
[ "$(g 'systemctl is-active fff-agent.socket' || true)" != active ] || fail "fffctl agents off left fff-agent.socket listening"
n0=$(starts)
out=$(turn)
echo "$out"
printf '%s\n' "$out" | matches -x 'mode: off; via: portal' || fail "with fffctl agents off the turn did not start as the portal's account: $out"
turn_ok "$out" "an agent turn with fffctl agents off"
[ "$(starts)" = "$n0" ] || fail "with fffctl agents off an agent still started as fff-agent"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl agents on 2>&1' || true)
printf '%s' "$out" | matches -F "a person's" || fail "the ops worker turned the agents' account on: $out"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl agents warn 2>&1') || fail "the ops worker's fffctl agents warn: $out"
g 'systemctl is-active fff-agent.socket' | matches -x active || fail "fffctl agents warn did not start fff-agent.socket"
n0=$(starts)
out=$(turn)
echo "$out"
printf '%s\n' "$out" | matches -x 'mode: warn; via: portal' || fail "with fffctl agents warn the turn did not start as the portal's account: $out"
turn_ok "$out" "an agent turn with fffctl agents warn"
printf '%s\n' "$out" | matches -E "^agent account \(warn\): the check passed" || fail "warn's check of fff-agent.socket did not pass: $out"
[ $(($(starts) - n0)) = 1 ] || fail "warn started $(($(starts) - n0)) Claude Codes as fff-agent, not its one check"
g 'sudo fffctl agents default' >/dev/null || fail "fffctl agents default"
g 'sudo fffctl agents status' | matches -F 'switch: none' || fail "fffctl agents default left a switch: $(g 'sudo fffctl agents status')"
g 'systemctl is-active fff-agent.socket' | matches -x active || fail "fff-agent.socket is not listening after fffctl agents default"
g "sudo rm -rf $cimem /tmp/ci-hang.out"
echo "ok: the ops worker turns the agents' account off (agents start as fff, the socket stops) and to warn (as fff, with a check that passed), not on; a person's default puts it back"
out=$(g 'printf "ci-vault-secret-QRST\n" >/tmp/v && sudo fffctl vault add --name ci-env --kind env --env CI_E2E_TOKEN --share anyone --file /tmp/v; rm -f /tmp/v')
echo "$out"
if printf '%s' "$out" | matches 'ci-vault-secret'; then fail "fffctl vault add printed the value"; fi
g 'sudo fffctl vault list' | matches 'key: loaded' || fail "fffctl vault list: the key is not loaded"
if g 'sudo grep -c ci-vault-secret /srv/fff/data/vault.json' >/dev/null 2>&1; then fail "the vault file holds the value in plain text"; fi
[ "$(g 'sudo stat -c "%a %U" /srv/fff/data/vault.json')" = "600 fff" ] || fail "vault.json is not 0600 fff"
out=$(g 'sudo fffctl machine-credential issue ci-m1 --out /tmp/cred && sudo stat -c "%a %U" /tmp/cred && sudo fffctl machine-credential revoke ci-m1; sudo rm -f /tmp/cred')
echo "$out"
printf '%s' "$out" | matches '^600 root$' || fail "the issued machine credential's file is not 0600 root"
if printf '%s' "$out" | matches 'ffm_ci-m1_'; then fail "fffctl machine-credential printed the credential"; fi
g 'sudo fffctl vault remove ci-env' >/dev/null
# A member login's API key (w1415): made through the portal's code as the portal's account, so its files stay the portal's;
# the key is in the 0600 file only.
out=$(g 'sudo fffctl apikey issue ci-key --user ci-member --create-member --out /tmp/ci-key && sudo stat -c "%a %U" /tmp/ci-key /srv/fff/data/users.json /srv/fff/data/api-keys.json && sudo fffctl apikey list && sudo fffctl apikey revoke ci-key; sudo rm -f /tmp/ci-key')
echo "$out"
printf '%s' "$out" | matches -F 'made the member login ci-member' || fail "fffctl apikey issue: $out"
modes=$(printf '%s\n' "$out" | grep -E '^[0-7]{3} [a-z-]+$' | tr '\n' ' ')
case "$modes" in "600 fff "[0-7][0-7][0-7]" fff "[0-7][0-7][0-7]" fff ") ;; *) fail "the key's file is not 0600 fff, or users.json or api-keys.json not the portal's: $modes" ;; esac
printf '%s' "$out" | matches -E '^ci-key +ci-member ' || fail "fffctl apikey list does not show the key: $out"
printf '%s' "$out" | matches -F 'revoked ci-key' || fail "fffctl apikey revoke: $out"
if printf '%s' "$out" | matches 'ffsb_[A-Za-z0-9_-]{20}'; then fail "fffctl apikey printed the key"; fi
# Deleting a login (w1864): the running portal takes the request from fffctl user delete and removes the login with its key.
out=$(g 'sudo fffctl apikey issue ci-key3 --user ci-member --out /tmp/ci-key3 && sudo fffctl apikey issue ci-key4 --user ci-by --create-member --out /tmp/ci-key4 && sudo fffctl user delete ci-member --by ci-by && sudo fffctl user list; sudo rm -f /tmp/ci-key3 /tmp/ci-key4')
echo "$out"
printf '%s' "$out" | matches -F 'deleted the login ci-member' || fail "fffctl user delete: $out"
printf '%s' "$out" | matches -x -F 'API keys: ci-key3' || fail "fffctl user delete did not remove the login's key: $out"
if printf '%s' "$out" | matches -E '^ci-member +member'; then fail "fffctl user list still shows the deleted login: $out"; fi
printf '%s' "$out" | matches -E '^ci-by +member' || fail "fffctl user list does not show the other login: $out"
if printf '%s' "$out" | matches 'ffsb_[A-Za-z0-9_-]{20}'; then fail "fffctl user delete printed a key"; fi
echo "ok: the vault key is root's and loaded by the portal; values and credentials never printed"
# Whose tokens (w512, docs/vault.md): a person's tokens kept on the host go into the vault with fff-vm vault-sync, never
# printed; a classic GitHub token is refused; a second sync changes nothing; a removed file removes its entry; the key's
# spare copy on the host matches the VM's key.
# Pause the periodic vault-pull timer while this section tests manual vault-sync/add-claude/vault-pull; otherwise a
# scheduled fff-vm-vault-pull.service tick can race with `fff-vm vault-pull` and copy vault-ci3-1 first.
systemctl stop fff-vm-vault-pull.timer fff-vm-vault-pull.service
# No head at the end of the pipe: under pipefail its early exit would SIGPIPE the writers.
rnd() { local s; s=$(head -c 96 /dev/urandom | base64 -w0 | tr -dc 'A-Za-z0-9'); printf '%s' "${s:0:$1}"; }
ct="sk-ant-oat01-$(rnd 44)"
gt="github_pat_$(rnd 40)"
ct2="sk-ant-oat01-$(rnd 44)"
install -d -m 0700 /etc/fff-vm/secrets/people/ci /etc/fff-vm/secrets/people/ci2 /etc/fff-vm/secrets/people/ci/claude-tokens
printf '%s\n' "$ct" | install -m 0600 /dev/stdin /etc/fff-vm/secrets/people/ci/claude-token
# A second Claude token for the same person (w739: the pool), and a file the pool refuses by its name.
printf '%s\n' "$ct2" | install -m 0600 /dev/stdin /etc/fff-vm/secrets/people/ci/claude-tokens/Second
printf '%s\n' "sk-ant-oat01-$(rnd 44)" | install -m 0600 /dev/stdin "/etc/fff-vm/secrets/people/ci/claude-tokens/bad name!"
printf '%s\n' "$gt" | install -m 0600 /dev/stdin /etc/fff-vm/secrets/people/ci/github-token
printf 'ghp_%s\n' "$(rnd 36)" | install -m 0600 /dev/stdin /etc/fff-vm/secrets/people/ci2/github-token
out=$(/usr/local/sbin/fff-vm vault-sync 2>&1) || true
echo "$out"
for v in "$ct" "$gt" "$ct2"; do if printf '%s' "$out" | matches -F "${v:13:24}"; then fail "fff-vm vault-sync printed a token"; fi; done
printf '%s' "$out" | matches 'not named 1-16 of a-z' || fail "a pool file with a bad name was not refused: $out"
printf '%s' "$out" | matches 'not one fine-grained GitHub token' || fail "a classic GitHub token was not refused"
list=$(g 'sudo fffctl vault list')
printf '%s' "$list" | matches -F "${ct: -4}" || fail "vault-ci is not in the vault: $list"
printf '%s' "$list" | matches '^vault-ci-github ' || fail "vault-ci-github is not in the vault: $list"
# The pool: both Claude tokens are the person's (owner ci), and the CLI lists the pool with their state and last four characters.
printf '%s' "$list" | matches '^vault-ci-second ' || fail "the second token of the pool is not in the vault: $list"
printf '%s' "$list" | matches -F "${ct2: -4}" || fail "the second token's last four characters are not listed: $list"
printf '%s' "$list" | matches 'Claude token pools' || fail "fffctl vault list has no pool section: $list"
printf '%s' "$list" | matches -E '^    vault-ci-second +…' || fail "the pool section does not list the second token: $list"
printf '%s' "$list" | matches -E 'ok +5-hour' || fail "the pool section shows no state and meters: $list"
# "bad" alone also turns up in the list's hex fingerprints.
if printf '%s' "$list" | matches 'bad.\?name'; then fail "the refused pool file went in: $list"; fi
if printf '%s' "$list" | matches '^vault-ci2'; then fail "the refused token went in"; fi
[ "$(stat -c '%a %U' /etc/fff-vm/secrets/vault.key)" = "600 root" ] || fail "the key's spare copy is not 0600 root"
# The file is named to sha256sum under sudo: a "<" redirect would be opened by the admin's own shell, which cannot read it.
[ "$(sha256sum /etc/fff-vm/secrets/vault.key | cut -c1-64)" = "$(g 'sudo sha256sum /etc/fff/vault.key' | cut -c1-64)" ] || fail "the key's spare copy differs from the VM's key"
# Captured first: the sync exits 1 (ci2's classic token is still refused), which pipefail would carry through a pipe.
out=$(/usr/local/sbin/fff-vm vault-sync 2>&1) || true
printf '%s' "$out" | matches 'unchanged vault-ci' || fail "a second sync was not a no-op: $out"
printf '%s' "$out" | matches 'unchanged vault-ci-github' || fail "a second sync was not a no-op: $out"
printf '%s' "$out" | matches 'unchanged vault-ci-second' || fail "a second sync was not a no-op for the pool's second token: $out"
rm -rf /etc/fff-vm/secrets/people/ci /etc/fff-vm/secrets/people/ci2
# Every person is gone: a scan that finds no token file removes nothing unless --prune says so (w744).
/usr/local/sbin/fff-vm vault-sync >/dev/null 2>&1 || true
g 'sudo fffctl vault list --names' | matches -E '^vault-ci(-|$)' || fail "an empty scan removed the vault's entries without --prune"
/usr/local/sbin/fff-vm vault-sync --prune >/dev/null 2>&1 || true
if g 'sudo fffctl vault list --names' | matches -E '^vault-ci(-|$)'; then fail "a removed person's entries stayed in the vault"; fi
echo "ok: fff-vm vault-sync: per-person tokens in, never printed, a classic GitHub token refused, removals follow, the key copied"
# A token added in the VM (w749, docs/vault.md section 12), with the real fffctl and vaultCli in the guest: it comes in on stdin and
# is never printed; the host's copy puts it in people/<id>/claude-tokens/<n> (0600 in a 0700 folder); a sync keeps the entry; one
# value goes out only to a pipe, over the host's ssh; and deleting the host file then syncing removes it for good.
ca="sk-ant-oat01-$(rnd 44)"
out=$(printf '%s\n' "$ca" | g 'sudo fffctl vault add-claude ci3' 2>&1) || fail "fffctl vault add-claude failed: $out"
echo "$out"
if printf '%s' "$out" | matches -F "${ca:13:24}"; then fail "fffctl vault add-claude printed the token"; fi
g 'sudo fffctl vault list --names' | matches -x 'vault-ci3-1' || fail "add-claude did not make vault-ci3-1"
if printf 'not-a-token\n' | g 'sudo fffctl vault add-claude ci3' >/dev/null 2>&1; then fail "add-claude took a token of the wrong shape"; fi
out=$(/usr/local/sbin/fff-vm vault-pull 2>&1) || fail "fff-vm vault-pull failed: $out"
echo "$out"
if printf '%s' "$out" | matches -F "${ca:13:24}"; then fail "fff-vm vault-pull printed the token"; fi
printf '%s' "$out" | matches -F 'copied vault-ci3-1 (…' || fail "the nightly copy did not log the entry: $out"
f=/etc/fff-vm/secrets/people/ci3/claude-tokens/1
[ "$(stat -c '%a %U' "$f")" = "600 root" ] && [ "$(stat -c '%a' "$(dirname "$f")")" = 700 ] || fail "the copied token file or its folder has the wrong mode"
[ "$(tr -d '[:space:]' <"$f")" = "$ca" ] || fail "the copied file does not hold the token that was added"
/usr/local/sbin/fff-vm vault-sync >/dev/null 2>&1 || true
g 'sudo fffctl vault list --names' | matches -x 'vault-ci3-1' || fail "a sync removed an entry that was added in the VM"
rm -f "$f"
/usr/local/sbin/fff-vm vault-sync --prune >/dev/null 2>&1 || true
if g 'sudo fffctl vault list --names' | matches -x 'vault-ci3-1'; then fail "deleting the host file and syncing did not remove the entry"; fi
rm -rf /etc/fff-vm/secrets/people/ci3
systemctl start fff-vm-vault-pull.timer
echo "ok: fffctl vault add-claude from stdin, the host's copy (0600, logged by name and last four characters), a sync keeps the entry, delete + sync removes it"
# fffctl migrate (w499) in a real guest: the wrapper, node in the release, ssh as fff with the portal's key. No BEAST here,
# so it cannot connect: it says so, prints the line that authorizes the key, and changes nothing. (The modes themselves
# run end to end against a synthetic BEAST in the unit tests: scripts/fff-migrate.test.ts.)
set +e
out=$(g 'sudo fffctl migrate --key --ssh rydin@beast.invalid' 2>&1)
rc=$?
set -e
echo "$out"
[ "$rc" = 2 ] || fail "fffctl migrate --key without a BEAST: exit $rc, not 2"
printf '%s' "$out" | matches -F 'no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ' || fail "fffctl migrate --key printed no authorized_keys line"
printf '%s' "$out" | matches 'cannot reach BEAST as rydin@beast.invalid' || fail "fffctl migrate --key did not say it could not connect"
if printf '%s' "$out" | matches 'ci-dummy'; then fail "fffctl migrate printed the token"; fi
g 'test ! -e /srv/fff/migrate/dry-run.json' || fail "fffctl migrate --key changed something"
echo "ok: fffctl migrate runs in the guest: it says when BEAST cannot be reached, with the key line to authorize"

step "optional LAN HTTPS proxy (w9237): bind, TLS, auth, non-root blocked"
printf 'LAN_PROXY_BIND=%s\nLAN_PROXY_PORT=18790\n' "$lan" >>/etc/fff-vm/fff-vm.conf
deploy/vm/host/install.sh --host-only --yes
systemctl is-active --quiet fff-vm-lan-proxy.service || fail "fff-vm-lan-proxy.service is not active"
systemctl is-enabled --quiet fff-vm-lan-proxy.service || fail "fff-vm-lan-proxy.service is not enabled"
lan_ss=$(ss -Hltn "sport = :18790")
printf '%s\n' "$lan_ss" | matches -F "$lan:18790" || fail "LAN proxy not bound to $lan:18790: $lan_ss"
if printf '%s\n' "$lan_ss" | matches -E '(0\.0\.0\.0|\*|\[::\]):18790'; then fail "LAN proxy bound to wildcard: $lan_ss"; fi
openssl x509 -in /etc/fff-vm/lan-tls/cert.pem -noout -ext subjectAltName | matches -F "IP Address:$lan" || fail "LAN proxy cert missing SAN IP:$lan"
lan_hdr=$(curl -fsSk -D - -o /tmp/lan-index.html "https://$lan:18790/")
printf '%s\n' "$lan_hdr" | matches -i '^strict-transport-security:' || fail "LAN proxy response missing HSTS header"
printf '%s\n' "$lan_hdr" | matches -iF "$lan:18790" || fail "LAN proxy CSP missing Host $lan:18790"
curl -fsSk "https://$lan:18790/api/health" | matches '"ok":true' || fail "LAN proxy /api/health failed"
lan_me=$(curl -sk -o /dev/null -w '%{http_code}' "https://$lan:18790/api/me")
[ "$lan_me" = 401 ] || fail "LAN proxy /api/me unauthenticated returned $lan_me, want 401"
lan_state=$(curl -sk -o /dev/null -w '%{http_code}' "https://$lan:18790/api/state")
[ "$lan_state" = 401 ] || fail "LAN proxy /api/state unauthenticated returned $lan_state, want 401"
runuser -u nobody -- timeout 5 bash -c "</dev/tcp/$lan/18790" && fail "a non-root host account reached the LAN proxy"
g "timeout 5 bash -c '</dev/tcp/$lan/18790'" && fail "the VM reached the host LAN proxy"
nft list table inet fff_vm | matches 'LAN proxy from allowed LAN subnet' || fail "LAN proxy nftables rule missing"
/usr/local/sbin/fff-vm status | matches -F "https://$lan:18790" || fail "fff-vm status missing lan-proxy line"
echo "ok: LAN HTTPS proxy serves https://$lan:18790 (TLS SAN, HSTS, CSP, 401 unauth, non-root and VM blocked)"

step "the orchestration worker (w597): its account, its capped scratch, its socket, its two sudo rights, its launcher"
g 'id fff-ops' | matches 'fff-ops' || fail "no fff-ops account"
g 'sudo passwd -S fff-ops' | matches ' L ' || fail "fff-ops has a usable password"
mnt=$(g 'findmnt -n -o FSTYPE,OPTIONS /srv/fff-ops' || true)
printf '%s' "$mnt" | matches '^ext4 .*nosuid.*nodev.*noexec' || fail "/srv/fff-ops is not its nosuid,nodev,noexec ext4 scratch: $mnt"
size=$(g 'df -m --output=size /srv/fff-ops | tail -n 1' | tr -d ' ' || true)
case "$size" in '' | *[!0-9]*) fail "no size for /srv/fff-ops: '$size'" ;; esac
if [ "$size" -le 1500 ] || [ "$size" -gt 2048 ]; then fail "the scratch is $size MB, not about OPS_DISK_MB=2048"; fi
# Full is full: a file bigger than the cap stops at the cap, and the VM's own disk is untouched.
out=$(g 'sudo -u fff-ops dd if=/dev/zero of=/srv/fff-ops/scratch/fill bs=1M count=3000 2>&1; sudo rm -f /srv/fff-ops/scratch/fill' || true)
printf '%s' "$out" | matches 'No space left on device' || fail "a 3 GB write into the scratch did not hit its cap: $out"
[ "$(g 'sudo stat -c "%a %U %G" /run/fff-ops/claude.sock')" = "600 fff fff" ] || fail "the socket is not 0600 fff"
g 'systemctl is-active fff-ops.socket' | matches -x active || fail "fff-ops.socket is not listening"
for f in /srv/fff/config/config.json /srv/fff/home/.ssh/id_ed25519 /etc/fff/vault.key; do
  if g "sudo -u fff-ops cat $f" >/dev/null 2>&1; then fail "fff-ops can read $f"; fi
done
# sudo: fff-ops-priv as root and fff-ops-ssh as fff, nothing else.
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl status' | matches '^portal: active' || fail "the worker's fffctl status does not work"
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl logs 5' >/dev/null || fail "the worker's fffctl logs does not work"
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl config' | jq -e '.ownerName == "CI"' >/dev/null || fail "the worker's fffctl config does not show config.json (w1078)"
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl config --check' >/dev/null || fail "the worker's fffctl config --check does not work (w1078)"
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl fence-check' | matches -x 'fence: holds' || fail "the worker's fffctl fence-check does not work (w5506)"
# The read-only forms of the vault and the rest (w745): the worker's fffctl lists the entries (name, last four characters,
# fingerprint), never a value, and changes nothing.
g 'printf "ci-ops-secret-ZYXW\n" >/tmp/v && sudo fffctl vault add --name ci-ops-env --kind env --env CI_OPS_TOKEN --share anyone --file /tmp/v; rm -f /tmp/v' >/dev/null
wl=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl vault list 2>&1') || fail "the worker's fffctl vault list does not work: $wl"
printf '%s' "$wl" | matches 'key: loaded' || fail "the worker's vault list: the key is not loaded: $wl"
printf '%s' "$wl" | matches -F '…ZYXW' || fail "the worker's vault list does not show an entry's last four characters: $wl"
if printf '%s' "$wl" | matches -F 'ci-ops-secret'; then fail "the worker's vault list printed a value"; fi
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl vault list --names' | matches -x 'ci-ops-env' || fail "the worker's vault list --names does not list ci-ops-env"
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl vault help' | matches 'vaultCli\|vault' || fail "the worker's vault help does not work"
g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl machine-credential list' >/dev/null || fail "the worker's machine-credential list does not work"
# units --check exits 1 when a unit is down: only a refusal by the wrapper ("orchestration worker") is a failure here
if g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl units --check 2>&1 || true' | matches 'orchestration worker'; then fail "the worker's fffctl units --check was refused"; fi
for bad in 'sudo -n /usr/local/sbin/fffctl restart' 'sudo -n /usr/local/lib/fff/fff-ops-priv update' 'sudo -n /usr/local/lib/fff/fff-ops-priv vault rotate ci-ops-env --stdin' \
  'sudo -n /usr/local/lib/fff/fff-ops-priv vault export-key --out /tmp/ci-ops-key' 'sudo -n /usr/local/lib/fff/fff-ops-priv vault list --file /tmp/x' \
  'sudo -n /usr/local/lib/fff/fff-ops-priv migrate --key' 'sudo -n /usr/local/lib/fff/fff-ops-priv watchdog pause' \
  'sudo -n -u fff /bin/cat /srv/fff/config/config.json' 'sudo -n -u fff /usr/local/lib/fff/fff-ops-ssh -oProxyCommand=id x' 'sudo -n apt-get install -y htop'; do
  if g "sudo -u fff-ops $bad" >/dev/null 2>&1; then fail "fff-ops may run: $bad"; fi
done
g 'sudo fffctl vault remove ci-ops-env' >/dev/null
if g 'test -e /tmp/ci-ops-key'; then fail "fff-ops copied the vault key"; fi
# A credential for a machine that does not answer ssh is not issued at all (it would only cut that machine off).
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl credential issue ci-m2 --to nosuchhost.invalid 2>&1' || true)
printf '%s' "$out" | matches 'does not answer ssh' || fail "credential issue to an unreachable machine: $out"
if g 'sudo fffctl machine-credential list' | matches -x 'ci-m2'; then fail "a credential was issued for a machine that cannot get it"; fi
# The worker's API keys (w1415): never for ben or lothsahn, and none minted for a machine that does not answer ssh.
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl apikey issue ci-k2 --user ben --machine nosuchhost.invalid --path k 2>&1' || true)
printf '%s' "$out" | matches "a person's own login" || fail "the worker's apikey issue for ben: $out"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl apikey issue ci-k2 --user ci-member2 --create-member --machine nosuchhost.invalid --path k 2>&1' || true)
printf '%s' "$out" | matches 'does not answer ssh' || fail "the worker's apikey issue to an unreachable machine: $out"
if g 'sudo fffctl apikey list' | matches '^ci-k2 '; then fail "a key was minted for a machine that cannot get it"; fi
# The launcher, through the socket, as the portal's account: the header, OK, then Claude Code itself (its --version needs
# no credential to answer, but the launcher wants one: a dummy).
# Its Claude credential lives only in claude's memory: Yama keeps the commands it runs from reading their parent's.
[ "$(g 'cat /proc/sys/kernel/yama/ptrace_scope')" -ge 1 ] || fail "Yama's ptrace_scope is 0: a worker's command could read claude's memory"
g 'test -x /usr/local/lib/fff/ops/claude && test -s /usr/local/lib/fff/ops/claude.version' || fail "fff-ops-sync did not give the worker its Claude Code"
# Its Antigravity CLI (w11734): the release's pinned version, owned by root.
g 'test "$(stat -c %U:%a /usr/local/lib/fff/ops/agy)" = root:755 && test -s /usr/local/lib/fff/ops/agy.version' || fail "fff-ops-agy did not give the worker its Antigravity CLI"
cat >/tmp/fff-ops-sock.js <<'EOF'
const net = require('node:net');
const fs = require('node:fs');
const v = fs.readFileSync('/usr/local/lib/fff/ops/claude.version', 'utf8').trim();
const s = net.createConnection({ path: '/run/fff-ops/claude.sock', allowHalfOpen: true });
s.write(JSON.stringify({ v: 1, sdkVersion: process.argv[2] || v, args: ['--version'], env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ci-dummy-not-a-token' } }) + '\n');
s.end();
let out = '';
s.on('data', (d) => (out += d));
s.on('close', () => process.stdout.write(out, () => process.exit(0)));
s.on('error', (e) => process.stdout.write('ERROR ' + e.message, () => process.exit(0)));
setTimeout(() => process.stdout.write(out + ' TIMEOUT', () => process.exit(0)), 30000).unref();
EOF
b64=$(base64 -w0 /tmp/fff-ops-sock.js)
out=$(g "echo $b64 | base64 -d >/tmp/fff-ops-sock.js && sudo -u fff node /tmp/fff-ops-sock.js" || true)
echo "$out"
printf '%s\n' "$out" | head -n 1 | matches -x OK || fail "the launcher did not answer OK through the socket: $out"
printf '%s' "$out" | matches 'Claude Code' || fail "Claude Code did not run as the worker: $out"
out=$(g 'sudo -u fff node /tmp/fff-ops-sock.js 0.0.1' || true)
printf '%s' "$out" | matches '^ERR .*0\.0\.1' || fail "the launcher took another SDK version: $out"
if g 'sudo -u fff-ops node /tmp/fff-ops-sock.js' 2>/dev/null | matches '^OK'; then fail "fff-ops itself could connect to the socket"; fi
# Kept for the update step below: the worker's way in must survive the portal's restart.
# The unit's own fences, as installed.
unit=$(g 'systemctl cat fff-ops@.service' || true)
for want in 'User=fff-ops' 'ProtectSystem=strict' 'IPAddressDeny=any' 'IPAddressAllow=127.0.0.0/8 ::1/128 160.79.104.0/23' 'TemporaryFileSystem=/tmp:size=64M' 'MemoryMax=' 'RuntimeMaxSec='; do
  printf '%s' "$unit" | matches -F "$want" || fail "fff-ops@.service has no $want"
done
# The same fences around a probe (the unit's own settings, as installed, on a transient unit): sudo's two wrappers work
# inside them, the network reaches Anthropic's API and nothing else, and only its scratch is writable.
props=$(printf '%s
' "$unit" | grep -E '^(User|Group|NoNewPrivileges|ProtectSystem|ProtectHome|ReadWritePaths|TemporaryFileSystem|IPAddressDeny|IPAddressAllow|MemoryMax|TasksMax)=' | sed "s/.*/-p '&'/" | paste -sd' ' -)
probe() { g "sudo systemd-run --quiet --wait --pipe --collect $props -- $1"; }
probe '/usr/bin/sudo -n /usr/local/lib/fff/fff-ops-priv status' | matches '^portal: active' || fail "fffctl status does not work inside the worker's fences"
probe '/usr/bin/sudo -n /usr/local/lib/fff/fff-ops-priv credential list' >/dev/null || fail "fffctl credential list does not work inside the worker's fences"
out=$(probe '/usr/bin/sudo -n /usr/local/lib/fff/fff-ops-priv credential issue ci-m3 --to nosuchhost.invalid' 2>&1 || true)
printf '%s' "$out" | matches 'does not answer ssh' || fail "the worker's ssh check does not run inside its fences: $out"
code=$(probe '/usr/bin/curl -sS -m 20 -o /dev/null -w %{http_code} https://api.anthropic.com/v1/messages' 2>&1 || true)
printf '%s' "$code" | matches -E '^[1-5][0-9][0-9]$' || fail "the worker cannot reach Anthropic's API: $code"
if probe '/usr/bin/curl -fsS -m 10 -o /dev/null https://example.com' >/dev/null 2>&1; then fail "the worker reached example.com: downloads are not fenced"; fi
if probe '/usr/bin/touch /var/lib/fff-ops-probe' >/dev/null 2>&1; then fail "the worker wrote outside its scratch"; fi
probe '/usr/bin/touch /srv/fff-ops/scratch/probe' || fail "the worker cannot write its scratch"
g 'sudo rm -f /srv/fff-ops/scratch/probe'
# scp and sftp (w612), inside the same fences, to a machine of CI's own: an sshd on the guest's loopback (port 2222, one
# account, the portal's public key), its host key pinned and its alias written into the portal account's ssh files as an
# enrolled machine's are. The same sshd under another name (its key not pinned for that name) is an unenrolled host.
cat >/tmp/fff-ops-scp-setup.sh <<'SETUP'
set -e
useradd --create-home --shell /bin/bash ffci-scp
usermod -p '*' ffci-scp
install -d -m 0700 -o ffci-scp -g ffci-scp ~ffci-scp/.ssh
install -m 0600 -o ffci-scp -g ffci-scp /srv/fff/home/.ssh/id_ed25519.pub ~ffci-scp/.ssh/authorized_keys
cat >/etc/ssh/ci-scp.conf <<'EOF'
Port 2222
ListenAddress 127.0.0.1
HostKey /etc/ssh/ssh_host_ed25519_key
PidFile /run/ci-scp-sshd.pid
AllowUsers ffci-scp
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
Subsystem sftp internal-sftp
EOF
install -d -m 0755 /run/sshd
/usr/sbin/sshd -f /etc/ssh/ci-scp.conf
printf '# w612-ci-begin\nHost ci-scp ci-unpinned\n  Port 2222\n  User ffci-scp\nHost ci-scp\n  HostName 127.0.0.1\nHost ci-unpinned\n  HostName localhost\n# w612-ci-end\n' >>/srv/fff/home/.ssh/config
echo "[127.0.0.1]:2222 $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" >>/srv/fff/home/.ssh/known_hosts
echo down-ci >~ffci-scp/down.txt
chown ffci-scp: ~ffci-scp/down.txt
echo up-ci | sudo -u fff-ops tee /srv/fff-ops/scratch/up.txt >/dev/null
printf 'put /srv/fff-ops/scratch/up.txt sftp.txt\nget down.txt /srv/fff-ops/scratch/sftp-down.txt\n' | sudo -u fff-ops tee /srv/fff-ops/scratch/batch >/dev/null
SETUP
g "echo $(base64 -w0 /tmp/fff-ops-scp-setup.sh) | base64 -d | sudo bash" || fail "could not set up CI's scp machine in the guest"
scp_ops=/usr/local/lib/fff/ops-bin
probe "$scp_ops/scp /srv/fff-ops/scratch/up.txt ci-scp:up.txt" || fail "the worker's scp to an enrolled machine failed"
[ "$(g 'sudo cat ~ffci-scp/up.txt')" = up-ci ] || fail "the worker's scp did not copy its file to the machine"
probe "$scp_ops/scp ci-scp:down.txt /srv/fff-ops/scratch/down.txt" || fail "the worker's scp from an enrolled machine failed"
[ "$(g 'sudo cat /srv/fff-ops/scratch/down.txt')" = down-ci ] || fail "the worker's scp did not fetch the machine's file"
probe "$scp_ops/scp -O /srv/fff-ops/scratch/up.txt ci-scp:legacy.txt" || fail "the worker's scp -O (legacy) failed"
[ "$(g 'sudo cat ~ffci-scp/legacy.txt')" = up-ci ] || fail "the worker's scp -O did not copy"
probe "$scp_ops/sftp -b /srv/fff-ops/scratch/batch ci-scp" >/dev/null || fail "the worker's sftp batch failed"
[ "$(g 'sudo cat ~ffci-scp/sftp.txt /srv/fff-ops/scratch/sftp-down.txt' | paste -sd' ' -)" = 'up-ci down-ci' ] || fail "the worker's sftp did not put and get"
g 'sudo journalctl -t fff-ops-ssh --no-pager -n 50' | matches -E 'sftp (ffci-scp@)?ci-scp' || fail "the worker's sftp is not in the journal (fff-ops-ssh)"
echo "ok: the worker's scp (both ways, and scp -O) and sftp reach an enrolled machine with the portal's key"
# Refused: a host whose key is not pinned, a host outside its network fence, an ssh option, and the portal's secrets.
if out=$(probe "$scp_ops/scp /srv/fff-ops/scratch/up.txt ci-unpinned:unpinned.txt" 2>&1); then fail "scp to a host whose key is not pinned worked"; fi
echo "MEASURE scp to an unpinned host: $out"
printf '%s' "$out" | matches 'Host key verification failed' || fail "scp to an unpinned host failed, but not on its host key: $out"
if out=$(probe "$scp_ops/scp /srv/fff-ops/scratch/up.txt example.com:x.txt" 2>&1); then fail "scp to example.com worked"; fi
echo "MEASURE scp to example.com: $out"
if out=$(probe "$scp_ops/scp -o ProxyCommand=id /srv/fff-ops/scratch/up.txt ci-scp:proxy.txt" 2>&1); then fail "scp -o ProxyCommand worked"; fi
printf '%s' "$out" | matches 'is not taken' || fail "scp -o ProxyCommand failed, but not on the option: $out"
for secret in /srv/fff/config/config.json /srv/fff/home/.ssh/id_ed25519 /etc/fff/vault.key; do
  if out=$(probe "$scp_ops/scp $secret ci-scp:stolen" 2>&1); then fail "the worker's scp copied $secret"; fi
  echo "MEASURE scp $secret: $out"
  printf '%s' "$out" | matches -i 'permission denied' || fail "scp of $secret failed, but not on its permissions: $out"
done
for f in unpinned.txt x.txt proxy.txt stolen; do
  if g "sudo test -e ~ffci-scp/$f"; then fail "a refused copy reached the machine: $f"; fi
done
echo "ok: the worker's scp refuses an unpinned host, a host outside its fences, an ssh option and the portal's secrets"
# w676: a credential for a machine that answers ssh but has no record in the portal is not issued (adding one is a
# person's: add_machine worker_install).
out=$(probe '/usr/bin/sudo -n /usr/local/lib/fff/fff-ops-priv credential issue ci-norecord --to ci-scp' 2>&1 || true)
echo "MEASURE credential issue without a record: $out"
printf '%s' "$out" | matches "no machine record 'ci-norecord'" || fail "credential issue for a machine with no record: $out"
if g 'sudo fffctl machine-credential list' | matches -x 'ci-norecord'; then fail "a credential was issued for a machine with no record"; fi
echo "ok: the worker's credential issue needs the machine's record"
g 'sudo kill "$(cat /run/ci-scp-sshd.pid)"; sudo sed -i "/^# w612-ci-begin/,/^# w612-ci-end/d" /srv/fff/home/.ssh/config; sudo -u fff ssh-keygen -R "[127.0.0.1]:2222" -f /srv/fff/home/.ssh/known_hosts >/dev/null 2>&1; sudo rm -f /srv/fff/home/.ssh/known_hosts.old /etc/ssh/ci-scp.conf /srv/fff-ops/scratch/up.txt /srv/fff-ops/scratch/down.txt /srv/fff-ops/scratch/batch /srv/fff-ops/scratch/sftp-down.txt; sudo userdel -r ffci-scp 2>/dev/null; true'
rm -f /tmp/fff-ops-scp-setup.sh
# w676: the worker's fff-machine-ssh, inside its fences, through fff-ops-priv as the portal's account: --check and --key
# print the portal's public key line and never its private key; --pin pins the guest's own sshd (port 22 on localhost,
# standing in for a new machine) only with the fingerprint read from the machine's key file, and --fix and --data are
# refused.
mssh=/usr/local/lib/fff/ops-bin/fff-machine-ssh
out=$(probe "$mssh --check" 2>&1 || true)
echo "$out" | tail -n 3
printf '%s' "$out" | matches -F 'no-agent-forwarding,no-port-forwarding,no-X11-forwarding ssh-ed25519 ' || fail "the worker's fff-machine-ssh --check printed no key line: $out"
printf '%s' "$out" | matches '^m5: alias ok; known_hosts: pinned' || fail "the worker's fff-machine-ssh --check does not list the machines: $out"
key=$(probe "$mssh --key" 2>&1 || true)
[ "$key" = "$(printf '%s' "$out" | tail -n 1)" ] || fail "--key is not --check's key line: $key"
pub=$(g 'sudo cat /srv/fff/home/.ssh/id_ed25519.pub' | tr -d '\r' | awk '$1 == "ssh-ed25519" {print $2; exit}')
echo "MEASURE the portal's public key: ${pub:0:30}...; --key: ${key:0:160}"
[ -n "$pub" ] || fail "no public key in /srv/fff/home/.ssh/id_ed25519.pub"
printf '%s' "$key" | matches -F " ssh-ed25519 $pub" || fail "--key is not the portal's public key ($pub): $key"
secret=$(g 'sudo sed -n 2p /srv/fff/home/.ssh/id_ed25519' | tr -d '\r' | cut -c1-24)
[ ${#secret} = 24 ] || fail "no private key line to look for"
if printf '%s\n%s' "$out" "$key" | matches -F -e 'PRIVATE KEY' -e "$secret"; then fail "fff-machine-ssh printed the private key"; fi
for bad in '--fix' '--data /srv/fff-ops/scratch/m.ssh --check' '--pin x@localhost'; do
  if out=$(probe "$mssh $bad" 2>&1); then fail "the worker's fff-machine-ssh $bad worked"; fi
  printf '%s' "$out" | matches -F 'fffctl (orchestration worker)' || fail "fff-machine-ssh $bad was not refused by fff-ops-priv: $out"
done
fpr=$(g 'ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub' | tr -d '\r' | awk '{print $2}')
if out=$(probe "$mssh --pin ffci-new@localhost SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" 2>&1); then fail "--pin took a wrong fingerprint"; fi
printf '%s' "$out" | matches 'REFUSED: it shows' || fail "--pin of a wrong fingerprint was not refused for it: $out"
out=$(probe "$mssh --pin ffci-new@localhost $fpr" 2>&1 || true)
echo "MEASURE --pin of the guest's own sshd: $out"
printf '%s' "$out" | matches -F "localhost: pinned $fpr for localhost, user ffci-new" || fail "--pin did not pin the guest's own sshd: $out"
g 'sudo -u fff ssh-keygen -F localhost -f /srv/fff/home/.ssh/known_hosts' | matches 'ssh-ed25519' || fail "--pin wrote no known_hosts line"
[ "$(g 'sudo stat -c "%a %U" /srv/fff/home/.ssh/fff-pins.ssh')" = "600 fff" ] || fail "the pins file is not 0600 fff"
if probe "$mssh --pin ffci-new@localhost $fpr" >/dev/null 2>&1; then fail "--pin pinned the same host twice"; fi
g 'sudo journalctl -t fff-ops-priv --no-pager -n 50' | matches 'fffctl machine-ssh --pin ffci-new@localhost' || fail "the pin is not in the journal (fff-ops-priv)"
g 'sudo rm -f /srv/fff/home/.ssh/fff-pins.ssh; sudo -u fff ssh-keygen -R localhost -f /srv/fff/home/.ssh/known_hosts >/dev/null 2>&1; sudo rm -f /srv/fff/home/.ssh/known_hosts.old; sudo -H -u fff /usr/local/lib/fff/fff-machine-ssh --fix >/dev/null 2>&1; true'
echo "ok: the worker's fff-machine-ssh: --check and --key give the portal's public key line, --pin pins a new machine's key only with its own fingerprint, --fix and --data are refused"
# The main portal without a clone (w11649), as the ops worker runs it, inside its fences (no way to GitHub, /home hidden): a
# chat begun in the clone's folder, the check, what is only there saved, the clone removed, the same chat resumed in the
# emptied folder with its history, and the clone brought back.
bcl='/usr/bin/sudo -n /usr/local/lib/fff/fff-ops-priv base-clone'
game=/srv/fff/projects/final-factory/base
g "sudo -u fff mkdir -p $cimem"
out=$(turn)
turn_ok "$out" "a chat in the clone's folder"
sid=$(printf '%s\n' "$out" | sed -n 's/^session: //p' | tr -d '\r')
[ -n "$sid" ] || fail "the chat before the removal has no session id: $out"
if out=$(probe "$bcl check" 2>&1); then fail "base-clone check passed with no clone of Final Factory's own: $out"; fi
printf '%s' "$out" | matches -F "Final Factory's own clone is not at $game" || fail "base-clone check did not miss Final Factory's clone: $out"
had=$(g 'sudo test -e /srv/fff/projects && echo yes || true')
g "sudo mkdir -p $game && sudo git init -q $game && sudo git -C $game remote add origin https://github.com/Final-Factory/ff-factory.git"
g 'echo mine | sudo -u fff tee /srv/fff/base/only-here.txt >/dev/null'
g 'sudo install -d -o fff -g fff /home/ci-borrower && sudo -u fff git clone -q --shared --no-checkout /srv/fff/base /home/ci-borrower'
if out=$(probe "$bcl check" 2>&1); then fail "base-clone check passed with a borrower and an unsaved file: $out"; fi
echo "$out"
printf '%s' "$out" | matches -F '/home/ci-borrower/.git/objects/info/alternates borrows its objects' || fail "base-clone check, run by the worker, did not find a borrower in /home: $out"
printf '%s' "$out" | matches -F 'ONLY HERE: file only-here.txt untracked' || fail "base-clone check did not name the unsaved file: $out"
g 'sudo rm -rf /home/ci-borrower'
out=$(probe "$bcl check" 2>&1 || true)
plan=$(printf '%s\n' "$out" | sed -n 's/.*--plan \([0-9a-f]\{12\}\) .*/\1/p' | head -n 1)
[ -n "$plan" ] || fail "base-clone check gave no plan: $out"
if out=$(probe "$bcl remove --plan $plan --by lothsahn" 2>&1); then fail "base-clone remove ran with an unsaved file: $out"; fi
g 'sudo test -e /srv/fff/base/.git' || fail "a refused base-clone remove touched the clone"
out=$(probe "$bcl save --plan $plan --by lothsahn" 2>&1) || fail "base-clone save: $out"
[ "$(g "sudo stat -c '%a %U' /srv/fff/data/base-clone-saved/$plan")" = "700 fff" ] || fail "the saved copy is not 0700 fff"
out=$(probe "$bcl check" 2>&1) || fail "base-clone check after the save: $out"
ino=$(g 'sudo stat -c "%i %a %U" /srv/fff/base')
out=$(probe "$bcl remove --plan $plan --by lothsahn" 2>&1) || fail "base-clone remove: $out"
echo "MEASURE base-clone remove: $out"
[ -z "$(g 'sudo ls -A /srv/fff/base')" ] || fail "the clone's folder is not empty: $(g 'sudo ls -A /srv/fff/base')"
[ "$(g 'sudo stat -c "%i %a %U" /srv/fff/base')" = "$ino" ] || fail "the clone's folder is not the same one"
g 'sudo systemctl start fff-base-refresh.service' || fail "fff-base-refresh fails with no clone on purpose"
g 'sudo fffctl state' | jq -e .baseClone >/dev/null || fail "fffctl state asks the host for the clone again"
g 'sudo fffctl status' | matches -F 'base clone: none, removed on purpose' || fail "fffctl status does not say the clone is gone on purpose"
g 'sudo systemctl restart fff-portal.service'
wait_for 120 "the portal answers with no clone" health
out=$(g "$as_portal node $drv resume $cimem /srv/fff/base $sid 2>&1" || true)
echo "$out"
printf '%s\n' "$out" | matches -F "of session $sid reached the model with the first turn in its history" || { agent_journal; fail "a chat from before the removal does not resume after it and a restart: $out"; }
out=$(probe "$bcl restore --by lothsahn" 2>&1) || fail "base-clone restore: $out"
g 'sudo test -e /srv/fff/base/.git && ! sudo test -e /srv/fff/data/base-clone-none.json' || fail "base-clone restore did not bring the clone back"
g "sudo rm -rf $cimem /srv/fff/data/base-clone-saved $game"
if [ "$had" = yes ]; then g 'sudo rmdir /srv/fff/projects/final-factory'; else g 'sudo rmdir /srv/fff/projects/final-factory /srv/fff/projects'; fi
echo "ok: the ops worker checks, saves, removes and restores the main portal's clone; a chat from before resumes with its history after a restart"
echo "ok: the orchestration worker: its own account, a 2 GiB noexec scratch that fills up alone, a socket only the portal opens, two sudo rights, and Claude Code through the launcher"

step "a project cell (w8913 S2c): made from the hub's request file, answered, archived"
# As the hub does it (as fff): the cell's secret first, then the request, each written whole and renamed into place.
cell_request() { # ACTION ID PORT
  g 'sudo -u fff sh -s' <<SH || fail "could not write the $1 request for $2 as fff"
set -e
umask 077
mkdir -p /srv/fff/secrets/cells
[ -s /srv/fff/secrets/cells/$2 ] || { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >/srv/fff/secrets/cells/.$2.tmp && mv /srv/fff/secrets/cells/.$2.tmp /srv/fff/secrets/cells/$2; }
printf '{"v":1,"action":"%s","id":"%s","name":"CI cell","port":%s,"publicUrl":"http://$IP:8790/p/%s","by":"ci","at":"%s"}\n' $1 $2 $3 $2 "\$(date -u +%FT%TZ)" >/srv/fff/data/cell-requests/.$2.tmp
mv /srv/fff/data/cell-requests/.$2.tmp /srv/fff/data/cell-requests/$2.json
SH
}
# The running hub reads each answer file and removes it within 5 s (server/cellRequests.ts), as fast as a test could look
# (the first run of this leg lost that race), so the answer is read from fff-cell's journal, where it logs each one.
cell_answers() { # ID: every answer fff-cell gave for ID, oldest first, one JSON object a line
  g 'sudo journalctl -u fff-cell-apply.service --no-pager -o cat' | sed -n 's/^.* fff: cell answer: //p' | jq -c --arg id "$1" 'select(.id == $id)'
}
cell_answered() { [ "$(cell_answers "$1" | wc -l)" -gt "$2" ]; } # ID SEEN: an answer past the SEEN ones
cell_result() { # ID SEEN: the newest answer, once the request is gone and the hub has read and removed its file (progress lines to stderr: only the answer goes to stdout)
  wait_for 300 "fff-cell's answer for $1" cell_answered "$1" "$2" >&2
  g "sudo test ! -e /srv/fff/data/cell-requests/$1.json" || fail "the request for $1 is still there after its answer"
  wait_for 30 "the hub reading the answer for $1" g "sudo test ! -e /srv/fff/data/cell-results/$1.json" >&2
  cell_answers "$1" | tail -n 1
}
cell_log() { # the apply unit's journal, and the cell's own unit (status and journal) when it is there
  g 'sudo journalctl -u fff-cell-apply.service --no-pager -o cat -n 40'
  g 'sudo systemctl status --no-pager -l fff-cell@e2e-cell.service; sudo journalctl -u fff-cell@e2e-cell.service -b --no-pager -o short-precise -n 120' || true
}
seen=$(cell_answers e2e-cell | wc -l)
cell_request create e2e-cell 7411
res=$(cell_result e2e-cell "$seen")
echo "MEASURE the create answer: $res"
[ "$(jq -r '[.v, .action, .id, .ok] | map(tostring) | join(" ")' <<<"$res")" = "1 create e2e-cell true" ] || fail "the create answer is not ok: $res; fff-cell-apply's journal: $(cell_log)"
g 'sudo journalctl -u fff-portal.service -b --no-pager -o cat' | matches -F 'w8913: the cell "e2e-cell": create done' || fail "the hub did not log the create answer it read"
[ "$(g 'systemctl is-active fff-cell@e2e-cell.service')" = active ] || fail "fff-cell@e2e-cell is not active: $(g 'sudo journalctl -u fff-cell@e2e-cell --no-pager -n 30')"
g 'curl -fsS -m 10 http://127.0.0.1:7411/api/health' | matches . || fail "the cell does not answer its /api/health on 7411"
[ "$(g 'sudo stat -c "%a %U" /srv/fff/projects/e2e-cell')" = "700 fff-e2e-cell" ] || fail "the cell's folder is not 0700 fff-e2e-cell: $(g 'sudo stat -c "%a %U" /srv/fff/projects/e2e-cell')"
[ "$(g 'sudo stat -c "%a %U" /etc/fff/cells/e2e-cell/vault.key')" = "600 root" ] || fail "the cell's vault key is not 0600 root"
g 'sudo journalctl -u fff-cell@e2e-cell.service -b --no-pager -o cat' | matches -F 'vault key: from the descriptor systemd opened (fff-vault-key)' || fail "the cell did not load its vault key from the descriptor its drop-in opens"
if g 'sudo -u fff-e2e-cell cat /etc/fff/cells/e2e-cell/vault.key' >/dev/null 2>&1; then fail "the cell's account can read its vault key file"; fi
if g 'sudo -u fff ls /srv/fff/projects/e2e-cell' >/dev/null 2>&1; then fail "the hub's account can list the cell's folder"; fi
if g 'sudo -u fff-e2e-cell ls /srv/fff/data' >/dev/null 2>&1; then fail "the cell's account can list the hub's data folder"; fi
g 'sudo fffctl cell list' | matches 'e2e-cell.*7411.*active' || fail "fffctl cell list does not show e2e-cell active on 7411: $(g 'sudo fffctl cell list')"
# The cell's own agents (w8913 S2c, docs/multi-project.md 4.7): their account, socket, unit and views, made by create; an
# agent through the cell's socket runs as fff-e2e-cell-agent and sees the cell's folders, nothing of the hub's.
cell_agent_log() { g "sudo journalctl -u fff-e2e-cell-agent.socket -u fff-e2e-cell-agent-views.service -u 'fff-e2e-cell-agent@*' -t fff-e2e-cell-agent -b --no-pager -o cat -n 40" || true; }
g 'id fff-e2e-cell-agent' >/dev/null || fail "create made no fff-e2e-cell-agent account"
[ "$(g 'systemctl is-active fff-e2e-cell-agent.socket' || true)" = active ] || fail "fff-e2e-cell-agent.socket is not active: $(cell_agent_log)"
[ "$(g 'systemctl is-enabled fff-e2e-cell-agent.socket' || true)" = enabled ] || fail "fff-e2e-cell-agent.socket is not enabled"
g 'test -f /etc/systemd/system/fff-e2e-cell-agent@.service' || fail "create wrote no fff-e2e-cell-agent@.service"
[ "$(g 'sudo stat -c "%a %U %G" /run/fff-e2e-cell-agent/claude.sock')" = "600 fff-e2e-cell fff-e2e-cell" ] || fail "the cell's agent socket is not 0600 fff-e2e-cell"
g 'sudo /usr/local/lib/fff/fff-agent-views check e2e-cell' || fail "the cell's agents' views are not mounted, or not shown as fff-e2e-cell-agent's: $(cell_agent_log)"
g 'systemctl show -p Environment fff-cell@e2e-cell.service' | matches -F 'FFF_AGENT_SOCKET=/run/fff-e2e-cell-agent/claude.sock' || fail "the cell's portal does not name its agents' socket"
# The fence probe from inside an fff-e2e-cell-agent@ instance (fff-agent-launch's {"v":1,"fence":true}), as root.
cat >/tmp/fff-cell-fence.py <<'EOF'
import socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(50)
s.connect(sys.argv[1])
s.sendall(b'{"v":1,"fence":true}\n')
s.shutdown(socket.SHUT_WR)
while True:
    d = s.recv(65536)
    if not d:
        break
    sys.stdout.buffer.write(d)
EOF
b64=$(base64 -w0 /tmp/fff-cell-fence.py)
out=$(g "echo $b64 | base64 -d >/tmp/fff-cell-fence.py && sudo timeout 60 python3 /tmp/fff-cell-fence.py /run/fff-e2e-cell-agent/claude.sock" 2>&1 || true)
echo "$out"
printf '%s\n' "$out" | matches -x '== inside fff-e2e-cell-agent@ as fff-e2e-cell-agent (w5841)' || fail "the cell's fence probe did not run inside fff-e2e-cell-agent@: $out; $(cell_agent_log)"
printf '%s\n' "$out" | matches -F "absent: the hub's data folder (/srv/fff/data)" || fail "the hub's data folder shows to the cell's agents: $out"
printf '%s\n' "$out" | matches -F "absent: the hub's secrets folder (/srv/fff/secrets)" || fail "the hub's secrets folder shows to the cell's agents: $out"
printf '%s\n' "$out" | matches -x "sees its portal's data folder (/srv/fff/projects/e2e-cell/data): yes" || fail "the cell's agents do not see the cell's data folder: $out"
printf '%s\n' "$out" | matches -x 'its own pid namespace: yes' || fail "fff-e2e-cell-agent@ does not run in its own pid namespace: $out"
if printf '%s\n' "$out" | matches '^OPENED'; then fail "something is open to the cell's agents: $out"; fi
# A launch through the cell's socket as the cell's portal account: OK, then Claude Code, as fff-e2e-cell-agent.
cat >/tmp/fff-cell-agent-sock.js <<'EOF'
const net = require('node:net');
const [sock, cwd, configDir, v] = process.argv.slice(2);
const s = net.createConnection({ path: sock, allowHalfOpen: true });
s.write(JSON.stringify({ v: 1, sdkVersion: v, args: ['--version'], env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ci-dummy-not-a-token' }, cwd, configDir }) + '\n');
s.end();
let out = '';
s.on('data', (d) => (out += d));
s.on('close', () => process.stdout.write(out, () => process.exit(0)));
s.on('error', (e) => process.stdout.write('ERROR ' + e.message, () => process.exit(0)));
setTimeout(() => process.stdout.write(out + ' TIMEOUT', () => process.exit(0)), 30000).unref();
EOF
b64=$(base64 -w0 /tmp/fff-cell-agent-sock.js)
g "echo $b64 | base64 -d >/tmp/fff-cell-agent-sock.js && chmod 0644 /tmp/fff-cell-agent-sock.js" || fail "could not copy the cell's socket client into the guest"
cv=$(g 'sudo cat /usr/local/lib/fff/ops/claude.version')
cell_launch() { g "sudo -u $1 node /tmp/fff-cell-agent-sock.js /run/fff-e2e-cell-agent/claude.sock $2 /srv/fff/projects/e2e-cell/home/.claude $cv" || true; } # AS CWD
out=$(cell_launch fff-e2e-cell /srv/fff/projects/e2e-cell/base)
echo "$out"
printf '%s\n' "$out" | head -n 1 | matches -x OK || fail "the cell's agents' launcher did not answer OK: $out; $(cell_agent_log)"
printf '%s' "$out" | matches 'Claude Code' || fail "Claude Code did not run as the cell's agents' account: $out"
g 'sudo journalctl -t fff-e2e-cell-agent --no-pager -n 20 -o cat' | matches -E 'starting Claude Code .* as fff-e2e-cell-agent in /srv/fff/projects/e2e-cell/base' || fail "the journal does not show Claude Code started as fff-e2e-cell-agent: $(cell_agent_log)"
out=$(cell_launch fff-e2e-cell /srv/fff/data)
printf '%s' "$out" | matches '^ERR .*not under /srv/fff/projects/e2e-cell' || fail "the cell's agents' launcher ran in the hub's data folder: $out"
out=$(cell_launch fff /srv/fff/projects/e2e-cell/base)
printf '%s' "$out" | matches '^ERROR .*EACCES' || fail "the hub's account reached the cell's agents' socket: $out"
echo "ok: a project cell's agents: create made fff-e2e-cell-agent, its socket (0600 fff-e2e-cell), unit and views; an agent through it runs as fff-e2e-cell-agent, sees the cell's data and nothing of the hub's, and the hub's account cannot connect"
# A request that is not one gets a refusal, and nothing is made.
seen=$(cell_answers e2e-bad | wc -l)
cell_request create e2e-bad 80
res=$(cell_result e2e-bad "$seen")
echo "MEASURE the refused answer: $res"
[ "$(jq -r .ok <<<"$res")" = false ] && [ -n "$(jq -r '.error // empty' <<<"$res")" ] || fail "a request for port 80 was not refused with an error: $res"
if g 'id fff-e2e-bad' >/dev/null 2>&1 || g 'sudo test -e /srv/fff/projects/e2e-bad'; then fail "the refused request made an account or a folder"; fi
# Its start once it is down (w11544): the worker's fffctl, in the worker's own sandbox (its unit cannot write /etc), only with
# the portal's grant for this cell; root's fff-cell-apply starts it.
cell_start() { g "sudo systemd-run --quiet --wait --pipe -p User=fff-ops -p ProtectSystem=strict -p 'ReadWritePaths=/srv/fff -/run/fff -/var/lib/sudo' /usr/local/lib/fff/ops-bin/fffctl cell start $1 2>&1"; }
cgrant() { g "echo $(printf '{"by":"ci","name":"CI","at":"%s","expires":"%s","cell":"%s"}' "$(date -u +%FT%TZ)" "$(date -u -d '+10 min' +%FT%TZ)" "$1" | base64 -w0) | base64 -d | sudo -u fff tee /srv/fff/data/ops-cell-start.grant >/dev/null"; }
before=$(g 'sudo sha256sum /srv/fff/projects/e2e-cell/config/config.json /etc/fff/cells/e2e-cell/vault.key')
if out=$(cell_start e2e-cell); then fail "a cell start with no grant was taken: $out"; fi
printf '%s' "$out" | matches 'no cell start was asked for' || fail "a cell start with no grant: $out"
cgrant e2e-cell
if out=$(cell_start e2e-cell); then fail "a running cell was started: $out"; fi
printf '%s' "$out" | matches 'is not stopped' || fail "a start of a running cell: $out"
g 'sudo test ! -e /srv/fff/data/ops-cell-start.grant' || fail "a refused cell start kept its grant"
# Dead as a crash leaves it: systemd's failed state, with no restart of its own.
g 'd=/run/systemd/system/fff-cell@e2e-cell.service.d; sudo mkdir -p $d; printf "[Service]\nRestart=no\n" | sudo tee $d/e2e.conf >/dev/null; sudo systemctl daemon-reload; sudo systemctl kill -s KILL fff-cell@e2e-cell.service'
wait_for 30 "the killed cell is failed" g 'systemctl is-failed --quiet fff-cell@e2e-cell.service'
g 'sudo rm -f /run/systemd/system/fff-cell@e2e-cell.service.d/e2e.conf; sudo systemctl daemon-reload'
cgrant e2e-cell
seen=$(cell_answers e2e-cell | wc -l)
out=$(cell_start e2e-cell) || fail "the cell start was refused: $out"
res=$(cell_result e2e-cell "$seen")
echo "MEASURE the start answer: $res"
[ "$(jq -r '[.action, .ok] | map(tostring) | join(" ")' <<<"$res")" = "start true" ] || fail "the start answer is not ok: $res; fff-cell-apply's journal: $(cell_log)"
g 'curl -fsS -m 10 http://127.0.0.1:7411/api/health' | matches . || fail "the started cell does not answer its /api/health"
[ "$(g 'sudo sha256sum /srv/fff/projects/e2e-cell/config/config.json /etc/fff/cells/e2e-cell/vault.key')" = "$before" ] || fail "the start changed the cell's config or key"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl cell status e2e-cell') || fail "the worker's cell status: $out"
printf '%s' "$out" | matches 'memory:  own memory (anon) [0-9]* MB, cap [0-9]* MB; act now' || fail "cell status shows no memory: $out"
printf '%s' "$out" | matches 'by ci: it answered' || fail "cell status does not show the start: $out"
echo "ok: a stopped project cell is started by the worker's fffctl from its own sandbox, only with a grant for it, and its config and key stay"
seen=$(cell_answers e2e-cell | wc -l)
cell_request archive e2e-cell 7411
res=$(cell_result e2e-cell "$seen")
echo "MEASURE the archive answer: $res"
[ "$(jq -r '[.action, .ok] | map(tostring) | join(" ")' <<<"$res")" = "archive true" ] || fail "the archive answer is not ok: $res"
[ "$(g 'systemctl is-active fff-cell@e2e-cell.service' || true)" != active ] || fail "fff-cell@e2e-cell is still active after its archive"
[ "$(g 'systemctl is-enabled fff-cell@e2e-cell.service' || true)" != enabled ] || fail "fff-cell@e2e-cell is still enabled after its archive"
[ "$(g 'sudo stat -c "%a %U" /srv/fff/projects/e2e-cell/config/config.json')" = "600 fff-e2e-cell" ] || fail "the archived cell's folder or config is gone"
g 'id fff-e2e-cell' >/dev/null || fail "the archived cell's account is gone"
[ "$(g 'systemctl is-active fff-e2e-cell-agent.socket' || true)" != active ] || fail "fff-e2e-cell-agent.socket is still active after the cell's archive"
[ "$(g 'systemctl is-enabled fff-e2e-cell-agent.socket' || true)" != enabled ] || fail "fff-e2e-cell-agent.socket is still enabled after the cell's archive"
[ "$(g 'systemctl is-active fff-e2e-cell-agent-views.service' || true)" != active ] || fail "the cell's agents' views are still mounted after its archive"
[ "$(g "systemctl list-units 'fff-e2e-cell-agent@*' --state=active --no-legend --plain" | grep -c . || true)" = 0 ] || fail "an fff-e2e-cell-agent@ instance still runs after the cell's archive"
g 'id fff-e2e-cell-agent' >/dev/null || fail "the archived cell's agents' account is gone"
health >/dev/null || fail "the hub does not answer after the cell's create and archive"
echo "ok: a project cell: the hub's request made e2e-cell (its own account, a 0700 folder, its key, active, answering), a bad request was refused, and its archive stopped it and its agents and kept its folder and accounts"

step "update: build beside the running portal, drain, switch, verify"
before=$(sha_of)
git -C "$ROOT" -c user.name=ci -c user.email=ci@users.noreply.github.com commit -q --allow-empty -m "ci: an update to install"
main_at_head
git -C "$ROOT" bundle create /tmp/ff.bundle HEAD main
g 'cat > /tmp/ff.bundle.new && mv /tmp/ff.bundle.new /tmp/ff.bundle && chmod 644 /tmp/ff.bundle' </tmp/ff.bundle
want=$(git -C "$ROOT" rev-parse --short=7 HEAD)
# Blocking (w517): it returns once the new release is verified, having shown each stage.
t0=$(date +%s)
set +e
out=$(g 'sudo fffctl update --drain-minutes 0' 2>&1)
rc=$?
set -e
echo "$out"
[ "$rc" = 0 ] || fail "fffctl update: exit $rc, not 0"
printf '%s' "$out" | matches -E 'built [0-9a-f]{12} in ' || fail "fffctl update did not say what it built"
printf '%s' "$out" | matches -E '^verified: [0-9a-f]{12} runs' || fail "fffctl update did not wait for the verification"
echo "MEASURE blocking update: $(($(date +%s) - t0)) s from fffctl update to its 'verified'"
down=0
until [ "$(health 2>/dev/null | jq -r .sha 2>/dev/null)" = "$want" ]; do
  health >/dev/null 2>&1 || down=$((down + 2))
  [ $(($(date +%s) - t0)) -lt 900 ] || fail "the portal does not run $want after 900 s"
  sleep 2
done
echo "MEASURE update: $(($(date +%s) - t0)) s from fffctl update to the new version answering; health unanswered for about $down s of it"
g 'sudo cat /srv/fff/data/update.result.json' | jq -e --arg w "$want" '.ok == true and (.headAfter | startswith($w)) and (.headBefore | length) > 0' || fail "update.result.json does not record the switch to $want"
# w5505: what root runs code from is root's and read-only to fff: the clone, the releases, the links; $FFF_ROOT root:fff
# 1770, so fff cannot rename /srv/fff/app away; the release is clean and at its commit.
owners=$(g 'sudo stat -c "%U:%G %a %n" /srv/fff /srv/fff/app /srv/fff/app/releases /srv/fff/app/repo.git /srv/fff/app/current/ /srv/fff/app/current/server')
echo "$owners"
[ "$(printf '%s\n' "$owners" | sed -n 1p | cut -d' ' -f1-2)" = "root:fff 1770" ] || fail "/srv/fff is not root:fff 1770"
[ "$(printf '%s\n' "$owners" | sed 1d | cut -d' ' -f1-2 | sort -u)" = "root:root 755" ] || fail "the app folder, the releases, the clone or the release are not root's 0755"
g 'sudo sh -c "find /srv/fff/app/current/ ! -user root -print -quit | grep . && exit 1; test \"\$(stat -c %U /srv/fff/app/current)\" = root"' || fail "something in the current release, or the link, is not root's"
if g 'sudo -u fff touch /srv/fff/app/current/server/w5505 /srv/fff/app/update.prepared.json' 2>/dev/null; then fail "fff could write into the release or the app folder"; fi
ok_tree=$(g 'sudo bash -c ". /usr/local/lib/fff/lib.sh; load_conf; d=\$(readlink -e \$CURRENT); release_problem \$d \$(cat \$d.ready)"')
[ -z "$ok_tree" ] || fail "the current release is not fit to run: $ok_tree"
[ "$(g 'sudo -u fff env HOME=/srv/fff/home git -C /srv/fff/app/current rev-parse --short=7 HEAD')" = "$want" ] || fail "fff's git does not read the root's release (safe.directory)"
echo "ok: the clone, the releases and the links are root's and read-only to fff, and the current release is clean at $want"
# w5523: the release was built by the build account, not fff: what fff can write in the running release's dependencies
# and web build is nothing, the account is its own (not in fff's group, no shell), and its home (npm's cache) is closed.
printf '%s\n' "$out" | matches -F 'web build as fffbuild' || g 'sudo journalctl -u fff-update.service --no-pager -o cat' | matches -F 'web build as fffbuild' ||
  fail "the update's web build did not run as fffbuild: $(g 'sudo journalctl -u fff-update.service --no-pager -o cat | grep -E "as (fff|fffbuild)$|SECURITY" | tail -n 4')"
if g 'sudo journalctl --no-pager -o cat' | matches -F 'SECURITY: the build account'; then fail "an update fell back to building as fff: $(g 'sudo journalctl --no-pager -o cat | grep -F "SECURITY: the build account" | tail -n 1')"; fi
g 'id fffbuild && getent passwd fffbuild | cut -d: -f7 | grep -qx /usr/sbin/nologin && ! id -nG fffbuild | tr " " "\n" | grep -qx fff' || fail "fffbuild is missing, has a login shell, or is in fff's group"
[ "$(g 'sudo stat -c "%U:%G %a" /var/lib/fff-build')" = "fffbuild:fffbuild 700" ] || fail "/var/lib/fff-build is not fffbuild's 0700"
g 'sudo test -d /var/lib/fff-build/.npm' || fail "npm's cache is not in the build account's home"
w=$(g 'sudo -u fff find /srv/fff/app/current/ /srv/fff/app/current/node_modules/ /srv/fff/app/current/web/node_modules/ /srv/fff/app/current/web/dist/ /var/lib/fff-build -writable -print -quit 2>/dev/null; true')
[ -z "$w" ] || fail "fff can write $w"
for p in node_modules/w5523 web/node_modules/w5523 web/dist/w5523 web/dist/index.html; do
  if g "sudo -u fff sh -c 'echo x >>/srv/fff/app/current/$p'" 2>/dev/null; then fail "fff could write /srv/fff/app/current/$p"; fi
done
if g 'sudo -u fff touch /var/lib/fff-build/.npmrc' 2>/dev/null; then fail "fff could write the build account's .npmrc"; fi
[ -z "$(g 'pgrep -u fffbuild -l; true')" ] || fail "the build account still runs after the build: $(g 'pgrep -u fffbuild -l')"
echo "ok: the release was built as fffbuild, fff can write nothing in its node_modules, web build or the build account's home"
wait_for 300 "the update verified" g 'test ! -e /srv/fff/data/update.verifying.json'
# A verified update leaves the marker the portal's machine rollout reads (server/machineRollout.ts, w887); the server
# retires it to update.verified.done.json once it has taken it, so either file counts.
marker() { g 'sudo sh -c "cat /srv/fff/data/update.verified.json /srv/fff/data/update.verified.done.json 2>/dev/null; true"' | jq -e --arg w "$1" 'select(.sha | startswith($w))' >/dev/null; }
wait_for 120 "update.verified.json records the verified update to $want" marker "$want"
echo "ok: $before -> $want"
out=$(g 'sudo fffctl update --drain-minutes 0' 2>&1)
echo "$out"
printf '%s' "$out" | matches -E "^already up to date at $want" || fail "a second fffctl update did not say it was already up to date"
# The orchestration worker (w597) after that restart: its socket still listens and Claude Code still starts through it.
# Its process lives in fff-ops@.service, not in the portal's unit, so a portal restart ends only its connection.
g 'systemctl is-active fff-ops.socket' | matches -x active || fail "fff-ops.socket did not survive the portal's update"
g 'sudo -u fff node /tmp/fff-ops-sock.js' | head -n 1 | matches -x OK || fail "the worker's launcher does not answer after the portal's update"
# Its deploy: fffctl update through its wrapper is refused without the grant the portal leaves on ops_worker deploy, and
# with one that ran out; a fresh one is used once, asks for the update and is gone.
grant() { g "echo $(printf '{"by":"ci","name":"CI","at":"%s","expires":"%s"}' "$(date -u +%FT%TZ)" "$1" | base64 -w0) | base64 -d | sudo -u fff tee /srv/fff/data/ops-deploy.grant >/dev/null"; }
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl update 2>&1' || true)
printf '%s' "$out" | matches 'no deploy was asked for' || fail "the worker's fffctl update ran without a grant: $out"
grant 2020-01-01T00:00:00Z
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl update 2>&1' || true)
printf '%s' "$out" | matches 'ran out' || fail "the worker's fffctl update took a grant that ran out: $out"
g 'test ! -e /srv/fff/data/ops-deploy.grant' || fail "a grant that ran out was not removed"
grant "$(date -u -d '+10 min' +%FT%TZ)"
since=$(g 'date +%s')
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl update 2>&1' || true)
echo "$out"
printf '%s' "$out" | matches "deploy asked for by ci; the portal runs .* at commit $want" || fail "the worker's deploy did not say what it started from: $out"
g 'test ! -e /srv/fff/data/ops-deploy.grant' || fail "the deploy grant was not used up"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl update 2>&1' || true)
printf '%s' "$out" | matches 'no deploy was asked for' || fail "a deploy grant worked twice: $out"
# Finished means fff-update ran for it and ended, not only that it is idle now (the path unit may not have fired yet): a
# request still running would answer the next step's update for it.
wait_for 600 "the worker's update request finished (already up to date)" g "test ! -e /srv/fff/data/update.wanted && ! systemctl is-active --quiet fff-update.service && sudo journalctl -u fff-update.service --since @$since -o cat --no-pager | grep -E 'Deactivated successfully|Finished|Failed with result' >/dev/null"
wait_for 300 "the portal answers after the worker's update request" health
[ "$(sha_of)" = "$want" ] || fail "the portal does not run $want after the worker's update request"
# Its restart (w974): the same gate with its own grant. Refused without one and with one that ran out; a fresh one is used
# once, drains (nothing is busy here), restarts the portal on the same release and is gone.
rgrant() { g "echo $(printf '{"by":"ci","name":"CI","at":"%s","expires":"%s"}' "$(date -u +%FT%TZ)" "$1" | base64 -w0) | base64 -d | sudo -u fff tee /srv/fff/data/ops-restart.grant >/dev/null"; }
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl restart 2>&1' || true)
printf '%s' "$out" | matches 'no restart was asked for' || fail "the worker's fffctl restart ran without a grant: $out"
rgrant 2020-01-01T00:00:00Z
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl restart 2>&1' || true)
printf '%s' "$out" | matches 'ran out' || fail "the worker's fffctl restart took a grant that ran out: $out"
g 'sudo test ! -e /srv/fff/data/ops-restart.grant' || fail "a restart grant that ran out was not removed"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl update 2>&1' || true)
printf '%s' "$out" | matches 'no deploy was asked for' || fail "a restart grant is a deploy grant: $out"
rgrant "$(date -u -d '+10 min' +%FT%TZ)"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl update 2>&1' || true)
printf '%s' "$out" | matches 'no deploy was asked for' || fail "a restart grant started a deploy: $out"
g 'sudo test -e /srv/fff/data/ops-restart.grant' || fail "a deploy attempt used up the restart grant"
pid=$(g 'systemctl show -p MainPID --value fff-portal.service')
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl restart 2>&1' || true)
echo "$out"
printf '%s' "$out" | matches "restart asked for by ci; the portal runs .* at commit $want" || fail "the worker's restart did not say what it runs: $out"
g 'sudo test ! -e /srv/fff/data/ops-restart.grant' || fail "the restart grant was not used up"
out=$(g 'sudo -u fff-ops /usr/local/lib/fff/ops-bin/fffctl restart 2>&1' || true)
printf '%s' "$out" | matches 'no restart was asked for' || fail "a restart grant worked twice: $out"
restarted() { [ "$(g 'systemctl show -p MainPID --value fff-portal.service')" != "$pid" ]; }
wait_for 300 "the portal restarted after the worker's restart" restarted
wait_for 300 "the portal answers after the worker's restart" health
[ "$(sha_of)" = "$want" ] || fail "the portal does not run $want after the worker's restart"
g 'rm -f /tmp/fff-ops-sock.js'
echo "ok: the orchestration worker survives the portal's update, and deploys and restarts only with a fresh grant, once"

step "a broken update is rolled back by itself"
good=$want
# With the agents' own account switched on explicitly (w5598, lothsahn: "Show the deploy's own rollback still works with it on").
# Written in place (cat >), so config.json keeps its owner and mode.
# shellcheck disable=SC2016 # the guest's shell expands $f
printf '%s\n' 'f=/srv/fff/config/config.json; jq ".agentAccount = \"on\"" "$f" >/tmp/c.json && cat /tmp/c.json >"$f" && rm -f /tmp/c.json' >/tmp/agent-on.sh
g "echo $(base64 -w0 /tmp/agent-on.sh) | base64 -d >/tmp/agent-on.sh && sudo sh /tmp/agent-on.sh"
g 'sudo jq -r .agentAccount /srv/fff/config/config.json' | matches -x on || fail "could not set agentAccount on"
sed -i '1i throw new Error("ci: broken on purpose");' "$ROOT/server/index.ts"
git -C "$ROOT" -c user.name=ci -c user.email=ci@users.noreply.github.com commit -q -am "ci: a broken update"
bad=$(git -C "$ROOT" rev-parse --short=7 HEAD)
main_at_head
git -C "$ROOT" bundle create /tmp/ff.bundle HEAD main
g 'cat > /tmp/ff.bundle.new && mv /tmp/ff.bundle.new /tmp/ff.bundle && chmod 644 /tmp/ff.bundle' </tmp/ff.bundle
# Blocking: it ends with the rollback and exit 1. Expected within about a minute (fast: 45 s, checks every 10 s) or 6
# (production: 5 min); on a timeout, say why first.
t0=$(date +%s)
set +e
out=$(g 'sudo fffctl update --drain-minutes 0' 2>&1)
rc=$?
set -e
echo "$out"
[ "$rc" = 1 ] || fail "fffctl update of a broken commit: exit $rc, not 1"
printf '%s' "$out" | matches 'the update FAILED: rolled back' || fail "fffctl update did not say it was rolled back"
printf '%s' "$out" | matches 'journalctl -u fff-update' || fail "fffctl update did not say where the details are"
until g 'sudo cat /srv/fff/data/update.result.json' 2>/dev/null | jq -e '.ok == false and (.error | test("rolled back"))' >/dev/null 2>&1; do
  if [ $(($(date +%s) - t0)) -ge "$([ "$TIMING" = fast ] && echo 240 || echo 600)" ]; then
    g 'sudo fffctl status; sudo cat /srv/fff/data/update.result.json /srv/fff/data/update.verifying.json; sudo ls -la /srv/fff/app /srv/fff/data; sudo journalctl --no-pager -n 60 -u fff-update -u fff-health -u fff-portal' || true
    fail "no rollback in time"
  fi
  sleep 5
done
echo "ok: rolled back to $good ($(($(date +%s) - t0)) s)"
# A rollback is not a verification: no marker, so the machines are not updated to the release that failed.
if marker "$bad"; then fail "a rolled-back update wrote update.verified.json for $bad"; fi
echo "ok: no update.verified.json for the rolled-back $bad"
wait_for 300 "the portal runs $good again" runs_commit "$good"
g 'ls /srv/fff/data/orchestrator-inbox/ 2>/dev/null | tail -n 3; sudo sh -c "cat /srv/fff/data/orchestrator-inbox/*.txt 2>/dev/null | tail -n 5"' || true
g 'systemctl is-active fff-agent.socket' | matches -x active || fail "fff-agent.socket is not listening after the rollback (w5598)"
out=$(g 'sudo -u fff node /tmp/fff-agent-sock.js' || true)
printf '%s\n' "$out" | head -n 1 | matches -x OK || fail "the agents' launcher does not answer after the rollback with agentAccount on: $out"
echo "ok: with agentAccount on, the broken update rolled back, and the portal's agents still start as fff-agent"
git -C "$ROOT" reset -q --hard HEAD~1

step "a hung server is restarted by fff-health"
pid=$(g 'systemctl show -p MainPID --value fff-portal')
g "sudo kill -STOP $pid"
wait_for 600 "a new server process" bash -c "[ \"\$(/usr/local/sbin/fff-vm ssh 'systemctl show -p MainPID --value fff-portal')\" != $pid ]"
wait_for 300 "the portal answers again" health

step "prepare-shutdown holds the portal (ExecCondition), fffctl start brings it back"
g 'sudo fffctl prepare-shutdown --drain-minutes 0'
sleep 20
st=$(g 'systemctl is-active fff-portal' || true)
[ "$st" = inactive ] || fail "the held portal is '$st', not inactive (Restart=always started it again?)"
echo "MEASURE held portal: $st; $(g 'systemctl show -p Result -p NRestarts fff-portal | tr "\n" " "')"
g 'sudo fffctl start'
wait_for 120 "the portal answers after fffctl start" health

step "nightly: drain, cold restart, snapshot"
b1=$(boot_id)
pid1=$(cat /run/libvirt/qemu/$VM.pid)
/usr/local/sbin/fff-vm nightly --now
[ "$(cat /run/libvirt/qemu/$VM.pid)" != "$pid1" ] || fail "the nightly did not cold-start QEMU"
[ "$(boot_id)" != "$b1" ] || fail "the guest did not boot again"
/usr/local/sbin/fff-vm snapshots | matches '^fff-nightly-' || fail "no nightly snapshot"
wait_for 300 "the portal answers after the nightly" health
journalctl -u fff-vm-nightly --no-pager -n 0 >/dev/null 2>&1 || true
echo "ok: nightly ($(/usr/local/sbin/fff-vm snapshots | tr '\n' ' '))"
# The guest install masked tmp.mount (w537): from this boot on, /tmp is on the root disk, not a tmpfs of half the RAM.
[ "$(g 'systemctl is-enabled tmp.mount' || true)" = masked ] || fail "the guest install did not mask tmp.mount"
if g 'findmnt -n /tmp' >/dev/null 2>&1; then fail "/tmp is still its own mount after a boot: $(g 'findmnt -n /tmp')"; fi
[ "$(g 'df --output=target /tmp | tail -n 1')" = / ] || fail "/tmp is not on the root filesystem"
echo "MEASURE /tmp after the nightly boot: $(g 'df -h --output=source,fstype,size,avail /tmp | tail -n 1')"

step "after a cold restart every critical unit is up, and the watchdog brings back one that is stopped (w698)"
# The cold restart above booted the guest: the units must have come up by themselves (fff-ops.socket did not, on 2026-10-08:
# an ordering cycle at boot made systemd drop its start job), with no cycle in this boot's journal.
wait_for 240 "every critical unit is active and enabled after the boot" g 'sudo fffctl units --check'
# ("cyc[l]e": the pattern in the sudo log line of this very command must not match itself)
out=$(g 'sudo journalctl -b --no-pager -g "ordering cyc[l]e" 2>&1' || true)
if printf '%s' "$out" | matches -i 'ordering cycle'; then fail "systemd broke an ordering cycle at this boot: $out"; fi
g 'systemctl is-active fff-ops.socket' | matches -x active || fail "fff-ops.socket is not active after the boot"
g 'sudo fffctl status' | matches -F 'tailscale: ' || fail "fffctl status lacks the tailscale line"
g 'sudo fffctl status' | matches -F 'fff-ops.socket' || fail "fffctl status lacks the unit table"
# The watchdog: stop the worker's socket, the way it was found on 2026-10-08, and wait for fff-health (30 s; 10 s in the fast mode).
g 'sudo systemctl stop fff-ops.socket'
g 'systemctl is-active fff-ops.socket' | matches -x active && fail "fff-ops.socket did not stop"
wait_for 120 "fff-health restarts the stopped fff-ops.socket" g 'systemctl is-active --quiet fff-ops.socket'
# fff-watchdog restarts fff-ops.socket inside its unit loop and writes unit-watchdog.json after the loop finishes (wd_publish),
# so poll for the published event instead of racing against wd_publish.
wait_for 30 "the watchdog's file records the restart of fff-ops.socket" g 'sudo jq -e "[.events[] | select(.unit == \"fff-ops.socket\" and .action == \"restart\")] | length > 0" /srv/fff/data/unit-watchdog.json'
g 'sudo journalctl -t fff-watchdog --no-pager -n 20' | matches 'restarted fff-ops.socket' || fail "the restart is not in the journal (tag fff-watchdog)"
g 'sudo fffctl status' | matches -F 'fff-ops.socket restart (attempt 1)' || fail "fffctl status does not show the restart"
# The vault key loads after this cold restart too (w736, w5506): systemd opened the key afresh at this boot, and the fence holds.
g 'sudo journalctl -u fff-portal.service -b --no-pager -o cat' | matches -F 'vault key: from the descriptor systemd opened (fff-vault-key)' || fail "the portal did not load the vault key after the cold restart"
out=$(g 'sudo fffctl fence-check' 2>&1) || fail "fffctl fence-check after the cold restart: $out"
echo "ok: the portal loads the vault key from its descriptor after the cold restart, and its account still opens neither the key nor the portal's memory"
# A disabled critical unit is enabled again (a restart of the VM would have left it down).
g 'sudo systemctl disable fff-update.path'
wait_for 120 "fff-health enables the disabled fff-update.path" g 'systemctl is-enabled fff-update.path | grep -qx enabled'
g 'sudo fffctl watchdog reset'
echo "ok: all critical units up after the boot, no ordering cycle; a stopped fff-ops.socket and a disabled fff-update.path are put right by fff-health, logged and shown by fffctl status"

step "a size change in fff-vm.conf: install.sh leaves the running VM alone, the nightly applies it (w537)"
mem_kib() { virsh dumpxml "$@" $VM | sed -n "s|.*<memory unit='KiB'>\([0-9]*\)</memory>.*|\1|p"; }
[ "$(mem_kib --inactive)" = 4194304 ] || fail "the VM is not defined at the default 4096 MiB: $(mem_kib --inactive) KiB"
sed -i '/^VM_MEMORY_MB=/d' /etc/fff-vm/fff-vm.conf
echo 'VM_MEMORY_MB=3072' >>/etc/fff-vm/fff-vm.conf
pid1=$(cat /run/libvirt/qemu/$VM.pid)
deploy/vm/host/install.sh --host-only 2>&1 | tee /tmp/resize-install.log
[ "$(cat /run/libvirt/qemu/$VM.pid)" = "$pid1" ] || fail "install.sh restarted the VM for a size change"
matches -F 'fff-vm.conf changes the running domain (memory 4096 -> 3072 MiB): fff-vm nightly applies it' /tmp/resize-install.log ||
  fail "install.sh did not say the nightly applies the change"
[ "$(mem_kib --inactive)" = 4194304 ] || fail "install.sh redefined the running VM"
/usr/local/sbin/fff-vm status | tee /tmp/resize-status.txt
matches -F 'definition: fff-vm.conf asks for memory 4096 -> 3072 MiB: the next nightly applies it' /tmp/resize-status.txt ||
  fail "fff-vm status does not show the pending change"
b1=$(boot_id)
/usr/local/sbin/fff-vm nightly --now 2>&1 | tee /tmp/resize-nightly.log
matches -F 'applying fff-vm.conf to fff-portal: memory 4096 -> 3072 MiB' /tmp/resize-nightly.log || fail "the nightly did not log the change"
matches -F 'applied: memory 4096 -> 3072 MiB' /tmp/resize-nightly.log || fail "the nightly did not apply the change"
! matches 'notify' /tmp/resize-nightly.log || fail "the nightly alerted"
[ "$(boot_id)" != "$b1" ] || fail "the guest did not boot again"
[ "$(mem_kib --inactive)" = 3145728 ] || fail "the VM is not defined at 3072 MiB: $(mem_kib --inactive) KiB"
[ "$(mem_kib)" = 3145728 ] || fail "the VM does not run at 3072 MiB: $(mem_kib) KiB"
virsh dominfo $VM | grep -i memory
matches "<memory unit='KiB'>4194304</memory>" /etc/fff-vm/domain.libvirt-prev.xml || fail "the previous definition is not kept"
wait_for 300 "the portal answers after the resize" health
gtotal=$(g "free -m | awk '/^Mem:/ {print \$2}'")
echo "MEASURE guest memory after the resize to 3072 MiB: total $gtotal MiB"
[ "$gtotal" -gt 2600 ] || fail "the guest sees $gtotal MiB, not about 3 GiB"
[ "$gtotal" -le 3072 ] || fail "the guest sees $gtotal MiB, more than 3 GiB"
/usr/local/sbin/fff-vm status | tee /tmp/resize-status.txt
matches -E '^VM fff-portal: running \(2 vCPUs, 3072 MiB' /tmp/resize-status.txt || fail "fff-vm status does not show the new size"
matches -Fx '  definition: matches fff-vm.conf' /tmp/resize-status.txt || fail "fff-vm status does not say it matches"
echo "ok: 4096 -> 3072 MiB by the nightly; install.sh left the running VM alone"

step "a size libvirt cannot run: the nightly goes back to the previous definition (w537)"
echo 'VM_VCPUS=5000' >>/etc/fff-vm/fff-vm.conf
/usr/local/sbin/fff-vm nightly --now 2>&1 | tee /tmp/bad-nightly.log
matches -E 'notify: fff-vm: VM settings (not applied|rolled back)' /tmp/bad-nightly.log || fail "no alert about the refused size"
echo "MEASURE where libvirt refused 5000 vCPUs: $(grep -oE 'notify: fff-vm: VM settings (not applied|rolled back): .{0,300}' /tmp/bad-nightly.log | head -n 1)"
virsh dominfo $VM | matches -E '^CPU\(s\): +2$' || fail "the VM does not run its previous 2 vCPUs"
[ "$(virsh dumpxml --inactive $VM | sed -n "s|.*<vcpu[^>]*>\([0-9]*\)</vcpu>.*|\1|p")" = 2 ] || fail "the VM is not defined with its previous 2 vCPUs"
wait_for 300 "the portal answers after going back" health
/usr/local/sbin/fff-vm status | matches -F 'not tried again until fff-vm.conf changes' || fail "fff-vm status does not show the rejected size"
sed -i '/^VM_VCPUS=5000$/d' /etc/fff-vm/fff-vm.conf
/usr/local/sbin/fff-vm status | matches -Fx '  definition: matches fff-vm.conf' || fail "fff-vm status after fff-vm.conf is put back"
echo "ok: a size libvirt cannot run is not kept; the VM runs its previous definition"

if [ "$MODE" = zvol ]; then
  step "the disk grows while the VM runs, and vm-rollback.sh still goes back to a snapshot from before it (w11624)"
  VOL=fffci/fff-vm/disk0
  rootfs_gib() { g "df -BG --output=size / | tail -n 1 | tr -dc 0-9"; }
  volsize_gib() { echo $(($(zfs get -H -p -o value volsize "$VOL") / 1073741824)); }
  g 'echo before | sudo tee /srv/fff/grow-marker >/dev/null; sync'
  zfs snapshot "$VOL@keep-e2e-before-grow"
  g 'echo after | sudo tee /srv/fff/grow-marker >/dev/null; sync'
  b1=$(boot_id)
  pid1=$(cat /run/libvirt/qemu/$VM.pid)
  echo "MEASURE before the grow: guest / $(rootfs_gib) GiB; $(zfs list -H -o space "$VOL")"
  deploy/vm/host/vm-grow-disk.sh --check
  deploy/vm/host/vm-grow-disk.sh --dry-run --to 20
  [ "$(volsize_gib)" = 16 ] || fail "the dry run grew the disk"
  if deploy/vm/host/vm-grow-disk.sh --yes --to 12; then fail "a shrink was not refused"; fi
  if deploy/vm/host/vm-grow-disk.sh --yes --to 500; then fail "a size the pool cannot hold was not refused"; fi
  [ "$(volsize_gib)" = 16 ] || fail "a refused grow changed the disk"
  t0=$(date +%s)
  deploy/vm/host/vm-grow-disk.sh --yes --to 20
  echo "MEASURE the grow took $(($(date +%s) - t0)) s"
  echo "MEASURE after the grow: guest / $(rootfs_gib) GiB; $(zfs list -H -o space "$VOL")"
  [ "$(boot_id)" = "$b1" ] || fail "the grow restarted the guest"
  [ "$(cat /run/libvirt/qemu/$VM.pid)" = "$pid1" ] || fail "the grow restarted QEMU"
  [ "$(rootfs_gib)" -ge 18 ] || fail "the guest's / did not grow"
  [ "$(zfs get -H -p -o value refreservation "$VOL")" -ge $((20 * 1073741824)) ] || fail "the new space is not reserved"
  deploy/vm/host/vm-grow-disk.sh --yes --to 20 || fail "a second run did not find everything done"
  /usr/local/sbin/fff-vm nightly --now
  wait_for 300 "the portal answers after a cold restart on the grown disk" health
  [ "$(rootfs_gib)" -ge 18 ] || fail "the guest's / is small again after a cold restart"

  deploy/vm/host/vm-rollback.sh --yes keep-e2e-before-grow
  wait_for 600 "the portal answers after the rollback" health
  [ "$(volsize_gib)" = 16 ] || fail "the rollback did not bring the 16 GiB disk back"
  [ "$(g 'sudo cat /srv/fff/grow-marker')" = before ] || fail "the rollback did not bring the old data back"
  echo "MEASURE after the rollback: guest / $(rootfs_gib) GiB"
  zfs list -o space -r fffci/fff-vm
  deploy/vm/host/vm-grow-disk.sh --yes --to 20
  [ "$(rootfs_gib)" -ge 18 ] || fail "the guest's / did not grow after the rollback"
  # uninstall.sh deletes disk0 alone; the volume the rollback set aside is a clone of it by now.
  for old in $(zfs list -H -o name -r fffci/fff-vm | grep 'disk0-before-rollback-'); do zfs destroy -r "$old"; done
  echo "ok: grown while running, rolled back to the smaller disk, grown again"
fi

step "hang detection: neither the agent nor the portal answers -> reset"
b1=$(boot_id)
since=$(date -u '+%Y-%m-%d %H:%M:%S UTC')
g 'sudo systemctl stop fff-health.timer fff-portal qemu-guest-agent' || true
wait_for 900 "the watch reset the VM" rebooted_since "$b1"
# Read the whole journal first: grep -m1 stops at its match and journalctl, still writing, dies of SIGPIPE, which
# pipefail turns into a failure (a 10 s watch writes enough lines for that; main run 37420115848). Only this step's
# lines: a reset during the first boot is in the journal too.
watch_log=$(journalctl -u fff-vm-watch --no-pager --since "$since")
tail -n 30 <<<"$watch_log"
grep -q 'resetting' <<<"$watch_log" || fail "no reset in the watch's log since $since"
wait_for 300 "the portal answers after the reset" health

step "watchdog device: a guest that stops petting it is reset"
b1=$(boot_id)
wait_for 300 "watchdog0 armed again" g 'test "$(cat /sys/class/watchdog/watchdog0/state)" = active'
systemctl stop fff-vm-watch.timer
# PID 1 lets go of the device cleanly, then a process opens it and dies without the magic close: nobody pets it.
g 'printf "[Manager]\nRuntimeWatchdogSec=off\n" | sudo tee /etc/systemd/system.conf.d/99-ci.conf >/dev/null && sudo systemctl daemon-reexec'
g "sudo sh -c 'exec 3>/dev/watchdog; echo x >&3; kill -9 \$\$'" || true
wait_for 300 "the watchdog reset the VM" rebooted_since "$b1"
events_log=$(journalctl -u fff-vm-events --no-pager)
grep -m1 'watchdog fired' <<<"$events_log" || fail "fff-vm events did not see the watchdog"
g 'sudo rm -f /etc/systemd/system.conf.d/99-ci.conf'
systemctl start fff-vm-watch.timer

step "uninstall"
deploy/vm/host/uninstall.sh --dry-run
virsh dominfo $VM >/dev/null || fail "the uninstall dry run removed the VM"
deploy/vm/host/uninstall.sh --delete-disk
! virsh dominfo $VM >/dev/null 2>&1 || fail "the domain is still defined"
! virsh net-info fff-isolated >/dev/null 2>&1 || fail "the network is still defined"
! nft list table inet fff_vm >/dev/null 2>&1 || fail "the firewall table is still loaded"
if [ -e /usr/local/sbin/fff-vm ] || [ -e /etc/systemd/system/fff-vm-watch.timer ] || [ -e /etc/systemd/system/fff-vm-lan-proxy.service ]; then fail "files left"; fi
echo "libvirt default network autostart after uninstall: $(virsh net-info default 2>/dev/null | awk '/^Autostart:/ {print $2}')"
echo
echo "ALL PASSED ($MODE)"
