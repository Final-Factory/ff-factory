// Portal-wide work (w8931, docs/master-view.md §11): work on FF Factory itself (its repository, the web app, the hub, the
// project cells, logins and machines). It lives in the hub's own ledger and is placed by the hub's dispatcher, the same
// place FF Factory requests have always gone; only an owner of the hub's project (Final Factory) or the portal's admin
// files it, and never from inside a project cell. Pure parts here, so `node --test` loads them.

/** FF Factory's own repository: what makes a request portal-wide. */
export const PORTAL_REPO = 'Final-Factory/ff-factory';

const norm = (x: string) =>
  x
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?github\.com[:/]/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');

/** Whether `repo` ("owner/name", a github.com link or a git remote) is FF Factory's own repository. */
export function isPortalRepo(repo: string | undefined): boolean {
  return !!repo?.trim() && norm(repo) === PORTAL_REPO.toLowerCase();
}

/** FF Factory named in words: "FF Factory", "ff-factory", "fffactory", "FFFactory". */
export const NAMES_PORTAL = /\bff[\s_-]*factory\b|\bfffactory\b/i;

/**
 * Whether a filing is portal-wide: its repo is FF Factory's, or it gives no repo and its title or the start of its brief
 * names FF Factory (the same text resolveNeeds guesses from, so a filing cannot slip past by leaving repo out). A filing
 * that names the game's or another repository is judged by that repository alone.
 */
export function isPortalWork(o: { repo?: string; title: string; brief: string }): boolean {
  if (o.repo?.trim()) return isPortalRepo(o.repo);
  return NAMES_PORTAL.test(`${o.title}\n${o.brief.slice(0, 400)}`);
}

/**
 * Why a person may not file this portal-wide request here, or undefined when they may. `role` is their role in this
 * portal's project (an admin is always an owner), `cell` whether this portal is a project cell behind the hub.
 */
export function portalWorkProblem(o: { repo?: string; title: string; brief: string }, who: { displayName: string; role?: 'owner' | 'member'; cell: boolean }): string | undefined {
  if (!isPortalWork(o)) return undefined;
  const what = `portal-wide work (FF Factory itself: ${PORTAL_REPO}, its web app, the hub, project cells, logins and machines)`;
  if (who.cell)
    return `This is ${what}, and that is filed only at the hub, in the Final Factory project's ledger, never from a project cell (w8931). Tell ${who.displayName}: an owner of Final Factory sends it from the All projects chat or the Final Factory tab. If it is this project's own work, file it again with repo set to this project's repository.`;
  if (who.role !== 'owner')
    return `This is ${what}, and only an owner of Final Factory or the portal's admin files that (w8931); ${who.displayName} is a member here. Tell ${who.displayName} so, and that an owner can file it. If it is game work, file it again with repo set to the game's repository.`;
  return undefined;
}
