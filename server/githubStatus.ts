// w7760: GitHub's own status page (githubstatus.com, a Statuspage site), read by the blocker watch before it wakes a worker
// whose pull request head has had no CI run for CI_NO_RUN_MS (shared/blockers.ts). During GitHub's "Incident with Webhooks
// and Actions" (2026-12-02, from 16:26Z) no run was created for pushes for over an hour, and that wake fired again and again
// on ffu#1534, ff-factory#1852, ff-factory#1864 and FinalFactory#4593, each costing a worker turn and nudging a pointless
// re-push. While an incident on GitHub's Actions or Webhooks component is open, the wait holds instead.
//
// The endpoint is the Statuspage v2 API's unresolved incidents (https://www.githubstatus.com/api/v2/incidents/unresolved.json):
// unlike components.json it names the incident and its link, which the ledger line carries, and each incident lists the
// components it affects (`components`, and `affected_components` on each update). Read with fetch (async, never blocking
// the event loop), timed out after STATUS_TIMEOUT_MS, cached for STATUS_CACHE_MS, one read in flight at a time. Fails open:
// a read that fails, times out or answers in another shape is `undefined`, and the caller behaves as without it.

export const GITHUB_STATUS_URL = 'https://www.githubstatus.com/api/v2/incidents/unresolved.json';
/** How long one answer serves every wait (many gates, one read a minute at most). */
export const STATUS_CACHE_MS = 60_000;
/**
 * How old the last good answer may be and still serve when a read fails: one failed read during an incident does not wake
 * every held worker at once. Past it, unknown: fail open.
 */
export const STATUS_STALE_MS = 5 * 60_000;
/** How long a read may take before it counts as unreachable (fail open). */
export const STATUS_TIMEOUT_MS = 5_000;
/** The components whose incidents stop GitHub creating workflow runs for a push. */
export const CI_COMPONENTS = ['Actions', 'Webhooks'] as const;

export interface GithubIncident {
  id: string;
  name: string;
  /** Its page (the shortlink when GitHub gives one). */
  url: string;
}

export interface GithubStatusRead {
  /** The open incidents on Actions or Webhooks, newest first. */
  open: GithubIncident[];
  /** When (ms) this portal last saw such an incident end (open on one read, gone from the next). */
  resolvedAt?: number;
  /** When (ms) this answer was read. */
  at: number;
}

type RawIncident = { id?: unknown; name?: unknown; shortlink?: unknown; status?: unknown; components?: { name?: unknown }[]; incident_updates?: { affected_components?: { name?: unknown }[] }[] };

/**
 * The Actions or Webhooks incidents in an unresolved.json answer, or undefined when the answer is not that shape. An incident
 * counts when one of those components is in its `components` or any update's `affected_components`, or, with no component
 * named at all, when its name says Actions or Webhooks.
 */
export function ciIncidentsIn(body: unknown): GithubIncident[] | undefined {
  const list = (body as { incidents?: unknown } | null)?.incidents;
  if (!Array.isArray(list)) return undefined;
  const out: GithubIncident[] = [];
  for (const i of list as RawIncident[]) {
    if (!i || typeof i.id !== 'string' || typeof i.name !== 'string') continue;
    if (i.status === 'resolved' || i.status === 'postmortem') continue;
    const names = [...(i.components ?? []), ...(i.incident_updates ?? []).flatMap((u) => u.affected_components ?? [])].map((c) => String(c?.name ?? '').toLowerCase());
    const hit = names.length ? CI_COMPONENTS.some((c) => names.includes(c.toLowerCase())) : /\b(actions|webhooks)\b/i.test(i.name);
    if (!hit) continue;
    const link = typeof i.shortlink === 'string' && i.shortlink ? i.shortlink : `https://www.githubstatus.com/incidents/${i.id}`;
    out.push({ id: i.id, name: i.name, url: link });
  }
  return out;
}

export interface GithubStatusDeps {
  fetch?: (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  now?: () => number;
  cacheMs?: number;
  timeoutMs?: number;
}

/** GitHub's status, read at most every STATUS_CACHE_MS; `read()` never throws (undefined: unknown, fail open). */
export class GithubStatus {
  private last?: GithubStatusRead;
  private failedAt?: number;
  private inFlight?: Promise<GithubStatusRead | undefined>;
  private readonly seenOpen = new Set<string>();
  private resolvedAt?: number;
  private readonly d: GithubStatusDeps;
  constructor(d: GithubStatusDeps = {}) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  async read(): Promise<GithubStatusRead | undefined> {
    const now = this.now();
    const ttl = this.d.cacheMs ?? STATUS_CACHE_MS;
    if (this.last && now - this.last.at < ttl) return this.last;
    // A failed read is not tried again for the same span: an unreachable page costs one timeout a minute, not one per gate.
    if (this.failedAt !== undefined && now - this.failedAt < ttl) return this.stale(now);
    this.inFlight ??= this.fetchOnce().finally(() => (this.inFlight = undefined));
    return this.inFlight;
  }

  private async fetchOnce(): Promise<GithubStatusRead | undefined> {
    const get = this.d.fetch ?? ((url, init) => fetch(url, init));
    const ms = this.d.timeoutMs ?? STATUS_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The signal ends the fetch; the race ends the wait even for a fetch that ignored it (the watch awaits this read).
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms + 500);
      timer.unref?.();
    });
    try {
      const body = await Promise.race([
        (async () => {
          const r = await get(GITHUB_STATUS_URL, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })(),
        late,
      ]);
      const open = ciIncidentsIn(body);
      if (!open) throw new Error('not an incidents list');
      const at = this.now();
      // An end is inferred only against a recent read: one seen open hours ago (no head lacked a run since, so the page was
      // not read) ended at some unknown time, and is no reason to hold a wait now.
      const recent = !!this.last && at - this.last.at <= STATUS_STALE_MS;
      if (recent && [...this.seenOpen].some((id) => !open.some((i) => i.id === id))) this.resolvedAt = at;
      this.seenOpen.clear();
      for (const i of open) this.seenOpen.add(i.id);
      this.last = { open, at, ...(this.resolvedAt !== undefined ? { resolvedAt: this.resolvedAt } : {}) };
      this.failedAt = undefined;
      return this.last;
    } catch (e) {
      if (this.failedAt === undefined) console.warn(`github status: cannot read ${GITHUB_STATUS_URL} (${(e as Error).message}); CI waits wake as without it`);
      this.failedAt = this.now();
      return this.stale(this.failedAt);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The last good answer while it is under STATUS_STALE_MS old, else undefined (fail open). */
  private stale(now: number): GithubStatusRead | undefined {
    return this.last && now - this.last.at < STATUS_STALE_MS ? this.last : undefined;
  }
}
