// Who may enter which project (w8936, ben: "when i ask questions about general access, you can answer it"). One read that
// answers "can lothsahn log in to Wingman?" from the hub's own records, for the asker's orchestrator (portal_action GET
// /api/access) and for the CLIs, without filing work or asking a worker.
//
// Scope, the w8913 isolation: the admin sees every login and every project. Anyone else sees only the projects they hold
// themselves, and only the logins that hold one of those: a member of Final Factory learns nothing about Wingman's people,
// not even that a login exists there. Pure, so `node --test` loads it.

export type AccessRole = 'owner' | 'member';

export interface AccessProject {
  id: string;
  name: string;
  archived?: boolean;
}

export interface AccessAccount {
  userId: string;
  displayName: string;
  admin: boolean;
  /** Project id -> role, as the login's grants read (the admin holds every project as owner). */
  projects: Record<string, AccessRole>;
}

export interface AccessLine {
  userId: string;
  displayName: string;
  /** Shown only to the admin. */
  admin?: true;
  /** The projects this login may open now, of the ones the asker may see, with its role there. */
  canOpen: { id: string; name: string; role: AccessRole }[];
  /** The projects of the asker's view this login may NOT open (archived ones are left out: nobody opens them). */
  cannotOpen: { id: string; name: string }[];
}

export interface AccessAnswer {
  /** The projects the answer covers: every live project for the admin, else the asker's own. */
  scope: { id: string; name: string }[];
  people: AccessLine[];
  /** A `login` was asked for that is not in the asker's view (absent, or none of the asker's projects). */
  unknown?: string;
  note: string;
}

/**
 * The access table as `asker` may see it. `login` narrows it to one login (any case). A login outside the asker's view
 * answers `unknown`, worded the same whether it exists elsewhere or not, so the answer never tells a member that a login
 * of another project exists.
 */
export function accessView(asker: string, accounts: readonly AccessAccount[], projects: readonly AccessProject[], login?: string): AccessAnswer {
  const me = accounts.find((a) => a.userId === asker);
  const admin = me?.admin === true;
  const live = projects.filter((p) => !p.archived);
  const scope = admin ? live : live.filter((p) => me?.projects[p.id] === 'owner' || me?.projects[p.id] === 'member');
  const roleOf = (a: AccessAccount, id: string): AccessRole | undefined => (a.admin ? 'owner' : a.projects[id] === 'owner' || a.projects[id] === 'member' ? a.projects[id] : undefined);
  const lines: AccessLine[] = [];
  for (const a of accounts) {
    const canOpen = scope.flatMap((p) => {
      const role = roleOf(a, p.id);
      return role ? [{ id: p.id, name: p.name, role }] : [];
    });
    // Outside the admin's view, a login that holds none of the asker's projects is not shown at all.
    if (!admin && canOpen.length === 0) continue;
    lines.push({
      userId: a.userId,
      displayName: a.displayName,
      ...(admin && a.admin ? { admin: true as const } : {}),
      canOpen,
      cannotOpen: scope.filter((p) => !canOpen.some((c) => c.id === p.id)).map((p) => ({ id: p.id, name: p.name })),
    });
  }
  const note = admin
    ? 'Every login and every live project (you are the admin). A login opens a project when it holds a role there; the admin opens all.'
    : `Only the projects you hold (${scope.map((p) => p.name).join(', ') || 'none'}) and the logins that hold one of them.`;
  const view = { scope: scope.map((p) => ({ id: p.id, name: p.name })), note };
  if (login !== undefined) {
    const want = login.trim().toLowerCase();
    const hit = lines.filter((l) => l.userId.toLowerCase() === want || l.displayName.toLowerCase() === want);
    if (!hit.length) return { ...view, people: [], unknown: login.slice(0, 40) };
    return { ...view, people: hit };
  }
  return { ...view, people: lines };
}
