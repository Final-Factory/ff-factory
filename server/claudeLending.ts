// w8926 (docs/vault.md §17): an owner's Claude sign-in, kept once in the main portal's (the hub's) vault, lent to the
// project cells they allow. The hub keeps each person's choice per project in data/claude-lending.json, works out what
// each cell gets (lentFor), and CellProxy sends it as PUT /internal/claude; the cell checks the body (checkLentBody) and
// makes its hub entries exactly that (Vault.syncFromHub). A cell that is not allowed gets an empty list, which takes
// back whatever it was lent. Nothing is lent without its owner's own choice: the admin holds every project as owner
// (auth.ts projectRole), so a default of "on" would reach every cell made later.
import path from 'node:path';
import { checkObject, readJsonCached, writeJsonDurable } from './durable.ts';
import { AGY_BUNDLE_MAX, LENT_KINDS, VAULT_ROLES, type LentClaude, type LentKind } from './vault.ts';

export const LENDING_FILE = 'claude-lending.json';

interface LendingFile {
  version: 1;
  /** person → project → whether that person's Claude entries are lent to that project's cell. */
  choices: Record<string, Record<string, boolean>>;
}

const ID = /^[A-Za-z0-9._-]{1,64}$/;

function checkLending(v: unknown): string | undefined {
  const c = checkObject(v);
  if (c) return c;
  const f = v as Partial<LendingFile>;
  if (f.version !== 1 || !f.choices || typeof f.choices !== 'object') return 'not a version 1 lending file';
  for (const [person, m] of Object.entries(f.choices)) {
    if (!ID.test(person) || !m || typeof m !== 'object') return 'a malformed person';
    for (const [project, on] of Object.entries(m)) if (!ID.test(project) || typeof on !== 'boolean') return 'a malformed choice';
  }
  return undefined;
}

/** What the store needs from the hub's logins (Auth). */
export interface LendingPeople {
  accounts(): { userId: string }[];
  roleIn(user: string | undefined, project: string): 'owner' | 'member' | undefined;
}

/** One cell as lending sees it: its project id and, for a remote cell, the machine it runs on (`cell.machine`) plus any worker machines assigned/enrolled to it. */
export interface LendingCell {
  id: string;
  remote: boolean;
  machine?: string;
  /** w10803: worker machines assigned or enrolled to this project cell. */
  machines?: readonly string[];
}

export class ClaudeLending {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, LENDING_FILE);
  }

  private read(): LendingFile {
    return readJsonCached<LendingFile>(this.file, { check: checkLending }) ?? { version: 1, choices: {} };
  }

  /** The person's own choice for the project, or undefined when they never made one (the default applies). */
  choice(person: string, project: string): boolean | undefined {
    return this.read().choices[person]?.[project];
  }

  /**
   * Whether `person`'s Claude entries go to `project`'s cell: only when they own the project and switched it on
   * themselves. Off by default for everyone, the admin too (w8926's review: the admin owns every project, so "on for his
   * own projects" meant every cell, a new one on another machine included).
   */
  lends(people: LendingPeople, person: string, project: string): boolean {
    if (people.roleIn(person, project) !== 'owner') return false;
    return this.choice(person, project) === true;
  }

  /** Set the person's own choice (the vault page's switch); `on` undefined forgets it, back to the default (off). */
  set(person: string, project: string, on: boolean | undefined): void {
    if (!ID.test(person) || !ID.test(project)) throw new Error('a malformed person or project');
    const f = this.read();
    const mine = { ...(f.choices[person] ?? {}) };
    if (on === undefined) delete mine[project];
    else mine[project] = on;
    if (Object.keys(mine).length) f.choices[person] = mine;
    else delete f.choices[person];
    writeJsonDurable(this.file, f, { indent: 2 });
  }
}

/**
 * What `cell` gets: the enabled Claude/Antigravity entries of each owner of its project who lends to it, and only those
 * whose machines grant covers `*`, `cell.machine`, or any worker machine assigned/enrolled to that project cell (w10803).
 * A cell on the hub's own VM (local) holds them where the hub does. Undefined when an owner's entries cannot be read now
 * (the hub's vault key): the hub then sends nothing, so the cell keeps what it has.
 */
export function lentFor(cell: LendingCell, people: LendingPeople, lending: ClaudeLending, lendable: (owner: string) => LentClaude[] | undefined): LentClaude[] | undefined {
  const allowed = new Set<string>();
  if (cell.machine) allowed.add(cell.machine.toLowerCase());
  for (const m of cell.machines ?? []) if (m) allowed.add(m.toLowerCase());
  const out: LentClaude[] = [];
  for (const a of people.accounts()) {
    if (!lending.lends(people, a.userId, cell.id)) continue;
    const theirs = lendable(a.userId);
    if (!theirs) return undefined;
    for (const e of theirs) {
      const fits = !cell.remote || e.machines.includes('*') || e.machines.some((m) => allowed.has(m.toLowerCase()));
      if (fits) out.push(e);
    }
  }
  return out;
}

/**
 * The cell's check of PUT /internal/claude's body: `{ entries: LentClaude[] }`, at most 32 entries, each well formed; or
 * `{ probe: true }`, the hub's question whether this cell takes lent entries at all (it sends no token until it does).
 */
export function checkLentBody(v: unknown): LentClaude[] | 'probe' | string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'not a JSON object';
  if ((v as { probe?: unknown }).probe === true) return 'probe';
  const list = (v as { entries?: unknown }).entries;
  if (!Array.isArray(list)) return 'entries is not a list';
  if (list.length > 32) return 'more than 32 entries';
  const out: LentClaude[] = [];
  for (const x of list) {
    if (!x || typeof x !== 'object') return 'an entry is not an object';
    const o = x as Record<string, unknown>;
    const strs = (a: unknown) => Array.isArray(a) && a.length > 0 && a.length <= 64 && a.every((s) => typeof s === 'string' && s.length <= 64);
    // w8912: an Antigravity CLI sign-in is lent too; its value is the sign-in bundle (up to AGY_BUNDLE_MAX), a Claude token's at most 4096.
    if (o.kind !== undefined && !(LENT_KINDS as readonly unknown[]).includes(o.kind)) return 'an entry of a kind that is not lent';
    const kind = (o.kind ?? 'claude') as LentKind;
    if (typeof o.id !== 'string' || typeof o.name !== 'string' || typeof o.owner !== 'string' || typeof o.value !== 'string' || o.value.length > (kind === 'antigravity' ? AGY_BUNDLE_MAX : 4096)) return 'an entry lacks its id, name, owner or value';
    if (o.share !== 'owner' && o.share !== 'anyone') return `${o.name.slice(0, 40)}: share is owner or anyone`;
    if (!strs(o.roles) || !(o.roles as string[]).every((r) => (VAULT_ROLES as readonly string[]).includes(r))) return `${o.name.slice(0, 40)}: malformed roles`;
    if (!strs(o.machines)) return `${o.name.slice(0, 40)}: malformed machines`;
    if (o.email !== undefined && (typeof o.email !== 'string' || o.email.length > 200)) return `${o.name.slice(0, 40)}: a malformed email`;
    out.push({ id: o.id, name: o.name, ...(kind === 'claude' ? {} : { kind }), owner: o.owner, ...(typeof o.email === 'string' && o.email ? { email: o.email } : {}), share: o.share, roles: o.roles as LentClaude['roles'], machines: o.machines as string[], value: o.value });
  }
  return out;
}
