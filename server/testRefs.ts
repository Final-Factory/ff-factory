// Review w7023 (w5616): what a Dev Drive (ReFS) answers for a junction whose target is gone, simulated on every OS. There
// lstat finds no entry (ENOENT) while its folder still lists it (measured on BEAST F:, Node 24.22.1); GitHub's Windows
// runner is NTFS, so only this shows the case in CI.
import fs from 'node:fs';
import type { TestContext } from 'node:test';

/** For the rest of test `t`, fs.lstatSync answers ENOENT for a link whose target is gone, as on a Dev Drive. */
export function refsDanglingLstat(t: TestContext): void {
  const real = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, o?: fs.StatSyncOptions) => {
    const st = real(p, o as never);
    if (st?.isSymbolicLink() && !fs.existsSync(p)) {
      if (o?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(p)}'`), { code: 'ENOENT' });
    }
    return st;
  }) as typeof fs.lstatSync);
}
