import os from 'node:os';

/**
 * w8416 (w8412): on 2026-12-05 BEAST's daemon fell off the portal nine times. With every core busy (CPU-hog bench legs of
 * 16 to 32 loops, then six agents' builds), the daemon's synchronous file calls (realpath, writeFile, close) took 20 to 60 s
 * each, so its event loop missed the portal's pings (dropped after 45 s), and four times it stayed blocked for 180 s and
 * the freeze watch killed it. The daemon is the machine's control plane: on Windows it runs a step above Normal, so a
 * machine full of Normal-priority work still schedules it. Windows does not pass AboveNormal on to child processes
 * (measured on BEAST: a child of an AboveNormal node starts at Normal), so agents, builds and players keep their class.
 *
 * FF_DAEMON_PRIORITY=normal leaves it at Normal (the way back without a deploy).
 */
export function raiseDaemonPriority(o: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  get?: () => number;
  set?: (priority: number) => void;
} = {}): string {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const P = os.constants.priority;
  if (platform !== 'win32') return 'daemon priority: left as it is (only Windows raises it, w8416)';
  if ((env.FF_DAEMON_PRIORITY ?? '').toLowerCase() === 'normal') return 'daemon priority: left at Normal (FF_DAEMON_PRIORITY=normal, w8416)';
  const get = o.get ?? (() => os.getPriority(0));
  const set = o.set ?? ((p: number) => os.setPriority(0, p));
  try {
    const before = get();
    // Lower numbers are higher priority; never lower a daemon someone started higher.
    if (before <= P.PRIORITY_ABOVE_NORMAL) return `daemon priority: already ${before} (AboveNormal or higher), left as it is (w8416)`;
    set(P.PRIORITY_ABOVE_NORMAL);
    return `daemon priority: raised to AboveNormal (was ${before}) so a machine whose cores are all busy still runs its control plane; its children start at Normal (w8416)`;
  } catch (e) {
    return `daemon priority: could not raise it: ${(e as Error).message} (w8416)`;
  }
}
