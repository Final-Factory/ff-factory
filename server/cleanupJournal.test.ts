import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { trimLogEntry } from '../machine/daemon.ts';
import { appendCleanupLog, CleanupRunner, CUT_OFF_NAMES, cutOffEntry, passMarkerFile, removeMembers, type CleanupRun, type PassMarker } from './cleanup.ts';
import { boundedDeletes, DeleteJournal, journaled, type JournalItem } from './cleanupJournal.ts';
import { readPortalLogs } from './portalLogs.ts';
import { cleanupPass } from './staleOutput.ts';
import { tmpDir } from './testTmp.ts';

const url = (f: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, f)).href);

/** A daemon's clean-up pass over `root`'s folders in a process of its own, which dies, with no chance to say anything, as `dieAt`'s turn comes. */
function cutOffPass(app: string, root: string, dieAt: string) {
  const code = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { CleanupRunner, passMarkerFile, cutOffEntry, appendCleanupLog } from ${url('cleanup.ts')};
    import { DeleteJournal } from ${url('cleanupJournal.ts')};
    import { cleanupPass } from ${url('staleOutput.ts')};
    const [app, root, dieAt] = process.argv.slice(1);
    const r = new CleanupRunner({
      settings: () => ({ everyMinutes: 60, softFreeGB: 0 }),
      diskPaths: () => [root], statfs: async () => ({ free: 1e12, total: 2e12 }),
      consumers: async () => [], log: () => {}, done: () => {},
      marker: passMarkerFile(app), journal: new DeleteJournal(app),
      cutOff: (_t, m) => appendCleanupLog(app, cutOffEntry(m, Date.now())),
      pass: (_low, opts) => cleanupPass({
        opts, mode: 'off', guard: { keep: [], inUse: [], home: path.join(root, 'nobody') },
        regular: async () => fs.readdirSync(root).sort().map((n) => ({ path: path.join(root, n), rule: 'test', why: 'old' })),
        stale: async () => ({ items: [], listed: [] }),
        busyNow: async (it) => { if (path.basename(it.path) === dieAt) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); } return undefined; },
      }),
    });
    await r.run('hourly');
    process.exit(7);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, app, root, dieAt], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(r.status, 0, 'cut off');
  assert.notEqual(r.status, 7, `the pass ended: ${r.stderr}`);
}

/** The next daemon start, its log where the portal reads this host's own. */
function start(app: string, pass: (opts: Parameters<ConstructorParameters<typeof CleanupRunner>[0]['pass']>[1]) => Promise<CleanupRun>) {
  return new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 0 }),
    diskPaths: () => [app],
    statfs: async () => ({ free: 1e12, total: 2e12 }),
    consumers: async () => [],
    log: (e) => appendCleanupLog(app, e),
    done: () => undefined,
    marker: passMarkerFile(app),
    journal: new DeleteJournal(app),
    cutOff: (_text, m) => appendCleanupLog(app, cutOffEntry(m, Date.now())),
    pass: (_low, opts) => pass(opts),
  });
}

const entries = (app: string) => fs.readFileSync(path.join(app, 'cleanup-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
const names = (list: { path: string }[]) => list.map((x) => path.basename(x.path)).sort();
function folders(root: string, all: string[]) {
  for (const n of all) {
    fs.mkdirSync(path.join(root, n), { recursive: true });
    fs.writeFileSync(path.join(root, n, 'f'), Buffer.alloc(1000));
  }
}
const logs = (app: string, grep: string) =>
  readPortalLogs({ dataDir: app, machineIds: () => [], machine: () => undefined } as unknown as Parameters<typeof readPortalLogs>[0], { source: 'cleanup', grep });

test('w11635: a pass killed half-way: every path it deleted is in the log, and in portal_logs', async () => {
  const app = tmpDir('journal-app-');
  const root = tmpDir('journal-root-');
  folders(root, ['a', 'b', 'c', 'd', 'e', 'f']);
  cutOffPass(app, root, 'd');
  assert.deepEqual(fs.readdirSync(root).sort(), ['d', 'e', 'f'], 'three went');
  start(app, async () => ({ removed: [], failed: [], bytes: 0 }));
  const [e, ...rest] = entries(app);
  assert.equal(rest.length, 0);
  assert.equal(e.cutOff, true);
  assert.deepEqual(names(e.removedAll), ['a', 'b', 'c']);
  for (const x of e.removedAll) {
    assert.ok(x.bytes >= 1000 && x.rule === 'test' && Date.parse(x.at) > 0, JSON.stringify(x));
    assert.equal(x.path, path.join(root, path.basename(x.path)), 'its own name, not the one it was renamed to');
  }
  // The last one's end is not waited for, so it may have been lost.
  assert.ok(e.removed >= 2 && e.freedBytes >= 2000, 'the count is of the deletes, not of the last step');
  const read = await logs(app, '] removed: ');
  for (const n of ['a', 'b', 'c']) assert.ok(read.includes(`removed: ${path.join(root, n)}  `), read);
});

test("w11635: a resumed pass keeps the first part's list, cut off again or finished", async () => {
  const app = tmpDir('journal-app-');
  const root = tmpDir('journal-root-');
  folders(root, ['a', 'b', 'c', 'd', 'e', 'f']);
  cutOffPass(app, root, 'c');
  cutOffPass(app, root, 'e');
  const resumed: boolean[] = [];
  const last = start(app, (opts) => {
    resumed.push(!!opts.resume);
    return cleanupPass({
      opts,
      mode: 'off',
      guard: { keep: [], inUse: [], home: path.join(root, 'nobody') },
      regular: async () => fs.readdirSync(root).map((n) => ({ path: path.join(root, n), rule: 'test', why: 'old' })),
      stale: async () => ({ items: [], listed: [] }),
    });
  });
  await last.run('hourly');
  const [first, second, done] = entries(app);
  assert.deepEqual(names(first.removedAll), ['a', 'b']);
  assert.deepEqual(names(second.removedAll), ['a', 'b', 'c', 'd'], "the first part's too");
  assert.deepEqual(names(done.removedAll), ['e', 'f']);
  assert.deepEqual(names(done.earlierAll), ['a', 'b', 'c', 'd']);
  assert.ok((await logs(app, 'removed before the restart')).includes(path.join(root, 'a')));
  assert.equal(fs.existsSync(path.join(app, 'cleanup-pass-removed.jsonl')), false, 'gone once a pass ends');
  // The next pass, which resumes none, has a list of its own.
  await last.run('hourly');
  assert.equal('earlierAll' in entries(app)[3], false);
  assert.deepEqual(resumed, [true, false]);
});

test('w11635: a line is in the file before its delete starts; what stayed, ended half-way or never ended', async () => {
  const app = tmpDir('journal-app-');
  const j = new DeleteJournal(app);
  await j.begin(5, false);
  const it = (p: string) => ({ path: p, bytes: 10, rule: 'r', why: 'w' });
  await j.run(async () => {
    await journaled(it('gone'), async () => {
      assert.deepEqual(j.load(5).map((x) => [x.path, x.part]), [['gone', true]]);
      return 7;
    });
    await assert.rejects(journaled(it('stayed'), async () => Promise.reject(new Error('busy')), true));
    await assert.rejects(journaled(it('half'), async () => Promise.reject(new Error('busy'))));
    await Promise.all(Array.from({ length: 200 }, (_, i) => journaled(it(`n${i}`), async () => {})));
  });
  await j.begins(it('never'));
  // A line the crash cut short, and the pass that goes on after it.
  fs.appendFileSync(path.join(app, 'cleanup-pass-removed.jsonl'), '\n{"n":999,"pa');
  await j.begin(6, true);
  const all = j.load(6);
  assert.deepEqual(all.filter((x) => !/^n\d/.test(x.path)).map((x) => [x.path, x.bytes, !!x.part]), [['gone', 7, false], ['half', 10, true], ['never', 10, true]]);
  assert.equal(all.filter((x) => /^n\d/.test(x.path) && !x.part).length, 200);
  assert.deepEqual(j.load(5), [], "never another pass's list");
  await j.begin(7, false);
  assert.deepEqual(j.load(7), []);
  await j.end();
  // Outside a pass, and with no folder to write in, a delete goes on as before.
  let ran = 0;
  await journaled(it('x'), async () => void ran++);
  const said: string[] = [];
  const none = new DeleteJournal(path.join(app, 'gone'), (l) => void said.push(l));
  await none.begin(1, false);
  await none.run(() => journaled(it('x'), async () => void ran++));
  assert.equal(ran, 2);
  assert.equal(said.length, 1);
  assert.equal(fs.existsSync(path.join(app, 'gone')), false);
});

test('w11635: a sweep of many entries is one line, with each nested target named and not counted twice', async () => {
  const app = tmpDir('journal-app-');
  const root = tmpDir('journal-root-');
  folders(root, ['unit1', 'unit2', 'nested']);
  const j = new DeleteJournal(app);
  await j.begin(1, false);
  const members = ['unit1', 'unit2', 'nested'].map((n) => path.join(root, n));
  await j.run(() => removeMembers({ path: root, rule: 'units', why: 'stale units', members, recheck: [members[2]] }, { removed: [], failed: [], bytes: 0 }));
  await j.begin(2, true); // what was not waited for is in
  const deleted = j.load(2);
  assert.deepEqual(deleted.map((x) => [x.path, !!x.part, !!x.inside]), [[root, false, false], [members[2], false, true]]);
  assert.match(deleted[0].why, /3 entries in it/);
  assert.ok(deleted[0].bytes >= 3000);
  await j.end();
});

test('w11635: a long list is cut and says how many more, in the log and in the portal', async () => {
  const deleted: JournalItem[] = Array.from({ length: CUT_OFF_NAMES + 50 }, (_, i) => ({ path: `/x/${i}`, bytes: i, rule: 'r', why: 'w', at: '2026-12-26T00:00:00.000Z' }));
  deleted[0].part = true;
  const m: PassMarker = { startedAt: 1, trigger: 'hourly', soFar: { removed: deleted.length + 9, bytes: 1 }, deleted };
  const e = cutOffEntry(m, Date.parse('2026-12-26T01:00:00Z'));
  const all = e.removedAll as JournalItem[];
  assert.equal(all.length, CUT_OFF_NAMES);
  assert.deepEqual([all[0].path, all[1].path], ['/x/0', `/x/${CUT_OFF_NAMES + 49}`], 'what had not ended, then the biggest');
  assert.match(all[0].why, /its delete had not ended/);
  assert.equal(e.removedMore, 50 + 10, 'the ones cut, and the ones the marker counted that no line names');
  const sent = trimLogEntry(e);
  assert.equal((sent.removedAll as unknown[]).length, 300);
  assert.equal(sent.removedMore, 60 + CUT_OFF_NAMES - 300);
  const app = tmpDir('journal-app-');
  appendCleanupLog(app, sent);
  assert.match(await logs(app, 'not named here'), /removed: 760 more, not named here/);
  assert.equal(boundedDeletes([], 5).more, 0);
  // A pass that ended: the biggest are the ones sent.
  const ended = trimLogEntry({ removedAll: Array.from({ length: 301 }, (_, i) => ({ path: `/y/${i}`, bytes: i })) });
  assert.equal(ended.removedMore, 1);
  assert.equal((ended.removedAll as { path: string }[])[0].path, '/y/300');
});
