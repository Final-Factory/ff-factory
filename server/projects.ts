// The project registry (w8913, docs/multi-project.md §3.1): the hub's own project (Final Factory, this process) and, from
// stage S2, each project that runs as a cell. Kept in <dataDir>/projects.json; absent means the hub's project only.
import path from 'node:path';
import { HUB_PROJECT, PROJECT_ID, type Auth } from './auth.ts';
import { checkObject, readJsonDurable } from './durable.ts';
import type { UserRole } from '../shared/types.ts';

export interface ProjectRecord {
  id: string;
  name: string;
  /** The hub's own project: this process, its config.project. */
  builtIn?: true;
  /** Archived: no tab, no cell, its folder kept (S2). */
  archived?: true;
}

/** A project as one person's tab bar shows it. */
export interface ProjectTab {
  id: string;
  name: string;
  role: UserRole;
  /** Where its page is: "/" for the hub's project, "/p/<id>/" for a cell. */
  path: string;
}

export class Projects {
  private readonly file: string;
  private readonly hubName: () => string;
  constructor(dataDir: string, hubName: () => string) {
    this.file = path.join(dataDir, 'projects.json');
    this.hubName = hubName;
  }

  /** Every project, the hub's first; the hub's name is always its config.project's. */
  list(): ProjectRecord[] {
    const raw = readJsonDurable<{ projects?: ProjectRecord[] }>(this.file, { check: checkObject });
    const rest = (raw?.projects ?? []).filter((p) => p && typeof p.id === 'string' && PROJECT_ID.test(p.id) && p.id !== HUB_PROJECT && typeof p.name === 'string');
    return [{ id: HUB_PROJECT, name: this.hubName(), builtIn: true }, ...rest];
  }

  /** The projects a login may enter, in the registry's order, without archived ones. */
  tabsFor(auth: Auth, username: string): ProjectTab[] {
    const out: ProjectTab[] = [];
    for (const p of this.list()) {
      if (p.archived) continue;
      const role = auth.roleIn(username, p.id);
      if (role) out.push({ id: p.id, name: p.name, role, path: p.builtIn ? '/' : `/p/${p.id}/` });
    }
    return out;
  }

  /** Whether a project id names a project (archived ones included: a grant to it is kept). */
  has(id: string): boolean {
    return this.list().some((p) => p.id === id);
  }
}
