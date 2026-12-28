/**
 * w11567 step 1d: a project whose record says its work runs inside the main daemon gets no daemon of its own, and a computer with
 * one never goes back to code that would start one. Nothing writes the mark yet, so it is written by hand here.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ChildDaemons, childFiles } from '../machine/childDaemons.ts';
import { childrenFile } from '../machine/childrenList.ts';
import { HANDOVER_FILE, handoverProblem, INSIDE_FILE } from '../machine/handoverCode.ts';
import type { UpdateJob } from '../machine/selfUpdate.ts';
import { healBrokenCode, oldCodeProblem, putOldCodeBack } from '../scripts/worker/codeHeal.ts';
import { runJob, type JobDeps } from '../scripts/worker/linkJob.ts';
import { linuxCodeFolder } from '../scripts/worker/linuxCode.ts';
import { tmpDir } from './testTmp.ts';

const record = (project: string, more: object = {}) => ({ project, cap: 2, reserve: 1, assignedAt: '2026-12-27T00:00:00.000Z', ...more });
const list = (appDir: string, ...records: object[]) => {
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(childrenFile(appDir), JSON.stringify(records));
};
const code = (dir: string, version: string, ...files: string[]) => {
  for (const f of ['machine/daemon.ts', ...files]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), '');
  }
  fs.writeFileSync(path.join(dir, 'machine', 'VERSION'), `${version}\n`);
};

test('w11567: code that would start a second daemon for a project inside the main one is refused, by the file that obeys the mark', async () => {
  const root = path.join(import.meta.dirname, '..');
  for (const f of [INSIDE_FILE, HANDOVER_FILE]) assert.ok(fs.existsSync(path.join(root, f)), `${f} is what other releases look for: it is never renamed`);

  const dir = tmpDir('ff-inside-');
  const has = (...files: string[]) => (f: string) => files.includes(f);
  list(dir, record('game'), record('other', { inside: true }));
  assert.match((await handoverProblem(dir, 'the code', has(HANDOVER_FILE)))!, /could run inside the main program, and "other" runs inside it here/);
  assert.equal(await handoverProblem(dir, 'the code', has(HANDOVER_FILE, INSIDE_FILE)), undefined);
  list(dir, record('other', { inside: false }));
  assert.equal(await handoverProblem(dir, 'the code', has()), undefined, 'moved back out');
  list(dir, record('other', { inside: { since: 1 } }));
  assert.match((await handoverProblem(dir, 'the code', has()))!, /runs inside it here/, 'whatever a later release writes');
});

test('w11567: going back to the code that ran before is refused for what changed since, not for what it knew', async () => {
  const dir = tmpDir('ff-inside-back-');
  code(linuxCodeFolder(dir, 'app.old'), 'aaaaaaaaa');
  list(dir, record('game', { profile: 'full' }));
  assert.equal(await oldCodeProblem(dir), undefined, 'the sandboxes were not handed over since');
  list(dir, record('game', { profile: 'full', handedOver: true }));
  assert.match((await oldCodeProblem(dir))!, /the code from before \(aaaaaaaaa\) is from before two portals/);
  code(linuxCodeFolder(dir, 'app.old'), 'aaaaaaaaa', HANDOVER_FILE);
  assert.equal(await oldCodeProblem(dir), undefined);

  list(dir, record('game', { inside: true }));
  const ran: string[] = [];
  const run = async (what: string) => (ran.push(what), '');
  await assert.rejects(putOldCodeBack(dir, 'FFTest', process.platform, run), /"game" runs inside it here/);
  const said: string[] = [];
  assert.equal(await healBrokenCode(dir, 'FFTest', (l) => said.push(l), { run }), 'failed');
  assert.match(said.join('\n'), /could not put app\.old back: .*"game" runs inside it here/);
  assert.deepEqual(ran, [], 'nothing was moved or restarted');
  assert.ok(fs.existsSync(path.join(linuxCodeFolder(dir, 'app.old'), 'machine', 'VERSION')));
});

test('w11567: an update that fails keeps the new code when the old may not run, waits for its daemon, and says which it was', async () => {
  const [OLD, NEW] = ['a'.repeat(40), 'b'.repeat(40)];
  const failed = async (o: { up?: boolean; app?: string }) => {
    let t = 0;
    let swapped = false;
    let restarts = 0;
    let app: string | undefined = OLD;
    const deps: JobDeps = {
      say: () => undefined,
      update: async () => ((app = 'app' in o ? o.app : NEW), false),
      tools: async () => 0,
      uninstall: async () => undefined,
      version: (which) => (which === 'app' ? app : OLD),
      swapBack: async () => void (swapped = true),
      oldProblem: async () => 'a project runs inside',
      restart: async () => void restarts++,
      view: async () => (o.up && restarts ? { online: true, daemon: NEW } : { online: false }),
      save: () => undefined,
      sleep: async (ms) => void (t += ms),
      now: () => t,
    };
    const job: UpdateJob = { id: 'j1', form: 'update', commit: NEW, root: '/r', appDir: '/r/daemon', service: 'FFTest', createdAt: '2026-12-27T00:00:00.000Z', phase: 'running' };
    const r = await runJob(job, deps);
    assert.equal(swapped, false);
    assert.equal(r.ok, false);
    assert.match(r.note ?? '', /not put back: a project runs inside/);
    return { ...r, restarts };
  };
  const late = await failed({ up: true });
  assert.deepEqual([late.after, late.rollback, late.restarts], [NEW, undefined, 1]);
  const down = await failed({});
  assert.deepEqual([down.after, down.rollback], [NEW, 'failed']);
  const empty = await failed({ app: undefined });
  assert.deepEqual([empty.after, empty.rollback, empty.restarts], [undefined, 'failed', 0], 'no code in app: nothing to wait for');
});

function daemons(t: TestContext, ...records: object[]) {
  const root = path.join(tmpDir('ff-inside-run-'), 'ffw');
  const appDir = path.join(root, 'daemon');
  list(appDir, ...records);
  for (const r of records as { project: string }[]) fs.mkdirSync(childFiles(path.join(path.dirname(root), `ff-${r.project}`)).secrets, { recursive: true });
  const log: string[] = [];
  const sent: { type: string; project?: string; ok?: boolean; why?: string }[] = [];
  const tried: string[] = [];
  const children = new ChildDaemons({
    cfg: { portalUrl: 'http://127.0.0.1:1', id: 'm', token: 'p', root, repoPath: path.join(root, 'repo') },
    appDir,
    script: '/none.ts',
    nodeArgs: [],
    version: 'v',
    holds: () => ({ total: 6, parentUsed: 0 }),
    send: (m: (typeof sent)[number]) => void sent.push(m),
    log: (l: string) => void log.push(l),
    lockSecrets: async (d: string) => void fs.mkdirSync(d, { recursive: true }),
    spawn: (_: string, args: string[]) => {
      tried.push(args.join(' '));
      throw new Error('no process in this test');
    },
  } as unknown as ConstructorParameters<typeof ChildDaemons>[0]);
  t.after(() => children.stopAll());
  return { children, log, sent, tried, onDisk: () => JSON.parse(fs.readFileSync(childrenFile(appDir), 'utf8')) as unknown[] };
}

test('w11567: a project inside gets no daemon at a start, an assign or a sync, and is not unassigned; the others go on', async (t) => {
  const inside = record('inner', { inside: true });
  const full = record('final-factory', { profile: 'full', handedOver: true, inside: true });
  const d = daemons(t, inside, full, record('outer'));
  await d.children.start();
  assert.equal(d.tried.length, 1);
  assert.match(d.tried[0], /outer/);
  assert.equal(d.children.sandboxOwner(), 'final-factory', 'the main daemon keeps out of its sandboxes');
  for (const p of ['inner', 'final-factory']) assert.ok(d.log.some((l) => l.includes(`project ${p}: its work runs inside`)), p);

  d.sent.length = 0;
  const same = [inside, full, record('outer')].map((r) => ({ project: r.project, cap: 3, reserve: 1 }));
  await d.children.sync(same);
  await d.children.sync(same);
  assert.deepEqual(d.sent.filter((m) => /runs inside/.test(m.why ?? '')).map((m) => m.project).sort(), ['final-factory', 'inner'], 'said once each');

  await d.children.assign('inner', 4, 1, 'token');
  await d.children.unassign('inner');
  await d.children.unassign('final-factory', true);
  await d.children.sync([], ['inner', 'final-factory']);
  assert.ok(!d.sent.some((m) => m.type === 'project_unassigned'));
  assert.equal(d.tried.length, 1, 'still only the other one was started');
  assert.deepEqual(d.onDisk(), [inside, full, record('outer', { cap: 3 })], 'their records are untouched');
});

test('w11567: a light project whose mark allows its own daemon is started by a release that cannot run it inside, and keeps the mark', async (t) => {
  const inside = { ownDaemon: true, since: '2026-12-27T00:00:00.000Z' };
  const light = record('inner', { inside });
  const d = daemons(t, light, record('final-factory', { profile: 'full', handedOver: true, inside }), record('odd', { inside: { ownDaemon: 'yes' } }));
  await d.children.start();
  assert.equal(d.tried.length, 1);
  assert.match(d.tried[0], /inner/);
  assert.ok(d.log.some((l) => /project inner is marked to run inside .* its own program does its work/.test(l)));
  for (const p of ['final-factory', 'odd']) assert.ok(d.log.some((l) => l.includes(`project ${p}: its work runs inside`)), `${p}: a full project shares the root, and another mark is not known`);

  await d.children.assign('inner', 4, 1, 'token');
  assert.deepEqual(d.onDisk()[0], { ...light, cap: 4 }, 'a new credential does not take the mark');
  await d.children.sync([{ project: 'inner', cap: 5, reserve: 1 }]);
  assert.deepEqual(d.onDisk()[0], { ...light, cap: 5 });
  assert.ok(!d.sent.some((m) => m.project === 'inner' && /runs inside/.test(m.why ?? '')));

  const dir = tmpDir('ff-inside-own-');
  list(dir, light);
  assert.equal(await handoverProblem(dir, 'the code', () => false), undefined, 'any code starts its daemon, which is what the mark allows');
  list(dir, record('final-factory', { profile: 'full', handedOver: true, inside }));
  assert.match((await handoverProblem(dir, 'the code', (f) => f === HANDOVER_FILE))!, /runs inside it here/);
});
