/**
 * w11695 (docs/ops-worker.md, "A project cell's log and accounts"): which account each live agent of one project cell runs
 * on, for portal_logs' `cell_agents` source. The cell answers the hub's signed POST /internal/agent-accounts from its own
 * sessions, vault and marks; the hub checks the answer and writes the lines. A row carries an account's name, last four
 * characters and owner, never a token, a key or a fingerprint, and no title or text of an agent's.
 * Who may ask is decided at the hub, before the cell is asked (mayReadCells).
 */
import { NO_SUCH_CALL } from './cellIdentity.ts';
import { OPS_ID } from './opsWorker.ts';
import { HOST_LOGIN } from './usage.ts';
import { cardReviewMode } from '../shared/cardReview.ts';
import type { SessionInfo, UserRole } from '../shared/types.ts';

/** A row is about 300 bytes: thousands of agents pass the 64 KB an /internal answer may hold by default. */
export const CELL_AGENTS_CALL = { maxBytes: 4 * 1024 * 1024, deadlineMs: 20_000 };
const ROWS_MAX = 5_000;

/** Why any other session is refused. */
export const CELL_READ_REFUSED =
  "a project cell's log and accounts are read only by the ops worker and by the own orchestrator of an owner of the hub (w11695): one project's log is not another project's to read. Nothing was read.";

/**
 * Whether this session may read a project cell's log and accounts: at the hub, the ops worker, or the personal orchestrator
 * of a person who holds the portal grant (`roleOf` answers 'owner'). No session, a worker, a standing agent, the dispatcher,
 * another person's orchestrator and every session inside a cell: no.
 */
export function mayReadCells(
  info: Pick<SessionInfo, 'id' | 'kind' | 'orchestratorRole' | 'requestedBy'> | undefined,
  o: { cellMode: boolean; roleOf: (userId: string) => UserRole | undefined },
): boolean {
  if (!info || o.cellMode) return false;
  if (info.kind === 'ops') return info.id === OPS_ID;
  if (info.kind !== 'orchestrator' || info.orchestratorRole !== 'personal' || !info.requestedBy) return false;
  return o.roleOf(info.requestedBy.userId) === 'owner';
}

export type AccountState = 'ok' | 'refused' | 'used up' | 'unusable' | 'unknown';

export interface CellAgentRow {
  id: string;
  role: string;
  person?: string;
  /** The account's name with its last four characters, "host login", or what is known instead. */
  account: string;
  owner?: string;
  state: AccountState;
  why?: string;
  /** ISO: when a used-up account has room again. */
  until?: string;
}

export interface CellAgentsDeps {
  sessions: () => Iterable<Pick<SessionInfo, 'id' | 'kind' | 'orchestratorRole' | 'requestedBy' | 'account' | 'status'>>;
  /** The account key as the vault keys it now (a rotated entry keeps its account). */
  keyNow: () => (account: string) => string;
  entry: (key: string) => { name: string; last4: string; owner?: string } | undefined;
  refused: (key: string) => { why: string } | undefined;
  out: (key: string) => { why: string; until: number } | undefined;
  /** Why the pool gives a Claude account no work though neither mark is set (retired, held, over its cap, removed). */
  unusable: (key: string) => string | undefined;
  /** An Antigravity sign-in with no room, by its name. */
  agyOut: (name: string) => { out?: string; resetsAt?: string } | undefined;
}

const roleOfSession = (s: Pick<SessionInfo, 'kind' | 'orchestratorRole'>): string =>
  s.kind === 'orchestrator' ? (s.orchestratorRole === 'personal' ? 'personal orchestrator' : 'dispatcher') : s.kind;

/** The cell's side: one row per agent that is neither stopped nor failed. */
export function cellAgentRows(d: CellAgentsDeps): CellAgentRow[] {
  const now = d.keyNow();
  const known = new Map<string, Omit<CellAgentRow, 'id' | 'role' | 'person'>>();
  const accountOf = (raw: string | undefined): Omit<CellAgentRow, 'id' | 'role' | 'person'> => {
    if (!raw) return { account: 'none recorded (no process started yet)', state: 'unknown' };
    const key = now(raw.replace(/^account /, ''));
    let got = known.get(key);
    if (!got) known.set(key, (got = describe(key)));
    return got;
  };
  const describe = (key: string): Omit<CellAgentRow, 'id' | 'role' | 'person'> => {
    const e = d.entry(key);
    // An account the vault does not know is never quoted: its key says nothing a reader could use.
    const who = e
      ? { account: `${e.name} …${e.last4}`, ...(e.owner ? { owner: e.owner } : {}) }
      : { account: key === HOST_LOGIN ? 'host login' : `a ${key.startsWith('agy:') ? 'Google sign-in' : 'Claude account'} not in this project's vault under that value (replaced by a newer sign-in, removed, or no longer lent); it restarts on one its person may use at its next message` };
    const refused = d.refused(key);
    if (refused) return { ...who, state: 'refused', why: refused.why };
    const out = d.out(key);
    if (out) return { ...who, state: 'used up', why: out.why, until: new Date(out.until).toISOString() };
    if (e && key.startsWith('agy:')) {
      const q = d.agyOut(e.name);
      if (q?.out) return { ...who, state: 'used up', why: q.out, ...(q.resetsAt ? { until: q.resetsAt } : {}) };
      return { ...who, state: 'ok' };
    }
    const unusable = d.unusable(key);
    if (unusable) return { ...who, state: 'unusable', why: unusable };
    return { ...who, state: e || key === HOST_LOGIN ? 'ok' : 'unknown' };
  };
  const rows: CellAgentRow[] = [];
  for (const s of d.sessions()) {
    if (s.status === 'stopped' || s.status === 'error') continue;
    rows.push({ id: s.id, role: roleOfSession(s), ...(s.requestedBy ? { person: s.requestedBy.userId } : {}), ...accountOf(s.account) });
  }
  return rows.sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id));
}

const STATES: readonly string[] = ['ok', 'refused', 'used up', 'unusable', 'unknown'] satisfies AccountState[];
/** One line, printable, cut: a cell's answer never adds a line or a control character of its own. */
const text = (v: unknown, max: number): string | undefined =>
  // eslint-disable-next-line no-control-regex
  typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max) : undefined;

/** w11569: the cell's side of the first line: its card review mode, and whether this project set it or takes the default. */
export const cellCardReview = (setting: unknown): { mode: string; set: boolean } => ({ mode: cardReviewMode(setting), set: setting === cardReviewMode(setting) });

function cardReviewLine(v: unknown): string {
  const r = (v && typeof v === 'object' ? v : {}) as { mode?: unknown; set?: unknown };
  if (r.mode !== 'off' && r.mode !== 'log' && r.mode !== 'on') return 'card review: not given (this project runs code that does not send it yet)';
  return `card review: ${r.mode} (${r.set === true ? 'set in this project' : 'default'})`;
}

/** The hub's side: the cell's answer as lines, its card review mode first, or an error that says why there is none. */
export function cellAgentLines(project: string, r: { status: number; body: string }): string[] {
  let parsed: { agents?: unknown; cardReview?: unknown; error?: unknown } | null | undefined;
  try {
    parsed = JSON.parse(r.body) as typeof parsed;
  } catch {
    // Not the route's answer: said below with its status.
  }
  if (r.status === 404 && parsed?.error === NO_SUCH_CALL) throw new Error(`the cell of ${project} runs code from before w11695 and cannot list its agents' accounts yet; it can once it is updated.`);
  if (r.status !== 200 || !Array.isArray(parsed?.agents)) {
    throw new Error(`the cell of ${project} did not list its agents (${r.status || 'no connection'}: ${text(parsed?.error, 200) ?? text(r.body, 200) ?? 'an empty answer'}).`);
  }
  const rows = parsed.agents.slice(0, ROWS_MAX).map((raw: unknown) => {
    const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const state = typeof a.state === 'string' && STATES.includes(a.state) ? a.state : 'unknown';
    const why = text(a.why, 200);
    const until = text(a.until, 40);
    return [
      `agent ${text(a.id, 64) ?? '?'}`,
      `role: ${text(a.role, 40) ?? '?'}`,
      `person: ${text(a.person, 60) ?? 'none'}`,
      `account: ${text(a.account, 100) ?? '?'}`,
      `owner: ${text(a.owner, 60) ?? 'none'}`,
      `state: ${state}${why ? ` (${why})` : ''}${until ? ` until ${until}` : ''}`,
    ].join(' | ');
  });
  return [cardReviewLine(parsed.cardReview), ...rows];
}
