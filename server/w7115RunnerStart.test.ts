import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PlacedRunner } from '../machine/runnerPlace.ts';
import {
  RunnerStart,
  classifyStart,
  hostFolderOf,
  ensureStartFile,
  pointerText,
  runnerStartMode,
  startFileOf,
  startFileText,
  startupEntryText,
  type StartEntry,
  type StartIo,
  type StartMode,
} from '../machine/runnerStart.ts';

/**
 * w7115, warn only: every ffu CI runner should start at logon through one standard start file in the host folder the
 * install record names (root.json: devDrive.host for a root on its Dev Drive, else the root), since LothDesktop's worker root V:\ffw is a Dev Drive attached ~30 s after boot. The
 * daemon writes the file and says what each runner's logon start runs; it changes no runner's start entry.
 */

const LOTH = 'D:\\work\\ffw';
const BEAST = 'F:\\ffw';
const FILE = 'D:\\work\\ffw\\runner-start\\start-runner.cmd';

/** The random part of a writeOver temp (24 hex), said as <r> so the calls read the same every run. */
const said = (s: string) => s.replace(/\.[0-9a-f]{24}\.tmp/g, '.<r>.tmp');

function fakeIo(files: Record<string, string> = {}, over: Partial<StartIo> = {}) {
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
    ...over,
  };
  return { io, files, calls };
}

test('startFileOf: runner-start in the host folder, on each OS', () => {
  assert.equal(startFileOf(LOTH, 'win32'), FILE);
  assert.equal(startFileOf(BEAST, 'win32'), 'F:\\ffw\\runner-start\\start-runner.cmd');
  assert.equal(startFileOf('/Users/x/ffw', 'darwin'), '/Users/x/ffw/runner-start/start-runner.sh');
  assert.equal(startFileOf('/home/x/ffw', 'linux'), '/home/x/ffw/runner-start/start-runner.sh');
});

test('hostFolderOf: where the daemon folder really is, off a late drive; never a drive in the code', () => {
  // LothDesktop: root V:\ffw on its Dev Drive, host D:\work\ffw (worker.ts anchorOf)
  assert.equal(hostFolderOf('V:\\ffw', { devDrive: { rootOnDrive: true, host: LOTH } }, undefined, 'win32'), LOTH);
  // the same root with no devDrive record: the daemon folder's parent still says D:\work\ffw
  assert.equal(hostFolderOf('V:\\ffw', {}, 'D:\\work\\ffw\\daemon', 'win32'), LOTH);
  // BEAST: F:\ffw\daemon is a junction into C:\ffw-anchor (docs/worker-root.md 2.2), F: is a Dev Drive remounted after boot
  assert.equal(hostFolderOf('F:\\ffw', { outside: [] }, 'C:\\ffw-anchor\\daemon', 'win32'), 'C:\\ffw-anchor');
  // a root that holds its own daemon folder is its own host; Windows paths are not case sensitive
  assert.equal(hostFolderOf('F:\\ffw', {}, 'f:\\FFW\\daemon', 'win32'), 'F:\\ffw');
  assert.equal(hostFolderOf('F:\\ffw', {}, undefined, 'win32'), 'F:\\ffw');
  assert.equal(hostFolderOf('/home/x/ffw', { platform: 'linux' }, '/home/x/ffw/daemon', 'linux'), '/home/x/ffw');
  assert.equal(hostFolderOf('/home/x/ffw', {}, '/home/x/FFW/daemon', 'linux'), '/home/x/FFW', 'POSIX paths are case sensitive');
  // unreadable root.json: nothing this look
  assert.equal(hostFolderOf('V:\\ffw', undefined, 'D:\\work\\ffw\\daemon', 'win32'), undefined);
});

test('startFileText: the same bytes for any appDir; Windows CRLF ASCII without timeout, POSIX LF with a shebang', () => {
  for (const p of ['win32', 'darwin', 'linux'] as const) assert.equal(startFileText(p), startFileText(p));
  const win = startFileText('win32');
  assert.ok(!win.includes('D:\\') && !win.includes('F:\\') && !win.includes('V:\\'), 'no machine path inside');
  assert.ok(/^[\x00-\x7f]*$/.test(win), 'ASCII only');
  assert.ok(win.startsWith('@echo off\r\n'));
  assert.ok(win.includes('\r\nsetlocal\r\n') && win.includes(':go\r\nset "tries="\r\n'), 'the counter stays out of the runner');
  assert.ok(win.indexOf('set "tries="') < win.indexOf('start "" /d'), 'cleared before the start (w7269 put its listener check between)');
  assert.ok(win.includes('w7115') && win.includes('FF Factory'));
  assert.equal(win.replace(/\r\n/g, '').includes('\n'), false, 'no LF-only line');
  assert.ok(win.endsWith('\r\n'));
  assert.ok(!/timeout/i.test(win), 'no timeout command');
  assert.ok(win.includes('ping -n 6 127.0.0.1 >nul'));
  assert.ok(win.includes('exit /b 2') && win.includes('exit /b 3') && win.includes('geq 120'));
  assert.ok(win.includes('start "" /d "%~1" conhost.exe --headless cmd.exe /c "%~1\\run.cmd"\r\nexit /b 0\r\n'));
  for (const p of ['darwin', 'linux'] as const) {
    const t = startFileText(p);
    assert.ok(t.startsWith('#!/bin/sh\n'));
    assert.ok(!t.includes('\r'));
    assert.ok(t.includes('w7115') && t.includes('sleep 5') && t.includes('exit 2') && t.includes('exit 3'));
    assert.ok(t.includes('${2:-run.sh}') && t.includes('runsvc.sh'));
    assert.ok(t.includes('cd "$1" && exec "./$script"'));
  }
});

test('ensureStartFile: written once, same after, drift rewritten, atomic, chmod on POSIX only', async () => {
  const f = fakeIo();
  assert.equal(await ensureStartFile(LOTH, 'win32', f.io), 'written');
  assert.equal(f.files[FILE], startFileText('win32'));
  assert.deepEqual(f.calls, ['mkdir D:\\work\\ffw\\runner-start', `write ${FILE}.<r>.tmp`, `rename ${FILE}.<r>.tmp ${FILE}`]);
  f.calls.length = 0;
  assert.equal(await ensureStartFile(LOTH, 'win32', f.io), 'same');
  assert.deepEqual(f.calls, []);
  f.files[FILE] = '@echo off\r\nedited\r\n';
  assert.equal(await ensureStartFile(LOTH, 'win32', f.io), 'written');
  assert.equal(f.files[FILE], startFileText('win32'));

  const px = fakeIo();
  const sh = '/h/ffw/runner-start/start-runner.sh';
  assert.equal(await ensureStartFile('/h/ffw', 'linux', px.io), 'written');
  assert.deepEqual(px.calls, ['mkdir /h/ffw/runner-start', `write ${sh}.<r>.tmp`, `chmod ${sh}.<r>.tmp`, `rename ${sh}.<r>.tmp ${sh}`]);

  // the right bytes but the execute bit lost: chmod again, nothing rewritten
  let exec = false;
  const bit = fakeIo({ [sh]: startFileText('linux') }, { executable: () => exec });
  assert.equal(await ensureStartFile('/h/ffw', 'linux', bit.io), 'written');
  assert.deepEqual(bit.calls, [`chmod ${sh}`]);
  exec = true;
  bit.calls.length = 0;
  assert.equal(await ensureStartFile('/h/ffw', 'linux', bit.io), 'same');
  assert.deepEqual(bit.calls, []);
});

test('ensureStartFile: a failing write is reported, never thrown', async () => {
  const f = fakeIo({}, { write: () => { throw new Error('EACCES: denied'); } });
  assert.equal(await ensureStartFile(LOTH, 'win32', f.io), 'failed: EACCES: denied');
  const removed: string[] = [];
  const r = fakeIo({}, { rename: () => { throw new Error('EBUSY'); }, remove: (p) => void removed.push(said(p)) });
  assert.equal(await ensureStartFile(LOTH, 'win32', r.io), 'failed: EBUSY');
  assert.deepEqual(removed, [`${FILE}.<r>.tmp`], 'the temp it made is removed');
  // w8349: a write that made nothing (EEXIST at the temp's name: a planted link or file) never removes what is there
  const kept: string[] = [];
  const x = fakeIo({}, { write: () => { throw new Error('EEXIST'); }, remove: (p) => void kept.push(p) });
  assert.equal(await ensureStartFile(LOTH, 'win32', x.io), 'failed: EEXIST');
  assert.deepEqual(kept, [], 'a temp it did not make is never removed');
  const g = fakeIo({}, { read: () => { throw new Error('boom'); } });
  assert.equal(await ensureStartFile(LOTH, 'win32', g.io), 'failed: boom');
});

test('classifyStart: standard, stale, direct, none, many; Windows not case sensitive', () => {
  const A1 = 'V:\\ffw\\ffu-runners\\a';
  const e = (text: string) => ({ file: 'C:\\S\\a.cmd', text });
  assert.equal(classifyStart('win32', undefined, FILE, A1), 'none');
  assert.equal(classifyStart('win32', e(pointerText('win32', FILE, A1)), FILE, A1), 'standard');
  // w7115's one-line wording names the start file: an older pointer, rewritten by enforce
  assert.equal(classifyStart('win32', e(`@start "" /min conhost.exe --headless cmd.exe /c ""${FILE.toLowerCase()}" "${A1}""`), FILE, A1), 'stale');
  assert.equal(classifyStart('win32', e(`@start "" /d "${A1}" conhost.exe --headless cmd.exe /c "${A1}\\run.cmd"`), FILE, A1), 'direct');
  assert.equal(classifyStart('win32', { many: 2 }, FILE, A1), 'many');
  const sh = '/h/ffw/runner-start/start-runner.sh';
  const u = (exec: string) => ({ file: '/u/a.service', text: `[Service]\nExecStart=${exec}\n` });
  assert.equal(classifyStart('linux', u(`"${sh}" "/h/r" run.sh`), sh, '/h/r'), 'standard');
  assert.equal(classifyStart('linux', u(`${sh} /h/r run.sh`), sh, '/h/r'), 'stale');
  assert.equal(classifyStart('linux', u('/h/r/run.sh'), sh, '/h/r'), 'direct');
  assert.equal(classifyStart('linux', u(`"${sh.toUpperCase()}" "/h/r" run.sh`), sh, '/h/r'), 'direct', 'POSIX paths are case sensitive');
});

test('runnerStartMode: off and warn as written, unset or enforce is enforce, anything else warn (w7181 review)', () => {
  assert.equal(runnerStartMode('off'), 'off');
  assert.equal(runnerStartMode('warn'), 'warn');
  for (const v of [undefined, 'enforce']) assert.equal(runnerStartMode(v), 'enforce');
  for (const v of ['on', 7, null]) assert.equal(runnerStartMode(v), 'warn');
});

test('startupEntryText: the one .cmd that names the runner folder as a whole path; reads only', () => {
  const dir = 'C:\\Users\\u\\Startup';
  const files: Record<string, string> = {
    [`${dir}\\ffu-runner.cmd`]: '@start "" /d "V:\\ffw\\ffu-runners\\a-2" conhost.exe --headless cmd.exe /c "V:\\ffw\\ffu-runners\\a-2\\run.cmd"',
    [`${dir}\\other.cmd`]: '@start "" /d "V:\\FFW\\ffu-runners\\a" conhost.exe --headless cmd.exe /c "V:\\FFW\\ffu-runners\\a\\run.cmd"',
    [`${dir}\\notes.txt`]: 'V:\\ffw\\ffu-runners\\a',
  };
  const io = { list: () => Object.keys(files).map((f) => f.slice(dir.length + 1)), read: (p: string) => files[p] };
  assert.deepEqual(startupEntryText('V:\\ffw\\ffu-runners\\a', dir, io), { file: `${dir}\\other.cmd`, text: files[`${dir}\\other.cmd`] });
  assert.equal(startupEntryText('V:\\ffw\\ffu-runners\\zz', dir, io), undefined);
  // two entries for one runner: neither is taken (runnerMove.ts's swap asks for exactly one too)
  files[`${dir}\\again.cmd`] = files[`${dir}\\other.cmd`]!;
  assert.deepEqual(startupEntryText('V:\\ffw\\ffu-runners\\a', dir, io), { many: 2 });
});

function make(over: { runners?: PlacedRunner[]; entries?: Record<string, StartEntry>; mode?: StartMode; files?: Record<string, string>; io?: Partial<StartIo>; owned?: (r: PlacedRunner) => boolean } = {}) {
  const lines: string[] = [];
  const f = fakeIo(over.files ?? {}, over.io);
  const state = { runners: over.runners ?? [], entries: over.entries ?? {}, mode: over.mode ?? 'warn' };
  const rs = new RunnerStart({
    platform: 'win32',
    host: () => LOTH,
    owned: over.owned ?? (() => true),
    runners: async () => state.runners,
    entry: (r) => state.entries[r.root],
    io: f.io,
    log: (l) => void lines.push(l),
    mode: () => state.mode,
  });
  return { rs, lines, state, f };
}

const A: PlacedRunner = { name: 'ffu-a', root: 'V:\\ffw\\ffu-runners\\ffu-a' };
const B: PlacedRunner = { name: 'ffu-b', root: 'C:\\Users\\u\\ffu-b' };
const STD = { file: 'C:\\S\\ffu-a.cmd', text: pointerText('win32', FILE, A.root) };
const DIRECT = { file: 'C:\\S\\ffu-b.cmd', text: `@start "" /d "${B.root}" conhost.exe --headless cmd.exe /c "${B.root}\\run.cmd"` };
const flat = (t: string) => t.trimEnd().replace(/\r?\n/g, ' | ');

test('RunnerStart (warn): each line once, again when a class changes, writes only the start file', async () => {
  const t = make({ runners: [A, B, { name: 'ffu-c', root: 'V:\\ffw\\ffu-runners\\ffu-c' }], entries: { [A.root]: STD, [B.root]: DIRECT } });
  await t.rs.tick();
  assert.deepEqual(t.lines, [
    `runner start: wrote the standard start file ${FILE} (w7115)`,
    `runner start: ffu-a (${A.root}): starts through the standard file (w7115)`,
    `runner start: ffu-b (${B.root}): its logon entry ${DIRECT.file} runs it directly, not through ${FILE}; the standard entry would be: ${flat(pointerText('win32', FILE, B.root))} (w7181, runnerStart "warn": nothing changed)`,
    `runner start: ffu-c (V:\\ffw\\ffu-runners\\ffu-c): no logon start entry found (w7115, nothing changed)`,
  ]);
  const n = t.lines.length;
  await t.rs.tick();
  assert.equal(t.lines.length, n, 'a second look says nothing new');

  t.state.entries[B.root] = { file: DIRECT.file, text: pointerText('win32', FILE, B.root) };
  await t.rs.tick();
  assert.deepEqual(t.lines.slice(n), [`runner start: ffu-b (${B.root}): starts through the standard file (w7115)`]);

  t.state.entries[B.root] = { many: 2 };
  await t.rs.tick();
  assert.deepEqual(t.lines.slice(n + 1), [`runner start: ffu-b (${B.root}): 2 Startup files start it, not one (w7115, nothing changed)`]);

  // the only paths written or renamed are the start file and its .tmp
  for (const c of t.f.calls) assert.ok(c.includes('runner-start'), c);
});

test('RunnerStart: a write that fails is said once, and the runners are still looked at', async () => {
  const t = make({ runners: [A], io: { write: () => { throw new Error('EPERM'); } } });
  await t.rs.tick();
  await t.rs.tick();
  assert.deepEqual(t.lines, [
    `runner start: could not write the standard start file ${FILE}: EPERM (w7115)`,
    `runner start: ffu-a (${A.root}): no logon start entry found (w7115, nothing changed)`,
  ]);
});

test('RunnerStart: a file edited back is put right and said again; same says nothing', async () => {
  const t = make({ runners: [A] });
  await t.rs.tick();
  await t.rs.tick();
  const wrote = () => t.lines.filter((l) => l.startsWith('runner start: wrote')).length;
  assert.equal(wrote(), 1);
  t.f.files[FILE] = 'edited';
  await t.rs.tick();
  assert.equal(wrote(), 2);
  assert.equal(t.lines.length, 3, 'the runner line is not said again');
  // deleted again after a write: the next write is said too
  delete t.f.files[FILE];
  await t.rs.tick();
  assert.equal(wrote(), 3);
  assert.equal(t.f.files[FILE], startFileText('win32'));
});

test('RunnerStart: off does nothing, and a failing look is one logged line', async () => {
  const off = make({ runners: [A], mode: 'off' });
  await off.rs.tick();
  assert.deepEqual(off.lines, []);
  assert.deepEqual(off.f.calls, []);

  const bad = make({ runners: [A] });
  bad.state.runners = undefined as never;
  await bad.rs.tick();
  await bad.rs.tick();
  assert.equal(bad.lines.filter((l) => l.includes('could not look')).length, 1);
});

test('RunnerStart: without a host folder nothing is done', async () => {
  const lines: string[] = [];
  const f = fakeIo();
  const rs = new RunnerStart({ platform: 'linux', host: () => undefined, owned: () => true, runners: async () => [A], entry: () => undefined, io: f.io, log: (l) => void lines.push(l), mode: () => 'warn' });
  await rs.tick();
  assert.deepEqual(lines, []);
  assert.deepEqual(f.calls, []);
});

test('RunnerStart: only ffu runners this install owns are looked at; none owned, no file', async () => {
  const t = make({ runners: [A, B], owned: (r) => r === A });
  await t.rs.tick();
  assert.deepEqual(t.lines, [
    `runner start: wrote the standard start file ${FILE} (w7115)`,
    `runner start: ffu-a (${A.root}): no logon start entry found (w7115, nothing changed)`,
  ]);
  const none = make({ runners: [A, B], owned: () => false });
  await none.rs.tick();
  assert.deepEqual(none.lines, []);
  assert.deepEqual(none.f.calls, []);
});
