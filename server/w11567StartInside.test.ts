/** w11567 step 4: the whole start of a light project's daemon in the main program (machine/daemon.ts startInside), and its end. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startInside } from '../machine/daemon.ts';
import { LOCK_FILE, lockFolder, takeLock } from '../machine/folderLock.ts';
import { until } from './testMachine.ts';
import { tmpDir } from './testTmp.ts';

/** A light project's folder, whose portal answers nobody: its daemon does all of its start all the same. */
function light(t: TestContext) {
  const root = path.join(tmpDir('w11567-start-inside-', t), 'ff-light');
  const appDir = path.join(root, 'daemon');
  const tmp = path.join(root, 'tmp');
  for (const d of [appDir, tmp, lockFolder(appDir)]) fs.mkdirSync(d, { recursive: true });
  const config = path.join(appDir, 'daemon.json');
  const cfg = {
    portalUrl: 'http://127.0.0.1:1',
    id: 'mx',
    token: 't',
    project: 'light',
    root,
    appDir,
    repoPath: path.join(root, 'repo'),
    parentAdmission: path.join(appDir, 'channel.json'),
    claude: 'no-such-claude',
    pinnedClaude: 'off',
    maxEventsFile: null,
    leftovers: false,
    cleanup: { everyMinutes: 0 },
    env: { FF_W11567_OWN: 'yes' },
  };
  fs.writeFileSync(config, JSON.stringify(cfg));
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.join(' ')));
  return { config, tmp, lines, lock: path.join(lockFolder(appDir), LOCK_FILE) };
}

test('it runs in its own folder and environment, holds its folder until it is stopped, and leaves the program as it was', async (t) => {
  const { config, tmp, lines, lock } = light(t);
  const exit = t.mock.method(process, 'exit', () => undefined as never);
  const before = { ...process.env };
  const temp = os.tmpdir();

  const ended: number[] = [];
  const d = await startInside(config, { ...before, TMP: tmp, TEMP: tmp, TMPDIR: tmp }, (code) => void ended.push(code), new AbortController().signal);
  assert.ok(d);
  assert.equal(await takeLock(lock), 'held');
  assert.deepEqual({ ...process.env }, before);
  assert.equal(os.tmpdir(), temp);
  assert.ok(lines.length > 5);
  assert.deepEqual(
    lines.filter((l) => !/^\S+ \[light\] /.test(l)),
    [],
  );

  await d.stop();
  const again = await takeLock(lock);
  assert.ok(typeof again === 'object' && 'fd' in again, 'its folder is free');
  fs.closeSync(again.fd);
  assert.deepEqual([ended, exit.mock.callCount()], [[], 0], 'asked to end: the one that asked knows');
});

test('one not wanted any more while it waits for its folder starts nothing', async (t) => {
  const { config, lines, lock } = light(t);
  const other = await takeLock(lock);
  assert.ok(typeof other === 'object' && 'fd' in other);
  const gone = new AbortController();
  const started = startInside(config, { ...process.env }, () => undefined, gone.signal);
  await until('its wait', () => lines.some((l) => /waiting for it, however long it takes/.test(l)));
  gone.abort();
  assert.equal(await started, undefined);
  assert.ok(!lines.some((l) => /abandoned git/.test(l)));
  fs.closeSync(other.fd);
});

test('a config that cannot be read is a failed start', async (t) => {
  await assert.rejects(startInside(path.join(tmpDir('w11567-start-inside-', t), 'none.json'), {}, () => undefined, new AbortController().signal), /ENOENT/);
});
