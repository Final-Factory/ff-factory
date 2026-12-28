#!/usr/bin/env bash
# the fixed strings matched in fff-ops-priv are single-quoted on purpose
# shellcheck disable=SC2016
# The orchestration worker's VM scripts (w597, docs/ops-worker.md), against fakes, no root and no VM: run by lint.sh.
#   fff-ops-launch: the header's arguments reach claude, the environment is rebuilt from nothing, the credential comes on
#                   fd 3 and is in no environment, a version mismatch or a missing credential answers ERR.
#                   On agy (w11734): every tool asks, the sign-in file is 0600, no shell it starts has the proxy.
#   fff-ops-agy:    only the pinned file is installed; a failure leaves the old one.
#   fff-ops-ssh:    a machine or user@host only; no ssh option passes through; its own options are fixed.
#   scp and sftp:   real copies both ways (w612) through fff-ops-scp-ssh and fff-ops-ssh to a fake machine that runs a
#                   real sftp-server; ssh options, another port and a command that is not a copy are refused.
#   fff-ops-priv:   anything but its subcommands is refused before it does anything; machine-ssh passes only --check,
#                   --key and --pin (w676), units only itself and --check (w743), and a credential needs the machine's
#                   record (as root only).
set -o errexit -o nounset -o pipefail
cd "$(dirname "$0")/../../.."
G=deploy/vm/guest
fail() { echo "FAIL: $*"; exit 1; }
matches() { grep "$@" >/dev/null; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# ---- fff-ops-launch, with a fake claude that prints what it got
lib=$tmp/lib
root=$tmp/ops
mkdir -p "$lib" "$root"
cat >"$lib/claude" <<'EOF'
#!/bin/bash
printf 'ARGS:'; printf ' [%s]' "$@"; echo
env | sort | sed 's/^/ENV:/'
printf 'FD3:%s\n' "$(cat <&3 2>/dev/null || echo none)"
printf 'PWD:%s\n' "$PWD"
IFS= read -r line && printf 'STDIN:%s\n' "$line"
EOF
chmod +x "$lib/claude"
echo 0.3.284 >"$lib/claude.version"
token="sk-ant-oat01-$(printf 'T%.0s' {1..60})"
header=$(jq -cn --arg t "$token" '{v: 1, sdkVersion: "0.3.284", args: ["--output-format", "stream-json", "--append-system-prompt", "two\nlines with spaces"], env: {CLAUDE_CODE_OAUTH_TOKEN: $t, CLAUDE_CODE_ENTRYPOINT: "sdk-ts", ANTHROPIC_MODEL: "opus", FFSB_CONFIG: "/srv/fff/config/config.json", LD_PRELOAD: "/x.so", BASH_ENV: "/x", CLAUDE_CONFIG_DIR: "/srv/fff/home/.claude", PATH: "/evil"}}')
out=$(printf '%s\n{"type":"user"}\n' "$header" | OPS_LIB=$lib OPS_ROOT=$root bash $G/fff-ops-launch 2>"$tmp/err")
printf '%s\n' "$out" | head -n 1 | matches -x OK || fail "launch: no OK first: $out $(cat "$tmp/err")"
printf '%s\n' "$out" | matches -F 'ARGS: [--output-format] [stream-json] [--append-system-prompt] [two' || fail "launch: the arguments did not reach claude whole: $out"
printf '%s\n' "$out" | matches -x 'ENV:CLAUDE_CODE_ENTRYPOINT=sdk-ts' || fail "launch: Claude Code's own settings are dropped"
printf '%s\n' "$out" | matches -x 'ENV:ANTHROPIC_MODEL=opus' || fail "launch: ANTHROPIC_ settings are dropped"
printf '%s\n' "$out" | matches -x 'ENV:CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3' || fail "launch: the credential does not come on fd 3"
printf '%s\n' "$out" | matches -x "FD3:$token" || fail "launch: fd 3 does not hold the credential"
printf '%s\n' "$out" | matches -x 'STDIN:{"type":"user"}' || fail "launch: the stream after the header did not reach claude"
printf '%s\n' "$out" | matches -x "PWD:$root/scratch" || fail "launch: claude does not start in its scratch folder"
printf '%s\n' "$out" | matches -x "ENV:CLAUDE_CONFIG_DIR=$root/home/.claude" || fail "launch: CLAUDE_CONFIG_DIR is not its own"
printf '%s\n' "$out" | matches -x 'ENV:PATH=/usr/local/lib/fff/ops-bin:/usr/bin:/bin' || fail "launch: PATH is not its own"
for bad in "ENV:.*$token" 'ENV:FFSB_CONFIG' 'ENV:LD_PRELOAD' 'ENV:BASH_ENV' 'ENV:CLAUDE_CODE_OAUTH_TOKEN='; do
  if printf '%s\n' "$out" | matches -E "^$bad"; then fail "launch: the environment has ${bad#ENV:}"; fi
done
echo "ok: fff-ops-launch hands claude its arguments, its own environment and the credential on fd 3 only"
out=$(jq -cn '{v: 1, sdkVersion: "0.9.0", args: [], env: {CLAUDE_CODE_OAUTH_TOKEN: "x"}}' | OPS_LIB=$lib OPS_ROOT=$root bash $G/fff-ops-launch 2>/dev/null || true)
printf '%s' "$out" | matches '^ERR .*0.3.284.*0.9.0' || fail "launch: a version mismatch is not refused: $out"
out=$(jq -cn '{v: 1, sdkVersion: "0.3.284", args: [], env: {}}' | OPS_LIB=$lib OPS_ROOT=$root bash $G/fff-ops-launch 2>/dev/null || true)
printf '%s' "$out" | matches '^ERR .*no Claude credential' || fail "launch: no credential is not refused: $out"
out=$(echo 'not json' | OPS_LIB=$lib OPS_ROOT=$root bash $G/fff-ops-launch 2>/dev/null || true)
printf '%s' "$out" | matches '^ERR ' || fail "launch: a bad header is not refused: $out"
echo "ok: fff-ops-launch refuses another version, no credential and a bad header, with ERR and why"

# ---- fff-ops-launch on the Antigravity CLI (w11734), with a fake agy that prints what it got
lib=$tmp/agylib
root=$tmp/agyops
mkdir -p "$lib" "$root/home/.gemini/config" "$root/home/.agents" "$root/scratch/.agents" "$root/home/.gemini/antigravity-cli"
echo '{"permissions":{"allow":["command(*)"]}}' >"$root/home/.gemini/antigravity-cli/settings.json"
cat >"$lib/agy" <<'EOF'
#!/bin/bash
printf 'ARGS:'; printf ' [%s]' "$@"; echo
/usr/bin/env | /usr/bin/sort | /usr/bin/sed 's/^/ENV:/'
printf 'PWD:%s\n' "$PWD"
IFS= read -r line && printf 'STDIN:%s\n' "$line"
EOF
chmod +x "$lib/agy"
echo 1.5.30 >"$lib/agy.version"
proxy="http://ops:$(printf 'a%.0s' {1..48})@127.0.0.1:4567"
header=$(jq -cn --arg p "$proxy" '{v: 1, runtime: "agy", agyVersion: "1.5.30", args: [], env: {}, proxy: $p, ca: "-----BEGIN CERTIFICATE-----\nx\n", tokenFile: "{\"token\":{}}"}')
agylaunch() { FFSB_CONFIG=/x SECRET_X=1 OPS_LIB=$lib OPS_ROOT=$root FFF_LIB=$PWD/$G bash $G/fff-ops-launch 2>"$tmp/err"; }
# This fake is a bash script, so BASH_ENV has already dropped the proxy in it, as in every bash agy starts.
out=$(printf '%s\n{"id":1}\n' "$header" | agylaunch)
printf '%s\n' "$out" | head -n 1 | matches -x OK || fail "launch agy: no OK first: $out $(cat "$tmp/err")"
printf '%s\n' "$out" | matches -xF "ARGS: [acp] [--gemini-dir] [$root/home/.gemini]" || fail "launch agy: other arguments: $out"
printf '%s\n' "$out" | matches -xF 'STDIN:{"id":1}' || fail "launch agy: the stream after the header did not reach agy"
printf '%s\n' "$out" | matches -xF "PWD:$root/scratch" || fail "launch agy: it does not start in its scratch folder"
for bad in HTTPS_PROXY NO_PROXY AGY_CA_CERT SSL_CERT_FILE BASH_ENV FFSB_CONFIG SECRET_X OPS_LIB; do
  if printf '%s\n' "$out" | matches -E "^ENV:$bad="; then fail "launch agy: a bash it starts has $bad"; fi
done
g=$root/home/.gemini/antigravity-cli
for f in settings.json antigravity-oauth-token ca.pem; do [ "$(stat -c %a "$g/$f")" = 600 ] || fail "launch agy: $f is not 0600"; done
jq -e '.permissions | (has("allow") | not) and (.ask | sort) == ["command(*)", "mcp(*)", "read_file(*)", "read_url(*)", "write_file(*)"]' "$g/settings.json" >/dev/null || fail "launch agy: not every tool asks: $(cat "$g/settings.json")"
[ "$(cat "$g/antigravity-oauth-token")" = '{"token":{}}' ] || fail "launch agy: another sign-in file"
for d in "$root/home/.gemini/config" "$root/home/.agents" "$root/scratch/.agents"; do [ ! -e "$d" ] || fail "launch agy: a job's own settings in $d outlive it"; done
# And one that is no bash, as the real agy is none: it has the proxy, and nothing of the launcher's environment.
printf '#!/bin/sh\nexec /usr/bin/env\n' >"$lib/agy"
out=$(printf '%s\n' "$header" | agylaunch)
printf '%s\n' "$out" | matches -xF "HTTPS_PROXY=$proxy" || fail "launch agy: agy does not have the portal's proxy: $out"
for v in AGY_CA_CERT SSL_CERT_FILE; do printf '%s\n' "$out" | matches -xF "$v=$g/ca.pem" || fail "launch agy: $v is not the run's certificate: $out"; done
printf '%s\n' "$out" | matches -xF 'PATH=/usr/local/lib/fff/ops-bin:/usr/bin:/bin' || fail "launch agy: PATH is not its own"
if printf '%s\n' "$out" | matches -E '^(FFSB_CONFIG|SECRET_X|OPS_LIB|OPS_ROOT|FFF_LIB)='; then fail "launch agy: the environment is not built from nothing: $out"; fi
echo "ok: fff-ops-launch starts agy with every tool asking, its own environment, and no proxy in the shells it starts"
agybad() { # WHY JQ
  local got
  got=$(printf '%s' "$header" | jq -c "$2" | agylaunch || true)
  printf '%s' "$got" | matches "^ERR .*$1" || fail "launch agy: $2 is not refused ($1): $got"
}
agybad 'the portal.s is 1.5.31' '.agyVersion = "1.5.31"'
agybad 'proxy is not' '.proxy = "http://ops:aa@example.com:80"'
agybad 'no sign-in file' '.tokenFile = ""'
agybad 'no sign-in file' 'del(.ca)'
agybad 'does not know' '.runtime = "other"'
mv "$lib/agy" "$lib/agy.off"
agybad 'no Antigravity CLI' '.'
echo "ok: fff-ops-launch refuses another agy version, proxy, runtime or a missing sign-in, with ERR and why"

# ---- fff-ops-agy, with a fake curl
ag=$tmp/agyinst
mkdir -p "$ag/bin" "$ag/src" "$ag/lib"
printf 'new agy\n' >"$ag/src/antigravity"
tar -czf "$ag/agy.tar.gz" -C "$ag/src" antigravity
cat >"$ag/bin/curl" <<EOF
#!/bin/bash
echo x >>"$ag/calls"
while [ \$# -gt 1 ]; do
  [ "\$1" = -o ] && cp "$ag/agy.tar.gz" "\$2"
  shift
done
EOF
chmod +x "$ag/bin/curl"
sha=$(sha256sum "$ag/agy.tar.gz" | cut -d' ' -f1)
pins() { # SHA
  sed -E "/^export const PINNED_AGY/,/^};/{s/^  version: '[^']*'/  version: '9.9.9'/;/'linux-x64':/s/sha256: '[0-9a-f]{64}'/sha256: '$1'/;}" server/uvGhPin.ts >"$ag/pins.ts"
}
inst() { PATH=$ag/bin:$PATH OPS_LIB=$ag/lib FFF_OPS_AGY_ARCH=x86_64 bash $G/fff-ops-agy "$ag/pins.ts" >"$tmp/err" 2>&1; }
echo old >"$ag/lib/agy"
echo 1.0.0 >"$ag/lib/agy.version"
pins "$(printf '0%.0s' {1..64})"
if inst; then fail "fff-ops-agy: a file with another SHA-256 was installed"; fi
matches 'not the pinned file' "$tmp/err" || fail "fff-ops-agy: another reason: $(cat "$tmp/err")"
[ "$(cat "$ag/lib/agy" "$ag/lib/agy.version")" = "$(printf 'old\n1.0.0')" ] || fail "fff-ops-agy: a refused download changed the installed one"
pins "$sha"
inst || fail "fff-ops-agy: $(cat "$tmp/err")"
[ "$(cat "$ag/lib/agy" "$ag/lib/agy.version")" = "$(printf 'new agy\n9.9.9')" ] || fail "fff-ops-agy: not installed"
[ -x "$ag/lib/agy" ] || fail "fff-ops-agy: not executable"
n=$(wc -l <"$ag/calls")
inst || fail "fff-ops-agy: a second run fails"
[ "$(wc -l <"$ag/calls")" = "$n" ] || fail "fff-ops-agy: the pinned version is downloaded again"
[ -z "$(find "$ag/lib" -name '.agy.*')" ] || fail "fff-ops-agy: a temp folder stays"
for a in x86_64 aarch64; do
  PATH=$ag/bin:$PATH OPS_LIB=$ag/$a FFF_OPS_AGY_ARCH=$a bash $G/fff-ops-agy server/uvGhPin.ts >"$tmp/err" 2>&1 || true
  matches 'not the pinned file' "$tmp/err" || fail "fff-ops-agy: cannot read the release's own pins for $a: $(cat "$tmp/err")"
done
echo "ok: fff-ops-agy installs only the pinned file, once, and leaves the old one when it cannot"

# ---- fff-ops-ssh, with a fake ssh that prints its arguments
cat >"$tmp/ssh" <<'EOF'
#!/bin/sh
printf '[%s]' "$@"; echo
EOF
chmod +x "$tmp/ssh"
sshw() { FFF_OPS_SSH_USER=$(id -un) FFF_OPS_SSH_BIN=$tmp/ssh bash $G/fff-ops-ssh "$@"; }
out=$(sshw m5 whoami)
printf '%s' "$out" | matches -F '[-o][StrictHostKeyChecking=yes]' || fail "ssh: pinned host keys are not required: $out"
printf '%s' "$out" | matches -F '[-o][ProxyCommand=none]' || fail "ssh: ProxyCommand is not off: $out"
printf '%s' "$out" | matches -F '[--][m5][whoami]' || fail "ssh: the machine and command are not last: $out"
sshw rydin@beast.tail1234.ts.net hostname >/dev/null || fail "ssh: user@host is refused"
for bad in -oProxyCommand=sh -F/tmp/x '-o' 'm5;id' 'm5 x' '' '@m5' 'a@-b'; do
  if sshw "$bad" whoami >/dev/null 2>&1; then fail "ssh: '$bad' was taken as a machine"; fi
done
if FFF_OPS_SSH_USER=nobody-else FFF_OPS_SSH_BIN=$tmp/ssh bash $G/fff-ops-ssh m5 whoami >/dev/null 2>&1; then fail "ssh: runs as another account than the portal's"; fi
echo "ok: fff-ops-ssh takes a machine or user@host, never an ssh option, and fixes its own"
out=$(sshw --sftp rydin@beast)
printf '%s' "$out" | matches -F '[-o][StrictHostKeyChecking=yes]' || fail "ssh --sftp: pinned host keys are not required: $out"
printf '%s' "$out" | matches -F '[-s][--][rydin@beast][sftp]' || fail "ssh --sftp: not the sftp subsystem of the machine: $out"
for bad in '--sftp' '--sftp m5 rm' '--sftp -oProxyCommand=sh'; do
  # shellcheck disable=SC2086 # the words are the arguments
  if sshw $bad >/dev/null 2>&1; then fail "ssh: '$bad' was taken"; fi
done
echo "ok: fff-ops-ssh --sftp opens only the machine's sftp subsystem, with the same fixed options"

# ---- scp and sftp (w612): real copies through ops-bin/scp, ops-bin/sftp, fff-ops-scp-ssh and fff-ops-ssh, to a fake
# machine: the fake ssh runs a real sftp-server (or scp's own sink and source, scp -O) in a folder of its own.
sftp_server=""
for f in /usr/lib/openssh/sftp-server /usr/libexec/sftp-server /usr/libexec/openssh/sftp-server; do [ -x "$f" ] && { sftp_server=$f; break; }; done
if [ -z "$sftp_server" ] || [ ! -x /usr/bin/scp ] || [ ! -x /usr/bin/sftp ]; then
  [ -z "${CI:-}" ] || fail "scp: no sftp-server, /usr/bin/scp or /usr/bin/sftp on this runner"
  echo "SKIP: scp and sftp (no sftp-server here)"
else
  here=$PWD
  remote=$tmp/machine
  local_=$tmp/scratch
  mkdir -p "$remote" "$local_"
  cat >"$tmp/machine-ssh" <<MACHINE
#!/bin/bash
sub=0
while [ \$# -gt 0 ]; do case \$1 in -s) sub=1; shift ;; --) shift; break ;; -o | -e) shift 2 ;; *) shift ;; esac; done
echo "\$1" >>"$tmp/machine.log"
shift
cd "$remote"
if [ \$sub = 1 ]; then exec "$sftp_server"; else exec sh -c "\$1"; fi
MACHINE
  cat >"$tmp/ops-ssh" <<OPSSSH
#!/bin/sh
FFF_OPS_SSH_USER=\$(id -un) FFF_OPS_SSH_BIN=$tmp/machine-ssh exec bash $here/$G/fff-ops-ssh "\$@"
OPSSSH
  chmod +x "$tmp/machine-ssh" "$tmp/ops-ssh"
  # ops scp|sftp ARGS...: the worker's own wrapper, in its scratch folder.
  ops() { (cd "$local_" && FFF_OPS_SCP_SSH=$here/$G/fff-ops-scp-ssh FFF_OPS_SSH_WRAPPER=$tmp/ops-ssh sh "$here/$G/ops-bin/$1" "${@:2}"); }
  echo up >"$local_/up.txt"
  echo down >"$remote/down.txt"
  ops scp up.txt m5:up.txt 2>"$tmp/err" || fail "scp: a copy to the machine failed: $(cat "$tmp/err")"
  [ "$(cat "$remote/up.txt" 2>/dev/null)" = up ] || fail "scp: the file did not reach the machine"
  matches -x m5 "$tmp/machine.log" || fail "scp: did not go to m5: $(cat "$tmp/machine.log")"
  ops scp rydin@beast:down.txt ./ 2>"$tmp/err" || fail "scp: a copy from the machine failed: $(cat "$tmp/err")"
  [ "$(cat "$local_/down.txt" 2>/dev/null)" = down ] || fail "scp: the file did not come back from the machine"
  matches -x rydin@beast "$tmp/machine.log" || fail "scp: the user@host did not reach fff-ops-ssh: $(cat "$tmp/machine.log")"
  ops scp -O up.txt m5:legacy.txt 2>"$tmp/err" || fail "scp -O: a legacy copy failed: $(cat "$tmp/err")"
  [ "$(cat "$remote/legacy.txt" 2>/dev/null)" = up ] || fail "scp -O: the file did not reach the machine"
  printf 'put up.txt sftp.txt\nget down.txt sftp-down.txt\n' >"$local_/batch"
  ops sftp -b batch m3 >/dev/null 2>"$tmp/err" || fail "sftp: a batch failed: $(cat "$tmp/err")"
  [ "$(cat "$remote/sftp.txt" 2>/dev/null)" = up ] && [ "$(cat "$local_/sftp-down.txt" 2>/dev/null)" = down ] || fail "sftp: put or get did not copy"
  echo "ok: scp both ways (sftp and scp -O) and sftp reach the machine through fff-ops-ssh"
  : >"$tmp/machine.log"
  for bad in '-o ProxyCommand=sh' '-oProxyJump=evil' '-F /tmp/cfg' '-i /tmp/key' '-J evil' '-P 2222' '-c aes128-ctr'; do
    # shellcheck disable=SC2086 # the words are scp's options
    if ops scp $bad up.txt m5:bad.txt >/dev/null 2>&1; then fail "scp: '$bad' was taken"; fi
  done
  if ops scp up.txt 'evil host:bad.txt' >/dev/null 2>&1; then fail "scp: a host with a space was taken"; fi
  [ ! -e "$remote/bad.txt" ] || fail "scp: a refused copy reached the machine"
  [ ! -s "$tmp/machine.log" ] || fail "scp: a refused copy reached ssh: $(cat "$tmp/machine.log")"
  for bad in '-- m5 rm -rf /' '-- m5 id' '-s -- m5 shell' '-oProxyCommand=sh -- m5 sftp' '-l x;id -- m5 sftp'; do
    # shellcheck disable=SC2086 # the words are the arguments scp would give its ssh
    if FFF_OPS_SSH_WRAPPER=$tmp/ops-ssh bash $G/fff-ops-scp-ssh $bad >/dev/null 2>&1; then fail "fff-ops-scp-ssh: '$bad' was taken"; fi
  done
  echo "ok: scp's ssh options, another port, a bad host and a command that is not a copy are refused before ssh"
  # ---- a read-only diagnosis job (w11622): the same wrappers, with the portal's file saying so. The real runner, which
  # needs a node that runs TypeScript.
  ro_node=$(command -v node || true)
  if [ -z "$ro_node" ] || ! "$ro_node" --no-warnings -e 'process.exit(process.features.typescript ? 0 : 1)'; then
    [ -z "${CI:-}" ] || fail "read-only: no node that runs TypeScript on this runner"
    echo "SKIP: read-only diagnosis jobs (no node that runs TypeScript here)"
  else
    ro=$tmp/ops-readonly.json
    export FFF_OPS_READONLY_STATE=$ro FFF_OPS_NODE=$ro_node FFF_OPS_READONLY_RUN=$here/server/opsReadOnlyRun.ts
    printf '{"readOnly":true,"machines":[{"id":"m5","target":"m5","platform":"linux"}]}\n' >"$ro"
    : >"$tmp/machine.log"
    echo keep >"$remote/keep.txt"
    if "$tmp/ops-ssh" m5 'rm keep.txt' >/dev/null 2>"$tmp/err"; then fail "read-only: rm was run"; fi
    matches -F 'rm keep.txt' "$tmp/err" || fail "read-only: the refusal does not name the line: $(cat "$tmp/err")"
    if printf 'cd .\nrm keep.txt\n' | "$tmp/ops-ssh" m5 'bash -s' >/dev/null 2>"$tmp/err"; then fail "read-only: rm in a script on stdin was run"; fi
    matches -F 'rm keep.txt' "$tmp/err" || fail "read-only: the refusal of a script does not name the line: $(cat "$tmp/err")"
    [ ! -s "$tmp/machine.log" ] || fail "read-only: a refused command reached ssh: $(cat "$tmp/machine.log")"
    [ -e "$remote/keep.txt" ] || fail "read-only: a refused command deleted the file"
    [ "$("$tmp/ops-ssh" m5 'cat keep.txt' 2>"$tmp/err")" = keep ] || fail "read-only: a read did not come back: $(cat "$tmp/err")"
    [ "$(printf 'cat keep.txt\n' | "$tmp/ops-ssh" m5 'bash -s' 2>"$tmp/err")" = keep ] || fail "read-only: a script that reads did not come back: $(cat "$tmp/err")"
    rm -f "$local_/down.txt"
    ops scp m5:down.txt ./ 2>"$tmp/err" || fail "read-only: a copy from the machine failed: $(cat "$tmp/err")"
    [ "$(cat "$local_/down.txt" 2>/dev/null)" = down ] || fail "read-only: the file did not come back from the machine"
    if ops scp up.txt m5:ro-up.txt >/dev/null 2>&1; then fail "read-only: scp said it copied to the machine"; fi
    if ops scp -O up.txt m5:ro-up.txt >/dev/null 2>&1; then fail "read-only: scp -O said it copied to the machine"; fi
    [ ! -e "$remote/ro-up.txt" ] || fail "read-only: a copy to the machine arrived"
    # A file that cannot be read, or says neither, runs nothing it would not run in a read-only job.
    echo 'not json' >"$ro"
    if "$tmp/ops-ssh" m5 'cat keep.txt' >/dev/null 2>&1; then fail "read-only: a broken file was taken as a job that may change things"; fi
    echo '{}' >"$ro"
    if "$tmp/ops-ssh" m5 'rm keep.txt' >/dev/null 2>&1; then fail "read-only: a file without readOnly was taken as a job that may change things"; fi
    printf '{"readOnly":false,"machines":[]}\n' >"$ro"
    "$tmp/ops-ssh" m5 'rm keep.txt' 2>"$tmp/err" || fail "read-only: an ordinary job's command did not run: $(cat "$tmp/err")"
    [ ! -e "$remote/keep.txt" ] || fail "read-only: an ordinary job's rm did nothing"
    unset FFF_OPS_READONLY_STATE FFF_OPS_NODE FFF_OPS_READONLY_RUN
    echo "ok: a read-only job reads and copies down; deletes, scripts that delete and copies up are refused; an ordinary job works as before"
  fi
fi

# ---- fff-ops-priv refuses what is not its own (before anything else: it needs root for the rest)
if [ "$(id -u)" -ne 0 ]; then
  out=$(bash $G/fff-ops-priv status 2>&1 || true)
  printf '%s' "$out" | matches 'run through sudo' || fail "priv: runs without root: $out"
fi
# (vault and migrate have a case since w745, for their read-only forms only: the blocks below pin every other form)
for sub in rollback configure backup tailscale-join gh-login prepare-shutdown; do
  matches -E "^  $sub\)" $G/fff-ops-priv && fail "priv: has a $sub subcommand"
done
matches -F 'take_grant "$DATA/ops-deploy.grant" deploy' $G/fff-ops-priv || fail "priv: update does not need the portal's deploy grant"
matches -F '"$FFFCTL" update --no-wait' $G/fff-ops-priv || fail "priv: update is not the plain fffctl update"
matches -F 'take_grant "$DATA/ops-restart.grant" restart' $G/fff-ops-priv || fail "priv: restart does not need the portal's restart grant"
matches -F '"$FFFCTL" restart --no-wait' $G/fff-ops-priv || fail "priv: restart is not the plain fffctl restart --no-wait"
echo "ok: fff-ops-priv has no rollback, configure, backup or token subcommand, and update and restart need their grants"

# ---- fff-ops-priv machine-ssh and the credential's record check (w676), for real, as root (CI's lint runs as root):
# a lib folder of fakes (lib.sh, fff-machine-ssh, fff-ops-ssh) and the portal's account taken as root.
if [ "$(id -u)" -ne 0 ]; then
  [ -z "${CI:-}" ] || fail "priv: CI runs this as root (sudo lint.sh)"
  echo "SKIP: fff-ops-priv machine-ssh (needs root)"
else
  plib=$tmp/plib
  mkdir -p "$plib" "$tmp/fffroot/data"
  printf '. %s/lib.sh\nload_conf() { FFF_USER=root FFF_ROOT=%s DATA=%s/data FFF_BRANCH=main CURRENT=%s/current; }\nrelease_sha() { echo abc1234; }\n' "$PWD/$G" "$tmp/fffroot" "$tmp/fffroot" "$tmp/fffroot" >"$plib/lib.sh"
  printf '#!/bin/sh\nprintf "MSSH HOME=%%s:" "$HOME"; printf " [%%s]" "$@"; echo\n' >"$plib/fff-machine-ssh"
  printf '#!/bin/sh\necho Linux\n' >"$plib/fff-ops-ssh"
  chmod +x "$plib/fff-machine-ssh" "$plib/fff-ops-ssh"
  # The release's log redactor (w5525: server/redactLogsCli.ts, tested for real in server/journalRedact.test.ts, which has the
  # portal's node_modules): a fake here that masks the planted words and notes the vault settings it was handed.
  mkdir -p "$tmp/fffroot/current/server"
  cat >"$tmp/fffroot/current/server/redactLogsCli.ts" <<EOF
let b = '';
process.stdin.on('data', (d) => (b += d)).on('end', () => {
  require('node:fs').writeFileSync('$tmp/redact-env', 'config=' + process.env.FFSB_CONFIG + ' key=' + process.env.FFF_VAULT_KEY_FILE + ' cwd=' + process.cwd() + '\n');
  process.stdout.write(b.replace(/PLANTED-[A-Za-z0-9]+|ffsb_[A-Za-z0-9_-]{40,}/g, '[redacted by the release]'));
});
EOF
  priv() { FFF_LIB=$plib bash $G/fff-ops-priv "$@" 2>&1; }
  # logs: the journal goes through the release's redactor, with the vault key and config, from the release's folder; with
  # no redactor in the release nothing is printed (fails closed).
  printf '#!/bin/sh\necho "ARGS=$*"\necho "2026-11-25T10:00:00+0000 fff node[1]: started"\necho "2026-11-25T10:00:01+0000 fff node[1]: token PLANTED-abc123 in a line"\n' >"$plib/journalctl"
  chmod +x "$plib/journalctl"
  # fff-ops-priv sets its own PATH, so the fake journalctl comes in as a function of a lib.sh of its own
  llib=$tmp/llib
  mkdir -p "$llib"
  cp "$plib/lib.sh" "$llib/lib.sh"
  printf 'journalctl() { "%s/journalctl" "$@"; }\n' "$plib" >>"$llib/lib.sh"
  out=$(FFF_LIB=$llib bash $G/fff-ops-priv logs 5 2>&1)
  printf '%s' "$out" | matches -F 'ARGS=-u fff-portal.service -n 5 --no-pager -o short-iso' || fail "priv: logs did not read fff-portal.service: $out"
  printf '%s' "$out" | matches -F 'token [redacted by the release] in a line' || fail "priv: logs did not go through the release's redactor: $out"
  if printf '%s' "$out" | matches -F PLANTED; then fail "priv: logs printed a planted secret: $out"; fi
  printf '%s' "$out" | matches -F 'fff node[1]: started' || fail "priv: logs lost an ordinary line: $out"
  matches -Fx "config=$tmp/fffroot/config/config.json key=/etc/fff/vault.key cwd=$tmp/fffroot/current" "$tmp/redact-env" || fail "priv: the redactor did not get the vault key, the config and the release folder: $(cat "$tmp/redact-env")"
  # w9538: logs migrate-h4 [N] reads fff-migrate-h4.service through the same redactor, and refuses bad counts/extra args.
  out=$(FFF_LIB=$llib bash $G/fff-ops-priv logs migrate-h4 25 2>&1)
  printf '%s' "$out" | matches -F 'ARGS=-u fff-migrate-h4.service -n 25 --no-pager -o short-iso' || fail "priv: logs migrate-h4 did not read fff-migrate-h4.service: $out"
  if printf '%s' "$out" | matches -F PLANTED; then fail "priv: logs migrate-h4 printed a planted secret: $out"; fi
  out=$(FFF_LIB=$llib bash $G/fff-ops-priv logs migrate-h4 2>&1)
  printf '%s' "$out" | matches -F 'ARGS=-u fff-migrate-h4.service -n 200 --no-pager -o short-iso' || fail "priv: logs migrate-h4 default count: $out"
  for bad in 'logs migrate-h4 0' 'logs migrate-h4 2001' 'logs migrate-h4 -f' 'logs migrate-h4 10 extra' 'logs 10 extra'; do
    # shellcheck disable=SC2086
    if FFF_LIB=$llib bash $G/fff-ops-priv $bad >/dev/null 2>&1; then fail "priv: '$bad' was allowed"; fi
  done
  mv "$tmp/fffroot/current/server/redactLogsCli.ts" "$tmp/redactLogsCli.ts.away"
  rc=0; out=$(FFF_LIB=$llib bash $G/fff-ops-priv logs 5 2>&1) || rc=$?
  [ "$rc" -eq 2 ] || fail "priv: logs with no redactor in the release exited $rc: $out"
  if printf '%s' "$out" | matches -F PLANTED; then fail "priv: logs with no redactor printed the journal: $out"; fi
  mv "$tmp/redactLogsCli.ts.away" "$tmp/fffroot/current/server/redactLogsCli.ts"
  echo "ok: fff-ops-priv logs (portal and migrate-h4) pipes the journal through the release's redactor and prints nothing without it"
  [ "$(priv machine-ssh --check)" = "MSSH HOME=$tmp/fffroot/home: [--check]" ] || fail "priv: machine-ssh --check: $(priv machine-ssh --check)"
  [ "$(priv machine-ssh-check)" = "MSSH HOME=$tmp/fffroot/home: [--check]" ] || fail "priv: machine-ssh-check is not --check"
  [ "$(priv machine-ssh --key)" = "MSSH HOME=$tmp/fffroot/home: [--key]" ] || fail "priv: machine-ssh --key"
  out=$(priv machine-ssh --pin ben-ryding@biscuit SHA256:NrEQJtYSu4zczf0cdPDevBiTfH8XTtiDdkoVIH9zZvQ)
  [ "$out" = "MSSH HOME=$tmp/fffroot/home: [--pin] [ben-ryding@biscuit] [SHA256:NrEQJtYSu4zczf0cdPDevBiTfH8XTtiDdkoVIH9zZvQ]" ] || fail "priv: machine-ssh --pin: $out"
  # The person's: --fix (machines.ssh's, at a deploy), --data (a file of the worker's would be pinned), anything else.
  for bad in 'machine-ssh --fix' 'machine-ssh --data /srv/fff-ops/scratch/m.ssh --check' 'machine-ssh --check --data /tmp/x' 'machine-ssh' \
    'machine-ssh --pin ben@biscuit' 'machine-ssh --pin ben@biscuit SHA256:x --data /tmp/x' 'machine-ssh-check --fix'; do
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(priv $bad || true)
    if printf '%s' "$out" | matches MSSH; then fail "priv: '$bad' reached fff-machine-ssh: $out"; fi
  done
  # credential issue: refused for a machine the portal has no record of, after ssh reached it and before anything is
  # issued (the person's add_machine worker_install comes first); with the record it goes on to issue (fffctl, absent here).
  echo '{"machines": [{"id": "m5"}]}' >"$tmp/fffroot/data/state.json"
  out=$(priv credential issue Biscuit --to ben-ryding@biscuit || true)
  printf '%s' "$out" | matches -F "the portal has no machine record 'biscuit'" || fail "priv: a credential for a machine with no record: $out"
  echo '{"machines": [{"id": "m5"}, {"id": "biscuit"}]}' >"$tmp/fffroot/data/state.json"
  out=$(priv credential issue Biscuit --to ben-ryding@biscuit || true)
  if printf '%s' "$out" | matches 'no machine record'; then fail "priv: a machine with a record was refused: $out"; fi
  printf '%s' "$out" | matches 'machine-credential issue Biscuit failed' || fail "priv: with its record, the issue did not go on: $out"
  # A credential that is issued and stored ends with exit 0 and no shell error (w734: the EXIT trap read the function's
  # local $tmp under `set -u` and the script exited 1 "tmp: unbound variable" after storing the credential).
  printf '#!/bin/sh\nout=\nwhile [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done\necho secret >"$out"\necho "machine credential issued: $out (0600)"\n' >"$plib/fffctl"
  chmod +x "$plib/fffctl"
  rc=0
  out=$(FFFCTL=$plib/fffctl FFF_LIB=$plib bash $G/fff-ops-priv credential issue biscuit --to ben-ryding@biscuit 2>&1) || rc=$?
  [ "$rc" -eq 0 ] || fail "priv: an issued credential ended with exit $rc: $out"
  if printf '%s' "$out" | matches 'unbound variable'; then fail "priv: the credential issue left a shell error: $out"; fi
  if printf '%s' "$out" | matches -F secret; then fail "priv: the credential was printed: $out"; fi
  echo "ok: fff-ops-priv machine-ssh runs --check, --key and --pin as the portal's account, refuses --fix and --data, and a credential needs a record and ends cleanly"
  # units and units --check (w743): exactly these two reach fffctl, and --check's exit status (1: a unit is down) comes back.
  printf '#!/bin/sh\nprintf "FFFCTL"; printf " [%%s]" "$@"; echo\n[ -z "${FAKE_UNITS_DOWN:-}" ] || { echo "down: fff-portal.service=failed"; exit 1; }\n' >"$plib/units-fffctl"
  chmod +x "$plib/units-fffctl"
  upriv() { FFFCTL=$plib/units-fffctl FFF_LIB=$plib bash $G/fff-ops-priv "$@" 2>&1; }
  [ "$(upriv units)" = "FFFCTL [units]" ] || fail "priv: units: $(upriv units)"
  [ "$(upriv units --check)" = "FFFCTL [units] [--check]" ] || fail "priv: units --check: $(upriv units --check)"
  rc=0
  out=$(FAKE_UNITS_DOWN=1 upriv units --check) || rc=$?
  [ "$rc" -eq 1 ] || fail "priv: units --check with a unit down exited $rc, not 1: $out"
  printf '%s' "$out" | matches -F 'down: fff-portal.service=failed' || fail "priv: units --check did not pass on the down line: $out"
  for bad in 'units --fix' 'units --check extra' 'units extra' 'units --check --check' 'units -- --check' 'units --pause' 'units watchdog' 'units --check; id' \
    'watchdog' 'watchdog run' 'watchdog pause' 'watchdog resume' 'watchdog reset' 'watchdog reset fff-portal.service' 'restart' 'unit' 'Units' 'units-check'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  rc=0; out=$(upriv units '') || rc=$?
  [ "$rc" -eq 2 ] || fail "priv: units with an empty word was not refused (exit $rc): $out"
  echo "ok: fff-ops-priv units and units --check reach fffctl (and its exit status comes back); every other word, the watchdog included, is refused"
  # cell logs (w11542): a cell's id, UTC times, a count and --oom reach fffctl; no other word does.
  [ "$(upriv cell logs final-factory)" = "FFFCTL [cell] [logs] [final-factory]" ] || fail "priv: cell logs: $(upriv cell logs final-factory)"
  [ "$(upriv cell logs tree --since 2026-12-25T22:40Z -n 50 --oom)" = "FFFCTL [cell] [logs] [tree] [--since] [2026-12-25T22:40Z] [-n] [50] [--oom]" ] || fail "priv: cell logs with options: $(upriv cell logs tree --since 2026-12-25T22:40Z -n 50 --oom)"
  [ "$(upriv cell --help)" = "FFFCTL [cell] [--help]" ] || fail "priv: cell --help: $(upriv cell --help)"
  for bad in 'cell logs' 'cell logs ../etc' 'cell logs -u' 'cell logs tree -u fff-portal' 'cell logs tree --since yesterday' 'cell logs tree _TRANSPORT=kernel' 'cell logs tree -k' \
    'cell logs tree --file=/etc/shadow' 'cell logs tree;id' 'cell logs tree -n 99999' 'cell --help extra'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv cell logs takes an id, UTC times, a count and --oom only"
  # cell files (w11564): a cell's id, --deleted, or one file's name under a known folder.
  [ "$(upriv cell files tree)" = "FFFCTL [cell] [files] [tree]" ] || fail "priv: cell files: $(upriv cell files tree)"
  [ "$(upriv cell files tree --deleted)" = "FFFCTL [cell] [files] [tree] [--deleted]" ] || fail "priv: cell files --deleted: $(upriv cell files tree --deleted)"
  [ "$(upriv cell files tree --find review/w1-look/pair-battery.png)" = "FFFCTL [cell] [files] [tree] [--find] [review/w1-look/pair-battery.png]" ] || fail "priv: cell files --find: $(upriv cell files tree --find review/w1-look/pair-battery.png)"
  for bad in 'cell files' 'cell files ../etc' 'cell files tree extra' 'cell files tree --find' 'cell files tree --find vault.json' 'cell files tree --find data/vault.json' \
    'cell files tree --find review/../../data/vault.json' 'cell files tree --find uploads/.x/a' 'cell files tree --find review/a;id' 'cell files tree --deleted extra'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv cell files takes an id, --deleted or one name under a known folder"
  # disk-usage (w2267): sizes and paths, read only, and no option at all.
  [ "$(upriv disk-usage)" = "FFFCTL [disk-usage]" ] || fail "priv: disk-usage: $(upriv disk-usage)"
  for bad in 'disk-usage /srv/fff/data' 'disk-usage --path /etc' 'disk-usage -- /' 'disk-usage extra' 'disk-usage;id' 'diskusage'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv disk-usage reaches fffctl with no option; any other word is refused"
  # base-clone (w11649): check alone; save and remove with a plan and a name, restore with a name; never the bare clone.
  [ "$(upriv base-clone check)" = "FFFCTL [base-clone] [check]" ] || fail "priv: base-clone check: $(upriv base-clone check)"
  for w in save remove; do
    [ "$(upriv base-clone $w --plan 0123456789ab --by lothsahn)" = "FFFCTL [base-clone] [$w] [--plan] [0123456789ab] [--by] [lothsahn]" ] || fail "priv: base-clone $w: $(upriv base-clone $w --plan 0123456789ab --by lothsahn)"
  done
  [ "$(upriv base-clone restore --by ben)" = "FFFCTL [base-clone] [restore] [--by] [ben]" ] || fail "priv: base-clone restore: $(upriv base-clone restore --by ben)"
  for bad in 'base-clone' 'base-clone check /srv/fff' 'base-clone remove' 'base-clone remove --by lothsahn' 'base-clone remove --plan 0123456789ab' 'base-clone remove --plan 0123456789ab --by kyle' \
    'base-clone remove --plan ../../etc --by ben' 'base-clone remove --plan 0123456789ab --by ben /srv/fff/projects' 'base-clone remove --by ben --plan 0123456789ab' 'base-clone save --by ben' 'base-clone restore' 'base-clone restore --by' 'base-clone delete'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv base-clone: check alone, save and remove with check's plan and a name, restore with a name; no path"
  # agy-cap (w9491): read only; --json and --percent N (a number) only.
  [ "$(upriv agy-cap)" = "FFFCTL [agy-cap]" ] || fail "priv: agy-cap: $(upriv agy-cap)"
  [ "$(upriv agy-cap --percent 50 --json)" = "FFFCTL [agy-cap] [--percent] [50] [--json]" ] || fail "priv: agy-cap --percent 50 --json: $(upriv agy-cap --percent 50 --json)"
  for bad in 'agy-cap --percent' 'agy-cap --percent x' 'agy-cap --percent 5;id' 'agy-cap --sign-in a' 'agy-cap set 70' 'agy-cap extra'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv agy-cap reaches fffctl with --json and --percent N only"
  # fence-check (w5506): read only, no option at all.
  [ "$(upriv fence-check)" = "FFFCTL [fence-check]" ] || fail "priv: fence-check: $(upriv fence-check)"
  for bad in 'fence-check /etc/fff/vault.key' 'fence-check --pid 1' 'fence-check extra' 'fence-check;id' 'fencecheck'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv fence-check reaches fffctl with no option; any other word is refused"
  # approvals (w1097): the prompt counts, read only. Only --since and --split, each once, each with a date, reach fffctl.
  [ "$(upriv approvals)" = "FFFCTL [approvals]" ] || fail "priv: approvals: $(upriv approvals)"
  [ "$(upriv approvals --since 2026-10-05 --split 2026-10-13)" = "FFFCTL [approvals] [--since] [2026-10-05] [--split] [2026-10-13]" ] || fail "priv: approvals --since --split: $(upriv approvals --since 2026-10-05 --split 2026-10-13)"
  [ "$(upriv approvals --split 2026-10-13)" = "FFFCTL [approvals] [--split] [2026-10-13]" ] || fail "priv: approvals --split: $(upriv approvals --split 2026-10-13)"
  for bad in 'approvals --since' 'approvals --since 2026-10-5' 'approvals --since 2026-10-05;id' 'approvals --split x' 'approvals --since 2026-10-05 --since 2026-10-06' \
    'approvals --data /srv/fff/data' 'approvals /srv/fff/data' 'approvals --since 2026-10-05 extra' 'approvals -- --since 2026-10-05'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  echo "ok: fff-ops-priv approvals reaches fffctl with --since and --split dates only; every other word is refused"
  # The other read-only forms (w745): the vault's list, list --names and help, machine-credential list, migrate --help. Every
  # other form of those commands changes the vault, a credential or the migration, or copies the key: refused, never run.
  [ "$(upriv vault list)" = "FFFCTL [vault] [list]" ] || fail "priv: vault list: $(upriv vault list)"
  [ "$(upriv vault list --names)" = "FFFCTL [vault] [list] [--names]" ] || fail "priv: vault list --names: $(upriv vault list --names)"
  [ "$(upriv vault help)" = "FFFCTL [vault] [help]" ] || fail "priv: vault help: $(upriv vault help)"
  [ "$(upriv machine-credential list)" = "FFFCTL [machine-credential] [list]" ] || fail "priv: machine-credential list: $(upriv machine-credential list)"
  [ "$(upriv migrate --help)" = "FFFCTL [migrate] [--help]" ] || fail "priv: migrate --help: $(upriv migrate --help)"
  # What BEAST's move left (w11650): the comparison reads only; the removal takes a name, and the ID the comparison printed.
  [ "$(upriv migrate --leftovers)" = "FFFCTL [migrate] [--leftovers]" ] || fail "priv: migrate --leftovers"
  [ "$(upriv migrate --leftovers --all)" = "FFFCTL [migrate] [--leftovers] [--all]" ] || fail "priv: migrate --leftovers --all"
  [ "$(upriv migrate --remove-leftovers --by lothsahn --seen 0123456789abcdef)" = "FFFCTL [migrate] [--remove-leftovers] [--by] [lothsahn] [--seen] [0123456789abcdef]" ] || fail "priv: migrate --remove-leftovers"
  [ "$(upriv migrate --remove-leftovers --by ben --seen 0123456789abcdef --lose 3)" = "FFFCTL [migrate] [--remove-leftovers] [--by] [ben] [--seen] [0123456789abcdef] [--lose] [3]" ] || fail "priv: migrate --remove-leftovers --lose"
  [ "$(upriv migrate --remove-leftovers --by ben --seen 0123456789abcdef --archive 3)" = "FFFCTL [migrate] [--remove-leftovers] [--by] [ben] [--seen] [0123456789abcdef] [--archive] [3]" ] || fail "priv: migrate --remove-leftovers --archive"
  [ "$(upriv migrate --remove-leftovers --by lothsahn --seen 0123456789abcdef --archive 3 --unused 4)" = "FFFCTL [migrate] [--remove-leftovers] [--by] [lothsahn] [--seen] [0123456789abcdef] [--archive] [3] [--unused] [4]" ] || fail "priv: migrate --remove-leftovers --unused"
  for bad in 'migrate --leftovers x' 'migrate --leftovers --remove' 'migrate --leftovers --all x' 'migrate --remove-leftovers' 'migrate --remove-leftovers --by lothsahn' \
    'migrate --remove-leftovers --by kyled --seen 0123456789abcdef' 'migrate --remove-leftovers --by ben --seen ../x' 'migrate --remove-leftovers --by ben --seen 0123456789abcdef --lose' \
    'migrate --remove-leftovers --by ben --seen 0123456789abcdef --lose x' 'migrate --remove-leftovers --by ben --seen 0123456789abcdef --archive x' 'migrate --remove-leftovers --by ben --seen 0123456789abcdef --archive 1 --lose 1' 'migrate --remove-leftovers --by ben --seen 0123456789abcdef --unused x' 'migrate --remove-leftovers --by ben --seen 0123456789abcdef --unused 1 --archive 1' 'migrate --remove-leftovers --by ben --seen 0123456789abcdef /srv/fff/data' \
    'vault' 'vault list extra' 'vault list --names extra' 'vault list --file x' 'vault list --stdin' 'vault help extra' 'vault get x' 'vault show x' 'vault status' \
    'vault init' 'vault init --new-key' 'vault export-key --out /tmp/k' 'vault new-key /tmp/k' 'vault add --name x --kind claude --stdin' 'vault put --name x --kind claude --stdin' \
    'vault rotate x --stdin' 'vault grant x --disable' 'vault remove x' 'vault --help' 'vault -h' 'vault LIST' \
    'machine-credential' 'machine-credential list extra' 'machine-credential issue m5 --out /tmp/c' 'machine-credential revoke m5' \
    'migrate' 'migrate --key' 'migrate --dry-run-copy' 'migrate --rollback-dry-run' 'migrate --cut-over' 'migrate --help --cut-over' 'migrate -h' 'migrate --cut-over --help'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  # conf (w1537): fff.conf's settings; fffctl conf refuses the secrets and checks values as root, the wrapper the shape.
  [ "$(upriv conf)" = "FFFCTL [conf]" ] || fail "priv: conf: $(upriv conf)"
  [ "$(upriv conf get)" = "FFFCTL [conf] [get]" ] || fail "priv: conf get: $(upriv conf get)"
  [ "$(upriv conf get HEALTH_START_GRACE_SEC)" = "FFFCTL [conf] [get] [HEALTH_START_GRACE_SEC]" ] || fail "priv: conf get KEY"
  [ "$(upriv conf set HEALTH_START_GRACE_SEC 300)" = "FFFCTL [conf] [set] [HEALTH_START_GRACE_SEC] [300]" ] || fail "priv: conf set: $(upriv conf set HEALTH_START_GRACE_SEC 300)"
  [ "$(upriv conf set UPDATE_VERIFY_SEC '')" = "FFFCTL [conf] [set] [UPDATE_VERIFY_SEC] []" ] || fail "priv: conf set to empty"
  # w1538: the portal's two quiet-compaction settings (config.json, through fffctl's CONF_PORTAL_KEYS), and no other dotted key.
  [ "$(upriv conf get orchestrator.compactIdleSeconds)" = "FFFCTL [conf] [get] [orchestrator.compactIdleSeconds]" ] || fail "priv: conf get a portal key"
  [ "$(upriv conf set orchestrator.compactIdleSeconds 90)" = "FFFCTL [conf] [set] [orchestrator.compactIdleSeconds] [90]" ] || fail "priv: conf set a portal key"
  [ "$(upriv conf set orchestrator.compactHardAtTokens 150000)" = "FFFCTL [conf] [set] [orchestrator.compactHardAtTokens] [150000]" ] || fail "priv: conf set the hard threshold"
  for bad in 'conf set providers.ffbox.token x' 'conf set orchestrator.compactAtTokens 90000' 'conf get ownerName' 'conf set orchestrator.compactIdleSecondsX 1'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  for bad in 'conf extra' 'conf get lower' 'conf get A B' 'conf set A' 'conf set A 1 2' 'conf set a 1' 'conf set A 1;id' 'conf set A $(id)' 'conf rm A'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  # restart (w974): only with the restart grant the portal leaves in a person's own turn, once; a deploy grant is not one, and
  # a restart takes no option (no --no-drain, no other drain time).
  rg=$tmp/fffroot/data/ops-restart.grant
  mkdir -p "$tmp/fffroot/config"
  cfg=$tmp/fffroot/config/config.json
  echo '{"machines": {"keepAgentsOnRestart": true}}' >"$cfg"
  dg=$tmp/fffroot/data/ops-deploy.grant
  later=$(date -u -d '+10 min' +%FT%TZ)
  rc=0; out=$(upriv restart) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'no restart was asked for'; then fail "priv: restart without a grant (exit $rc): $out"; fi
  printf '{"by":"lothsahn","expires":"2020-01-01T00:00:00Z"}\n' >"$rg"
  rc=0; out=$(upriv restart) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'ran out'; then fail "priv: restart with a grant that ran out (exit $rc): $out"; fi
  [ ! -e "$rg" ] || fail "priv: an expired restart grant was kept"
  printf '{"by":"","expires":"%s"}\n' "$later" >"$rg"
  rc=0; out=$(upriv restart) || rc=$?
  [ "$rc" -eq 2 ] || fail "priv: a restart grant with nobody in it was taken (exit $rc): $out"
  printf '{"by":"lothsahn","expires":"%s"}\n' "$later" >"$dg"
  rc=0; out=$(upriv restart) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'no restart was asked for'; then fail "priv: a deploy grant started a restart (exit $rc): $out"; fi
  [ -e "$dg" ] || fail "priv: a restart attempt used up the deploy grant"
  rm -f "$dg"
  printf '{"by":"lothsahn","expires":"%s"}\n' "$later" >"$rg"
  rc=0; out=$(upriv update) || rc=$?
  [ "$rc" -eq 2 ] || fail "priv: update with only a restart grant was not refused (exit $rc): $out"
  if printf '%s' "$out" | matches FFFCTL; then fail "priv: a restart grant started a deploy: $out"; fi
  [ -e "$rg" ] || fail "priv: an update attempt used up the restart grant"
  for bad in 'restart --no-drain' 'restart --drain-minutes 0' 'restart --no-wait' 'restart now' 'restart --help' 'restart extra'; do
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(upriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: '$bad' reached fffctl: $out"; fi
  done
  [ -e "$rg" ] || fail "priv: a refused restart form used up the grant"
  # Soft only: without machines.keepAgentsOnRestart the restart would drain and stop the machines' workers. Refused, grant kept.
  for off in '{"machines": {"keepAgentsOnRestart": false}}' '{"machines": {}}' '{}' 'not json'; do
    echo "$off" >"$cfg"
    rc=0; out=$(upriv restart) || rc=$?
    if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'keepAgentsOnRestart is not true'; then fail "priv: restart with config '$off' (exit $rc): $out"; fi
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: a restart that would stop workers reached fffctl ('$off'): $out"; fi
    [ -e "$rg" ] || fail "priv: a refused hard restart used up the grant ('$off')"
  done
  echo '{"machines": {"keepAgentsOnRestart": true}}' >"$cfg"
  rc=0; out=$(upriv restart) || rc=$?
  [ "$rc" -eq 0 ] || fail "priv: restart with a fresh grant exited $rc: $out"
  printf '%s' "$out" | matches -F 'restart asked for by lothsahn; the portal runs' || fail "priv: restart did not say who asked: $out"
  printf '%s' "$out" | matches -F 'FFFCTL [restart] [--no-wait]' || fail "priv: restart is not fffctl restart --no-wait: $out"
  [ ! -e "$rg" ] || fail "priv: the restart grant was not used up"
  rc=0; out=$(upriv restart) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'no restart was asked for'; then fail "priv: a restart grant worked twice (exit $rc): $out"; fi
  echo "ok: fff-ops-priv restart needs the restart grant (not a deploy's), uses it up once, takes no option, and runs fffctl restart --no-wait"
  # cell start (w11544): only with a cell-start grant, once, for the cell it names; it leaves root's fff-cell-apply a request.
  cg=$tmp/fffroot/data/ops-cell-start.grant
  creq=$tmp/fffroot/data/cell-requests/shop.json
  mkdir -p "${creq%/*}"
  chown "$(stat -c %U:%G "$tmp/fffroot/data")" "${creq%/*}"
  # cell_grant CELL EXPIRES [MEM]
  cell_grant() { printf '{"by":"lothsahn","expires":"%s","cell":"%s","memoryMax":"%s"}\n' "$2" "$1" "${3:-}" >"$cg"; }
  # no_start WORDS ARGS...: a cell start that must be refused, saying WORDS, before anything is asked of root.
  no_start() {
    local words=$1
    shift
    rc=0; out=$(upriv cell start "$@") || rc=$?
    if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches -- "$words"; then fail "priv: cell start $*: not refused with '$words' (exit $rc): $out"; fi
    if printf '%s' "$out" | matches FFFCTL; then fail "priv: a refused cell start $* reached fffctl: $out"; fi
    [ ! -e "$creq" ] || fail "priv: a refused cell start $* left a request"
  }
  printf '{"by":"lothsahn","expires":"%s"}\n' "$later" >"$rg"
  no_start 'no cell start was asked for' shop
  [ -e "$rg" ] || fail "priv: a cell start used up the restart grant"
  rm -f "$rg"
  cell_grant shop 2020-01-01T00:00:00Z
  no_start 'ran out' shop
  [ ! -e "$cg" ] || fail "priv: an expired cell-start grant was kept"
  cell_grant shop "$later"
  no_start 'nothing more' shop --memory-max 3G
  no_start 'nothing more' '../shop'
  no_start 'nothing more'
  [ -e "$cg" ] || fail "priv: a refused form used up the cell-start grant"
  no_start 'the grant is for cell shop' legal
  [ ! -e "$cg" ] || fail "priv: a grant for another cell was kept"
  cell_grant shop "$later" '2G --wipe'
  no_start 'not a size' shop
  cell_grant shop "$later" 2G
  echo '{}' >"$creq"
  rc=0; out=$(upriv cell start shop) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'still acting on another request'; then fail "priv: a cell start over a waiting request (exit $rc): $out"; fi
  [ "$(cat "$creq")" = '{}' ] || fail "priv: a cell start replaced a waiting request"
  [ -e "$cg" ] || fail "priv: a cell start that had to wait used up its grant"
  rm -f "$creq"
  rc=0; out=$(upriv cell start shop) || rc=$?
  [ "$rc" -eq 0 ] || fail "priv: cell start with a fresh grant exited $rc: $out"
  printf '%s' "$out" | matches -F 'FFFCTL [cell] [start] [shop] [--check] [--memory-max] [2G]' || fail "priv: cell start did not check first: $out"
  [ "$(jq -c '[.v, .action, .id, .by, .memoryMax]' "$creq")" = '[1,"start","shop","lothsahn","2G"]' ] || fail "priv: cell start's request: $(cat "$creq")"
  [ ! -e "$cg" ] || fail "priv: the cell-start grant was not used up"
  [ "$(find "${creq%/*}" -type f | wc -l)" -eq 1 ] || fail "priv: cell start left more than its request: $(ls -A "${creq%/*}")"
  rm -f "$creq"
  no_start 'no cell start was asked for' shop
  echo "ok: fff-ops-priv cell start needs a grant that names that cell, uses it up once, and only leaves root a checked request"
  echo "ok: fff-ops-priv passes vault list [--names], vault help, machine-credential list and migrate --help to fffctl, and refuses every other vault, machine-credential and migrate form"
  # ---- apikey (w1415): a member login's API key. fffctl (a fake that logs its words and writes a key to --out) mints it;
  # the machine (a fake ssh that runs the command in a home of its own) stores it. The key reaches that file and no output.
  klib=$tmp/klib
  remote=$tmp/remote-home
  mkdir -p "$klib" "$remote"
  cp "$plib/lib.sh" "$klib/lib.sh"
  KEY=ffsb_$(printf 'Q%.0s' $(seq 43)) # a fake, made here (a literal would read as a leaked key)
  printf '#!/bin/sh\necho "$*" >>%s/fffctl.log\nout=; prev=\nfor a in "$@"; do [ "$prev" = --out ] && out=$a; prev=$a; done\nif [ "$1 $2" = "apikey issue" ]; then\n  [ -z "${FAKE_ISSUE_FAIL:-}" ] || { echo "apikey: refused here" >&2; exit 2; }\n  echo %s >"$out"; echo "a key $3 for someone, ending …xyAB, in $out (0600)"\nfi\n' "$klib" "$KEY" >"$klib/fffctl"
  printf '#!/bin/bash\necho "$*" >>%s/ssh.log\n[ "$2" != uname ] || { echo "${FAKE_UNAME:-Linux}"; exit 0; }\n[ -z "${FAKE_SSH_FAIL:-}" ] || { echo "no space left on device"; exit 1; }\nHOME=%s bash -c "$2"\n' "$klib" "$remote" >"$klib/fff-ops-ssh"
  chmod +x "$klib/fffctl" "$klib/fff-ops-ssh"
  kpriv() { FFFCTL=$klib/fffctl FFF_LIB=$klib bash $G/fff-ops-priv "$@" 2>&1; }
  klogs() { cat "$klib/fffctl.log" "$klib/ssh.log" 2>/dev/null || true; }
  clear_logs() { : >"$klib/fffctl.log"; : >"$klib/ssh.log"; }
  ok_args='--machine m3 --path .ff-factory/k.key'
  # Refused before fffctl or ssh runs: ben's and lothsahn's own logins in any case, bad names and paths, options twice,
  # unknown options (no --role), --display-name without --create-member, and every word apikey does not have.
  for bad in "apikey issue k1 --user ben $ok_args" "apikey issue k1 --user BEN $ok_args" "apikey issue k1 --user Lothsahn --create-member $ok_args" \
    "apikey issue k1 --user lothsahn $ok_args" "apikey issue k;id --user w1021-test $ok_args" "apikey issue k1 --user a;id $ok_args" "apikey issue k1 --user w1021-test --role owner $ok_args" \
    "apikey issue k1 --user w1021-test --user other $ok_args" "apikey issue k1 --user w1021-test --display-name x $ok_args" "apikey issue k1 --user w1021-test --machine m3" \
    "apikey issue k1 --user w1021-test --path ~/k" "apikey issue k1 --user w1021-test --machine m3 --path ../k" "apikey issue k1 --user w1021-test --machine m3 --path ~/../k" \
    "apikey issue k1 --user w1021-test --machine m3 --path -k" "apikey issue k1 --user w1021-test --machine m3 --path /srv/fff-ops/home/.ff-factory/k" "apikey issue k1 --user w1021-test --machine m3 --path ." "apikey issue k1 --user w1021-test --machine m3 --path ~/k;id" "apikey issue k1 --user w1021-test --machine m3 --path ~/dir/" \
    "apikey issue k1 --user w1021-test --machine m3 --path ~/\$(id)" "apikey issue k1 --user w1021-test --machine m3 --path ~/k --path ~/j" "apikey issue k1 --user w1021-test --create-member --create-member $ok_args" \
    'apikey' 'apikey issue' 'apikey export k1' 'apikey list extra' 'apikey revoke' 'apikey revoke a b' 'apikey revoke k;id' 'apikey rotate k1'; do
    clear_logs
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(kpriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    [ -z "$(klogs)" ] || fail "priv: '$bad' reached fffctl or ssh: $(klogs)"
  done
  # A Windows path for a Mac or Linux machine, and a / path for a Windows one: refused after ssh answered, before a key exists.
  clear_logs
  rc=0; out=$(kpriv apikey issue k1 --user w1021-test --machine m3 --path C:/Users/x/k.key) || rc=$?
  if [ "$rc" -ne 2 ] || matches -F 'apikey issue' "$klib/fffctl.log"; then fail "priv: a C:/ path for a Mac minted a key (exit $rc): $out"; fi
  clear_logs
  rc=0; out=$(FAKE_UNAME=no kpriv apikey issue k1 --user w1021-test --machine beast --path /tmp/k.key) || rc=$?
  if [ "$rc" -ne 2 ] || matches -F 'apikey issue' "$klib/fffctl.log"; then fail "priv: a / path for Windows minted a key (exit $rc): $out"; fi
  # Issued: the key is in the file on the machine (0600) and in no output; fffctl got the words and a file of its own.
  clear_logs
  rc=0; out=$(kpriv apikey issue w1021-m3 --user w1021-test --create-member --display-name 'w1021 test' --machine m3 --path .ff-factory/w1021-m3.key) || rc=$?
  [ "$rc" -eq 0 ] || fail "priv: apikey issue exited $rc: $out"
  [ "$(cat "$remote/.ff-factory/w1021-m3.key")" = "$KEY" ] || fail "priv: the key is not in the file on the machine"
  [ "$(stat -c %a "$remote/.ff-factory/w1021-m3.key")" = 600 ] || fail "priv: the key file is $(stat -c %a "$remote/.ff-factory/w1021-m3.key"), not 600"
  [ "$(stat -c %a "$remote/.ff-factory")" = 700 ] || fail "priv: the key's folder is $(stat -c %a "$remote/.ff-factory"), not 700"
  [ ! -e "$remote/.ff-factory/w1021-m3.key.tmp" ] || fail "priv: the temporary file was left on the machine"
  if printf '%s' "$out" | matches -F "${KEY:5:30}"; then fail "priv: the key was printed: $out"; fi
  printf '%s' "$out" | matches -x -F 'a key w1021-m3 for someone, ending …xyAB' || fail "priv: apikey issue did not say what was issued: $out"
  printf '%s' "$out" | matches -F "on m3: stored $remote/.ff-factory/w1021-m3.key" || fail "priv: apikey issue did not say where it was stored: $out"
  matches -E '^apikey issue w1021-m3 --user w1021-test --out /[^ ]+/key --create-member --display-name w1021 test$' "$klib/fffctl.log" || fail "priv: fffctl got: $(cat "$klib/fffctl.log")"
  kfile=$(sed -nE 's/.* --out ([^ ]+) .*/\1/p' "$klib/fffctl.log")
  [ ! -e "$kfile" ] || fail "priv: the key's file in the VM was left behind: $kfile"
  if matches -F "${KEY:5:30}" "$klib/ssh.log"; then fail "priv: the key was in ssh's command line"; fi
  # Not written on the machine: the key is revoked again and nothing prints it.
  clear_logs
  rc=0; out=$(FAKE_SSH_FAIL=1 kpriv apikey issue w1021-m3 --user w1021-test --machine m3 --path k2.key) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'It was revoked again'; then fail "priv: a key not written was not refused (exit $rc): $out"; fi
  matches -x 'apikey revoke w1021-m3' "$klib/fffctl.log" || fail "priv: a key not written was not revoked: $(cat "$klib/fffctl.log")"
  if printf '%s' "$out" | matches -F "${KEY:5:30}"; then fail "priv: the key was printed: $out"; fi
  # fffctl refuses (an owner login, say): nothing is written on the machine.
  clear_logs
  rc=0; out=$(FAKE_ISSUE_FAIL=1 kpriv apikey issue k3 --user owner1 --machine m3 --path k3.key) || rc=$?
  if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | matches 'apikey: refused here'; then fail "priv: fffctl's refusal did not come back (exit $rc): $out"; fi
  [ "$(grep -vc ' uname -s$' "$klib/ssh.log")" = 0 ] || fail "priv: a refused key reached the machine: $(cat "$klib/ssh.log")"
  # A quoted ~/ is the home folder too, and an absolute path is taken as it is.
  clear_logs
  # shellcheck disable=SC2088 # the machine's ~, on purpose
  kpriv apikey issue k4 --user w1021-test --machine m3 --path '~/k4.key' >/dev/null || fail "priv: a quoted ~/ path was refused"
  [ -s "$remote/k4.key" ] || fail "priv: a quoted ~/ path did not land in the home folder"
  kpriv apikey issue k5 --user w1021-test --machine m3 --path "$tmp/abs/k5.key" >/dev/null || fail "priv: an absolute path was refused"
  [ "$(stat -c %a "$tmp/abs/k5.key")" = 600 ] || fail "priv: an absolute path's key is not 600"
  # list and revoke pass exactly their words.
  clear_logs
  kpriv apikey list >/dev/null || fail "priv: apikey list failed"
  kpriv apikey revoke w1021-m3 >/dev/null || fail "priv: apikey revoke failed"
  [ "$(cat "$klib/fffctl.log")" = "$(printf 'apikey list\napikey revoke w1021-m3')" ] || fail "priv: list and revoke: $(cat "$klib/fffctl.log")"
  echo "ok: fff-ops-priv apikey refuses ben, lothsahn, bad names, paths and options before anything runs, writes the key only into a 0600 file on the machine, revokes a key it could not write, and never prints it"
  # ---- user (w1864): list, and delete a member login for the person whose job it is, always with --members-only.
  for bad in 'user' 'user list extra' 'user delete' 'user delete w1021-test' 'user delete w1021-test --by carol' 'user delete w1021-test --by Ben' \
    'user delete ben --by lothsahn' 'user delete LOTHSAHN --by ben' 'user delete a;id --by ben' 'user delete w1021-test --by ben --members-only' \
    'user delete w1021-test --by ben extra' 'user delete w1021-test --as ben' 'user remove w1021-test' 'user add x' \
    'user add kyled --projects light-tree' 'user add kyled --projects light-tree --by lothsahn' 'user add ben --projects light-tree --by ben' \
    'user add kyled --projects final-factory --by ben' 'user add kyled --projects light-tree,final-factory --by ben' 'user add kyled --projects Light --by ben' \
    'user add a;b --projects light-tree --by ben' 'user add kyled --projects light-tree --by ben extra' 'user add kyled --name Kyle --projects light-tree --by ben' \
    'user add kyled --projects light-tree --name $x --by ben' 'user probe --like kyled --by carol' 'user probe --like a;b --by ben' 'user probe --like kyled --projects x' \
    'user probe --projects a,b --browser ../x --by ben' 'user probe --projects a,b --browser Master --by ben' 'user probe --projects a,b --by ben --browser x' \
    'user probe --projects a,b --browser x --by carol' 'user probe --projects a,b --browser --by ben' 'user probe --like a;b --browser x --by ben' \
    'user probe --like kyled --owner --by ben' 'user probe --projects a,b --browser x --owner --by ben' 'user probe --projects a,b --owner --owner --by ben' 'user probe --projects a,b --owner --by carol' \
    'user admin' 'user admin ben' 'user admin lothsahn --by ben' 'user admin ben --by lothsahn' 'user admin ben --by ben --off' \
    'user admin w1021-test --by ben' 'user admin Ben --by ben' 'user admin ben --by ben extra' \
    'user link' 'user link kyled' 'user link kyled --by lothsahn' 'user link kyled --by carol' 'user link ben --by ben' 'user link Lothsahn --by ben' \
    'user link a;b --by ben' 'user link kyled --hours 2x --by ben' 'user link kyled --hours 1000 --by ben' 'user link kyled --by ben extra' \
    'user link kyled --by ben --hours 2' 'user link kyled --projects light-tree --by ben'; do
    clear_logs
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(kpriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    [ -z "$(klogs)" ] || fail "priv: '$bad' reached fffctl: $(klogs)"
  done
  clear_logs
  kpriv user list >/dev/null || fail "priv: user list failed"
  kpriv user delete w1021-test --by lothsahn >/dev/null || fail "priv: user delete failed"
  kpriv user admin ben --by ben >/dev/null || fail "priv: user admin failed"
  kpriv user add kyled --projects light-tree --name 'Kyle Daling' --by ben >/dev/null || fail "priv: user add failed"
  kpriv user add kyled --projects light-tree --by ben >/dev/null || fail "priv: user add without a name failed"
  kpriv user probe --like kyled --by ben >/dev/null || fail "priv: user probe --like failed"
  kpriv user probe --projects final-factory,lens-scout --browser master-view --by ben >/dev/null || fail "priv: user probe --browser failed"
  kpriv user probe --projects final-factory --open att_oddd7gnrdon2,/srv/fff/review/w1-x/a.png --by lothsahn >/dev/null || fail "priv: user probe --open failed"
  if kpriv user probe --projects final-factory --open '/srv/fff/review/a b' --by ben >/dev/null 2>&1; then fail "priv: user probe --open took a space"; fi
  kpriv user probe --like kyled --browser master-view --by lothsahn >/dev/null || fail "priv: user probe --like --browser failed"
  kpriv user probe --projects final-factory,wingman --owner --browser picker --by ben >/dev/null || fail "priv: user probe --owner --browser failed"
  kpriv user link kyled --by ben >/dev/null || fail "priv: user link failed"
  kpriv user link kyled --hours 48 --by ben >/dev/null || fail "priv: user link --hours failed"
  [ "$(cat "$klib/fffctl.log")" = "$(printf 'user list\nuser delete w1021-test --by lothsahn --members-only\nuser admin ben --by ben\nuser add kyled --projects light-tree --name Kyle Daling --by ben\nuser add kyled --projects light-tree --by ben\nuser probe --like kyled --by ben\nuser probe --projects final-factory,lens-scout --browser master-view --by ben\nuser probe --projects final-factory --open att_oddd7gnrdon2,/srv/fff/review/w1-x/a.png --by lothsahn\nuser probe --like kyled --browser master-view --by lothsahn\nuser probe --projects final-factory,wingman --owner --browser picker --by ben\nuser link kyled --by ben\nuser link kyled --hours 48 --by ben')" ] || fail "priv: user list, delete, admin, add, probe, probe --browser and link: $(cat "$klib/fffctl.log")"
  echo "ok: fff-ops-priv user passes list, delete only for a member login, --by ben or lothsahn, with --members-only, admin only as 'admin ben --by ben', and add, probe (with --browser) and link (--by ben, never ben's or lothsahn's login); it refuses every other word"
  # ---- migrate-h4 (w8946): dry-run, status, help; apply and rollback (--join) asynchronously (--no-wait) for Ben only.
  for bad in 'migrate-h4' 'migrate-h4 run-request' 'migrate-h4 rehearse-rollback extra' 'migrate-h4 check-reports extra' 'migrate-h4 restore-reports' 'migrate-h4 restore-reports --by kyled' 'migrate-h4 check-files extra' 'migrate-h4 check-files --missing extra' 'migrate-h4 copy-files' 'migrate-h4 copy-files --by kyled' 'migrate-h4 undo-copy-files' 'migrate-h4 free-originals --apply' 'migrate-h4 free-originals --by lothsahn' 'migrate-h4 free-originals --apply --by lothsahn' 'migrate-h4 free-originals --apply --plan x --by lothsahn' 'migrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by kyled' 'migrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by ben' 'migrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn --batches 0' 'migrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn extra' 'migrate-h4 check-chats extra' 'migrate-h4 restore-chats' 'migrate-h4 restore-chats --by kyled' 'migrate-h4 undo-restore-chats' 'migrate-h4 status extra' 'migrate-h4 help extra' \
    'migrate-h4 apply' 'migrate-h4 apply --by lothsahn' 'migrate-h4 apply --port 80 --by ben' \
    'migrate-h4 apply --agy-owner other --by ben' 'migrate-h4 apply --backup-target -oProxyCommand=sh --by ben' \
    'migrate-h4 apply --computers beast --by ben' 'migrate-h4 apply --computers beast=2/1;id --by ben' \
    'migrate-h4 apply --backup-dir ../escape --by ben' 'migrate-h4 apply --public-url https://evil --by ben' \
    'migrate-h4 dry-run --measure-minutes 31' 'migrate-h4 dry-run --measure-minutes x' 'migrate-h4 dry-run --backup-dir ../x' \
    'migrate-h4 rollback' 'migrate-h4 rollback --by lothsahn' 'migrate-h4 rollback --restore-backup /tmp/x --by ben'; do
    clear_logs
    rc=0
    # shellcheck disable=SC2086 # the words are the arguments
    out=$(kpriv $bad) || rc=$?
    [ "$rc" -eq 2 ] || fail "priv: '$bad' was not refused (exit $rc): $out"
    [ -z "$(klogs)" ] || fail "priv: '$bad' reached fffctl: $(klogs)"
  done
  clear_logs
  kpriv migrate-h4 dry-run >/dev/null || fail "priv: migrate-h4 dry-run failed"
  kpriv migrate-h4 dry-run --port 7411 --agy-owner hub >/dev/null || fail "priv: migrate-h4 dry-run opts failed"
  kpriv migrate-h4 dry-run --backup-target m3 --backup-dir fff-h4-backups --measure-minutes 20 >/dev/null || fail "priv: migrate-h4 dry-run backup opts failed"
  kpriv migrate-h4 rehearse-rollback >/dev/null || fail "priv: migrate-h4 rehearse-rollback failed"
  kpriv migrate-h4 check-reports >/dev/null || fail "priv: migrate-h4 check-reports failed"
  kpriv migrate-h4 restore-reports --by lothsahn >/dev/null || fail "priv: migrate-h4 restore-reports failed"
  kpriv migrate-h4 check-files >/dev/null || fail "priv: migrate-h4 check-files failed"
  kpriv migrate-h4 check-files --missing >/dev/null || fail "priv: migrate-h4 check-files --missing failed"
  kpriv migrate-h4 copy-files --by lothsahn >/dev/null || fail "priv: migrate-h4 copy-files failed"
  kpriv migrate-h4 undo-copy-files --by ben >/dev/null || fail "priv: migrate-h4 undo-copy-files failed"
  kpriv migrate-h4 free-originals >/dev/null || fail "priv: migrate-h4 free-originals failed"
  ro=$tmp/fffroot/data/ops-readonly.json
  for word in '' '{"readOnly":true,"freePlans":["20261227T050000Z-abc123"]}' 'torn {' '{"readOnly":false}' '{"readOnly":false,"freePlans":["20261227T050000Z-abc124"]}' '{"readOnly":false,"freePlans":"20261227T050000Z-abc123"}'; do
    rm -f "$ro"; [ -z "$word" ] || printf '%s' "$word" >"$ro"
    if out=$(kpriv migrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn); then fail "priv: free-originals --apply ran with ops-readonly.json '$word'"; fi
    printf '%s' "$out" | matches 'has not asked this job for it.*whole on one line' || fail "priv: free-originals --apply with ops-readonly.json '$word' said: $out"
  done
  printf '{"readOnly":false,"freePlans":["20261227T050000Z-abc123"]}' >"$ro"
  kpriv migrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn --batches 2 >/dev/null || fail "priv: migrate-h4 free-originals --apply failed"
  kpriv migrate-h4 check-chats >/dev/null || fail "priv: migrate-h4 check-chats failed"
  kpriv migrate-h4 check-chats --missing >/dev/null || fail "priv: migrate-h4 check-chats --missing failed"
  kpriv migrate-h4 restore-chats --by lothsahn >/dev/null || fail "priv: migrate-h4 restore-chats failed"
  kpriv migrate-h4 undo-restore-chats --by ben >/dev/null || fail "priv: migrate-h4 undo-restore-chats failed"
  kpriv migrate-h4 status >/dev/null || fail "priv: migrate-h4 status failed"
  kpriv migrate-h4 apply --port 7411 --agy-owner hub --computers beast=12/6,lothlaptop=out --backup-target biscuit --backup-dir fff-h4-backups --by ben >/dev/null || fail "priv: migrate-h4 apply failed"
  kpriv migrate-h4 rollback --by ben >/dev/null || fail "priv: migrate-h4 rollback failed"
  [ "$(cat "$klib/fffctl.log")" = "$(printf 'migrate-h4 dry-run\nmigrate-h4 dry-run --port 7411 --agy-owner hub\nmigrate-h4 dry-run --backup-target m3 --backup-dir fff-h4-backups --measure-minutes 20\nmigrate-h4 rehearse-rollback\nmigrate-h4 check-reports\nmigrate-h4 restore-reports --by lothsahn\nmigrate-h4 check-files\nmigrate-h4 check-files --missing\nmigrate-h4 copy-files --by lothsahn\nmigrate-h4 undo-copy-files --by ben\nmigrate-h4 free-originals\nmigrate-h4 free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn --batches 2\nmigrate-h4 check-chats\nmigrate-h4 check-chats --missing\nmigrate-h4 restore-chats --by lothsahn\nmigrate-h4 undo-restore-chats --by ben\nmigrate-h4 status\nmigrate-h4 apply --no-wait --port 7411 --agy-owner hub --computers beast=12/6,lothlaptop=out --backup-target biscuit --backup-dir fff-h4-backups --by ben\nmigrate-h4 rollback --no-wait --by ben')" ] || fail "priv: migrate-h4 args: $(cat "$klib/fffctl.log")"
  # w11656: in a read-only diagnosis job, or with a file that cannot be read, no changing form runs, however it was wrapped; the
  # forms that only look do.
  for word in '{"readOnly":true,"machines":[],"freePlans":[]}' 'torn {' '{}' '{"readOnly":false}{"readOnly":true}'; do
    printf '%s' "$word" >"$ro"
    for bad in 'apply --by ben' 'rollback --by ben' 'restore-reports --by ben' 'copy-files --by lothsahn' 'undo-copy-files --by ben' 'restore-chats --by ben' 'undo-restore-chats --by lothsahn' \
      'free-originals --apply --plan 20261227T050000Z-abc123 --by lothsahn'; do
      clear_logs
      rc=0
      # shellcheck disable=SC2086 # the words are the arguments
      out=$(kpriv migrate-h4 $bad) || rc=$?
      { [ "$rc" -eq 2 ] && [ -z "$(klogs)" ]; } || fail "priv: migrate-h4 $bad ran with ops-readonly.json '$word' (exit $rc): $out"
      printf '%s' "$out" | matches 'read-only diagnosis job' || fail "priv: migrate-h4 $bad does not say why it refuses: $out"
    done
    for good in 'dry-run' 'status' 'rehearse-rollback' 'check-reports' 'check-files --missing' 'check-chats' 'free-originals'; do
      # shellcheck disable=SC2086 # the words are the arguments
      kpriv migrate-h4 $good >/dev/null || fail "priv: migrate-h4 $good was refused with ops-readonly.json '$word'"
    done
  done
  rm -f "$ro"
  echo "ok: fff-ops-priv refuses every changing migrate-h4 form in a read-only diagnosis job"
  echo "ok: fff-ops-priv migrate-h4 passes dry-run, status, apply --no-wait --by ben, and rollback --no-wait --by ben; refuses run-request and bad options"
fi
