/**
 * Whether a computer may go to some FF Factory code (w11573). From #2827 on, two daemons share a worker root and hand its game
 * sandboxes over (machine/sharedRoot.ts). Code from before it knows nothing of that: put on a computer where a project with the
 * full profile is connected, it would not see the project's workers, and its list of sandboxes is with the project's daemon.
 */
import { childrenFile, readChildren } from './childrenList.ts';

/** The file that code which shares a root has, and code from before it lacks. */
export const HANDOVER_FILE = 'machine/sharedRoot.ts';

/**
 * Why the daemon in `appDir` must not go to that code, or undefined. `has`: whether the code has HANDOVER_FILE, asked only when a
 * full-profile project is connected here, or whether one is cannot be read.
 */
export async function handoverProblem(appDir: string, code: string, has: () => boolean | Promise<boolean>): Promise<string | undefined> {
  let full: string[];
  try {
    full = readChildren(childrenFile(appDir))
      .filter((r) => r.profile === 'full')
      .map((r) => r.project);
  } catch (e) {
    return (await has()) ? undefined : `${code} is from before two portals could share a computer, and ${(e as Error).message}: nothing was changed`;
  }
  if (!full.length || (await has())) return undefined;
  return `${code} is from before two portals could share a computer, and ${full.map((p) => `"${p}"`).join(', ')} is connected here: disconnect it from this computer first. Nothing was changed`;
}
