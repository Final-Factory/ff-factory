// w11736: the Account pool setting is one record, the main portal's, for every project (docs/vault.md section 4). A project
// cannot call the main portal, so a change made in one is an ask the main portal picks up with its poll of
// /internal/account-events (every 5 s), checks, settles, and answers with its preferences push. Nothing is stored in the project
// before that answer: a change that did not reach the main portal is an error at once, never a value that looks saved.
import { randomBytes } from 'node:crypto';

/** One change asked for in a project. `seen`: the main record's last change as this project knew it (PrefChange.at). */
export interface PoolAsk {
  id: string;
  person: string;
  pool: string;
  by: string;
  via: string;
  seen: string | null;
}

/** The main portal's answer: taken, or why not. */
export interface PoolAnswer {
  id: string;
  error?: string;
}

/** How long the page or tool waits: a poll (5 s), the check and the push back, with room for one missed poll. */
export const POOL_ASK_WAIT_MS = 20_000;
const MAX_ASKS = 20;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The well-formed asks of a project's answer; a malformed one is left out, so it never stops the account events beside it. */
export function checkPoolAsks(v: unknown): PoolAsk[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, MAX_ASKS).flatMap((a) =>
    isObj(a) &&
    typeof a.id === 'string' && /^[0-9a-f]{16}$/.test(a.id) &&
    typeof a.person === 'string' && USER_RE.test(a.person) &&
    typeof a.by === 'string' && USER_RE.test(a.by) &&
    typeof a.pool === 'string' && a.pool.length <= 100 &&
    typeof a.via === 'string' && /^\w{1,40}$/.test(a.via) && a.via !== 'hub' &&
    (a.seen === null || (typeof a.seen === 'string' && a.seen.length <= 40))
      ? [{ id: a.id, person: a.person, pool: a.pool, by: a.by, via: a.via, seen: a.seen as string | null }]
      : [],
  );
}

export function checkPoolAnswers(v: unknown): PoolAnswer[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_ASKS) return undefined;
  const out: PoolAnswer[] = [];
  for (const a of v) {
    if (!isObj(a) || typeof a.id !== 'string' || a.id.length > 40 || (a.error !== undefined && typeof a.error !== 'string')) return undefined;
    out.push({ id: a.id, ...(a.error !== undefined ? { error: (a.error as string).slice(0, 500) } : {}) });
  }
  return out;
}

/** A project's changes the main portal has not answered yet. In memory: a restart ends the page's or tool's call too. */
export class PoolAsks {
  private readonly open = new Map<string, { ask: PoolAsk; sent: boolean; done: (error?: string) => void }>();
  private readonly waitMs: number;

  constructor(waitMs = POOL_ASK_WAIT_MS) {
    this.waitMs = waitMs;
  }

  /** Resolves once the main portal took the change and its push applied it here; else rejects with what is known. */
  ask(a: Omit<PoolAsk, 'id'>): Promise<void> {
    if ([...this.open.values()].some((o) => o.ask.person.toLowerCase() === a.person.toLowerCase())) return Promise.reject(new Error(`a change of ${a.person}'s Account pool setting is still being saved on the main portal: wait for it, then try again`));
    if (this.open.size >= MAX_ASKS) return Promise.reject(new Error('too many changes wait for the main portal; nothing was changed'));
    const id = randomBytes(8).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Withdrawn: a later poll never carries it, so one reported as not sent is never applied afterwards.
        const sent = this.open.get(id)?.sent;
        this.open.delete(id);
        const s = Math.round(this.waitMs / 1000);
        reject(new Error(sent
          ? `the main portal, which keeps the Account pool setting for all projects, was asked but did not confirm within ${s} s. Nothing was changed here yet; if it took the change, it shows here once the main portal is reached again. Look at the setting before you try again`
          : `the main portal, which keeps the Account pool setting for all projects, cannot be reached now (no contact for ${s} s). Nothing was changed, here or there. Try again when it is back`));
      }, this.waitMs);
      this.open.set(id, {
        ask: { ...a, id },
        sent: false,
        done: (error) => {
          clearTimeout(timer);
          this.open.delete(id);
          if (error === undefined) resolve();
          else reject(new Error(error));
        },
      });
    });
  }

  /** What the main portal's poll carries: each open ask, again until it is answered (it settles one id once). */
  take(): PoolAsk[] {
    return [...this.open.values()].map((o) => {
      o.sent = true;
      return o.ask;
    });
  }

  /** The answers that came with a push, after its values were applied. */
  settle(answers: readonly PoolAnswer[]) {
    for (const a of answers) this.open.get(a.id)?.done(a.error);
  }
}
