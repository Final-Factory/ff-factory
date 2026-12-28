import fs from 'node:fs';
import type { TestContext } from 'node:test';

/** Every synchronous look at a path from here on, until the test ends. */
export function syncLooks(t: TestContext): string[] {
  const seen: string[] = [];
  const count = <F extends (...a: any[]) => any>(name: string, f: F): F => Object.assign(((...a: unknown[]) => (seen.push(`${name} ${String(a[0])}`), f(...a))) as F, f);
  const was = { real: fs.realpathSync, native: fs.realpathSync.native, lstat: fs.lstatSync, stat: fs.statSync, exists: fs.existsSync };
  fs.realpathSync.native = count('realpath', was.native);
  fs.lstatSync = count('lstat', was.lstat as never) as never;
  fs.statSync = count('stat', was.stat as never) as never;
  fs.existsSync = count('exists', was.exists);
  t.after(() => {
    fs.realpathSync.native = was.native;
    Object.assign(fs, { lstatSync: was.lstat, statSync: was.stat, existsSync: was.exists });
  });
  return seen;
}
