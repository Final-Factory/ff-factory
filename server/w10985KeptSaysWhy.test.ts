/** w10985: a closed worker's folder a clean-up pass leaves always says why. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listedFirst } from './cleanup.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { ClosedKeptLog, KEPT_LINES, notClosedWhy } from '../machine/closedKeptLog.ts';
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
    await only({ now: Date.now() }, w.clone, /changed recently/);
    await only({}, w.clone, /commits on no remote/);
    assert.deepEqual(await why({ closed: [] }), [], 'a worker that is not closed is not said here');
  }
});

test('w10985: a folder that goes is not also said to stay', async (t) => {
  const w = world(t);
  fs.rmSync(w.clone, { recursive: true, force: true });
  fs.writeFileSync(path.join(w.session, 'a.txt'), 'a');
  const p = await w.plan();
  assert.deepEqual(p.items.map((i) => i.path), [w.session]);
  assert.deepEqual(p.closedKept, []);
});

test('w10985: a folder that cannot be read says so, and what lies beside it still goes', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const w = world(t);
  fs.rmSync(w.clone, { recursive: true, force: true });
  fs.mkdirSync(w.locked, { recursive: true });
  fs.writeFileSync(path.join(w.session, 'a.txt'), 'a');
  fs.chmodSync(w.locked, 0);
  const p = await w.plan();
  assert.deepEqual(p.items.map((i) => i.path), [path.join(w.session, 'a.txt')]);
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
