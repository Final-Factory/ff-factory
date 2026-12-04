// w8274: the game ports' firewall on Linux and macOS (gamePorts.ts, gamePortsStep.sh). The pure parts everywhere; the step
// itself run for real as root only on a throwaway CI runner (FF_GAMEPORTS_ROOT_TEST=1, .github/workflows/game-ports.yml),
// never on a worker: lothsahn's lockout rule (nobody edits a firewall by hand; the prototype goes through the installer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  GAME_PORTS_NONE,
  GAME_PORTS_OK,
  GAME_PORTS_STEP_SRC,
  LINUX_DROP_RE,
  LINUX_GAME_PORTS_DIR,
  LINUX_GAME_PORTS_TIMER,
  LINUX_GAME_PORTS_UNIT,
  MAC_DROP_RULE,
  MAC_GAME_PORTS_ANCHOR,
  MAC_GAME_PORTS_DIR,
  MAC_GAME_PORTS_PLIST,
  TAILNET,
  gamePortsFlag,
  gamePortsState,
  gamePortsStep,
  gamePortsStepArgs,
  parseGamePortsStatus,
  gamePortsRemover,
  readGamePorts,
  runGamePortsStep,
} from './gamePorts.ts';
import { gamePortsLine } from '../../machine/helperBaseline.ts';

const SCRIPT = fs.readFileSync(GAME_PORTS_STEP_SRC, 'utf8');
/** The step's text without its comments: what runs. */
const CODE = SCRIPT.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const heredoc = (name: string) => {
  const m = new RegExp(`^${name}\\(\\) \\{\\n  cat <<'EOF'\\n([\\s\\S]*?)\\nEOF\\n\\}`, 'm').exec(SCRIPT);
  assert.ok(m, `${name} in the step`);
  return m[1]!;
};

test('w8274: the step holds the rules gamePorts.ts reads back, and the tailnet both ways', () => {
  const pf = heredoc('rules_mac');
  assert.ok(pf.split('\n').includes(MAC_DROP_RULE), 'the pf drop rule as pfctl -sr prints it');
  assert.ok(pf.includes(`table <ffw_tailnet> const { ${TAILNET.join(', ')} }`));
  const nft = heredoc('rules_linux');
  for (const a of TAILNET) assert.ok(nft.includes(`${a.includes(':') ? 'ip6' : 'ip'} saddr ${a} accept`), a);
  assert.match(nft, /^\s*udp dport 7777-9999 counter drop$/m);
  assert.ok(LINUX_DROP_RE.test('    udp dport 7777-9999 counter packets 12 bytes 340 drop'));
  // The step reads back exactly the rule gamePorts.ts checks.
  assert.ok(SCRIPT.includes(`[ "$got" = '${MAC_DROP_RULE}' ]`));
  // The paths here and in the step are the same.
  for (const p of [MAC_GAME_PORTS_DIR, LINUX_GAME_PORTS_DIR, LINUX_GAME_PORTS_UNIT, LINUX_GAME_PORTS_TIMER]) assert.ok(SCRIPT.includes(p), p);
  assert.ok(SCRIPT.includes(`ANCHOR=${MAC_GAME_PORTS_ANCHOR}`));
  assert.ok(MAC_GAME_PORTS_PLIST.endsWith('com.finalfactory.gameports.plist') && SCRIPT.includes('LABEL=com.finalfactory.gameports'));
});

test('w8274 lockout rule: the step touches nothing outside its own anchor or table, drops only UDP 7777-9999, and never names ssh', () => {
  // Every pfctl call names our anchor, or only reads pf's state, enables it (-E) or releases our own reference (-X token).
  for (const l of CODE.split('\n').filter((x) => /\bpfctl\b/.test(x) && !/command -v pfctl/.test(x))) {
    const ok = /-a "\$ANCHOR"/.test(l) || /-a com\.apple\/ffw\.gameports /.test(l) || /pfctl -s info/.test(l) || /pfctl -E/.test(l) || /pfctl -q -X "\$tok"/.test(l) || /pfctl -sr 2>\/dev\/null \| grep -q '\^anchor "com\.apple\/\\\*"'/.test(l);
    assert.ok(ok, `pfctl outside the anchor: ${l.trim()}`);
  }
  assert.doesNotMatch(CODE.replace(/a changed \/etc\/pf\.conf/g, ''), /pf\.conf/, 'never loads or edits /etc/pf.conf');
  // pf's flushes name our anchor and only its rules and tables (never -F all, which may reach pf's global state).
  assert.doesNotMatch(CODE, /-F all|-F state|-F Sources|-F info/);
  assert.deepEqual(CODE.split('\n').filter((l) => /pfctl[^\n]* -F /.test(l)).map((l) => /-F (\w+)/.exec(l)![1]), ['rules', 'Tables']);
  // Every nft call names our table or our rules file (whose only delete is our table).
  for (const l of CODE.split('\n').filter((x) => /\bnft\b/.test(x) && !/command -v nft|nftables/.test(x))) {
    assert.ok(/inet \$TABLE|inet ffw_gameports|"\$DIR\/rules\.nft"|put rules\.nft/.test(l), `nft outside the table: ${l.trim()}`);
  }
  assert.doesNotMatch(CODE, /flush ruleset|\bufw\b|iptables|firewall-cmd|socketfilterfw/);
  const nft = heredoc('rules_linux');
  assert.deepEqual(nft.split('\n').filter((l) => /^\s*(delete|flush)\b/.test(l)).map((l) => l.trim()), ['delete table inet ffw_gameports']);
  // The only rules that drop or block are UDP to 7777-9999.
  assert.deepEqual(nft.split('\n').filter((l) => /\b(drop|reject)\b/.test(l)).map((l) => l.trim()), ['udp dport 7777-9999 counter drop']);
  assert.deepEqual(heredoc('rules_mac').split('\n').filter((l) => /^(block|pass)\b/.test(l)), [MAC_DROP_RULE]);
  assert.match(nft, /policy accept;/);
  // Never ssh: no port 22, no sshd, no Remote Login.
  assert.doesNotMatch(CODE, /\b22\b|sshd|ssh\b|systemsetup|Remote Login/);
  // It runs only as root, checks the rules before loading them, and takes them out when they do not read back.
  assert.match(CODE, /\[ "\$\(id -u\)" = 0 \] \|\| die/);
  assert.match(CODE, /pfctl -q -n -a "\$ANCHOR" -f "\$DIR\/rules\.pf"[^\n]*\|\| fail /);
  assert.match(CODE, /nft -c -f "\$DIR\/rules\.nft"[^\n]*\|\| fail /);
  assert.match(CODE, /readback_ok \|\| fail /);
  // Once begun, every failure takes everything out (fail), never leaves rules or a loader behind (a bare die).
  const begun = CODE.slice(CODE.indexOf('  printf \'%s\\n\' "$sha" | put version'));
  assert.ok(begun.length > 100);
  assert.doesNotMatch(begun.slice(0, begun.indexOf('\nremove)')), /\|\| die\b/);
});

test('w8274: the step passes shellcheck where it is installed (CI has it)', (t) => {
  const r = spawnSync('shellcheck', ['-s', 'sh', GAME_PORTS_STEP_SRC], { encoding: 'utf8' });
  if (r.error) return t.skip('no shellcheck here');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('w8274: pf parses the anchor rules (macOS, unelevated pfctl -n)', (t) => {
  if (process.platform !== 'darwin') return t.skip('macOS only');
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'gp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'rules.pf'), heredoc('rules_mac') + '\n');
  const r = spawnSync('/sbin/pfctl', ['-n', '-v', '-a', MAC_GAME_PORTS_ANCHOR, '-f', path.join(dir, 'rules.pf')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.split('\n').includes(MAC_DROP_RULE), r.stdout);
});

test("w8274: sudo's arguments carry the step's text and its SHA-256, nothing the account chose", () => {
  const step = gamePortsStep();
  assert.match(step.sha, /^[0-9a-f]{64}$/);
  assert.deepEqual(gamePortsStepArgs('add', step), ['--', '/bin/sh', '-c', step.script, 'ffw-game-ports', 'add', step.sha]);
  assert.deepEqual(gamePortsStepArgs('remove', step), ['--', '/bin/sh', '-c', step.script, 'ffw-game-ports', 'remove']);
});

test('w8274: the state and the flag read the loader status unelevated', () => {
  const sha = 'a'.repeat(64);
  const now = Date.parse('2026-12-04T12:00:00Z');
  const macStatus = `at 2026-12-04T11:30:00Z\nload ok\npf Enabled\nmain-anchor yes\nrules:\n${MAC_DROP_RULE}\ntables:\nffw_tailnet\n`;
  const linStatus = 'at 2026-12-04T11:30:00Z\nload ok\nrules:\ntable inet ffw_gameports {\n\tchain input {\n\t\tudp dport 7777-9999 counter packets 3 bytes 99 drop\n\t}\n}\n';
  const files = (dir: string, status: string, version = sha): Record<string, string> => ({ [`${dir}/version`]: `${version}\n`, [`${dir}/status`]: status });
  const at = (platform: NodeJS.Platform, f: Record<string, string>, present: string[]) => readGamePorts(platform, (p) => f[p], (p) => present.includes(p) || p in f, now, sha);
  const mac = [MAC_GAME_PORTS_PLIST];
  const lin = [LINUX_GAME_PORTS_UNIT, LINUX_GAME_PORTS_TIMER];
  assert.equal(at('darwin', files(MAC_GAME_PORTS_DIR, macStatus), mac), GAME_PORTS_OK);
  assert.equal(at('linux', files(LINUX_GAME_PORTS_DIR, linStatus), lin), GAME_PORTS_OK);
  assert.equal(at('darwin', {}, []), GAME_PORTS_NONE, 'never put in');
  assert.equal(at('win32', {}, []), undefined, 'Windows: firewall.ps1 is read instead');
  // pf off, a failed load, an old status, the rule gone: each said.
  assert.equal(at('darwin', files(MAC_GAME_PORTS_DIR, macStatus.replace('pf Enabled', 'pf Disabled')), mac), 'not loaded (pf Disabled)');
  assert.equal(at('linux', files(LINUX_GAME_PORTS_DIR, linStatus.replace('load ok', 'load check-failed')), lin), 'not loaded (load check-failed)');
  assert.equal(at('linux', files(LINUX_GAME_PORTS_DIR, linStatus.replace('11:30', '06:00')), lin), 'not loaded (last loaded 2026-12-04T06:00:00Z)');
  assert.equal(at('darwin', files(MAC_GAME_PORTS_DIR, macStatus.replace(MAC_DROP_RULE, '')), mac), 'not loaded (drop rule missing)');
  // A customised pf.conf without Apple's anchor: ours would never be evaluated.
  assert.equal(at('darwin', files(MAC_GAME_PORTS_DIR, macStatus.replace('main-anchor yes', 'main-anchor no')), mac), 'not loaded (pf\'s main ruleset has no anchor "com.apple/*")');
  assert.equal(at('linux', { [`${LINUX_GAME_PORTS_DIR}/version`]: sha }, lin), 'unread (no status)');
  // Another version, or the timer gone: stale (the next install or update at a terminal replaces it).
  assert.equal(gamePortsState('linux', sha, (p) => files(LINUX_GAME_PORTS_DIR, linStatus, 'b'.repeat(64))[p], () => true), 'stale');
  assert.equal(gamePortsState('linux', sha, (p) => files(LINUX_GAME_PORTS_DIR, linStatus)[p], (p) => p === LINUX_GAME_PORTS_UNIT), 'stale');
  assert.match(at('darwin', files(MAC_GAME_PORTS_DIR, macStatus, 'b'.repeat(64)), mac)!, /^ok \(tailnet only\); stale step/);
  assert.deepEqual(parseGamePortsStatus('garbage'), { rules: '' });
  assert.equal(gamePortsFlag('linux', 'current', parseGamePortsStatus('garbage'), now), 'not loaded (load unread, drop rule missing, last loaded never)');
});

test("w8274: list_machines' line for the game ports", () => {
  assert.equal(gamePortsLine('darwin', GAME_PORTS_OK), 'game ports UDP 7777-9999 tailnet only (w8274, pf anchor com.apple/ffw.gameports)');
  assert.match(gamePortsLine('linux', GAME_PORTS_NONE)!, /open to every network/);
  assert.equal(gamePortsLine('linux', 'not loaded (pf Disabled)'), 'game ports (w8274, nftables table inet ffw_gameports): not loaded (pf Disabled)');
  assert.equal(gamePortsLine('linux', undefined), undefined);
});

// The step for real, as root, on a throwaway CI runner only (its sudo asks no password; the machine is discarded after).
const ROOT_TEST = process.env.FF_GAMEPORTS_ROOT_TEST === '1' && (process.platform === 'darwin' || process.platform === 'linux');
const sudo = (cmd: string[]) => spawnSync('/usr/bin/sudo', ['-n', ...cmd], { encoding: 'utf8' });

test('w8274: as root the step loads the rules, reads them back, reruns with no duplicates, and removes them', { skip: !ROOT_TEST && 'FF_GAMEPORTS_ROOT_TEST=1 on a CI runner only' }, async () => {
  const mac = process.platform === 'darwin';
  const count = () => (mac ? sudo(['/sbin/pfctl', '-a', MAC_GAME_PORTS_ANCHOR, '-sr']).stdout.split('\n').filter((l) => l.trim()).length : sudo(['nft', 'list', 'tables']).stdout.split('\n').filter((l) => l.trim() === 'table inet ffw_gameports').length);
  // nft -s: without counters, which other tables' live traffic moves (review w8279).
  const before = mac ? sudo(['/sbin/pfctl', '-sr']).stdout : sudo(['nft', '-s', 'list', 'ruleset']).stdout;
  assert.equal(await runGamePortsStep('add', { sudoFlags: ['-n'] }), 0);
  assert.equal(readGamePorts(), GAME_PORTS_OK, 'read back unelevated');
  assert.equal(count(), 1);
  assert.equal(await runGamePortsStep('add', { sudoFlags: ['-n'] }), 0, 'a rerun');
  assert.equal(count(), 1, 'one rule or table after a rerun, no duplicates');
  assert.equal(readGamePorts(), GAME_PORTS_OK);
  if (mac) {
    assert.match(sudo(['/sbin/pfctl', '-s', 'info']).stdout, /^Status: Enabled/m);
    // The main ruleset reaches our anchor through Apple's `anchor "com.apple/*"`, and pf lists ours under com.apple.
    assert.match(sudo(['/sbin/pfctl', '-sr']).stdout, /^anchor "com\.apple\/\*" all$/m);
    assert.match(sudo(['/sbin/pfctl', '-a', 'com.apple', '-s', 'Anchors']).stdout, /^\s*com\.apple\/ffw\.gameports$/m);
    assert.equal(sudo(['/bin/launchctl', 'print', 'system/com.finalfactory.gameports']).status, 0, 'the LaunchDaemon is loaded');
    // Nothing of the main ruleset changed.
    assert.equal(sudo(['/sbin/pfctl', '-sr']).stdout, before);
  } else {
    assert.equal(sudo(['systemctl', 'is-enabled', 'ffw-gameports.timer']).stdout.trim(), 'enabled');
    // A LAN peer's UDP to 7777 and 9999 is dropped; the tailnet's passes; UDP 7776 and TCP 7777 from the LAN are untouched.
    const r = sudo(['/bin/bash', path.join(import.meta.dirname, 'test', 'gamePortsNetns.sh')]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), ['tcp lan7777', 'udp lan7776', 'udp tail7777'], r.stdout);
    // Every other table is as it was.
    const others = (s: string) => s.split(/\n(?=table )/).filter((t) => !t.startsWith('table inet ffw_gameports')).join('\n').trim();
    assert.equal(others(sudo(['nft', '-s', 'list', 'ruleset']).stdout), others(before));
  }
  // The uninstall's own remover (said when it has no terminal) is root's file beside the rules.
  assert.ok(fs.existsSync(gamePortsRemover()!), 'remove.sh is there');
  assert.equal(await runGamePortsStep('remove', { sudoFlags: ['-n'] }), 0);
  assert.equal(readGamePorts(), GAME_PORTS_NONE);
  assert.equal(count(), 0, 'nothing left');
  for (const f of mac ? [MAC_GAME_PORTS_DIR, MAC_GAME_PORTS_PLIST] : [LINUX_GAME_PORTS_DIR, LINUX_GAME_PORTS_UNIT, LINUX_GAME_PORTS_TIMER]) assert.equal(fs.existsSync(f), false, f);
});

test('w8274: the daemon\'s code (git archive of server, shared and machine) imports nothing from scripts/', () => {
  // PR #1983's first worker-update run: helperBaseline.ts imported ../scripts/worker/gamePorts.ts, which the daemon's
  // app folder does not hold, and no test daemon started on any OS. The read side lives in machine/gamePorts.ts.
  const repo = path.join(import.meta.dirname, '..', '..');
  const bad: string[] = [];
  for (const dir of ['server', 'shared', 'machine']) {
    for (const f of fs.readdirSync(path.join(repo, dir), { recursive: true }) as string[]) {
      if (!/\.(ts|js|mjs)$/.test(f) || /\.test\.ts$/.test(f) || f.split(path.sep).includes('node_modules')) continue;
      const text = fs.readFileSync(path.join(repo, dir, f), 'utf8');
      if (/(from|import\()\s*['"](\.\.\/)+scripts\//.test(text)) bad.push(`${dir}/${f}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('w8274: the daemon\'s read (no step script) counts any recorded step as current; the installer\'s says stale', async () => {
  const m = await import('../../machine/gamePorts.ts');
  const files: Record<string, string> = { [`${m.LINUX_GAME_PORTS_DIR}/version`]: 'old\n' };
  const read = (p: string) => files[p];
  const exists = (p: string) => p in files || p === m.LINUX_GAME_PORTS_UNIT || p === m.LINUX_GAME_PORTS_TIMER;
  assert.equal(m.gamePortsState('linux', undefined, read, exists), 'current');
  assert.equal(gamePortsState('linux', 'new', read, exists), 'stale');
});
