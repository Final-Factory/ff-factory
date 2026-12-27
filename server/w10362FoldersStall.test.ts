import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planFolders, renderFolders, type CleanupFacts, type FolderRow } from './cleanupFolders.ts';
import { foldersMain } from '../machine/leftovers.ts';

/** w10362: on LothDesktop `ff-leftovers folders` ran 19 minutes without a word, one slow git after another. */
const never = () => new Promise<never>(() => {});
/** The repos here are empty `.git` folders, which the real look (w11687) cannot read and so keeps. */
const unsaved = async () => ({});

/** Orphan temp folders (DELETE by the ledger), those in `repos` each with a git repo at `ff`. */
function world(t: TestContext, plain: string[], repos: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10362-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tempRoot = path.join(root, 'tmp');
  for (const sid of [...plain, ...repos]) fs.mkdirSync(path.join(tempRoot, `ffa-${sid}`), { recursive: true });
  for (const sid of repos) fs.mkdirSync(path.join(tempRoot, `ffa-${sid}`, 'ff', '.git'), { recursive: true });
  const facts: CleanupFacts = { at: new Date(Date.now() + 1000).toISOString(), connected: true, root, tempRoot, sandboxes: [], live: [], resumable: [], owners: {}, open: [], closed: [], known: [...plain, ...repos], contextAt: new Date().toISOString() };
  return { root, facts };
}

test('w10362: a git check that never answers is given up, named and kept; the other folders are judged and printed', async (t) => {
  const { facts } = world(t, ['a1a1a1a1'], ['b2b2b2b2', 'c3c3c3c3']);
  const printed: FolderRow[] = [];
  const stalls: string[] = [];
  const rows = await planFolders(facts, {
    sizes: 'none', // measuring real folders can itself take 200 ms on a loaded machine
    clock: { stepMs: 200, endAt: Date.now() + 60_000 },
    unpushedWork: (d) => (d.includes('b2b2b2b2') ? never() : Promise.resolve(undefined)),
    unsaved,
    onRow: (r) => printed.push(r),
    onStall: (s) => stalls.push(s),
  });
  const row = (sid: string) => rows.find((r) => r.path.endsWith(sid))!;
  assert.equal(row('a1a1a1a1').verdict, 'delete');
  assert.equal(row('c3c3c3c3').verdict, 'delete', 'the folder after the stalled one is still judged');
  assert.equal(row('b2b2b2b2').verdict, 'keep', 'never deletable on a check that did not answer');
  assert.match(row('b2b2b2b2').why, /not judged: the git checks of .*ffa-b2b2b2b2.ff: no answer in/);
  assert.equal(stalls.length, 1);
  assert.deepEqual(rows.stalled, stalls);
  assert.equal(printed.length, rows.length, 'every row is handed on as it is judged');
  assert.match(renderFolders(rows, facts), /STALLED: 1 step[^]*INCOMPLETE/);
});

test('w11687: a look for unsaved files that never answers is given up the same way, and its folder kept', async (t) => {
  const { facts } = world(t, [], ['b2b2b2b2', 'c3c3c3c3']);
  const rows = await planFolders(facts, {
    sizes: 'none',
    clock: { stepMs: 200, endAt: Date.now() + 60_000 },
    unpushedWork: async () => undefined,
    unsaved: (d) => (d.includes('b2b2b2b2') ? never() : unsaved()),
  });
  const row = (sid: string) => rows.find((r) => r.path.endsWith(sid))!;
  assert.equal(row('b2b2b2b2').verdict, 'keep');
  assert.match(row('b2b2b2b2').why, /not judged: the look for unsaved files in .*ffa-b2b2b2b2: no answer in/);
  assert.equal(row('c3c3c3c3').verdict, 'delete');
  assert.equal(rows.stalled!.length, 1);
});

test('w10362: when the time runs out the step in hand is named and the folders never reached are listed, not judged', async (t) => {
  const { facts } = world(t, ['a1a1a1a1'], ['b2b2b2b2', 'c3c3c3c3', 'd4d4d4d4']);
  const rows = await planFolders(facts, { clock: { stepMs: 60_000, endAt: Date.now() + 1500 }, unpushedWork: never });
  assert.equal(rows.find((r) => r.path.endsWith('a1a1a1a1'))?.verdict, 'delete', 'what needs no git comes first');
  assert.match(rows.stalled!.join(), /the git checks of .*still waiting after .* when the time limit ran out/);
  assert.equal(rows.unjudged!.length, 2);
  assert.ok(rows.unjudged!.every((p) => !rows.some((r) => r.path === p)));
  assert.match(renderFolders(rows, facts), /NOT JUDGED: 2 folder/);
});

test('w11565: a timer that fires a little before the time limit still ends the listing: no further folder is begun', async (t) => {
  const { facts } = world(t, [], ['b2b2b2b2', 'c3c3c3c3', 'd4d4d4d4']);
  const real = globalThis.setTimeout;
  t.after(() => (globalThis.setTimeout = real));
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => real(fn, Math.max(0, (ms ?? 0) - 100), ...a)) as typeof setTimeout;
  const rows = await planFolders(facts, { sizes: 'none', clock: { stepMs: 60_000, endAt: Date.now() + 1500 }, unpushedWork: never });
  assert.equal(rows.stalled!.length, 1);
  assert.equal(rows.unjudged!.length, 2);
});

test('w10362: each repo of a folder has its own limit, so a folder of many slow repos is judged', async (t) => {
  const { root, facts } = world(t, [], ['b2b2b2b2']);
  for (const n of ['r1', 'r2', 'r3', 'r4']) fs.mkdirSync(path.join(root, 'tmp', 'ffa-b2b2b2b2', n, '.git'), { recursive: true });
  const slow = () => new Promise<undefined>((r) => setTimeout(() => r(undefined), 400));
  const rows = await planFolders(facts, { sizes: 'none', clock: { stepMs: 1500, endAt: Date.now() + 60_000 }, unpushedWork: slow, unsaved });
  assert.equal(rows.stalled, undefined);
  assert.equal(rows[0]!.verdict, 'delete');
});

test('w10362: the command gives up a process list that never comes, says so and exits 3', async (t) => {
  const { root, facts } = world(t, ['a1a1a1a1'], []);
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const run = async (slots: () => Promise<never> | Promise<{ host: string; alive: () => boolean; procs: string[] }>, stepMs: number) => {
    const out: string[] = [];
    const code = await foldersMain('folders', [], { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv, Date.now(), (s) => void out.push(s), slots, Date.now(), { stepMs, endAt: Date.now() + 60_000 });
    return { code, text: out.join('') };
  };
  const hung = await run(never, 200);
  assert.equal(hung.code, 3);
  assert.match(hung.text, /^STALLED reading this machine's process list: no answer in/m);
  assert.match(hung.text, /INCOMPLETE/);
  assert.match(hung.text, /ffa-a1a1a1a1/, 'the folders are judged all the same');
  const fine = await run(async () => ({ host: 'h', alive: () => false, procs: [] }), 30_000);
  assert.equal(fine.code, 0);
  assert.doesNotMatch(fine.text, /STALLED|INCOMPLETE/);
});
