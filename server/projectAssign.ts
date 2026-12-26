/**
 * w11545: whether the hub may assign a computer to a project now. Every way to an assignment asks here: the admin's route
 * (the page, the ops worker's portal_action and a direct call all end in it) and the one queued for a computer that was away.
 *
 * A full-profile child daemon shares its parent's worker root. Until each of the two knows the other's workers, the clean-up
 * of one takes the other's temp folders, sandboxes and FFU slots for abandoned ones, so a computer takes such an assignment
 * only when its daemon says `fullProfileShared` in its hello. A daemon that lacks it is refused, and so is one that is
 * offline, whose daemon cannot be asked.
 */
import { HUB_PROJECT } from './auth.ts';

export type AssignProfile = 'light' | 'full';

/** Why `project` cannot take `machine` with `profile`, or undefined. `sharedSafe`: its daemon offered `fullProfileShared`. */
export function assignRefusal(o: { project: string; machine: string; profile: AssignProfile; sharedSafe: boolean }): string | undefined {
  // The computer refuses this one itself (machine/childDaemons.ts childRootOf), after the hub has recorded it.
  if (o.profile === 'light' && o.project === HUB_PROJECT) return `${HUB_PROJECT} needs the "full" profile: a light one has no game sandboxes and no Unity editors, and the computer refuses it`;
  if (o.profile === 'full' && !o.sharedSafe)
    return `${o.machine} cannot be shared safely yet: with the "full" profile the project's workers and the main portal's use the same folders there, and this computer's FF Factory program does not yet tell them apart, so its clean-up could delete unsaved work or close an editor in use. Nothing was assigned or queued. It works once that fix is live on the computer and the computer is online (w11545)`;
  return undefined;
}

/** The full-profile assignments on record, attached and queued, for the portal's log at its start (w11545). */
export function fullAssignmentsLine(projects: { id: string; archived?: boolean; machines?: Record<string, { profile?: AssignProfile; pendingAssign?: boolean }> }[]): string {
  const all = projects.flatMap((p) => Object.entries(p.machines ?? {}).filter(([, m]) => m.profile === 'full' || m.pendingAssign).map(([id, m]) => `${id} to "${p.id}"${m.pendingAssign ? ' (queued)' : ''}${p.archived ? ' (archived project)' : ''}`));
  return `w11545: full-profile assignments on record: ${all.length ? all.join(', ') : 'none'}`;
}
