// Gemini credentials in the vault (w8013, docs/vault.md section 15). ben: "as a start to the migration from claude to gemini,
// can you add my google account to this portal so it can eventually be used like the anthropic accounts".
//
// A `gemini` vault entry is an AI Studio API key on a person's Google account. No run is given it yet (vault.ts `eligible`):
// this module only checks each one, with one tiny generateContent call on the probe model a day (a new or rotated key at
// once), and keeps what that call says for the vault page and system_status: the model that answered, its service tier, its
// tokens, and, after a 429, the quota Google names. Google's API exposes no plan, remaining quota or reset time for a key
// (measured 2026-12-04 on gemini-4-neon: a 200 carries no rate-limit headers), so the status line says so.
//
// A value is never logged or shown: names, owners and last four characters only. The key goes in the x-goog-api-key header,
// never the URL, so no error text can carry it.
import type { Vault, VaultEntryMeta } from './vault.ts';
import type { GeminiAccountHealth } from '../shared/types.ts';

export const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
/** The model the check asks: Gemini 4 Neon, the one w7970 measured working through Gemini CLI and MCP. */
export const GEMINI_PROBE_MODEL = 'gemini-4-neon';
export const GEMINI_PROBE_EVERY_MS = 24 * 60 * 60_000;
/** Where Google publishes the per-tier limits (an API key's own limits are on its AI Studio project page, not in the API). */
export const GEMINI_LIMITS_URL = 'https://aistudio.google.com/docs/rate-limits';
const TIMEOUT_MS = 60_000;

export type GeminiFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface GeminiAccountsOptions {
  vault: () => Vault | undefined;
  fetch?: GeminiFetch;
  now?: () => number;
  log?: (line: string) => void;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The quota names a 429 (or 403) body carries: QuotaFailure violations' quotaId and quotaValue. Never a value of ours. */
export function quotaOf(body: unknown): string[] {
  const out: string[] = [];
  for (const d of (obj(obj(body).error).details as unknown[]) ?? []) {
    for (const v of (obj(d).violations as unknown[]) ?? []) {
      const id = obj(v).quotaId ?? obj(v).quotaMetric;
      if (typeof id !== 'string') continue;
      const val = obj(v).quotaValue;
      out.push(val !== undefined ? `${id}: ${String(val)}` : id);
    }
  }
  return out.slice(0, 8);
}

/** A short reason from an error body (Google's status and message, trimmed), with any key-looking text masked. */
export function errorOf(status: number, body: unknown, raw: string): string {
  const e = obj(obj(body).error);
  const text = typeof e.message === 'string' ? `${typeof e.status === 'string' ? `${e.status}: ` : ''}${e.message}` : raw.slice(0, 200);
  return `HTTP ${status}${text ? `: ${text.replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza…').slice(0, 240)}` : ''}`;
}

export class GeminiAccounts {
  private readonly o: GeminiAccountsOptions;
  private readonly health = new Map<string, GeminiAccountHealth>();
  private timer?: ReturnType<typeof setInterval>;
  private probing = false;

  constructor(o: GeminiAccountsOptions) {
    this.o = o;
  }

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 10 * 60_000);
    this.timer.unref?.();
    return this;
  }

  close() {
    clearInterval(this.timer);
  }

  /** The vault's Gemini entries with their last check, in name order. An entry not checked yet shows with no checkedAt. */
  list(): GeminiAccountHealth[] {
    const entries = this.o.vault()?.list().filter((e) => e.kind === 'gemini' && !e.disabled) ?? [];
    return entries
      .map((e) => ({ ...this.base(e), ...(this.health.get(e.fingerprint) ?? {}) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private base(e: VaultEntryMeta): GeminiAccountHealth {
    return { name: e.name, fingerprint: e.fingerprint, last4: e.last4, ...(e.owner ? { owner: e.owner } : {}), ...(e.email ? { email: e.email } : {}) };
  }

  /** Check each key not checked within GEMINI_PROBE_EVERY_MS (a new or rotated one at once); `force` checks all now. */
  async tick(force = false): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      const keys = this.o.vault()?.geminiKeys() ?? [];
      const live = new Set(keys.map((k) => k.entry.fingerprint));
      for (const fp of [...this.health.keys()]) if (!live.has(fp)) this.health.delete(fp);
      for (const { entry, token } of keys) {
        const h = this.health.get(entry.fingerprint);
        if (!force && h?.checkedAt && this.now() - Date.parse(h.checkedAt) < GEMINI_PROBE_EVERY_MS) continue;
        const was = h?.ok;
        const got = await this.probe(entry, token);
        this.health.set(entry.fingerprint, got);
        if (was !== got.ok) this.o.log?.(`gemini: ${entry.name} …${entry.last4} ${got.ok ? `answered (${got.answeredBy})` : `failed: ${got.error}`}`);
      }
    } finally {
      this.probing = false;
    }
  }

  /**
   * One check of one key: list the models it sees (free), then one generateContent call on GEMINI_PROBE_MODEL asking for one
   * word at low thinking (about 70 tokens, measured: under a tenth of a cent at the published $3/$15 per million).
   */
  async probe(entry: VaultEntryMeta, token: string, model = GEMINI_PROBE_MODEL): Promise<GeminiAccountHealth> {
    const f = this.o.fetch ?? (globalThis.fetch as unknown as GeminiFetch);
    const h: GeminiAccountHealth = { ...this.base(entry), checkedAt: new Date(this.now()).toISOString(), model, ok: false };
    const headers = { 'x-goog-api-key': token, 'content-type': 'application/json' };
    const call = async (url: string, body?: unknown) => {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
      try {
        const res = await f(url, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: ac.signal });
        const raw = await res.text();
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          json = undefined;
        }
        return { status: res.status, tier: res.headers.get('x-gemini-service-tier') ?? undefined, json, raw };
      } finally {
        clearTimeout(t);
      }
    };
    try {
      const m = await call(`${GEMINI_API}/models?pageSize=200`);
      if (m.status !== 200) {
        h.error = errorOf(m.status, m.json, m.raw);
        h.quota = quotaOf(m.json);
        return h;
      }
      const names = ((obj(m.json).models as unknown[]) ?? []).map((x) => String(obj(x).name ?? '').replace(/^models\//, '')).filter(Boolean);
      h.models = names.length;
      h.gemini4 = names.filter((n) => /^gemini-4-/.test(n)).sort();
      const t0 = this.now();
      const g = await call(`${GEMINI_API}/models/${encodeURIComponent(model)}:generateContent`, {
        contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ok' }] }],
        generationConfig: { maxOutputTokens: 256, thinkingConfig: { thinkingLevel: 'low' } },
      });
      h.latencyMs = Math.max(0, this.now() - t0);
      if (g.status !== 200) {
        h.error = errorOf(g.status, g.json, g.raw);
        const q = quotaOf(g.json);
        if (q.length) h.quota = q;
        return h;
      }
      const j = obj(g.json);
      const u = obj(j.usageMetadata);
      h.ok = true;
      h.answeredBy = typeof j.modelVersion === 'string' ? j.modelVersion : model;
      const tier = typeof u.serviceTier === 'string' ? u.serviceTier : g.tier;
      if (tier) h.serviceTier = tier;
      h.tokens = { prompt: num(u.promptTokenCount), output: num(u.candidatesTokenCount), thoughts: num(u.thoughtsTokenCount) };
      return h;
    } catch (e) {
      h.error = `no answer: ${(e as Error)?.name === 'AbortError' ? `timed out after ${TIMEOUT_MS / 1000} s` : String((e as Error)?.message ?? e).slice(0, 160)}`;
      return h;
    }
  }

  /** system_status lines: one per Gemini credential, or nothing when the vault holds none. Never a value. */
  statusLines(): string[] {
    return this.list().map((h) => {
      const who = `${h.name} …${h.last4}${h.owner ? ` (${h.owner}${h.email ? `, ${h.email}` : ''})` : ''}`;
      const unused = 'no run uses it yet (held for a Gemini runtime)';
      const quota = `quota: Google's API shows no plan, remaining quota or reset for a key; the limits are its project's tier (${GEMINI_LIMITS_URL})`;
      if (!h.checkedAt) return `Gemini credential (w8013): ${who}: not checked yet; ${unused}`;
      if (!h.ok) return `WARNING: Gemini credential (w8013): ${who}: the check at ${h.checkedAt} failed: ${h.error}${h.quota?.length ? `; quota hit: ${h.quota.join(', ')}` : ''}; ${unused}`;
      const t = h.tokens;
      return `Gemini credential (w8013): ${who}: ${h.answeredBy} answered at ${h.checkedAt} in ${((h.latencyMs ?? 0) / 1000).toFixed(1)} s${h.serviceTier ? `, service tier ${h.serviceTier}` : ''}${t ? ` (${t.prompt} in, ${t.output} out, ${t.thoughts} thinking tokens)` : ''}; ${h.models ?? 0} models visible${h.gemini4?.length ? ` (${h.gemini4.join(', ')})` : ''}; ${quota}; ${unused}`;
    });
  }
}
