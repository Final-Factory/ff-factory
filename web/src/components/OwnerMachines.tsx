import { useCallback, useEffect, useState } from 'react';
import { api, type OwnerMachinesMode, type OwnerMachinesSetting, type PeopleView, type ProjectComputer, type ProjectComputers } from '../api';
import { leavingText } from '../util';
import { PROJECT } from '../base';
import { toast, toastError, useStore } from '../store';

/** The cap and reserve of one computer for this project, kept inside the room the other projects leave there. */
function ShareForm({ m, name, busy, onSave, onCancel }: { m: ProjectComputer; name: string; busy: boolean; onSave: (share: { cap: number; reserve: number }) => void; onCancel?: () => void }) {
  // What the project has now is always allowed, even over the room (the admin gave it): the server says the same.
  const maxCap = Math.min(64, Math.max(1, m.room?.maxCap ?? 1, m.share?.cap ?? 0));
  const maxReserve = Math.max(0, m.room?.maxReserve ?? 0, m.share?.reserve ?? 0);
  const [cap, setCap] = useState(m.share?.cap ?? Math.min(2, maxCap));
  const [reserve, setReserve] = useState(m.share?.reserve ?? 0);
  const num = (v: string, min: number, max: number) => Math.min(max, Math.max(min, Math.trunc(Number(v)) || min));
  const top = Math.min(cap, maxReserve);
  return (
    <form
      className="project-machine-new"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ cap, reserve: Math.min(reserve, top) });
      }}
    >
      <label>
        <span>Most agents at once</span>
        <input className="input input-sm" type="number" inputMode="numeric" min={1} max={maxCap} aria-label={`Most agents at once on ${name}`} value={cap} onChange={(e) => setCap(num(e.target.value, 1, maxCap))} />
      </label>
      <label>
        <span>Kept for this project</span>
        <input className="input input-sm" type="number" inputMode="numeric" min={0} max={top} aria-label={`Agents kept for this project on ${name}`} value={Math.min(reserve, top)} onChange={(e) => setReserve(num(e.target.value, 0, top))} />
      </label>
      <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
        {m.share ? 'Save' : 'Connect'}
      </button>
      {onCancel && (
        <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      )}
      <small className="dim">
        {name} runs {m.room?.slots ?? 0} agents at once in all. This project may run up to {maxCap} there{maxReserve ? ` and keep up to ${maxReserve} for itself` : ', and can keep none for itself: other projects use them'}.
      </small>
    </form>
  );
}

/**
 * w11546 (docs/multi-project.md §3.2): the computers this project's work runs on, for its owners. It shows only while the
 * portal's admin has it switched on; the server checks every change again.
 */
export function OwnerComputers() {
  const owner = useStore((s) => s.app?.me?.role === 'owner');
  const [view, setView] = useState<ProjectComputers>();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [pick, setPick] = useState('');
  const load = useCallback(async () => {
    if (PROJECT && owner) setView(await api.projectComputers(PROJECT));
  }, [owner]);
  useEffect(() => {
    load().catch(() => setView(undefined)); // an older hub has no such route: nothing to offer
  }, [load]);
  if (!PROJECT || !owner || !view?.on) return null;
  const project = PROJECT;
  const act = async (what: () => Promise<{ warning?: string; pendingAssign?: boolean }>, said: string, queued = said) => {
    setBusy(true);
    try {
      const r = await what();
      toast(r.warning ? `${said}. ${r.warning}` : r.pendingAssign ? queued : said, r.warning ? 'warn' : 'info');
      setEditing(undefined);
      setPick('');
    } catch (e) {
      toastError(e);
    } finally {
      await load().catch(toastError);
      setBusy(false);
    }
  };
  const nameOf = (m: ProjectComputer) => m.name ?? m.id;
  const mine = view.machines.filter((m) => m.share);
  const free = view.machines.filter((m) => !m.share && m.usable);
  const picked = free.find((m) => m.id === pick && !m.refusal);
  const save = (m: ProjectComputer, share: { cap: number; reserve: number }) =>
    void act(() => api.assignMachine(project, m.id, { ...share, profile: view.profile }), m.share ? `Changed ${nameOf(m)}` : `Connected ${nameOf(m)}: its work here starts in a minute`, `${nameOf(m)} is away: it joins when it is back`);
  return (
    <div className="field" data-testid="owner-computers">
      <span>Computers</span>
      <p className="small dim">The computers this project's work runs on.</p>
      <div className="project-machines">
        {mine.length ? (
          <ul>
            {mine.map((m) => (
              <li key={m.id} data-testid={`owner-computer-${m.id}`}>
                <b>{nameOf(m)}</b>{' '}
                <small className="dim">
                  {m.share!.lapsed ? `not connected any more${m.usable && m.share!.profile !== 'full' ? ': Change and Save connects it again' : ''}` : m.share!.pendingAssign ? 'joins when it is back' : m.online ? 'online' : 'offline'} · up to {m.share!.cap} {m.share!.cap === 1 ? 'agent' : 'agents'}, {m.share!.reserve} kept for this project
                  {m.usable ? '' : ' · only the admin can change it'}
                  {m.share!.leaving ? ` · being disconnected${m.running ? `: ${leavingText(m.running)}` : ''}` : ''}
                </small>
                {m.usable && editing !== m.id && (
                  <span style={{ whiteSpace: 'nowrap' }}>
                    <button type="button" className="btn btn-xs btn-ghost" disabled={busy} onClick={() => setEditing(m.id)}>
                      Change
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost danger-hover"
                      disabled={busy}
                      onClick={() => {
                        if (confirm(`Disconnect ${nameOf(m)} from this project? Its agents for this project stop there. Its files stay.`)) void act(() => api.unassignMachine(project, m.id), `Disconnected ${nameOf(m)}`);
                      }}
                    >
                      Disconnect
                    </button>
                  </span>
                )}
                {m.usable && editing === m.id && <ShareForm m={m} name={nameOf(m)} busy={busy} onSave={(s) => save(m, s)} onCancel={() => setEditing(undefined)} />}
              </li>
            ))}
          </ul>
        ) : (
          <p className="small dim">No computer runs this project's work yet.</p>
        )}
        {free.length ? (
          <select className="input" aria-label="Computer to connect" value={pick} disabled={busy} onChange={(e) => setPick(e.target.value)}>
            <option value="">Connect a computer…</option>
            {free.map((m) => (
              <option key={m.id} value={m.id} disabled={!!m.refusal}>
                {nameOf(m)}
                {m.refusal ? (m.online ? ' (cannot take it now)' : ' (offline)') : ''}
              </option>
            ))}
          </select>
        ) : (
          <p className="small dim">{mine.length ? 'No other computer is open to you.' : 'No computer is open to you: ask the admin to record which are yours.'}</p>
        )}
        {picked && <ShareForm key={picked.id} m={picked} name={nameOf(picked)} busy={busy} onSave={(s) => save(picked, s)} />}
        {free.some((m) => m.refusal && m.online) && (
          <ul>
            {free
              .filter((m) => m.refusal && m.online)
              .map((m) => (
                <li key={m.id}>
                  <small className="dim">{m.refusal}</small>
                </li>
              ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const MODES: { value: OwnerMachinesMode; label: string }[] = [
  { value: 'off', label: 'Only the admin' },
  { value: 'own', label: "Owners, their own computers" },
  { value: 'all', label: "Owners, any computer" },
];

/** w11546: the admin's switch for it, and whose each computer is. Only the admin's view carries the setting. */
export function OwnerMachinesAdmin({ view, reload }: { view: PeopleView; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const s = view.ownerMachines;
  if (!s) return null;
  const change = async (body: { mode?: OwnerMachinesMode; owners?: Record<string, string | null> }) => {
    setBusy(true);
    try {
      await api.setOwnerMachines(body);
      await reload();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const setMode = (mode: OwnerMachinesMode) => {
    const what = `Let project owners connect ${mode === 'all' ? 'any computer' : 'their own computers'} to their own projects? They never take a computer or its reserved agents from another project.`;
    const trust = `A connected computer runs that project's workers as its own user there${mode === 'all' ? ', so every project owner could run code on every computer' : ''}.`;
    if (mode !== 'off' && (s.mode === 'off' || mode === 'all') && !confirm(`${what} ${trust}`)) return;
    void change({ mode });
  };
  return (
    <div className="vault-row" data-testid="owner-machines-admin">
      <label className="voice-engine">
        <b>Who connects computers to a project</b>
        <select className="input" value={s.mode} disabled={busy} onChange={(e) => setMode(e.target.value as OwnerMachinesSetting['mode'])}>
          {MODES.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <p className="small dim">An owner chooses only for their own project, within what the other projects leave. Turning it off keeps the computers already connected.</p>
      {s.mode === 'own' && (
        <div className="person-roles">
          {(view.machines ?? []).map((m) => (
            <label key={m.id} className="person-role">
              <span className="mono">{m.id}</span>
              <select className="input input-sm" aria-label={`Whose computer ${m.id} is`} value={s.owners[m.id] ?? ''} disabled={busy} onChange={(e) => void change({ owners: { [m.id]: e.target.value || null } })}>
                <option value="">nobody's</option>
                {view.people.map((p) => (
                  <option key={p.userId} value={p.userId}>
                    {p.displayName}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
