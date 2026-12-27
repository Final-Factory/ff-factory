/** w10985: a closed worker's folder a clean-up pass leaves always says why. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { listedFirst, runCleanup } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { ClosedKeptLog, KEPT_LINES, notClosedWhy, perWorkerFolder } from '../machine/closedKeptLog.ts';
import { cleanupPass } from './staleOutput.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const git = (cwd: string, email: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: email } });

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10985k-')));
  const session = path.join(root, 'tmp', 'ffa-c6860ae7');
  const locked = path.join(session, 'w6998-lHpThG.ffclean-1', 'stuck');
  t.after(() => {
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const clone = path.join(session, 'real');
  fs.mkdirSync(clone, { recursive: true });
  git(clone, 'person@example.com', 'init', '-q');
  git(clone, 'person@example.com', 'commit', '-q', '--allow-empty', '-m', 'work');
  const plan = (o: { procs?: { pid: number; ppid: number; cmd: string }[]; noProcs?: boolean; inUse?: string[]; closed?: string[]; now?: number; scope?: 'cargo-cap' } = {}) =>
    planInstallLeftovers({
      root,
      sandboxes: [],
      tempRoots: [path.join(root, 'tmp')],
      guard: { keep: [path.join(root, 'tmp')], inUse: o.inUse ?? [], home: path.join(root, 'no-home') },
      procs: o.noProcs ? undefined : (o.procs ?? []),
      closed: o.closed ?? [session],
      now: o.now ?? Date.now() + 86_400_000,
      ...(o.scope ? { scope: o.scope } : {}),
    } as unknown as Parameters<typeof planInstallLeftovers>[0]);
  return { root, session, clone, locked, plan };
}

test('w10985: each check that keeps a closed worker\'s folder is named', async (t) => {
  const w = world(t);
  for (const scope of [undefined, 'cargo-cap'] as const) {
    const why = async (o: Parameters<typeof w.plan>[0]) => (await w.plan({ ...o, scope })).closedKept ?? [];
    const only = async (o: Parameters<typeof w.plan>[0], at: string, re: RegExp) => {
      const k = await why(o);
      assert.deepEqual(k.map((x) => x.path), [at], `${scope}: ${JSON.stringify(k)}`);
      assert.match(k[0]!.why, re);
    };
    await only({ procs: [{ pid: 41, ppid: 1, cmd: `node ${w.session}/x.ts` }] }, w.session, /process 41 names it: node /);
    // A command line is masked before it is cut, so no part of a token is left at the cut.
    await only({ procs: [{ pid: 41, ppid: 1, cmd: `node ${w.session}/x.ts ${'x'.repeat(Math.max(0, 140 - w.session.length))} ${'ghp_' + 'a'.repeat(36)}` }] }, w.session, /^(?!.*ghp_a)process 41 names it: node /);
    await only({ noProcs: true }, w.session, /processes could not be listed/);
    await only({ inUse: [w.session] }, w.session, /in use/);
    await only({ now: Date.now() }, w.session, /changed recently/); // the whole folder waits (w11194)
    await only({}, w.clone, /work that may be nowhere else/);
    assert.deepEqual(await why({ closed: [] }), [], 'a worker that is not closed is not said here');
  }
});

/** What goes from any closed worker's folder: a loose file would keep it (w11679). */
function cacheFile(dir: string): void {
  fs.mkdirSync(path.join(dir, 'node-compile-cache'));
  fs.writeFileSync(path.join(dir, 'node-compile-cache', 'a'), 'a');
}

test('w10985: a folder that goes is not also said to stay', async (t) => {
  const w = world(t);
  fs.rmSync(w.clone, { recursive: true, force: true });
  cacheFile(w.session);
  const p = await w.plan();
  assert.deepEqual(p.items.map((i) => i.path), [w.session]);
  assert.deepEqual(p.closedKept, []);
});

test('w10985: a folder that cannot be read says so, and what lies beside it still goes', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = world(t);
  fs.rmSync(w.clone, { recursive: true, force: true });
  fs.mkdirSync(w.locked, { recursive: true });
  cacheFile(w.session);
  fs.chmodSync(w.locked, 0);
  const p = await w.plan();
  assert.deepEqual(p.items.map((i) => i.path), [path.join(w.session, 'node-compile-cache')]);
  assert.deepEqual(p.closedKept, [{ path: w.locked, why: 'a folder in it could not be read' }]);
  assert.deepEqual(p.listed.map((l) => l.path), [w.locked]);
});

test('w10985: what is inside the install folder is listed before what no pass may remove', () => {
  const at = (p: string) => ({ path: path.resolve('/x', p) });
  const outside = Array.from({ length: 60 }, (_, i) => at(`home/${i}`));
  const got = listedFirst([...outside, at('ffw/tmp/ffa-1')], path.resolve('/x', 'ffw')).slice(0, 50);
  assert.deepEqual(got[0], at('ffw/tmp/ffa-1'));
  assert.deepEqual(got[1], outside[0]);
  assert.deepEqual(listedFirst(outside, undefined), outside);
});

test('w10985: the log says each reason once, again when it changes, and never drops one', () => {
  const lines: string[] = [];
  const log = new ClosedKeptLog((l) => lines.push(l));
  const say = (why: string, kind = 'plan') => log.note(kind, [{ path: '/a', why }], 'a folder');
  say('process 41 names it');
  say('process 97 names it');
  assert.equal(lines.length, 1);
  log.note('failed', [], 'a folder');
  say('process 97 names it');
  assert.equal(lines.length, 1, 'another list does not clear it');
  say('changed recently');
  assert.equal(lines.length, 2);
  log.note('plan', [], 'a folder');
  say('changed recently');
  assert.equal(lines.length, 3, 'gone, and back');
  say('process 41 names it');
  say('changed recently');
  say('process 41 names it');
  assert.equal(lines.length, 4, 'two reasons taking turns are said once each');
  lines.length = 0;
  const many = Array.from({ length: KEPT_LINES + 5 }, (_, i) => ({ path: `/m${i}`, why: 'x' }));
  log.note('plan', many, 'a folder');
  assert.equal(lines.length, KEPT_LINES + 1);
  assert.match(lines.at(-1)!, /5 more stay/);
  log.note('plan', many, 'a folder');
  assert.equal(lines.length, KEPT_LINES + 6);
});

test('w10985: an old folder whose worker is not judged closed says what holds it', () => {
  assert.equal(notClosedWhy({ used: true, resumable: true, host: { look: 'alive', pid: 1 } }), undefined);
  assert.match(notClosedWhy({ used: false, resumable: false, host: { look: 'stale', pid: 41 } })!, /looks stale \(process 41 runs\)/);
  assert.match(notClosedWhy({ used: false, resumable: true })!, /may come back/);
  assert.equal(notClosedWhy({ used: false, resumable: false, host: { look: 'gone', pid: 41 } }), undefined, 'judged closed');
  assert.equal(notClosedWhy({ used: false, resumable: false }), undefined);
});

test('w10985: one line for each worker, and one that just finished never takes the line of a stuck one', () => {
  const tmp = path.resolve('/x/ffa-outer/tmp');
  const at = (...p: string[]) => path.join(tmp, ...p);
  const recent = Array.from({ length: 60 }, (_, i) => ({ path: at('ffa-new', `${i}.txt`), why: 'changed recently' }));
  const stuck = Array.from({ length: 5 }, (_, i) => ({ path: at('ffa-old.ffclean-12', 'a', `${i}`), why: 'unpushed' }));
  const got = perWorkerFolder([...recent, ...stuck], [tmp]);
  assert.deepEqual(got.map((g) => g.path), [at('ffa-old'), at('ffa-new')]);
  assert.match(got[0]!.why, /^a[\\/]0: unpushed; a[\\/]1: unpushed; a[\\/]2: unpushed; and 2 more in it$/);
  assert.equal(got[1]!.why, 'something in it changed recently');
});

/** The daemon's own methods on a planted install, without its constructor: nothing of this computer is started or read. */
function bareDaemon(root: string, known: string[]) {
  const lines: string[] = [];
  const d = Object.create(Daemon.prototype) as Record<string, unknown>;
  const fields = { welcomed: true, owners: {}, resumable: new Set(), entries: new Map(), portalSessions: new Set(known), partKnown: new Set(), strangers: new Set(), removedHere: new Set(), rootPeers: { view: () => undefined }, mayReturn: new Set(), wakes: new Map(), sending: new Map(), hostSessions: new Map(), hosted: true, cfg: { root, tempDir: path.join(root, 'tmp'), appDir: path.join(root, 'daemon') }, closedKeptLog: new ClosedKeptLog((l) => lines.push(l)), mediumFolders: () => ({ lines: [] }) };
  for (const [k, value] of Object.entries(fields)) Object.defineProperty(d, k, { value, writable: true });
  return { lines, d: d as unknown as { noteNotRemoved(i: { path: string; why: string }[]): void; noteFfuBusy(p: object): object; resumable: Set<string> } };
}

test('w10985: a closed worker\'s whole folder that could not be deleted is logged by its pass, after any number of others', async (t) => {
  const w = world(t);
  const { lines, d } = bareDaemon(w.root, [path.basename(w.session).slice(4)]);
  const tmp = path.join(w.root, 'tmp');
  const others = Array.from({ length: 60 }, (_, i) => path.join(tmp, `other${i}.ffclean-1`));
  for (const o of others) fs.mkdirSync(o);
  fs.rmSync(w.clone, { recursive: true, force: true });
  fs.writeFileSync(path.join(w.session, 'a.txt'), 'a');
  const rm = fs.promises.rm;
  t.after(() => void (fs.promises.rm = rm));
  fs.promises.rm = async () => {
    throw Object.assign(new Error('planted'), { code: 'EPERM' });
  };
  const guard = { keep: [tmp], inUse: [], home: path.join(w.root, 'no-home') };
  const items = [...others, w.session].map((p) => ({ path: p, rule: 'x', why: 'x', base: tmp }));
  const pass = () => cleanupPass({ opts: { stale: false, dryRun: false }, guard, mode: 'on', regular: async () => items as never, stale: async () => ({ items: [], listed: [] }), notRemoved: (i) => d.noteNotRemoved(i) });
  await pass();
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(lines[0]!.includes(`not removed: ${w.session} stays: `), lines[0]);
  assert.match(lines[0]!, /EPERM/);
  // The next pass meets it under the name its removal gave it: the same folder and reason, not said again.
  const left = fs.readdirSync(tmp).filter((n) => /^ffa-.*ffclean/.test(n)).map((n) => path.join(tmp, n));
  assert.equal(left.length, 1);
  const again = await runCleanup([{ path: left[0]!, rule: 'x', why: 'x', base: tmp }] as never, guard);
  assert.equal(again.failed.length, 1);
  d.noteNotRemoved(again.failed);
  assert.equal(lines.length, 1, lines.join('\n'));
});

test('w10985: a folder dropped because a low-disk rule judges something in it is logged', async (t) => {
  const w = world(t);
  const said: { path: string }[] = [];
  await cleanupPass({
    opts: { stale: false, dryRun: false },
    guard: { keep: [], inUse: [], home: path.join(w.root, 'no-home') },
    mode: 'on',
    regular: async () => [{ path: w.session, rule: 'x', why: 'x', base: path.dirname(w.session) }] as never,
    stale: async () => ({ items: [], listed: [] }),
    own: { plan: async () => ({ items: [], listed: [{ path: w.clone, why: 'uncommitted' }] }) as never, run: async () => ({ removed: [], failed: [], bytes: 0 }) },
    notRemoved: (i) => said.push(...i),
  });
  assert.deepEqual(said.map((s) => s.path), [w.session]);
  assert.ok(fs.existsSync(w.clone));
});

test('w10985: the daemon says why an old folder is not judged, and says nothing of one that is judged closed', (t) => {
  const w = world(t);
  const { lines, d } = bareDaemon(w.root, [path.basename(w.session).slice(4)]);
  const old = Date.now() / 1000 - 10 * 86_400;
  // A host folder with nothing in it for ten days: the worker is judged closed, so "not judged closed" would be false.
  const host = path.join(w.root, 'daemon', 'hosts', path.basename(w.session).slice(4));
  fs.mkdirSync(host, { recursive: true });
  for (const p of [host, w.session]) fs.utimesSync(p, old, old);
  d.noteFfuBusy({ closedKept: [] });
  assert.deepEqual(lines, []);
  d.resumable.add(path.basename(w.session).slice(4));
  d.noteFfuBusy({ closedKept: [] });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /not judged closed/);
});

test('w10985: the scripts CI runs before npm ci still load without a package', () => {
  // A script that imports the clean-up must not reach the agent SDK through it (the commit identity check, #2605).
  const root = path.resolve(import.meta.dirname, '..');
  const seen = new Set([path.join(root, 'scripts/check-identity.ts')]);
  for (const f of seen) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)) {
      const x = m[1]!;
      assert.ok(x.startsWith('.') || x.startsWith('node:'), `${path.relative(root, f)} imports the package ${x}`);
      if (x.startsWith('.')) seen.add(path.resolve(path.dirname(f), x));
    }
  }
  assert.ok(seen.size > 3);
});
