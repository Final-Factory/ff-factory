// w8934 (docs/github-authority.md): only a worker every one of whose people is an owner of the portal (w8945: the portal
// grant, w8944; until H3 it was an owner of the hub's project, Final Factory) may change FF Factory's own repository. Its guard is told the repos it may not change (LaunchSpec.guard
// ownerOnlyRepos), and checkShell refuses a push, a PR write and an API write there. The real boundary is the credential
// a run holds and GitHub's own rules on the repo (docs/github-authority.md, "What this does not stop"); this is the
// seatbelt in front of it, the same as the rest of the guard. Pure, so `node --test` loads it.

import type { UserInfo, UserRole } from '../shared/types.ts';

/** w8945: a login's role for FF Factory's own repository: 'owner' for who holds the portal grant (identity's `portal`). */
export const portalRoleOf = (u: Pick<UserInfo, 'portal'> | undefined): UserRole | undefined => (u ? (u.portal ? 'owner' : 'member') : undefined);

/** The repositories only an owner's worker changes, as server/guard.ts repoKey spells them. */
export const OWNER_ONLY_REPOS = ['github.com/final-factory/ff-factory'];

/**
 * Whether a worker may change the owner-only repos: never in a project cell (portal-wide work lives at the hub, w8931);
 * at the hub, only when every person it acts for holds the portal grant (`roleOf` answers 'owner'; an admin always does).
 * `people` are the logins that drive it: its requester, the latest person who messaged it, and the requesters of every
 * request it has in hand. None at all (FF Factory's own work, the dispatcher's) counts as the system payer.
 */
export function githubAuthority(o: { cellMode?: boolean; people: (string | undefined)[]; payer: string; roleOf: (userId: string) => UserRole | undefined }): boolean {
  if (o.cellMode) return false;
  const people = [...new Set(o.people.filter((p): p is string => !!p).map((p) => p.toLowerCase()))];
  return (people.length ? people : [o.payer]).every((p) => o.roleOf(p) === 'owner');
}

/** Why the guard refuses this change of an owner-only repo, with what to do instead. */
export const ownerOnlyWhy = (key: string, what: string) =>
  `${what} ${key} is refused for this worker (w8934): only a worker every one of whose people is a portal owner (w8945) changes FF Factory's own repository, and a request this worker serves (or a message it took) is someone's without the portal grant. Say so in your report: a portal owner files it, or takes the request over.`;

/** The people a request runs for: its token person, its filer, everyone merged into it, and who last acted on it. */
export const requestPeople = (w: { requestedBy?: { userId: string }; requesters?: { userId: string }[]; runsFor?: { userId: string } }, tokenPerson?: string): (string | undefined)[] => [
  tokenPerson,
  w.requestedBy?.userId,
  w.runsFor?.userId,
  ...(w.requesters ?? []).map((r) => r.userId),
];

/** The owner-only repo a pull request ref ("owner/name#n", or its github.com URL) is in, else undefined. */
export function ownerOnlyRepoOf(ref: string): string | undefined {
  const m = /^(?:ci:)?([^#\s/]+\/[^#\s/]+)#\d+$/i.exec(ref.trim()) ?? /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/i.exec(ref);
  const key = m ? `github.com/${m[1].toLowerCase().replace(/\.git$/, '')}` : undefined;
  return key && OWNER_ONLY_REPOS.includes(key) ? key : undefined;
}
