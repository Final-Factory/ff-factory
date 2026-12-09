import { useEffect, useState } from 'react';
import { ApiError, api, type Account, type AdminProject, type CellState, type PeopleView } from '../api';
import { PAGE_PATH } from '../base';
import { logout, switchProject, toast, toastError, useStore } from '../store';
import { inPage } from './ProjectTabs';
import type { UserRole } from '../../../shared/types';

/**
 * w8913 (docs/multi-project.md §8): the page of a login with no grant to this page's project. It names the projects the
 * login may enter, each a link to its own page, and nothing of this one.
 */
export function NoAccess() {
  const me = useStore((s) => s.me);
  const tabs = me?.projects ?? [];
  // A login with one project (Scott, Wingman only) goes straight to it: the hub's root is no page of his. Never to this
  // page itself, so a project that refuses its own grant shows this card rather than a reload loop.
  const only = tabs.length === 1 && tabs[0].path !== PAGE_PATH ? tabs[0].path : undefined;
  useEffect(() => {
    if (only) switchProject(only, true);
  }, [only]);
  if (only) return null;
  return (
    <div className="login" data-testid="no-access">
      <div className="login-card">
        <h1>{me?.displayName ?? me?.username ?? 'Signed in'}</h1>
        {tabs.length ? (
          <>
            <p className="dim">This page is a project you have no access to. Yours:</p>
            <ul className="project-list">
              {tabs.map((t) => (
                <li key={t.id}>
                  <a href={t.path} onClick={(e) => inPage(e, t.path)}>
                    {t.name}
                  </a> <small className="dim">{t.role}</small>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="dim">You have no projects yet. Ask the portal's admin to add you to one.</p>
        )}
        <button type="button" onClick={() => void logout()}>
          Sign out
        </button>
      </div>
    </div>
  );
}

const ROLES: (UserRole | '')[] = ['', 'member', 'owner'];

/** A project id from its name: lowercase letters, digits and dashes, 2-22 (server/projects.ts cellIdProblem). */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 22)
    .replace(/-+$/, '');

/**
 * w8913 S2c: the admin's new project: a name, and the id its address and folder take (made from the name until edited).
 * The project's cell is made on the server; its tab says it is not running until the cell answers.
 */
export function NewProjectForm({ onAdded }: { onAdded: (p: AdminProject) => void }) {
  const [name, setName] = useState('');
  const [id, setId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // w8913 S5a (docs/multi-project.md §4.6, §9.1): a portal already running on an enrolled computer, put under this one.
  const [remote, setRemote] = useState(false);
  const [url, setUrl] = useState('');
  const [machine, setMachine] = useState('');
  const slug = id ?? slugOf(name);
  const remoteOk = !remote || (/^https?:\/\/[^/\s]+\/?$/.test(url.trim()) && /^[a-z0-9][a-z0-9-]{0,23}$/.test(machine.trim().toLowerCase()));
  const add = async () => {
    setBusy(true);
    try {
      const r = await api.addProject({ id: slug, name: name.trim(), ...(remote ? { url: url.trim(), machine: machine.trim().toLowerCase() } : {}) });
      toast(remote ? `Added ${r.project.name}: its logins come in once it answers as this portal's${r.warning ? `. ${r.warning}` : ''}` : `Added ${r.project.name}: its server is being made`);
      setName('');
      setId(null);
      setUrl('');
      setMachine('');
      setRemote(false);
      onAdded(r.project);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="project-new"
      data-testid="project-new"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <label>
        <span>Name</span>
        <input placeholder="Legal" aria-label="Project name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        <span>Id</span>
        <input placeholder="legal" aria-label="Project id" className="mono" value={slug} maxLength={22} onChange={(e) => setId(e.target.value.toLowerCase())} />
      </label>
      <label className="check">
        <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} /> It is a portal already running on another computer
      </label>
      {remote && (
        <>
          <label>
            <span>Its address</span>
            <input placeholder="http://100.x.y.z:8894" aria-label="Portal address" className="mono" value={url} maxLength={200} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label>
            <span>On machine</span>
            <input placeholder="beast" aria-label="Machine it runs on" className="mono" value={machine} maxLength={24} onChange={(e) => setMachine(e.target.value)} />
          </label>
          <p className="small dim">Its people and their passwords come in once it runs as this project's server (the ops worker switches it over).</p>
        </>
      )}
      <p className="small dim">
        Its page: <span className="mono">/p/{slug || '…'}/</span>. Only you see it until you give people a role in it (Settings, Projects &amp; People).
      </p>
      <button type="submit" disabled={busy || !name.trim() || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(slug) || !remoteOk}>
        Add project
      </button>
    </form>
  );
}

/** What the admin's page says of a project's cell. */
function cellLabel(p: AdminProject, c: CellState | undefined): string {
  if (p.builtIn) return 'this portal';
  if (c?.pending === 'archive') return 'stopping';
  if (p.archived) return 'archived';
  if (c?.pending === 'create') return 'waiting for the server to start it';
  if (c?.last && !c.last.ok) return `failed: ${c.last.error ?? 'no reason given'}`;
  if (c?.last?.ok) return 'started';
  if (p.cell?.url) return `on ${p.cell.machine ?? 'another computer'}${p.importLogins ? ', its logins not in yet' : ''}`;
  return '';
}

/**
 * w8913 S3 (docs/multi-project.md §5, §7): the machines a project's work runs on, each with its cap (its most agents at once
 * there) and reserve (the agents it is owed there when it has work waiting). Assigning one starts the project's own daemon
 * on it, beside Final Factory's; unassigning stops that daemon and leaves its folder.
 */
function ProjectMachines({ p, reload }: { p: AdminProject; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [machine, setMachine] = useState('');
  const [cap, setCap] = useState(2);
  const [reserve, setReserve] = useState(1);
  const act = async (what: () => Promise<{ warning?: string }>, said: string) => {
    setBusy(true);
    try {
      const r = await what();
      toast(r.warning ? `${said}. ${r.warning}` : said);
      await reload();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const assigned = Object.entries(p.machines ?? {});
  const id = machine.trim().toLowerCase();
  return (
    <div className="project-machines" data-testid={`project-machines-${p.id}`}>
      {assigned.length ? (
        <ul>
          {assigned.map(([m, s]) => (
            <li key={m}>
              <span className="mono">{m}</span>{' '}
              <small className="dim">
                cap {s.cap ?? 2}, reserve {s.reserve ?? 1}
              </small>{' '}
              <button
                type="button"
                className="small"
                disabled={busy}
                onClick={() => {
                  if (confirm(`Unassign ${m} from ${p.name}? Its daemon for ${p.name} stops there; its folder stays.`)) void act(() => api.unassignMachine(p.id, m), `Unassigned ${m} from ${p.name}`);
                }}
              >
                Unassign
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <small className="dim">No machine runs its work yet.</small>
      )}
      <form
        className="project-machine-new"
        onSubmit={(e) => {
          e.preventDefault();
          void act(() => api.assignMachine(p.id, id, { cap, reserve }), `Assigned ${id} to ${p.name}: its daemon there starts`);
        }}
      >
        <input placeholder="machine id" aria-label={`Machine to assign to ${p.name}`} className="mono" value={machine} maxLength={24} onChange={(e) => setMachine(e.target.value)} />
        <label>
          <span>Cap</span>
          <input type="number" min={1} max={64} aria-label="Cap" value={cap} onChange={(e) => setCap(Math.max(1, Math.trunc(Number(e.target.value)) || 1))} />
        </label>
        <label>
          <span>Reserve</span>
          <input type="number" min={0} max={cap} aria-label="Reserve" value={reserve} onChange={(e) => setReserve(Math.max(0, Math.trunc(Number(e.target.value)) || 0))} />
        </label>
        <button type="submit" className="small" disabled={busy || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(id) || reserve > cap}>
          Assign
        </button>
      </form>
    </div>
  );
}

/** w8913 S2c: every project, its state, archive and bring back, and a new one. */
function ProjectsAdmin({ view, reload }: { view: PeopleView; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const setArchived = async (p: AdminProject, archived: boolean) => {
    if (archived && !confirm(`Archive ${p.name}? Its tab goes away and its server stops. Its data and people stay, and you can bring it back.`)) return;
    setBusy(p.id);
    try {
      await api.updateProject(p.id, { archived });
      await reload();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  // w8913 S5a: the logins of a portal from another computer, now rather than at the hub's next minute.
  const importLogins = async (p: AdminProject) => {
    setBusy(p.id);
    try {
      const r = (await api.importLogins(p.id)).import;
      const said = [`${r.added.length} added${r.added.length ? ` (${r.added.join(', ')})` : ''}`];
      if (r.kept.length) said.push(`kept as they are here: ${r.kept.map((k) => k.username).join(', ')} (give them ${p.name} below if they are the same people)`);
      if (r.refused.length) said.push(`refused: ${r.refused.map((k) => `${k.username} (${k.why})`).join(', ')}`);
      toast(`${p.name}'s logins: ${said.join('; ')}`);
      await reload();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="projects-admin" data-testid="projects-admin">
      <ul className="project-list">
        {view.projects.map((p) => (
          <li key={p.id} data-testid={`admin-project-${p.id}`}>
            <strong>{p.name}</strong> <small className="dim mono">{p.id}</small> <small className="dim">{cellLabel(p, view.cells?.[p.id])}</small>{' '}
            {!p.builtIn && (
              <button type="button" className="small" disabled={busy !== null} onClick={() => void setArchived(p, !p.archived)}>
                {p.archived ? 'Bring back' : 'Archive'}
              </button>
            )}{' '}
            {!p.builtIn && !p.archived && p.cell?.url && (
              <button type="button" className="small" disabled={busy !== null} onClick={() => void importLogins(p)}>
                {p.importLogins ? 'Bring in its logins' : 'Bring in its logins again'}
              </button>
            )}
            {!p.builtIn && !p.archived && <ProjectMachines p={p} reload={reload} />}
          </li>
        ))}
      </ul>
      <NewProjectForm onAdded={() => void reload()} />
    </div>
  );
}

/**
 * w8913: the admin's Projects & People (docs/multi-project.md §8): every login with its projects, a new login with a
 * one-time link to set its password, and the admin flag. Anyone but the admin never sees it (the route answers 403).
 */
export function PeopleSettings() {
  const [view, setView] = useState<PeopleView | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [link, setLink] = useState<{ who: string; link: string; expires: number } | null>(null);
  const [draft, setDraft] = useState<{ username: string; displayName: string; projects: Record<string, UserRole> }>({ username: '', displayName: '', projects: {} });
  const load = () =>
    api
      .people()
      .then(setView)
      .catch((e) => {
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setView(null);
        else toastError(e);
      });
  useEffect(() => {
    void load();
  }, []);
  if (!view) return null;
  const projects = view.projects.filter((p) => !p.archived);

  const save = async (a: Account, patch: { admin?: boolean; projects?: Record<string, UserRole> }) => {
    setBusy(a.userId);
    try {
      await api.updatePerson(a.userId, patch);
      await load();
      toast(`Saved ${a.displayName}`);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  const setRole = (a: Account, id: string, role: UserRole | '') => {
    const next = { ...a.projects };
    if (role) next[id] = role;
    else delete next[id];
    void save(a, { projects: next });
  };
  const add = async () => {
    setBusy('new');
    try {
      const r = await api.addPerson({ username: draft.username.trim(), displayName: draft.displayName.trim() || undefined, projects: draft.projects });
      setLink({ who: r.person.displayName, link: r.link, expires: r.expires });
      setDraft({ username: '', displayName: '', projects: {} });
      await load();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  const newLink = async (a: Account) => {
    setBusy(a.userId);
    try {
      const r = await api.personLink(a.userId);
      setLink({ who: a.displayName, link: r.link, expires: r.expires });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="field people-admin" data-testid="people-admin">
      <span>Projects &amp; People</span>
      <ProjectsAdmin view={view} reload={load} />
      <p className="small dim">Who may enter each project, and as what. The admin holds every project. A change takes effect on the person's next request.</p>
      <table className="people-grid">
        <thead>
          <tr>
            <th>Login</th>
            {projects.map((p) => (
              <th key={p.id}>{p.name}</th>
            ))}
            <th>Admin</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {view.people.map((a) => (
            <tr key={a.userId} data-testid={`person-${a.userId}`}>
              <td>
                {a.displayName} <small className="dim mono">{a.userId}</small>
              </td>
              {projects.map((p) => (
                <td key={p.id}>
                  <select value={a.admin ? 'owner' : (a.projects[p.id] ?? '')} disabled={a.admin || busy !== null} onChange={(e) => setRole(a, p.id, e.target.value as UserRole | '')}>
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {r || '—'}
                      </option>
                    ))}
                  </select>
                </td>
              ))}
              <td>
                <input type="checkbox" checked={a.admin} disabled={busy !== null} onChange={(e) => void save(a, { admin: e.target.checked })} />
              </td>
              <td>
                <button type="button" className="small" disabled={busy !== null} onClick={() => void newLink(a)}>
                  Password link
                </button>
              </td>
            </tr>
          ))}
          <tr className="people-new">
            <td>
              <input placeholder="login" value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} />
              <input placeholder="display name" value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
            </td>
            {projects.map((p) => (
              <td key={p.id}>
                <select
                  value={draft.projects[p.id] ?? ''}
                  onChange={(e) => {
                    const next = { ...draft.projects };
                    if (e.target.value) next[p.id] = e.target.value as UserRole;
                    else delete next[p.id];
                    setDraft({ ...draft, projects: next });
                  }}
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r || '—'}
                    </option>
                  ))}
                </select>
              </td>
            ))}
            <td />
            <td>
              <button type="button" disabled={busy !== null || !draft.username.trim()} onClick={() => void add()}>
                Add person
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      {link && (
        <div className="people-link" role="status">
          <p className="small">
            Send {link.who} this one-time link to set their password (until {new Date(link.expires).toLocaleString()}). It is shown once.
          </p>
          <input readOnly className="mono" value={link.link} onFocus={(e) => e.target.select()} />
          <button type="button" className="small" onClick={() => void navigator.clipboard?.writeText(link.link).then(() => toast('Copied'))}>
            Copy
          </button>
          <button type="button" className="small" onClick={() => setLink(null)}>
            Done
          </button>
        </div>
      )}
    </div>
  );
}
