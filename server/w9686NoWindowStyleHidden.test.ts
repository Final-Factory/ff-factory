import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runnerRestartScript } from '../machine/hostGuard.ts';
import { parseTerminalWindowCount } from '../machine/daemon.ts';
import * as win from './machineDeployWin.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'test') continue;
      walk(p, out);
    } else if (/\.(?:ts|js|ps1|cmd|bat)$/i.test(ent.name) && !ent.name.endsWith('.test.ts')) {
      out.push(p);
    }
  }
  return out;
}

const WINDOW_STYLE_HIDDEN = /(?:-WindowStyle\s+Hidden|['"]-WindowStyle['"]\s*,\s*['"]Hidden['"])/i;

/**
 * Lines explicitly allowed to mention `-WindowStyle Hidden`:
 * - comments (not a launch)
 * - `server/machineDeployWin.ts` `taskXml` where `<Command>conhost.exe</Command>` already wraps `--headless powershell.exe`
 * - `scripts/worker/elevate.ts` where `-Verb RunAs` requires ShellExecuteEx for one-time UAC elevation
 * - `server/supervisorWinRig.ts` (test harness helper)
 */
function isAllowed(rel: string, line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) return true;
  if (rel === 'server/supervisorWinRig.ts') return true;
  if (rel === 'server/machineDeployWin.ts' && trimmed.includes('<Arguments>--headless powershell.exe')) return true;
  if (rel === 'scripts/worker/elevate.ts' && trimmed.includes('-Verb RunAs')) return true;
  return false;
}

test('w9686: no production Windows launch path uses -WindowStyle Hidden without conhost --headless', () => {
  const files = ['machine', 'server', 'scripts'].flatMap((d) => walk(path.join(ROOT, d)));
  const hits: string[] = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (WINDOW_STYLE_HIDDEN.test(lines[i]) && !isAllowed(rel, lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }
  assert.deepEqual(
    hits,
    [],
    'Found -WindowStyle Hidden console launch(es); under Windows Terminal as default terminal this opens visible windows. Use conhost.exe --headless or -NoNewWindow (with redirected stdio) / windowsHide: true instead:\n' +
      hits.join('\n'),
  );
});

test('w9686: Windows daemon, runner fallback, proc relay, and ffuTestRunner avoid visible Windows Terminal windows', () => {
  const runner = runnerRestartScript('V:/ffw/ffu-runners/ffu-lothlaptop-1');
  assert.match(runner, /Start-Process -FilePath 'conhost\.exe' -ArgumentList \('--headless cmd\.exe \/c "' \+ \(Join-Path \$root 'run\.cmd'\) \+ '"'\)/);
  assert.doesNotMatch(runner, /-WindowStyle\s+Hidden/i);

  const sup = win.supervisorScript('C:\\nodejs\\node.exe', false);
  assert.match(sup, /-NoNewWindow -PassThru -RedirectStandardOutput/);
  assert.doesNotMatch(sup, /-WindowStyle\s+Hidden/i);

  const stop = win.controlScript('stop');
  assert.match(stop, /-NoNewWindow -PassThru -RedirectStandardOutput \(Join-Path \$logs 'quiet-release\.log'\)/);
  assert.doesNotMatch(stop, /-WindowStyle\s+Hidden/i);

  const procSrc = fs.readFileSync(path.join(ROOT, 'server', 'proc.ts'), 'utf8');
  assert.match(procSrc, /Start-Process conhost\.exe -ArgumentList \$q -PassThru/);
  assert.doesNotMatch(procSrc, /-WindowStyle\s+Hidden/i);

  const testRunnerSrc = fs.readFileSync(path.join(ROOT, 'machine', 'ffuTestRunner.ts'), 'utf8');
  assert.match(testRunnerSrc, /windowsHide:\s*true/);
  assert.doesNotMatch(testRunnerSrc, /windowsHide:\s*false/);

  const ghAppSrc = fs.readFileSync(path.join(ROOT, 'machine', 'ghApp.ts'), 'utf8');
  assert.doesNotMatch(ghAppSrc, /windowsHide:\s*false/);
  const ghClientSrc = fs.readFileSync(path.join(ROOT, 'machine', 'ghThrottleClient.ts'), 'utf8');
  assert.doesNotMatch(ghClientSrc, /windowsHide:\s*false/);
  assert.match(ghClientSrc, /spawn\(gh,\s*args,\s*\{[^}]*windowsHide:\s*true/, "w9813: the shim's gh runs through ghThrottleClient's spawnGh");

  const spawnThreadSrc = fs.readFileSync(path.join(ROOT, 'server', 'spawnThread.ts'), 'utf8');
  assert.match(spawnThreadSrc, /const opts = \{ windowsHide: true, \.\.\.m\.opts \}/);
  assert.match(spawnThreadSrc, /const opts = \{ windowsHide: true, \.\.\.execOpts \}/);

  const safeGitSrc = fs.readFileSync(path.join(ROOT, 'server', 'safeGit.ts'), 'utf8');
  assert.match(safeGitSrc, /execFileSync\(g\.cmd, g\.args, \{ windowsHide: true,/);
  assert.match(safeGitSrc, /spawnSync\(g\.cmd, g\.args, \{ windowsHide: true,/);
  assert.match(safeGitSrc, /spawn\(g\.cmd, g\.args, \{ windowsHide: true,/);
});

const WINDOWS_HIDE_FALSE = /windowsHide:\s*false\b/;
const GUI_WINDOWS_HIDE_FALSE_ALLOWLIST = new Set([
  'machine/playersLaunch.ts',
  'machine/steamStart.ts',
  'machine/timedRunner.ts',
  'machine/tray.ts',
  'machine/unity.ts',
  'server/proc.ts',
]);

test('w9686: no non-GUI production spawn passes windowsHide: false', () => {
  const files = ['machine', 'server', 'scripts'].flatMap((d) => walk(path.join(ROOT, d)));
  const hits: string[] = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    if (GUI_WINDOWS_HIDE_FALSE_ALLOWLIST.has(rel)) continue;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (WINDOWS_HIDE_FALSE.test(lines[i])) hits.push(`${rel}:${i + 1}: ${trimmed}`);
    }
  }
  assert.deepEqual(
    hits,
    [],
    'Found non-GUI production spawn(s) with windowsHide: false; use windowsHide: true so console-less workers never flash Windows Terminal windows:\n' +
      hits.join('\n'),
  );
});

test('w9686: parseTerminalWindowCount parses valid counts and rejects malformed output', () => {
  assert.equal(parseTerminalWindowCount('0'), 0);
  assert.equal(parseTerminalWindowCount(' 48\r\n'), 48);
  assert.equal(parseTerminalWindowCount('10000'), 10000);
  assert.equal(parseTerminalWindowCount('10001'), undefined);
  assert.equal(parseTerminalWindowCount('-1'), undefined);
  assert.equal(parseTerminalWindowCount(''), undefined);
  assert.equal(parseTerminalWindowCount('error: nope'), undefined);
});
