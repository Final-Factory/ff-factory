// w8913 S2c (docs/multi-project.md §4.7): the hub asks root to create or archive a project's cell. The hub runs as fff and
// cannot add an OS account, a unit or a vault key, so it writes a request file that a root path unit acts on
// (`fffctl cell apply`, fff-cell-request.path), the way data/update.wanted starts fff-update. Root answers in a result
// file, which the hub reads, logs and removes. Off the VM nothing acts on a request: the project's tab says it is not
// running, and its request waits.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ID } from './auth.ts';
import type { CellStartView } from '../shared/types.ts';

export type CellAction = 'create' | 'archive' | 'start';

/** What the hub asks root for: the contract with deploy/vm/guest/fffctl `cell apply`. */
export interface CellRequest {
  v: 1;
  /** A `start` (w11544) carries no name, port or address: root starts the cell as it is recorded. See `start`. */
  action: Exclude<CellAction, 'start'>;
  id: string;
  name: string;
  port: number;
  /** <hub publicUrl>/p/<id>: the cell's own publicUrl. */
  publicUrl: string;
  by: string;
  at: string;
  /** w8946: optional per-cell systemd MemoryMax override (e.g. "1.5G"). */
  memoryMax?: string;
  /** w8946: optional flag to copy the hub's vault key on create. */
  copyVaultKey?: boolean;
}

/** What root answered. */
export interface CellResult {
  v: 1;
  action: CellAction;
  id: string;
  ok: boolean;
  error?: string;
  at: string;
}

/** Where a project's cell stands, as the admin's page shows it. */
export interface CellState {
  /** A request root has not taken yet. */
  pending?: CellAction;
  /** Root's last answer since this hub started. */
  last?: CellResult;
}

/** How long the Start button says why the last start failed. */
const FAILED_SHOWN_MS = 30 * 60_000;

/** What the Start button shows (w11544). `here`: the cell runs on this server; `answering`: its last poll, undefined before one. */
export function cellStartView(here: boolean, answering: boolean | undefined, state: CellState | undefined, now = Date.now()): CellStartView {
  if (!here) return { canStart: false, why: 'its portal does not run on this server' };
  if (state?.pending) return { canStart: false, starting: state.pending !== 'archive', why: 'the server is still acting on another request for this project' };
  if (answering) return { canStart: false, why: 'it is already running' };
  // An older failure is another outage's.
  const failed = state?.last && !state.last.ok && state.last.action !== 'archive' && now - Date.parse(state.last.at) < FAILED_SHOWN_MS ? (state.last.error ?? 'no reason given') : undefined;
  return { canStart: true, ...(failed ? { failed } : {}) };
}

const MAX_RESULT_BYTES = 4096;

export class CellRequests {
  private readonly reqDir: string;
  private readonly resDir: string;
  private readonly last = new Map<string, CellResult>();
  constructor(dataDir: string) {
    this.reqDir = path.join(dataDir, 'cell-requests');
    this.resDir = path.join(dataDir, 'cell-results');
  }

  /** Ask root to create (or repair and start) or archive a cell. A newer request for the same cell replaces an older one. */
  request(r: Omit<CellRequest, 'v' | 'at'> & { at?: Date }): CellRequest {
    if (!PROJECT_ID.test(r.id)) throw new Error(`no cell "${r.id.slice(0, 40)}"`);
    if (r.memoryMax !== undefined && !/^[0-9]+(?:\.[0-9]+)?[MG]$/.test(r.memoryMax)) {
      throw new Error(`memoryMax "${String(r.memoryMax).slice(0, 32)}" must match <number>[M|G] (e.g. 1.5G)`);
    }
    const req: CellRequest = {
      v: 1,
      action: r.action,
      id: r.id,
      name: r.name,
      port: r.port,
      publicUrl: r.publicUrl,
      by: r.by,
      at: (r.at ?? new Date()).toISOString(),
      ...(r.memoryMax ? { memoryMax: r.memoryMax } : {}),
      ...(r.copyVaultKey ? { copyVaultKey: true } : {}),
    };
    fs.mkdirSync(this.reqDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.reqDir, `${r.id}.json`);
    const tmp = path.join(this.reqDir, `.${r.id}.json.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(req) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.last.delete(r.id);
    return req;
  }

  /**
   * w11544: ask root to start a cell that is stopped, as it is recorded (an owner's Start button). fff-ops-priv writes the same
   * request for the ops worker. It never replaces a request root has not finished: false then, and nothing is written.
   */
  start(id: string, by: string, at = new Date()): boolean {
    if (!PROJECT_ID.test(id)) throw new Error(`no cell "${id.slice(0, 40)}"`);
    fs.mkdirSync(this.reqDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.reqDir, `.${id}.start.tmp`);
    // Whole seconds: root's jq (fromdateiso8601) reads no fraction, and would call the request too old.
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, action: 'start', id, by, at: at.toISOString().replace(/\.\d+Z$/, 'Z') }) + '\n', { mode: 0o600 });
    try {
      fs.linkSync(tmp, path.join(this.reqDir, `${id}.json`));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    this.last.delete(id);
    return true;
  }

  /** Root's answers since the last call, each removed once read; a malformed one is logged and removed. */
  collect(): CellResult[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.resDir);
    } catch {
      return [];
    }
    const out: CellResult[] = [];
    for (const name of names) {
      const m = /^([a-z0-9][a-z0-9-]{1,31})\.json$/.exec(name);
      if (!m) continue;
      const file = path.join(this.resDir, name);
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size > MAX_RESULT_BYTES) throw new Error('not a small file');
        const r = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CellResult>;
        if (r.id !== m[1] || (r.action !== 'create' && r.action !== 'archive' && r.action !== 'start') || typeof r.ok !== 'boolean') throw new Error('not a cell result');
        const res: CellResult = { v: 1, action: r.action, id: r.id, ok: r.ok, at: typeof r.at === 'string' ? r.at : new Date().toISOString(), ...(typeof r.error === 'string' ? { error: r.error.slice(0, 300) } : {}) };
        this.last.set(res.id, res);
        out.push(res);
      } catch (e) {
        console.warn(`w8913: cell result ${name} left out: ${(e as Error).message}`);
      }
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // A result root still holds open is read again next time.
      }
    }
    return out;
  }

  /** Where each cell stands: its request root has not taken, and root's last answer. */
  states(): Record<string, CellState> {
    const out: Record<string, CellState> = {};
    for (const [id, last] of this.last) out[id] = { last };
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.reqDir);
    } catch {
      // No request was ever made.
    }
    for (const name of names) {
      const m = /^([a-z0-9][a-z0-9-]{1,31})\.json$/.exec(name);
      if (!m) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(this.reqDir, name), 'utf8')) as { action?: CellAction };
        if (r.action === 'create' || r.action === 'archive' || r.action === 'start') out[m[1]] = { ...out[m[1]], pending: r.action };
      } catch {
        // Half written or taken by root as we read: no pending request to show.
      }
    }
    return out;
  }
}
