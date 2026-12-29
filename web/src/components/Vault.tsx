import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { AgyAccountHealth, AgySignInView, GeminiAccountHealth, GithubAppHealth, GithubTokenHealth, ProjectLimitAccount, ProjectLimitRow, VaultChange, VaultEntryMeta, VaultKind, VaultLending, VaultRole, VaultShare, VaultView, VaultClaudeState } from '../../../shared/types';
import { vaultScopeOf, type VaultScope } from '../../../shared/vaultScope';
import { ApiError, vaultApi } from '../api';
import { toast, toastError, useStore } from '../store';


/** w8986: a vault role in a person's words (the walk read "workers, standing" as jargon). */
/** w8986: the vault key's state as a person reads it ("Key loaded" said nothing to one). */
const KEY_WORDS: Record<string, string> = {
  loaded: 'Unlocked: the portal can hand out what is saved here',
  missing: 'Locked: the portal has no key to open the saved values',
  unreadable: 'Locked: the portal cannot read its key file',
  wrong: 'Locked: the key the portal has did not seal these values',
};

const ROLE_WORDS: Record<VaultRole, string> = { workers: 'worker runs', standing: "the portal's own agents", releases: 'release builds' };
/**
 * The token vault (docs/vault.md, w512), in the settings dialog: an owner's only (anyone else gets a 403 and sees nothing).
 * A value is typed into a password field, sent once and never shown back: the list shows each entry's fingerprint and
 * last four characters.
 */
/** w8937: whose vault the section shows: this page's project's ('page'), or the portal's (the master settings, 'hub'). */
const VaultWhere = createContext<'hub' | 'page'>('page');
const useVaultApi = () => {
  const where = useContext(VaultWhere);
  return useMemo(() => vaultApi(where), [where]);
};

export function VaultSettings({ where = 'page' }: { where?: 'hub' | 'page' }) {
  return (
    <VaultWhere.Provider value={where}>
      <VaultBody />
    </VaultWhere.Provider>
  );
}

function VaultBody() {
  const api = useVaultApi();
  const [view, setView] = useState<VaultView | null | undefined>(undefined);
  useEffect(() => {
    api
      .vault()
      .then(setView)
      .catch((e) => {
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setView(null);
        else toastError(e);
      });
  }, []);
  if (!view) return null;
  const act = async (p: Promise<VaultView>, done: string) => {
    try {
      setView(await p);
      toast(done);
      return true;
    } catch (e) {
      toastError(e);
      return false;
    }
  };
  const s = view.status;
  return (
    <div className="field vault" data-testid="vault">
      <span>Token vault</span>
      <div className="settings-intro">
      <p className="small dim">
        The keys the portal&apos;s work signs in with: Claude tokens, and the other tokens a computer is given. A saved value is never shown again.
      </p>
      <details className="small dim" data-testid="vault-how">
        <summary>How it works</summary>
        Each run takes a Claude token with room left on its plan, on the computers set to take it (docs/vault.md). On the portal&apos;s server, <span className="mono">sudo fffctl vault</span> does the same as this page.
      </details>
      </div>
      <p className={`small ${s.key === 'loaded' ? 'tone-green' : 'tone-amber'}`} data-testid="vault-key">
        {KEY_WORDS[s.key] ?? `Key ${s.key}`}
        {s.why ? `: ${s.why}` : ''}
      </p>
      {view.entries.length ? (
        <VaultGroups view={view} onChange={act} />
      ) : (
        <p className="small dim">No entries yet.</p>
      )}
      <AddEntry view={view} onChange={act} />
      <AccountSharing people={view.people} />
      <AgySignInPanel view={view} setView={setView} />
      <p className="small dim">
        Every Claude process runs on a token from the vault: the portal's orchestrators, the dispatcher and the orchestration worker, and every computer's runs{view.machines.length ? ` (${view.machines.map((m) => m.id).join(', ')})` : ''}.{' '}
        <small>A person with no usable token waits; nothing falls back to another credential.</small>
      </p>
      <p className="small dim" data-testid="vault-github-on">
        GitHub tokens from the vault on: {[...(view.githubPortal ? ['the portal\'s own reads'] : []), ...view.machines.filter((m) => m.githubFromVault).map((m) => m.id)].join(', ') || 'nowhere: calls use the computer\'s own gh login, which machines.githubVaultOnly refuses'}{' '}
        <small>(set_app_config machines.githubFromVault, per computer; its key "portal" for the portal's reads; docs/vault.md section 13)</small>
      </p>
      {view.github?.filter((h) => h.portal).map((h) => (
        <GithubHealth key={h.fingerprint} h={h} name="portal-login" />
      ))}
      <p className="small dim">
        Every GitHub token is checked against the required repositories and permissions (docs/vault.md 13.2) every 6 hours.{' '}
        <button
          className="btn btn-ghost btn-sm"
          data-testid="vault-github-recheck"
          onClick={async () => {
            try {
              const r = await api.githubRecheck();
              setView(await api.vault());
              toast(r.ran ? 'GitHub tokens checked again' : 'Checked less than 30 seconds ago; try again shortly');
            } catch (e) {
              toastError(e);
            }
          }}
        >
          Re-check now
        </button>
      </p>
      <MachineCredentials view={view} onChange={act} />
    </div>
  );
}

/** Resolves false when the server refused (its reason is toasted): a form then stays open with what was entered. */
type Act = (p: Promise<VaultView>, done: string) => Promise<boolean>;
const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * w9742: group vault entries into "People: <Name>" sections (personal entries stored under `/etc/fff-vm/secrets/people/<id>/`)
 * and a "Global" section (shared & build accounts under `vault-extra/`, plus VM-only GitHub Apps).
 */
function VaultGroups({ view, onChange }: { view: VaultView; onChange: Act }) {
  const personName = (id: string) => view.people.find((p) => p.userId.toLowerCase() === id.toLowerCase())?.displayName ?? id;
  const byPerson = new Map<string, { id: string; label: string; entries: VaultEntryMeta[] }>();
  const globalEntries: VaultEntryMeta[] = [];
  for (const e of view.entries) {
    const info = vaultScopeOf(e);
    const scope = e.scope ?? info.scope;
    if (scope === 'personal' && info.person) {
      const key = info.person.toLowerCase();
      let g = byPerson.get(key);
      if (!g) {
        g = { id: info.person, label: personName(info.person), entries: [] };
        byPerson.set(key, g);
      }
      g.entries.push(e);
    } else {
      globalEntries.push(e);
    }
  }
  const peopleGroups = [...byPerson.values()].sort((a, b) => a.label.localeCompare(b.label));
  const renderRow = (e: VaultEntryMeta) => (
    <VaultRow
      key={e.id}
      e={e}
      claude={view.claude?.find((c) => c.fingerprint === e.fingerprint)}
      people={view.people}
      github={view.github?.find((g) => g.fingerprint === e.fingerprint)}
      app={view.githubApps?.find((g) => g.name === e.name)}
      gemini={view.gemini?.find((g) => g.fingerprint === e.fingerprint)}
      agy={view.antigravity?.find((g) => g.name === e.name)}
      onChange={onChange}
    />
  );
  return (
    <div className="vault-groups" data-testid="vault-groups">
      {peopleGroups.map((g) => (
        <section key={g.id} className="vault-group" data-testid={`vault-group-person-${g.id.toLowerCase()}`}>
          <div className="vault-group-head">
            <span className="vault-group-title">People: {g.label}</span>
            <span className="small dim mono">people/{g.id}/</span>
            <span className="small dim">
              {g.entries.length} {g.entries.length === 1 ? 'entry' : 'entries'}
            </span>
          </div>
          <ul className="vault-list">{g.entries.map(renderRow)}</ul>
        </section>
      ))}
      {globalEntries.length > 0 && (
        <section className="vault-group" data-testid="vault-group-global">
          <div className="vault-group-head">
            <span className="vault-group-title">Global</span>
            <span className="small dim">Shared &amp; build accounts · vault-extra/</span>
            <span className="small dim">
              {globalEntries.length} {globalEntries.length === 1 ? 'entry' : 'entries'}
            </span>
          </div>
          <ul className="vault-list">{globalEntries.map(renderRow)}</ul>
        </section>
      )}
    </div>
  );
}

function VaultRow({ e, claude, people, github, app, gemini, agy, onChange }: { e: VaultEntryMeta; claude?: VaultClaudeState; people: VaultView['people']; github?: GithubTokenHealth; app?: GithubAppHealth; gemini?: GeminiAccountHealth; agy?: AgyAccountHealth; onChange: Act }) {
  const api = useVaultApi();
  const [rotating, setRotating] = useState(false);
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(false);
  const [share, setShare] = useState<VaultShare>(e.share);
  const [machines, setMachines] = useState(e.machines.join(', '));
  const [roles, setRoles] = useState(e.roles.join(', '));
  const [email, setEmail] = useState(e.email ?? '');
  const [appId, setAppId] = useState(e.appId ?? '');
  const [appOwners, setAppOwners] = useState((e.appOwners ?? []).join(', '));
  const [uninstallOthers, setUninstallOthers] = useState(!!e.uninstallOthers);
  const [sure, setSure] = useState(false);
  useEffect(() => {
    setShare(e.share);
  }, [e.share]);
  const owner = people.find((p) => p.userId.toLowerCase() === e.owner?.toLowerCase())?.displayName ?? e.owner;
  const scopeInfo = vaultScopeOf(e);
  const scope: VaultScope = e.scope ?? scopeInfo.scope;
  const hostPath = e.hostPath ?? scopeInfo.hostPath;
  const hostTip = hostPath === 'vm-only' ? 'Global GitHub App (stored in the portal VM only)' : `FFBox host path: /etc/fff-vm/secrets/${hostPath}`;
  return (
    <li className={`vault-row${e.disabled ? ' dim' : ''}`} data-testid={`vault-${e.name}`}>
      <div className="vault-row-head">
        <b>{e.name}</b>
        <span className={`vault-scope vault-scope-${scope}`} data-testid={`vault-scope-${e.name}`} title={hostTip}>
          {scope === 'personal' ? `Personal · ${owner}` : 'Global'}
        </span>
        <span className="dim">{e.kind === 'env' ? e.env : e.kind}</span> <span className="mono">…{e.last4}</span>{' '}
        <span className="mono dim" title="the first 12 hex characters of its SHA-256">
          {e.fingerprint}
        </span>
        {e.kind === 'antigravity' && e.email && (
          <>
            {' '}
            <span className="small dim">{e.email}</span>
          </>
        )}
        {e.kind === 'claude' && (
          <>
            {' '}
            <span className="small dim" data-testid={`vault-email-${e.name}`} title="the Claude account email a person recorded for this token; the token itself does not tell">
              {e.email ?? 'email not recorded'}
            </span>
          </>
        )}
      </div>
      <div className="small dim">
        {e.fromHub ? `everyone in this project${owner ? ` (${owner}'s)` : ''}` : e.share === 'owner' ? `${owner}'s own work only` : `any run${owner ? ` (${owner}'s)` : ''}`} · for {e.roles.map((r) => ROLE_WORDS[r] ?? r).join(' and ')} · on {e.machines.includes('*') ? 'every computer' : e.machines.join(', ')}
        {e.disabled ? ' · disabled' : ''} · {e.rotatedAt ? `rotated ${e.rotatedAt.slice(0, 10)}` : `added ${e.createdAt.slice(0, 10)}`}
      </div>
      {e.kind === 'claude' && claude && (
        <div className={`small ${claude.refused ? 'tone-red' : 'dim'}`} data-testid={`vault-state-${e.name}`} title={claude.label}>
          {claude.refused ? `Claude refuses this token (since ${claude.refused.at.slice(0, 16).replace('T', ' ')}Z): ${claude.refused.why}. No job starts on it until an owner clears the mark (Refresh usage) or the token is rotated.` : claude.text}
        </div>
      )}
      {e.kind === 'github' && <GithubHealth h={github} name={e.name} />}
      {e.kind === 'gemini' && <GeminiHealth h={gemini} />}
      {e.kind === 'antigravity' && <AgyHealth h={agy} onChange={onChange} />}
      {e.kind === 'github-app' && <GithubAppLine h={app} e={e} />}
      {rotating && (
        <div className="field-row">
          {e.kind === 'github-app' && <PemFile onText={setValue} />}
          <input className="input" type="password" autoComplete="off" aria-label="new value" placeholder={e.kind === 'github-app' ? "or paste the new .pem file's whole text" : 'the new value'} value={value} onChange={(x) => setValue(x.target.value)} />
          <button
            className="btn btn-primary"
            disabled={!value.trim()}
            onClick={async () => {
              if (!(await onChange(api.vaultRotate(e.name, value.trim()), `rotated ${e.name}`))) return;
              setValue('');
              setRotating(false);
            }}
          >
            Save
          </button>
        </div>
      )}
      {editing && (
        <div className="field-row">
          <select className="input" aria-label="share" value={share} onChange={(x) => setShare(x.target.value as VaultShare)}>
            <option value="owner" disabled={!e.owner}>the owner&apos;s own work only</option>
            <option value="anyone">any run (portal pool)</option>
          </select>
          <input className="input" aria-label="computers" placeholder="computers: m3, m5 or *" value={machines} onChange={(x) => setMachines(x.target.value)} />
          <input className="input" aria-label="roles" placeholder="roles: workers, standing" value={roles} onChange={(x) => setRoles(x.target.value)} />
          {(e.kind === 'claude' || e.kind === 'gemini') && <input className="input" type="email" aria-label="account email" placeholder={e.kind === 'gemini' ? 'Google account email (optional)' : 'Claude account email (optional)'} value={email} onChange={(x) => setEmail(x.target.value)} />}
          {e.kind === 'github-app' && (
            <>
              <input className="input" aria-label="app id" placeholder="App ID" value={appId} onChange={(x) => setAppId(x.target.value)} />
              <input className="input" aria-label="app owners" placeholder="accounts whose installations are used: Gherik1" value={appOwners} onChange={(x) => setAppOwners(x.target.value)} />
              <UninstallOthers checked={uninstallOthers} onChange={setUninstallOthers} />
            </>
          )}
          <button
            className="btn btn-primary"
            onClick={async () => {
              const app = e.kind === 'github-app' ? { appId: appId.trim(), appOwners: list(appOwners), uninstallOthers } : {};
              if (!(await onChange(api.vaultUpdate(e.name, { share, machines: list(machines), roles: list(roles) as VaultRole[], ...(e.kind === 'claude' || e.kind === 'gemini' ? { email: email.trim() } : {}), ...app }), `changed ${e.name}`))) return;
              setEditing(false);
            }}
          >
            Save
          </button>
        </div>
      )}
      {e.fromHub ? (
        <div className="small dim" data-testid={`vault-lent-${e.name}`}>
          Lent by the main portal{e.fromHub.adopted ? ' (it took over the copy this project had)' : ''}: rotate, change or remove it on the main portal's Vault page, where its owner also chooses the projects it goes to.
        </div>
      ) : (
      <div className="vault-actions">
        <button className="btn btn-ghost btn-sm" onClick={() => setRotating((r) => !r)}>
          Rotate
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => setEditing((r) => !r)}>
          Grant
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => void onChange(api.vaultUpdate(e.name, { disabled: !e.disabled }), `${e.disabled ? 'enabled' : 'disabled'} ${e.name}`)}>
          {e.disabled ? 'Enable' : 'Disable'}
        </button>
        {/* w8986: the one action that cannot be undone is set apart and red, not one more grey word beside Rotate. */}
        <button className="btn btn-sm btn-danger-quiet vault-remove" data-testid={`vault-remove-${e.name}`} onClick={() => (sure ? void onChange(api.vaultRemove(e.name), `removed ${e.name}`) : setSure(true))}>
          {sure ? 'Really remove? It cannot be undone' : 'Remove'}
        </button>
      </div>
      )}
    </li>
  );
}

/** w11813: the two panels below, for the signed-in person's own accounts or, for the admin, another person's. */
function AccountSharing({ people }: { people: VaultView['people'] }) {
  const admin = useStore((s) => !!s.tabsAdmin);
  const me = useStore((s) => s.me?.username);
  const where = useContext(VaultWhere);
  const [person, setPerson] = useState('');
  const who = person ? (people.find((p) => p.userId === person)?.displayName ?? person) : undefined;
  return (
    <>
      {admin && where === 'hub' && (
        <label className="small" data-testid="vault-whose">
          Whose accounts the projects may use{' '}
          <select className="input" value={person} onChange={(ev) => setPerson(ev.target.value)}>
            <option value="">Mine</option>
            {people.filter((p) => p.userId !== me).map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.displayName}
              </option>
            ))}
          </select>
        </label>
      )}
      {who && <p className="small dim">What you change here is {who}'s. They are told in their chat, and can change it again.</p>}
      <ClaudeLendingPanel key={`lend ${person}`} person={person || undefined} who={who} />
      <ProjectLimitsPanel key={`limit ${person}`} person={person || undefined} who={who} />
    </>
  );
}

/** w11813: "switched on by lothsahn, 28/12/2026, 20:14". */
const changedBy = (what: string, c: VaultChange) => `${what} by ${c.name ?? c.by}, ${new Date(c.at).toLocaleString()}`;

/**
 * w8926 (docs/vault.md §17): on the main portal, every project with a cell, each with a switch for the signed-in person's own
 * Claude and Google sign-ins: on by default (w10805), and off for any project, one they do not own included (w10948). Off
 * takes them back. Shows nothing on a project's own page.
 */
function ClaudeLendingPanel({ person, who }: { person?: string; who?: string }) {
  const api = useVaultApi();
  const [list, setList] = useState<VaultLending[] | undefined>(undefined);
  useEffect(() => {
    api
      .vaultLending(person)
      .then((r) => setList(r.projects))
      .catch(() => setList([]));
  }, []);
  if (!list?.length) return null;
  const whose = who ? `${who}'s` : 'Your';
  const set = async (p: VaultLending, on: boolean | null) => {
    try {
      setList((await api.vaultLend(p.project, on, person)).projects);
      toast(on === null ? `${p.name}: back to the default` : on ? `${whose} sign-ins now go to ${p.name}` : `${whose} sign-ins no longer go to ${p.name}`);
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="vault-add" data-testid="vault-lending">
      <span className="small">{whose} Claude and Google sign-ins in the projects</span>
      <p className="small dim">{whose} Claude entries and Antigravity (Google) sign-ins go to every project by default, kept in step from here. In a project, everyone there can use them. {who ? `One for ${who}'s own work goes only to projects they are in.` : 'One for your own work goes only to projects you are in.'} Switch a project off to leave it out: it loses them within seconds.</p>
      <ul className="vault-list">
        {list.map((p) => (
          <li key={p.project} className="vault-row" data-testid={`vault-lending-${p.project}`}>
            <label className="small">
              <input type="checkbox" checked={p.on} onChange={(ev) => void set(p, ev.target.checked)} /> {p.name}
            </label>{' '}
            <span className="small dim">
              {p.on ? (p.entries.length ? p.entries.join(', ') : 'none of these sign-ins goes there: their grants, or the project\'s own limit, leave it out') : 'not lent'}
              {p.chosen ? '' : ' (the default)'}
              {p.changed ? `, ${changedBy(p.chosen ? (p.on ? 'switched on' : 'switched off') : 'set back', p.changed)}` : ''}
            </span>
            {p.chosen && (
              <>
                {' '}
                <button className="btn btn-ghost btn-sm" onClick={() => void set(p, null)}>
                  Default
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * w11810 (docs/vault.md §18): on the main portal, what each project may use of each of the signed-in person's own accounts, what
 * it used of the account's week, and whether it is held. Shows nothing on a project's own page, or with no account of theirs.
 */
function ProjectLimitsPanel({ person, who }: { person?: string; who?: string }) {
  const api = useVaultApi();
  const [list, setList] = useState<ProjectLimitAccount[] | undefined>(undefined);
  useEffect(() => {
    api
      .projectLimits(person)
      .then((r) => setList(r.accounts))
      .catch(() => setList([]));
  }, [api, person]);
  if (!list?.length) return null;
  const set = async (account: string, p: ProjectLimitRow, percent: number | null) => {
    try {
      setList((await api.setProjectLimit(account, p.project, percent, person)).accounts);
      toast(percent === null ? `${p.name}: no limit on ${account}` : `${p.name} may use ${percent}% of ${account}'s week`);
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="vault-add" data-testid="vault-limits">
      <span className="small">What each project may use of {who ? `${who}'s` : 'your'} accounts</span>
      <p className="small dim">
        A limit is a share of the account's whole week. A project that reaches it moves to the next account its people's pool setting allows, or waits if there is none, until the account's weekly reset. Other projects go on. Empty means no limit.
      </p>
      {list.map((a) => (
        <div key={a.name} data-testid={`vault-limits-${a.name}`}>
          <p className="small">
            <strong>{a.name}</strong>{' '}
            <span className="dim">
              {a.weekly === undefined ? 'how full its week is has not been read' : `${a.weekly}% of its week used by everyone`}
              {a.resetsAt ? `, resets ${new Date(a.resetsAt).toLocaleString()}` : ''}
            </span>
          </p>
          <ul className="vault-list">
            {a.projects.map((p) => (
              <ProjectLimitItem key={`${p.project}:${p.percent ?? ''}`} account={a.name} row={p} onSet={(n) => void set(a.name, p, n)} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function ProjectLimitItem({ account, row: p, onSet }: { account: string; row: ProjectLimitRow; onSet: (percent: number | null) => void }) {
  const [text, setText] = useState(p.percent === undefined ? '' : String(p.percent));
  const n = Number(text);
  const ok = text.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 100;
  return (
    <li className="vault-row" data-testid={`vault-limit-${account}-${p.project}`}>
      <form
        className="vault-limit"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (ok) onSet(n);
        }}
      >
        <span className="small">{p.name}</span>
        <span className="small dim">{p.used === undefined ? 'use not known' : `used ${p.used}%`}</span>
        <label className="small">
          Limit <input type="number" min={1} max={100} step={1} value={text} placeholder="none" aria-label={`Limit for ${p.name} on ${account}, percent of the week`} onChange={(ev) => setText(ev.target.value)} /> %
        </label>
        <button className="btn btn-ghost btn-sm" type="submit" disabled={!ok || n === p.percent}>
          Set
        </button>
        {p.percent !== undefined && (
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => onSet(null)}>
            Clear
          </button>
        )}
      </form>
      {p.held && <p className="small vault-limit-held">{p.line}</p>}
      {p.note && <p className="small dim">{p.note}</p>}
      {p.changed && <p className="small dim">{changedBy(p.percent === undefined ? 'cleared' : 'set', p.changed)}</p>}
    </li>
  );
}

function AddEntry({ view, onChange }: { view: VaultView; onChange: Act }) {
  const api = useVaultApi();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<VaultKind>('claude');
  const [env, setEnv] = useState('');
  const [owner, setOwner] = useState('');
  const [share, setShare] = useState<VaultShare>('anyone');
  const [shareTouched, setShareTouched] = useState(false);
  const [roles, setRoles] = useState('workers, standing');
  const [machines, setMachines] = useState('*');
  const [email, setEmail] = useState('');
  const [appId, setAppId] = useState('');
  const [appOwners, setAppOwners] = useState('');
  const [uninstallOthers, setUninstallOthers] = useState(false);
  const [value, setValue] = useState('');
  const preview = vaultScopeOf({
    name: name.trim() || 'entry',
    kind,
    owner: owner || undefined,
    share,
    roles: list(roles) as VaultRole[],
  });
  const chooseScope = (next: VaultScope) => {
    setShareTouched(true);
    if (next === 'global') {
      setShare('anyone');
      if (kind === 'claude') setOwner('');
    } else {
      setShare('owner');
      if (!owner && view.people.length) setOwner(view.people[0].userId);
    }
  };
  if (!open)
    return (
      <button className="btn btn-outline btn-sm" onClick={() => setOpen(true)}>
        Add a token or GitHub App
      </button>
    );
  return (
    <div className="vault-add">
      <div className="field-row">
        <input className="input" aria-label="name" placeholder="name, e.g. ben-max" value={name} onChange={(x) => setName(x.target.value)} />
        <select
          className="input"
          aria-label="kind"
          value={kind}
          onChange={(x) => {
            const next = x.target.value as VaultKind;
            setKind(next);
            if (next === 'github-app') setShare('anyone');
            else if (!shareTouched) setShare(next === 'claude' || next === 'antigravity' ? 'anyone' : 'owner');
          }}
        >
          {view.kinds.filter((k) => k !== 'antigravity').map((k) => (
            <option key={k} value={k}>
              {k === 'claude' ? 'Claude token (setup-token)' : k === 'github' ? 'GitHub token' : k === 'github-app' ? 'GitHub App (private key)' : k === 'gemini' ? 'Gemini API key (Google account)' : 'another secret (env)'}
            </option>
          ))}
        </select>
        {kind === 'env' && <input className="input" aria-label="variable" placeholder="FFDISCORD_APP_TOKEN" value={env} onChange={(x) => setEnv(x.target.value)} />}
      </div>
      <div className="field-row">
        <select
          className="input"
          aria-label="scope"
          data-testid="vault-add-scope"
          value={preview.scope}
          disabled={kind === 'github-app'}
          onChange={(x) => chooseScope(x.target.value as VaultScope)}
        >
          <option value="personal">Personal (under people/)</option>
          <option value="global">Global (shared / build)</option>
        </select>
        <select className="input" aria-label="owner" value={owner} onChange={(x) => setOwner(x.target.value)}>
          <option value="">no owner</option>
          {view.people.map((p) => (
            <option key={p.userId} value={p.userId}>
              {p.displayName}
            </option>
          ))}
        </select>
        <select
          className="input"
          aria-label="share"
          value={share}
          onChange={(x) => {
            setShare(x.target.value as VaultShare);
            setShareTouched(true);
          }}
        >
          <option value="anyone">any run (portal pool)</option>
          <option value="owner">the owner&apos;s own work only (personal)</option>
        </select>
      </div>
      <div className="small dim" data-testid="vault-add-scope-hint">
        {preview.scope === 'personal'
          ? `Personal (${view.people.find((p) => p.userId === preview.person)?.displayName ?? preview.person}) · stored on FFBox under ${preview.hostPath}`
          : preview.hostPath === 'vm-only'
            ? 'Global · stored in the portal VM only'
            : `Global · stored on FFBox under ${preview.hostPath}`}
      </div>
      <div className="field-row">
        <input className="input" aria-label="roles" placeholder="roles: workers, standing" value={roles} onChange={(x) => setRoles(x.target.value)} />
        <input className="input" aria-label="computers" placeholder="computers: m3, m5 or *" value={machines} onChange={(x) => setMachines(x.target.value)} />
      </div>
      {kind === 'github-app' && (
        <div className="field-row">
          <input className="input" aria-label="app id" placeholder="App ID (General settings of the app)" value={appId} onChange={(x) => setAppId(x.target.value)} />
          <input className="input" aria-label="app owners" placeholder="accounts whose installations are used: Gherik1" value={appOwners} onChange={(x) => setAppOwners(x.target.value)} />
          <UninstallOthers checked={uninstallOthers} onChange={setUninstallOthers} />
        </div>
      )}
      {(kind === 'claude' || kind === 'gemini') && (
        <div className="field-row">
          <input className="input" type="email" aria-label="account email" placeholder={kind === 'gemini' ? "the Google account's email (optional)" : "the Claude account's email (optional; shown on the accounts list)"} value={email} onChange={(x) => setEmail(x.target.value)} />
        </div>
      )}
      <div className="field-row">
        {kind === 'github-app' && <PemFile onText={setValue} />}
        <input className="input" type="password" autoComplete="off" aria-label="value" placeholder={kind === 'github-app' ? "or paste the .pem file's whole text (never shown again)" : 'the token (never shown again)'} value={value} onChange={(x) => setValue(x.target.value)} />
        <button
          className="btn btn-primary"
          disabled={!name.trim() || !value.trim()}
          onClick={async () => {
            const ok = await onChange(
              api.vaultAdd({ name: name.trim(), kind, env: env.trim() || undefined, owner: owner || undefined, email: kind === 'claude' || kind === 'gemini' ? email.trim() || undefined : undefined, share, roles: list(roles) as VaultRole[], machines: list(machines), value: value.trim(), ...(kind === 'github-app' ? { appId: appId.trim(), appOwners: list(appOwners), ...(uninstallOthers ? { uninstallOthers } : {}) } : {}) }),
              `added ${name.trim()}`,
            );
            if (!ok) return;
            setValue('');
            setEmail('');
            setOpen(false);
          }}
        >
          Add
        </button>
      </div>
    </div>
  );
}

function MachineCredentials({ view, onChange }: { view: VaultView; onChange: Act }) {
  const api = useVaultApi();
  const [sure, setSure] = useState('');
  if (!view.enrolled.length) return null;
  return (
    <div className="small">
      <span className="dim">Computer credentials (revoke cuts a computer off now; a new one: </span>
      <span className="mono">fffctl machine-credential issue</span>
      <span className="dim">):</span>{' '}
      {view.enrolled.map((id) => (
        <button key={id} className="btn btn-ghost btn-sm danger-hover" onClick={() => (sure === id ? void onChange(api.revokeMachineCredential(id), `revoked ${id}`) : setSure(id))}>
          {sure === id ? `Really revoke ${id}?` : `${id} ✕`}
        </button>
      ))}
    </div>
  );
}

const minute = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')}Z`;

/**
 * A GitHub token's health (w868, server/githubTokens.ts): the account it acts as, its expiry, the reads it lacks per
 * repository (write permissions cannot be read without writing), its last use and its last error.
 */
/**
 * A GitHub App's .pem file, read in the browser into the value it sends (w1519): nobody copies the key into the VM or runs
 * a command. The key is never shown, only the file's name.
 */
function PemFile({ onText }: { onText: (text: string) => void }) {
  const [file, setFile] = useState('');
  return (
    <label className="btn btn-outline btn-sm" title="the .pem file the app's Generate a private key downloaded">
      {file ? `${file} loaded` : 'Choose the .pem file'}
      <input
        type="file"
        accept=".pem"
        hidden
        aria-label="pem file"
        onChange={async (x) => {
          const f = x.target.files?.[0];
          x.target.value = '';
          if (!f) return;
          if (f.size > 16 * 1024) return toastError(new Error(`${f.name} is ${f.size} bytes: a GitHub App key is about 1.7 KB`));
          onText(await f.text());
          setFile(f.name);
        }}
      />
    </label>
  );
}

/** Off by default: an installation off the allowlist is only ignored (docs/github-apps.md, the allowlist). */
function UninstallOthers({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="check small" title="a typo in the accounts would uninstall the app from the right one too">
      <input type="checkbox" aria-label="uninstall others" checked={checked} onChange={(x) => onChange(x.target.checked)} />
      <span>uninstall it from other accounts</span>
    </label>
  );
}

/** A GitHub App's health (w1519, docs/github-apps.md): its key, each allowed installation, the ignored ones. Never a value. */
function GithubAppLine({ h, e }: { h?: GithubAppHealth; e: VaultEntryMeta }) {
  const head = `App ID ${e.appId ?? '?'}; installations of ${(e.appOwners ?? []).join(', ')}${e.uninstallOthers ? ' (uninstalls the others)' : ''}`;
  if (!h?.checkedAt) return <div className="small dim" data-testid={`vault-github-app-${e.name}`}>{head}; not read yet</div>;
  const lacking = h.problems ?? [];
  const allowed = (h.installations ?? []).filter((i) => i.allowed);
  const ignored = (h.installations ?? []).filter((i) => !i.allowed);
  return (
    <div className={`small ${lacking.length ? 'tone-amber' : 'dim'}`} data-testid={`vault-github-app-${e.name}`}>
      {head}
      {h.bad ? `; NOT USED: ${h.bad}` : `; key valid${h.slug ? ` (${h.slug})` : ''}`}
      {allowed.map((i) => `; ${i.account}: ${i.selection === 'all' ? 'every repository' : (i.repos ?? []).join(', ') || 'no repository'}${i.tokenExpiresAt ? `, token until ${minute(i.tokenExpiresAt)}` : ''}`).join('')}
      {ignored.length ? `; ignored (not on the allowlist): ${ignored.map((i) => `${i.account}${i.uninstalledAt ? ' (uninstalled)' : ''}`).join(', ')}` : ''}
      {lacking.length ? `; lacks: ${lacking.join('; ')}` : ''}; read {minute(h.checkedAt)}
      {h.lastUse ? `; last used ${minute(h.lastUse.at)} (${h.lastUse.what})` : ''}
      {h.lastError ? `; last error ${minute(h.lastError.at)}: ${h.lastError.what}` : ''}
    </div>
  );
}

function GithubHealth({ h, name }: { h?: GithubTokenHealth; name: string }) {
  if (!h?.checkedAt) return <div className="small dim" data-testid={`vault-github-${name}`}>GitHub: not probed yet{h?.lastUse ? `; last used ${minute(h.lastUse.at)} (${h.lastUse.what})` : ''}</div>;
  const days = h.expiresAt ? Math.floor((Date.parse(h.expiresAt) - Date.now()) / 86_400_000) : undefined;
  const lacking = h.problems ?? [];
  return (
    <div className={`small ${lacking.length ? 'tone-amber' : 'dim'}`} data-testid={`vault-github-${name}`}>
      GitHub {h.login ? `account ${h.login}` : 'account unknown'}
      {days === undefined ? (h.bad ? '' : '; no expiry given') : `; expires ${h.expiresAt!.slice(0, 10)} (${days} days)`}
      {lacking.length ? `; lacks: ${lacking.join('; ')}` : h.repos ? `; has every required read on ${h.repos.length} repositories` : ''}
      ; probed {minute(h.checkedAt)}
      {h.portal ? '' : h.lastUse ? `; last used ${minute(h.lastUse.at)} (${h.lastUse.what})` : '; not used since the portal started'}
      {h.lastError ? `; last error ${minute(h.lastError.at)}: ${h.lastError.what}` : ''}
    </div>
  );
}

/** A Gemini credential's last check (w8013, server/geminiAccounts.ts): the model that answered, or why not. Never a value. */
function GeminiHealth({ h }: { h?: GeminiAccountHealth }) {
  if (!h?.checkedAt) return <div className="small dim">Gemini: not checked yet. No run uses it yet.</div>;
  if (!h.ok) return <div className="small">Gemini check failed ({h.checkedAt}): {h.error}{h.quota?.length ? `; quota hit: ${h.quota.join(', ')}` : ''}</div>;
  return (
    <div className="small dim">
      Gemini: {h.answeredBy} answered ({h.checkedAt}){h.serviceTier ? `, tier ${h.serviceTier}` : ''}; {h.models ?? 0} models visible. Google shows no remaining quota for a key. No run uses it yet.
    </div>
  );
}

/**
 * Sign a Google account in to the Antigravity CLI on the portal (w8013, server/agyAccounts.ts): the portal runs agy's sign-in,
 * the person opens Google's link, signs in, and pastes the code Google shows here. agy's files go straight into the vault.
 */
function AgySignInPanel({
  view,
  setView,
}: {
  view: VaultView;
  setView: (v: VaultView) => void;
}) {
  const api = useVaultApi();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("agy-");
  const [owner, setOwner] = useState("");
  const [share, setShare] = useState<VaultShare>("anyone");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [cur, setCur] = useState<AgySignInView | undefined>(view.agySignIn);
  const live =
    cur &&
    (cur.state === "link" ||
      cur.state === "starting" ||
      cur.state === "finishing")
      ? cur
      : undefined;
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  if (!open && !live)
    return (
      <button
        className="btn btn-outline btn-sm"
        data-testid="agy-signin-open"
        onClick={() => setOpen(true)}
      >
        Sign in a Google account (Antigravity CLI)
      </button>
    );
  return (
    <div className="vault-add" data-testid="agy-signin">
      <p className="small dim">
        Signs a Google account in to Google&apos;s Antigravity CLI on the
        portal, so it runs on that account&apos;s Google AI plan the way Claude
        Code runs on a Claude subscription.
      </p>
      {!live ? (
        <div className="field-row">
          <input
            className="input"
            aria-label="name"
            placeholder="name, e.g. vault-ben-gemini-1"
            value={name}
            onChange={(x) => setName(x.target.value)}
          />
          <select
            className="input"
            aria-label="owner"
            value={owner}
            onChange={(x) => setOwner(x.target.value)}
          >
            <option value="">owner…</option>
            {view.people.map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.displayName}
              </option>
            ))}
          </select>
          <select
            className="input"
            aria-label="share"
            value={share}
            onChange={(x) => setShare(x.target.value as VaultShare)}
          >
            <option value="anyone">any run (portal pool)</option>
            <option value="owner">the owner&apos;s own work only (personal)</option>
          </select>
          <button
            className="btn btn-sm"
            disabled={busy || !name.trim() || (share === "owner" && !owner)}
            onClick={() =>
              run(async () => {
                const r = await api.agySignInStart(name.trim(), owner || undefined, share);
                setCur(r.signIn);
                if (r.signIn.state === "failed")
                  toastError(
                    new Error(r.signIn.error ?? "the sign-in did not start"),
                  );
              })
            }
          >
            {busy ? "Starting…" : "Get the Google sign-in link"}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setOpen(false)}
          >
            Cancel
          </button>
        </div>
      ) : (
        <>
          <p className="small">
            1.{" "}
            <a
              href={live.url}
              target="_blank"
              rel="noreferrer"
              data-testid="agy-signin-link"
            >
              Open Google&apos;s sign-in
            </a>{" "}
            and sign in as {live.owner ?? "the account's owner"}. 2. Copy the
            code the page shows and paste it here:
          </p>
          <div className="field-row">
            <input
              className="input mono"
              aria-label="code"
              autoComplete="off"
              placeholder="the code Google shows"
              value={code}
              onChange={(x) => setCode(x.target.value)}
            />
            <button
              className="btn btn-sm"
              disabled={busy || !code.trim()}
              onClick={() =>
                run(async () => {
                  const r = await api.agySignInCode(live.id, code.trim());
                  setCode("");
                  setCur(r.signIn);
                  setView(r.vault);
                  if (r.signIn.state === "done") {
                    toast(
                      r.health?.ok
                        ? `${r.signIn.name} signed in${r.health.model ? `; ${r.health.model} answered` : ""}`
                        : `${r.signIn.name} signed in; its check: ${r.health?.error ?? "pending"}`,
                      r.health?.ok ? "info" : "warn",
                    );
                    setOpen(false);
                  } else
                    toastError(
                      new Error(r.signIn.error ?? "the sign-in did not finish"),
                    );
                })
              }
            >
              {busy ? "Signing in…" : "Finish sign-in"}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setView(await api.agySignInCancel());
                  setCur(undefined);
                  setOpen(false);
                })
              }
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** An Antigravity CLI sign-in's last check (w8013): what `agy usage` shows, and the model that answered at sign-in. */
function AgyHealth({ h, onChange }: { h?: AgyAccountHealth; onChange: Act }) {
  const api = useVaultApi();
  if (!h?.checkedAt)
    return (
      <div className="small dim">
        Antigravity CLI: not checked yet.
      </div>
    );
  if (!h.ok)
    return (
      <div className="small tone-amber">
        Antigravity CLI check failed ({new Date(h.checkedAt).toISOString()}):{" "}
        {h.error}
      </div>
    );
  return (
    <div className="small dim">
      Antigravity CLI: checked {new Date(h.checkedAt).toISOString()}
      {h.model || h.reply
        ? `; ${h.model ?? "the default model"} answered "${h.reply ?? ""}"`
        : ""}
      .
      {h.usage?.length ? (
        <pre className="mono small">{h.usage.join("\n")}</pre>
      ) : null}
      <button
        className="btn btn-ghost btn-sm"
        onClick={() => void onChange(api.agyRecheck(), "checked again")}
      >
        Check now
      </button>
    </div>
  );
}
