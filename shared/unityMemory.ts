// w10901: whether a Unity editor or batch build fits in a computer's memory, beside its CI job and the builds running there.
// One rule for both sides: the portal's placement (server/placement.ts busyReasons) and the daemon's own start
// (machine/unitySlots.ts unityMemBlockReason), so work is not placed where its editor would then be refused.
//
// Why: on 2026-12-23 at 23:22:59Z an editor started on biscuit (26.5 GB) with 15.4 GB available. A CI job was there, held at
// its first step by a timed run that had just ended, and a held job counted as none; the editor grew to 13.6 GB beside the
// job's compile and the kernel killed it at 23:50:46Z.

/**
 * What one Unity grows to (GB). An interactive editor: 17.6 GB real working set (22.1 GB private) with its import workers
 * and C# compiler on BEAST (2026-12-24 14:53Z, editor alone 13.5 GB WS / 17.0 GB private; w11443); on biscuit (26.5 GB)
 * systemd's 15-20 GB cgroup MemoryPeak included file page cache (real anon-rss at OOM kill was 12.3-12.5 GiB + 1.5 GiB swap,
 * w11070), and UNITY_MEM_SHARE caps biscuit's Unity share at 15.9 GB either way. A batch build: about 15 GB with its child
 * processes (docs/worker-caps.md, w469: three took 45.5 GB).
 */
export const UNITY_PEAK_GB = { interactive: 18, batch: 15 } as const;
export type UnityMemKind = keyof typeof UNITY_PEAK_GB;
/** The room w10285 asked for a Unity start beside a CI job; the peaks above replace it but for the least. */
export const UNITY_LAUNCH_MEM_GB = 10;
/** What a CI job may take whole (w10285): one whose kind has not been measured yet (machine/ciJobMemory.ts, w11487). */
export const CI_JOB_MEM_GB = 10;
/** Left free for everything else (w10285). */
export const MEM_RESERVE_GB = 4;
/**
 * The most of a computer's RAM the Unity part of the need may be (w10795's share for a pinned leg): a small computer never
 * has a big editor's whole peak and the reserve free, even with nothing else to wait for.
 */
export const UNITY_MEM_SHARE = 0.6;
/** After this long with nothing here that will give memory back, waiting longer changes nothing: the older limits alone decide. */
export const UNITY_MEM_WAIT_MS = 30 * 60_000;

export interface UnityMemInput {
  freeGB: number;
  totalGB?: number;
  /** CI jobs on this computer, one held at its first step for a timed run included: it runs as soon as that ends. */
  ciJobs?: number;
  /**
   * w11487: what `jobs` of those CI jobs may still grow by, from the peaks measured of their kind: what they hold is already
   * missing from freeGB. A job started since that count, or every job without one, counts whole.
   */
  ciGrow?: { gb: number; jobs: number };
  /** Memory CI's steps claimed in the build gate and do not hold yet (machine/memClaims.ts). */
  ciClaimGB?: number;
  /** The same for everything else: workers' builds, and Unity started a short while ago. */
  otherClaimGB?: number;
  /** It waited UNITY_MEM_WAIT_MS: Unity's own part is only what w10285 asked, so no start waits for ever on people's programs. */
  waitedLong?: boolean;
}

/** The free memory a Unity start needs (GB), and its parts in words. */
export function unityMemNeed(i: Omit<UnityMemInput, 'freeGB'>, kind: UnityMemKind = 'interactive', count = 1): { needGB: number; words: string } {
  const jobs = Math.max(0, i.ciJobs ?? 0);
  const whole = UNITY_PEAK_GB[kind] * count + MEM_RESERVE_GB;
  // Beside a CI job never less than w10285's figure, however small the computer.
  const least = jobs ? UNITY_LAUNCH_MEM_GB + MEM_RESERVE_GB : 0;
  const unity = Math.max(least, i.waitedLong ? 0 : Math.min(whole, i.totalGB ? UNITY_MEM_SHARE * i.totalGB : Infinity));
  const grow = jobs ? i.ciGrow : undefined;
  const ci = Math.max((grow?.gb ?? 0) + Math.max(0, jobs - (grow?.jobs ?? 0)) * CI_JOB_MEM_GB, i.ciClaimGB ?? 0);
  const other = i.otherClaimGB ?? 0;
  const parts = [`${unity.toFixed(0)} GB for Unity and a reserve`];
  if (ci >= 0.5) parts.push(`${ci.toFixed(0)} GB ${grow ? 'more ' : ''}for ${jobs ? `${jobs} CI job${jobs === 1 ? '' : 's'}` : 'CI'}`);
  if (other >= 0.5) parts.push(`${other.toFixed(0)} GB for builds and editors still growing`);
  return { needGB: unity + ci + other, words: parts.join(' + ') };
}

/** Why a Unity start does not fit in the memory here, or undefined when it does. */
export function unityMemShort(i: UnityMemInput, kind: UnityMemKind = 'interactive', count = 1): string | undefined {
  const { needGB, words } = unityMemNeed(i, kind, count);
  return i.freeGB >= needGB ? undefined : `${i.freeGB.toFixed(1)} GB memory free, ${needGB.toFixed(1)} GB needed (${words})`;
}
