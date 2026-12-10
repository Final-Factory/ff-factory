// Portal-wide work (w8931, docs/master-view.md §11): work on FF Factory itself (its repository, the web app, the hub, the
// project cells, logins and machines). It lives in the hub's own ledger and is placed by the hub's dispatcher, the same
// place FF Factory requests have always gone; only an owner of the hub's project (Final Factory) or the portal's admin
// files it, and never from inside a project cell. Pure parts here, so `node --test` loads them.

/** FF Factory's own repository: what makes a request portal-wide. */
export const PORTAL_REPO = 'Final-Factory/ff-factory';

/** Hyphens and dashes other than "-" (a non-breaking hyphen, an en dash, a minus sign...), read as "-". */
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
const plain = (x: string) => x.normalize('NFKC').replace(DASHES, '-');

/**
 * A repository named in any form ("owner/name", a github.com link with www., a port, a path, a query or `.git`, a git
 * remote) as "owner/name" in lower case; undefined when it names no repository ("n/a", "none", a bare word).
 */
export function repoSlugOf(repo: string | undefined): string | undefined {
  if (!repo?.trim()) return undefined;
  const s = plain(repo)
    .trim()
    .toLowerCase()
    .replace(/[?#].*$/, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^(?:www\.)?github\.com(?::\d+)?[:/]/, '');
  const [owner, name] = s.split('/').filter(Boolean);
  const n = name?.replace(/\.git$/, '');
  return owner && n && /^[a-z0-9._-]+$/.test(owner) && /^[a-z0-9._-]+$/.test(n) ? `${owner}/${n}` : undefined;
}

/** Whether `repo` ("owner/name", a github.com link or a git remote) is FF Factory's own repository. */
export function isPortalRepo(repo: string | undefined): boolean {
  return repoSlugOf(repo) === PORTAL_REPO.toLowerCase();
}

/** FF Factory named in words: "FF Factory", "ff-factory", "ff.factory", "fffactory", "FFFactory". */
export const NAMES_PORTAL = /\bff[\s._-]*factory\b|\bfffactory\b/i;

/** Whether a text names FF Factory, any dash read as "-". */
export const namesPortal = (text: string) => NAMES_PORTAL.test(plain(text));

/**
 * Whether a filing is portal-wide: its repo is FF Factory's; or its title, brief or constraints name FF Factory and its
 * repo is not another repository of ours (Final-Factory/<name>, or `gameRepo`, the game's). So a filing cannot slip past
 * by leaving repo out or giving one that is no repository of ours ("n/a", "none", a made-up one); one that names the
 * game's or another of our repositories is judged by that repository.
 */
export function isPortalWork(o: { repo?: string; title: string; brief: string; constraints?: string }, gameRepo?: string): boolean {
  const slug = repoSlugOf(o.repo);
  if (slug === PORTAL_REPO.toLowerCase()) return true;
  if (slug && (slug.startsWith('final-factory/') || slug === repoSlugOf(gameRepo))) return false;
  return namesPortal(`${o.title}\n${o.brief}\n${o.constraints ?? ''}`);
}

/**
 * Why a person may not file this portal-wide request here, or undefined when they may. `role` is their role in this
 * portal's project (an admin is always an owner), `cell` whether this portal is a project cell behind the hub, `gameRepo`
 * the game's repository (config repo.url).
 */
export function portalWorkProblem(
  o: { repo?: string; title: string; brief: string; constraints?: string },
  who: { displayName: string; role?: 'owner' | 'member'; cell: boolean },
  gameRepo?: string,
): string | undefined {
  if (!isPortalWork(o, gameRepo)) return undefined;
  const what = `portal-wide work (FF Factory itself: ${PORTAL_REPO}, its web app, the hub, project cells, logins and machines)`;
  if (who.cell)
    return `This is ${what}, and that is filed only at the hub, in the Final Factory project's ledger, never from a project cell (w8931). Tell ${who.displayName}: an owner of Final Factory sends it from the All projects chat or the Final Factory tab. If it is this project's own work, file it again with repo set to this project's repository.`;
  if (who.role !== 'owner')
    return `This is ${what}, and only an owner of Final Factory or the portal's admin files that (w8931); ${who.displayName} is a member here. Tell ${who.displayName} so, and that an owner can file it. If it is game work, file it again with repo set to the game's repository.`;
  return undefined;
}
