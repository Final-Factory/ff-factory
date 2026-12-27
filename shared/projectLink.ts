/**
 * w11545: where a computer stands with a project that has a portal of its own (docs/multi-project.md §5). That portal keeps a
 * record of every computer it ever knew, and one the main portal has not connected to the project shows there as offline for
 * ever, with nothing saying why (Final Factory's, 2026-12-25). The main portal sends this with the project's settings.
 */
export type ProjectLink = 'connected' | 'queued' | 'leaving' | 'none';

/** Why the computer is offline in the project's own portal, or undefined: connected, so it is only away. */
export function projectLinkText(link: ProjectLink | undefined): string | undefined {
  if (link === 'none') return "not connected to this project: an admin connects it on the main portal's Projects page";
  if (link === 'queued') return 'waiting to be connected to this project: that happens by itself once it is online in the main portal and can take the project';
  if (link === 'leaving') return 'being disconnected from this project';
  return undefined;
}

type Share = { pendingAssign?: boolean; leaving?: boolean; lapsed?: boolean };

export function linkOf(m: Share | undefined): ProjectLink {
  if (!m || m.lapsed) return 'none';
  return m.leaving ? 'leaving' : m.pendingAssign ? 'queued' : 'connected';
}
