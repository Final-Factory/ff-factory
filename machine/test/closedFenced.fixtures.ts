/** For the w11561 tests of closed workers' clean-ups inside the fence (closedFenced.test.ts, closedFencedPush.test.ts). */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { guardFiles } from '../../server/fenceGuard.ts';
import { setGitLauncher } from '../../server/safeGit.ts';
import { fenced } from '../fencedTestKit.ts';

export const SECRET = 'the secret of the computer\n';
export const put = (p: string, s: string | Buffer = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

/** The kit's root with its reads closed, `secrets/key.txt` in it, and the daemon's fs and git wrapped as a project's daemon has them. */
export function world(t: TestContext, shell = false) {
  const f = fenced(t, true, shell);
  if ('skip' in f) return f;
  const root = path.dirname(f.inside);
  put(path.join(root, 'secrets', 'key.txt'), SECRET);
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  /** What a run started now sees of a file. */
  const asRun = (p: string) => {
    const r = spawnSync(f.launch.cmd, [...f.launch.pre, process.execPath, '-e', 'try { process.stdout.write("read " + fs.readFileSync(process.argv[1]).length) } catch (e) { process.stdout.write(e.code) }', p], { env: { ...process.env, ...f.launch.env }, encoding: 'utf8', windowsHide: true });
    return r.stdout;
  };
  return { ...f, root, secrets: path.join(root, 'secrets'), asRun };
}
