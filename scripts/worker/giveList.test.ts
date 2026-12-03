import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { giveList } from './worker.ts';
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
