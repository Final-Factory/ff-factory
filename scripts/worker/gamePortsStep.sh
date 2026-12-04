#!/bin/sh
# The game ports' firewall on Linux and macOS (w8274, scripts/worker/gamePorts.ts runs it): the installer's sudo step runs
# this text as `sudo -- /bin/sh -c "<this>" ffw-game-ports add <sha256 of this text>`, or `... remove`. It takes nothing
# else from the account: the ports, the tailnet and every path are fixed here.
#
# What it makes: inbound UDP to the game ports (UnityTransport, 7777-9999: the Unity editor's play mode and the player slots,
# audit w8243) is dropped unless it comes from the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48) or loopback. Every network,
# since Linux and macOS have no network profile to tell home from public (lothsahn, w8248/w8274). It only ever drops; it
# never opens a port, and it names no other port: never sshd, port 22, TCP or Tailscale's own UDP.
#
# Lockout rule (lothsahn): the rules live in their own anchor or table and nothing here touches anything outside it.
#   - macOS: the pf anchor com.apple/ffw.gameports. /etc/pf.conf is not edited: its `anchor "com.apple/*"` already
#     evaluates every child of com.apple, so a child of our own is reached with no system file changed (a macOS update
#     rewrites /etc/pf.conf, and a mistake there would take Apple's own anchors down). pf is enabled with `pfctl -E` (a
#     reference of our own, released by `remove`) only when it is off. A LaunchDaemon loads the anchor at boot and every
#     hour (a pf reload, or a boot, starts with no anchor of ours).
#   - Linux: the nftables table inet ffw_gameports, made and replaced in one `nft -f` transaction; nothing else in the
#     ruleset is read or changed (no `flush ruleset`, no ufw, no iptables). A root systemd service loads it at boot and a
#     timer every hour (an nftables.service restart flushes the whole ruleset, ours with it).
# Each load is checked before it is applied (pfctl -n, nft -c) and read back after. Any failure once the step has begun
# (a refused check, a load that does not read back as exactly our rules, a LaunchDaemon or unit that does not start)
# takes everything of ours out again (remove.sh: the anchor's rules and table flushed, or the table deleted; the loader
# and its files gone) and the step fails: a machine ends with all of it or none of it.
# A rerun replaces everything in place: one anchor or table, the same files, no duplicates.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022

case $(uname -s) in
Linux)
  OS=linux
  DIR=/usr/local/libexec/ffw-gameports
  UNIT=/etc/systemd/system/ffw-gameports.service
  TIMER=/etc/systemd/system/ffw-gameports.timer
  PARENTS='/ /usr /usr/local /etc /etc/systemd /etc/systemd/system'
  ;;
Darwin)
  OS=mac
  DIR='/Library/Application Support/FFFactoryGamePorts'
  LABEL=com.finalfactory.gameports
  PLIST=/Library/LaunchDaemons/$LABEL.plist
  PARENTS='/ /Library /Library/Application?Support /Library/LaunchDaemons'
  ;;
*)
  echo "ffw-game-ports: not Linux or macOS" >&2
  exit 2
  ;;
esac
ANCHOR=com.apple/ffw.gameports
TABLE=ffw_gameports

die() {
  echo "ffw-game-ports: $*" >&2
  exit 1
}
owner() { if [ $OS = mac ]; then stat -f %u -- "$1"; else stat -c %u -- "$1"; fi; }
perms() { if [ $OS = mac ]; then stat -f %Lp -- "$1"; else stat -c %a -- "$1"; fi; }

# A folder only root writes: root's, no write for group or others, and no link.
safe_dir() {
  [ ! -L "$1" ] && [ -d "$1" ] || return 1
  [ "$(owner "$1")" = 0 ] || return 1
  [ $((0$(perms "$1") & 022)) -eq 0 ]
}

[ "$(id -u)" = 0 ] || die "this step runs as root (sudo)"
for d in $PARENTS; do
  d=$(printf '%s' "$d" | tr '?' ' ')
  safe_dir "$d" || die "$d is not a folder only root writes"
done

# Writes stdin to $DIR/$1 (mode $2): a fresh file beside it, moved over.
put() {
  cat >"$DIR/.$1.new"
  chmod "$2" "$DIR/.$1.new"
  mv -f "$DIR/.$1.new" "$DIR/$1"
}

# The loader: run by root at boot and every hour (and by this step). It loads the rules, checks them and writes `status`,
# world-readable, which the unelevated helper baseline reads (machine/helperBaseline.ts readGamePorts).
loader_mac() {
  cat <<'EOF'
#!/bin/sh
# FF Factory's game ports (w8274): load the pf anchor com.apple/ffw.gameports and record what pf holds. Installed by the
# worker installer's sudo step (scripts/worker/gamePortsStep.sh); root's alone.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
DIR='/Library/Application Support/FFFactoryGamePorts'
ANCHOR=com.apple/ffw.gameports
load() {
  if ! pfctl -q -n -a "$ANCHOR" -f "$DIR/rules.pf" >/dev/null 2>&1; then echo "check-failed"; return; fi
  if ! pfctl -q -a "$ANCHOR" -f "$DIR/rules.pf" >/dev/null 2>&1; then echo "load-failed"; return; fi
  if ! pfctl -s info 2>/dev/null | grep -q '^Status: Enabled'; then
    # Our own enable reference (pf.conf: each component enables pf with -E); `remove` releases it with -X.
    tok=$(pfctl -E 2>&1 | sed -n 's/^Token : *//p')
    [ -n "$tok" ] && printf '%s\n' "$tok" >"$DIR/token"
  fi
  echo "ok"
}
r=$(load)
# A boot's own pf load (com.apple.pfctl) may come after ours: load again a little later.
# (Not when the install's step runs it: `load.sh now`.)
up=$(( $(date +%s) - $(sysctl -n kern.boottime | sed 's/.*sec = \([0-9]*\).*/\1/') ))
if [ "${1:-}" != now ] && [ "$up" -lt 600 ]; then sleep 90; r=$(load); fi
{
  echo "at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "load $r"
  pfctl -s info 2>/dev/null | sed -n 's/^Status: \([A-Za-z]*\).*/pf \1/p'
  # Our anchor is evaluated only while pf's main ruleset holds Apple's `anchor "com.apple/*"` (a customised pf.conf may not).
  if pfctl -sr 2>/dev/null | grep -q '^anchor "com.apple/\*"'; then echo "main-anchor yes"; else echo "main-anchor no"; fi
  echo "rules:"
  pfctl -a "$ANCHOR" -sr 2>/dev/null
  echo "tables:"
  pfctl -a "$ANCHOR" -sT 2>/dev/null
} >"$DIR/.status.new" 2>/dev/null
chmod 0644 "$DIR/.status.new"
mv -f "$DIR/.status.new" "$DIR/status"
[ "$r" = ok ]
EOF
}

loader_linux() {
  cat <<'EOF'
#!/bin/sh
# FF Factory's game ports (w8274): load the nftables table inet ffw_gameports and record what it holds. Installed by the
# worker installer's sudo step (scripts/worker/gamePortsStep.sh); root's alone.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
DIR=/usr/local/libexec/ffw-gameports
if ! nft -c -f "$DIR/rules.nft" >/dev/null 2>&1; then r=check-failed
elif ! nft -f "$DIR/rules.nft" >/dev/null 2>&1; then r=load-failed
else r=ok; fi
{
  echo "at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "load $r"
  echo "rules:"
  nft list table inet ffw_gameports 2>/dev/null
} >"$DIR/.status.new" 2>/dev/null
chmod 0644 "$DIR/.status.new"
mv -f "$DIR/.status.new" "$DIR/status"
[ "$r" = ok ]
EOF
}

# The rules, one place each (gamePorts.ts holds the same text; a test checks the two match).
rules_mac() {
  cat <<'EOF'
# FF Factory's game ports (w8274): inbound UDP 7777-9999 only from the tailnet or loopback. Drops only; opens nothing.
table <ffw_tailnet> const { 100.64.0.0/10, fd7a:115c:a1e0::/48 }
block drop in quick on ! lo0 proto udp from ! <ffw_tailnet> to any port 7777:9999
EOF
}

rules_linux() {
  cat <<'EOF'
# FF Factory's game ports (w8274): inbound UDP 7777-9999 only from the tailnet or loopback. Drops only; opens nothing.
# One transaction: the table is made if missing, deleted and made again, so a rerun leaves exactly one.
table inet ffw_gameports
delete table inet ffw_gameports
table inet ffw_gameports {
  chain input {
    type filter hook input priority 0; policy accept;
    iif "lo" accept
    ct state established,related accept
    ip saddr 100.64.0.0/10 accept
    ip6 saddr fd7a:115c:a1e0::/48 accept
    udp dport 7777-9999 counter drop
  }
}
EOF
}

# Whether what pf or nft holds is our rules and nothing more.
readback_ok() {
  if [ $OS = mac ]; then
    got=$(pfctl -a "$ANCHOR" -sr 2>/dev/null)
    [ "$got" = 'block drop in quick on ! lo0 proto udp from ! <ffw_tailnet> to any port 7777:9999' ] &&
      pfctl -a "$ANCHOR" -sT 2>/dev/null | grep -qx 'ffw_tailnet'
  else
    got=$(nft list table inet $TABLE 2>/dev/null) || return 1
    [ "$(printf '%s\n' "$got" | grep -c 'drop')" = 1 ] &&
      printf '%s\n' "$got" | grep -q 'udp dport 7777-9999 counter packets [0-9]* bytes [0-9]* drop' &&
      printf '%s\n' "$got" | grep -q 'ip saddr 100.64.0.0/10 accept' &&
      printf '%s\n' "$got" | grep -q 'ip6 saddr fd7a:115c:a1e0::/48 accept'
  fi
}

# Takes everything of ours out: the loader stopped and gone, our anchor's rules and table flushed and our pf reference
# released, or our table deleted, and the folder. Written to $DIR/remove.sh too, so an uninstall that could not ask for
# the password can say one command that is root's own file (`sudo /bin/sh "$DIR/remove.sh"`).
remover() {
  cat <<'EOF'
#!/bin/sh
# FF Factory's game ports (w8274): takes them out, everything of ours and nothing else. Written by the worker installer's
# sudo step (scripts/worker/gamePortsStep.sh); run it as root: sudo /bin/sh <this file>.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
case $(uname -s) in
Darwin)
  DIR='/Library/Application Support/FFFactoryGamePorts'
  launchctl bootout system/com.finalfactory.gameports >/dev/null 2>&1 || true
  rm -f /Library/LaunchDaemons/com.finalfactory.gameports.plist
  # Our anchor's own rules and tables only (never `-F all`, which may reach pf's global state).
  pfctl -q -a com.apple/ffw.gameports -F rules >/dev/null 2>&1 || true
  pfctl -q -a com.apple/ffw.gameports -F Tables >/dev/null 2>&1 || true
  if [ -f "$DIR/token" ]; then
    tok=$(tr -cd '0-9' <"$DIR/token")
    [ -n "$tok" ] && pfctl -q -X "$tok" >/dev/null 2>&1
  fi
  ;;
Linux)
  DIR=/usr/local/libexec/ffw-gameports
  systemctl disable --now ffw-gameports.timer >/dev/null 2>&1 || true
  systemctl disable ffw-gameports.service >/dev/null 2>&1 || true
  if nft list table inet ffw_gameports >/dev/null 2>&1; then nft delete table inet ffw_gameports; fi
  rm -f /etc/systemd/system/ffw-gameports.service /etc/systemd/system/ffw-gameports.timer
  systemctl daemon-reload >/dev/null 2>&1 || true
  ;;
*) exit 2 ;;
esac
if [ -d "$DIR" ] && [ ! -L "$DIR" ]; then rm -rf "$DIR"; fi
echo "ffw-game-ports: removed"
EOF
}

# A failure once the step has begun: everything of ours out again, then the step fails.
fail() {
  /bin/sh -c "$(remover)" ffw-game-ports-remove >/dev/null 2>&1 || true
  die "$* (everything of the game ports' taken out again; nothing of ours is left)"
}

action=${1:-}
case $action in
add)
  [ $# -eq 2 ] || die "usage: add <sha256>"
  sha=$2
  case $sha in '' | *[!0-9a-f]*) die "not a SHA-256: $sha" ;; esac
  [ ${#sha} -eq 64 ] || die "not a SHA-256: $sha"
  if [ $OS = mac ]; then command -v pfctl >/dev/null || die "pfctl is not there"; else command -v nft >/dev/null || die "nft is not there: install the nftables package (the game ports' table needs it)"; fi
  if [ $OS = linux ] && [ ! -e /usr/local/libexec ] && [ ! -L /usr/local/libexec ]; then mkdir -m 0755 /usr/local/libexec; fi
  [ $OS = mac ] || safe_dir /usr/local/libexec || die "/usr/local/libexec is not a folder only root writes"
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    safe_dir "$DIR" || die "$DIR is there but not a folder only root writes: refused, and left as it is"
  else
    mkdir -m 0755 "$DIR"
  fi
  if [ $OS = mac ]; then
    rules_mac | put rules.pf 0644
    loader_mac | put load.sh 0755
    pfctl -q -n -a "$ANCHOR" -f "$DIR/rules.pf" >/dev/null 2>&1 || fail "pf refused the rules (pfctl -n)"
  else
    rules_linux | put rules.nft 0644
    loader_linux | put load.sh 0755
    nft -c -f "$DIR/rules.nft" >/dev/null 2>&1 || fail "nft refused the rules (nft -c)"
  fi
  remover | put remove.sh 0755
  printf '%s\n' "$sha" | put version 0644
  /bin/sh "$DIR/load.sh" now || fail "the loader did not load the rules"
  readback_ok || fail "the rules did not read back as ours after loading"
  if [ $OS = mac ] && ! pfctl -sr 2>/dev/null | grep -q '^anchor "com.apple/\*"'; then
    fail "pf's main ruleset has no anchor \"com.apple/*\" (a changed /etc/pf.conf?): our anchor would never be evaluated"
  fi
  if [ $OS = mac ]; then
    cat <<EOF | put .plist 0644
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$DIR/load.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>3600</integer>
</dict>
</plist>
EOF
    plutil -lint "$DIR/.plist" >/dev/null || fail "the LaunchDaemon's plist does not lint"
    launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
    mv -f "$DIR/.plist" "$PLIST.new"
    mv -f "$PLIST.new" "$PLIST"
    launchctl bootstrap system "$PLIST" || fail "launchctl bootstrap $PLIST failed"
  else
    cat <<EOF >"$UNIT.new"
[Unit]
Description=FF Factory game ports: UDP 7777-9999 from the tailnet only (w8274)
After=network-pre.target nftables.service
Wants=network-pre.target

[Service]
Type=oneshot
ExecStart=/bin/sh $DIR/load.sh

[Install]
WantedBy=multi-user.target
EOF
    cat <<EOF >"$TIMER.new"
[Unit]
Description=FF Factory game ports: load them again every hour (w8274)

[Timer]
OnBootSec=2min
OnUnitActiveSec=1h

[Install]
WantedBy=timers.target
EOF
    chmod 0644 "$UNIT.new" "$TIMER.new"
    mv -f "$UNIT.new" "$UNIT"
    mv -f "$TIMER.new" "$TIMER"
    systemctl daemon-reload || fail "systemctl daemon-reload failed"
    systemctl enable ffw-gameports.service >/dev/null 2>&1 || fail "systemctl enable ffw-gameports.service failed"
    systemctl enable --now ffw-gameports.timer >/dev/null 2>&1 || fail "systemctl enable ffw-gameports.timer failed"
  fi
  echo "ffw-game-ports: in: inbound UDP 7777-9999 from the tailnet and loopback only ($([ $OS = mac ] && echo "pf anchor $ANCHOR" || echo "nftables table inet $TABLE"))"
  ;;
remove)
  [ $# -eq 1 ] || die "usage: remove"
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then safe_dir "$DIR" || die "$DIR is not a folder only root writes: left as it is"; fi
  /bin/sh -c "$(remover)" ffw-game-ports-remove
  ;;
*)
  die "usage: add <sha256> | remove"
  ;;
esac
