import type { StatusFile } from '../server/unityMcp.ts';
import type { UnityProcess } from './unitySlots.ts';

/** The oldest listing the status refresh still uses while nothing it can see has changed. */
export const MCP_LIST_MAX_AGE_MS = 60_000;
/** The daemon's shared listing may be 5 s old (machine/sandboxes.ts): one read sooner after a change may predate it. */
export const MCP_LIST_SETTLE_MS = 6_000;

export interface McpEditorListDeps {
  list: () => Promise<UnityProcess[]>;
  alive: (pid: number) => boolean;
  now: () => number;
}

/**
 * w10912: the Unity editors for the 5 s status refresh, without a process listing at each look. The last listing is used
 * again, up to MCP_LIST_MAX_AGE_MS, while the editors' status files, the sandboxes' editor pids (and whether each still
 * runs) and every editor it named are as they were. An editor that starts or ends changes one of them, and the next look
 * lists again.
 */
export class McpEditorList {
  private d: McpEditorListDeps;
  private key?: string;
  private keySince = 0;
  private last?: { at: number; editors: UnityProcess[] };

  constructor(d: McpEditorListDeps) {
    this.d = d;
  }

  async read(files: StatusFile[], places: { project: string; pids: (number | undefined)[] }[]): Promise<UnityProcess[]> {
    const now = this.d.now();
    const key = JSON.stringify([
      files.map((f) => [f.name, f.project, f.port]).sort(),
      places.map((p) => [p.project, p.pids.map((pid) => (pid ? [pid, this.d.alive(pid)] : 0))]),
    ]);
    if (key !== this.key) {
      this.key = key;
      this.keySince = now;
    }
    const l = this.last;
    if (l && l.at - this.keySince >= MCP_LIST_SETTLE_MS && now - l.at < MCP_LIST_MAX_AGE_MS && l.editors.every((e) => this.d.alive(e.pid))) return l.editors;
    this.last = undefined;
    const editors = await this.d.list();
    this.last = { at: now, editors };
    return editors;
  }
}
