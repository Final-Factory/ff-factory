/** w11567 step 4: two projects and the main one in one process, each with its own process.env, in what it reads and what it starts. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ownProcessEnv } from './projectProcessEnv.ts';

test('each project reads its own environment, and gives it to its programs, threads, agent hosts and git', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(import.meta.dirname, 'projectEnvProbe.fixtures.ts')], { timeout: 60_000 });
  const got = JSON.parse(stdout) as Record<string, unknown>;
  const of = (name: string) => {
    const vars = [`token-${name}`, `/${name}`, name === 'main' ? 'main' : null];
    return { read: vars, copy: vars, program: vars, programSync: vars, others: [vars, vars, vars, vars, vars], given: ['given', ...vars.slice(1)], onThread: vars, worker: vars, host: vars, git: name, claude: `/${name}/claude`, path: [true, process.platform === 'win32'] };
  };
  for (const name of ['a', 'b', 'main']) assert.deepEqual(got[name], of(name), name);
  assert.deepEqual(got.after, ['token-main', '/main', 'main'], 'neither project wrote in the main one');
});

test("a project's copy has the rules of the real one", () => {
  const from = { Path: 'p', KEEP: '1', GONE: undefined };
  const win = ownProcessEnv(from, 'win32');
  assert.deepEqual([win.PATH, win.path, 'PATH' in win, win.GONE], ['p', 'p', true, undefined]);
  win.PATH = 'q';
  Object.assign(win, { N: 5 });
  assert.deepEqual({ ...win }, { Path: 'q', KEEP: '1', N: '5' }, 'one name, spelled as it came');
  delete win.path;
  assert.deepEqual([Object.keys(win), 'Path' in win], [['KEEP', 'N'], false]);
  win.PATH = 'r';
  assert.deepEqual([win.Path, Object.keys(win)], ['r', ['KEEP', 'N', 'PATH']]);

  const posix = ownProcessEnv(from, 'linux');
  assert.deepEqual([posix.PATH, posix.Path], [undefined, 'p']);
  assert.deepEqual(from, { Path: 'p', KEEP: '1', GONE: undefined });
});
