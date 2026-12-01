#!/bin/sh
# The read log's root step on Linux (w7025, scripts/worker/readLogUnit.ts runs it): the installer's one sudo prompt runs this
# text as `sudo -- /bin/sh -c "<this>" ffw-readlog-step add <uid> <unit> <sha256>`, the helper's source on stdin, or
# `... remove [<unit>]`. Several daemons of one account (w7367) each have their own instance, named from the daemon's unit:
# com.fffactory.daemon.service is ffw-readlog (the names before w7367), com.fffactory.daemon.<x>.service is ffw-readlog-<x>
# (<x>: lower-case letters, digits and hyphens, at most 40). The helper's folder is shared by the instances. Root reads no path the account chose: the helper comes on stdin and is taken only with the SHA-256 given
# on the command line; every path here is fixed. The lessons of w7008's review of the Windows helper (ff-factory #1658):
#   - the helper's folder is root's from the moment it is made (mkdir -m 0755 under root-owned parents), and one that is
#     there but not root's alone, or holds anything root did not put there, is refused, never trusted nor deleted (F1);
#   - the helper is a fresh copy every time, written in that folder and moved into place: no binary there is reused (F1);
#   - the unit's text is written in /etc/systemd/system itself and moved over: no temp folder another account writes (F2);
#   - the socket is in the unit's RuntimeDirectory, root's, and the helper checks each client's peer credentials (F3/F4).
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022

DIR=/usr/local/libexec/ffw-readlog
MAX=1048576

die() {
  echo "ffw-readlog: $*" >&2
  exit 1
}

# A folder only root writes: root's, no write for group or others, and no link.
safe_dir() {
  [ ! -L "$1" ] && [ -d "$1" ] || return 1
  [ "$(stat -c %u -- "$1")" = 0 ] || return 1
  [ $((0$(stat -c %a -- "$1") & 022)) -eq 0 ]
}

# Nothing in DIR but root's own regular files with one link each and no write for others (the folder is root's alone, so
# this holds unless root itself put something else there: then nothing in it is touched).
dir_clean() {
  [ -z "$(find "$DIR" -mindepth 1 -maxdepth 1 ! \( -type f -user 0 -links 1 ! -perm /022 \) -print -quit)" ]
}

# The instance (w7367) of a daemon's unit: sets inst (ffw-readlog or ffw-readlog-<x>) and sockarg (the helper's --socket, none for the main one).
instance_of() {
  sockarg=
  case $1 in
  com.fffactory.daemon.service) inst=ffw-readlog ;;
  com.fffactory.daemon.*.service)
    x=${1#com.fffactory.daemon.}
    x=${x%.service}
    case $x in '' | -* | *[!a-z0-9-]*) die "not a daemon unit with a read log instance: $1" ;; esac
    [ ${#x} -le 40 ] || die "not a daemon unit with a read log instance: $1"
    inst=ffw-readlog-$x
    sockarg=" --socket /run/$inst/readlog.sock"
    ;;
  *) die "not a daemon unit with a read log instance: $1" ;;
  esac
  UNIT=/etc/systemd/system/$inst.service
}

action=${1:-}
case $action in
add)
  [ $# -eq 4 ] || die "usage: add <uid> <unit> <sha256>"
  uid=$2 unit=$3 sha=$4
  case $uid in '' | *[!0-9]*) die "the uid must be a number: $uid" ;; esac
  [ "$uid" -ne 0 ] || die "the daemon never runs as root"
  case $unit in '' | *[!A-Za-z0-9._@-]* | -*) die "not a unit name: $unit" ;; *.service) ;; *) die "not a service: $unit" ;; esac
  case $sha in *[!0-9a-f]*) die "not a SHA-256: $sha" ;; esac
  [ ${#sha} -eq 64 ] || die "not a SHA-256: $sha"
  instance_of "$unit"
  [ -x /usr/bin/python3 ] || die "/usr/bin/python3 is not there: the read log's helper runs on the system's Python"
  for d in / /usr /usr/local /etc /etc/systemd /etc/systemd/system; do
    safe_dir "$d" || die "$d is not a folder only root writes"
  done
  if [ ! -e /usr/local/libexec ] && [ ! -L /usr/local/libexec ]; then mkdir -m 0755 /usr/local/libexec; fi
  safe_dir /usr/local/libexec || die "/usr/local/libexec is not a folder only root writes"
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    safe_dir "$DIR" || die "$DIR is there but not a folder only root writes: refused, and left as it is"
    dir_clean || die "$DIR holds something other than root's own files: refused, and left as it is"
  else
    mkdir -m 0755 "$DIR"
  fi

  tmp=$(mktemp "$DIR/.new.XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  head -c $((MAX + 1)) >"$tmp"
  [ "$(stat -c %s -- "$tmp")" -le "$MAX" ] || die "the helper is over $MAX bytes"
  echo "$sha  $tmp" | sha256sum -c --status - || die "the helper on stdin is not the one whose SHA-256 was given"
  chmod 0644 "$tmp"
  mv -f -- "$tmp" "$DIR/ffreadlog-$sha.py"

  utmp=$(mktemp "/etc/systemd/system/.$inst.XXXXXX")
  trap 'rm -f -- "$tmp" "$utmp"' EXIT
  cat >"$utmp" <<EOF
# FF Factory's worker read log (w7025): warn only, it records what workers open outside their folders and blocks nothing.
# Installed by the worker installer's sudo step (scripts/worker/readLogUnit.sh); its uninstall removes it.
[Unit]
Description=FF Factory worker read log (warn only)
After=local-fs.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 -I -S -B $DIR/ffreadlog-$sha.py --serve --uid $uid --unit $unit$sockarg
Restart=on-failure
RestartSec=60
Nice=10
CPUQuota=50%
MemoryMax=256M
TasksMax=16
UMask=0077
RuntimeDirectory=$inst
RuntimeDirectoryMode=0755
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_SYS_ADMIN CAP_DAC_READ_SEARCH CAP_SYS_PTRACE CAP_NET_ADMIN CAP_CHOWN
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_NETLINK
RestrictRealtime=yes
RestrictNamespaces=yes
RestrictSUIDSGID=yes
ProtectKernelLogs=yes
ProtectHostname=yes
LockPersonality=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$utmp"
  mv -f -- "$utmp" "$UNIT"
  trap - EXIT
  systemctl daemon-reload
  systemctl enable "$inst.service"
  systemctl restart "$inst.service"
  # the helpers of earlier installs, now unused (each only root's own file, by dir_clean), except one another instance's unit still runs
  for f in "$DIR"/ffreadlog-*.py "$DIR"/.new.*; do
    [ -f "$f" ] || continue
    [ "$f" != "$DIR/ffreadlog-$sha.py" ] || continue
    ! grep -qsF -- "$f" /etc/systemd/system/ffw-readlog*.service || continue
    rm -f -- "$f"
  done
  echo "ffw-readlog: $inst.service runs $DIR/ffreadlog-$sha.py for uid $uid ($unit)"
  ;;
remove)
  [ $# -le 2 ] || die "usage: remove [<unit>]"
  instance_of "${2:-com.fffactory.daemon.service}"
  systemctl disable --now "$inst.service" 2>/dev/null || true
  rm -f -- "$UNIT"
  systemctl daemon-reload
  # the helper's folder is shared: another instance's unit keeps it
  other=$(find /etc/systemd/system -mindepth 1 -maxdepth 1 -name 'ffw-readlog*.service' -print -quit)
  if [ -n "$other" ]; then
    echo "ffw-readlog: removed $inst.service; $DIR stays for $other"
    exit 0
  fi
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    safe_dir "$DIR" || die "$DIR is not a folder only root writes: left as it is"
    dir_clean || die "$DIR holds something other than root's own files: left as it is"
    find "$DIR" -mindepth 1 -maxdepth 1 -type f \( -name 'ffreadlog-*.py' -o -name '.new.*' \) -delete
    rmdir -- "$DIR" || die "$DIR is not empty: left as it is"
  fi
  echo "ffw-readlog: removed $inst.service and $DIR"
  ;;
*)
  die "usage: add <uid> <unit> <sha256> | remove [<unit>]"
  ;;
esac
