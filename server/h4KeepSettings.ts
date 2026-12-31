// w11564: before Final Factory's files are copied in, its own portal must not clean them up. A running portal has its
// settings in memory, so it changes them itself: the copy leaves a request in the cell's data folder, the portal applies it
// as any other settings change (setAppConfig), and nothing is copied before that is seen in its config.json. The values
// before are recorded, and undo-copy-files asks for them back. Only these two settings, whatever the request holds.
import fs from 'node:fs';
import path from 'node:path';
import { dataGuardSettings } from './dataGuard.ts';
import type { AsOwner } from './h4Files.ts';

export const KEEP_SETTINGS = { 'hostGuard.cleanup.mediaDays': 0, 'attachments.retentionDays': 3650 } as const;
type Key = keyof typeof KEEP_SETTINGS;
/** A value for each setting; null: not set, so the default. */
type Values = Record<Key, number | null>;
const KEYS = Object.keys(KEEP_SETTINGS) as Key[];

export const KEEP_REQUEST = 'h4-keep-request.json';
export const KEEP_RECORD = 'h4-keep-settings.json';
/** How often the portal looks for a request, and how long the copy waits for it. */
export const KEEP_POLL_MS = 10_000;
const KEEP_WAIT_MS = 90_000;

const readJson = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined);

function writeWhole(file: string, v: unknown) {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(v)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

const keepRequestInFlight = new Set<string>();

/** The portal's side: apply a request with `set`, then delete it, which is the answer. True when it did. */
export async function takeKeepRequest(dataDir: string, set: (key: Key, value: number | null) => void | Promise<void>): Promise<boolean> {
  const file = path.join(dataDir, KEEP_REQUEST);
  const keyPath = path.resolve(file);
  if (keepRequestInFlight.has(keyPath)) return false;
  keepRequestInFlight.add(keyPath);
  try {
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
    const asked = (JSON.parse(raw) as Partial<Values> | null) ?? {};
    for (const key of KEYS) {
      const v = asked[key];
      if (v !== null && typeof v !== 'number') continue;
      await set(key, v);
      console.log(`settings: ${key} is now ${v ?? 'the default'} (fffctl migrate-h4, w11564)`);
    }
    await fs.promises.rm(file);
    return true;
  } catch (e) {
    console.warn(`settings: the request of fffctl migrate-h4 could not be applied: ${(e as Error).message}`);
    return false;
  } finally {
    keepRequestInFlight.delete(keyPath);
  }
}

function valuesOf(cellRoot: string): Values {
  const cfg = readJson<any>(path.join(cellRoot, 'config', 'config.json'));
  return { 'hostGuard.cleanup.mediaDays': cfg?.hostGuard?.cleanup?.mediaDays ?? null, 'attachments.retentionDays': cfg?.attachments?.retentionDays ?? null };
}

/** Whether the cell's portal deletes no picture, report media or attachment for its age. */
export function keepsFiles(cellRoot: string): boolean {
  const v = valuesOf(cellRoot);
  return v['hostGuard.cleanup.mediaDays'] === 0 && (v['attachments.retentionDays'] ?? 0) >= KEEP_SETTINGS['attachments.retentionDays']!;
}

/**
 * Whether the cell's guard may delete chats: read from its config.json, and only as this release's guard reads it, so a
 * setting the guard does not know counts for nothing. A move's pause (w11603) is not enough: it ends by itself, and the
 * guard would then delete the same chats again.
 */
export function guardDeletes(cellRoot: string, settings: (c: object) => object = dataGuardSettings): boolean {
  const cfg = readJson<object>(path.join(cellRoot, 'config', 'config.json')) ?? {};
  return (settings(cfg) as { deleteChats?: boolean }).deleteChats !== false;
}

export interface KeepOptions {
  asOwner?: AsOwner;
  waitMs?: number;
  pollMs?: number;
}

/** Asks the cell's running portal for `want` and waits until it has it. */
async function ask(cellRoot: string, want: Partial<Values>, o: KeepOptions) {
  const asOwner: AsOwner = o.asOwner ?? ((fn) => fn());
  const file = path.join(cellRoot, 'data', KEEP_REQUEST);
  asOwner(() => writeWhole(file, want));
  const until = Date.now() + (o.waitMs ?? KEEP_WAIT_MS);
  while (fs.existsSync(file) && Date.now() < until) await new Promise((r) => setTimeout(r, o.pollMs ?? 1000));
  const answered = !fs.existsSync(file);
  if (!answered) asOwner(() => fs.rmSync(file, { force: true }));
  const now = valuesOf(cellRoot);
  if (!answered || KEYS.some((k) => k in want && now[k] !== want[k])) throw new Error("Final Factory's portal did not change its clean-up settings: is it running, on this version?");
}

/** Has the cell's portal keep pictures and attachments; the values before are recorded once, for releaseCellFiles. */
export async function keepCellFiles(cellRoot: string, o: KeepOptions = {}): Promise<{ before: Values }> {
  const asOwner: AsOwner = o.asOwner ?? ((fn) => fn());
  const record = path.join(cellRoot, 'data', KEEP_RECORD);
  const before = readJson<{ before: Values }>(record)?.before ?? valuesOf(cellRoot);
  if (!fs.existsSync(record)) asOwner(() => writeWhole(record, { before }));
  await ask(cellRoot, KEEP_SETTINGS, o);
  return { before };
}

/** Puts the recorded values back, but for a setting somebody changed since. */
export async function releaseCellFiles(cellRoot: string, o: KeepOptions = {}): Promise<{ putBack: Partial<Values> }> {
  const asOwner: AsOwner = o.asOwner ?? ((fn) => fn());
  const record = path.join(cellRoot, 'data', KEEP_RECORD);
  const before = readJson<{ before: Values }>(record)?.before;
  if (!before) return { putBack: {} };
  const now = valuesOf(cellRoot);
  const putBack: Partial<Values> = {};
  for (const k of KEYS) if (now[k] === KEEP_SETTINGS[k] && before[k] !== now[k]) putBack[k] = before[k];
  if (Object.keys(putBack).length) await ask(cellRoot, putBack, o);
  asOwner(() => fs.rmSync(record));
  return { putBack };
}
