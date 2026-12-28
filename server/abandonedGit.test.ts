import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { psTable, testReaders, testWorker } from './testProcs.ts';
import { tmpDir } from './testTmp.ts';
import { orDaemon } from '../machine/procsBroker.ts';
import { deletable, lightClones, FETCH_DIR, isDownload, leftFiles, removeLeft } from '../machine/gitLeftFiles.ts';
import { AbandonedGitFinder, abandonedGitNotLooked, FIRST_DAY_LOOKS, firstDayCount, FILES_AGAIN_MS, FILES_EVERY_MS, FIRST_SUMMARY_MS, isGit, lookCount, type LookCount, GRACE_MS, endGits, endReads, type EndReads, memoryOf, pickAbandoned, readingGit, SUMMARY_EVERY_MS, type AbandonedGit } from '../machine/abandonedGit.ts';
import { readEnvs, winEnvScript, type ProcEnv } from '../machine/leftovers.ts';
import { childConfig, fullChildConfig } from '../machine/childDaemons.ts';
import type { DaemonConfig } from '../machine/daemon.ts';
import { cmdlinePartialViewAsync } from '../machine/procView.ts';
import { type Proc, type UnityPlatform } from '../machine/unity.ts';
import { inspectProcs, type ProcFacts } from '../machine/unityReaper.ts';
import { abandonedGitFilesMode, abandonedGitMode, DAEMON_GIT_ENV, daemonJsonEnv, gitMark, markDaemonGit, strayAbandonedGitKeys, type AbandonedGitMode } from './gitTree.ts';
import { MIN_GIT_DAYS } from './gitRetention.ts';
import { isWindows, run, sleep } from './proc.ts';

const ROOT = 'F:\\ffw';
const T = 1_800_000_000_000;
const URL_ = 'https://github.com/o/r';
type P = { pid: number; ppid: number; cmd: string; name?: string; at?: number; env?: ProcEnv; unread?: boolean };
/** The leftovers of 2026-12-24: git ended at its timeout (pid 10 gone), its helpers run on. */
const LEFT: P[] = [
  { pid: 1000, ppid: 4, cmd: 'node.exe daemon.ts', name: 'node.exe', at: T - 9e6 },
  { pid: 11, ppid: 10, cmd: `git remote-https origin ${URL_}`, name: 'git.exe', at: T, env: { git: ROOT } },
  { pid: 12, ppid: 11, cmd: `"C:\\Program Files\\Git\\git-remote-https.exe" origin ${URL_}`, name: 'git-remote-https.exe', at: T + 5, env: { git: ROOT } },
  { pid: 13, ppid: 11, cmd: 'git -c x=y index-pack --stdin --fix-thin', name: 'git.exe', at: T + 9, env: { git: 'f:/ffw/' } },
];
const pick = (ps: P[], platform: 'win32' | 'linux' = 'win32', root = ROOT) =>
  pickAbandoned(
    ps.map(({ pid, ppid, cmd, name }): Proc => ({ pid, ppid, cmd, ...(name ? { name } : {}) })),
    new Map(ps.map((p): [number, ProcFacts] => [p.pid, { pid: p.pid, startedAt: p.at }])),
    new Map(ps.filter((p) => p.env).map((p) => [p.pid, p.env!])),
    new Set(ps.filter((p) => p.unread).map((p) => p.pid)),
    { root, platform, self: 1000 },
  ).map((g) => g.pid);
/** LEFT with process `pid` changed; the ones below it hang on the same change. */
const but = (pid: number, o: Partial<P>, more: P[] = []): P[] => [...LEFT.map((p) => (p.pid === pid ? { ...p, ...o } : p)), ...more];

test('w11147: what a timed-out git of this daemon left is found, whole', () => {
  assert.deepEqual(pick(LEFT), [11, 12, 13]);
});

const KEPT: [string, P[], number[]][] = [
  ['one whose git still runs (the daemon waits on it)', [...LEFT, { pid: 10, ppid: 1000, cmd: 'git fetch', name: 'git.exe', at: T - 100, env: { git: ROOT } }], []],
  ['one whose living git the clock, set back, made younger than it', [...LEFT, { pid: 10, ppid: 1000, cmd: 'git fetch', name: 'git.exe', at: T + 50_000, env: { git: ROOT } }], []],
  ['one whose living starter, a marked sh, the clock made younger', [...LEFT, { pid: 10, ppid: 1000, cmd: 'sh -c x', name: 'sh.exe', at: T + 50_000, env: { git: ROOT } }], []],
  ['one whose younger parent\'s environment could not be read', [...LEFT, { pid: 10, ppid: 4, cmd: 'x.exe', name: 'x.exe', at: T + 50_000, unread: true }], []],
  ['one started by something that is not git and still runs', [...LEFT, { pid: 10, ppid: 4, cmd: 'bash -c x', name: 'bash.exe', at: T - 100 }], []],
  ['one whose parent\'s start could not be read', [...LEFT, { pid: 10, ppid: 4, cmd: '', name: 'x.exe' }], []],
  ['a person\'s own git (no mark)', but(11, { env: undefined }), []],
  ['another daemon\'s', but(11, { env: { git: 'F:\\ffw\\math-factory\\worker' } }), []],
  ['a worker\'s', but(11, { env: { git: ROOT, session: 's' } }), []],
  ['one started for a person', but(11, { env: { git: ROOT, person: 's' } }), []],
  ['one whose environment could not be read', but(11, { unread: true }), []],
  ['one whose own start could not be read', but(11, { at: undefined }), []],
  ['one whose own start Windows did not give', but(11, { at: null as unknown as undefined }), []],
  ['one with no readable command line', but(11, { cmd: '' }), []],
  ['a push', but(11, { cmd: 'git push origin main' }), []],
  ['a git meant to outlive its starter', but(11, { cmd: 'git -C F:\\x fsmonitor--daemon run' }), []],
];
for (const [what, procs, want] of KEPT) test(`w11147: kept: ${what}`, () => assert.deepEqual(pick(procs), want));

test('w11147: a parent\'s pid used again by a later process does not make it the parent', () => {
  assert.deepEqual(pick([...LEFT, { pid: 10, ppid: 4, cmd: 'notepad.exe', name: 'notepad.exe', at: T + 50_000 }]), [11, 12, 13]);
});

test('w11147: off Windows an orphan is a child of init or its user\'s systemd; one with a living starter, or the daemon\'s own as pid 1, stays', () => {
  const ps: P[] = [
    { pid: 1, ppid: 0, cmd: 'init', at: 0 },
    { pid: 11, ppid: 1, cmd: 'git index-pack --stdin', at: T, env: { git: '/w' } },
    { pid: 12, ppid: 900, cmd: 'git index-pack --stdin', at: T, env: { git: '/w' } },
    { pid: 900, ppid: 1, cmd: 'bash --user', at: 1 },
    { pid: 13, ppid: 901, cmd: 'git index-pack --stdin', at: T, env: { git: '/w' } },
    { pid: 901, ppid: 1, cmd: '/usr/lib/systemd/systemd --user', at: 1 },
  ];
  assert.deepEqual(pick(ps, 'linux', '/w'), [11, 13]);
  const facts = new Map(ps.map((p): [number, ProcFacts] => [p.pid, { pid: p.pid, startedAt: p.at }]));
  assert.deepEqual(pickAbandoned(ps, facts, new Map([[11, { git: '/w' }]]), new Set(), { root: '/w', platform: 'linux', self: 1 }), []);
});

test('w11147: which git programs only read', () => {
  const sub = (cmd: string, name?: string) => readingGit({ cmd, ...(name ? { name } : {}) });
  assert.equal(sub('git -C "F:\\a b\\r" --git-dir x fetch --quiet origin'), 'fetch');
  assert.equal(sub('"C:\\Program Files\\Git\\cmd\\git.exe" ls-remote o', 'git.exe'), 'ls-remote');
  for (const c of ['git push', 'git gc --auto', 'git maintenance run', 'git -C fetch status', 'bash -c "git fetch"', 'git', '']) assert.equal(sub(c), undefined, c);
  assert.equal(sub('git fetch', 'evil.exe'), undefined);
});

const state = (mode: AbandonedGitMode) => ({ procs: LEFT as P[], now: T + 60_000, mode, files: 'log' as 'log' | 'delete', ended: Array<number>(), lines: Array<string>(), fail: false, blind: undefined as string | undefined, blindRead: true, answer: 'ended', reads: 0, clones: Array<string>(), onEnvs: undefined as (() => void) | undefined, filesCount: { read: () => FIRST_DAY_LOOKS, write: () => {} } as LookCount, installRoot: '', late: undefined as P[] | undefined, stranger: (_clone: string) => undefined as string | undefined });

function finder(mode: AbandonedGitMode, count: LookCount | 'set' = 'set', s = state(mode)) {
  const f = new AbandonedGitFinder({
    platform: 'win32',
    root: ROOT,
    self: 1000,
    mode: () => s.mode,
    filesMode: () => s.files,
    filesCount: s.filesCount,
    get installRoot() { return s.installRoot; },
    stranger: (c) => s.stranger(c),
    count,
    procs: async () => {
      s.reads++;
      if (s.fail) throw new Error('WMI did not answer');
      return s.procs.map(({ pid, ppid, cmd, name }) => ({ pid, ppid, cmd, name }));
    },
    freshProcs: async () => (s.late ?? s.procs).map(({ pid, ppid, cmd, name }) => ({ pid, ppid, cmd, name })),
    inspect: async (pids) => s.procs.filter((p) => pids.includes(p.pid)).map((p) => ({ pid: p.pid, startedAt: p.at })),
    envs: async (pids) => (s.onEnvs?.(), new Map(s.procs.filter((p) => p.env && pids.includes(p.pid)).map((p) => [p.pid, p.env!]))),
    partial: async () => ({ why: s.blind, read: s.blindRead }),
    memory: async (pids) => new Map(pids.map((p) => [p, '3900 MB in RAM'])),
    end: async (gits: AbandonedGit[]) => (s.ended.push(...gits.map((g) => g.pid)), new Map(gits.map((g) => [g.pid, s.answer]))),
    clones: async () => s.clones,
    now: () => s.now,
    log: (l) => s.lines.push(l),
  });
  return { s, f };
}

test('w11147: end is the default, a value nobody knows ends nothing, and files are deleted only by a setting of their own', () => {
  assert.equal(abandonedGitMode(undefined), 'end');
  assert.equal(abandonedGitMode(''), 'end');
  assert.equal(abandonedGitMode('off'), 'off');
  assert.equal(abandonedGitMode('log'), 'log');
  assert.equal(abandonedGitFilesMode(undefined, 'end'), 'delete');
  assert.equal(abandonedGitFilesMode('', 'end'), 'log', 'an empty value is no go');
  assert.equal(abandonedGitFilesMode(undefined, 'log'), 'log', 'a computer set to only log deletes nothing');
  assert.equal(abandonedGitFilesMode(undefined, 'off'), 'log');
  for (const v of ['log', 'off', 'end', 'false', 'Delete']) assert.equal(abandonedGitFilesMode(v, 'end'), 'log', v);
  assert.equal(abandonedGitFilesMode('delete', 'log'), 'delete');
});

test('w11147: a setting that is not text ends nothing, and a misspelt one is named', () => {
  for (const v of [false, 0, null, true]) {
    const got = Object.fromEntries(daemonJsonEnv({ FF_ABANDONED_GIT: v, OTHER: v, A: 'b' }));
    assert.deepEqual(got, { FF_ABANDONED_GIT: String(v), A: 'b' });
    assert.equal(abandonedGitMode(got.FF_ABANDONED_GIT), 'log');
  }
  assert.deepEqual(daemonJsonEnv({ FF_ABANDONED_GIT: [], FF_ABANDON_GIT: false }), [['FF_ABANDONED_GIT', 'log'], ['FF_ABANDON_GIT', 'false']]);
  assert.deepEqual(strayAbandonedGitKeys({ ff_abandoned_git: 'off' }, false), ['ff_abandoned_git']);
  assert.deepEqual(strayAbandonedGitKeys({ ff_abandoned_git: 'off' }, true), []);
  assert.deepEqual(strayAbandonedGitKeys({ FF_ABANDONED_GITS: 'off', FF_ABANDON_GIT: 'off', FF_ABANDONED_GIT: 'off', FF_ABANDONED_GIT_FILES: 'log' }), ['FF_ABANDONED_GITS', 'FF_ABANDON_GIT']);
});

test('w11147: the finder reads the parents\' environment too, so a clock set back ends no living git\'s helper', async () => {
  const { s, f } = finder('end');
  s.procs = [...LEFT, { pid: 10, ppid: 1000, cmd: 'sh -c x', name: 'sh.exe', at: T + 50_000, env: { git: ROOT } }];
  await f.tick();
  s.now += GRACE_MS;
  await f.tick();
  assert.deepEqual(s.ended, []);
});

test('w11147: by default a daemon only logs for its first day of looks, restarts included, and then ends', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11147-looks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const count = () => lookCount({ root });
  assert.equal(count().read(), 0);
  const one = finder('end', count());
  one.s.clones = [];
  await one.f.tick();
  one.s.now += GRACE_MS;
  await one.f.tick();
  assert.deepEqual(one.s.ended, []);
  assert.match(one.s.lines[0]!, /would be ended/);
  // A look that failed shows nothing, so it does not count.
  one.s.fail = true;
  await one.f.tick();
  assert.equal(count().read(), 2);
  // The daemon starts again a look before the day is full.
  await count().write(FIRST_DAY_LOOKS - 2);
  const two = finder('end', count());
  await two.f.tick();
  two.s.now += GRACE_MS;
  await two.f.tick();
  assert.deepEqual(two.s.ended, []);
  assert.match(two.s.lines.at(-1)!, /from the next one on the setting holds: end|would be ended/);
  await two.f.tick();
  assert.deepEqual(two.s.ended, [11, 12, 13]);
  // Off and a file nobody can read: no look, and a day from the start.
  const off = finder('off', count());
  await off.f.tick();
  assert.equal(off.s.reads, 0);
  assert.equal(lookCount({ root, sharedRoot: true, project: 'p' }).read(), 0, 'a daemon that shares the root has a count of its own');
  for (const text of ['', '{', 'null', '{"looks":"300"}', '{"looks":-1}']) {
    fs.writeFileSync(path.join(root, 'tmp-daemon', 'abandoned-git-looks.json'), text);
    assert.equal(count().read(), 0, text);
  }
});

test('w11147: only a daemon whose own setting says end skips the first day', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11147-set-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(firstDayCount({ root }, { FF_ABANDONED_GIT: 'end' }), 'set');
  for (const env of [{}, { FF_ABANDONED_GIT: '' }, { FF_ABANDONED_GIT: 'log' }, { FF_ABANDONED_GIT: 'END ' }]) {
    const c = firstDayCount({ root }, env);
    assert.ok(c !== 'set' && c.read() === 0, JSON.stringify(env));
  }
  const none = firstDayCount({}, {});
  assert.ok(none !== 'set' && none.read() === 0);
});

test('w11147: a count that cannot be kept is said once, and the looks of this run still count', async () => {
  const { s, f } = finder('end', { read: () => 0, write: () => { throw new Error('EACCES'); } });
  s.procs = [LEFT[0]!];
  for (let i = 0; i < 3; i++) await f.tick();
  assert.equal(s.lines.filter((l) => /could not keep the count/.test(l)).length, 1);
});

test('w11147: two daemons in one install folder have a mark each, and a mark has no space in it', () => {
  const parent = { portalUrl: 'https://x', id: 'beast', token: 't', root: ROOT, appDir: `${ROOT}\\daemon`, repoPath: `${ROOT}\\repo` } as DaemonConfig;
  const child = gitMark(fullChildConfig(parent, 'demo', 2, `${ROOT}\\children\\demo`));
  assert.equal(gitMark(parent), ROOT);
  assert.ok(child && child !== ROOT);
  assert.deepEqual(pick(LEFT, 'win32', child), []);
  assert.deepEqual(pick(LEFT.map((p) => (p.env ? { ...p, env: { git: child } } : p))), []);
  assert.equal(gitMark({ root: '/Users/a b/100%' }), '/Users/a%20b/100%25');
  assert.equal(gitMark({ root: '/home/zoë' }), '/home/zo%C3%AB');
  assert.equal(gitMark({ sharedRoot: true, root: ROOT }), undefined, 'never the shared folder');
});

test('w11147: log names each once after the grace, and ends nothing', async () => {
  assert.equal(abandonedGitMode('nonsense'), 'log');
  const { s, f } = finder('log');
  await f.tick();
  s.now += GRACE_MS - 1;
  await f.tick();
  assert.deepEqual(s.lines, []);
  s.now += 1;
  await f.tick();
  await f.tick();
  assert.equal(s.lines.length, 3);
  assert.match(s.lines[0]!, /would be ended: remote-https pid 11, started .*, 3900 MB in RAM: git remote-https/);
  assert.deepEqual(s.ended, [] as number[]);
  s.procs = [];
  s.now += SUMMARY_EVERY_MS;
  await f.tick();
  assert.match(s.lines.at(-1)!, /5 look\(s\), 3 found/);
});

test('w11147: the first summary comes soon after a start, none found included, and says when the files were looked for', async () => {
  const { s, f } = finder('log');
  await f.tick();
  s.now += FIRST_SUMMARY_MS - 1;
  s.procs = [LEFT[0]!];
  await f.tick();
  assert.deepEqual(s.lines, []);
  s.now += 1;
  await f.tick();
  assert.deepEqual(s.lines, [`abandoned git: 3 look(s), 0 found since the last such line; 0 left-over file(s) in 0 clone(s) at ${new Date(s.now - 1).toISOString()} (log, files log, w11147)`]);
  s.now += SUMMARY_EVERY_MS - 1;
  await f.tick();
  assert.equal(s.lines.length, 1);
  s.now += 1;
  await f.tick();
  assert.equal(s.lines.length, 2);
  const busy = finder('log');
  await busy.f.tick();
  busy.s.now += FIRST_SUMMARY_MS;
  await busy.f.tick();
  assert.match(busy.s.lines.at(-1)!, /3 found since the last such line; left-over files not looked for yet \(log/);
});

test('w11147: off looks at nothing', async () => {
  const { s, f } = finder('off');
  await f.tick();
  assert.equal(s.reads, 0);
});

test('w11147: a daemon that cannot see every process looks for nothing: a living parent would read as gone', async () => {
  const { s, f } = finder('end');
  s.blind = 'at low integrity the process list is partial';
  await f.tick();
  s.now += GRACE_MS;
  await f.tick();
  assert.equal(s.reads, 0);
  assert.deepEqual(s.ended, [] as number[]);
  assert.deepEqual(s.lines, ['abandoned git: not looked for: at low integrity the process list is partial (w11147)']);
});

test('w11147: the git a launcher started, left by a timeout, and a whole fetch left by a daemon restart, are both found', () => {
  const fetch = 'git.exe -C F:\\oma fetch --quiet --no-tags upstream abc';
  const real: P = { pid: 21, ppid: 20, cmd: fetch, name: 'git.exe', at: T, env: { git: ROOT } };
  const revList: P = { pid: 22, ppid: 21, cmd: 'git rev-list --objects --stdin --not --all --quiet --alternate-refs', name: 'git.exe', at: T + 1, env: { git: ROOT } };
  assert.deepEqual(pick([LEFT[0]!, real, revList]), [21, 22]);
  const launcher: P = { pid: 20, ppid: 999, cmd: fetch, name: 'git.exe', at: T - 1, env: { git: ROOT } };
  assert.deepEqual(pick([LEFT[0]!, launcher, real, revList]), [20, 21, 22]);
});

test('w11147: end ends them after the grace, but not one that is another process by then', async () => {
  const { s, f } = finder('end');
  await f.tick();
  assert.deepEqual(s.ended, [] as number[]);
  s.now += GRACE_MS;
  let n = 0;
  // The second read of that look, right before the end: pid 13 is a new process.
  s.onEnvs = () => {
    if (++n === 2) s.procs = but(13, { at: s.now });
  };
  s.procs = LEFT;
  await f.tick();
  // pid 13 changed only after the re-look read its facts or before: either way its old start is not ended.
  assert.ok(!s.ended.includes(13));
  assert.deepEqual(s.ended, [11, 12]);
  assert.match(s.lines.find((l) => / pid 13,/.test(l))!, /kept: not proved abandoned at the last look/);
});

test('w11147: end tries again what did not end, and logs it once', async () => {
  const { s, f } = finder('end');
  await f.tick();
  s.now += GRACE_MS;
  s.answer = 'not ended: access denied';
  await f.tick();
  await f.tick();
  assert.equal(s.ended.length, 6);
  assert.equal(s.lines.length, 3, s.lines.join('\n'));
  s.answer = 'ended';
  await f.tick();
  await f.tick();
  assert.equal(s.ended.length, 9);
  assert.equal(s.lines.filter((l) => /: ended: /.test(l)).length, 3);
});

test('w11147: a computer too busy to say what the daemon sees is asked again, and nothing is looked for until then', async () => {
  const { s, f } = finder('log');
  Object.assign(s, { blind: 'at an unread integrity', blindRead: false });
  await f.tick();
  await f.tick();
  assert.equal(s.reads, 0);
  assert.equal(s.lines.length, 1);
  Object.assign(s, { blind: undefined, blindRead: true });
  await f.tick();
  assert.ok(s.reads > 0);
  assert.equal(s.lines.filter((l) => /can be read now/.test(l)).length, 1);
  await f.tick();
  assert.equal(s.lines.filter((l) => /can be read now/.test(l)).length, 1);
  const whoami = (code: number, stdout: string) => cmdlinePartialViewAsync('win32', async () => ({ code, stdout, stderr: '' }));
  assert.equal((await whoami(-1, '')).read, false);
  assert.match((await whoami(-1, '')).why!, /unread.*whoami ended with -1/);
  assert.match((await whoami(0, 'x')).why!, /unread.*no level/);
  assert.match((await cmdlinePartialViewAsync('win32', async () => ({ code: -1, stdout: '', stderr: '', timedOut: true }))).why!, /did not answer in 15 s/);
  assert.deepEqual(await whoami(0, 'Mandatory Label\\Medium Mandatory Level Label S-1-16-8192'), { why: undefined, read: true });
  assert.match((await whoami(0, 'Mandatory Label\\Low Mandatory Level Label S-1-16-4096')).why!, /low/);
});

test('w11147: a listing that fails ends nothing, and says so', async () => {
  const { s, f } = finder('end');
  await f.tick();
  s.now += GRACE_MS;
  s.fail = true;
  await f.tick();
  assert.deepEqual(s.ended, [] as number[]);
  assert.match(s.lines[0]!, /could not look, so nothing was ended: WMI/);
});

test('w11147: an address\'s token is not logged', async () => {
  const { s, f } = finder('log');
  s.procs = but(11, { cmd: 'git fetch https://u:secret@github.com/o/r' });
  await f.tick();
  s.now += GRACE_MS;
  await f.tick();
  assert.ok(s.lines.length && !s.lines.join().includes('secret'));
});

test('w11147: the mark is asked for only by the finder', () => {
  assert.ok(!winEnvScript([5]).includes("Contains('FF_DAEMON_GIT=')"));
  assert.ok(winEnvScript([5], false, false, true).includes("Contains('FF_DAEMON_GIT=')"));
});

// ---- what a cut-off fetch leaves in a clone

const SHA = 'a'.repeat(40);
function cutOff(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11147-files-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clone = path.join(root, 'agent1', 'r');
  const pack = path.join(clone, '.git', 'objects', 'pack');
  fs.mkdirSync(pack, { recursive: true });
  const write = (n: string, text: string | Buffer = 'x') => fs.writeFileSync(path.join(pack, n), text);
  write(`pack-${SHA}.pack`);
  write(`pack-${SHA}.idx`);
  write(`pack-${SHA}.keep`, `fetch-pack 73132 on ${os.hostname()}`);
  write('tmp_pack_8goBLI', Buffer.from('PACK\0\0\0\x02\0\0\x01\0\x90', 'latin1'));
  fs.chmodSync(path.join(pack, 'tmp_pack_8goBLI'), 0o444);
  const own = path.join(clone, '.git', 'objects', `${FETCH_DIR}abc123`);
  fs.mkdirSync(path.join(own, 'pack'), { recursive: true });
  fs.writeFileSync(path.join(own, 'pack', 'tmp_pack_ZGZpWL'), 'x');
  const LEFT_FILES = [`pack-${SHA}.keep`, `${FETCH_DIR}abc123`, 'tmp_pack_8goBLI'];
  const o = { now: Date.now() + MIN_GIT_DAYS * 86_400_000 + 60_000, host: os.hostname(), alive: (_: number) => false };
  const found = async (more: Partial<typeof o> = {}) => (await leftFiles(clone, { ...o, ...more })).map((f) => path.basename(f.path)).sort();
  return { root, clone, pack, write, own, o, found, LEFT_FILES };
}

test('w11147: files: a half pack, a dead fetch\'s .keep and an own fetch folder are found once a day old; the pack never', async (t) => {
  const c = cutOff(t);
  assert.deepEqual(await lightClones(c.root), [c.clone]);
  assert.deepEqual(await c.found(), c.LEFT_FILES);
  assert.deepEqual(await c.found({ now: Date.now() }), []);
  fs.renameSync(c.own, path.join(c.clone, '.git', 'objects', `${FETCH_DIR}a&b c`));
  assert.deepEqual(await c.found(), c.LEFT_FILES.filter((n) => !n.startsWith(FETCH_DIR)), 'a name mkdtemp does not make');
});

test('w11147: files: a folder that became a link after the look keeps what is behind it', async (t) => {
  const c = cutOff(t);
  const left = await leftFiles(c.clone, c.o);
  const away = `${c.clone}-away`;
  fs.renameSync(c.clone, away);
  fs.symlinkSync(away, c.clone, 'junction');
  const did = await removeLeft(c.clone, left, { ...c.o, root: c.root, hold: async () => undefined });
  assert.ok(did.size === 3 && [...did.values()].every((v) => /^kept/.test(v)), JSON.stringify([...did]));
});

test('w11147: off Windows a pid another program has now is not ended', { skip: isWindows }, async () => {
  const did = await endGits('linux', [{ pid: process.pid, startedAt: 0, sub: 'fetch', cmd: 'git fetch origin' }], endReadsOf('linux'));
  assert.match(did.get(process.pid)!, /another process/);
});

test('w11147: files: a .keep stays when its fetch runs, is another computer\'s, or was made by somebody else', async (t) => {
  const c = cutOff(t);
  const keep = `pack-${SHA}.keep`;
  assert.ok(!(await c.found({ alive: (pid) => pid === 73132 })).includes(keep));
  assert.ok(!(await c.found({ host: 'another' })).includes(keep));
  for (const text of ['', 'my own', `fetch-pack 1 on ${os.hostname()} and more`]) {
    c.write(keep, text);
    assert.ok(!(await c.found()).includes(keep), text);
  }
});

test('w11147: files: nothing behind a link is looked at', async (t) => {
  const c = cutOff(t);
  const away = path.join(c.root, 'away');
  fs.renameSync(c.pack, away);
  fs.symlinkSync(away, c.pack, 'junction');
  assert.deepEqual(await c.found(), [`${FETCH_DIR}abc123`]);
});

test('w11147: files: log deletes nothing, ending processes included, delete deletes them, and neither looks while a git reads from a remote', async (t) => {
  const c = cutOff(t);
  const { s, f } = finder('log');
  s.files = 'delete';
  s.clones = [c.clone];
  s.installRoot = c.root;
  s.now = c.o.now;
  // Somebody's own fetch, anywhere on the computer.
  s.procs = [{ pid: 5, ppid: 4, cmd: 'git fetch', name: 'git.exe', at: T }];
  await f.tick();
  assert.deepEqual(await c.found(), c.LEFT_FILES);
  assert.deepEqual(s.lines, []);
  const log = finder('end');
  s.procs = [{ pid: 4, ppid: 1, cmd: 'node x', name: 'node.exe', at: T }];
  Object.assign(log.s, { clones: s.clones, now: s.now, procs: s.procs });
  await log.f.tick();
  assert.equal(log.s.lines.filter((l) => /would be deleted: /.test(l)).length, 1);
  assert.deepEqual(await c.found(), c.LEFT_FILES);
  await f.tick();
  assert.equal(s.lines.filter((l) => /: deleted: /.test(l)).length, 1, s.lines.join('\n'));
  // Only the unfinished pack file went: the fetch's own folder, the .keep and the pack are never deleted.
  assert.deepEqual(await c.found(), c.LEFT_FILES.filter((n) => !n.startsWith('tmp_pack_')));
  assert.deepEqual(fs.readdirSync(c.pack).sort(), [`pack-${SHA}.idx`, `pack-${SHA}.keep`, `pack-${SHA}.pack`]);
});

/** A finder that may delete, on a clone with left-over files. */
function deleting(t: TestContext) {
  const c = cutOff(t);
  const { s, f } = finder('end');
  Object.assign(s, { files: 'delete', clones: [c.clone], installRoot: c.root, now: c.o.now, procs: [{ pid: 4, ppid: 1, cmd: 'node x', name: 'node.exe', at: T }] });
  return { c, s, f, kept: async () => assert.deepEqual(await c.found(), c.LEFT_FILES, s.lines.join('\n')) };
}

test('w11147: files: a worker the portal does not know keeps its files, and so does a clone outside the install folder', async (t) => {
  const a = deleting(t);
  a.s.stranger = () => 'worker x is not known';
  await a.f.tick();
  await a.kept();
  assert.ok(a.s.lines.some((l) => /kept: worker x is not known: .*tmp_pack_/.test(l)), a.s.lines.join('\n'));
  for (const root of ['', path.join(a.c.root, 'elsewhere'), a.c.pack]) {
    const b = deleting(t);
    b.s.installRoot = root;
    await b.f.tick();
    await b.kept();
  }
});

test('w11147: files: any git that runs, at the look or only right before the delete, keeps them, and it is tried again', async (t) => {
  const { c, s, f, kept } = deleting(t);
  const quiet = s.procs;
  s.procs = [...quiet, { pid: 9, ppid: 4, cmd: 'git status', name: 'git.exe', at: T }];
  await f.tick();
  await kept();
  s.now += FILES_AGAIN_MS;
  s.procs = quiet;
  await f.tick();
  assert.ok(!(await c.found()).some((n) => n.startsWith('tmp_pack_')), s.lines.join('\n'));
  // The list the look began with had none; the one read right before the delete does.
  const late = cutOff(t);
  const left = await leftFiles(late.clone, late.o);
  const did = await removeLeft(late.clone, left, { ...late.o, root: late.root, hold: async () => 'a git runs' });
  assert.ok([...did.values()].every((v) => /^kept/.test(v)));
  const threw = await removeLeft(late.clone, left, { ...late.o, root: late.root, hold: async () => { throw new Error('no list'); } });
  assert.ok([...threw.values()].every((v) => /^kept/.test(v)));
  assert.deepEqual(await late.found(), late.LEFT_FILES);
});

test('w11147: files: a git that starts after the look began, or a list that may not be whole, keeps them', async (t) => {
  for (const late of [[], [{ pid: 9, ppid: 4, cmd: 'git index-pack', name: 'git.exe', at: T }]]) {
    const { s, f, kept } = deleting(t);
    s.late = late;
    await f.tick();
    await kept();
  }
});

test('w11147: files: what a cut-off add of a large file or a fast-import wrote stays, and so does what cannot be told', async (t) => {
  const head = (n: number, type = 1) => Buffer.concat([Buffer.from('PACK\0\0\0\x02', 'latin1'), Buffer.from([0, 0, 0, n, (type << 4) | 0x80]), Buffer.from('data')]);
  for (const [text, goes] of [[head(0), false], [head(1), false], [head(2), true], [head(2, 4), true], [head(2, 3), false], [head(300 % 256, 2), false], [Buffer.from('PACK'), false], [Buffer.alloc(0), false], [Buffer.alloc(64, 9), false]] as const) {
    const c = cutOff(t);
    const p = path.join(c.pack, 'tmp_pack_abc123');
    fs.writeFileSync(p, text);
    await removeLeft(c.clone, await leftFiles(c.clone, c.o), { ...c.o, root: c.root, hold: async () => undefined });
    assert.equal(fs.existsSync(p), !goes, String(text.toString('hex')));
  }
});

test('w11147: files: git itself puts the large files it adds into a pack that counts 1 or begins with a file', async (t) => {
  const c = cutOff(t);
  const repo = path.join(c.root, 'big');
  execFileSync('git', ['init', '-q', repo]);
  for (const [n, b] of [['a.bin', 7], ['b.bin', 8]] as const) fs.writeFileSync(path.join(repo, n), Buffer.alloc(300_000, b));
  // git 2.56 streams it into a pack only when no line endings are to be changed.
  execFileSync('git', ['-c', 'core.bigFileThreshold=1k', '-c', 'core.autocrlf=false', 'add', '.'], { cwd: repo });
  const dir = path.join(repo, '.git', 'objects', 'pack');
  const packs = fs.readdirSync(dir).filter((n) => n.endsWith('.pack'));
  assert.ok(packs.length);
  for (const n of packs) {
    const as = path.join(dir, 'tmp_pack_abc123');
    fs.copyFileSync(path.join(dir, n), as);
    assert.equal(await isDownload(as), false);
    fs.rmSync(as, { force: true });
  }
});

test('w11147: files: one touched during the last check stays', async (t) => {
  const c = cutOff(t);
  const left = await leftFiles(c.clone, c.o);
  const name = c.LEFT_FILES.find((n) => n.startsWith('tmp_pack_'))!;
  fs.chmodSync(path.join(c.pack, name), 0o644);
  const did = await removeLeft(c.clone, left, { ...c.o, root: c.root, hold: async () => void fs.appendFileSync(path.join(c.pack, name), 'more') });
  assert.equal(did.get(path.join(c.pack, name)), 'kept: it changed');
  assert.ok(fs.existsSync(path.join(c.pack, name)));
});

test('w11147: files: only git\'s own unfinished pack files in the pack folder may go', () => {
  const at = (...n: string[]) => deletable('/c', { path: path.join('/c', '.git', 'objects', ...n) });
  for (const n of ['tmp_pack_aB3xx9', 'tmp_idx_abc123', 'tmp_rev_abc123']) assert.ok(at('pack', n), n);
  for (const n of [`pack-${SHA}.pack`, `pack-${SHA}.idx`, `pack-${SHA}.keep`, 'tmp_pack_', 'tmp_pack_abc123.pack', 'tmp_pack_abc1234', 'tmp_pack_ab_123', 'tmp_obj_abc123', 'tmp_pack_abc123.lock', 'x_tmp_pack_abc123', 'multi-pack-index']) assert.ok(!at('pack', n), n);
  assert.ok(!at('tmp_pack_abc123') && !at('ab', 'tmp_obj_abc123') && !at('pack', 'sub', 'tmp_pack_abc123'));
});

test('w11147: files: the first day only logs, has a count of its own, and starts only once the files were looked at', async (t) => {
  const { c, s, kept } = deleting(t);
  const count = lookCount({ root: c.root }, '.files');
  await lookCount({ root: c.root }).write(FIRST_DAY_LOOKS);
  assert.equal(count.read(), 0);
  s.filesCount = count;
  const { f } = finder('end', 'set', s);
  const quiet = s.procs;
  s.procs = [...quiet, { pid: 9, ppid: 4, cmd: 'git fetch', name: 'git.exe', at: T }];
  await f.tick();
  assert.equal(count.read(), 0);
  s.procs = quiet;
  await count.write(FIRST_DAY_LOOKS - 1);
  const next = finder('end', 'set', s).f;
  await next.tick();
  await kept();
  assert.equal(count.read(), FIRST_DAY_LOOKS);
  s.now += 6 * 60 * 60_000;
  await next.tick();
  assert.ok(!(await c.found()).some((n) => n.startsWith('tmp_pack_')), s.lines.join('\n'));
});

test('w11147: files: a look that waits for a git to end is not counted once the last one is overdue', async (t) => {
  const { c, s } = deleting(t);
  const count = lookCount({ root: c.root }, '.files');
  s.filesCount = count;
  const { f } = finder('end', 'set', s);
  const quiet = s.procs;
  await f.tick();
  assert.equal(count.read(), 1);
  s.procs = [...quiet, { pid: 9, ppid: 4, cmd: 'git fetch', name: 'git.exe', at: T }];
  s.now += FILES_EVERY_MS - 1;
  await f.tick();
  assert.equal(count.read(), 2, 'not due yet: a git that runs changes nothing');
  s.now += 1;
  for (let i = 0; i < 3; i++) await f.tick();
  assert.equal(count.read(), 2);
  s.procs = quiet;
  await f.tick();
  assert.equal(count.read(), 3);
});

test('w11147: which programs count as a git', () => {
  for (const p of [{ name: 'git.exe', cmd: '' }, { name: 'git-remote-https.exe', cmd: 'x' }, { cmd: 'git gc' }, { cmd: '/usr/libexec/git-core/git-index-pack --stdin' }, { cmd: '/bin/sh /usr/lib/git-core/git-repack -d' }, { cmd: '/Applications/My App.app/git fetch' }]) assert.ok(isGit(p), JSON.stringify(p));
  for (const p of [{ name: 'GitHubDesktop.exe', cmd: 'git' }, { name: 'node.exe', cmd: 'node git' }, { cmd: 'node /x/github.js' }, { cmd: 'vim my-git' }]) assert.ok(!isGit(p), JSON.stringify(p));
});

// ---- with real programs

/** endGits' own reads, asked of the daemon where the worker fence refuses `ps`. */
function endReadsOf(platform: UnityPlatform): EndReads {
  const own = endReads(platform);
  return { command: (pid) => orDaemon(() => own.command(pid), async () => (await psTable()).find((p) => p.pid === pid)?.cmd ?? ''), inspect: testReaders(platform).inspect };
}

/** What `t` starts carries this worker's session: a helper whose git is gone is the worker's to the daemon by that alone. */
function asOwnSession(t: TestContext): void {
  if (!testWorker) return;
  const was = process.env.FF_SESSION_ID;
  process.env.FF_SESSION_ID = testWorker.session;
  t.after(() => {
    if (was === undefined) delete process.env.FF_SESSION_ID;
    else process.env.FF_SESSION_ID = was;
  });
}

/** A server that takes a request and never answers it: a fetch from it hangs in its helper. */
async function silent(t: TestContext) {
  const srv = http.createServer(() => {});
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const dir = tmpDir('w11147-');
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
    markDaemonGit(undefined);
  });
  execFileSync('git', ['init', '-q', dir]);
  const port = (srv.address() as AddressInfo).port;
  const alive = async (): Promise<number[]> => {
    if (isWindows) {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name like 'git%'" | Where-Object { $_.CommandLine -like '*:${port}/*' } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' });
      return out.split(/\s+/).filter(Boolean).map(Number);
    }
    return (await psTable()).filter((p) => p.cmd.includes(`:${port}/`) && /git/.test(p.cmd)).map((p) => p.pid);
  };
  return { dir, url: `http://127.0.0.1:${port}/x.git`, alive };
}

test('w11147: with real git, Windows: a git that ran out of time answers at once, and the finder\'s own reads prove its helpers abandoned and end them', { skip: !isWindows }, async (t) => {
  const { dir, url, alive } = await silent(t);
  markDaemonGit(dir);
  assert.equal((await run('git', ['-C', dir, 'fetch', '--quiet', url], { timeoutMs: 4_000 })).timedOut, true);
  await sleep(1_000);
  const left = (await alive());
  assert.ok(left.length >= 2, 'the fault: helpers outlive the git that ran out of time');
  const ps = execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; cmd = [string]$_.CommandLine } } | ConvertTo-Json -Compress'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const procs = JSON.parse(ps) as Proc[];
  const gits = procs.filter((p) => left.includes(p.pid));
  const unread = new Set<number>();
  // No `ci`: a CI runner's own processes carry its marks.
  const env = await readEnvs('win32', left, { git: true, unread });
  assert.equal(env.get(left[0]!)?.git, dir);
  const facts = new Map((await inspectProcs('win32', gits.flatMap((p) => [p.pid, p.ppid]))).map((f) => [f.pid, f]));
  const strip = new Map([...env].map(([pid, e]): [number, ProcEnv] => [pid, { git: e.git }])); // this test runs in a worker's shell
  const found = pickAbandoned(procs, facts, strip, unread, { root: dir, platform: 'win32', self: process.pid });
  assert.deepEqual(found.map((g) => g.pid).sort(), [...left].sort());
  assert.equal((await memoryOf('win32', left)).size, left.length);
  const other = await endGits('win32', found.map((g) => ({ ...g, startedAt: g.startedAt - 60_000 })));
  assert.ok([...other.values()].every((v) => /another process has its pid/.test(v)), JSON.stringify([...other]));
  assert.equal((await alive()).length, left.length);
  const did = await endGits('win32', found);
  assert.ok([...did.values()].every((v) => v === 'ended' || v === 'gone already'), JSON.stringify([...did]));
  assert.deepEqual((await alive()), []);
});

test('w11147: with real git, Windows: a call whose git something else ended has failed, whether or not its helpers are ended', { skip: !isWindows }, async (t) => {
  const { dir, url, alive } = await silent(t);
  const call = run('git', ['-C', dir, 'fetch', '--quiet', url], { timeoutMs: 60_000 });
  for (let i = 0; i < 40 && (await alive()).length < 3; i++) await sleep(250);
  const top = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='git.exe' AND ParentProcessId=${process.pid}" | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' }).trim();
  assert.match(top, /^\d+$/);
  process.kill(Number(top));
  await sleep(1_000);
  for (const pid of (await alive())) process.kill(pid);
  const r = await call;
  assert.notEqual(r.code, 0);
  assert.notEqual(r.timedOut, true);
});

/** The whole finder with its real reads: a living fetch stays, another daemon's stays, and what a killed git left is ended. */
async function foundAndEnded(t: TestContext, git: string) {
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux';
  const { dir, url, alive } = await silent(t);
  const read = testReaders(platform);
  const endRead = endReadsOf(platform);
  const envs = (pids: number[], unread: Set<number>) => testReaders(platform, { ...read, envs: (p) => readEnvs(platform, p, { git: true, unread }) }).envs(pids);
  asOwnSession(t);
  const mark = gitMark({ root: dir })!;
  markDaemonGit(mark);
  const lines: string[] = [];
  let skew = 0;
  const made = (root: string) =>
    new AbandonedGitFinder({
      platform,
      root,
      self: process.pid,
      mode: () => 'end',
      filesMode: () => 'log',
      filesCount: { read: () => 0, write: () => {} },
      installRoot: '',
      stranger: () => undefined,
      count: 'set',
      procs: () => read.procs(),
      freshProcs: () => read.procs(),
      partial: async () => ({ read: true }),
      inspect: (pids) => read.inspect(pids),
      // This test may run in a worker's shell: only its session is left out.
      envs: async (pids, unread) => new Map([...(await envs(pids, unread))].map(([pid, e]): [number, ProcEnv] => [pid, { git: e.git }])),
      memory: (pids) => memoryOf(platform, pids),
      end: (gits) => endGits(platform, gits, endRead),
      clones: async () => [],
      now: () => Date.now() + skew,
      log: (l) => lines.push(l),
    });
  const twice = async (f: AbandonedGitFinder) => {
    await f.tick();
    skew += GRACE_MS;
    await f.tick();
  };
  // A timeout first, as run() gives it. Here it is a SIGTERM, on which git may end its own helpers.
  assert.equal((await run(git, ['-C', dir, 'fetch', '--quiet', url], { timeoutMs: 3_000 })).timedOut, true);
  await sleep(1_000);
  t.diagnostic(`left by a timeout: ${(await alive()).length}`);
  await twice(made(mark));
  for (let i = 0; i < 40 && (await alive()).length; i++) await sleep(250);
  assert.deepEqual((await alive()), [], lines.join('\n'));
  // Then a git that gets no chance to: killed as by a crash or for want of memory.
  const call = run(git, ['-C', dir, 'fetch', '--quiet', url], { timeoutMs: 120_000 });
  const top = async (): Promise<number[]> => (await psTable()).filter((p) => p.ppid === process.pid && p.cmd.split(/\s+/).includes(url)).map((p) => p.pid);
  let all: number[] = [];
  for (let i = 0, same = 0; i < 60 && same < 6; i++) {
    await sleep(250);
    const now = (await alive());
    same = now.length >= 2 && now.join() === all.join() ? same + 1 : 0;
    all = now;
  }
  assert.ok(all.length >= 2, `the fetch and its helper run: ${all.join(' ')}`);
  lines.length = 0;
  await twice(made(mark));
  assert.deepEqual((await alive()), all, `a fetch the daemon waits on is kept: ${lines.join('\n')}`);
  const tops = await top();
  assert.equal(tops.length, 1);
  process.kill(tops[0]!, 'SIGKILL');
  await sleep(1_000);
  const left = (await alive());
  assert.ok(left.length >= 1, 'a killed git leaves its helpers');
  await twice(made(`${mark}-other`));
  assert.deepEqual((await alive()), left, "another daemon's finder keeps them");
  const cmds = new Map((await read.procs()).map((p) => [p.pid, p.cmd]));
  const seen = (await read.inspect(left)).map((p) => ({ pid: p.pid, startedAt: p.startedAt!, sub: 'remote-http', cmd: cmds.get(p.pid)! }));
  assert.equal(seen.length, left.length);
  const other = await endGits(platform, seen.map((g) => ({ ...g, startedAt: g.startedAt - 60_000 })), endRead);
  await sleep(500);
  assert.deepEqual((await alive()), left, 'one that started at another time is another process, and is kept');
  assert.ok(other.size === left.length && [...other.values()].every((v) => /^kept: another process has its pid now, or its start/.test(v)), JSON.stringify([...other]));
  await twice(made(mark));
  for (let i = 0; i < 40 && (await alive()).length; i++) await sleep(250);
  t.diagnostic(lines.join('\n'));
  assert.deepEqual((await alive()), [], `what is left is ended: ${lines.join('\n') || 'nothing was found'}`);
  assert.ok(lines.some((l) => /abandoned git: asked to end: remote-http/.test(l)), lines.join('\n'));
  assert.notEqual((await call).code, 0);
}

test('w11147: with real git, off Windows: what is left of a cut-off fetch is found and ended', { skip: isWindows }, (t) => foundAndEnded(t, 'git'));

test("w11147: with real git, off Windows: the same with Apple's git", { skip: process.platform !== 'darwin' }, (t) => foundAndEnded(t, '/usr/bin/git'));

test('w11147: run() marks the git it starts, and no other program, with the daemon\'s folder', async (t) => {
  t.after(() => markDaemonGit(undefined));
  markDaemonGit(gitMark({ root: '/w root' }));
  const node = await run(process.execPath, ['-p', `String(process.env.${DAEMON_GIT_ENV})`]);
  assert.equal(node.stdout.trim(), 'undefined');
  const git = await run('git', ['-c', `alias.w=!echo "$${DAEMON_GIT_ENV}"`, 'w']);
  if (git.code === 0) assert.equal(git.stdout.trim(), '/w%20root');
  else assert.match(git.stderr, /refused/);
});

test("a project's own daemon looks for its own git, though its leftover reaper is off", () => {
  const parent = { portalUrl: 'https://x', id: 'beast', token: 't', root: 'F:\\ffw', repoPath: 'F:\\ffw\\repo' } as DaemonConfig;
  const child = childConfig(parent, 'math-factory', 2, 'F:\\ff-math-factory');
  assert.equal(child.leftovers, false);
  assert.equal(abandonedGitNotLooked(child), undefined);
  assert.match(abandonedGitNotLooked({}) ?? '', /no install folder/);
  // The timer itself: behind the finder alone, never behind `leftovers` again.
  const timer = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8').split('\n').find((l) => l.includes("timerFn('abandonedGit.tick'"));
  assert.match(timer ?? '', /if \(this\.abandonedGit\) this\.timers/);
});
