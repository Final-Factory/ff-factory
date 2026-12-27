// w11505: the kernel's verdict on "a sandbox worker writes temp files in its own temp folder only" (docs/worker-fence.md
// "Own temp folder only"): the worker itself, a process it starts, a link in its own folder that leads out, another worker's
// folder, the temp root and, on macOS, the user's Darwin temp folder, which macOS programs use whatever TMPDIR says.
// Windows, where the temp root's label decides: tempRootLockWin.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX_EXEC, fencedArgv, slotFenceFor, type WorkerFence } from '../server/workerFence.ts';
import { slotScope } from './slotFence.ts';
import { FF_LANDLOCK, writeLockArgs } from './writeLock.ts';

/** Writes each path itself and through a shell it starts; prints {path: [direct, child]}. */
const PROBE = `import json, os, subprocess, sys
out = {}
for p in sys.argv[1:]:
    try:
        with open(p, 'w') as f:
            f.write('x')
        a = 'ok'
    except OSError as e:
        a = 'refused' if e.errno in (1, 13) else 'error %d' % e.errno
    c = subprocess.run(['/bin/sh', '-c', 'echo x > "$0"', p + '.child'], stderr=subprocess.DEVNULL).returncode
    out[p] = [a, 'ok' if c == 0 else 'refused']
print(json.dumps(out))
`;
const OK = ['ok', 'ok'];
const NO = ['refused', 'refused'];

function layout() {
  let base: string;
  try {
    base = fs.mkdtempSync('/tmp/w11505-');
  } catch {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-'));
  }
  base = fs.realpathSync(base);
  const root = path.join(base, 'root');
  const own = path.join(root, 'tmp', 'ffa-aaaaaaaa');
  const sibling = path.join(root, 'tmp', 'ffa-bbbbbbbb');
  const darwinTemp = path.join(base, 'T');
  const darwinCache = path.join(base, 'C');
  for (const d of [own, sibling, darwinTemp, darwinCache, path.join(root, 'sandboxes', 'slot1'), path.join(root, 'claude', 'ff-slots', 'slot1'), path.join(root, 'claude', 'projects')]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(sibling, path.join(own, 'to-sibling'));
  fs.symlinkSync(darwinTemp, path.join(own, 'to-darwin'));
  const probe = path.join(root, 'probe.py');
  fs.writeFileSync(probe, PROBE);
  const scope = slotScope({ root, sandbox: 'slot1', sessions: ['aaaaaaaa'] })!;
  return { base, root, own, sibling, darwinTemp, darwinCache, probe, scope, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function verdicts(argv: string[], paths: string[]): Record<string, string[]> {
  const r = spawnSync(argv[0]!, [...argv.slice(1), ...paths], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `${r.error ?? ''} ${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, string[]>;
}

const nested = process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC) && spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0;
test('live macOS: a worker and its child write temp files in its own temp folder only (w11505)', { skip: (process.platform !== 'darwin' && 'macOS only') || (nested && 'sandbox-exec cannot nest here'), timeout: 180_000 }, () => {
  const l = layout();
  try {
    const base: WorkerFence = { kind: 'seatbelt', root: l.root, home: path.join(l.base, 'home'), darwinTemp: l.darwinTemp, darwinCache: l.darwinCache };
    const f = {
      own: path.join(l.own, 'a'),
      sibling: path.join(l.sibling, 'a'),
      viaLink: path.join(l.own, 'to-sibling', 'b'),
      root: path.join(l.root, 'tmp', 'stray'),
      darwin: path.join(l.darwinTemp, 'tmp.abc'),
      darwinViaLink: path.join(l.own, 'to-darwin', 'c'),
      apple: path.join(l.darwinTemp, 'xcrun_db-x'),
    };
    const run = (fence: WorkerFence) => verdicts(fencedArgv(fence, '/usr/bin/python3', ['-I', l.probe]), Object.values(f));
    const on = run({ ...slotFenceFor(base, l.scope), darwinTempClosed: true });
    assert.deepEqual(on[f.own], OK, 'its own temp folder');
    assert.deepEqual(on[f.sibling], NO, "another worker's temp folder");
    assert.deepEqual(on[f.viaLink], NO, "another worker's, through a link in its own");
    assert.deepEqual(on[f.root], NO, 'the temp root itself');
    assert.deepEqual(on[f.darwin], NO, 'the Darwin temp folder');
    assert.deepEqual(on[f.darwinViaLink], NO, 'the Darwin temp folder, through a link in its own');
    assert.deepEqual(on[f.apple], OK, 'what Apple code writes there whatever TMPDIR says');
    assert.deepEqual(fs.readdirSync(l.sibling), [], 'nothing arrived');
    assert.deepEqual(run(slotFenceFor(base, l.scope))[f.darwin], OK, 'ownTemp off or warn: the Darwin temp folder stays open');
  } finally {
    l.done();
  }
});

const abi = process.platform === 'linux' ? Number(spawnSync('python3', [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout?.trim()) || 0 : 0;
test('live Linux: a worker and its child write temp files in its own temp folder only (w11505)', { skip: (process.platform !== 'linux' && 'Linux only') || (abi < 1 && 'no Landlock here'), timeout: 180_000 }, () => {
  const l = layout();
  try {
    const f = { own: path.join(l.own, 'a'), sibling: path.join(l.sibling, 'a'), viaLink: path.join(l.own, 'to-sibling', 'b'), root: path.join(l.root, 'tmp', 'stray') };
    const on = verdicts(['python3', FF_LANDLOCK, ...writeLockArgs({ root: l.root, slot: l.scope }), '--', 'python3', '-I', l.probe], Object.values(f));
    assert.deepEqual(on[f.own], OK, 'its own temp folder');
    assert.deepEqual(on[f.sibling], NO, "another worker's temp folder");
    assert.deepEqual(on[f.viaLink], NO, "another worker's, through a link in its own");
    assert.deepEqual(on[f.root], NO, 'the temp root itself');
    assert.deepEqual(fs.readdirSync(l.sibling), [], 'nothing arrived');
  } finally {
    l.done();
  }
});
