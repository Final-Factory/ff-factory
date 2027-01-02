import { useEffect, useRef, useState } from 'react';
import { ApiError, api, type Account, type AdminProject, type CellState, type EnrolledMachine, type PeopleView, type ProjectLeaving } from '../api';
import { leavingText } from '../util';
import { PAGE_PATH } from '../base';
import { logout, switchProject, toast, toastError, useStore } from '../store';
import { OwnerMachinesAdmin } from './OwnerMachines';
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
        <button type="button" className="btn btn-outline" onClick={() => void logout()}>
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
export function NewProjectForm({ onAdded, onCancel, autoFocus }: { onAdded: (p: AdminProject) => void; onCancel?: () => void; autoFocus?: boolean }) {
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
      toast(remote ? `Added ${r.project.name}: its logins come in once it answers as this portal's${r.warning ? `. ${r.warning}` : ''}` : `Added ${r.project.name}: its server is being made`, r.warning ? 'warn' : 'info');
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
        <input className="input input-sm" placeholder="e.g. Legal" aria-label="Project name" autoFocus={autoFocus} value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        <span>Id</span>
        <input className="input input-sm mono" placeholder="e.g. legal" aria-label="Project id" value={slug} maxLength={22} onChange={(e) => setId(e.target.value.toLowerCase())} />
      </label>
      <label className="check">
        <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} /> It is a portal already running on another computer
      </label>
      {remote && (
        <>
          <label>
            <span>Its address</span>
            <input className="input input-sm mono" placeholder="e.g. http://100.x.y.z:8894" aria-label="Portal address" value={url} maxLength={200} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label>
            <span>On computer</span>
            <input className="input input-sm mono" placeholder="e.g. beast" aria-label="Computer it runs on" value={machine} maxLength={24} onChange={(e) => setMachine(e.target.value)} />
          </label>
          <p className="small dim">Its people and their passwords come in once it runs as this project's server (the ops worker switches it over).</p>
        </>
      )}
      <p className="small dim">
        {/* Before an id is typed "/p/…/" said nothing (w8938's critic): the address shows once there is one. */}
        {slug ? (
          <>
            Its page: <span className="mono">/p/{slug}/</span>.{' '}
          </>
        ) : null}
        Only you see it until you give people a role in it (Settings, Projects &amp; People).
      </p>
      <div className="project-new-actions">
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !name.trim() || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(slug) || !remoteOk}>
          Add project
        </button>
        {onCancel && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** What the admin's page says of a project's cell. */
function cellLabel(p: AdminProject, c: CellState | undefined): string {
  // w8937: Final Factory is one of the projects; for now the hub's own process serves it (multi-project.md §8.1, H4).
  if (p.builtIn) return "runs on the portal's own server";
  if (c?.pending === 'archive') return 'stopping';
  if (p.archived) return 'archived';
  if (c?.pending === 'create' || c?.pending === 'start') return 'waiting for the server to start it';
  if (c?.last && !c.last.ok) return `failed: ${c.last.error ?? 'no reason given'}`;
  if (c?.last?.ok) return 'started';
  if (p.cell?.url) return `on ${p.cell.machine ?? 'another computer'}${p.importLogins ? ', its logins not in yet' : ''}`;
  return '';
}

/**
 * w8913 S3 (docs/multi-project.md §5, §7): the machines a project's work runs on, each with its cap (its most agents at once
 * there) and reserve (the agents it is owed there when it has work waiting). Assigning one starts the project's own daemon
 * on it, beside Final Factory's; unassigning stops that daemon and leaves its folder. w11545: Final Factory itself needs the
 * full profile (its game sandboxes and Unity editors); the server refuses it a light one.
 */
function ProjectMachines({ p, reload, enrolled, leaving }: { p: AdminProject; reload: () => Promise<void>; enrolled?: EnrolledMachine[]; leaving?: Record<string, ProjectLeaving> }) {
  const [busy, setBusy] = useState(false);
  const [machine, setMachine] = useState('');
  const [cap, setCap] = useState(2);
  const [reserve, setReserve] = useState(1);
  const [profile, setProfile] = useState<'light' | 'full'>(p.id === 'final-factory' ? 'full' : 'light');
  const full = p.id === 'final-factory' || profile === 'full';
  const act = async <T extends { warning?: string }>(what: () => Promise<T>, saying: string | ((r: T) => string)) => {
    setBusy(true);
    try {
      const r = await what();
      const said = typeof saying === 'string' ? saying : saying(r);
      toast(r.warning ? `${said}. ${r.warning}` : said, r.warning ? 'warn' : 'info');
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
              {s.profile === 'full' && (
                <>
                  <span className="badge badge-blue" data-testid={`machine-full-${p.id}-${m}`}>
                    full
                  </span>{' '}
                </>
              )}
              <small className="dim">
                cap {s.cap ?? 2}, reserve {s.reserve ?? 1}
                {s.pendingAssign ? ' · waits for the computer to come online' : ''}
                {s.leaving ? ' · leaving: its workers there finish first' : ''}
                {s.lapsed ? ' · not connected any more: assign it again or remove it' : ''}
              </small>{' '}
              <button
                type="button"
                className="btn btn-xs btn-ghost danger-hover"
                disabled={busy}
                onClick={() => {
                  const what = s.profile === 'full' ? `Its workers there finish first, then its daemon for ${p.name} stops.` : `Its daemon for ${p.name} stops there; its folder stays.`;
                  if (confirm(`Unassign ${m} from ${p.name}? ${what}`)) void act(() => api.unassignMachine(p.id, m), (r) => (r.leaving ? `${m} leaves ${p.name} once its workers there have finished` : `Unassigned ${m} from ${p.name}`));
                }}
              >
                Unassign
              </button>
              {/* w11573: what it waits for, so a person can end that worker, and the way on when its portal is gone. */}
              {s.leaving && leaving?.[m] && (
                <>
                  {leaving[m].running && (
                    <small className="dim" data-testid={`machine-leaving-${p.id}-${m}`}>
                      {leavingText(leaving[m].running)}
                    </small>
                  )}
                  {leaving[m].force && (
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost danger-hover"
                      disabled={busy}
                      onClick={() => {
                        if (confirm(`End ${p.name}'s workers on ${m} now? Their turns stop where they are. Files they have not saved stay in their folders on ${m}.`)) void act(() => api.unassignMachine(p.id, m, true), `${p.name}'s workers on ${m} are being ended`);
                      }}
                    >
                      End them now
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="small dim">No computer runs its work yet.</p>
      )}
      <form
        className="project-machine-new"
        onSubmit={(e) => {
          e.preventDefault();
          void act(() => api.assignMachine(p.id, id, { cap, reserve, ...(full ? { profile: 'full' as const } : {}) }), (r) => (r.pendingAssign ? `${id} joins ${p.name} when it comes online` : `Assigned ${id} to ${p.name}: its daemon there starts`));
        }}
      >
        {/* w8986: a picker of the enrolled computers (one that cannot take it says why); free text only where none is listed. */}
        {enrolled?.length ? (
          <select className="input input-sm" aria-label={`Computer to assign to ${p.name}`} value={machine} onChange={(e) => setMachine(e.target.value)}>
            <option value="">Pick a computer…</option>
            {enrolled
              .filter((m) => !(m.id in (p.machines ?? {})))
              .map((m) => (
                <option key={m.id} value={m.id} disabled={!!m.refusal} title={m.refusal}>
                  {m.id}
                  {m.refusal ? (m.refusal.includes('offline') ? ' (offline)' : m.refusal.startsWith('no machine') ? ' (not enrolled)' : ' (cannot take one yet)') : ''}
                </option>
              ))}
          </select>
        ) : (
          <input className="input input-sm mono" placeholder="a computer's id, e.g. lothdesktop" aria-label={`Computer to assign to ${p.name}`} autoCapitalize="none" autoCorrect="off" spellCheck={false} value={machine} maxLength={24} onChange={(e) => setMachine(e.target.value)} />
        )}
        <label>
          <span>Cap</span>
          <input className="input input-sm" type="number" inputMode="numeric" min={1} max={64} aria-label="Cap" value={cap} onChange={(e) => setCap(Math.max(1, Math.trunc(Number(e.target.value)) || 1))} />
        </label>
        <label>
          <span>Reserve</span>
          <input className="input input-sm" type="number" inputMode="numeric" min={0} max={cap} aria-label="Reserve" value={reserve} onChange={(e) => setReserve(Math.max(0, Math.trunc(Number(e.target.value)) || 0))} />
        </label>
        {p.id !== 'final-factory' && (
          <label>
            <span>Profile</span>
            <select className="input input-sm" aria-label={`Profile for ${p.name}`} value={profile} onChange={(e) => setProfile(e.target.value === 'full' ? 'full' : 'light')}>
              <option value="light">light</option>
              <option value="full">full</option>
            </select>
          </label>
        )}
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(id) || reserve > cap} title={id ? undefined : 'Pick a computer first'}>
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
      toast(`${p.name}'s logins: ${said.join('; ')}`, r.kept.length || r.refused.length ? 'warn' : 'info');
      await reload();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="projects-admin" data-testid="projects-admin">
      <p className="small dim">
        Each project has its own page, people and work. Its work runs on the computers assigned to it: cap is the most agents it runs there at once, reserve the agents kept for it there while it has work
        waiting.
      </p>
      <OwnerMachinesAdmin view={view} reload={reload} />
      <ul className="vault-list">
        {view.projects.map((p) => (
          <li key={p.id} className={`vault-row project-admin${p.archived ? ' archived' : ''}`} data-testid={`admin-project-${p.id}`}>
            <div className="person-head">
              <span className="person-name">
                <b>{p.name}</b> <small className="dim mono">{p.id}</small> <small className="dim">{cellLabel(p, view.cells?.[p.id])}</small>
              </span>
              {!p.builtIn && !p.archived && p.cell?.url && (
                <button type="button" className="btn btn-sm btn-outline" disabled={busy !== null} onClick={() => void importLogins(p)}>
                  {p.importLogins ? 'Bring in its logins' : 'Bring in its logins again'}
                </button>
              )}
              {!p.builtIn && (
                <button type="button" className={`btn btn-sm ${p.archived ? 'btn-outline' : 'btn-ghost danger-hover'}`} disabled={busy !== null} onClick={() => void setArchived(p, !p.archived)}>
                  {p.archived ? 'Bring back' : 'Archive'}
                </button>
              )}
            </div>
            {!p.builtIn && !p.archived && <ProjectMachines p={p} reload={reload} enrolled={view.machines} leaving={view.leaving?.[p.id]} />}
          </li>
        ))}
      </ul>
      <div className="vault-row project-admin-new">
        <b>Add a project</b>
        <NewProjectForm onAdded={() => void reload()} />
      </div>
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
  const [link, setLink] = useState<PersonLink | null>(null);
  const [draft, setDraft] = useState<{ username: string; displayName: string; projects: Record<string, UserRole> }>({ username: '', displayName: '', projects: {} });
  // A grant can move a login between the hub's users file and people.json, and the server lists each file in turn: keep the
  // order this sheet first showed, so a ticked box never slides another person's card under the pointer (w8944).
  const order = useRef<string[]>([]);
  const load = () =>
    api
      .people()
      .then((v) => {
        const pos = new Map(order.current.map((id, i) => [id, i]));
        const rank = (id: string, i: number) => pos.get(id) ?? order.current.length + i;
        const people = v.people.map((a, i) => ({ a, r: rank(a.userId, i) })).sort((x, y) => x.r - y.r).map((x) => x.a);
        order.current = people.map((a) => a.userId);
        setView({ ...v, people });
      })
      .catch((e) => {
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setView(null);
        else toastError(e);
      });
  // w8986: only the portal's admin is answered (the route says 403 to anyone else): nobody else asks, so no refusal shows.
  const admin = useStore((s) => !!s.tabsAdmin);
  useEffect(() => {
    if (admin) void load();
  }, [admin]);
  if (!admin || !view) return null;
  const projects = view.projects.filter((p) => !p.archived);

  const save = async (a: Account, patch: { admin?: boolean; portal?: boolean; projects?: Record<string, UserRole> }) => {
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
      setDraft({ username: '', displayName: '', projects: {} });
      // The list first: the link then opens in the new person's own card.
      await load();
      setLink({ userId: r.person.userId, who: r.person.displayName, link: r.link, expires: r.expires });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  const showLink = async (a: Account, from: (username: string) => Promise<{ link: string; expires: number }>, waits = false) => {
    setBusy(a.userId);
    try {
      const r = await from(a.userId);
      setLink({ userId: a.userId, who: a.displayName, link: r.link, expires: r.expires, waits });
      // A new link ends the one that waited.
      if (!waits) await load();
    } catch (e) {
      toastError(e);
      if (waits) await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="field people-admin" data-testid="people-admin">
      <span>Projects &amp; People</span>
      <ProjectsAdmin view={view} reload={load} />
      <p className="small dim">Who may enter each project, and as what; Portal manages the vault, devices and Portal settings. The admin holds every project. A change takes effect on the person's next request.</p>
      <ul className="vault-list people-list">
        {view.people.map((a) => (
          <li key={a.userId} className="vault-row person" data-testid={`person-${a.userId}`}>
            <div className="person-head">
              <span className="person-name">
                <b>{a.displayName}</b> <small className="dim mono">{a.userId}</small>
              </span>
              <label className="person-admin">
                <input type="checkbox" checked={a.admin} disabled={busy !== null} onChange={(e) => void save(a, { admin: e.target.checked })} />
                Admin
              </label>
              {/* w8944 (docs/multi-project.md §8.1): the portal's own grant, apart from any project: its vault, devices and
                  Portal settings. The admin holds it always. */}
              <label className="person-admin person-portal" title="Manages the portal: the vault, devices and Portal settings">
                <input type="checkbox" data-testid={`person-portal-${a.userId}`} checked={a.admin || a.portal} disabled={busy !== null || a.admin} onChange={(e) => void save(a, { portal: e.target.checked })} />
                Portal
              </label>
              <button type="button" className="btn btn-sm btn-outline" disabled={busy !== null} onClick={() => void showLink(a, api.personLink)}>
                Password link
              </button>
            </div>
            {a.admin ? (
              <p className="small dim person-all">Owner of every project.</p>
            ) : (
              <div className="person-roles">
                {projects.map((p) => (
                  <RoleSelect key={p.id} project={p.name} label={`${a.displayName} in ${p.name}`} value={a.projects[p.id] ?? ''} disabled={busy !== null} onChange={(role) => setRole(a, p.id, role)} />
                ))}
              </div>
            )}
            {view.links?.[a.userId] !== undefined && link?.userId !== a.userId && (
              <div className="people-link" data-testid={`waiting-link-${a.userId}`}>
                <p className="small">A one-time password link made for {a.displayName} waits here until {new Date(view.links[a.userId]).toLocaleString()}.</p>
                <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void showLink(a, api.waitingLink, true)}>
                  Show the waiting link
                </button>
              </div>
            )}
            {link?.userId === a.userId && <PasswordLink link={link} onDone={() => setLink(null)} />}
          </li>
        ))}
      </ul>
      {/* A link whose person is not in the list (it was read before they were): still shown, once. */}
      {link && !view.people.some((a) => a.userId === link.userId) && <PasswordLink link={link} onDone={() => setLink(null)} />}
      <form
        className="vault-row person-new"
        data-testid="person-new"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy === null && draft.username.trim()) void add();
        }}
      >
        <b>Add a person</b>
        <div className="person-new-who">
          <input className="input input-sm" aria-label="Login" placeholder="Login" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} />
          <input className="input input-sm" aria-label="Display name" placeholder="Display name (optional)" value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
        </div>
        <div className="person-roles">
          {projects.map((p) => (
            <RoleSelect
              key={p.id}
              project={p.name}
              label={`The new person in ${p.name}`}
              value={draft.projects[p.id] ?? ''}
              onChange={(role) => {
                const next = { ...draft.projects };
                if (role) next[p.id] = role;
                else delete next[p.id];
                setDraft({ ...draft, projects: next });
              }}
            />
          ))}
        </div>
        <div className="project-new-actions">
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy !== null || !draft.username.trim()}>
            Add person
          </button>
        </div>
      </form>
    </div>
  );
}

interface PersonLink {
  userId: string;
  who: string;
  link: string;
  expires: number;
  /** Made off the page and still kept there: it can be shown again until it is used (w10947). */
  waits?: boolean;
}

/** A person's role in one project, named by the project: "no access", member or owner. */
function RoleSelect({ project, label, value, disabled, onChange }: { project: string; label: string; value: UserRole | ''; disabled?: boolean; onChange: (role: UserRole | '') => void }) {
  return (
    <label className={`person-role${value ? '' : ' none'}`}>
      <span>{project}</span>
      <select className="input input-sm" aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as UserRole | '')}>
        {ROLES.map((r) => (
          <option key={r} value={r}>
            {r || 'no access'}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * The one-time link that sets a person's password, shown once, in that person's card (w8938: it was under the whole list,
 * below the fold of the sheet, so the button seemed to do nothing).
 */
function PasswordLink({ link, onDone }: { link: PersonLink; onDone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' });
  }, [link.link]);
  return (
    <div className="people-link" role="status" ref={box} data-testid="person-link">
      <p className="small">
        Send {link.who} this one-time link to set their password (until {new Date(link.expires).toLocaleString()}). {link.waits ? 'It opens once.' : 'It is shown once.'}
      </p>
      <input readOnly className="input input-sm mono" aria-label={`${link.who}'s one-time link`} value={link.link} onFocus={(e) => e.target.select()} />
      <button type="button" className="btn btn-sm" onClick={() => void navigator.clipboard?.writeText(link.link).then(() => toast('Copied'))}>
        Copy
      </button>
      <button type="button" className="btn btn-sm btn-ghost" onClick={onDone}>
        Done
      </button>
    </div>
  );
}
