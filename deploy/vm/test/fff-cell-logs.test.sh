#!/usr/bin/env bash
# fffctl cell logs (deploy/vm/guest/fff-cell cmd_logs, w11542) with a fake journalctl, runuser and redactor and the real
# OOM filter: what reaches journalctl, what is refused, that every line passes the redactor with the cell's vault and then
# the hub's, and that a release without it prints nothing. The redactor itself needs node_modules, which this job has not:
# server/journalRedact.test.ts tests it. Needs GNU date, jq and node; no root.
set -euo pipefail
cd "$(dirname "$0")/../../.."
repo=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "$tmp/bin" "$tmp/cells/tree" "$tmp/root/app" "$tmp/root/config" "$tmp/root/projects/tree/config" "$tmp/root/projects/tree/data"
mkdir -p "$tmp/root/app/current/server"
cp server/cellOom.ts server/cellOomCli.ts "$tmp/root/app/current/server/"
echo '{"type": "module"}' >"$tmp/root/app/current/package.json"
# Each pass masks its own vault's value: the cell's is read from the copy beside the config it is given.
cat >"$tmp/root/app/current/server/redactLogsCli.ts" <<TS
import fs from 'node:fs';
import path from 'node:path';
const config = process.env.FFSB_CONFIG ?? '';
const key = process.env.FFF_VAULT_KEY_FILE ?? '';
fs.appendFileSync('$tmp/passes', \`\${key}\\n\`);
const hub = key === '$tmp/none';
const value = hub ? 'HUB-VALUE' : fs.readFileSync(path.join(JSON.parse(fs.readFileSync(config, 'utf8')).dataDir, 'vault.json'), 'utf8').trim();
process.stdout.write(fs.readFileSync(0, 'utf8').replaceAll(value, '[redacted]'));
TS
echo CELL-VALUE >"$tmp/root/projects/tree/data/vault.json"
echo '{"id": "tree", "port": 7411}' >"$tmp/cells/tree/cell.json"
echo '{"dataDir": "/nowhere"}' >"$tmp/root/projects/tree/config/config.json"
echo "FFF_ROOT=$tmp/root" >"$tmp/fff.conf"
cat >"$tmp/bin/journalctl" <<SH
#!/bin/sh
{ printf '[%s]' "\$@"; echo; } >>"$tmp/calls"
p='2026-12-25T22:45:01+00:00 fff kernel: '
cg=/system.slice/fff-cell@tree.service
case " \$* " in
  *_TRANSPORT=kernel*)
    echo "\${p}usb 1-1: PLANTED-kernel-line"
    echo "\${p}node invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0"
    echo "\${p}oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=x,mems_allowed=0,oom_memcg=\$cg,task_memcg=\$cg,task=node,pid=812,uid=990"
    echo "\${p}Memory cgroup out of memory: Killed process 812 (node) total-vm:2400000kB, anon-rss:1500000kB, file-rss:0kB, shmem-rss:0kB, UID:990 pgtables:9000kB oom_score_adj:0"
    ;;
  *) echo "2026-12-25T22:44:00+00:00 fff node[812]: the cell started with CELL-VALUE and HUB-VALUE" ;;
esac
SH
# runuser -u ACCOUNT -- env -i VAR=... CMD
printf '#!/bin/sh\nshift 3\nexec "$@"\n' >"$tmp/bin/runuser"
chmod +x "$tmp/bin/journalctl" "$tmp/bin/runuser"
ln -s "$(command -v node)" "$tmp/bin/node"
cell() { FFF_LIB=$repo/deploy/vm/guest FFF_CONF=$tmp/fff.conf FFF_CELLS_ETC=$tmp/cells FFF_VAULT_KEY=$tmp/none FFF_TEST_NOROOT=1 FFF_PATH_PREFIX=$tmp/bin PATH=$tmp/bin:$PATH bash deploy/vm/guest/fff-cell "$@" 2>&1; }

out=$(cell logs tree --since 2026-12-25T22:40Z --until '2026-12-25 23:10:30Z' -n 50) || fail "logs: $out"
grep -qF 'the cell started with [redacted] and [redacted]' <<<"$out" || fail "the journal line is missing or not redacted: $out"
[ "$(sort "$tmp/passes" | uniq -c | tr -s ' ')" = "$(printf ' 2 %s\n 2 %s' "$tmp/cells/tree/vault.key" "$tmp/none" | sort -k2)" ] || fail "redactor passes: $(cat "$tmp/passes")"
grep -qF 'cell tree: the kernel killed node (pid 812, uid 990): anon-rss 1500000 kB' <<<"$out" || fail "no kill: $out"
grep -qF PLANTED <<<"$out" && fail "another kernel line was printed: $out"
grep -qxF '[-u][fff-cell@tree.service][-n][50][--no-pager][-o][short-iso][--utc][--since][2026-12-25 22:40:00 UTC][--until][2026-12-25 23:10:30 UTC]' "$tmp/calls" || fail "journal call: $(cat "$tmp/calls")"
echo "ok: cell logs prints the redacted journal and the kills, and no other kernel line"

: >"$tmp/calls"
out=$(cell logs tree --oom --until 2026-12-25T23:10Z) || fail "--oom: $out"
grep -qF 'the cell started' <<<"$out" && fail "--oom printed the journal: $out"
[ "$(cat "$tmp/calls")" = '[_TRANSPORT=kernel][--no-pager][-o][short-iso][--utc][--since][2026-12-18 23:10:00 UTC][--until][2026-12-25 23:10:00 UTC]' ] || fail "--oom call: $(cat "$tmp/calls")"
echo "ok: --oom reads the kernel's lines alone, 7 days before --until"

: >"$tmp/calls"
refused() {
  local rc=0
  out=$(cell logs "$@") || rc=$?
  [ "$rc" -ne 0 ] || fail "'$*' was not refused: $out"
  [ ! -s "$tmp/calls" ] || fail "'$*' reached journalctl: $(cat "$tmp/calls")"
}
refused
refused nosuch
refused ../tree
refused 'tree*'
refused tree extra
refused tree -u fff-portal
refused tree --since yesterday
refused tree --since '2026-12-25T22:40Z --file=/etc/shadow'
refused tree --since 2026-13-45T22:40Z
refused tree --since
refused tree -n 0
refused tree -n 2001
refused tree -n all
echo "ok: an unknown cell and any other word never reach journalctl"

# cell files (w11564) hands the counting to server/cellFilesCli.ts, as the cell's account, and nothing else to it.
filesRefused() {
  local rc=0
  out=$(cell files "$@") || rc=$?
  [ "$rc" -ne 0 ] || fail "files '$*' was not refused: $out"
  ! grep -qF RAN <<<"$out" || fail "files '$*' reached the counting: $out"
}
filesRefused tree # a release without it
echo 'console.log("RAN", ...process.argv.slice(2));' >"$tmp/root/app/current/server/cellFilesCli.ts"
[ "$(cell files tree)" = "RAN $tmp/root/projects/tree" ] || fail "files: $(cell files tree)"
[ "$(cell files tree --deleted)" = "RAN $tmp/root/projects/tree --deleted" ] || fail "files --deleted: $(cell files tree --deleted)"
[ "$(cell files tree --find review/w1/a.png)" = "RAN $tmp/root/projects/tree --find review/w1/a.png" ] || fail "files --find: $(cell files tree --find review/w1/a.png)"
filesRefused
filesRefused nosuch
filesRefused ../tree
filesRefused tree extra
filesRefused tree --find
filesRefused tree --find data/vault.json
filesRefused tree --find review/../data/vault.json
filesRefused tree --deleted extra
echo '' >"$tmp/root/app/current/server/cellFilesCli.ts"
filesRefused tree # it ran and said nothing: never a silent success
grep -qF 'printed nothing' <<<"$out" || fail "files: no reason for an empty answer: $out"
echo 'process.exit(3);' >"$tmp/root/app/current/server/cellFilesCli.ts"
filesRefused tree
echo "ok: cell files takes a known cell, --deleted or one name under a known folder"

rm "$tmp/root/app/current/server/redactLogsCli.ts"
refused tree
grep -qF 'nothing is printed' <<<"$out" || fail "no reason without the redactor: $out"
echo "ok: a release without the redactor prints nothing"
