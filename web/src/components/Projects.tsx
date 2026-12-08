import { useEffect, useState } from 'react';
import { ApiError, api, type Account, type PeopleView } from '../api';
import { PAGE_PATH } from '../base';
import { logout, toast, toastError, useStore } from '../store';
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
    if (only) location.replace(only);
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
                  <a href={t.path}>{t.name}</a> <small className="dim">{t.role}</small>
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
