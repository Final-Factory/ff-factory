import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupRules, DEFAULT_CLEANUP, planCleanup } from './cleanup.ts';
import { lockVerdict } from './staleLock.ts';

const DAY = 86_400_000;

/** A sandbox with one idle Burst library (what the stale-cache rules take) and a lock file, its Temp last written `lockDays` days ago. */
function world(t: { after: (fn: () => void) => void }, lockDays: number) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w10337l-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const sandboxes = path.join(root, 'sandboxes');
  const project = path.join(sandboxes, 'slot1');
  const jit = path.join(project, 'Library', 'BurstCache', 'JIT');
  const old = path.join(jit, `${'1'.repeat(32)}.so`);
  const lock = path.join(project, 'Temp', 'UnityLockfile');
  fs.mkdirSync(jit, { recursive: true });
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(old, 'x'.repeat(5000));
  fs.writeFileSync(lock, '');
  const age = (p: string, days: number) => fs.utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));
  age(old, 30);
  // Read after it was written, as a volume that keeps access times shows it: the idle rule needs one such file.
  const used = path.join(jit, `${'2'.repeat(32)}.so`);
  fs.writeFileSync(used, 'x');
  fs.utimesSync(used, new Date(now - DAY), new Date(now - 40 * DAY));
  for (const p of [jit, path.dirname(jit), path.join(project, 'Library')]) age(p, 2);
  age(lock, lockDays);
  age(path.dirname(lock), lockDays);
  const plan = async (cmds?: string[], mode: 'warn' | 'on' = 'on') => {
    const said: string[] = [];
    const rules = cleanupRules({ platform: 'linux', home: path.join(root, 'home'), tmp: path.join(root, 'tmp'), cacheRoots: [sandboxes] }, DEFAULT_CLEANUP);
    const items = await planCleanup({ rules, guard: { home: path.join(root, 'home'), keep: [sandboxes], inUse: [] }, now, staleLock: { mode, cmds: async () => cmds, log: (l) => said.push(l) } });
    return { took: items.filter((i) => i.rule === 'sandbox-lib-jit-idle').flatMap((i) => i.members ?? []), said };
  };
  return { project, old, plan, now };
}

test('w10337: the caches under a lock a dead editor left are taken once Temp lay a day unwritten and no Unity names the project', async (t) => {
  const w = world(t, 2);
  assert.deepEqual((await w.plan(['/bin/zsh -l', '/opt/unity/Editor/Unity -projectPath /srv/other'])).took, [w.old]);
});

test('w10337: under warn a stale lock is said and nothing under it is taken', async (t) => {
  const r = await (world(t, 2)).plan(['/bin/zsh -l'], 'warn');
  assert.deepEqual(r.took, []);
  assert.equal(r.said.length > 0 && /lock looks stale/.test(r.said[0]), true);
});

test('w10337: every doubt keeps the lock held: a live editor, one naming no project, a fresh Temp, processes unread or read as none', async (t) => {
  const w = world(t, 2);
  assert.deepEqual((await w.plan([`/opt/unity/Editor/Unity -batchmode -projectPath ${w.project}`])).took, []);
  assert.deepEqual((await w.plan(['/opt/unity/Editor/Unity'])).took, []);
  assert.deepEqual((await w.plan([])).took, []);
  assert.deepEqual((await w.plan(undefined)).took, []);
  const fresh = world(t, 0.5);
  assert.deepEqual((await fresh.plan(['/bin/zsh -l'])).took, []);
  assert.equal(await lockVerdict(path.join(w.project, 'none'), ['/bin/zsh']), undefined, 'no lock, no verdict');
});
