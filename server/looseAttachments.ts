import type { AttachmentStore } from './attachments.ts';
import type { LooseFileHash, SavedLooseFile } from './machineProtocol.ts';

/**
 * w11377: whether loose files outside any repository in a finished worker's light agent folder count as saved when the same
 * bytes are already a non-player attachment (record + stored blob of the same size) in the portal's AttachmentStore.
 * Default when unset: "warn" (logs what would be treated as saved without deleting). "off" disables it at once; "on" asks
 * the daemon again with the matched hashes and touches the matched records only once the folder goes.
 */
export type LooseAttachmentsMode = 'off' | 'warn' | 'on';
export const looseAttachmentsMode = (v: unknown): LooseAttachmentsMode => (v === 'on' ? 'on' : v === 'off' ? 'off' : 'warn');

export interface LooseRefusalError extends Error {
  looseFiles?: LooseFileHash[];
  onlyLoose?: boolean;
}

/**
 * Runs a finished-worker light-folder delete and, when refused with hashed loose files, checks them against the portal's
 * AttachmentStore according to `mode`:
 * - "off": rethrows the refusal unchanged;
 * - "warn": logs each matched file and attachment id without deleting or touching;
 * - "on": asks the daemon again naming the matched hashes; touches their attachment records only if the delete succeeds.
 */
export async function dropLightWithAttachments(o: {
  machineId: string;
  folder: string;
  mode: () => unknown;
  attachments?: Pick<AttachmentStore, 'savedBySha' | 'touch'> & { pin?: AttachmentStore['pin'] };
  del: (savedLoose?: SavedLooseFile[]) => Promise<string>;
  log?: (line: string) => void;
}): Promise<string> {
  try {
    return await o.del();
  } catch (e) {
    const err = e as LooseRefusalError;
    const mode = looseAttachmentsMode(o.mode());
    const loose = Array.isArray(err?.looseFiles) ? err.looseFiles : [];
    if (mode === 'off' || !o.attachments || !loose.length) throw e;
    const matched: SavedLooseFile[] = [];
    for (const f of loose) {
      if (!f || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || typeof f.size !== 'number') continue;
      const rec = o.attachments.savedBySha(f.sha256, f.size);
      if (rec) matched.push({ path: f.path, size: f.size, sha256: f.sha256.toLowerCase(), id: rec.id });
    }
    if (!matched.length) throw e;
    const names = matched.map((m) => `${m.path} (${m.id})`).join(', ');
    if (mode === 'warn') {
      const allMatched = err.onlyLoose === true && matched.length === loose.length;
      (o.log ?? console.log)(`place again: light agent folder ${o.machineId}/${o.folder}: loose file(s) already in attachment store: ${names}; ${allMatched ? 'would delete' : 'would skip them (other unsaved work remains)'} (looseAttachments "warn", w11377)`);
      throw e;
    }
    const ids = [...new Set(matched.map((m) => m.id))];
    const unpin = o.attachments.pin?.(ids);
    try {
      const text = await o.del(matched);
      o.attachments.touch(ids);
      return text;
    } finally {
      unpin?.();
    }
  }
}
