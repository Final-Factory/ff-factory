/**
 * w11600: no delete of a sandbox, a light folder or a worker's temp folder takes work that is saved nowhere else, and each says in the
 * daemon's log what it checked, or why the folder stayed. The same for the main portal's daemon and a project's own on the same root.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Daemon } from '../machine/daemon.ts';
import type { GitRun } from '../machine/lightFolders.ts';
import { writeWorkers } from '../machine/sandboxWorkers.ts';
import { DeleteLog } from '../machine/deleteLog.ts';
import { sharedRootFactsFile } from '../machine/sharedRoot.ts';
import { SandboxPool, type PoolDeps, type RemoveOptions, type SandboxEditor } from '../machine/sandboxes.ts';
import type { SandboxPoolSettings } from '../shared/types.ts';
import { runCleanup, type CleanupItem, type neverDelete } from './cleanup.ts';
import { readGitStatus } from './gitStatus.ts';
import { copyTree, removeTree, run } from './proc.ts';
import { BEN, setupOnMachine, until } from './orchestratorsTestKit.ts';
import { tmpDir } from './testTmp.ts';
import './testLocalRemotes.ts';

const ID = '04aee803';
const NO_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'core.autocrlf=false', '-c', 'user.name=Dev', '-c', 'user.email=1+dev@users.noreply.github.com', ...a], {
    cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const put = (dir: string, name: string, text = 'x') => (fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }), fs.writeFileSync(path.join(dir, name), text));

/** What a worker may leave in a checkout. `check-failed`: git can no longer read it. */
const STATES = ['clean', 'uncommitted', 'untracked', 'unpushed', 'stash', 'check-failed'] as const;
type State = (typeof STATES)[number];
function leave(repo: string, s: State) {
  if (s === 'uncommitted' || s === 'stash') put(repo, 'README.md', 'changed\n');
  if (s === 'untracked') put(repo, 'new.txt');
  if (s === 'stash') git(repo, 'stash');
  if (s === 'unpushed') (put(repo, 'more.txt'), git(repo, 'add', '.'), git(repo, 'commit', '-q', '-m', 'not pushed'));
  if (s === 'check-failed') {
    const dotGit = path.join(repo, '.git');
    if (fs.statSync(dotGit).isDirectory()) fs.writeFileSync(path.join(dotGit, 'HEAD'), 'broken');
    else {
      fs.rmSync(dotGit); // git hides a worktree's .git file on Windows, which opens no hidden file to write it anew
      fs.writeFileSync(dotGit, 'gitdir: /nowhere/at/all\n');
    }
  }
}

/** A bare origin with one commit, and a main clone of it. */
function repos(root: string) {
  const [origin, base] = [path.join(root, 'origin.git'), path.join(root, 'repo')];
  git(root, 'init', '-q', '--bare', '-b', 'develop', origin);
  git(root, 'clone', '-q', origin, base);
  git(base, 'switch', '-q', '-c', 'develop');
  put(base, '.gitignore', 'Library/\nLogs/\nTemp/\nnotes.local\n');
  put(base, 'README.md', 'game\n');
  git(base, 'add', '.');
  git(base, 'commit', '-q', '-m', 'base');
  git(base, 'push', '-q', '-u', 'origin', 'develop');
  return { origin, base };
}
/** Git as it is, but for the origin's address: a remote on this computer does not count as one that holds anything. */
const far: GitRun = async (cwd, a, env) => (a.join(' ') === 'remote get-url origin' ? { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' } : run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } }));
const cloned = (origin: string, to: string) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  git(path.dirname(to), 'clone', '-q', origin, to);
  git(to, 'config', 'user.name', 'Dev');
  git(to, 'config', 'user.email', '1+dev@users.noreply.github.com');
};

/** A real pool with one adopted worktree, slot1, on its own pushed branch. */
async function sandbox(root: string) {
  const { origin, base } = repos(root);
  git(base, 'config', 'user.name', 'Dev');
  git(base, 'config', 'user.email', '1+dev@users.noreply.github.com');
  const at = path.join(root, 'sandboxes');
  const dir = path.join(at, 'slot1');
  fs.mkdirSync(at, { recursive: true });
  git(base, 'worktree', 'add', '-q', '-b', 'feature/one', dir, 'develop');
  git(dir, 'push', '-q', '-u', 'origin', 'feature/one');
  put(dir, 'Library/warm.bin');
  writeWorkers(dir, [ID]);
  const editor: PoolDeps['editor'] = (_sb, logFile) => ({ unity: { logFile, start: async () => '', stop: async () => '', status: async () => 'not running', editors: () => [] } }) as unknown as SandboxEditor;
  const deps: PoolDeps = {
    git: (args, o = {}) => run('git', ['-C', base, ...args], { timeoutMs: o.timeoutMs ?? 60_000, signal: o.signal, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }),
    copyTree: async (src, dst, signal) => void (await copyTree(src, dst, { signal })),
    removeTree, freeBytes: async () => 500 * 1024 ** 3, procs: async () => [], editor, bridgeUp: () => false, gitStatus: readGitStatus, now: () => Date.now(), lowerPriority: () => undefined,
  };
  const settings: SandboxPoolSettings = { root: at, maxSandboxes: 5, maxAgentsPerSandbox: 6, maxUnity: 4, diskWarnGB: 50, diskCriticalGB: 20 } as SandboxPoolSettings;
  const stateFile = path.join(root, 'sandboxes.json');
  const make = () => new SandboxPool({ repoPath: base, stateFile, settings, activity: () => ({ busy: false, lastActivityMs: Date.now() }), onChange: () => undefined, onEvent: () => undefined }, deps);
  const pool = make();
  await pool.adopt({ id: 'slot1', path: dir, branch: 'feature/one', base: 'origin/develop', createdAt: '2026-12-01T00:00:00.000Z' });
  return { origin, base, dir, pool, make, stateFile, deps };
}

interface Inner {
  onMessage(m: unknown): void;
  send(m: unknown): void;
  out(m: unknown): void;
  portalSessions: Set<string>;
  welcomed: boolean;
  owners: object;
  mayReturn: Set<string>;
  staleCtx: object;
  saidDone: Set<string>;
  deleteLog: DeleteLog;
  tempGit: GitRun;
  sessionNotClosed(id: string): string | undefined;
  pool: unknown;
  light: { o: Record<string, unknown>; list(): { id: string }[] };
  lightMade(): Set<string>;
  procs(): Promise<unknown[]>;
  freshProcs: unknown;
  procPlaces(): Promise<unknown[]>;
  folderUser(dir: string): Promise<string | undefined>;
  ensureBashTmp(): Promise<void>;
  sharedRootPeers: () => { file: string }[];
  writeSharedRootFacts(): void;
  children?: { hasFullProfile: () => boolean };
  cleanupSettings: { staleOutput: { mode?: string } };
  cleanupGuard(): Parameters<typeof neverDelete>[1];
}

/** The daemon of the main portal, or a project's own on the same worker root (it was told of the main one's workers). */
function daemon(t: TestContext, root: string, whose: 'main' | 'project') {
  const [pa, ca] = [path.join(root, 'daemon'), path.join(root, 'child-daemon')];
  const make = (app: string, extra: object, known: string[]) => {
    fs.mkdirSync(app, { recursive: true });
    const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11600-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...extra } as ConstructorParameters<typeof Daemon>[0]);
    t.after(() => d.shutdown());
    const i = d as unknown as Inner;
    Object.assign(i, { portalSessions: new Set(known), owners: {}, mayReturn: new Set(), staleCtx: { at: new Date().toISOString(), open: [], closed: known }, welcomed: true, freshProcs: undefined, tempGit: far, saidDone: new Set() });
    i.procs = async () => [];
    i.procPlaces = async () => [];
    i.folderUser = async () => undefined;
    i.ensureBashTmp = async () => undefined;
    i.cleanupSettings = { ...i.cleanupSettings, staleOutput: { ...i.cleanupSettings.staleOutput, mode: 'on' } };
    return i;
  };
  const parent = make(pa, {}, whose === 'main' ? [ID] : ['aaaaaaaa']);
  let i = parent;
  if (whose === 'project') {
    i = make(ca, { parentAdmission: path.join(ca, 'channel.json'), sharedRoot: true, project: 'made-up' }, [ID]);
    parent.sharedRootPeers = () => [{ file: sharedRootFactsFile(ca) }];
    i.sharedRootPeers = () => [{ file: sharedRootFactsFile(pa) }];
    if (parent.children) parent.children.hasFullProfile = () => true;
    parent.writeSharedRootFacts();
    i.writeSharedRootFacts();
    for (const f of [pa, ca].map(sharedRootFactsFile)) fs.writeFileSync(f, JSON.stringify({ ...(JSON.parse(fs.readFileSync(f, 'utf8')) as object), connected: true }));
  }
  const lines: string[] = [];
  i.deleteLog = new DeleteLog((l) => lines.push(l));
  let n = 0;
  const ask = async (m: Record<string, unknown>) => {
    const id = `q${++n}`;
    const got: { id?: string; ok?: boolean; text?: string }[] = [];
    i.send = i.out = (x) => void got.push(x as (typeof got)[0]);
    i.onMessage({ type: 'sandbox', id, ...m });
    for (let k = 0; k < 3000 && !got.some((x) => x.id === id); k++) await new Promise((r) => setTimeout(r, 10));
    return got.find((x) => x.id === id) ?? { ok: undefined, text: 'no answer' };
  };
  const line = async () => {
    for (let k = 0; k < 3000 && !lines.length; k++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(lines.length, 1, lines.join('\n'));
    return lines.pop()!;
  };
  return { i, lines, ask, line };
}

for (const whose of ['main', 'project'] as const) {
  test(`w11600: a removed worker's temp folder goes only with nothing unsaved in it (${whose} portal)`, async (t) => {
    for (const s of [...STATES, 'loose'] as const) {
      const root = tmpDir('w11600-temp-', t);
      const { origin } = repos(root);
      const temp = path.join(root, 'tmp', `ffa-${ID}`);
      cloned(origin, path.join(temp, 'work'));
      put(temp, s === 'loose' ? 'scratch.log' : 'node-compile-cache/a');
      leave(path.join(temp, 'work'), s === 'loose' ? 'clean' : s);
      const d = daemon(t, root, whose);
      d.i.onMessage({ type: 'remove', sessionId: ID, by: 'Ben, from the dashboard' });
      const line = await d.line();
      if (s === 'clean') {
        assert.match(line, /^folder deleted: .*ffa-04aee803; whose: 04aee803; asked by: Ben, from the dashboard; checked: nothing unsaved in its 1 git repositories, and no file outside them; last commit: .*[0-9a-f]{7,} on develop, held by origin\/develop.* \(w11600\)$/, s);
        assert.ok(!fs.existsSync(temp), s);
      } else if (s === 'loose') {
        assert.match(line, /^folder kept: .*why: it holds files in no git repository \(scratch\.log\)/);
        assert.ok(fs.existsSync(path.join(temp, 'scratch.log')));
      } else {
        assert.match(line, /^folder kept: .*ffa-04aee803; whose: 04aee803; .*why: it holds work saved nowhere else \(work: /, s);
        assert.ok(fs.existsSync(path.join(temp, 'work', '.gitignore')), s);
      }
    }
  });

  test(`w11600: a light folder's delete is refused for each kind of unsaved work, and logged (${whose} portal)`, async (t) => {
    for (const s of [...STATES, 'loose'] as const) {
      const root = tmpDir('w11600-light-', t);
      const { origin } = repos(root);
      const d = daemon(t, root, whose);
      const dir = path.join(root, 'sandboxes', 'agent-work', 'agent1');
      Object.assign(d.i.light, { pathOf: () => dir, list: () => [{ id: 'agent1', path: dir, status: 'ready' }] });
      Object.assign(d.i.light.o, { places: async () => [], git: far });
      cloned(origin, path.join(dir, 'work'));
      if (s === 'loose') put(dir, 'notes.md');
      else leave(path.join(dir, 'work'), s);
      d.i.lightMade().add('agent1');
      const r = await d.ask({ op: 'delete', sandbox: 'agent1' });
      const line = await d.line();
      if (s === 'clean') {
        assert.ok(r.ok, r.text ?? '');
        assert.match(line, /^folder deleted: .*agent1; .*asked by: the portal's clean-up of finished workers' folders; checked: nothing unsaved in it.*held by origin\/develop/);
        assert.ok(!fs.existsSync(dir));
      } else {
        assert.equal(r.ok, false, s);
        assert.match(r.text ?? '', /delete refused/, s);
        assert.match(line, /^folder kept: .*agent1; .*why: .*delete refused/, s);
        if (s === 'loose') assert.match(line, /notes\.md/);
        assert.ok(fs.existsSync(path.join(dir, 'work', '.gitignore')), s);
        await d.ask({ op: 'delete', sandbox: 'agent1' });
        assert.deepEqual(d.lines, [], 'the same reason is said once');
      }
    }
  });

  test(`w11600: a sandbox's delete saves what is unsaved first, and stays when that cannot be checked (${whose} portal)`, async (t) => {
    for (const s of STATES) {
      const root = tmpDir('w11600-slot-', t);
      const b = await sandbox(root);
      leave(b.dir, s);
      const tip = s === 'unpushed' ? git(b.dir, 'rev-parse', 'HEAD') : '';
      const d = daemon(t, root, whose);
      d.i.pool = b.pool;
      const r = await d.ask({ op: 'delete', sandbox: 'slot1', by: 'Ben (w1), through delete_sandbox' });
      const line = await d.line();
      if (s === 'check-failed') {
        assert.equal(r.ok, false);
        assert.match(line, /^folder kept: .*slot1; .*asked by: Ben \(w1\), through delete_sandbox; why: .*delete refused: /);
        assert.ok(fs.existsSync(path.join(b.dir, 'README.md')));
        const lost = await d.ask({ op: 'delete', sandbox: 'slot1', lose: true, by: 'Ben' });
        assert.ok(lost.ok, lost.text ?? '');
        assert.match(await d.line(), /^folder deleted: .*checked: a person said to delete it and lose what it holds: /);
        assert.ok(!fs.existsSync(b.dir), 'nobody is stuck with it');
        continue;
      }
      assert.ok(r.ok, `${s}: ${r.text}`);
      assert.ok(!fs.existsSync(b.dir), s);
      assert.match(line, /^folder deleted: .*slot1; .*last commit: .*[0-9a-f]{7,} on feature\/one/, s);
      const names = git(b.origin, 'ls-tree', '--name-only', 'feature/one');
      if (s === 'untracked') assert.match(names, /new\.txt/, 'saved on its branch at the remote');
      if (s === 'uncommitted') assert.equal(git(b.origin, 'show', 'feature/one:README.md'), 'changed');
      if (s === 'untracked' || s === 'uncommitted') assert.match(line, /checked: unsaved work was found .* and saved first: /);
      else assert.match(line, /checked: nothing unsaved in it; its branches and \d stash/);
      if (s === 'stash') assert.match(git(b.base, 'stash', 'list'), /stash@/);
      if (s === 'unpushed') assert.equal(git(b.base, 'rev-parse', 'feature/one'), tip);
    }
  });

  test(`w11600: a worker that said DONE itself is erased unchecked, as before, and the log says so (${whose} portal)`, async (t) => {
    const root = tmpDir('w11600-done-', t);
    const { origin } = repos(root);
    const temp = path.join(root, 'tmp', `ffa-${ID}`);
    cloned(origin, path.join(temp, 'work'));
    leave(path.join(temp, 'work'), 'untracked');
    const d = daemon(t, root, whose);
    d.i.saidDone = new Set([ID]);
    d.i.sessionNotClosed = () => undefined;
    d.i.onMessage({ type: 'remove', sessionId: ID });
    assert.match(await d.line(), /^folder deleted: .*asked by: the portal, which removed the worker; checked: nothing: its worker said DONE itself .*\(w11194\); last commit: /);
    assert.ok(!fs.existsSync(temp));
  });
}

test('w11600: a removed worker\'s temp folder stays while stale output is on dry-run, or a program works in its clone', async (t) => {
  for (const why of ['dry-run', 'program']) {
    const root = tmpDir('w11600-kept-', t);
    const { origin } = repos(root);
    const temp = path.join(root, 'tmp', `ffa-${ID}`);
    cloned(origin, path.join(temp, 'work'));
    const d = daemon(t, root, 'main');
    if (why === 'dry-run') d.i.cleanupSettings.staleOutput.mode = 'dry-run';
    else d.i.folderUser = async () => 'pid 7';
    d.i.onMessage({ type: 'remove', sessionId: ID });
    assert.match(await d.line(), why === 'dry-run' ? /^folder kept: .*dry-run/ : /^folder kept: .*a program works in it: pid 7/);
    assert.ok(fs.existsSync(temp));
  }
});

const gone = async (b: Awaited<ReturnType<typeof sandbox>>, o?: RemoveOptions, pool = b.pool) => {
  let report: { checked: string; last: string } | undefined;
  await pool.remove('slot1', false, { ...o, report: (r) => (report = r) });
  return report!;
};

test('w11600: what the save cannot carry refuses the delete, names it, and leaves the sandbox ready', async (t) => {
  const ignored = await sandbox(tmpDir('w11600-ignored-', t));
  put(ignored.dir, 'notes.local');
  const store = path.join(path.dirname(path.dirname(ignored.dir)), 'backups');
  fs.writeFileSync(store, 'a file, so nothing can be moved there');
  await assert.rejects(gone(ignored), /delete refused: .*\(notes\.local\) could not be moved to .*nothing was deleted/);
  assert.deepEqual([ignored.pool.list()[0]!.status, fs.existsSync(path.join(ignored.dir, 'Library')), fs.existsSync(path.join(ignored.dir, 'notes.local'))], ['ready', true, true], 'nothing was deleted');
  assert.match((await gone(ignored, { lose: true })).checked, /lose what it holds: .*notes\.local/);

  const inner = await sandbox(tmpDir('w11600-inner-', t));
  cloned(inner.origin, path.join(inner.dir, 'tool'));
  await assert.rejects(gone(inner), /delete refused: .*git repositories inside it: tool/);

  const detached = await sandbox(tmpDir('w11600-detached-', t));
  git(detached.dir, 'checkout', '-q', '--detach');
  put(detached.dir, 'new.txt');
  await assert.rejects(gone(detached), /delete refused: .*new\.txt.*on no branch/);
});

test('w11600: files git ignores, which every used game sandbox has, are moved out of it and do not refuse its delete', async (t) => {
  const b = await sandbox(tmpDir('w11600-aside-', t));
  put(b.dir, 'notes.local', 'mine');
  put(b.dir, 'Assets/__FFFactoryReimport/x.cs');
  put(b.dir, 'Shots/one.png', 'png');
  fs.appendFileSync(path.join(b.base, '.git', 'info', 'exclude'), '/Assets/__FFFactoryReimport*\n/Shots/\n');
  const { checked } = await gone(b);
  const to = /2 file\(s\) or folder\(s\) git ignores \(.*\) moved to (.*)$/.exec(checked)?.[1];
  assert.ok(to, checked);
  assert.deepEqual([fs.readFileSync(path.join(to, 'notes.local'), 'utf8'), fs.readFileSync(path.join(to, 'Shots', 'one.png'), 'utf8'), fs.existsSync(path.join(to, 'Assets')), fs.existsSync(b.dir)], ['mine', 'png', false, false]);
});

test('w11600: a delete cut short goes on after a restart; one cut off while it looked deleted nothing', async (t) => {
  const b = await sandbox(tmpDir('w11600-cut-', t));
  put(b.dir, 'new.txt');
  const write = (over: object) => {
    const text = fs.readFileSync(b.stateFile, 'utf8');
    const j = JSON.parse(text) as unknown;
    const at = (Array.isArray(j) ? j : (j as { sandboxes: object[] }).sandboxes) as object[];
    Object.assign(at[0]!, over);
    fs.writeFileSync(b.stateFile, JSON.stringify(j));
  };
  write({ status: 'deleting', removal: { from: 'ready' } });
  assert.equal(b.make().list()[0]!.status, 'ready');
  write({ status: 'deleting', removal: { from: 'ready', cleared: true } });
  assert.match((await gone(b, undefined, b.make())).checked, /an earlier delete passed every check/);
});

test('w11600: a clean-up pass says each worker\'s temp folder it deletes', async (t) => {
  const root = tmpDir('w11600-pass-', t);
  const temp = path.join(root, 'tmp', `ffa-${ID}`);
  put(temp, 'x.log');
  const d = daemon(t, root, 'main');
  const item = { path: temp, rule: 'stale-output', why: 'closed 3 days ago', bytes: 1 } as unknown as CleanupItem;
  const kept = await runCleanup([item], { ...d.i.cleanupGuard(), inUse: [temp] });
  assert.deepEqual([kept.removed.length, d.lines], [0, []], 'nothing is said of one the pass left');
  await runCleanup([item], d.i.cleanupGuard());
  assert.ok(!fs.existsSync(temp));
  assert.match(await d.line(), /^folder deleted: .*ffa-04aee803; whose: 04aee803; asked by: the clean-up pass \(stale-output\); checked: .*closed 3 days ago; last commit: /);
});

test('w11600: only a person\'s own order deletes a sandbox with its unsaved work; the refusal says how to ask', async (t) => {
  const { o, sessions, machines, dispatcher, chat, call } = await setupOnMachine(t);
  const ben = chat(BEN);
  const said = async (text: string, from: 'human' | 'system') => {
    sessions.send(ben.info.id, text, from, undefined, { requestedBy: BEN });
    await until('the turn ends', () => ben.info.status === 'idle');
  };
  await said('please delete alpha', 'human');
  o.personWrote(ben.info.id);
  await call(ben.info, 'request_work', { title: 'Delete the stuck sandbox', brief: 'Ben asks to delete sandbox alpha.' });
  const asked: { lose?: boolean; by?: string }[] = [];
  machines.deleteSandbox = async (_m, _s, _b, x) => {
    asked.push(x ?? {});
    if (!x?.lose) throw new Error('delete refused: it holds work saved nowhere else: a.cs; nothing was deleted');
    return 'Deleted sandbox alpha';
  };
  const del = async (lose_words?: string) => (await call(dispatcher().info, 'delete_sandbox', { sandbox: 'pc/alpha', user_asked: true, work_id: 'w1', ...(lose_words === undefined ? {} : { lose_words }) })).text;
  assert.match(await del(), /a\.cs; nothing was deleted\. To delete it with what it holds, show the person that list[^]*"delete alpha and lose these files"/);
  assert.match(asked[0]!.by ?? '', /^Ben \(w1\), through delete_sandbox$/);

  const order = 'delete alpha and lose these files';
  await said(`[worker update] ${order}`, 'system');
  for (const [words, why] of [['', /what passes is a person's own words/], ['please delete alpha', /do not say to delete alpha and "lose"/], [order, /are in no message a person wrote/]] as const) assert.match(await del(words), why);
  await said("Don't delete alpha and lose these files. Thanks", 'human');
  assert.match(await del(order), /asks about it or says not to/, 'a piece cut out of a no');
  await said('if I delete alpha and lose these files, is that bad?', 'human');
  assert.match(await del(order), /asks about it or says not to/);
  assert.equal(asked.length, 1, 'none of them reached the computer');

  await said('OK. Delete alpha and lose these files.', 'human');
  assert.match(await del('Delete alpha and lose these files'), /Deleted sandbox alpha/);
  assert.deepEqual([asked[1]!.lose, asked[1]!.by], [true, 'Ben (w1), through delete_sandbox, to lose what is in it: "Delete alpha and lose these files"']);
});
