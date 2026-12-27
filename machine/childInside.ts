/**
 * w11567: a project whose work runs inside the main daemon has no daemon of its own: two would both take its agents. Its record
 * in children.json says so (`inside`), and nothing writes that yet. This release only obeys it, since the code before must
 * already do so when a later one writes it: an update that fails goes back to that code by itself.
 *
 * Code that has this file obeys the mark (handoverCode.ts looks for it), so it stays for as long as anything may write one. It
 * needs no npm package, as childrenList.ts.
 */
import type { ChildRecord } from './childrenList.ts';

/** Any value but false: a later release may write more than `true`. */
export const runsInside = (rec: ChildRecord): boolean => !!rec.inside;

export const INSIDE_SAID = 'its work runs inside this computer\'s main program, which this release cannot do: its own program is not started, and its workers, folders and sandboxes are left as they are. Update this computer to a release that can';
