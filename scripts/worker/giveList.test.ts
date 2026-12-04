import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { giveArgs, giveList, givePlan } from './worker.ts';
import { refsDanglingLstat } from '../../server/testRefs.ts';

const LINK = process.platform === 'win32' ? 'junction' : 'dir';

test("review w7005 (w5616): the installer's ownership walk under claude never goes through a link, a slot home's projects junction included", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claude = path.join(root, 'claude');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(claude, 'projects', 'p1'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'plugins'));
  fs.writeFileSync(path.join(claude, '.claude.json'), '{}');
  fs.mkdirSync(path.join(claude, 'ff-slots', 'slot1', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'ff-slots', 'slot1', 'settings.json'), '{}');
  fs.mkdirSync(outside);
  fs.symlinkSync(path.join(claude, 'projects'), path.join(claude, 'ff-slots', 'slot1', 'projects'), LINK);
  fs.symlinkSync(outside, path.join(claude, 'planted'), LINK);
  fs.symlinkSync(outside, path.join(claude, 'ff-slots', 'slot2'), LINK);
  // review w7023: links whose target is gone, which lstat cannot read on a Dev Drive (simulated), never fail the walk
  fs.mkdirSync(path.join(root, 'gone'));
  fs.symlinkSync(path.join(root, 'gone'), path.join(claude, 'ff-slots', 'slot3'), LINK);
  fs.symlinkSync(path.join(root, 'gone'), path.join(claude, 'ff-slots', 'slot1', 'stray'), LINK);
  fs.rmdirSync(path.join(root, 'gone'));
  refsDanglingLstat(t);

  const got = giveList(claude, ['ff-slots', '*']).map((g) => `${path.relative(root, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}`).sort();
  assert.deepEqual(got, [
    'claude',
    'claude/.claude.json /T',
    'claude/ff-slots',
    'claude/ff-slots/slot1',
    'claude/ff-slots/slot1/plugins /T',
    'claude/ff-slots/slot1/settings.json /T',
    'claude/plugins /T',
    'claude/projects /T',
  ]);
});

test('w8015: a file is given without /T (its /T walks the whole tree for its name), a link never, a folder with a link inside one entry at a time', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const r = path.join(root, 'ffw');
  fs.mkdirSync(path.join(r, 'clean', 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(r, 'clean', 'a', 'b', 'x.txt'), '1');
  fs.writeFileSync(path.join(r, 'root.json'), '{}');
  fs.mkdirSync(path.join(r, 'tmp', 'run', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(r, 'tmp', 'quiet'), { recursive: true });
  fs.writeFileSync(path.join(r, 'tmp', 'run', 'log.txt'), '1');
  fs.writeFileSync(path.join(r, 'tmp', 'quiet', 'q.txt'), '1');
  fs.mkdirSync(path.join(root, 'sandboxes', 'sb1'), { recursive: true });
  fs.symlinkSync(path.join(root, 'sandboxes'), path.join(r, 'tmp', 'run', 'sandboxes'), LINK);
  fs.symlinkSync(path.join(root, 'sandboxes'), path.join(r, 'linked'), LINK);
  const rel = (gs: { path: string; recursive: boolean }[]) => gs.map((g) => `${path.relative(r, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}`).sort();

  assert.deepEqual(rel(givePlan(path.join(r, 'root.json'))), ['root.json'], 'a file: no /T, even asked for recursive');
  assert.deepEqual(giveArgs(givePlan(path.join(r, 'root.json'))[0], 'Lothsahn'), [path.join(r, 'root.json'), '/setowner', 'Lothsahn', '/C', '/Q']);
  assert.deepEqual(rel(givePlan(path.join(r, 'clean'))), ['clean /T'], 'a folder with no link under it: one walk');
  assert.deepEqual(giveArgs(givePlan(path.join(r, 'clean'))[0], 'Lothsahn'), [path.join(r, 'clean'), '/setowner', 'Lothsahn', '/T', '/C', '/Q']);
  assert.deepEqual(rel(givePlan(path.join(r, 'clean'), false)), ['clean'], 'not recursive: the folder alone');
  assert.deepEqual(rel(givePlan(path.join(r, 'linked'))), [], 'a link: not given, not walked');
  assert.deepEqual(rel(givePlan(path.join(r, 'gone.log'))), [], 'a missing file: nothing (its /T would walk the tree, exit 0)');
  assert.deepEqual(rel(givePlan(path.join(r, 'tmp'))), ['tmp', 'tmp/quiet /T', 'tmp/run', 'tmp/run/deep /T', 'tmp/run/log.txt'], 'around the link, never through it');
});
