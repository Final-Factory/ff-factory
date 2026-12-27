// w11565: a project's cell reaches GitHub with its own vault (base clone, memory push), says when its base clone is not
// fetched, finishes a merge it was stopped in, and only Final Factory's own portal looks after the game repositories' CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchBaseClone } from './baseFetch.ts';
import { BaseFetchAlert, refreshMinutesOf, refreshTick } from './baseRefresh.ts';
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import { ownsGameCi, type Config } from './config.ts';
import { GithubTokens, portalFromVault } from './githubTokens.ts';
import type { RawGit } from './isolatedFetch.ts';
import { memoryBranchOf, versionMemory } from './memoryGit.ts';
import { mergeOnGreenArm, putRequests, setup } from './orchestratorsTestKit.ts';
import { githubHttpsRepo, portalGitAccess } from './portalGit.ts';
import { Vault, newKeyText } from './vault.ts';
import type { RunResult } from './proc.ts';
import type { UserInfo } from '../shared/types.ts';

type T = { after: (fn: () => void) => void };
const LOTH = ['github', '_pat_', 'l'.repeat(40)].join(''); // put together at run time, so no scanner takes it for a real one
const CELL = { cellMode: { project: 'final-factory' }, machines: {} } as unknown as Config;
const GITHUB = 'https://github.com/Final-Factory/FinalFactory.git';

const tmp = (t: T) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11565-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};

function tokens(t: T, cfg: Config, entry = true) {
  const dir = tmp(t);
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  if (entry) vault.add({ name: 'vault-lothsahn-github', kind: 'github', value: LOTH, owner: 'lothsahn', share: 'owner' });
  return new GithubTokens({ vault: () => vault, cfg, payer: () => 'lothsahn' });
}

// ---------------------------------------------------------------------------------------------- the credential

test('githubHttpsRepo names a GitHub https repository and nothing else', () => {
  assert.equal(githubHttpsRepo(GITHUB), 'Final-Factory/FinalFactory');
  assert.equal(githubHttpsRepo('https://github.com/Final-Factory/ffu'), 'Final-Factory/ffu');
  for (const url of ['git@github.com:Final-Factory/ffu.git', 'https://github.com.evil.example/a/b', 'https://example.com/github.com/a/b', '/srv/a/b.git', 'http://github.com/a/b']) assert.equal(githubHttpsRepo(url), undefined, url);
});

test('a cell\'s git uses its vault\'s token; the main portal\'s keeps the account\'s own login', (t) => {
  const cell = portalGitAccess(GITHUB, {}, tokens(t, CELL));
  assert.equal(cell.env.GH_TOKEN, LOTH);
  assert.equal(cell.missing, undefined);
  assert.ok(Number(cell.env.GIT_CONFIG_COUNT) > 0, 'a credential helper that answers with it');
  assert.ok(!Object.entries(cell.env).some(([k, v]) => k !== 'GH_TOKEN' && v.includes(LOTH)), 'the token is in GH_TOKEN alone');
  assert.deepEqual(portalGitAccess('git@github.com:Final-Factory/ffu.git', {}, tokens(t, CELL)), { env: {} });
  assert.deepEqual(portalGitAccess(GITHUB, {}, tokens(t, { machines: {} } as Config)), { env: {} }, 'the main portal');
  assert.deepEqual(portalGitAccess(GITHUB, {}, undefined), { env: {} }, 'no vault yet');
  assert.equal(portalFromVault(CELL), true);
  assert.equal(portalFromVault({ machines: {} } as Config), false);
});

test('a cell whose vault has no GitHub token says so, and lends itself nothing else', (t) => {
  const a = portalGitAccess(GITHUB, {}, tokens(t, CELL, false));
  assert.deepEqual(a.env, {});
  assert.match(a.missing!, /no usable GitHub token for lothsahn/);
});

test('the base clone\'s fetch alone gets the token, in its environment and never in its arguments', async (t) => {
  const dir = tmp(t);
  const basePath = path.join(dir, 'base');
  fs.mkdirSync(path.join(basePath, '.git'), { recursive: true });
  const calls: { args: string[]; token?: string }[] = [];
  let answer: RunResult = { code: 0, stdout: '', stderr: '' };
  const raw: RawGit = async (args, x = {}) => {
    calls.push({ args, token: x.env?.GH_TOKEN });
    const sub = args[0] === '--git-dir' ? args.slice(2) : args;
    if (sub[0] === 'remote') return { code: 0, stdout: sub.length === 1 ? 'origin\n' : `${GITHUB}\n`, stderr: '' };
    if (sub[0] === 'init') {
      fs.mkdirSync(sub.at(-1)!, { recursive: true });
      fs.writeFileSync(path.join(sub.at(-1)!, 'HEAD'), 'ref: refs/heads/master\n');
    }
    return args.includes('fetch') ? answer : { code: 0, stdout: '', stderr: '' };
  };
  const o = { basePath, dataDir: path.join(dir, 'data'), what: 'the base refresh', raw, warn: () => {} };
  assert.equal((await fetchBaseClone({ ...o, access: () => ({ env: { GH_TOKEN: LOTH } }) })).code, 0);
  assert.deepEqual(calls.filter((c) => c.token).map((c) => c.args.includes('fetch')), [true], 'one call with it: the fetch');
  assert.ok(!calls.some((c) => c.args.join(' ').includes(LOTH)));
  answer = { code: 128, stdout: '', stderr: "fatal: could not read Username for 'https://github.com'" };
  const r = await fetchBaseClone({ ...o, access: () => ({ env: {}, missing: 'no token in the vault' }) });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /\(no token in the vault\)/);
});

// ---------------------------------------------------------------------------------------------- the hour's alert

test('a base clone not fetched for an hour is said once, over a restart too, and so is its recovery', async (t) => {
  const dataDir = tmp(t);
  let now = Date.parse('2026-12-26T04:00:00Z');
  const said: string[] = [];
  const start = () => new BaseFetchAlert({ dataDir, now: () => now, notice: (title, body) => said.push(`${title}: ${body}`) });
  let a = start();
  await a.fetched();
  for (let i = 0; i < 3; i++) (now += 15 * 60_000), await a.failed('fetch failed: no login');
  assert.deepEqual(said, [], '45 minutes');
  a = start(); // restarted
  now += 15 * 60_000;
  await a.failed('fetch failed: no login');
  assert.equal(said.length, 1);
  assert.match(said[0], /^The base clone is not being refreshed: No refresh has worked for 60 minutes.*fetch failed: no login/);
  now += 15 * 60_000;
  await start().failed('fetch failed: no login');
  assert.equal(said.length, 1, 'once');
  await a.fetched();
  assert.match(said[1], /^The base clone is refreshed again/);
  await a.fetched();
  assert.equal(said.length, 2);
});

test('a clone that never fetched counts from its first failure', async (t) => {
  let now = Date.parse('2026-12-26T04:00:00Z');
  const said: string[] = [];
  const a = new BaseFetchAlert({ dataDir: tmp(t), now: () => now, notice: (title) => said.push(title) });
  await a.failed('x');
  assert.equal(said.length, 0);
  now += 60 * 60_000;
  await a.failed('x');
  assert.deepEqual(said, ['The base clone is not being refreshed']);
});

test('what counts as a failed fetch, and what is only logged', async () => {
  const got: string[] = [];
  const alert = { fetched: () => got.push('ok'), failed: () => got.push('failed') };
  const cfg = { repo: { basePath: '/b', url: GITHUB }, defaultBase: 'origin/develop', dataDir: '/d' };
  assert.equal(await refreshTick(cfg, alert, async () => 'fetch failed: no login'), 'base clone: fetch failed: no login');
  assert.equal(await refreshTick(cfg, alert, async () => 'already at origin/develop (abc)'), undefined);
  await refreshTick(cfg, alert, async () => 'the base clone has modified files: HEAD left where it is');
  await refreshTick(cfg, alert, async () => 'no base clone at /b');
  await refreshTick(cfg, alert, async () => Promise.reject(new Error('boom')));
  assert.deepEqual(got, ['failed', 'ok', 'ok', 'failed', 'failed']);
  assert.equal(await refreshTick({ ...cfg, repo: { basePath: '/b' } }, alert, async () => 'no base clone at /b'), undefined, 'a project with no repository');
  assert.equal(got.length, 5);
  // Fetched, but HEAD could not move: the orchestrators read old code all the same.
  for (const line of ['checkout of origin/develop failed: x', 'git status failed: x', 'modified files could not be saved aside, HEAD left where it is: x']) await refreshTick(cfg, alert, async () => line);
  assert.deepEqual(got.slice(5), ['failed', 'failed', 'failed']);
});

test('a cell refreshes its own base clone even where its config says 0, as cells made before did', () => {
  assert.equal(refreshMinutesOf({ repo: { refreshMinutes: 0 } }), 0);
  assert.equal(refreshMinutesOf({ repo: { refreshMinutes: 0 }, cellMode: CELL.cellMode }), 15);
  assert.equal(refreshMinutesOf({ repo: { refreshMinutes: 5 }, cellMode: CELL.cellMode }), 5);
});

// ---------------------------------------------------------------------------------------------- the memory

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('a cell\'s memory, a copy of the main portal\'s that both went on committing to, goes to its own branch', async (t) => {
  const dir = tmp(t);
  const hub = path.join(dir, 'hub');
  const cell = path.join(dir, 'cell');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  fs.mkdirSync(path.join(hub, 'person-ben'), { recursive: true });
  git(hub, 'init', '-q', '-b', 'main');
  git(hub, 'remote', 'add', 'origin', origin);
  const write = (root: string, text: string) => fs.writeFileSync(path.join(root, 'person-ben', 'MEMORY.md'), text);
  const o = { isPrivate: () => true, identity: { name: 'FF Factory', email: 'ff-factory@users.noreply.github.com' } };
  write(hub, '- one');
  assert.equal((await versionMemory(hub, o)).state, 'pushed');
  fs.cpSync(hub, cell, { recursive: true });
  write(hub, '- the main portal\'s');
  assert.equal((await versionMemory(hub, o)).state, 'pushed');
  const main = git(origin, 'rev-parse', 'main');

  write(cell, '- the cell\'s');
  assert.equal((await versionMemory(cell, o)).state, 'committed', 'on the same branch GitHub refuses it: the fault measured');
  const branch = memoryBranchOf(CELL);
  assert.equal(branch, 'cell/final-factory');
  assert.equal((await versionMemory(cell, { ...o, branch })).state, 'pushed', 'what waited goes with nothing new to commit');
  assert.equal(git(origin, 'show', `${branch}:person-ben/MEMORY.md`), '- the cell\'s');
  assert.equal(git(origin, 'rev-parse', 'main'), main, 'the main portal\'s memory is untouched');
  assert.notEqual((await versionMemory(cell, { ...o, branch })).state, 'pushed', 'nothing left to push');
  write(cell, '- the cell\'s, again');
  assert.equal((await versionMemory(cell, { ...o, branch })).state, 'pushed');
  assert.equal(memoryBranchOf({}), undefined);
});

test('the memory push gets the token in its environment, and runs no hook with it', async (t) => {
  const dir = tmp(t);
  const root = path.join(dir, 'm');
  fs.mkdirSync(path.join(root, 'person-ben'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'remote', 'add', 'origin', 'https://github.com/Final-Factory/ff-orchestrator-memory.git');
  fs.writeFileSync(path.join(root, 'person-ben', 'MEMORY.md'), '- a');
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const asked: string[][] = [];
  const run = (args: string[], cwd: string): RunResult => {
    try {
      return { code: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
    } catch (e) {
      return { code: (e as { status?: number }).status ?? 1, stdout: '', stderr: String((e as { stderr?: string }).stderr) };
    }
  };
  const r = await versionMemory(root, {
    identity: { name: 'FF Factory', email: 'ff-factory@users.noreply.github.com' },
    branch: 'cell/final-factory',
    gh: async (_c, args) => (asked.push(args), { code: 0, stdout: 'true\n', stderr: '' }),
    access: () => ({ env: { GH_TOKEN: LOTH } }),
    git: async (args, cwd, env) => {
      calls.push({ args, env });
      return args.includes('push') ? { code: 0, stdout: '', stderr: '' } : run(args, cwd);
    },
  });
  assert.equal(r.state, 'pushed');
  assert.equal(asked.length, 1, 'whether it is private is asked with the runner given');
  const withToken = calls.filter((c) => c.env?.GH_TOKEN);
  assert.equal(withToken.length, 1);
  assert.deepEqual(withToken[0].args, ['-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'HEAD:refs/heads/cell/final-factory']);
  assert.ok(!calls.some((c) => c.args.join(' ').includes(LOTH)));
});

// ---------------------------------------------------------------------------------------------- an interrupted merge

test('workSaved answers once the ledger is on disk, and false when the disk hangs', async (t) => {
  const { store } = setup(t);
  assert.equal(await store.workSaved(), true);
  const file = (store as unknown as { workFile: { savedNow(): Promise<boolean> } }).workFile;
  file.savedNow = () => new Promise<boolean>(() => undefined);
  assert.equal(await store.workSaved(20), false);
});

const REF = 'Final-Factory/ffu#3585';
const H = '0b0def62bf5a8202bfcb74430d89bf12feee9854';
const OTHER = 'f'.repeat(40);

function interrupted(t: Parameters<typeof setup>[0], gates: 'one' | 'two' = 'one') {
  const { store, o, dir } = setup(t) as ReturnType<typeof setup> & { dir?: string };
  mergeOnGreenArm(o, () => true);
  const at = '2026-12-26T03:50:00Z';
  const ci = { kind: 'ci', ref: REF, head: H, what: 'CI', by: 's1', at, mergeOnGreen: { head: H, headRef: 'w1', session: 's1', report: 'DONE: w9001\nLearned: nothing new' } };
  putRequests(store, [{ id: 'w9001', title: 'ffu pr', status: 'blocked', blocked: { ...ci, ...(gates === 'two' ? { all: [ci, { kind: 'pr', ref: 'Final-Factory/ffu#1', what: 'the other', by: 's1', at }] } : {}) } }] as unknown as Parameters<typeof putRequests>[1]);
  const merged: { id: string; why: string }[] = [];
  const real = o.mergedOnGreen.bind(o);
  o.mergedOnGreen = ((id: string, why: string, g?: never) => (merged.push({ id, why }), real(id, why, g))) as typeof o.mergedOnGreen;
  const now = () => Date.parse('2026-12-26T04:05:00Z');
  const watch = (d: Partial<BlockerWatchDeps>) =>
    new BlockerWatch({
      store,
      orchestrators: o,
      now,
      prHealth: async () => ({ state: 'open', head: H, headRef: 'w1', headRepo: 'Final-Factory/ffu' }) as never,
      ci: async (_r: string, _p: number, head: string) => ({ done: true, green: true, head, text: 'all green' }) as never,
      freshCheck: async () => ({ action: 'merge' }) as never,
      ...d,
    } as BlockerWatchDeps);
  const gone = { prHealth: async () => ({ state: 'merged', head: H }) as never };
  const afterwards = (head: string) => ({ ...gone, ci: async () => ({ done: true, merged: true, head, text: `${REF} is merged` }) as never, merge: async () => assert.fail('merged again') });
  return { store, o, dir, watch, merged, afterwards };
}

for (const gates of ['one', 'two'] as const) {
  test(`a merge the portal was killed in is finished at its next start, the worker's report with it (${gates === 'one' ? 'its only wait' : 'one of two waits'})`, async (t) => {
    const w = interrupted(t, gates);
    let saves = 0;
    const saved = w.store.workSaved.bind(w.store);
    w.store.workSaved = async () => (saves++, saved());
    let recorded = false;
    // GitHub merges and the portal dies before the answer: the promise never settles, as for a killed process.
    let asked!: () => void;
    const atMerge = new Promise<void>((r) => (asked = r));
    void w.watch({
      merge: () => {
        const b = w.store.work.get('w9001')!.blocked!;
        const gate = [b, ...((b as { all?: typeof b[] }).all ?? [])].find((g) => g.mergeOnGreen?.merging);
        recorded = saves === 1 && gate?.mergeOnGreen?.merging?.head === H;
        asked();
        return new Promise<never>(() => {});
      },
    }).tick();
    await atMerge;
    assert.ok(recorded, 'recorded and on disk before GitHub is asked');
    assert.equal(w.merged.length, 0);

    await w.watch(w.afterwards(H)).tick();
    assert.equal(w.merged.length, 1);
    assert.match(w.merged[0].why, /FF Factory merged it, and was stopped before it read GitHub's answer/);
  });
}

test('a merge at another head, or one FF Factory never began, stays somebody else\'s', async (t) => {
  const never = interrupted(t);
  await never.watch(never.afterwards(H)).tick();
  assert.equal(never.merged.length, 0, 'never began');
  const other = interrupted(t);
  const w = other.store.work.get('w9001')!;
  assert.equal(await other.o.mergeBegun('w9001', w.blocked!), true);
  await other.watch(other.afterwards(OTHER)).tick();
  assert.equal(other.merged.length, 0, 'another head');
});

test('mergeBegun refuses a gate whose head moved or that is gone', async (t) => {
  const w = interrupted(t);
  const g = structuredClone(w.store.work.get('w9001')!.blocked!);
  assert.equal(await w.o.mergeBegun('w9001', { ...g, head: OTHER, mergeOnGreen: { ...g.mergeOnGreen!, head: OTHER } }), false);
  assert.equal(await w.o.mergeBegun('w404', g), false);
});

// ---------------------------------------------------------------------------------------------- whose CI

test('one portal looks after the game repositories\' CI: Final Factory\'s cell, or an install not split yet', () => {
  const project = (name: string) => ({ project: { name } }) as unknown as Config;
  assert.equal(ownsGameCi(CELL), true);
  assert.equal(ownsGameCi({ cellMode: { project: 'lens' } } as unknown as Config), false);
  assert.equal(ownsGameCi({} as Config), true, 'the install as it was before cells');
  assert.equal(ownsGameCi({ hub: { finalFactoryCell: true } } as unknown as Config), false, 'the main portal beside the cells');
  assert.equal(ownsGameCi(project('Lens Factory')), false, 'another project\'s own portal');
});

test('a portal that does not look after them starts no mass merge: it would never end', (t) => {
  const { o } = setup(t, { people: [{ userId: 'lothsahn', displayName: 'lothsahn', role: 'owner', portal: true } as UserInfo] });
  o.ciElsewhere = 'Final Factory\'s own portal does';
  const handle = { info: { id: 'orch-lothsahn', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' } }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false } as never;
  assert.throws(() => o.ciHold(handle, { repo: 'Final-Factory/ffu', request: 'w1', why: 'batch', mode: 'mass-merge' }), /Final Factory's own portal does/);
});
