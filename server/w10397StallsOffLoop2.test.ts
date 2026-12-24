import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deps, world } from './ffuSlotsTestKit.ts';
import { slotCheckout, takeSlot } from '../machine/ffuSlots.ts';
import { QUIET_LOCK_TOUCH_MS, fileQuietLock } from '../machine/benchQuiet.ts';
import { PersonPlay } from '../machine/personPlay.ts';
import { readLowered, writeLoweredOffLoop } from '../machine/ciFirstWin.ts';
import { portRegistry } from '../machine/compileCachePorts.ts';
import { offLoop } from './fsChecks.ts';

/** w10397, second round: what still held LothDesktop's event loop or slots' lock in the 24 hours after the first fixes. */

function tmp(t: { after: (fn: () => void) => void }) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10397b-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return d;
}

async function until(ok: () => boolean) {
  for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), 'never came true');
}

test("w10397: a take's CRLF look runs once the slots' lock is free, and one that fails still answers the slot", (t) => {
  const { root, remote } = world(t);
  const lockSeen: boolean[] = [];
  let break_ = false;
  const watched = (session: string) => {
    const d = deps(root, session);
    const git = d.git;
    d.git = (args, cwd, env) => {
      if (args[0] === 'ls-files' && args.includes('--eol')) {
        lockSeen.push(fs.existsSync(path.join(path.dirname(path.dirname(slotCheckout(root, 'x'))), '.lock')));
        if (break_) throw new Error('the disk went away');
      }
      return git(args, cwd, env);
    };
    return d;
  };
  const a = watched('aaaa1111');
  const one = takeSlot(a, { remote });
  assert.deepEqual(lockSeen, [false]);
  break_ = true;
  const b = watched('bbbb2222');
  const two = takeSlot(b, { remote });
  assert.notEqual(two, one);
  assert.deepEqual(lockSeen, [false, false]);
  assert.ok(b.said.some((s) => s.includes('the disk went away') && s.includes('git checkout -- .')), b.said.join(''));
});

test('w10397: quiet.lock is touched off the event loop, once a minute', async (t) => {
  const root = tmp(t);
  let now = Date.now();
  const lock = fileQuietLock(root, process.pid, () => true, () => now);
  const sync = t.mock.method(fs, 'utimesSync');
  const touch = t.mock.method(fs, 'utimes');
  assert.ok(lock.take());
  assert.ok(lock.take());
  assert.equal(touch.mock.callCount(), 0, 'its time is new');
  now += QUIET_LOCK_TOUCH_MS + 5_000;
  assert.ok(lock.take());
  assert.ok(lock.take(), 'one touch at a time');
  assert.equal(touch.mock.callCount(), 1);
  const file = String(touch.mock.calls[0].arguments[0]);
  await until(() => Math.abs(fs.statSync(file).mtimeMs - now) < 2_000);
  assert.ok(lock.take());
  assert.equal(touch.mock.callCount(), 1);
  assert.equal(sync.mock.callCount(), 0);
});

test("w10397: the person's game is written one at a time, the last state last, and a failed write is logged", async (t) => {
  const root = tmp(t);
  const wrote: string[] = [];
  const waiting: { ok: () => void; fail: (e: Error) => void }[] = [];
  const log: string[] = [];
  const w = new PersonPlay({
    root,
    settings: () => ({ enabled: true, graceMinutes: 10, who: 'lothsahn' }) as never,
    now: () => Date.now(),
    log: (l) => void log.push(l),
    write: (_f, text) => (wrote.push(text), new Promise<void>((ok, fail) => void waiting.push({ ok, fail }))),
  });
  w.seen([1]);
  w.seen([1, 2]);
  w.seen([1, 2, 3]);
  assert.equal(wrote.length, 1);
  waiting[0].ok();
  await until(() => wrote.length === 2);
  assert.match(wrote[1], /\[1,2,3\]/);
  waiting[1].fail(new Error('no room'));
  await until(() => log.some((l) => l.includes('no room')));
  assert.equal(wrote.length, 2, 'nothing asked meanwhile, nothing more written');
});

test('w10397: the lowered record and a runner port go through the file-check thread and read back the same', async (t) => {
  const root = tmp(t);
  const l = { '22@122': { prev: 0, at: 5 } };
  await writeLoweredOffLoop(root, l as never);
  assert.deepEqual(readLowered(root, () => undefined), l);
  await writeLoweredOffLoop(root, {});
  assert.deepEqual(readLowered(root, () => undefined), {});
  const file = path.join(root, 'ports.json');
  const port = await offLoop('registryPort', file, 'runner-a');
  assert.ok(port);
  assert.equal(portRegistry(file).port('runner-a'), port);
});
