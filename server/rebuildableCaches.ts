import type { CleanupItem } from './cleanup.ts';

/**
 * w11762: which of the stale-output rules' items a computer short of disk may clear while `machines.cleanup.staleOutput` is
 * held in `dry-run` (or `off`). That hold is there so nobody loses unsaved work; until this, it also kept what holds nobody's
 * work and is built or downloaded again by itself (LothDesktop, 2026-12-28: 16.4 GB free, 25.5 GB planned, nothing freed).
 *
 * Class `a`: rebuildable, holds no one's work, its owner is clear (an idle CI runner, a released slot, a shared cache).
 * Class `b`: may hold work or results, or whose it is is not certain. In doubt it is `b`, and a rule missing here is `b`.
 * A class `a` item goes only while the disk is low, by the same plan, guard and last checks as with staleOutput on.
 */
export type RebuildableCachesMode = 'on' | 'warn' | 'off';

/** config machines.cleanup.rebuildableCaches as the daemon got it: on when unset (an older portal); a mistyped value never deletes. */
export const rebuildableCachesMode = (v: unknown): RebuildableCachesMode => (v === undefined || v === 'on' ? 'on' : v === 'off' ? 'off' : 'warn');

/** Every rule the staleOutput hold gates, its class and why (docs/self-recovery.md has the same table; a test keeps it whole). */
export const HELD_RULES: Record<string, { cls: 'a' | 'b'; why: string }> = {
  'sandbox-lib-scene-archives': { cls: 'a', why: 'a packed scene archive a newer player build replaced; Unity packs it again' },
  'ffu-runner-target': { cls: 'a', why: "an idle CI runner's build output; its next job builds it again" },
  'ffu-slot-target': { cls: 'a', why: "old build output inside a released slot's target; anything in a held slot, and the whole target, is class b (with steady_ffu machine/steadySlotTrim.ts clears one while FFU work waits for room)" },
  'ffu-slot-nested-target': { cls: 'a', why: "a build target nested inside a released slot's target; one anywhere else is class b" },
  'ffu-slot-gone-target': { cls: 'a', why: 'a slot target already renamed for its delete' },
  'cargo-home-cap': { cls: 'a', why: "downloaded crates over the cap; cargo downloads them again (a held slot's own are class b)" },
  'old-tool-copy': { cls: 'a', why: 'a tool copy already replaced by a newer one, nothing runs from it' },
  'timing-cache': { cls: 'a', why: 'a build piece a timed run fetched; the next one fetches it again' },
  'player-cache-old': { cls: 'a', why: 'a cached player no pin, run or open request needs, only with playerCacheMode on; else that setting keeps it' },

  'ffu-slot-stray-target': { cls: 'b', why: "lies in a worker's checkout, and the slot may be held" },
  'ffu-runner-work': { cls: 'b', why: "a runner's whole job folder: checkout, logs and results" },
  'ffu-runner-temp': { cls: 'b', why: "a job's temp files: may hold its results" },
  'stale-build': { cls: 'b', why: "a request's player build: may be the one a person tests" },
  'commit-build': { cls: 'b', why: 'a player build by commit: may be the one a person tests' },
  'old-unattributed-build': { cls: 'b', why: 'whose build it is is not known' },
  'stale-run': { cls: 'b', why: 'the results of a run' },
  'old-run': { cls: 'b', why: 'the results of a run' },
  'unity-temp': { cls: 'b', why: "an editor's temp folder: may hold a scene's unsaved backup" },
  'old-log': { cls: 'b', why: 'a log' },
  'stale-log-dir': { cls: 'b', why: 'logs' },
  'old-log-dir': { cls: 'b', why: 'logs' },
  'nightly-build': { cls: 'b', why: 'a nightly player a failed night is looked into with' },
  'nightly-run': { cls: 'b', why: 'the results of a night' },
  'nightly-rehearsal': { cls: 'b', why: 'the results of a rehearsal' },
  'nightly-log': { cls: 'b', why: 'a log' },
  'steam-lobby-gate-build': { cls: 'b', why: 'the player a gate judged' },
  'steam-lobby-gate-run': { cls: 'b', why: 'the results of a gate' },
  'build-cache': { cls: 'b', why: "lies in a sandbox a worker may hold" },
  'bench-build': { cls: 'b', why: 'the player a measurement ran on' },
  'timing-build': { cls: 'b', why: 'the player a measurement ran on' },
  'capture-output': { cls: 'b', why: 'recordings and screenshots' },
  'sandbox-cicd-builds': { cls: 'b', why: 'a player build in a sandbox a worker may hold' },
  'parrelsync-clone': { cls: 'b', why: 'a project folder: may hold unsaved edits' },
  'stale-scratch': { cls: 'b', why: 'scratch files whose owner is not certain' },
  'small-leaving': { cls: 'b', why: 'leavings of several kinds, some whose owner is not certain' },
  leftover: { cls: 'b', why: 'what a cut-short removal left: the name no longer says what it was' },
  'oversize-output': { cls: 'b', why: "a worker's output, its writer perhaps still running" },
  'session-old-build': { cls: 'b', why: "in a worker's temp folder" },
  'session-idle-cache': { cls: 'b', why: "in a worker's temp folder" },
  'cargo-target-cap': { cls: 'b', why: "in a worker's temp folder" },
  'library-copy-cap': { cls: 'b', why: "in a worker's temp folder" },
  'live-session-cargo-target': { cls: 'b', why: "in a live worker's temp folder" },
  'finished-session-bulk': { cls: 'b', why: "a finished worker's clones and output: may hold unsaved work" },
  'closed-session-temp': { cls: 'b', why: "a closed worker's whole folder: may hold unsaved work" },
  'stopped-session-temp': { cls: 'b', why: "a stopped worker's temp folder: may hold unsaved work" },
};

/** The slot folder a path is in under `<root>/ffu-sandboxes`, and what is under it; Windows and POSIX paths on any OS. */
function slotPlace(p: string): { id: string; rest: string } | undefined {
  const m = /\/ffu-sandboxes\/(slot\d+)(?:\/(.*))?$/i.exec(p.replace(/\\/g, '/').replace(/\/+$/, ''));
  return m ? { id: m[1]!.toLowerCase(), rest: m[2] ?? '' } : undefined;
}

/** Only entries inside the slot's own target, never the target itself (as machine/steadySlotTrim.ts trimItems). */
function insideSlotTarget(it: CleanupItem): boolean {
  const inner = (p: string) => /^target\/./i.test(slotPlace(p)?.rest ?? '');
  return it.members ? it.members.length > 0 && it.members.every(inner) : inner(it.path);
}

export interface HoldFacts {
  /** staleOutput's mode; under "on" it holds nothing. */
  stale: 'dry-run' | 'off' | 'on';
  mode: RebuildableCachesMode;
  low: boolean;
  playerCacheMode?: 'off' | 'warn' | 'on';
  sceneArchives?: 'off' | 'warn' | 'on';
  /** Why the ffu slot `id` is not free (held, freed from a worker that may still build, unread), or undefined when it is released. */
  slotKept?: (id: string) => string | undefined;
}

/** Whether the item is class `a`, its own place included (a released slot, inside its target). */
export function rebuildable(it: CleanupItem, slotKept?: HoldFacts['slotKept']): boolean {
  if (!Object.hasOwn(HELD_RULES, it.rule) || HELD_RULES[it.rule]!.cls !== 'a') return false;
  const slot = slotPlace(it.path);
  const slotRule = it.rule === 'ffu-slot-target' || it.rule === 'ffu-slot-nested-target';
  if (slotRule && (!slot || !insideSlotTarget(it))) return false;
  if (slotRule || (slot && it.rule === 'cargo-home-cap')) return !!slotKept && slotKept(slot!.id) === undefined;
  return true;
}

/** The setting that keeps the item now, as the clean-up line names it, or undefined: a class `a` item on a low disk. */
export function holdOf(it: CleanupItem, f: HoldFacts): string | undefined {
  // The older player rule (w9594) runs only while the shared rule is held: that hold keeps it, whatever this setting says.
  if (it.rule === 'player-cache-old' && f.playerCacheMode !== 'on') return `playerCacheMode ${f.playerCacheMode ?? 'unset'}`;
  if (it.rule === 'sandbox-lib-scene-archives' && f.sceneArchives !== 'on') return `staleOutput.sceneArchives ${f.sceneArchives ?? 'warn'}`;
  if (f.stale === 'on') return undefined;
  if (!rebuildable(it, f.slotKept) || f.mode === 'off') return `staleOutput ${f.stale}`;
  if (f.mode === 'warn') return 'rebuildableCaches warn';
  return f.low ? undefined : `staleOutput ${f.stale} until the disk is low`;
}

/** What each hold kept, the biggest first. */
export function keptByHold(items: readonly { bytes: number; hold?: string }[]): { hold: string; items: number; bytes: number }[] {
  const by = new Map<string, { hold: string; items: number; bytes: number }>();
  for (const it of items) {
    if (!it.hold) continue;
    const e = by.get(it.hold) ?? { hold: it.hold, items: 0, bytes: 0 };
    e.items++;
    e.bytes += it.bytes;
    by.set(it.hold, e);
  }
  return [...by.values()].sort((a, b) => b.bytes - a.bytes);
}
