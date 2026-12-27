/**
 * w11567: whose each thing on a computer is, written beside it, so that one worker program can later serve several projects' portals
 * from one computer. The label is the daemon's scope as in FF_DAEMON_SCOPE (machine/leftovers.ts): 'hub' for the main daemon, else
 * the project's id. It is on an agent host (place.json), a sandbox (sandboxes.json), a worker noted in a sandbox (.ff-workers), an
 * ffu slot (slots.json) and a worker's temp folder (the file below).
 *
 * Nothing acts on a label yet. Whoever reads one later: a missing label means "not known", never the main daemon's (older code
 * writes none, and may drop one as it rewrites a note), and what is not known is kept. A worker can write to its own temp folder and
 * to slots.json, so those two labels are a hint and never a permission.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sessionTempDir } from '../server/cleanup.ts';

export const scopeOf = (cfg: { project?: string }): string => cfg.project ?? 'hub';

export const TEMP_LABEL = '.ff-owner.json';

/**
 * Written once, as the worker first starts there: the clean-up ages a folder by its files' times. Never over what is there: a link its
 * worker left would take the write elsewhere, past that worker's fence. `dir` that is not the worker's own (the system temp) gets none.
 */
export async function labelTempFolder(dir: string | undefined, session: string, scope: string): Promise<void> {
  if (!dir || path.basename(dir) !== sessionTempDir('', session)) return;
  const file = path.join(dir, TEMP_LABEL);
  try {
    // Windows follows a link that points at nothing even with 'wx' (macOS and Linux refuse it), so the name itself is looked at first
    if (await fs.lstat(file).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)))) return;
    await fs.writeFile(file, JSON.stringify({ session, scope }), { flag: 'wx' });
  } catch {
    // there already, or not writable: no label, so it is kept as today
  }
}
