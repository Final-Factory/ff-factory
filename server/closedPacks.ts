/**
 * Closed workers' temp folders that can never be archived, and how full the archive store is (w11707). machine/closedTempPack.ts
 * finds both; here is how the clean-up listing says it, and the one notice to the operators. Nothing here deletes anything.
 */
import type { ClosedPacks } from '../shared/types.ts';

/** The store's share from which the operators are told: archives are never deleted, so from there on somebody has to look. */
export const STORE_NOTICE_SHARE = 0.8;
/** The size of all never-archivable folders of one computer from which they are told. */
export const NEVER_NOTICE_BYTES = 5 * 1024 ** 3;
/** Told again only after it fell this far below its line, so a figure moving about the line is one notice. */
const REARM = 0.9;
export const CLOSED_PACKS_FILE = 'closed-packs-told.json';

const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
const size = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** What a computer sent, or undefined when it sent none (an older daemon) or nothing usable. */
export function packsOf(raw: unknown): ClosedPacks | undefined {
  const r = raw as ClosedPacks | null | undefined;
  if (!r || typeof r !== 'object' || !r.store || !size(r.store.limitBytes) || !Array.isArray(r.never) || !size(r.neverCount) || !size(r.neverBytes)) return undefined;
  return {
    store: { path: String(r.store.path), limitBytes: r.store.limitBytes, ...(size(r.store.bytes) ? { bytes: r.store.bytes } : {}) },
    never: r.never.filter((x) => x && typeof x.path === 'string' && typeof x.why === 'string' && size(x.bytes) && size(x.entries)),
    neverCount: r.neverCount,
    neverBytes: r.neverBytes,
    ...(size(r.unjudged) && r.unjudged ? { unjudged: r.unjudged } : {}),
  };
}

const share = (p: ClosedPacks) => (p.store.bytes === undefined || !p.store.limitBytes ? undefined : p.store.bytes / p.store.limitBytes);
const storeText = (p: ClosedPacks) => {
  const s = share(p);
  return s === undefined ? `its size could not be read (limit ${gb(p.store.limitBytes)})` : `${gb(p.store.bytes!)} of ${gb(p.store.limitBytes)} (${Math.floor(s * 100)}%)`;
};

/** One sentence for the line about a pass; '' without the figures. */
export function packsLine(raw: unknown): string {
  const p = packsOf(raw);
  if (!p) return '';
  const never = p.neverCount ? `; ${p.neverCount} folder(s) can never be archived, ${gb(p.neverBytes)}` : '; no folder found that can never be archived';
  return ` Archives of closed workers' temp folders: ${storeText(p)}${never}${p.unjudged ? ` (${p.unjudged} not looked at yet)` : ''}.`;
}

/** Each folder that can never be archived, for a pass in full. */
export function packsRows(raw: unknown): string[] {
  const p = packsOf(raw);
  if (!p?.neverCount) return [];
  const more = p.neverCount - p.never.length;
  return [
    "Kept for good unless a person or a worker looks: closed workers' temp folders that can never be archived (biggest first, w11707):",
    ...p.never.map((x) => `- ${x.path}  ${x.atLeast ? 'at least ' : ''}${gb(x.bytes)}, ${x.entries} files and folders  (${x.why})`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ];
}

interface Told {
  store?: true;
  never?: true;
}

export interface ClosedPacksDeps {
  load: () => unknown;
  save: (value: Record<string, Told>) => void;
  notice: (machineId: string, text: string) => void;
}

/** One notice per computer and line passed, kept over a restart of the portal. */
export class ClosedPacksAlert {
  private rows: Map<string, Told> | undefined;
  private readonly d: ClosedPacksDeps;

  constructor(d: ClosedPacksDeps) {
    this.d = d;
  }

  note(machineId: string, raw: unknown): void {
    const p = packsOf(raw);
    if (!p) return;
    const rows = (this.rows ??= loaded(this.d.load()));
    const was = rows.get(machineId) ?? {};
    const is: Told = { ...was };
    const full = share(p);
    if (full !== undefined) {
      if (full > STORE_NOTICE_SHARE) is.store = true;
      else if (full < STORE_NOTICE_SHARE * REARM) delete is.store;
    }
    if (p.neverBytes > NEVER_NOTICE_BYTES) is.never = true;
    // After a daemon's start the first passes have not looked at every folder: a small sum then says nothing.
    else if (!p.unjudged && p.neverBytes < NEVER_NOTICE_BYTES * REARM) delete is.never;
    if (is.store === was.store && is.never === was.never) return;
    if (is.store || is.never) rows.set(machineId, is);
    else rows.delete(machineId);
    // Saved before it is told: a portal that stops in between does not tell it twice.
    this.d.save(Object.fromEntries(rows));
    const why = [
      ...(is.store && !was.store ? [`The archives of closed workers' temp folders take ${storeText(p)} in ${p.store.path}. They are never deleted by themselves; once full, further folders stay as they are.`] : []),
      ...(is.never && !was.never ? [`${p.neverCount} closed workers' temp folder(s) can never be archived and take ${gb(p.neverBytes)}: ${p.never.slice(0, 5).map((x) => `${x.path} (${x.why})`).join('; ')}${p.neverCount > 5 ? '; and more' : ''}.`] : []),
    ];
    if (why.length) this.d.notice(machineId, `${why.join(' ')} Nothing was deleted. A dry run of machine_cleanup lists them (w11707).`);
  }
}

function loaded(raw: unknown): Map<string, Told> {
  const out = new Map<string, Told>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    const r = v as Told | null;
    if (r?.store === true || r?.never === true) out.set(id, { ...(r.store === true ? { store: true } : {}), ...(r.never === true ? { never: true } : {}) });
  }
  return out;
}
