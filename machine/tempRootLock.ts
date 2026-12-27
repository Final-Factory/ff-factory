/**
 * w11505: how Windows itself keeps a worker's new temp files out of `<root>\tmp` under daemon.json `ownTemp` "on"
 * (docs/worker-fence.md "Own temp folder only"). The label and its check at Low are sandboxRootLock.ts's: the temp root's Low
 * label is made inherit-only, so no Low program makes or renames anything right in it, while each `ffa-<id>` the daemon makes
 * there is still Low and its worker writes it.
 *
 * It replaces a write-restricted token around claude. A token with any restricting SID gets no credentials from Windows
 * (SEC_E_NO_CREDENTIALS), so every program on Windows' own TLS lost https: git, curl.exe, PowerShell (measured on beast,
 * 2026-12-27). A label leaves the worker's token alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SHARED_TEMP } from '../server/tmpWriteFence.ts';
import { ownTempMode, type OwnTempMode } from './ownTemp.ts';
import { applySandboxRootLock, type RootLockDeps } from './sandboxRootLock.ts';

/** The label's mode, and why it is less than what was set. */
export function tempRootLockMode(set: unknown, o: { fencesAll: boolean }): { mode: OwnTempMode; why?: string } {
  const mode = ownTempMode(set);
  if (mode === 'on' && o.fencesAll) return { mode: 'warn', why: "this project's daemon makes its workers' folders at Low" };
  return { mode };
}

/** Brings the temp root's label in line with the mode; under "on" the shared folders workers would otherwise make are made first. */
export const applyTempRootLock = (d: Omit<RootLockDeps, 'sandboxRoot' | 'name' | 'places' | 'make'> & { tempRoot: string }): Promise<boolean> =>
  applySandboxRootLock({
    ...d,
    sandboxRoot: d.tempRoot,
    name: 'own temp',
    places: [d.tempRoot],
    make: () => {
      // sync-ok: three folders, once at the daemon's start
      for (const n of SHARED_TEMP) fs.mkdirSync(path.join(d.tempRoot, n), { recursive: true });
    },
  });

export const OWN_TEMP_REMAKE_MS = 15_000;

/** Makes the running workers' own temp folders that are gone: in a closed temp root a worker that removed its own cannot. `made` gives each the owner's note (scopeLabel.ts). */
export async function remakeOwnTemp(own: readonly string[], log: (line: string) => void, made?: (dir: string) => Promise<void>): Promise<void> {
  for (const d of own) {
    try {
      await fs.promises.mkdir(d); // never the root with it
      log(`own temp: made ${path.basename(d)} again: its worker removed it`);
      await made?.(d);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      log(`own temp: ${path.basename(d)} is gone and could not be made again: ${(e as Error).message}`);
    }
  }
}
