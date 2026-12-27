import { NOW, at as slotAt, git, world } from './ffuSlotsTestKit.ts';
import { tmpDir } from './testTmp.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CHECKOUT_LOOK_TAG, ensureNativeSlotHooks, readSlotState, releaseSlot, slotCheckout, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';

/**
 * w11639: what a worker left in a slot it released is safe before the next take resets it: on a rescue branch in the shared
 * clone and on origin, or the take is refused with the files as they were.
 */
export const LIVE = ['aaaa1111', 'bbbb2222'];
export const mail = ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com'];
export type World = { root: string; remote: string; wt: string };

/**
 * The native git hook of Windows, built once for the test file (w11727): a take builds it with rustc in its own root, and
 * every case here has a root of its own. ffuSlotGuard.test.ts tests that build. Undefined off Windows, or with no rustc.
 */
let hooks: { dir?: string } | undefined;
export const at: typeof slotAt = (...a) => {
  if (process.platform !== 'win32') return slotAt(...a);
  hooks ??= { dir: ensureNativeSlotHooks(tmpDir('ff-w11639-hooks-'), { root: a[0], say: (s) => process.stderr.write(s) }) };
  return Object.assign(slotAt(...a), hooks.dir ? { hooks: hooks.dir } : {});
};

/** slot1, released clean by aaaa1111 on `feat`; what a test then does there is a leftover nobody told the take of. */
export function released(t: Parameters<typeof world>[0]): World {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW, { live: LIVE });
  takeSlot(a, { branch: 'feat', remote });
  releaseSlot(a);
  return { root, remote, wt: slotCheckout(root, 'slot1') };
}
export const put = (w: World, f: string, text: string) => fs.writeFileSync(path.join(w.wt, f), text);
export const read = (w: World, f: string) => fs.readFileSync(path.join(w.wt, f), 'utf8');
export const commit = (w: World, m: string) => {
  git(['add', '-A'], w.wt);
  git([...mail, 'commit', '-qm', m], w.wt);
  return git(['rev-parse', 'HEAD'], w.wt);
};
/** bbbb2222's take; `change` may break its git. What it said about the checkout. */
export function take(w: World, branch?: string, change?: (d: FfuSlotDeps) => void) {
  const d = at(w.root, 'bbbb2222', NOW + 60_000, { live: LIVE });
  change?.(d);
  let error: Error | undefined;
  try {
    takeSlot(d, { branch, remote: w.remote });
  } catch (e) {
    error = e as Error;
  }
  const lines = d.said.filter((l) => l.includes(CHECKOUT_LOOK_TAG));
  assert.equal(lines.length, 1, `one line per take: ${d.said.join('')}`);
  assert.ok(fs.readFileSync(path.join(w.root, 'ffu-sandboxes', 'take-sweep.log'), 'utf8').includes(lines[0]!.slice(lines[0]!.indexOf(CHECKOUT_LOOK_TAG)).trim()), 'the same line is in the log');
  return { error, line: lines[0]!, said: d.said.join('') };
}
/** The one rescue the take listed: its branch, there in the shared clone and on origin at the same commit. */
export function rescue(w: World) {
  const all = readSlotState(w.root).rescues ?? [];
  assert.equal(all.length, 1, JSON.stringify(all));
  const { branch, sha } = all[0]!;
  assert.equal(git(['rev-parse', branch], path.join(w.root, 'ffu-sandboxes', 'repo')), sha);
  assert.equal(git(['rev-parse', branch], w.remote), sha);
  return { branch, sha, show: (f: string) => git(['show', `${branch}:${f}`], w.remote) };
}
/** The slot is still released, and holds what it held. */
export const untaken = (w: World) => assert.equal(readSlotState(w.root).slots[0]!.holder, undefined);

/** A commit only a detached HEAD holds. */
export function commit0(w: World) {
  put(w, 'c.rs', 'c');
  return commit(w, 'detached');
}
