import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SlotLeavings, type LeavingsOptions } from './slotLeavings.ts';

const HOUR = 60 * 60_000;

/** A worker root with what agent2 (at the limit) and agent9 (above it) left; their folders are gone unless `there`. */
function rig(t: TestContext, o: { there?: string[]; used?: string[]; unreadable?: boolean } & Partial<LeavingsOptions> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leavings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel: string, text = 'x', ageMs = 0) => {
    const p = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    if (ageMs) fs.utimesSync(p, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
    return p;
  };
  put('claude/projects/slug/a.jsonl', 'transcript');
  for (const id of ['agent2', 'agent9', 'slot1']) {
    put(`cache/slots/${id}/uv/a`);
    put(`home/workers/${id}/.gitconfig`);
    put(`claude/ff-slots/${id}/settings.json`);
    fs.symlinkSync(path.join(root, 'claude', 'projects'), path.join(root, 'claude', 'ff-slots', id, 'projects'), 'junction');
    fs.mkdirSync(path.join(root, 'test-history', id), { recursive: true });
    put(`unity-slots/shell-groups/${id}/0123abcd.tsv`, 'x', 3 * HOUR);
    fs.mkdirSync(path.join(root, 'unity-slots', 'procs', id), { recursive: true });
  }
  const { there = [], used = [], unreadable, ...more } = o;
  const l = new SlotLeavings({
    root,
    slotsDir: path.join(root, 'unity-slots'),
    appDir: path.join(root, 'daemon'),
    folderThere: (id) => (unreadable ? undefined : there.includes(id)),
    inUse: (id) => used.includes(id),
    sessionKept: () => false,
    ...more,
  });
  const PARENTS = ['cache/slots', 'home/workers', 'claude/ff-slots', 'test-history', 'unity-slots/shell-groups', 'unity-slots/procs'];
  const of = (id: string) => PARENTS.filter((p) => fs.readdirSync(path.join(root, p)).some((n) => n.includes(id)));
  return { root, l, put, of, PARENTS };
}

test('w10895: all a deleted folder above the limit left goes; numbers within it, game slots and shared folders stay', async (t) => {
  const r = rig(t);
  const pass = await r.l.sweep(7);
  assert.deepEqual(pass.kept, []);
  assert.equal(pass.removed.length, r.PARENTS.length + 1);
  assert.deepEqual(r.of('agent9'), []);
  assert.deepEqual(r.of('agent2'), r.PARENTS.filter((p) => p !== 'cache/slots'), 'only its tool caches go');
  assert.deepEqual(r.of('slot1'), r.PARENTS);
  assert.equal(fs.readFileSync(path.join(r.root, 'claude/projects/slug/a.jsonl'), 'utf8'), 'transcript', 'the link to the shared transcripts is not followed');
  assert.deepEqual((await r.l.sweep(7)).removed, []);
});

test('w10895: nothing goes while the folder is on disk, is used, cannot be read, or no limit is known', async (t) => {
  for (const o of [{ there: ['agent2', 'agent9'] }, { used: ['agent2', 'agent9'] }, { unreadable: true }]) {
    const r = rig(t, o);
    assert.deepEqual((await r.l.sweep(7)).removed, []);
    assert.deepEqual((await r.l.dropCache('agent9')).removed, []);
    assert.deepEqual(r.of('agent9'), r.PARENTS);
  }
  const r = rig(t);
  assert.deepEqual((await r.l.sweep(undefined)).removed, []);
});

test('w10895: what may exist only there is kept, with the reason', async (t) => {
  const cases: [string, RegExp][] = [
    ['home/workers/agent9/notes.md', /notes\.md/],
    ['home/workers/agent9/.codex/sessions/2026/s.jsonl', /may exist only there/],
    ['claude/ff-slots/agent9/plans/p.md', /may exist only there/],
    ['claude/ff-slots/agent9/projects.replaced-2026-12-01T00-00-00-000Z/slug/a.jsonl', /projects\.replaced/],
    ['home/workers/agent9/.claude/projects.replaced-2026-12-01/a.jsonl', /projects\.replaced/],
    ['home/workers/agent9/.gemini/antigravity-cli/conversations/c.db', /may exist only there/],
    ['test-history/agent9/run.json', /not all sent/],
    ['gamedata/sandboxes/agent9/save.ffs', /game data/],
    ['unity-slots/shell-groups/agent9/89abcdef.tsv', /last 2 hours/],
  ];
  for (const [rel, why] of cases) {
    const r = rig(t);
    const p = r.put(rel);
    const pass = await r.l.sweep(7);
    assert.equal(pass.kept.length, 1, rel);
    assert.match(pass.kept[0].why, why);
    assert.ok(fs.existsSync(p), rel);
  }
  // w11175: only the small leavings' own rule lets an empty shell folder go, behind its own mode.
  const shell = rig(t);
  fs.mkdirSync(path.join(path.dirname(shell.put('home/workers/agent9/.gitconfig')), 'Desktop'));
  assert.match((await shell.l.sweep(7)).kept[0]?.why ?? '', /Desktop/);
  const waiting = rig(t, { sessionKept: (s) => s === '0123abcd' });
  assert.match((await waiting.l.sweep(7)).kept[0].why, /0123abcd may still have programs/);
});

test('w10895: a transcripts folder of its own, not the link, is kept', async (t) => {
  const r = rig(t);
  fs.rmSync(path.join(r.root, 'claude/ff-slots/agent9/projects'));
  const own = r.put('claude/ff-slots/agent9/projects/slug/b.jsonl');
  assert.match((await r.l.sweep(7)).kept[0].why, /b\.jsonl/);
  assert.ok(fs.existsSync(own));
});

test('w10895: a removal that fails is told and tried again until it is gone, limit or not', async (t) => {
  let locked = true;
  const r = rig(t, {
    remove: async (d) => {
      if (locked) throw new Error('EBUSY');
      fs.rmSync(d, { recursive: true });
    },
  });
  const first = await r.l.sweep(7);
  assert.equal(first.kept.length, r.PARENTS.length + 1);
  assert.match(first.kept[0].why, /could not be removed \(EBUSY\); tried again/);
  locked = false;
  const second = await r.l.sweep(undefined);
  assert.deepEqual(second.kept, []);
  assert.deepEqual(r.of('agent9'), []);
});

test('w10895: a number used again gets no slot cache of the folder before it, at any number', async (t) => {
  const r = rig(t);
  await r.l.dropCache('agent2');
  assert.ok(!fs.existsSync(path.join(r.root, 'cache/slots/agent2')));
  assert.ok(fs.existsSync(path.join(r.root, 'home/workers/agent2')), 'its home stays for the next worker');
  await r.l.dropCache('slot1');
  assert.ok(fs.existsSync(path.join(r.root, 'cache/slots/slot1')), 'a game sandbox is not a light folder');
});

test('w10895: nothing outside the worker root is touched', async (t) => {
  const r = rig(t);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, 'agent9'));
  fs.rmSync(path.join(r.root, 'home', 'workers'), { recursive: true });
  fs.symlinkSync(other, path.join(r.root, 'home', 'workers'), 'junction');
  await r.l.sweep(7);
  assert.ok(fs.existsSync(path.join(other, 'agent9')));
});

test('w10895: a tool cache folder slotCaches.ts is still merging from is left to it', async (t) => {
  const r = rig(t);
  const p = r.put('cache/slots/.ff-gone-agent9-1700000000000/uv/a');
  await r.l.sweep(7);
  assert.ok(fs.existsSync(p));
});

test('w10895: a tool cache that could not be moved goes at the next pass, at a number within the limit too', async (t) => {
  const r = rig(t, { used: [] });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  assert.match((await r.l.dropCache('agent2')).kept[0].why, /could not be moved aside \(EBUSY\)/);
  t.mock.restoreAll();
  assert.equal(fs.promises.rename, rename);
  await r.l.sweep(7);
  assert.ok(!fs.existsSync(path.join(r.root, 'cache/slots/agent2')));
});

test('w10397: a number whose leavings are being moved aside is settled only once they are', async (t) => {
  const r = rig(t, { used: [] });
  const rename = fs.promises.rename;
  let go = () => {};
  const held = new Promise<void>((done) => (go = done));
  let begun = () => {};
  const began = new Promise<void>((done) => (begun = done));
  t.mock.method(fs.promises, 'rename', async (a: string, b: string) => (begun(), await held, rename(a, b)));
  const drop = r.l.dropCache('agent2');
  await began;
  let settled = false;
  const wait = r.l.settled('agent2').then(() => (settled = true));
  await r.l.settled('agent3'); // another number waits for nothing
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(settled, false);
  go();
  await wait;
  assert.ok(!fs.existsSync(path.join(r.root, 'cache/slots/agent2')));
  await drop;
});

test('w10895: an agent whose folder is not known holds every number, and that is told', async (t) => {
  const r = rig(t, { blocked: () => 'an agent runs whose folder is not known' });
  const pass = await r.l.sweep(7);
  assert.deepEqual(pass.removed, []);
  assert.deepEqual(pass.kept.map((k) => k.why), ['an agent runs whose folder is not known']);
});
