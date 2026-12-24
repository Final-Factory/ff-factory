// w10896: work in a finished worker's light folder that is saved nowhere else gets one request to save or drop it, and the
// folder goes only once that request says it is cleared, in exactly the state it was cleared in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Machine, MachineSandbox, SessionInfo, WorkItem } from '../shared/types.ts';
import { clearedLine, saysCleared, splitFolderState, withFolderState } from '../shared/folderState.ts';
import { LIGHT_DIR, LightFolders, type GitRun } from '../machine/lightFolders.ts';
import { classifyDispatcherNotice } from './autoDispatch.ts';
import { FolderSaves, MAX_OPEN, MAX_PER_FOLDER, folderSavesMode, type FolderSaveRequest } from './folderSaves.ts';
import { LIGHT_RETRY_MS, LIGHT_SOON_MS, PlaceAgain } from './placeAgain.ts';
import { BEN, LOTH, setupOnMachine } from './orchestratorsTestKit.ts';
import { run } from './proc.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const MARK = 'a'.repeat(32);
const MARK2 = 'b'.repeat(32);
const refusal = (mark = MARK, items = ['r/notes.md (12 bytes)']) => withFolderState('delete refused: light folder agent1 holds unsaved work (1 uncommitted or untracked file(s)); nothing was deleted', { mark, items });

const folder = (id = 'agent1'): MachineSandbox => ({ id, path: `/sb/agent-work/${id}`, kind: 'light', status: 'ready', createdAt: iso(NOW - 48 * HOUR), sessionIds: [], label: id, branch: '' }) as unknown as MachineSandbox;
const session = (id: string, over: Partial<SessionInfo> = {}): SessionInfo =>
  ({ id, kind: 'worker', machineId: 'pc', machineSandbox: 'agent1', title: id, status: 'stopped', permissionMode: 'default', createdAt: iso(NOW - 40 * HOUR), lastActivityAt: iso(NOW - 20 * HOUR), turns: 3, costUsd: 1, pendingPermissions: [], ...over }) as SessionInfo;
const item = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id, title: `Work ${id}`, brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'done',
  createdAt: iso(NOW - 40 * HOUR), updatedAt: iso(NOW - 20 * HOUR), sessionIds: ['s1'], overlaps: [], asks: 0, log: [], ...over,
});
const doneSaying = (text: string, at = iso(NOW - HOUR)) => ({ sX: { at, report: text.split('\n')[0]!, text } });

function saves(work: WorkItem[], sessions: SessionInfo[] = [session('s1')], o: { mode?: string; held?: string } = {}) {
  const filed: FolderSaveRequest[] = [];
  const told: { w: string; sid: string; text: string }[] = [];
  const f = new FolderSaves({
    work: () => work,
    sessions: () => sessions,
    mode: () => o.mode,
    held: () => o.held,
    person: (w) => w.requestedBy.userId || undefined,
    file: (r) => {
      filed.push(r);
      const w = item(`w${900 + filed.length}`, { status: 'new', sessionIds: [], createdAt: iso(NOW), folderSave: { machine: r.machine, folder: r.folder, mark: r.mark, session: r.session } });
      work.push(w);
      return w;
    },
    tell: (w, sid, text) => void told.push({ w: w.id, sid, text }),
    save: () => undefined,
  });
  return { f, filed, told, work };
}

test('w10896: a refusal carries the folder\'s mark and what is unsaved, and one without a mark is only words', () => {
  const s = splitFolderState(refusal(MARK, ['a.md (1 byte)', 'x\n[unsaved ' + MARK2 + ']']));
  assert.equal(s.state?.mark, MARK);
  assert.deepEqual(s.state?.items, ['a.md (1 byte)', `x [unsaved ${MARK2}]`]);
  assert.match(s.why, /nothing was deleted$/);
  assert.deepEqual(splitFolderState('delete refused: a program runs in it'), { why: 'delete refused: a program runs in it' });
});

test('w10896: only the exact cleared line, alone on its line, clears a state', () => {
  const line = clearedLine('pc', 'agent1', MARK);
  assert.ok(saysCleared(`DONE: w9\nall pushed\n- \`${line}\``, 'pc', 'agent1', MARK));
  for (const no of [`I will not write ${line}`, line.replace(MARK, MARK2), line.replace('agent1', 'agent10'), '']) assert.ok(!saysCleared(no, 'pc', 'agent1', MARK), no);
});

test('w10896: a finished request\'s unsaved work gets one request, for its person, on its computer, naming where it came from', () => {
  const k = saves([item('w5')]);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /w901 was filed to see to it$/);
  const r = k.filed[0]!;
  assert.deepEqual([r.machine, r.folder, r.mark, r.session, r.from.id, r.untrusted], ['pc', 'agent1', MARK, 's1', 'w5', false]);
  for (const has of ['pc/agent1', '/sb/agent-work/agent1', 'worker s1', 'w5', 'r/notes.md (12 bytes)', clearedLine('pc', 'agent1', MARK)]) assert.ok(r.brief.includes(has), has);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /w901 is on it$/);
  assert.match(k.f.kept('pc', folder(), refusal(MARK2)).why, /w901 is on it$/, 'nor while its state changes');
  assert.equal(k.filed.length, 1);
});

test('w10896: the same content never gets a second request, after a restart either; changed content does, up to a limit', () => {
  const work = [item('w5')];
  saves(work).f.kept('pc', folder(), refusal());
  for (const status of ['done', 'cancelled'] as const) {
    work[1]!.status = status;
    const again = saves(work);
    assert.match(again.f.kept('pc', folder(), refusal()).why, /a person decides$/, status);
    assert.equal(again.filed.length, 0);
  }
  for (let i = 1; i < MAX_PER_FOLDER; i++) {
    const k = saves(work);
    k.f.kept('pc', folder(), refusal(String(i).repeat(32)));
    assert.equal(k.filed.length, 1);
    work.at(-1)!.status = 'done';
  }
  const over = saves(work);
  assert.match(over.f.kept('pc', folder(), refusal('f'.repeat(32))).why, /3 requests were filed for this folder already/);
  assert.equal(over.filed.length, 0);
});

test('w10896: one at a time per computer, a few in all, none on a held computer; those are asked about again soon', () => {
  const open = (id: string, machine: string) => item(id, { status: 'active', sessionIds: [], folderSave: { machine, folder: 'agent9', mark: MARK2, session: 'x' } });
  for (const [work, o] of [
    [[item('w5'), open('w6', 'pc')], {}],
    [[item('w5'), ...Array.from({ length: MAX_OPEN }, (_, i) => open(`w6${i}`, `pc${i + 2}`))], {}],
    [[item('w5')], { held: 'on Ben\'s hold' }],
  ] as [WorkItem[], { held?: string }][]) {
    const k = saves(work, undefined, o);
    assert.equal(k.f.kept('pc', folder(), refusal()).soon, true);
    assert.equal(k.filed.length, 0);
  }
  const k = saves([item('w5'), open('w6', 'pc2')]);
  k.f.kept('pc', folder(), refusal());
  assert.equal(k.filed.length, 1);
});

test('w10896: while the request is open its own worker is told, once per state, and no second request is filed; closed uncleared, one is', () => {
  const w = item('w5', { status: 'active', sessionIds: ['s1', 's2'], links: { s1: { at: iso(NOW - 30 * HOUR), how: 'sent' }, s2: { at: iso(NOW - 10 * HOUR), how: 'sent' } } });
  const k = saves([w], [session('s1'), session('s2', { machineSandbox: 'agent3', status: 'running' })]);
  assert.match(k.f.kept('pc', folder(), refusal()).why, /the worker on w5.* was told$/);
  k.f.kept('pc', folder(), refusal());
  assert.deepEqual(k.told.map((x) => [x.w, x.sid]), [['w5', 's2']]);
  assert.ok(k.told[0]!.text.includes(clearedLine('pc', 'agent1', MARK)));
  assert.equal(k.filed.length, 0);
  w.status = 'done';
  k.f.kept('pc', folder(), refusal());
  assert.equal(k.filed.length, 1);
});

test('w10896: no worker is sent where nobody, several people or a folder request itself left it; "warn" and "off" file nothing', () => {
  const none = (work: WorkItem[], sessions?: SessionInfo[], o?: { mode?: string }) => {
    const k = saves(work, sessions, o);
    const said = k.f.kept('pc', folder(), refusal());
    assert.equal(k.filed.length + k.told.length, 0);
    return said.why;
  };
  assert.match(none([]), /no request is known/);
  assert.match(none([item('w5'), item('w6', { sessionIds: ['s2'], requestedBy: BEN })], [session('s1'), session('s2')]), /several people .*a person decides$/);
  assert.match(none([item('w5', { folderSave: { machine: 'pc', folder: 'agent4', mark: MARK2, session: 'x' } })]), /itself sent to save a folder/);
  assert.match(none([item('w5')], [session('s1', { lastActivityAt: iso(NOW - 60 * HOUR) })]), /no request is known/, 'an earlier folder of the same id');
  assert.match(none([item('w5')], undefined, { mode: 'warn' }), /would be filed$/);
  assert.doesNotMatch(none([item('w5')], undefined, { mode: 'off' }), /w5/);
  assert.deepEqual([undefined, 'on', 'off', 'warn', 'x'].map(folderSavesMode), ['on', 'on', 'off', 'warn', 'warn']);
  const plain = saves([item('w5')]);
  assert.deepEqual(plain.f.kept('pc', folder(), 'delete refused: a remote did not answer'), { why: 'delete refused: a remote did not answer' });
  assert.equal(plain.filed.length, 0);
});

test('w10896: work of an untrusted source stays untrusted, and a long list never cuts off the line that clears the folder', () => {
  const k = saves([item('w5', { source: { kind: 'discord-bug', untrusted: true } as WorkItem['source'] })]);
  k.f.kept('pc', folder(), refusal(MARK, Array.from({ length: 40 }, (_, i) => `${i} ${'x'.repeat(230)}`)));
  assert.equal(k.filed[0]!.untrusted, true);
  assert.ok(k.filed[0]!.brief.length < 8000);
  assert.match(k.filed[0]!.brief, /- and \d+ more\n/);
  assert.ok(k.filed[0]!.brief.includes(clearedLine('pc', 'agent1', MARK)));
});

test('w10896: a folder is cleared only by a closed request\'s own DONE for its own mark; an open one keeps it', () => {
  const ref = { machine: 'pc', folder: 'agent1', mark: MARK, session: 's1' };
  const done = doneSaying(`saved on branch x\n${clearedLine('pc', 'agent1', MARK)}`);
  const st = (over: Partial<WorkItem>) => saves([item('w9', over)]).f.standing('pc', 'agent1');
  assert.deepEqual(st({ folderSave: ref, done }), { cleared: MARK });
  assert.deepEqual(st({ foldersTold: [ref], done }), { cleared: MARK });
  assert.deepEqual(st({ folderSave: ref, done, status: 'active' }), { open: 'w9' });
  assert.deepEqual(st({ foldersTold: [ref], done, status: 'active' }), {});
  assert.deepEqual(st({ folderSave: ref, done, status: 'cancelled' }), {});
  assert.deepEqual(st({ folderSave: ref, done: doneSaying('dropped it all') }), {});
  assert.deepEqual(st({ folderSave: { ...ref, mark: MARK2 }, done }), {});
  assert.deepEqual(st({ done }), {}, 'a request that was never about the folder');
});

test('w10896: only a person hears of a folder no worker is sent for; the rest is not worth a dispatcher turn', () => {
  const kept = '[machines] the light agent folder pc/agent1 is kept: delete refused: light folder agent1 holds unsaved work (x)';
  assert.equal(classifyDispatcherNotice(`${kept}; w901 was filed to see to it`).action, 'suppress');
  assert.notEqual(classifyDispatcherNotice(`${kept}; w901, filed to see to it, closed done: it stays until a person decides`).action, 'suppress');
});

function sweep(sessions: SessionInfo[], work: WorkItem[], drop: (cleared?: string) => Promise<unknown>) {
  const k = saves(work, sessions);
  const machine = { id: 'pc', online: true, sandboxes: [folder()] } as unknown as Machine;
  const drops: (string | undefined)[] = [];
  let now = NOW;
  const p = new PlaceAgain({
    sessions: () => sessions, machine: () => machine, machines: () => [machine], isLive: () => false, online: () => true, unityHolders: () => [],
    workOver: (s: SessionInfo) => (work.some((w) => w.sessionIds.includes(s.id) && w.status !== 'done') ? undefined : 'its request is closed'),
    keepLive: () => undefined, queued: () => true, stopLive: () => undefined, stopEditor: async () => undefined, switchBranch: async () => ({ notes: [] }),
    save: () => undefined, saveMachine: () => undefined, note: () => undefined, report: () => undefined, drain: () => undefined, now: () => now,
    agentOnly: () => true, seats: () => 2, light: () => true, makeLight: async () => folder(),
    dropLight: async (_m: string, id: string) => {
      const { cleared } = k.f.standing('pc', id);
      drops.push(cleared);
      return drop(cleared);
    },
    lightSaving: (m: string, id: string) => k.f.standing(m, id),
    lightKept: (m: string, sb: MachineSandbox, why: string) => k.f.kept(m, sb, why),
  } as unknown as ConstructorParameters<typeof PlaceAgain>[0]);
  const tick = async (later = 0) => {
    now += later;
    p.tick();
    await new Promise((r) => setTimeout(r, 5));
  };
  return { ...k, drops, tick };
}

test('w10896: the sweep: refused, one request filed, kept while it is open, asked again at once when it is cleared', async () => {
  const work = [item('w5')];
  const k = sweep([session('s1')], work, async (cleared) => {
    if (!cleared) throw new Error(refusal());
  });
  await k.tick();
  assert.equal(k.filed.length, 1);
  await k.tick(LIGHT_RETRY_MS + 1);
  await k.tick(LIGHT_RETRY_MS + 1);
  assert.deepEqual(k.drops, [undefined], 'an open request keeps the folder');
  Object.assign(work[1]!, { status: 'done', done: doneSaying(clearedLine('pc', 'agent1', MARK)) });
  await k.tick(1000);
  assert.deepEqual(k.drops, [undefined, MARK]);
  assert.equal(k.filed.length, 1);
});

test('w10896: a cleared folder refused again waits as ever, and is not asked about each minute', async () => {
  const work = [item('w5'), item('w9', { sessionIds: [], folderSave: { machine: 'pc', folder: 'agent1', mark: MARK, session: 's1' }, done: doneSaying(clearedLine('pc', 'agent1', MARK)) })];
  const k = sweep([session('s1')], work, async () => {
    throw new Error('delete refused: 1 program(s) run in it');
  });
  for (let i = 0; i < 5; i++) await k.tick(60_000);
  assert.equal(k.drops.length, 1);
  await k.tick(LIGHT_RETRY_MS);
  assert.equal(k.drops.length, 2);
});

test('w10896: what waits only for room is asked about again within the hour', async () => {
  const work = [item('w5'), item('w6', { status: 'active', sessionIds: [], folderSave: { machine: 'pc', folder: 'agent9', mark: MARK2, session: 'x' } })];
  const k = sweep([session('s1')], work, async () => {
    throw new Error(refusal());
  });
  await k.tick();
  assert.equal(k.filed.length, 0);
  work[1]!.status = 'done';
  await k.tick(LIGHT_SOON_MS + 1);
  assert.equal(k.filed.length, 1);
});

test('w10896: a folder whose worker runs, asks, or waits on open work is never asked about', async () => {
  for (const [s, status] of [[session('s1', { status: 'running' }), 'done'], [session('s1', { pendingPermissions: [{ id: 'p' } as never] }), 'done'], [session('s1', { wakeAt: iso(NOW + 9 * HOUR) }), 'active']] as [SessionInfo, WorkItem['status']][]) {
    const k = sweep([s], [item('w5', { status })], async () => undefined);
    await k.tick();
    assert.equal(k.drops.length + k.filed.length + k.told.length, 0);
  }
});

test('w10896: the request filed runs on that computer, for the person and on the account of the work, and its DONE clears the folder', async (t) => {
  const { store, agents } = await setupOnMachine(t);
  store.putWork(item('w5', { requestedBy: BEN, requesters: [BEN], payer: BEN, repo: 'Final-Factory/ff-factory' } as Partial<WorkItem>));
  store.putSession(session('s1'));
  const fs1 = (agents as unknown as { folderSaves: FolderSaves }).folderSaves;
  assert.match(fs1.kept('pc', folder(), refusal()).why, /was filed to see to it$/);
  const w = [...store.work.values()].find((x) => x.folderSave)!;
  assert.deepEqual([w.requestedBy.userId, w.priority, w.needs, w.repo, w.humanAsked, w.source], ['ben', 'low', 'agent', 'Final-Factory/ff-factory', false, undefined]);
  assert.deepEqual([w.machinePin?.ids, w.relatedIds, w.approval?.state], [['pc'], ['w5'], 'approved']);
  assert.ok(w.brief.includes(clearedLine('pc', 'agent1', MARK)));
  assert.match(store.work.get('w5')!.log.at(-1) ?? '', new RegExp(`${w.id} was filed`));
  store.putSession(session('s9', { machineSandbox: 'agent2', status: 'idle' }));
  store.putWork({ ...store.work.get(w.id)!, status: 'active', sessionIds: ['s9'] });
  store.putWork({ ...store.work.get(w.id)!, status: 'done', done: { s9: { at: iso(NOW), report: 'x', text: clearedLine('pc', 'agent1', MARK) } } });
  assert.deepEqual(fs1.standing('pc', 'agent1'), { cleared: MARK });
});

/** Light folder agent1 of a real store, a clone `r` in it, whose remote is a bare repository read as a network one. */
function real(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-saves-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const bare = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'one');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  const git: GitRun = async (cwd, a) => (a[0] === 'remote' && a[1] === 'get-url' ? { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' } : run('git', ['-C', cwd, ...a], { timeoutMs: 60_000 }));
  const write = (rel: string, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const store = (g: GitRun = git) => new LightFolders({ root: () => root, git: g });
  const refused = (o: { saved?: string } = {}, g?: GitRun) =>
    store(g).remove('agent1', { over: true, ...o }).then(() => assert.fail('it was deleted'), (e: Error) => splitFolderState(e.message));
  return { root, bare, dir, repo, sh, git, write, store, refused };
}

test('w10896: with real git: unsaved work refuses with its state\'s mark, and only that state, cleared, is deleted', async (t) => {
  const c = real(t);
  c.write('r/a.txt', 'mine\n');
  c.write('notes.md', 'findings');
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.sh(c.repo, 'commit', '-q', '--allow-empty', '-m', 'an own commit');
  fs.writeFileSync(path.join(c.repo, 'b.txt'), 'b');
  c.sh(c.repo, 'add', 'b.txt');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  const first = await c.refused();
  assert.match(first.why, /^delete refused: light folder agent1 holds unsaved work/);
  const items = first.state!.items.join('\n');
  for (const has of [/a\.txt \(/, /notes\.md \(/, /adds b/]) assert.match(items, has);
  assert.equal((await c.refused()).state!.mark, first.state!.mark, 'the same state, the same mark');
  c.write('late.md', 'written after the save');
  const later = await c.refused({ saved: first.state!.mark });
  assert.notEqual(later.state!.mark, first.state!.mark);
  assert.ok(fs.existsSync(path.join(c.dir, 'late.md')));
  await c.store().remove('agent1', { over: true, saved: later.state!.mark });
  assert.ok(!fs.existsSync(c.dir));
});

test('w10896: with real git: a commit, a stash, a branch or an index change alone each change the mark', async (t) => {
  const c = real(t);
  c.write('notes.md');
  const seen = new Set([(await c.refused()).state!.mark]);
  const step = async (what: string, f: () => unknown) => {
    f();
    const { mark } = (await c.refused()).state!;
    assert.ok(!seen.has(mark), what);
    seen.add(mark);
  };
  await step('a commit', () => c.sh(c.repo, 'commit', '-q', '--allow-empty', '-m', 'x'));
  await step('a branch', () => c.sh(c.repo, 'branch', 'keep'));
  await step('a stash', () => (c.write('r/a.txt', 'two!\n'), c.sh(c.repo, 'stash')));
  await step('an index flag', () => c.sh(c.repo, 'update-index', '--assume-unchanged', 'a.txt'));
});

test('w10896: with real git: leftovers open nothing: logs, build output, a squash-merged branch the remote dropped, an emptied checkout', async (t) => {
  const c = real(t);
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  for (const n of ['b', 'c']) {
    c.write(`r/${n}.txt`, n);
    c.sh(c.repo, 'add', '.');
    c.sh(c.repo, 'commit', '-q', '-m', n);
  }
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', c.bare, other], { stdio: 'ignore' });
  for (const n of ['b', 'c']) fs.writeFileSync(path.join(other, `${n}.txt`), n);
  c.sh(other, 'add', '.');
  c.sh(other, 'commit', '-q', '-m', 'squashed (#1)');
  fs.writeFileSync(path.join(other, 'd.txt'), 'later work');
  c.sh(other, 'add', '.');
  c.sh(other, 'commit', '-q', '-m', 'later');
  c.sh(other, 'push', '-q', 'origin', 'main');
  c.write('r/run.log');
  c.write('r/build/x.o');
  c.write('out.log');
  const emptied = path.join(c.dir, 'e');
  execFileSync('git', ['clone', '-q', c.bare, emptied], { stdio: 'ignore' });
  for (const n of fs.readdirSync(emptied)) if (n !== '.git') fs.rmSync(path.join(emptied, n), { recursive: true });
  await c.store().remove('agent1', { over: true });
  assert.ok(!fs.existsSync(c.dir));
});

test('w10896: with real git: a branch only partly in the trunk, or one the trunk took back, still counts', async (t) => {
  const c = real(t);
  c.sh(c.repo, 'checkout', '-q', '-b', 'w5-x');
  c.write('r/b.txt', 'b');
  c.sh(c.repo, 'add', '.');
  c.sh(c.repo, 'commit', '-q', '-m', 'adds b');
  assert.match((await c.refused()).state!.items.join('\n'), /adds b/);
  const other = path.join(c.root, 'other');
  execFileSync('git', ['clone', '-q', c.bare, other], { stdio: 'ignore' });
  fs.writeFileSync(path.join(other, 'b.txt'), 'b');
  c.sh(other, 'add', '.');
  c.sh(other, 'commit', '-q', '-m', 'squash');
  c.sh(other, 'revert', '--no-edit', 'HEAD');
  c.sh(other, 'push', '-q', 'origin', 'main');
  assert.match((await c.refused()).state!.items.join('\n'), /adds b/);
});

test('w10896: a remote that does not answer refuses without a mark, so nothing is filed on a guess', async (t) => {
  const c = real(t);
  const deaf: GitRun = async (cwd, a) => (a[0] === 'ls-remote' ? { code: 128, stdout: '', stderr: 'could not resolve host' } : c.git(cwd, a));
  const r = await c.refused({}, deaf);
  assert.match(r.why, /did not answer/);
  assert.equal(r.state, undefined);
});

test('w10896: a cleared mark never gets past a program that runs in the folder', async (t) => {
  const c = real(t);
  c.write('notes.md');
  const { mark } = (await c.refused()).state!;
  await assert.rejects(c.store().remove('agent1', { over: true, saved: mark, busy: () => 1 }));
  assert.ok(fs.existsSync(path.join(c.dir, 'notes.md')));
});
