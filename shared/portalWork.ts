// Portal-wide work (w8931, docs/master-view.md §11): work on FF Factory itself (its repository, the web app, the hub, the
// project cells, logins and machines). It lives in the portal's own ledger at the hub (w8945: WorkItem.ledger 'portal',
// docs/multi-project.md §8.1 H3) and is placed by the hub's dispatcher; only a portal owner (w8944's portal grant, the
// portal's admin among them) files it, and never from inside a project cell. Pure parts here, so `node --test` loads them.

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

/** The repository's own name in a text ("ff-factory", "ff.factory", "fffactory"), not the product's ("FF Factory"). */
const NAMES_PORTAL_REPO = /\bff[._-]*factory\b/i;

/**
 * Whether a filing is portal-wide: its repo is FF Factory's; or its title, brief or constraints name FF Factory and its
 * repo is not another repository of ours (Final-Factory/<name>, or `gameRepo`, the game's). So a filing cannot slip past
 * by leaving repo out or giving one that is no repository of ours ("n/a", "none", a made-up one); one that names the
 * game's or another of our repositories is judged by that repository. `noRepo` (w11802): it is filed in a project that has
 * no repository, so it has none to give and its text always decides: there a brief or constraints that only mention the
 * product ("FF Factory") do not make it portal-wide; its title naming FF Factory, or the repository named anywhere, does.
 */
export function isPortalWork(o: { repo?: string; title: string; brief: string; constraints?: string }, gameRepo?: string, noRepo = false): boolean {
  const slug = repoSlugOf(o.repo);
  if (slug === PORTAL_REPO.toLowerCase()) return true;
  if (slug && (slug.startsWith('final-factory/') || slug === repoSlugOf(gameRepo))) return false;
  if (noRepo) return namesPortal(o.title) || NAMES_PORTAL_REPO.test(plain(`${o.brief}\n${o.constraints ?? ''}`));
  return namesPortal(`${o.title}\n${o.brief}\n${o.constraints ?? ''}`);
}

/**
 * Why a person may not file this request here, or undefined when they may. `role` is whether they hold the portal grant
 * ('owner': w8944's portal owner, the admin always one), `cell` whether this portal is a project cell behind the hub,
 * `gameRepo` the game's repository (config repo.url), `portalChat` (w8945) whether it is filed from their portal
 * orchestrator, whose every request is the portal's and goes to the portal's ledger.
 */
export function portalWorkProblem(
  o: { repo?: string; title: string; brief: string; constraints?: string },
  who: { displayName: string; role?: 'owner' | 'member'; cell: boolean },
  gameRepo?: string,
  portalChat = false,
): string | undefined {
  const slug = repoSlugOf(o.repo);
  if (portalChat && slug && slug !== PORTAL_REPO.toLowerCase() && (slug.startsWith('final-factory/') || slug === repoSlugOf(gameRepo)))
    return `This chat is the portal's (FF Factory's own work, w8945), and ${o.repo} is a project's repository, not FF Factory's. Tell ${who.displayName}: a project's work is sent from that project's own chat (its tab, or its entry in the All projects view). If it is FF Factory's own work, file it again with repo ${PORTAL_REPO}.`;
  const noRepo = who.cell && !gameRepo?.trim();
  if (!portalChat && !isPortalWork(o, gameRepo, noRepo)) return undefined;
  const what = `portal-wide work (FF Factory itself: ${PORTAL_REPO}, its web app, the hub, project cells, logins and machines)`;
  if (who.cell)
    return `This is ${what}, and that is filed only at the hub, in the portal's own ledger, never from a project cell (w8931, w8945). Tell ${who.displayName}: a portal owner sends it from the All projects chat (its FF Factory entry). If it is this project's own work, file it again ${noRepo ? `without FF Factory in its title or ${PORTAL_REPO.split('/')[1]} in its text (this project has no repository to name)` : "with repo set to this project's repository"}.`;
  if (who.role !== 'owner')
    return `This is ${what}, and only a portal owner (the portal grant, or the portal's admin) files that (w8931, w8945); ${who.displayName} holds no portal grant. Tell ${who.displayName} so, and that a portal owner can file it. If it is game work, file it again with repo set to the game's repository.`;
  return undefined;
}
