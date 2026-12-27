#!/usr/bin/env bash
# the fake below is single-quoted on purpose
# shellcheck disable=SC2016
# What asked systemd to stop the portal (deploy/vm/guest/fff-stop-note, w11015), against a fake ps, and the needrestart
# setting that keeps a package upgrade from restarting it: no root, no VM, run by lint.sh.
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=$PWD/deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
ok() { echo "ok: $*"; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

printf '#!/bin/sh\ncat "%s/table"\n' "$tmp" >"$tmp/ps"
chmod +x "$tmp/ps"
export FFF_PS=$tmp/ps FFF_APT_HISTORY=$tmp/history.log
cat >"$tmp/table" <<'T'
      1       0 systemd
    100       1 apt.systemd.dai
    120     100 unattended-upgr
    140     120 needrestart
    150     140 systemctl
    200       1 node-portal
    210     200 claude
T
printf 'Start-Date: 2026-12-23  04:03:01\nEnd-Date: 2026-12-23  04:03:09\n\nStart-Date: 2026-12-24  04:00:40\nCommandline: secret-argument\n' >"$tmp/history.log"

[ -z "$(env -u MAINPID "$G/fff-stop-note")" ] || fail "a portal that left by itself must log nothing"
ok "nothing is logged when the portal left by itself"

out=$(MAINPID=200 "$G/fff-stop-note")
grep -qF 'systemctl < needrestart < unattended-upgr < apt.systemd.dai' <<<"$out" || fail "the asker and its parents: $out"
grep -qF '2026-12-24 04:00:40, not ended' <<<"$out" || fail "the package change under way: $out"
! grep -qE 'claude|secret-argument' <<<"$out" || fail "it names more than it should: $out"
[ "$(wc -l <<<"$out")" = 1 ] || fail "more than one line: $out"
ok "an asked stop names who asked, with its parents, and the package change under way"

printf '1 0 systemd\n200 1 node-portal\n' >"$tmp/table"
out=$(FFF_APT_HISTORY=$tmp/none MAINPID=200 "$G/fff-stop-note")
grep -qF 'none of systemctl' <<<"$out" || fail "no asker found: $out"
grep -qF 'none found' <<<"$out" || fail "no package change found: $out"
ok "it says so when nothing is found"

grep -qx 'ExecStop=-+/usr/local/lib/fff/fff-stop-note' "$G/units/fff-portal.service" || fail "fff-portal.service does not run fff-stop-note at its stop"
grep -qF '/etc/needrestart/conf.d/53-fff.conf 0644 <"$here/needrestart.conf"' "$G/install.sh" || fail "install.sh does not write the needrestart setting"
# needrestart evaluates its files as Perl and takes the first matching entry of override_rc.
picked=$(perl -e 'our %nrconf = (override_rc => { qr(^dbus) => 0 }); local $/; open(my $f, "<", $ARGV[0]) or die; eval <$f>; die $@ if $@;
  for my $s (qw(fff-portal.service fff-update.service tailscaled.service cron.service)) { my $r = 1; for (keys %{$nrconf{override_rc}}) { next unless $s =~ /$_/; $r = $nrconf{override_rc}{$_}; last } print "$s=$r " }' "$G/needrestart.conf")
[ "$picked" = 'fff-portal.service=0 fff-update.service=0 tailscaled.service=0 cron.service=1 ' ] || fail "needrestart would restart: $picked"
ok "a package upgrade leaves the portal's services and tailscaled running, and restarts the others as before"
