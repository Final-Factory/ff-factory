/** The live fence tests run again as a signed-in person's daemon runs (childFenceWin.test.ts, childFenceClosedWin.test.ts; w11555). */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { testsAsDaemon } from '../server/lowRunTest.ts';
import { tmpDir } from '../server/testTmp.ts';
import { ELEVATED, fencedSession } from './fencedTestKit.ts';

/** Every test of `<name>.test.ts` (a path from this folder) passes under a daemon's token, but for `skipped` of them. */
export function holdsAsDaemon(t: TestContext, names: string[], skipped: number): void {
  const inside = fencedSession();
  if (inside) return t.skip(inside);
  const { status, out, err } = testsAsDaemon(tmpDir('w11555-win-', t), names.map((n) => path.join(import.meta.dirname, `${n}.test.ts`)));
  // Which of them take the calling file's time: CI times only the whole run (w11727).
  for (const l of out.split(/\r?\n/).filter((x) => /\(\d{4,}(\.\d+)?ms\)/.test(x))) t.diagnostic(l.trim());
  assert.equal(status, 0, `${err}\n${out.slice(-12_000)}`);
  assert.ok(!out.includes(ELEVATED), out);
  assert.match(out, new RegExp(`^\\S+ skipped ${skipped}\\r?$`, 'm'), out);
}
