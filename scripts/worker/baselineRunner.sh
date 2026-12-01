#!/bin/sh
# FF Factory's baseline runner on Linux and macOS (w7248; scripts/worker/baselineRunner.ts, docs/worker-install.md "The
# baseline runner"). lothsahn: "Build a small root/SYSTEM baseline runner on every OS, installed once, that fetches
# ff-factory main itself and takes no input from workers." Installed once by the installer's sudo step (baselineStep.sh) as
# <dir>/runner-<first 12 of its SHA-256>.sh, root's, and run as root by ffw-baseline.timer (Linux) or the LaunchDaemon
# com.finalfactory.baseline (macOS), at boot and every hour.
#
# It reads nothing a worker can write: its own folder (root's alone, checked on every run), its runner.conf there (written by
# the sudo step: the machine's name and the local mode), and what it fetches from GitHub over https: main's commit, that
# commit's deploy/baseline-runner.conf (the mode per machine) and that commit's code, checked to be that commit's archive.
#
# Modes: off, warn, enforce. The mode it acts on is the lower of runner.conf's (the cap set at this machine) and the repo's.
# WARN ONLY (w7248): in warn it fetches and checks the code and writes what it WOULD run as root, nothing more; enforce is
# built for Windows only (w7327); here it acts as warn and says so, until review w7275 N1 is settled. Recovery with nobody at
# the machine: a commit to main that sets the machine, or the default, to off or warn; the next hourly run reads it.
#
# Its arguments come only from the root-owned unit or plist: --run, and for tests --dir <folder> and --test-base <url>.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022
LC_ALL=C
export LC_ALL

REPO=Final-Factory/ff-factory
MAXTAR=314572800
LOGLINES=400

case $(uname -s) in
Linux) DIR=/usr/local/libexec/ffw-baseline OS=linux WHO=root ;;
Darwin) DIR='/Library/Application Support/FFFactoryBaseline' OS=mac WHO=root ;;
*) echo "ffw-baseline: not Linux or macOS" >&2; exit 2 ;;
esac

BASE=
RUN=
while [ $# -gt 0 ]; do
  case $1 in
  --run) RUN=1; shift ;;
  --dir) [ $# -ge 2 ] || { echo "ffw-baseline: --dir needs a folder" >&2; exit 2; }; DIR=$2; shift 2 ;;
  --test-base) [ $# -ge 2 ] || { echo "ffw-baseline: --test-base needs a url" >&2; exit 2; }; BASE=$2; shift 2 ;;
  *) echo "ffw-baseline: usage: $0 --run [--dir <folder>] [--test-base <url>]" >&2; exit 2 ;;
  esac
done
[ -n "$RUN" ] || { echo "ffw-baseline: usage: $0 --run [--dir <folder>] [--test-base <url>]" >&2; exit 2; }

if [ -n "$BASE" ]; then
  case $BASE in http://127.0.0.1:* | http://localhost:*) ;; *) echo "ffw-baseline: --test-base is for a local test server only" >&2; exit 2 ;; esac
  API=$BASE/api RAW=$BASE/raw CODELOAD=$BASE/codeload PROTO==http,https
else
  API=https://api.github.com RAW=https://raw.githubusercontent.com CODELOAD=https://codeload.github.com PROTO==https
fi

ME=$(id -u)
owner() { if [ $OS = mac ]; then stat -f %u -- "$1"; else stat -c %u -- "$1"; fi; }
perms() { if [ $OS = mac ]; then stat -f %Lp -- "$1"; else stat -c %a -- "$1"; fi; }
sha256() { if [ $OS = mac ]; then shasum -a 256 -- "$1" | cut -d' ' -f1; else sha256sum -- "$1" | cut -d' ' -f1; fi; }

# A folder only this account (root, when installed) writes: its own, no link, no write for group or others.
safe_dir() {
  [ ! -L "$1" ] && [ -d "$1" ] || return 1
  [ "$(owner "$1")" = "$ME" ] || return 1
  [ $((0$(perms "$1") & 022)) -eq 0 ]
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() {
  printf '%s %s\n' "$(now)" "$*" >>"$DIR/runner.log"
}
die() {
  echo "ffw-baseline: $*" >&2
  exit 1
}

# the folder first: nothing is read or written in one another account could have changed
safe_dir "$DIR" || die "$DIR is not a folder only $WHO writes: nothing run"
# this file is the runner the sudo step put here: its name carries its own hash
self=$0
case $(basename -- "$self") in runner-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].sh) ;; *) die "$self is not a runner-<hash>.sh" ;; esac
[ "$(cd -- "$(dirname -- "$self")" && pwd -P)" = "$(cd -- "$DIR" && pwd -P)" ] || die "$self is not in $DIR"
[ ! -L "$self" ] && [ "$(owner "$self")" = "$ME" ] && [ $((0$(perms "$self") & 022)) -eq 0 ] || die "$self is not $WHO's alone"
want=$(basename -- "$self" .sh)
want=${want#runner-}
got=$(sha256 "$self")
[ "${got%"${got#????????????}"}" = "$want" ] || die "$self has changed since it was installed (its SHA-256 starts $got): nothing run"

for f in runner.conf runner.log status runner.err; do
  if [ -e "$DIR/$f" ] || [ -L "$DIR/$f" ]; then
    [ -f "$DIR/$f" ] && [ ! -L "$DIR/$f" ] && [ "$(owner "$DIR/$f")" = "$ME" ] && [ $((0$(perms "$DIR/$f") & 022)) -eq 0 ] || die "$DIR/$f is not $WHO's own file, writable by $WHO alone: nothing run"
  fi
done

conf() { sed -n "s/^$1=//p" "$DIR/runner.conf" 2>/dev/null | head -n 1; }
MACHINE=$(conf machine)
LOCAL=$(conf mode)
case $MACHINE in '' | *[!a-z0-9-]* | -*) die "runner.conf names no machine (machine=<name>): nothing run" ;; esac
case $LOCAL in off | warn | enforce) ;; *) LOCAL=off ;; esac

rank() { case $1 in warn) echo 1 ;; enforce) echo 2 ;; *) echo 0 ;; esac; }
lower() { if [ "$(rank "$1")" -le "$(rank "$2")" ]; then echo "$1"; else echo "$2"; fi; }

AT=$(now)
SHA=
REPOMODE=
RESULT=
WOULD=
status() {
  t=$(mktemp "$DIR/.status.XXXXXX")
  {
    echo "at=$AT"
    echo "os=$OS"
    echo "machine=$MACHINE"
    echo "sha=$SHA"
    echo "local=$LOCAL"
    echo "repo=$REPOMODE"
    echo "effective=$1"
    echo "result=$RESULT"
    echo "would=$WOULD"
  } >"$t"
  chmod 0644 "$t"
  mv -f -- "$t" "$DIR/status"
  if [ -f "$DIR/runner.log" ] && [ "$(wc -l <"$DIR/runner.log")" -gt $((LOGLINES * 2)) ]; then
    t=$(mktemp "$DIR/.log.XXXXXX")
    tail -n "$LOGLINES" "$DIR/runner.log" >"$t"
    chmod 0644 "$t"
    mv -f -- "$t" "$DIR/runner.log"
  fi
  # macOS: launchd's stderr file (the plist's StandardErrorPath) kept to its last 64 KB (w7327, review w7275 N7)
  if [ -f "$DIR/runner.err" ] && [ "$(wc -c <"$DIR/runner.err")" -gt 262144 ]; then
    t=$(mktemp "$DIR/.err.XXXXXX")
    tail -c 65536 "$DIR/runner.err" >"$t"
    chmod 0644 "$t"
    mv -f -- "$t" "$DIR/runner.err"
  fi
}
fail() {
  RESULT="failed: $*"
  log "FAILED: $*"
  status off
  echo "ffw-baseline: $*" >&2
  exit 1
}
fetch() {
  t=$1
  shift
  curl -fsSL --proto "$PROTO" --proto-redir "$PROTO" --max-time "$t" --retry 2 --retry-delay 5 "$@"
}

# what the old status said (the code folder to keep beside the new one)
PREV=$(sed -n 's/^sha=//p' "$DIR/status" 2>/dev/null | head -n 1 || true)
case $PREV in *[!0-9a-f]*) PREV= ;; esac

if [ "$LOCAL" = off ]; then
  RESULT="off at this machine (runner.conf mode=off): nothing fetched"
  log "$RESULT"
  status off
  exit 0
fi

# 1. main's commit: 40 hex, nothing else
SHA=$(curl -fsS --proto "$PROTO" --max-time 60 --retry 2 --retry-delay 5 -H 'Accept: application/vnd.github.sha' "$API/repos/$REPO/commits/main") || fail "could not read main's commit from $API"
case $SHA in *[!0-9a-f]*) SHA= ;; esac
[ ${#SHA} -eq 40 ] || { SHA=; fail "main's commit as GitHub gave it is not a 40-character hex sha"; }

# 2. that commit's modes: `default <mode>` and `machine <name> <mode>` lines; no file is off
cf=$(mktemp "$DIR/.conf.XXXXXX")
trap 'rm -f -- "$cf"' EXIT
code=$(curl -sS --proto "$PROTO" --proto-redir "$PROTO" --max-time 60 --retry 2 --retry-delay 5 -o "$cf" -w '%{http_code}' "$RAW/$REPO/$SHA/deploy/baseline-runner.conf") || fail "could not read deploy/baseline-runner.conf at $SHA"
if [ "$code" = 404 ]; then
  REPOMODE=off
elif [ "$code" = 200 ]; then
  d=$(sed -n 's/^default[[:space:]][[:space:]]*\([a-z]*\)[[:space:]]*$/\1/p' "$cf" | tail -n 1)
  m=$(sed -n "s/^machine[[:space:]][[:space:]]*$MACHINE[[:space:]][[:space:]]*\\([a-z]*\\)[[:space:]]*\$/\\1/p" "$cf" | tail -n 1)
  a=$(sed -n 's/^all[[:space:]][[:space:]]*\([a-z]*\)[[:space:]]*$/\1/p' "$cf" | tail -n 1)
  REPOMODE=${m:-${d:-off}}
  case $REPOMODE in off | warn | enforce) ;; *) REPOMODE=off ;; esac
  # `all <mode>` caps every machine whatever its name (w7327): `all off` stops it whatever its name
  if [ -n "$a" ]; then
    case $a in off | warn | enforce) ;; *) a=off ;; esac
    REPOMODE=$(lower "$REPOMODE" "$a")
  fi
else
  fail "deploy/baseline-runner.conf at $SHA answered HTTP $code"
fi
rm -f -- "$cf"
trap - EXIT

EFF=$(lower "$LOCAL" "$REPOMODE")
if [ "$EFF" = off ]; then
  RESULT="off (this machine: $LOCAL, ff-factory $SHA: $REPOMODE): nothing fetched"
  log "$RESULT"
  status off
  exit 0
fi

# 3. that commit's code, once per commit: GitHub's archive of exactly that sha, checked by the commit id git archive writes
#    into its pax header, extracted as root's files only, nothing in it writable by another account
mkdir -p -m 0755 "$DIR/code"
safe_dir "$DIR/code" || fail "$DIR/code is not a folder only $WHO writes"
CODE=$DIR/code/$SHA
if [ ! -f "$CODE/scripts/worker/elevatedRun.ts" ]; then
  tf=$(mktemp "$DIR/.tar.XXXXXX")
  x=$(mktemp -d "$DIR/code/.x.XXXXXX")
  trap 'rm -f -- "$tf"; rm -rf -- "$x"' EXIT
  fetch 600 --max-filesize "$MAXTAR" -o "$tf" "$CODELOAD/$REPO/tar.gz/$SHA" || fail "could not download ff-factory $SHA"
  gzip -dc -- "$tf" 2>/dev/null | head -c 2048 | tr -d '\000' | grep -aq "comment=$SHA" || fail "the archive downloaded is not ff-factory $SHA (its pax header names another commit)"
  tar -xzf "$tf" -C "$x" --strip-components=1 --no-same-owner --no-same-permissions 2>"$DIR/.tar.err" || { e=$(head -c 300 "$DIR/.tar.err"); rm -f -- "$DIR/.tar.err"; fail "could not extract ff-factory $SHA: $e"; }
  rm -f -- "$DIR/.tar.err"
  # no link is kept (w7327, review w7275 N5): a link could point an elevated run at a file another account writes; the code
  # needs none (AGENTS.md is the repo's one). Then nothing but files and folders may be left, before anything walks the
  # tree (review w7330).
  find "$x" -type l -exec rm -f -- {} + || fail "could not remove the links in ff-factory $SHA"
  odd=$(find "$x" ! -type f ! -type d | head -n 1)
  [ -z "$odd" ] || fail "ff-factory $SHA holds something that is neither a file nor a folder: ${odd#"$x"/}"
  chmod -R go-w -- "$x"
  [ -f "$x/scripts/worker/elevatedRun.ts" ] || fail "ff-factory $SHA has no scripts/worker/elevatedRun.ts"
  rm -rf -- "$CODE"
  mv -- "$x" "$CODE"
  rm -f -- "$tf"
  trap - EXIT
  log "fetched ff-factory $SHA into $CODE"
fi
# only this commit's code and the one before it are kept
for d in "$DIR"/code/* "$DIR"/code/.x.*; do
  [ -e "$d" ] || continue
  b=$(basename -- "$d")
  [ "$b" = "$SHA" ] || [ "$b" = "$PREV" ] || rm -rf -- "$d"
done

WOULD="the administrator steps of ff-factory $SHA ($CODE) as $WHO, with no administrator prompt"
if [ "$EFF" = enforce ]; then
  RESULT="enforce is not on for Linux and macOS until review w7275 N1 is settled (docs/worker-install.md): acted as warn; would run $WOULD"
else
  RESULT="warn only: would run $WOULD"
fi
log "$RESULT"
status "$EFF"
echo "ffw-baseline: $RESULT"
