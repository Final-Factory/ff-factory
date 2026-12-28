/**
 * w11567: a project whose work runs inside the main daemon has no daemon of its own: two would both take its agents. Its record
 * in children.json says so (`inside`), and nothing writes that yet. This release only obeys it, since the code before must
 * already do so when a later one writes it: an update that fails goes back to that code by itself.
 *
 * A light project has a worker root of its own, and work inside the main daemon leaves its files as its own daemon would. Its
 * mark then says so (`{ ownDaemon: true }`), and code that cannot run it inside starts its daemon: its workers go on after a
 * put-back. The mark stays, so the next release that can takes it inside again.
 *
 * Code that has this file obeys the mark (handoverCode.ts looks for it), so it stays for as long as anything may write one. It
 * needs no npm package, as childrenList.ts.
 */
import type { ChildRecord } from './childrenList.ts';

/** No daemon of its own may be started. Any mark but one that allows it: a later release may write more than `true`. */
export const runsInside = (rec: ChildRecord): boolean => !!rec.inside && !ownDaemonToo(rec);

/** Marked, and its own daemon may do its work instead. Never the full profile: that one shares the main daemon's root and sandboxes. */
export const ownDaemonToo = (rec: ChildRecord): boolean => rec.profile !== 'full' && (rec.inside as { ownDaemon?: unknown } | null | undefined)?.ownDaemon === true;

export const INSIDE_SAID = 'its work runs inside this computer\'s main program, which this release cannot do: its own program is not started, and its workers, folders and sandboxes are left as they are. Update this computer to a release that can';
