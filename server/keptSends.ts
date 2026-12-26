// w11553: messages from the hub to a project cell that could not be delivered (the cell is down, restarting or refused
// them), kept on disk and tried again until the cell takes them or KEEP_MS is up. Shared by route_to_project
// (server/projectRoute.ts), ask_project (server/projectAsk.ts) and the master's replies to a cell (server/masterMessage.ts).
// A message for a project with a cell has no other way in: it never falls back to a chat at the hub.

import path from 'node:path';
import { readJsonDurable } from './durable.ts';
import { saveJsonSoon } from './writeLane.ts';

/** How often a kept message is tried again. */
export const KEPT_RETRY_MS = 30_000;
/** How long it is kept before its sender is told it was never delivered. */
export const KEEP_MS = 24 * 3_600_000;
/** At most this many kept per sender: a looping orchestrator cannot fill the file. */
export const KEPT_MAX = 20;

export interface Kept<T> {
  /** Unique here; the message's own id. */
  id: string;
  /** Whose message it is (the asking session), for the limit. */
  sender: string;
  /** When it was first sent. */
  since: number;
  until: number;
  /** Why the last try failed, in words for the sender. */
  why: string;
  data: T;
}

/** One try: delivered, failed for now, or never to be tried again. */
export type Attempt = { ok: true } | { ok: false; why: string; final?: boolean };

export interface KeptSendsDeps<T> {
  /** The folder and file name it is kept in; without them it is in memory only (tests). */
  dataDir?: string;
  file: string;
  /** Try it again. A throw counts as a failed try. */
  attempt(k: Kept<T>): Promise<Attempt>;
  /** It was delivered on a later try. */
  onSent(k: Kept<T>): void;
  /** It was not, and is no longer kept. */
  onGivenUp(k: Kept<T>): void;
  keepMs?: number;
  now?: () => number;
  later?: (fn: () => void, ms: number) => void;
  log?: (line: string) => void;
}

export class KeptSends<T> {
  private readonly kept = new Map<string, Kept<T>>();
  private readonly d: KeptSendsDeps<T>;
  private readonly file?: string;

  constructor(d: KeptSendsDeps<T>) {
    this.d = d;
    this.file = d.dataDir ? path.join(d.dataDir, d.file) : undefined;
    const saved = this.file ? readJsonDurable<{ kept?: Kept<T>[] }>(this.file, { generations: 0 }) : undefined;
    if (!Array.isArray(saved?.kept)) return;
    for (const k of saved.kept) {
      if (!k || typeof k.id !== 'string' || typeof k.sender !== 'string' || typeof k.until !== 'number' || !k.data) continue;
      this.kept.set(k.id, k);
      this.retry(k);
    }
    if (this.kept.size) d.log?.(`w11553: ${this.kept.size} undelivered message(s) still kept (${d.file})`);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Whether `sender` may have another one kept. */
  hasRoom(sender: string): boolean {
    return [...this.kept.values()].filter((k) => k.sender === sender).length < KEPT_MAX;
  }

  keep(a: { id: string; sender: string; since: number; why: string; data: T }): void {
    const k: Kept<T> = { ...a, until: a.since + (this.d.keepMs ?? KEEP_MS) };
    this.kept.set(k.id, k);
    this.save();
    this.d.log?.(`w11553: ${k.id} not delivered (${k.why}); kept, tried again every ${KEPT_RETRY_MS / 1000} s`);
    this.retry(k);
  }

  private save(): void {
    if (!this.file) return;
    saveJsonSoon(this.file, { kept: [...this.kept.values()] }, { indent: 2, generations: 0, mode: 0o600 }, (e) => this.d.log?.(`w11553: could not save ${this.d.file}: ${e.message}`));
  }

  private retry(k: Kept<T>): void {
    const later = this.d.later ?? ((fn, ms) => void setTimeout(fn, ms).unref?.());
    const step = async () => {
      let r: Attempt;
      try {
        r = await this.d.attempt(k);
      } catch (e) {
        r = { ok: false, why: (e as Error).message };
      }
      if (!r.ok && !r.final && this.now() < k.until) {
        if (r.why !== k.why) {
          k.why = r.why;
          this.save();
        }
        later(() => void step(), KEPT_RETRY_MS);
        return;
      }
      this.kept.delete(k.id);
      this.save();
      if (r.ok) {
        this.d.log?.(`w11553: ${k.id} delivered after ${Math.round((this.now() - k.since) / 1000)} s`);
        this.d.onSent(k);
      } else {
        k.why = r.why;
        this.d.log?.(`w11553: ${k.id} given up: ${k.why}`);
        this.d.onGivenUp(k);
      }
    };
    later(() => void step(), KEPT_RETRY_MS);
  }
}

/** Whether a failed call may still have reached the cell (it timed out, or its answer was lost), so a retry looks first. */
export const mayHaveArrived = (status: number): boolean => status === 0 || status >= 500;

/** Why a call to a project's cell failed, in words for the sender. `tool`: the tool an older cell does not know. */
export function whyNot(r: { status: number; body: string }, tool: string): string {
  if (r.status === 0) return r.body === 'no cell' ? 'it has no running portal of its own to reach' : 'its portal is not answering';
  if (r.status === 404) return `its portal runs an older release without ${tool} (it updates with the next deploy)`;
  return `it refused (${r.status}): ${errorOf(r.body)}`;
}

export function errorOf(body: string): string {
  try {
    const v = JSON.parse(body) as { error?: unknown };
    if (typeof v.error === 'string') return v.error.slice(0, 200);
  } catch {
    // not JSON
  }
  return body.slice(0, 200);
}
