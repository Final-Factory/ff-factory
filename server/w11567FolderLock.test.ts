/** w11567 step 1c: the lock that says a second daemon runs from one folder (machine/folderLock.ts), with real processes and locks. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { FOLDER_LOCK, FolderLock, HOLDER_FILE, LOCK_FILE, lockFolder, type Take } from '../machine/folderLock.ts';
import { removeTree } from './renameAway.ts';

FOLDER_LOCK.RETRY_MS = 100;
FOLDER_LOCK.CHECK_MS = 100;

const locks: FolderLock[] = [];
const tmp = (t: TestContext) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'w11567k-'));
  t.after(async () => {
    // Windows removes no folder with a locked file in it
    for (const l of locks.splice(0)) await l.stop();
    removeTree(d);
  });
  return d;
};
const until = async (what: string, f: () => boolean) => {
  const end = Date.now() + 20_000;
  while (!f()) {
    assert.ok(Date.now() < end, `waited for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const lockOf = (appDir: string, take?: (file: string) => Promise<Take>) => {
  const said: string[] = [];
  const lock = new FolderLock({ appDir, log: (l) => said.push(l), ...(take ? { take } : {}) });
  locks.push(lock);
  return { lock, said };
};

/** A process that takes the lock, starts a program that outlives it, says that program's pid, and then hangs. */
async function hungHolder(t: TestContext, appDir: string): Promise<{ p: ChildProcess; left: number }> {
  const code = `
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    const { FolderLock } = await import(${JSON.stringify(new URL('../machine/folderLock.ts', import.meta.url).href)});
    const lock = new FolderLock({ appDir: process.argv[1], log: (l) => console.error(l) });
    await lock.start();
    const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
    fs.writeSync(1, (lock.taken ? left.pid : 0) + '\\n');
    for (;;);`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code, appDir], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => p.kill('SIGKILL'));
  const left = Number(String((await once(p.stdout!, 'data'))[0]));
  assert.ok(left > 0, 'the other process has the lock');
  t.after(() => {
    try {
      process.kill(left, 'SIGKILL');
    } catch {
      // ended
    }
  });
  return { p, left };
}

test('w11567: a hung daemon keeps the lock, the next one says so and goes on, and gets it once that one is killed', async (t) => {
  const appDir = tmp(t);
  fs.mkdirSync(path.join(appDir, 'app'));
  const { p, left } = await hungHolder(t, appDir);
  const { lock, said } = lockOf(appDir);
  await lock.start();
  assert.equal(lock.taken, false);
  assert.match(said[0], new RegExp(`another process has it .*"pid":${p.pid}`));

  // an update swaps the code while the daemon runs
  fs.renameSync(path.join(appDir, 'app'), path.join(appDir, 'app.old'));

  p.kill('SIGKILL');
  await until('the lock', () => said.length > 1);
  assert.equal(lock.taken, true);
  assert.doesNotThrow(() => process.kill(left, 0), 'what the killed one started runs on and holds no lock');
  assert.match(said[1], /taken, after another process had it for \d+ s/);
  assert.equal(said.length, 2, 'held is said once');
  assert.match(fs.readFileSync(path.join(lockFolder(appDir), HOLDER_FILE), 'utf8'), new RegExp(`"pid":${process.pid},`));
});

test('w11567: a lock whose file is deleted is said and taken again', { skip: process.platform === 'win32' && 'Windows deletes no file that is open this way' }, async (t) => {
  const appDir = tmp(t);
  const { lock, said } = lockOf(appDir);
  await lock.start();
  assert.equal(lock.taken, true);
  fs.rmSync(path.join(lockFolder(appDir), LOCK_FILE));
  await until('the lock again', () => said.length === 3);
  assert.deepEqual(said, ['folder lock: taken (w11567)', 'folder lock: lost: its file was deleted; taking it again (w11567)', 'folder lock: taken (w11567)']);
});

test('w11567: a computer that gives no lock is said once, and nothing throws', async (t) => {
  const appDir = tmp(t);
  const none = lockOf(appDir, async () => ({ failed: 'operation not supported' }));
  await none.lock.start();
  assert.deepEqual(none.said, ['folder lock: not taken, going on without it: operation not supported (w11567)']);

  fs.rmSync(lockFolder(appDir), { recursive: true });
  fs.writeFileSync(lockFolder(appDir), '');
  const blocked = lockOf(appDir);
  await blocked.lock.start();
  assert.equal(blocked.said.length, 1);
  assert.match(blocked.said[0], /not taken, going on without it: .*EEXIST/);
});
