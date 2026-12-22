// w8913 S5a (docs/multi-project.md §9.1 step 3): the hub brings in the logins an instance had before it became a remote
// cell, password hashes included, so each person signs in at the hub with the password they had. The cell is untrusted
// (§4.6, F7): what it sends is checked here, a name the hub has already is never changed, and each new login holds that
// one project only.
import type { PreCellLogin } from './auth.ts';
import type { UserRole } from '../shared/types.ts';

/** The most logins one cell hands over (an instance has a handful), well inside the hub's 64 KB answer limit (cellProxy.ts). */
export const CELL_LOGINS_MAX = 100;

/** A cell's answer to POST /internal/logins checked: its logins, or why the answer is refused whole. */
export function checkCellLogins(body: unknown): PreCellLogin[] | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'the answer is an object';
  const list = (body as { logins?: unknown }).logins;
  if (!Array.isArray(list)) return 'logins is a list';
  if (list.length > CELL_LOGINS_MAX) return `more than ${CELL_LOGINS_MAX} logins`;
  const out: PreCellLogin[] = [];
  for (const l of list) {
    if (!l || typeof l !== 'object' || Array.isArray(l)) return 'each login is an object';
    const { username, hash, displayName, role } = l as Record<string, unknown>;
    if (typeof username !== 'string' || typeof hash !== 'string' || (role !== 'owner' && role !== 'member')) return 'each login has a username, a hash and a role (owner or member)';
    out.push({ username: username.slice(0, 64), hash: hash.slice(0, 300), displayName: typeof displayName === 'string' ? displayName.slice(0, 80) : username.slice(0, 64), role: role as UserRole });
  }
  return out;
}

export interface LoginImport {
  added: string[];
  /** Names the hub has already: their records stay as they are (the admin grants them by hand). */
  kept: { username: string; why: string }[];
  refused: { username: string; why: string }[];
}

/** Bring each login in through `importLogin` (Auth.importLogin); one refused never stops the rest. */
export function importCellLogins(list: PreCellLogin[], project: string, importLogin: (l: PreCellLogin, project: string) => { done: 'added' } | { done: 'kept' | 'refused'; why: string }): LoginImport {
  const r: LoginImport = { added: [], kept: [], refused: [] };
  for (const l of list) {
    let d: ReturnType<typeof importLogin>;
    try {
      d = importLogin(l, project);
    } catch (e) {
      d = { done: 'refused', why: (e as Error).message };
    }
    if (d.done === 'added') r.added.push(l.username);
    else r[d.done].push({ username: l.username, why: d.why });
  }
  return r;
}

/** One line for the log and the admin of what an import did; never a hash. */
export function loginImportLine(project: string, r: LoginImport): string {
  const parts = [`${r.added.length} added${r.added.length ? ` (${r.added.join(', ')})` : ''}`];
  if (r.kept.length) parts.push(`${r.kept.length} kept as the hub has them (${r.kept.map((k) => k.username).join(', ')})`);
  if (r.refused.length) parts.push(`${r.refused.length} refused (${r.refused.map((k) => `${k.username}: ${k.why}`).join('; ')})`);
  return `w8913: the logins of ${project} from before it became a cell: ${parts.join('; ')}`;
}
