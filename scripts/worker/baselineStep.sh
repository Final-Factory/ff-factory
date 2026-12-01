#!/bin/sh
# The baseline runner's root step on Linux and macOS (w7248, scripts/worker/baselineRunner.ts runs it): the installer's sudo
# prompt runs this text as `sudo -- /bin/sh -c "<this>" ffw-baseline-step add <machine> <sha256>`, the runner
# (baselineRunner.sh) on stdin, or `... remove`. Root reads no path the account chose: the runner comes on stdin and is taken
# only with the SHA-256 given on the command line; every path here is fixed. The same rules as readLogUnit.sh (w7008's review):
#   - the runner's folder is root's from the moment it is made, and one that is there but not root's alone is refused, never
#     trusted nor deleted;
#   - the runner is a fresh copy, written in that folder and moved into place;
#   - the unit, timer or plist is written beside where it goes and moved over: no temp folder another account writes.
# runner.conf keeps the mode set at this machine (an administrator's `mode=off` stays off); a new one says warn (w7248).
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022

case $(uname -s) in
Linux)
  OS=linux
  DIR=/usr/local/libexec/ffw-baseline
  PARENTS='/ /usr /usr/local /etc /etc/systemd /etc/systemd/system'
  ;;
Darwin)
  OS=mac
  DIR='/Library/Application Support/FFFactoryBaseline'
  LABEL=com.finalfactory.baseline
  PLIST=/Library/LaunchDaemons/$LABEL.plist
  PARENTS='/ /Library /Library/Application?Support /Library/LaunchDaemons'
  ;;
*)
  echo "ffw-baseline: not Linux or macOS" >&2
  exit 2
  ;;
esac
MAX=262144

die() {
  echo "ffw-baseline: $*" >&2
  exit 1
}
owner() { if [ $OS = mac ]; then stat -f %u -- "$1"; else stat -c %u -- "$1"; fi; }
perms() { if [ $OS = mac ]; then stat -f %Lp -- "$1"; else stat -c %a -- "$1"; fi; }
size() { if [ $OS = mac ]; then stat -f %z -- "$1"; else stat -c %s -- "$1"; fi; }
sha256() { if [ $OS = mac ]; then shasum -a 256 -- "$1" | cut -d' ' -f1; else sha256sum -- "$1" | cut -d' ' -f1; fi; }

# A folder only root writes: root's, no write for group or others, and no link.
safe_dir() {
  [ ! -L "$1" ] && [ -d "$1" ] || return 1
  [ "$(owner "$1")" = 0 ] || return 1
  [ $((0$(perms "$1") & 022)) -eq 0 ]
}

# Nothing in DIR (at any depth) that is not root's, is a link to elsewhere at the top, a hard-linked file, or writable by others.
dir_clean() {
  [ -z "$(find "$DIR" -mindepth 1 \( ! -user 0 -o \( -type f -links +1 \) -o \( ! -type l \( -perm -0002 -o -perm -0020 \) \) \) -print -quit)" ] &&
    [ -z "$(find "$DIR" -mindepth 1 -maxdepth 1 -type l -print -quit)" ]
}

[ "$(id -u)" = 0 ] || die "this step runs as root (sudo)"
for d in $PARENTS; do
  d=$(printf '%s' "$d" | tr '?' ' ')
  safe_dir "$d" || die "$d is not a folder only root writes"
done

action=${1:-}
case $action in
add)
  [ $# -eq 3 ] || die "usage: add <machine> <sha256>"
  machine=$2 sha=$3
  case $machine in '' | *[!a-z0-9-]* | -*) die "not a machine name: $machine" ;; esac
  [ ${#machine} -le 63 ] || die "not a machine name: $machine"
  case $sha in *[!0-9a-f]*) die "not a SHA-256: $sha" ;; esac
  [ ${#sha} -eq 64 ] || die "not a SHA-256: $sha"
  command -v curl >/dev/null || die "curl is not there: the runner fetches ff-factory with it"
  # /usr/local/libexec: made when missing (w7275 review N3), and checked like the other parents either way
  if [ $OS = linux ] && [ ! -e /usr/local/libexec ] && [ ! -L /usr/local/libexec ]; then mkdir -m 0755 /usr/local/libexec; fi
  [ $OS = mac ] || safe_dir /usr/local/libexec || die "/usr/local/libexec is not a folder only root writes"
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    safe_dir "$DIR" || die "$DIR is there but not a folder only root writes: refused, and left as it is"
    dir_clean || die "$DIR holds something not root's alone: refused, and left as it is"
  else
    mkdir -m 0755 "$DIR"
    [ $OS = linux ] || chown root:wheel "$DIR"
  fi

  h=$(printf '%s' "$sha" | cut -c1-12)
  tmp=$(mktemp "$DIR/.new.XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  head -c $((MAX + 1)) >"$tmp"
  [ "$(size "$tmp")" -le "$MAX" ] || die "the runner is over $MAX bytes"
  [ "$(sha256 "$tmp")" = "$sha" ] || die "the runner on stdin is not the one whose SHA-256 was given"
  chmod 0644 "$tmp"
  mv -f -- "$tmp" "$DIR/runner-$h.sh"
  RUNNER=$DIR/runner-$h.sh

  # runner.conf: this machine's name and the mode set here, both kept (a new one: the name given and warn). The name given
  # comes from root.json, which the account can write, so it never renames a machine that has one (w7327, review w7275 N2);
  # `default off` in deploy/baseline-runner.conf stops every runner whatever its name.
  old= had=
  if [ -f "$DIR/runner.conf" ]; then
    old=$(sed -n 's/^mode=//p' "$DIR/runner.conf" | head -n 1)
    had=$(sed -n 's/^machine=//p' "$DIR/runner.conf" | head -n 1)
  fi
  case $old in off | warn | enforce) mode=$old ;; *) mode=warn ;; esac
  case $had in '' | *[!a-z0-9-]* | -*) ;; *) machine=$had ;; esac
  ctmp=$(mktemp "$DIR/.conf.XXXXXX")
  trap 'rm -f -- "$tmp" "$ctmp"' EXIT
  {
    echo "# FF Factory's baseline runner (w7248): this machine's name, and the most it may do (off, warn or enforce)."
    echo "# Root's alone. The mode acted on is the lower of this and deploy/baseline-runner.conf on ff-factory main."
    echo "machine=$machine"
    echo "mode=$mode"
  } >"$ctmp"
  chmod 0644 "$ctmp"
  mv -f -- "$ctmp" "$DIR/runner.conf"

  if [ $OS = linux ]; then
    utmp=$(mktemp /etc/systemd/system/.ffw-baseline.XXXXXX)
    ttmp=$(mktemp /etc/systemd/system/.ffw-baseline.XXXXXX)
    trap 'rm -f -- "$tmp" "$ctmp" "$utmp" "$ttmp"' EXIT
    cat >"$utmp" <<EOF
# FF Factory's baseline runner (w7248): fetches ff-factory main and, warn only, records what it would run as root.
# Installed by the worker installer's sudo step (scripts/worker/baselineStep.sh); its uninstall removes it.
[Unit]
Description=FF Factory baseline runner (warn only)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/sh $RUNNER --run
Nice=10
TimeoutStartSec=30min
UMask=0022
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$DIR
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
PrivateDevices=yes
ProtectKernelLogs=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
SystemCallArchitectures=native
EOF
    cat >"$ttmp" <<EOF
# FF Factory's baseline runner (w7248): at boot and every hour.
[Unit]
Description=FF Factory baseline runner, hourly

[Timer]
OnBootSec=5min
OnUnitActiveSec=1h
Persistent=true
RandomizedDelaySec=5min

[Install]
WantedBy=timers.target
EOF
    chmod 0644 "$utmp" "$ttmp"
    mv -f -- "$utmp" /etc/systemd/system/ffw-baseline.service
    mv -f -- "$ttmp" /etc/systemd/system/ffw-baseline.timer
    trap - EXIT
    systemctl daemon-reload
    systemctl enable --now ffw-baseline.timer
    systemctl start --no-block ffw-baseline.service || true
  else
    ptmp=$(mktemp "/Library/LaunchDaemons/.$LABEL.XXXXXX")
    trap 'rm -f -- "$tmp" "$ctmp" "$ptmp"' EXIT
    cat >"$ptmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$RUNNER</string><string>--run</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>3600</integer>
  <key>WorkingDirectory</key><string>/</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$DIR/runner.err</string>
  <key>Nice</key><integer>10</integer>
</dict>
</plist>
EOF
    plutil -lint "$ptmp" >/dev/null || die "the plist is not well formed"
    chown root:wheel "$ptmp"
    chmod 0644 "$ptmp"
    mv -f -- "$ptmp" "$PLIST"
    trap - EXIT
    launchctl bootout "system/$LABEL" 2>/dev/null || true
    launchctl enable "system/$LABEL"
    n=0
    until launchctl bootstrap system "$PLIST" 2>/dev/null; do
      n=$((n + 1))
      [ $n -lt 10 ] || die "launchctl bootstrap system $PLIST failed"
      sleep 1
    done
  fi
  # the runners of earlier installs, now unused (each only root's own file, by dir_clean)
  find "$DIR" -mindepth 1 -maxdepth 1 -type f \( -name 'runner-*.sh' -o -name '.new.*' \) ! -name "runner-$h.sh" -exec rm -f -- {} +
  echo "ffw-baseline: the baseline runner ($RUNNER, mode $mode at this machine) runs as root at boot and every hour, for machine $machine (warn only)"
  ;;
remove)
  if [ $OS = linux ]; then
    systemctl disable --now ffw-baseline.timer 2>/dev/null || true
    systemctl stop ffw-baseline.service 2>/dev/null || true
    rm -f -- /etc/systemd/system/ffw-baseline.service /etc/systemd/system/ffw-baseline.timer
    systemctl daemon-reload
  else
    launchctl bootout "system/$LABEL" 2>/dev/null || true
    rm -f -- "$PLIST"
  fi
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    safe_dir "$DIR" || die "$DIR is not a folder only root writes: left as it is"
    rm -rf -- "$DIR"
  fi
  echo "ffw-baseline: removed the baseline runner and $DIR"
  ;;
*)
  die "usage: add <machine> <sha256> | remove"
  ;;
esac
