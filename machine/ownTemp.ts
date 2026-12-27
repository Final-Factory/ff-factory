/**
 * w11505: daemon.json `ownTemp`, the one setting on every OS that keeps a worker's temp files in its own folder,
 * `<root>/tmp/ffa-<session>` (docs/worker-fence.md "Own temp folder only"). "warn" refuses nothing: the worker is told of a
 * shell write into another folder of the temp root, and the hourly temp audit (tempAudit.ts) counts what lands elsewhere.
 * "on" refuses them: in the guard on every OS, by the label of the temp root on Windows (tempRootLock.ts), and by closing
 * the Darwin temp folder on macOS (server/workerFence.ts darwinTempClosed). Peers' folders on macOS and Linux are closed by
 * the per-slot fence (slotFence.ts). Decided once per daemon process; set by `ops_worker machine_update own_temp`.
 */
export type OwnTempMode = 'off' | 'warn' | 'on';

export const ownTempMode = (v: unknown): OwnTempMode => (v === 'warn' || v === 'on' ? v : 'off');

/** The daemon's start line for the setting; undefined when off. */
export function ownTempLine(m: OwnTempMode): string | undefined {
  if (m === 'off') return undefined;
  if (m === 'warn') return 'own temp: warn only (w11505): nothing is refused; a worker is told of a write into another temp folder, and the temp audit counts them hourly';
  return 'own temp: on (w11505): a sandbox worker started from now on writes temp files only in its own folder of the temp root';
}

/** Whether `dir` is a session's own folder of `tempRoot`: what the fences may be narrowed to (never the system-temp fallback). */
export function isOwnTempDir(dir: string | undefined, tempRoot: string | undefined): boolean {
  if (!dir || !tempRoot) return false;
  const n = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const d = n(dir);
  return d.slice(0, d.lastIndexOf('/')) === n(tempRoot) && /\/ffa-[\w-]+$/.test(d);
}
