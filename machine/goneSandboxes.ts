// Which sandbox folders are gone, in a module of its own (w11807): the check threads load it, and must not load the pool with it.
import fs from 'node:fs';
import path from 'node:path';

/** Whether a path is there, off the event loop with no check thread: a plain look needs no fence, and a first look no wait for a thread's start (w11807). */
export const isThere = (p: string): Promise<boolean> => fs.promises.access(p).then(
  // Windows says yes to a junction whose target is gone; existsSync looks at the target too.
  () => process.platform !== 'win32' || fs.promises.stat(p).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT'),
  () => false,
);

/** A folder with something in it; false when it is missing or cannot be read. */
export function nonEmpty(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * A sandbox folder that is missing, empty (remakeGone, w1915), or holds no .git: an agent placed there makes its folder at its
 * start and may write its own files (an Inbox) before the remake (w1918). provision refuses one holding a checkout's files.
 */
export const isGone = (dir: string) => !nonEmpty(dir) || !fs.existsSync(path.join(dir, '.git'));

/** Which of `dirs` are gone (isGone), by index; none while the sandbox root or the main clone is not there (remakeGone, off the loop). */
export function goneSandboxes(root: string, repoPath: string, dirs: string[]): number[] {
  if (!fs.existsSync(root) || (!fs.existsSync(path.join(repoPath, 'HEAD')) && !fs.existsSync(path.join(repoPath, '.git')))) return [];
  return dirs.flatMap((d, i) => (isGone(d) ? [i] : []));
}
