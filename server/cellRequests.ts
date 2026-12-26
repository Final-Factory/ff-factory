// w8913 S2c (docs/multi-project.md §4.7): the hub asks root to create or archive a project's cell. The hub runs as fff and
// cannot add an OS account, a unit or a vault key, so it writes a request file that a root path unit acts on
// (`fffctl cell apply`, fff-cell-request.path), the way data/update.wanted starts fff-update. Root answers in a result
// file, which the hub reads, logs and removes. Off the VM nothing acts on a request: the project's tab says it is not
// running, and its request waits.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ID } from './auth.ts';

export type CellAction = 'create' | 'archive' | 'start';

/** What the hub asks root for: the contract with deploy/vm/guest/fffctl `cell apply`. */
export interface CellRequest {
  v: 1;
  /** A `start` is written by fff-ops-priv alone (w11544), never by the hub. */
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
