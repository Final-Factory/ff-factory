/**
 * Whether a computer may go to some FF Factory code (w11573). From #2827 on, two daemons share a worker root and hand its game
 * sandboxes over (machine/sharedRoot.ts). Code from before it knows nothing of that: put on a computer where a project with the
 * full profile is connected, it would not see the project's workers, and its list of sandboxes is with the project's daemon.
 * w11567: code that does not know a project can run inside the main daemon would start a daemon for it beside that one.
 */
import { runsInside } from './childInside.ts';
import { childrenFile, readChildren, type ChildRecord } from './childrenList.ts';

/** The file that code which shares a root has, and code from before it lacks. */
export const HANDOVER_FILE = 'machine/sharedRoot.ts';

/** The file that code which starts no daemon for a project that runs inside the main one has. */
export const INSIDE_FILE = 'machine/childInside.ts';

const names = (list: ChildRecord[]) => list.map((r) => `"${r.project}"`).join(', ');

/**
 * Why the daemon in `appDir` must not go to that code, or undefined. `has`: whether the code has that file, asked only when a
 * project here needs it, or whether one does cannot be read (code with HANDOVER_FILE starts no project on a list it cannot read).
 * `back`: the code ran here before, so it knows a full-profile project that has not been handed the sandboxes since.
 */
export async function handoverProblem(appDir: string, code: string, has: (file: string) => boolean | Promise<boolean>, back = false): Promise<string | undefined> {
  let list: ChildRecord[];
  try {
    list = readChildren(childrenFile(appDir));
  } catch (e) {
    return (await has(HANDOVER_FILE)) ? undefined : `${code} is from before two portals could share a computer, and ${(e as Error).message}: nothing was changed`;
  }
  const inside = list.filter(runsInside);
  if (inside.length && !(await has(INSIDE_FILE))) return `${code} is from before a project could run inside the main program, and ${names(inside)} runs inside it here: give it a program of its own again first. Nothing was changed`;
  const full = list.filter((r) => r.profile === 'full' && (!back || r.handedOver));
  if (!full.length || (await has(HANDOVER_FILE))) return undefined;
  return `${code} is from before two portals could share a computer, and ${names(full)} is connected here: disconnect it from this computer first. Nothing was changed`;
}
