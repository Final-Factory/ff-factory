/** w11194: a locked folder that only a program of ours fills holds no clone back, by its exact place; every other one still does. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { borrowedBySaid, Borrowers, holdsNoClone } from './borrowers.ts';
import { clearShut, openShut } from '../machine/shutFolders.ts';
import { LightFolders, type GitRun } from '../machine/lightFolders.ts';
import { run as runProgram } from './proc.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

const PG = 'ffu-runners/ffu-lothdesktop-1/_work/_tool/ffu-ci/.postgres-18.7.0.unreadable.QR1xNu/share';
const KNOWN = ['steam/home', PG];
/** Each a small step from a known one: a rule any looser would let it by. */
const HOLDS = [
  'steam/homes', 'steam/home2', 'steam', 'steam/staging', 'x/steam/home', 'sandboxes/steam/home', 'tmp/ffa-0a1b2c3d/steam/home', 'steam/home/clone',
  path.posix.dirname(PG), `${PG}/clone`, `${path.posix.dirname(PG)}/lib`, PG.replace('.unreadable', ''), PG.replace('QR1xNu', 'QR1xNu2'), PG.replace('.postgres-18.7.0.unreadable.QR1xNu', 'postgres-18.7.0'),
  PG.replace('_tool', 'ffu'), PG.replace('ffu-ci/', 'other/'), PG.replace('ffu-runners/', ''), `tmp/ffa-0a1b2c3d/${PG}`, PG.replace('ffu-lothdesktop-1', 'a/b'),
  'tmp/home', 'Steam/Home', 'steam/Home', 'steam/xhome', 'steam/x/home', PG.replace('share', 'SHARE'), PG.replace('ffu-runners', 'tmp'), PG.replace('_work', 'work'), PG.replace('.postgres', 'xpostgres'),
  PG.replace('.postgres', 'postgres'), PG.replace('.postgres', '..postgres'), PG.replace('18.7.0', 'abc'), PG.replace('18.7.0', '18.'), PG.replace('QR1xNu', 'QR1xN'), PG.replace('QR1xNu', 'QR.xNu'),
];

/** An install folder with a clone, all pushed, in a finished agent's light folder. `shut`: the folders this user may not list. */
function place(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11194k-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'install');
  const origin = path.join(root, 'origin.git');
  const clone = path.join(install, 'sandboxes', 'agent-work', 'agent6', 'repo');
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(clone, 'push', '-q', 'origin', 'HEAD:main');
  const at = (rel: string) => path.join(install, ...rel.split('/'));
  const shut = new Set<string>();
  const lock = (rel: string) => (fs.mkdirSync(at(rel), { recursive: true }), shut.add(at(rel)));
  const log: string[] = [];
  const listed: string[] = [];
  const readdir = async (dir: string) => {
    listed.push(dir);
    if (shut.has(dir)) throw Object.assign(new Error('no'), { code: process.platform === 'win32' ? 'EPERM' : 'EACCES' });
    return fs.promises.readdir(dir, { withFileTypes: true });
  };
  const look = (o: { install?: string } = { install }) => new Borrowers({ roots: () => [install, path.join(install, 'tmp')], install: () => o.install, readdir, log: (l) => log.push(l) });
  return { root, install, clone, at, shut, lock, log, listed, look, readdir };
}

test('w11194: a folder is known to hold no clone by its exact place below the install folder', () => {
  const install = path.resolve('/ffw');
  for (const rel of KNOWN) {
    assert.ok(holdsNoClone(path.join(install, rel), install), rel);
    assert.ok(!holdsNoClone(path.join(install, rel), undefined), 'the install folder is not known');
    assert.ok(!holdsNoClone(path.join(path.resolve('/other'), rel), install), rel);
  }
  for (const rel of HOLDS) assert.ok(!holdsNoClone(path.join(install, rel), install), rel);
});

test('w11194: the known folders hold back no clone, both looks pass them over, and the log names them', async (t) => {
  const w = place(t);
  for (const rel of KNOWN) w.lock(rel);
  const b = w.look();
  assert.equal(await b.of(w.clone), undefined);
  for (const rel of KNOWN) assert.equal(w.listed.filter((d) => d === w.at(rel)).length, 2, 'the look, and the fresh one before a delete');
  assert.match(w.log[0]!, /2 folders that cannot be listed were passed over unopened/);
  for (const rel of KNOWN) assert.ok(w.log[0]!.includes(w.at(rel)));
  assert.deepEqual((await b.repos()).shut, undefined, 'so nothing asks to open or remove them');
  assert.deepEqual(b.said?.cut, undefined);
  assert.equal((await b.repos()).cut, undefined);
  assert.match((await w.look({}).of(w.clone))!.why, /could not be read/, 'without a known install folder each holds');
});

test('w11194: any other locked folder beside them still holds every clone', async (t) => {
  const w = place(t);
  for (const rel of KNOWN) w.lock(rel);
  for (const rel of ['tmp/ffa-0a1b2c3d/steam/home', `${path.posix.dirname(PG)}/lib`, 'steam/staging']) {
    w.lock(rel);
    const b = w.look();
    assert.match((await b.of(w.clone))!.why, /cannot be told whether another clone borrows/, rel);
    assert.deepEqual((await b.repos()).shut, [w.at(rel)]);
    w.shut.delete(w.at(rel));
  }
});

test('w11194: a known folder that can be listed is looked through like any other, and a clone in it keeps its lender', async (t) => {
  const w = place(t);
  fs.mkdirSync(w.at('steam/home'), { recursive: true });
  const borrower = w.at('steam/home/clone');
  git(w.root, 'clone', '-q', '--shared', w.clone, borrower);
  const kept = await w.look().of(w.clone);
  assert.deepEqual(kept?.by, [borrower]);
});

test('w11194: a clone whose worktree is in a known folder stays', async (t) => {
  const w = place(t);
  fs.mkdirSync(w.at('steam/home'), { recursive: true });
  git(w.clone, 'worktree', 'add', '-q', '--detach', w.at('steam/home/tree'));
  w.lock('steam/home');
  const b = w.look();
  assert.ok((await b.of(w.clone))?.why);
  assert.equal(b.said?.cut, undefined);
  assert.match((await borrowedBySaid(w.clone, b.said))!, /a worktree elsewhere needs/, 'and ff-leftovers is told the same');
  git(w.clone, 'worktree', 'remove', '--force', w.at('steam/home/tree'));
  assert.equal(await borrowedBySaid(w.clone, b.said), undefined);
});

test('w11194: a folder that has a known one in it does not go with it', async (t) => {
  const w = place(t);
  w.lock(PG);
  // The look of the item itself reads the disk as it is, so here it is given the same refusal.
  const real = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (async (dir: string, o: never) => (w.shut.has(dir) ? w.readdir(dir) : real(dir, o))) as never);
  assert.match((await w.look().of(w.at('ffu-runners')))!.why, /share in it could not be read/);
});

test('w11194: a known folder is given no rights and is not removed, empty or not', async (t) => {
  const w = place(t);
  w.lock('steam/home');
  w.lock(PG);
  const asked: string[] = [];
  const helper = async (paths: string[]) => (asked.push(...paths), paths.map(() => 'granted'));
  const deps = { root: w.install, tempRoots: [path.join(w.install, 'tmp')], guard: () => undefined, helper, log: () => {}, asked: new Map(), now: () => Date.now() + 48 * 3_600_000 } as unknown as Parameters<typeof openShut>[1];
  // Even when named outright, not only since the look leaves them out.
  assert.deepEqual(await clearShut(KNOWN.map(w.at), deps), []);
  await openShut(KNOWN.map(w.at), deps);
  assert.deepEqual(asked, []);
  for (const rel of KNOWN) assert.ok(fs.existsSync(w.at(rel)));
});

test('w11194: a finished agent\'s light folder goes with only the known folders locked, and stays with unpushed work', async (t) => {
  const w = place(t);
  for (const rel of KNOWN) w.lock(rel);
  // Its remote answers under a network address: one on this computer saves nothing (w11285).
  const asNetwork: GitRun = async (cwd, a, env) => (a[0] === 'remote' && a[1] === 'get-url' ? { code: 0, stdout: 'https://example.com/o/r.git\n', stderr: '' } : runProgram('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } }));
  const light = () => new LightFolders({ root: () => path.join(w.install, 'sandboxes'), git: asNetwork, places: async () => [], borrowers: w.look() });
  git(w.clone, 'commit', '-q', '--allow-empty', '-m', 'unpushed');
  await assert.rejects(light().remove('agent6'), /holds work its remotes lack/);
  assert.ok(fs.existsSync(w.clone));
  git(w.clone, 'push', '-q', 'origin', 'HEAD:main');
  await light().remove('agent6');
  assert.ok(!fs.existsSync(w.clone));
});
