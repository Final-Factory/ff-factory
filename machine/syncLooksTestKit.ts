/**
 * Counts every synchronous look at a path (w11743). Import it before anything of the fence's: server/fenceGuard.ts keeps the
 * `realpathSync.native` it finds as it loads, so a counter put in later never sees that one.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

let seen: string[] | undefined;
type Fn = (...a: unknown[]) => unknown;
const count = (name: string, f: Fn): Fn => Object.assign((...a: unknown[]) => (seen?.push(`${name} ${String(a[0])}`), f(...a)), f);
const it = fs as unknown as Record<string, Fn & { native?: Fn }>;
for (const name of ['realpathSync', 'lstatSync', 'statSync', 'existsSync', 'accessSync', 'readdirSync', 'readlinkSync']) it[name] = count(name, it[name]!);
it.realpathSync!.native = count('realpathSync.native', it.realpathSync!.native!);
syncBuiltinESMExports();

/** The looks from here on, until the test ends. */
export function syncLooks(t: TestContext): string[] {
  const mine: string[] = (seen = []);
  t.after(() => (seen = undefined));
  return mine;
}
