// w8926 (docs/vault.md §17): an owner's Claude sign-in, kept once in the main portal's (the hub's) vault, lent to the
// project cells they allow. The hub keeps each person's choice per project in data/claude-lending.json, works out what
// each cell gets (lentFor), and CellProxy sends it as PUT /internal/claude; the cell checks the body (checkLentBody) and
// makes its hub entries exactly that (Vault.syncFromHub). A cell that is not allowed gets an empty list, which takes
// back whatever it was lent. On by default for every project (w10805); an entry's owner leaves out any
// project, one they hold no role in included (w10948), and the admin may restrict a project (ProjectRecord.pool).
import path from 'node:path';
import { checkObject, readJsonCached, writeJsonDurable } from './durable.ts';
import { forgetKey } from './fileStamps.ts';
import type { ProjectPoolPolicy } from './projects.ts';
import { AGY_BUNDLE_MAX, LENT_KINDS, VAULT_ROLES, type LentClaude, type LentKind } from './vault.ts';

export const LENDING_FILE = 'claude-lending.json';

interface LendingFile {
  version: 1;
  /** person → project → whether that person's Claude entries are lent to that project's cell. */
  choices: Record<string, Record<string, boolean>>;
  /**
   * w11813: who last changed each choice, and when. Beside `choices`, not in it: a release before w11813 checks only `choices`
   * and writes the rest of the file back as it read it. `on` is the choice the record is about (null: back to the default), so
   * a record such a release left behind when it changed the choice is told apart and not shown.
   */
  changes?: Record<string, Record<string, { on: boolean | null; by: string; at: string }>>;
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

/** One cell as lending sees it: its project id, remote/machines info, and optional admin pool restriction (w10805). */
export interface LendingCell {
  id: string;
  remote: boolean;
  machine?: string;
  /** w10803: worker machines assigned or enrolled to this project cell. */
  machines?: readonly string[];
  /** w10805: optional admin pool restriction ('off' or 'allowlist'); omitted = default-ON portal pool. */
  pool?: ProjectPoolPolicy;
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
    const mine = this.read().choices[person];
    return mine && Object.hasOwn(mine, project) ? mine[project] : undefined; // a project may be called "constructor"
  }

  /**
   * w10805: Whether `person` lets their entries go to `project`'s cell: default ON unless explicitly switched off
   * (`choice === false`), whatever role they hold there (w10948). Which entries then go is `lentFor`'s answer.
   */
  lends(person: string, project: string): boolean {
    return this.choice(person, project) !== false;
  }

  /** w11813: who last changed the person's choice for the project, and when; undefined when nobody did or it is not known. */
  changed(person: string, project: string): { by: string; at: string } | undefined {
    const c = this.read().changes?.[person]?.[project];
    if (!c || typeof c.by !== 'string' || typeof c.at !== 'string' || c.on !== (this.choice(person, project) ?? null)) return undefined;
    return { by: c.by, at: c.at };
  }

  /**
   * Set the person's choice (the vault page's switch); `on` undefined forgets it, back to the default (on, w10805). `by` is
   * who changes it: the person, or the admin for them (w11813; the caller checks). False when it already was so.
   */
  set(person: string, project: string, on: boolean | undefined, by: string = person, now: number = Date.now()): boolean {
    if (!ID.test(person) || !ID.test(project) || !ID.test(by)) throw new Error('a malformed person or project');
    forgetKey(this.file); // a change starts from the file as it is now
    const f = structuredClone(this.read());
    if (this.choice(person, project) === on) return false;
    const mine = { ...(f.choices[person] ?? {}) };
    if (on === undefined) delete mine[project];
    else mine[project] = on;
    if (Object.keys(mine).length) f.choices[person] = mine;
    else delete f.choices[person];
    const changes = checkObject(f.changes) ? {} : f.changes!;
    f.changes = { ...changes, [person]: { ...(changes[person] ?? {}), [project]: { on: on ?? null, by, at: new Date(now).toISOString() } } };
    writeJsonDurable(this.file, f, { indent: 2 });
    return true;
  }
}

/**
 * w10946: resolve which machines count for a project cell's Claude sign-in lending.
 * Hub-known machines are `project.cell?.machine`, active entries in `project.machines` (not `lapsed`),
 * and `project.approvedMachines`. Any machine name a remote cell reports on `{ probe: true }` counts only if
 * the hub already ties it to the project; any other name is returned in `ignored` so the hub ignores and logs it.
 */
export function checkCellMachines(
  project: { cell?: { machine?: string }; machines?: Record<string, { lapsed?: boolean }>; approvedMachines?: readonly string[] } | undefined,
  reported: readonly string[],
): { allowed: string[]; ignored: string[] } {
  const knownLower = new Set<string>();
  const allowed: string[] = [];
  const addAllowed = (name: string) => {
    const low = name.toLowerCase();
    if (!low || knownLower.has(low)) return;
    knownLower.add(low);
    allowed.push(name);
  };
  if (project?.cell?.machine) knownLower.add(project.cell.machine.toLowerCase());
  for (const [mid, share] of Object.entries(project?.machines ?? {})) {
    if (!share?.lapsed) addAllowed(mid);
  }
  for (const m of project?.approvedMachines ?? []) addAllowed(m);
  const ignored: string[] = [];
  const ignoredLower = new Set<string>();
  for (const r of reported) {
    const low = r.toLowerCase();
    if (!low || knownLower.has(low) || ignoredLower.has(low)) continue;
    ignoredLower.add(low);
    ignored.push(r);
  }
  return { allowed, ignored };
}

/**
 * w10805: What `cell` gets from the hub's authoritative account pool:
 * - If `cell.pool?.mode === 'off'`, returns `[]` (admin restricted this project; takes back any lent entries).
 * - Otherwise, default-ON for all portal-pool (`share === 'anyone'`) entries across every project regardless of which
 *   owner created the project, unless the entry's owner explicitly opted out (`choice === false`) or `cell.pool` is an
 *   allowlist that excludes the entry name.
 * - Personal (`share === 'owner'`) entries ONLY go to cells where their owner holds a role (`owner` or `member`) and
 *   has not opted out — so personal accounts never reach projects their owner is not in. In a project they do reach, they serve every member on the portal pool, and
 *   nobody else's work under "Use my own accounts first" (`servesUnder`, server/vault.ts, w11685).
 * - For a remote cell, entries must also match `machines` (`*`, `cell.machine`, or any worker machine in `cell.machines`).
 * - Undefined when an owner's entries cannot be read now (the hub's vault key): the hub sends nothing so the cell keeps what it has.
 */
export function lentFor(cell: LendingCell, people: LendingPeople, lending: ClaudeLending, lendable: (owner: string) => LentClaude[] | undefined): LentClaude[] | undefined {
  if (cell.pool?.mode === 'off') return [];
  const allowSet = cell.pool?.mode === 'allowlist' ? new Set((cell.pool.allow ?? []).map((n) => n.toLowerCase())) : undefined;
  const allowed = new Set<string>();
  if (cell.machine) allowed.add(cell.machine.toLowerCase());
  for (const m of cell.machines ?? []) if (m) allowed.add(m.toLowerCase());
  const out: LentClaude[] = [];
  for (const a of people.accounts()) {
    if (lending.choice(a.userId, cell.id) === false) continue;
    const theirs = lendable(a.userId);
    if (!theirs) return undefined;
    const role = people.roleIn(a.userId, cell.id);
    for (const e of theirs) {
      if (e.share === 'owner' && !role) continue;
      if (allowSet && !allowSet.has(e.name.toLowerCase())) continue;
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
