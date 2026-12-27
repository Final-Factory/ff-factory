/** Reading a daemon's list of game sandboxes (its sandboxes.json), entry by entry (w11573). */
import fs from 'node:fs';
import { checkArray, generationPath, readJsonDurable } from '../server/durable.ts';

export interface SandboxRow {
  id: string;
  path: string;
}

const isRow = (r: unknown): r is SandboxRow => {
  const x = r as Partial<SandboxRow> | null;
  return !!x && typeof x === 'object' && typeof x.id === 'string' && !!x.id && typeof x.path === 'string' && !!x.path;
};

/** Every entry of one older version; none from one that cannot be read. */
function rowsOf(file: string): SandboxRow[] {
  try {
    // sync-ok: only once the list was found damaged, in the same step as its own (synchronous) read, before the pool uses it
    const l = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(l) ? l.filter(isRow) : [];
  } catch {
    return [];
  }
}

/**
 * The list, by readJsonDurable (a list damaged as a whole falls back to its newest good version; one that cannot be read now
 * throws UnreadableNow). w11573: entries that name no sandbox are left out, and the sandboxes they may have been are taken from
 * the older versions, where their folders are still there. `said`: that this happened, for a person.
 */
export function readSandboxList(file: string): { rows?: SandboxRow[]; said?: string } {
  const all = readJsonDurable<unknown[]>(file, { check: checkArray, inPlace: true, strict: true });
  if (!all) return {};
  const rows = all.filter(isRow);
  const bad = all.length - rows.length;
  if (!bad) return { rows };
  const ids = new Set(rows.map((r) => r.id));
  const back: string[] = [];
  for (const k of [1, 2, 3])
    for (const r of rowsOf(generationPath(file, k)))
      // sync-ok: as in rowsOf; one look for each sandbox the damaged list lost
      if (!ids.has(r.id) && fs.existsSync(r.path)) {
        ids.add(r.id);
        back.push(r.id);
        rows.push(r);
      }
  return { rows, said: `list of game sandboxes was damaged: ${bad} of its entries named no sandbox and ${bad === 1 ? 'is' : 'are'} left out; ${back.length ? `taken from an older version of it: ${back.join(', ')}` : 'no older version of it has another sandbox whose folder is still there'}` };
}
