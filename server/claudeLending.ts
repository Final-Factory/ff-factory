// w8926 (docs/vault.md §15): an owner's Claude sign-in, kept once in the main portal's (the hub's) vault, lent to the
// project cells they allow. The hub keeps each person's choice per project in data/claude-lending.json, works out what
// each cell gets (lentFor), and CellProxy sends it as PUT /internal/claude; the cell checks the body (checkLentBody) and
// makes its hub entries exactly that (Vault.syncFromHub). A cell that is not allowed gets an empty list, which takes
// back whatever it was lent.
import path from 'node:path';
import { checkObject, readJsonCached, writeJsonDurable } from './durable.ts';
import { VAULT_ROLES, type LentClaude } from './vault.ts';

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
  isAdmin(user: string | undefined): boolean;
  roleIn(user: string | undefined, project: string): 'owner' | 'member' | undefined;
}

/** One cell as lending sees it: its project id and, for a remote cell, the machine it runs on (cell.machine). */
export interface LendingCell {
  id: string;
  remote: boolean;
  machine?: string;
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
   * Whether `person`'s Claude entries go to `project`'s cell. Only an owner of the project lends to it. With no choice
   * made, the admin (the hub's owner of every project, Ben) lends to the projects they own and nobody else lends: a
   * person's pool reaches another project only by their own choice.
   */
  lends(people: LendingPeople, person: string, project: string): boolean {
    if (people.roleIn(person, project) !== 'owner') return false;
    return this.choice(person, project) ?? people.isAdmin(person);
  }

  /** Set the person's own choice (the vault page's switch); `on` undefined forgets it, back to the default. */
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
 * What `cell` gets: the enabled Claude entries of each owner of its project who lends to it, and only those whose
 * machines grant covers where the cell keeps them. A cell on the hub's own VM (local) holds them where the hub does; a
 * remote cell keeps them on its machine, so an entry granted only to other machines never goes there.
 */
export function lentFor(cell: LendingCell, people: LendingPeople, lending: ClaudeLending, lendable: (owner: string) => LentClaude[]): LentClaude[] {
  const out: LentClaude[] = [];
  for (const a of people.accounts()) {
    if (!lending.lends(people, a.userId, cell.id)) continue;
    for (const e of lendable(a.userId)) {
      const fits = !cell.remote || e.machines.includes('*') || (!!cell.machine && e.machines.includes(cell.machine.toLowerCase()));
      if (fits) out.push(e);
    }
  }
  return out;
}

/** The cell's check of PUT /internal/claude's body: `{ entries: LentClaude[] }`, at most 32 entries, each well formed. */
export function checkLentBody(v: unknown): LentClaude[] | string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'not a JSON object';
  const list = (v as { entries?: unknown }).entries;
  if (!Array.isArray(list)) return 'entries is not a list';
  if (list.length > 32) return 'more than 32 entries';
  const out: LentClaude[] = [];
  for (const x of list) {
    if (!x || typeof x !== 'object') return 'an entry is not an object';
    const o = x as Record<string, unknown>;
    const strs = (a: unknown) => Array.isArray(a) && a.length > 0 && a.length <= 64 && a.every((s) => typeof s === 'string' && s.length <= 64);
    if (typeof o.id !== 'string' || typeof o.name !== 'string' || typeof o.owner !== 'string' || typeof o.value !== 'string' || o.value.length > 4096) return 'an entry lacks its id, name, owner or value';
    if (o.share !== 'owner' && o.share !== 'anyone') return `${o.name.slice(0, 40)}: share is owner or anyone`;
    if (!strs(o.roles) || !(o.roles as string[]).every((r) => (VAULT_ROLES as readonly string[]).includes(r))) return `${o.name.slice(0, 40)}: malformed roles`;
    if (!strs(o.machines)) return `${o.name.slice(0, 40)}: malformed machines`;
    if (o.email !== undefined && (typeof o.email !== 'string' || o.email.length > 200)) return `${o.name.slice(0, 40)}: a malformed email`;
    out.push({ id: o.id, name: o.name, owner: o.owner, ...(typeof o.email === 'string' && o.email ? { email: o.email } : {}), share: o.share, roles: o.roles as LentClaude['roles'], machines: o.machines as string[], value: o.value });
  }
  return out;
}
