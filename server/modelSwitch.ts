// Model switches (w8703, lothsahn, 2026-12-06: "Can we switch the workers to fable?", "When the model is switched on the UI
// it should affect running workers too"). A person's default model (Settings, "Claude pool" > "Default model", or
// set_default_model; w8628) reaches their running and idle workers too: a worker whose process runs on another model is
// restarted on the default between turns, never mid-turn, its conversation kept (Agents.modelMove, the route the token
// switch uses, w1745/w1375). This keeps the log of those switches, like server/tokenSwitch.ts keeps the token ones: each
// goes in the portal journal, in the log of every request the worker holds and in system_status.
// docs/vault.md section 4, "Default model".

import { readJsonDurable, writeJsonDurable, checkObject } from './durable.ts';

/** One switch, as system_status and the journal say it. */
export interface ModelSwitchRecord {
  at: string;
  sessionId: string;
  title: string;
  from: string;
  to: string;
  why: string;
  requests: string[];
}

/** A worker whose next process starts on another model (Agents.modelMovesDue): for system_status. */
export interface ModelMoveDue {
  sessionId: string;
  /** The model it runs on now. */
  from: string;
  to: string;
  /** Whose default model it follows, or undefined back on Auto. */
  person?: string;
  /** Whose work it has in hand (the person a change of whose setting moves it), on Auto too. */
  owner?: string;
  /** Why it moves when not a person's default-model change (e.g. w9491 weekly cap or w9590 Claude pool held). */
  reason?: string;
  requests: string[];
  /** Why it has not moved yet when it could not at a message now (mid-turn, a background task), else undefined. */
  wait?: string;
}

/** How many switches are kept (a person's whole fleet moves at once: lothsahn's 20 workers on 2026-12-06). */
const KEEP = 80;

const hhmm = (at: string) => `${at.slice(0, 16).replace('T', ' ')}Z`;

export class ModelSwitches {
  private recent: ModelSwitchRecord[] = [];
  private readonly file: string | undefined;
  private readonly now: () => number;

  constructor(d: { file?: string; now?: () => number } = {}) {
    this.file = d.file;
    this.now = d.now ?? Date.now;
    if (this.file) {
      try {
        const f = readJsonDurable<{ recent?: ModelSwitchRecord[] }>(this.file, { check: checkObject });
        if (Array.isArray(f?.recent)) this.recent = f.recent.slice(-KEEP);
      } catch {
        // a missing or unreadable file: the journal and the request logs keep the switches
      }
    }
  }

  /** The line a switch is logged with, everywhere. */
  static line(r: Pick<ModelSwitchRecord, 'sessionId' | 'from' | 'to' | 'why'>): string {
    return `model switch (w8703): worker ${r.sessionId} moved from ${r.from} to ${r.to}: ${r.why}`;
  }

  /** A worker's new process started on another model: kept. Returns the line. */
  record(r: Omit<ModelSwitchRecord, 'at'>): string {
    this.recent = [...this.recent, { at: new Date(this.now()).toISOString(), ...r }].slice(-KEEP);
    if (this.file) {
      try {
        writeJsonDurable(this.file, { recent: this.recent }, { indent: 1, generations: 0 });
      } catch {
        // not fatal: the journal and the request logs keep the switches
      }
    }
    return ModelSwitches.line(r);
  }

  /** The switches kept, oldest first. */
  switches(): readonly ModelSwitchRecord[] {
    return this.recent;
  }

  /** system_status: the workers whose next turn starts on another model, and the last 24 hours of switches. */
  statusLines(due: readonly ModelMoveDue[]): string[] {
    const out: string[] = [];
    if (due.length) {
      out.push(`Model switches waiting for a next turn (w8703, docs/vault.md "Default model"): ${due.length}. Each worker's process restarts on the model between turns, never mid-turn, its conversation kept:`);
      for (const d of due.slice(0, 40)) out.push(`  worker ${d.sessionId}${d.requests.length ? ` (${d.requests.join(', ')})` : ''}: ${d.from} → ${d.to} (${d.reason ?? (d.person ? `${d.person}'s default model` : 'Auto again')})${d.wait ? `; ${d.wait}` : ''}`);
      if (due.length > 40) out.push(`  … and ${due.length - 40} more`);
    }
    const day = this.recent.filter((r) => this.now() - Date.parse(r.at) < 86_400_000);
    if (day.length) {
      out.push(`Model switches in the last 24 h (w8703): ${day.length}`);
      for (const r of day.slice(-40)) out.push(`  ${hhmm(r.at)} worker ${r.sessionId}${r.requests.length ? ` (${r.requests.join(', ')})` : ''}: ${r.from} → ${r.to}: ${r.why}`);
    }
    return out;
  }
}
