/**
 * w11778: what a daemon and an agent host write again and again is written off the event loop, where a slow disk under the fence held
 * Wingman's daemon on BEAST. The synchronous calls are counted, none is timed.
 */
import { syncLooks } from './syncLooksTestKit.ts'; // first: it counts what the fence takes hold of as it loads
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CloneLedger } from './cloneLedger.ts';
import { RepoVerdictCache } from '../server/cleanup.ts';
import { offLoop } from '../server/fsChecks.ts';
import { tmpDir } from '../server/testTmp.ts';
import { maintainLogs } from './logRetention.ts';
import { everyWorkerNoted, renewNote, SandboxWorkers, workersNoted, writeWorkers, type Note, type SandboxWorkersDeps } from './sandboxWorkers.ts';

function calls(t: TestContext): string[] {
  const seen = syncLooks(t);
  const it = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of ['readFileSync', 'writeFileSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'renameSync', 'openSync', 'unlinkSync']) {
    const was = it[name]!;
    it[name] = (...a) => (seen.push(`${name} ${String(a[0])}`), was(...a));
    t.after(() => void (it[name] = was));
  }
  return seen;
}

const NOW = 1_790_000_000_000;

function workers(t: TestContext, d: Partial<SandboxWorkersDeps> & { light?: boolean } = {}) {
  const root = tmpDir('w11778-notes-', t);
  const dir = path.join(root, 'sandboxes', 's1');
  fs.mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  const w = new SandboxWorkers({
    places: () => [{ id: 's1', path: dir, light: d.light }],
    stranger: (id) => (id === 'other' ? 'unknown' : undefined),
    remembered: () => new Map(),
    running: () => undefined,
    processIn: async () => undefined,
    hostDir: () => undefined,
    alive: () => false,
    changed: () => {},
    log: (l) => void lines.push(l),
    now: () => NOW,
    ...d,
  });
  const note = (id: string) => JSON.parse(fs.readFileSync(path.join(root, 'sandboxes', '.ff-workers', 's1', `${id}.json`), 'utf8')) as Note;
  return { root, dir, w, note, lines };
}

test('a running worker is noted again with no synchronous call here, by the file-check thread', async (t) => {
  const { dir, w, note } = workers(t);
  writeWorkers(dir, ['me'], { at: 1 });
  const seen = calls(t);
  await w.stillRuns('s1', 'me', () => true);
  await w.noteAllLater();
  assert.deepEqual(seen.splice(0), []);
  assert.equal(note('me').at, NOW);
});

test('a worker with no note yet is noted as before, and one that ended meanwhile is not', async (t) => {
  const { dir, w, note } = workers(t);
  await w.stillRuns('s1', 'gone', () => false);
  assert.equal(workersNoted(dir), undefined);
  await w.stillRuns('s1', 'me', () => true);
  assert.equal(note('me').at, NOW);
});

test('noteAllLater notes a sandbox that has no note', async (t) => {
  const { dir, w } = workers(t, { remembered: () => new Map([['old', 5]]) });
  await w.noteAllLater();
  assert.deepEqual(workersNoted(dir), ['old']);
});

test('a note is never made again for a sandbox deleted since it was asked', (t) => {
  const { dir } = workers(t);
  assert.equal(renewNote(dir, 'me', { at: NOW }), false);
  assert.equal(workersNoted(dir), undefined);
});

test('an empty agent folder still loses the notes of others that no longer run', async (t) => {
  const { dir, w } = workers(t, { light: true });
  writeWorkers(dir, ['me', 'other'], { at: 1 });
  await w.stillRuns('s1', 'me', () => true);
  assert.deepEqual(workersNoted(dir), ['me']);
});

test('an agent folder that was emptied gets its notes marked as whole', async (t) => {
  const { dir, w } = workers(t, { light: true });
  writeWorkers(dir, ['me'], { at: 1 });
  assert.equal(everyWorkerNoted(dir), undefined, 'the control');
  await w.stillRuns('s1', 'me', () => true);
  assert.deepEqual(everyWorkerNoted(dir), ['me']);
  const seen = calls(t);
  await w.stillRuns('s1', 'me', () => true);
  assert.deepEqual(seen.splice(0), [], 'and is only renewed from then on');
  writeWorkers(dir, ['known'], { at: 1 });
  seen.splice(0);
  await w.stillRuns('s1', 'me', () => true);
  assert.deepEqual(seen.splice(0), [], 'beside a known worker too');
});

test('a late renewal leaves a newer note alone', (t) => {
  const { dir, note } = workers(t);
  writeWorkers(dir, ['me'], { at: NOW + 5 });
  assert.equal(renewNote(dir, 'me', { at: NOW }), true);
  assert.equal(note('me').at, NOW + 5);
  writeWorkers(dir, ['me'], { at: Date.now() + 3_600_000 });
  renewNote(dir, 'me', { at: NOW });
  assert.equal(note('me').at, NOW, 'one from before the clock was put back is corrected');
});

test('one note of a worker is written at a time', async (t) => {
  let asked = 0;
  let done = (_: boolean) => {};
  const { w } = workers(t, { renew: () => (asked++, new Promise((r) => (done = r))) });
  const first = w.stillRuns('s1', 'me', () => true);
  await w.stillRuns('s1', 'me', () => true);
  assert.equal(asked, 1);
  done(true);
  await first;
});

test('a note that cannot be written is said once', async (t) => {
  const { dir, w, lines } = workers(t, { renew: () => Promise.reject(new Error('disk')) });
  fs.mkdirSync(path.dirname(path.join(path.dirname(dir), '.ff-workers', 's1')), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(dir), '.ff-workers', 's1'), 'not a folder');
  await w.stillRuns('s1', 'me', () => true);
  await w.stillRuns('s1', 'me', () => true);
  assert.equal(lines.filter((l) => /could not be noted/.test(l)).length, 1);
});

test('the clean-up\'s verdicts are kept with no synchronous write', async (t) => {
  const dir = tmpDir('w11778-verdicts-', t);
  const repo = path.join(dir, 'clone');
  fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const file = path.join(dir, 'kept', 'verdicts.json');
  const cache = new RepoVerdictCache(file);
  await cache.check('unpushed', repo, async () => 'work', NOW);
  const seen = calls(t);
  await Promise.all([cache.save(NOW), cache.save(NOW)]);
  assert.deepEqual(seen.splice(0), []);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['verdicts.json']);
});

test('the clean-up keeps whose turn it is with no synchronous write', async (t) => {
  const file = path.join(tmpDir('w11778-ledger-', t), 'kept', 'judged.json');
  const l = new CloneLedger(file);
  l.turn('/a', NOW); // reads the file, once
  const seen = calls(t);
  await l.begin('/a', NOW);
  assert.deepEqual(seen.splice(0), []);
  assert.equal(new CloneLedger(file).turn('/a', NOW), NOW);
});

test('the daemon rolls its log itself, and the thread does the rest', async (t) => {
  const dir = tmpDir('w11778-logs-', t);
  fs.writeFileSync(path.join(dir, 'supervisor.log'), 'x'.repeat(100));
  fs.writeFileSync(path.join(dir, 'daemon.log.prev'), 'old');
  const rolled = maintainLogs(dir, { only: 'roll', retention: { rollBytes: 10 } });
  assert.equal(rolled.rolled.length, 1);
  assert.deepEqual(rolled.adopted, []);
  const rest = await offLoop('maintainLogs', dir);
  assert.deepEqual([rest.rolled.length, rest.adopted.length, rest.errors], [0, 1, []]);
});
