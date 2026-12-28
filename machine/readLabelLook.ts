// The file looks of the read fence's two minute timers on Windows (w11807), as one step each on the fence-check thread
// (server/startChecks.ts, lane `fence`): on BEAST (2026-12-27) the login watcher's one existsSync held the daemon for 8.4 s.
// The daemon passes what it knows (paths, ids), the thread looks at the disk, and the daemon starts icacls on the answer.
import fs from 'node:fs';
import { fileMark, NO_READ_UP, noReadUpTargets, onSystemDrive, READ_BACK, type LabelTarget } from './lowIntegrity.ts';
import { loginFenceFiles, readFenceMode } from './readFence.ts';
import { inFolder } from './slotCaches.ts';

/** The machine's login files before the split into closed and left out (readFence.ts loginFenceFiles). */
export interface LoginLook {
  files: string[];
  platform: string;
  machineId?: string;
}

/** The login files the read fence closes that are there now, with the label they carry; none unless its mode is `on`. */
export function loginLabelLook(appDir: string, l: LoginLook): LabelTarget[] {
  if (readFenceMode(appDir) !== 'on') return [];
  const { closed } = loginFenceFiles(l.files, { ...l, onSystemDrive: (p) => onSystemDrive(p) });
  return closed.filter((f) => fs.existsSync(f)).map((f) => ({ path: f, sddl: NO_READ_UP.file }));
}

export type ReadLabelInput = Omit<Parameters<typeof noReadUpTargets>[0], 'stat' | 'path'>;

/**
 * The given-back files made, or made anew, since the ones in `seen` were found labelled (labelMadeLater), and not on the
 * system drive; none unless the mode is `on`. `under`: a project's daemon labels its own folders only (w11579).
 */
export function readBackLook(input: ReadLabelInput, under: string | undefined, seen: Record<string, string>): { path: string; mark: string }[] {
  if (readFenceMode(input.appDir) !== 'on') return [];
  return noReadUpTargets(input)
    .filter((t) => t.sddl === READ_BACK.file && (!under || inFolder(under, t.path)))
    .map((t) => ({ path: t.path, mark: fileMark(t.path) }))
    .filter((t): t is { path: string; mark: string } => !!t.mark && seen[t.path] !== t.mark && !onSystemDrive(t.path));
}
