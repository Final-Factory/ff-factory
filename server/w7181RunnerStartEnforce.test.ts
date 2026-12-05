// w7181: each ffu runner's logon entry pointed at the standard start file (machine/runnerStart.ts, enforce).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietRunner, type PlacedRunner } from '../machine/runnerPlace.ts';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { swapRoot } from '../machine/runnerMove.ts';
import { plistRunner } from '../machine/runnerEnv.ts';
import { runnerRootOf } from '../machine/runnerUnits.ts';
import { execItems, pointedRoot } from '../machine/runnerPointer.ts';
import { RunnerStart, classifyStart, pointEntry, pointerText, runnerStartMode, winStartsOnly, type RunnerStartDeps, type StartEntry, type StartIo } from '../machine/runnerStart.ts';

const WFILE = 'F:\\ffw\\runner-start\\start-runner.cmd';
const SH = '/home/b/ffw/runner-start/start-runner.sh';

test('pointerText (Windows): starts itself again headless, that copy waits for the start file, then calls it', () => {
  const t = pointerText('win32', WFILE, 'F:\\ffw\\ffu-runners\\ffu-beast-2');
  assert.ok(t.endsWith('\r\n') && !/[^\r]\n/.test(t), 'CRLF lines');
  const lines = t.split('\r\n');
  assert.equal(lines[0], '@echo off');
  assert.ok(lines.includes('if not "%~1"=="ffw-wait" ('));
  assert.ok(lines.includes('  start "" /min conhost.exe --headless cmd.exe /c call "%~f0" ffw-wait'));
  assert.ok(lines.includes(`if exist "${WFILE}" goto go`));
  assert.ok(lines.includes('if %tries% geq 120 exit /b 3'), 'up to 10 minutes: 120 tries of 5 s');
  assert.ok(lines.includes('ping -n 6 127.0.0.1 >nul'));
  assert.equal(lines.at(-2), `call "${WFILE}" "F:\\ffw\\ffu-runners\\ffu-beast-2"`);
});

test('pointerText (POSIX): Linux an ExecStart value with each path quoted, macOS ProgramArguments', () => {
  assert.equal(pointerText('linux', SH, '/home/b/ffw/ffu-runners/a b'), `"${SH}" "/home/b/ffw/ffu-runners/a b" run.sh`);
  assert.equal(pointerText('darwin', SH, '/Users/b/r'), `${SH}\n/Users/b/r\nrunsvc.sh`);
  assert.deepEqual(execItems(`"${SH}" "/a b/c" run.sh`), [SH, '/a b/c', 'run.sh']);
  assert.deepEqual(execItems("x 'y z'"), ['x', 'y z']);
  assert.equal(pointedRoot([SH, '/r', 'run.sh'], 'run.sh'), '/r');
  assert.equal(pointedRoot([SH, '/r'], 'run.sh'), '/r');
  assert.equal(pointedRoot([SH, '/r', 'runsvc.sh'], 'run.sh'), undefined);
  assert.equal(pointedRoot(['/x/start-runner.sh', '/r'], 'run.sh'), undefined, 'only a start file in runner-start');
  assert.equal(pointedRoot([SH, 'r'], 'run.sh'), undefined);
});

test('pointEntry (Windows): the whole .cmd becomes the pointer; a folder cmd cannot quote is left alone', () => {
  const root = 'C:\\Users\\rydin\\ffu-runner';
  const direct = `@start "" /d "${root}" conhost.exe --headless cmd.exe /c "${root}\\run.cmd"\r\n`;
  assert.deepEqual(pointEntry('win32', direct, WFILE, root), { next: pointerText('win32', WFILE, root) });
  const want = pointerText('win32', WFILE, root);
  assert.deepEqual(pointEntry('win32', want, WFILE, root), { next: want }, 'the pointer is left as it is');
  for (const bad of ['C:\\a&b\\r', 'C:\\a(1)\\r', 'C:\\a%x%\\r', 'C:\\a!b\\r', 'C:\\a"b\\r']) assert.ok('cannot' in pointEntry('win32', direct, WFILE, bad), bad);
});

test('pointEntry (Linux): only the ExecStart line, its prefix kept; anything but run.sh alone is left alone', () => {
  const unit = (exec: string) => `[Unit]\nDescription=r\n\n[Service]\nExecStart=${exec}\nWorkingDirectory=/r\nRestart=always\n`;
  const want = unit(`"${SH}" "/r" run.sh`);
  assert.deepEqual(pointEntry('linux', unit('/r/run.sh'), SH, '/r'), { next: want });
  assert.deepEqual(pointEntry('linux', unit('-/r/run.sh'), SH, '/r'), { next: unit(`-"${SH}" "/r" run.sh`) });
  assert.deepEqual(pointEntry('linux', want, SH, '/r'), { next: want });
  // w7115's unquoted wording: pointed again in the quoted one
  assert.deepEqual(pointEntry('linux', unit(`${SH} /r run.sh`), SH, '/r'), { next: want });
  // CRLF unit: its line ending kept
  assert.deepEqual(pointEntry('linux', 'ExecStart=/r/run.sh\r\n', SH, '/r'), { next: `ExecStart="${SH}" "/r" run.sh\r\n` });
  assert.ok('cannot' in pointEntry('linux', unit('/r/run.sh --once'), SH, '/r'));
  assert.ok('cannot' in pointEntry('linux', unit('/other/run.sh'), SH, '/r'));
  assert.ok('cannot' in pointEntry('linux', `${unit('/r/run.sh')}ExecStart=/r/run.sh\n`, SH, '/r'));
  assert.ok('cannot' in pointEntry('linux', '[Service]\n', SH, '/r'));
  assert.equal(classifyStart('linux', { file: '/u', text: want }, SH, '/r'), 'standard');
});

test('pointEntry (macOS): only ProgramArguments, as svc.sh writes the plist', () => {
  const plist = (args: string[]) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n  <dict>\n    <key>Label</key>\n    <string>actions.runner.x</string>\n    <key>ProgramArguments</key>\n    <array>${args.map((a) => `\n      <string>${a}</string>`).join('')}\n    </array>\n    <key>RunAtLoad</key>\n    <true/>\n  </dict>\n</plist>\n`;
  const want = plist([SH, '/Users/b/r', 'runsvc.sh']);
  assert.deepEqual(pointEntry('darwin', plist(['/Users/b/r/runsvc.sh']), SH, '/Users/b/r'), { next: want });
  assert.deepEqual(pointEntry('darwin', want, SH, '/Users/b/r'), { next: want });
  assert.ok('cannot' in pointEntry('darwin', plist(['/Users/b/r/run.sh']), SH, '/Users/b/r'));
  assert.ok('cannot' in pointEntry('darwin', 'bplist00...', SH, '/Users/b/r'));
});

test('a pointed entry is still found as its runner: Linux unit, macOS plist, and a move swaps it whole', () => {
  const has = (p: string) => p === '/r/.runner' || p === '/a b/.runner';
  assert.equal(runnerRootOf(`ExecStart="${SH}" "/r" run.sh\n`, has), '/r');
  assert.equal(runnerRootOf(`ExecStart=-"${SH}" "/a b" run.sh\n`, has), '/a b');
  assert.equal(runnerRootOf(`ExecStart=${SH} /r run.sh\n`, has), '/r');
  assert.equal(runnerRootOf(`ExecStart=/r/run.sh\n`, has), '/r', 'the direct form still');
  assert.equal(runnerRootOf(`ExecStart="${SH}" "/other" run.sh\n`, has), undefined);
  assert.deepEqual(plistRunner({ Label: 'L', ProgramArguments: [SH, '/r', 'runsvc.sh'] }, '/p.plist', has), { name: 'L', root: '/r', plist: '/p.plist' });
  assert.equal(plistRunner({ Label: 'L', ProgramArguments: [SH, '/r', 'run.sh'] }, '/p.plist', has), undefined);
  // runnerMove.ts's swap after a move points the pointer at the new folder, word for word the new folder's pointer
  const from = 'C:\\Users\\rydin\\ffu-runner';
  const to = 'F:\\ffw\\ffu-runners\\ffu-runner';
  assert.equal(swapRoot(pointerText('win32', WFILE, from), from, to, 'win32'), pointerText('win32', WFILE, to));
  assert.equal(swapRoot(pointerText('linux', SH, '/old/r'), '/old/r', '/h/ffu-runners/r', 'linux'), pointerText('linux', SH, '/h/ffu-runners/r'));
});

/** The random part of a writeOver temp (24 hex), said as <r> so the calls read the same every run. */
const said = (s: string) => s.replace(/\.[0-9a-f]{24}\.tmp/g, '.<r>.tmp');

function fakeIo(files: Record<string, string>) {
  const calls: string[] = [];
  const io: StartIo = {
    read: (p) => files[p],
    write: (p, t) => {
      calls.push(said(`write ${p}`));
      files[p] = t;
    },
    mkdir: (p) => void calls.push(`mkdir ${p}`),
    rename: (a, b) => {
      calls.push(said(`rename ${a} ${b}`));
      files[b] = files[a]!;
      delete files[a];
    },
    chmod: (p) => void calls.push(said(`chmod ${p}`)),
    executable: () => true,
  };
  return { io, files, calls };
}

const BEAST_R: PlacedRunner = { name: 'ffu-runner', root: 'C:\\Users\\rydin\\ffu-runner' };
const ENTRY = 'C:\\Users\\rydin\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\ffu-runner.cmd';
const DIRECT = `@start "" /d "${BEAST_R.root}" conhost.exe --headless cmd.exe /c "${BEAST_R.root}\\run.cmd"\r\n`;
const KEEP = 'F:\\ffw\\tmp\\runner-start';

function make(o: Partial<RunnerStartDeps> & { startIdle?: boolean; files?: Record<string, string> } = {}) {
  const { startIdle, files: given, ...over } = o;
  const lines: string[] = [];
  const files = given ?? { [ENTRY]: DIRECT };
  const f = fakeIo(files);
  const state = { idle: startIdle ?? true, idleAsked: 0 };
  const rs = new RunnerStart({
    platform: 'win32',
    host: () => 'F:\\ffw',
    owned: () => true,
    runners: async () => [BEAST_R],
    entry: async (): Promise<StartEntry> => (files[ENTRY] === undefined ? undefined : { file: ENTRY, text: files[ENTRY] }),
    idle: async () => {
      state.idleAsked++;
      return state.idle;
    },
    keepDir: KEEP,
    io: f.io,
    log: (l) => void lines.push(l),
    mode: () => 'enforce',
    ...over,
  });
  return { rs, lines, f, state };
}

test('RunnerStart (enforce): a busy runner is pointed once idle; the original kept once; then standard', async () => {
  const t = make({ startIdle: false });
  await t.rs.tick();
  await t.rs.tick();
  assert.equal(t.f.files[ENTRY], DIRECT, 'nothing changed while busy');
  assert.deepEqual(t.lines.slice(1), [`runner start: ffu-runner (${BEAST_R.root}): its logon entry ${ENTRY} runs it directly, not through ${WFILE}; pointed at the standard file once its listener runs idle, never mid-job (w7181)`]);

  t.state.idle = true;
  t.f.calls.length = 0;
  await t.rs.tick();
  assert.equal(t.f.files[ENTRY], pointerText('win32', WFILE, BEAST_R.root));
  assert.equal(t.f.files[`${KEEP}\\ffu-runner.cmd.orig`], DIRECT);
  assert.deepEqual(t.f.calls, [`mkdir ${KEEP}`, `write ${KEEP}\\ffu-runner.cmd.orig.<r>.tmp`, `rename ${KEEP}\\ffu-runner.cmd.orig.<r>.tmp ${KEEP}\\ffu-runner.cmd.orig`, `write ${ENTRY}.<r>.tmp`, `rename ${ENTRY}.<r>.tmp ${ENTRY}`]);
  assert.deepEqual(t.lines.slice(2), [
    `runner start: ffu-runner (${BEAST_R.root}): pointed its logon entry ${ENTRY} at ${WFILE}, the original kept in ${KEEP}\\ffu-runner.cmd.orig; it takes effect at the next logon, nothing was restarted (w7181)`,
    `runner start: ffu-runner (${BEAST_R.root}): starts through the standard file (w7115)`,
  ]);

  // a later look: nothing written, nothing said, idleness not asked
  const asked = t.state.idleAsked;
  t.f.calls.length = 0;
  const n = t.lines.length;
  await t.rs.tick();
  assert.deepEqual(t.f.calls, []);
  assert.equal(t.lines.length, n);
  assert.equal(t.state.idleAsked, asked);

  // edited back to a direct start: pointed again, the first original kept as it was
  t.f.files[ENTRY] = DIRECT.replace('@start', '@START');
  await t.rs.tick();
  assert.equal(t.f.files[ENTRY], pointerText('win32', WFILE, BEAST_R.root));
  assert.equal(t.f.files[`${KEEP}\\ffu-runner.cmd.orig`], DIRECT);
});

test('RunnerStart (enforce): no start file, no worker root, or a folder it cannot quote: nothing pointed', async () => {
  const noFile = make();
  noFile.f.io.write = (p, t) => {
    if (p.includes('runner-start\\start-runner')) throw new Error('EPERM');
    noFile.f.files[p] = t;
  };
  await noFile.rs.tick();
  assert.equal(noFile.f.files[ENTRY], DIRECT);
  assert.ok(noFile.lines.some((l) => l.endsWith('pointed at the standard file once it is written (w7181)')));

  const noKeep = make({ keepDir: undefined });
  await noKeep.rs.tick();
  assert.equal(noKeep.f.files[ENTRY], DIRECT);
  assert.ok(noKeep.lines.some((l) => l.includes('(w7181, no worker root: nothing changed)')));

  const amp: PlacedRunner = { name: 'ffu-x', root: 'C:\\a&b\\ffu-x' };
  const ampFile = 'C:\\S\\ffu-x.cmd';
  const files: Record<string, string> = { [ampFile]: `@start "" /d "${amp.root}" cmd /c "${amp.root}\\run.cmd"` };
  const t = make({ files, runners: async () => [amp], entry: async () => ({ file: ampFile, text: files[ampFile] }) });
  await t.rs.tick();
  assert.equal(files[ampFile], `@start "" /d "${amp.root}" cmd /c "${amp.root}\\run.cmd"`);
  assert.ok(t.lines.some((l) => l.includes('is left as it is: a path has characters a logon entry cannot quote')));
});

test('RunnerStart (enforce, Linux): the unit rewritten, then one daemon-reload; a failed reload is said and tried again', async () => {
  const unitFile = '/home/b/.config/systemd/user/ffu-biscuit.service';
  const r: PlacedRunner = { name: 'ffu-biscuit', root: '/home/b/ffw/ffu-runners/ffu-biscuit', unitFile };
  const direct = `[Service]\nExecStart=${r.root}/run.sh\nRestart=always\n`;
  const files: Record<string, string> = { [unitFile]: direct };
  let reloads = 0;
  let fail = true;
  const t = make({
    platform: 'linux',
    host: () => '/home/b/ffw',
    files,
    runners: async () => [r],
    entry: async () => ({ file: unitFile, text: files[unitFile] }),
    keepDir: '/home/b/ffw/tmp/runner-start',
    reload: async () => {
      reloads++;
      if (fail) throw new Error('systemctl --user daemon-reload: no bus');
    },
  });
  await t.rs.tick();
  assert.equal(files[unitFile], `[Service]\nExecStart="${SH}" "${r.root}" run.sh\nRestart=always\n`);
  assert.equal(files['/home/b/ffw/tmp/runner-start/ffu-biscuit.service.orig'], direct);
  assert.equal(reloads, 1);
  assert.ok(t.lines.at(-1)!.endsWith('its daemon-reload failed: systemctl --user daemon-reload: no bus; tried again at the next look (w7181)'));
  await t.rs.tick();
  assert.equal(reloads, 2, 'an owed reload is tried again');
  fail = false;
  await t.rs.tick();
  assert.equal(reloads, 3);
  await t.rs.tick();
  assert.equal(reloads, 3, 'none owed once done');
  assert.ok(t.lines.some((l) => l.endsWith('starts through the standard file (w7115)')));
});

test('RunnerStart (warn): says the pointer it would write, changes nothing, never asks idleness', async () => {
  const t = make({ mode: () => 'warn' });
  await t.rs.tick();
  assert.equal(t.f.files[ENTRY], DIRECT);
  assert.equal(t.state.idleAsked, 0);
  assert.ok(t.lines.at(-1)!.endsWith('(w7181, runnerStart "warn": nothing changed)'));
});

test('winStartsOnly (Windows): only one direct start of this runner, or a pointer; anything more is left for a person (review of #1743)', () => {
  const root = BEAST_R.root;
  const other = 'C:\\Users\\rydin\\ffu-runner-2';
  assert.ok(winStartsOnly(DIRECT, root));
  assert.ok(winStartsOnly(`@echo off\r\nrem mine\r\n:: note\r\n\r\nstart "" /min cmd /c call "${root}\\run.cmd"\r\n`, root));
  assert.ok(winStartsOnly(`start "" cmd.exe /c "cd /d "${root}" && run.cmd"\r\n`, root), 'the cd /d form');
  assert.ok(winStartsOnly(DIRECT.toUpperCase(), root), 'case does not matter');
  assert.ok(winStartsOnly(pointerText('win32', 'D:\\work\\ffw\\runner-start\\start-runner.cmd', root), root), 'a pointer at another start file');
  assert.ok(!winStartsOnly(`${DIRECT}@start "" /d "${other}" conhost.exe --headless cmd.exe /c "${other}\\run.cmd"\r\n`, root), 'two runners in one file');
  assert.ok(!winStartsOnly(`${DIRECT}net use Z: X:\\share\r\n`, root), 'another command');
  assert.ok(!winStartsOnly(`@start "" /d "${other}" cmd /c "${other}\\run.cmd"\r\n`, root), 'another runner');
  assert.ok(!winStartsOnly(`${pointerText('win32', WFILE, root)}echo more\r\n`, root), 'a pointer with more added');
  assert.ok(!winStartsOnly('', root));
  // the ffu installer's own line, as found on LothDesktop after #1743 deployed: a titled start, a bare run.cmd under /d
  const ld = 'V:\\ffw\\ffu-runners\\ffu-lothdesktop-1';
  const installed = `@start "ffu-lothdesktop-1" /min /d "${ld}" cmd /c run.cmd\r\n`;
  assert.ok(winStartsOnly(installed, ld), 'the installer line');
  assert.ok('next' in pointEntry('win32', installed, WFILE, ld));
  assert.ok(!winStartsOnly(`@start "ffu-lothdesktop-1" /min cmd /c run.cmd\r\n`, ld), 'a bare run.cmd with no /d is not known to be this runner');
  assert.ok(!winStartsOnly(`@start "x" /min /d "${other}" cmd /c run.cmd\r\n`, ld), 'a bare run.cmd under another runner');
  assert.ok(!winStartsOnly(`@start "x" /min /d "${ld}" cmd /c run.cmd & calc\r\n`, ld), 'more after run.cmd');
  // pointEntry and RunnerStart leave such a file as it is
  const shared = `${DIRECT}@start "" /d "${other}" conhost.exe --headless cmd.exe /c "${other}\\run.cmd"\r\n`;
  assert.ok('cannot' in pointEntry('win32', shared, WFILE, root));
});

test('RunnerStart (enforce): a shared Startup file, an entry changed during the look, and an entry path with ^ are not written (review of #1743)', async () => {
  const other = 'C:\\Users\\rydin\\ffu-runner-2';
  const shared = `${DIRECT}@start "" /d "${other}" conhost.exe --headless cmd.exe /c "${other}\\run.cmd"\r\n`;
  const s = make({ files: { [ENTRY]: shared } });
  await s.rs.tick();
  assert.equal(s.f.files[ENTRY], shared);
  assert.deepEqual(s.f.calls.filter((c) => c.includes('Startup') || c.includes(KEEP)), []);
  assert.ok(s.lines.some((l) => l.includes('does more than start this runner')));

  const files: Record<string, string> = { [ENTRY]: DIRECT };
  const edited = DIRECT.replace('@start', '@START');
  const c = make({
    files,
    idle: async () => {
      files[ENTRY] = edited;
      return true;
    },
  });
  await c.rs.tick();
  assert.equal(c.f.files[ENTRY], edited, 'the other change is kept');
  assert.equal(c.f.files[`${KEEP}\\ffu-runner.cmd.orig`], undefined);
  assert.ok(c.lines.some((l) => l.includes('changed while this look ran')));

  const caret = 'C:\\Users\\a^b\\Startup\\ffu-runner.cmd';
  const cf: Record<string, string> = { [caret]: DIRECT };
  const k = make({ files: cf, entry: async () => ({ file: caret, text: cf[caret]! }) });
  await k.rs.tick();
  assert.equal(cf[caret], DIRECT);
  assert.ok(k.lines.some((l) => l.includes('has characters the pointer cannot call itself by')));
});

test('quietRunner: idle listener, or no listener and no worker for that runner; never one with a job (review of #1743)', () => {
  const root = BEAST_R.root;
  const none = new Set<number>();
  const idleTail = () => 'Listening for Jobs\n';
  const census = (l: RunnerCensus['listeners'], w: RunnerCensus['workers'] = []): RunnerCensus => ({ listeners: l, workers: w, leftovers: [] });
  assert.ok(quietRunner(census([]), root, 'win32', none, idleTail), 'not running at all');
  // Linux and macOS: a failed ps lists nothing, so nothing seen is never quiet there; only an idle listener is
  for (const os of ['linux', 'darwin'] as const) {
    assert.ok(!quietRunner(census([]), '/r', os, none, idleTail), `${os}: an empty list`);
    assert.ok(quietRunner(census([{ pid: 1, root: '/r', busy: false }]), '/r', os, none, idleTail), `${os}: an idle listener`);
  }
  assert.ok(quietRunner(census([{ pid: 1, root, busy: false }]), root, 'win32', none, idleTail));
  assert.ok(!quietRunner(census([{ pid: 1, root, busy: true }]), root, 'win32', none, idleTail));
  assert.ok(!quietRunner(census([], [{ pid: 2, root }]), root, 'win32', none, idleTail), 'a worker without its listener');
  assert.ok(!quietRunner(census([{ pid: 1, root, busy: false }]), root, 'win32', none, () => undefined), 'a listener whose log cannot be read');
  assert.ok(quietRunner(census([{ pid: 1, root: 'C:\\x', busy: true }]), root, 'win32', none, idleTail), "another runner's job");
});

test('runnerStartMode: unset is enforce; a value it does not know is warn, never enforce (review of #1743)', () => {
  assert.equal(runnerStartMode(undefined), 'enforce');
  assert.equal(runnerStartMode('enforce'), 'enforce');
  assert.equal(runnerStartMode('off'), 'off');
  for (const v of ['bogus', 'on', 7, null]) assert.equal(runnerStartMode(v), 'warn');
});
