// w11564: the chat pictures and attachments the split of 2026-12-25 left behind in the main portal (server/h4Files.ts).
//
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot>              counts only; writes nothing
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --missing    the same, with the names of what is nowhere
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --apply      copies them into the cell, whose clean-up it stops first
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --undo       takes the copies back, and puts the clean-up back
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --originals  lists the files both portals have (h4FreeOriginals.ts) in a plan; deletes nothing
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --free-originals <plan> <login> [batches]  deletes the main portal's of that plan, one batch (1 GB) unless told more; ends with 3 when a file was not as planned
//
// Both portals may run. Only --originals (its plan) and --free-originals write in the main portal.
import fs from 'node:fs';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { ATTACHMENT_DEFAULTS } from './attachments.ts';
import { DEFAULT_CLEANUP } from './config.ts';
import { classifySessions, listFiles } from './h4FinalFactoryCell.ts';
import { freeOriginals, originalsRemoved, planFreeOriginals, type ApplyOptions, type FreeOptions } from './h4FreeOriginals.ts';
import { copyH4Files, planH4Files, undoH4Files, type FileSide, type H4FilesOptions } from './h4Files.ts';
import { readMarker } from './h4Join.ts';
import { keepCellFiles, releaseCellFiles } from './h4KeepSettings.ts';
import { ownerOf } from './asOwner.ts';
import { splitTime } from './h4Reports.ts';
import { readTombstone } from './mediaRetention.ts';

type Sessions = Parameters<typeof classifySessions>[0];

function readJson<T>(file: string): T | undefined {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined;
}

/** The sessions a portal knows: its list, and the transcripts of those it no longer lists. */
function sessionsOf(root: string): Set<string> {
  const data = path.join(root, 'data');
  const ids = new Set((readJson<{ sessions?: { id: string }[] }>(path.join(data, 'state.json'))?.sessions ?? []).map((s) => s.id));
  const transcripts = path.join(data, 'transcripts');
  if (fs.existsSync(transcripts)) for (const f of listFiles(transcripts)) ids.add(f.replace(/\.jsonl(\.gz(\.tail)?)?$/, ''));
  return ids;
}

/** Whose each session is: as the split decided it, from the split's backup; a later one is the portal's that has it. */
export function sessionSides(hubRoot: string, cellRoot: string): (session: string) => FileSide {
  const backup = path.join(readMarker(hubRoot).dir, 'data');
  const items = readJson<{ items: WorkItem[] }>(path.join(backup, 'work.json'))?.items ?? [];
  const sessions = readJson<{ sessions: Sessions }>(path.join(backup, 'state.json'))?.sessions ?? [];
  const spend = readJson<{ sessions?: Record<string, unknown> }>(path.join(backup, 'spend.json'))?.sessions;
  const { map } = classifySessions(
    sessions,
    items.filter((w) => w.ledger === 'portal'),
    items.filter((w) => w.ledger !== 'portal'),
    spend,
  );
  const [hub, cell] = [sessionsOf(hubRoot), sessionsOf(cellRoot)];
  return (sid) => map.get(sid) ?? (cell.has(sid) ? (hub.has(sid) ? 'both' : 'ff') : hub.has(sid) ? 'hub' : 'unknown');
}

/** Report media the main portal's clean-up removed after the split, and how many of those the cell has. */
function reviewRemoved(hubRoot: string, cellRoot: string, splitAt: number) {
  const n = { removedSinceSplit: 0, inCell: 0 };
  const walk = (rel: string) => {
    const dir = path.join(hubRoot, 'review', rel);
    for (const [name, t] of Object.entries(readTombstone(dir))) {
      if (!(Date.parse(t.at) >= splitAt) || fs.existsSync(path.join(dir, name))) continue;
      n.removedSinceSplit++;
      if (fs.existsSync(path.join(cellRoot, 'review', rel, name))) n.inCell++;
    }
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(rel, e.name));
  };
  if (fs.existsSync(path.join(hubRoot, 'review'))) walk('');
  return n;
}

/** Copies among the report media of either portal, by the attachment id in the file's name: a missing attachment may be there. */
function inReview(roots: string[], ids: readonly string[]) {
  const wanted = new Set(ids);
  const found: Record<string, string> = {};
  for (const root of ids.length ? roots : []) {
    const dir = path.join(root, 'review');
    if (!fs.existsSync(dir)) continue;
    for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const id = e.isFile() ? /att_[a-z0-9]{12}(?![a-z0-9])/.exec(e.name)?.[0] : undefined;
      if (id && wanted.has(id)) found[id] ??= path.join(e.parentPath, e.name);
    }
  }
  return found;
}

/** After how many days each portal deletes attachments nobody used and pictures (0: never). */
function cleanUpDays(root: string) {
  const c = readJson<{ attachments?: { retentionDays?: number }; hostGuard?: { cleanup?: { mediaDays?: number } } }>(path.join(root, 'config', 'config.json'));
  return { attachments: c?.attachments?.retentionDays ?? ATTACHMENT_DEFAULTS.retentionDays, pictures: c?.hostGuard?.cleanup?.mediaDays ?? DEFAULT_CLEANUP.mediaDays };
}

export async function checkH4CopyFiles(hubRoot: string, cellRoot: string) {
  const { counts, missing } = await planH4Files(hubRoot, cellRoot, { ownerOf: sessionSides(hubRoot, cellRoot) });
  const { copied: _, damaged: __, ...found } = counts;
  return {
    counts: { ...found, reportMedia: reviewRemoved(hubRoot, cellRoot, splitTime(readMarker(hubRoot).dir)), cleanUpDays: { mainPortal: cleanUpDays(hubRoot), cell: cleanUpDays(cellRoot) } },
    missing,
    copiesInReview: inReview([cellRoot, hubRoot], missing.attachments),
  };
}

export const applyH4CopyFiles = (hubRoot: string, cellRoot: string, o: Omit<H4FilesOptions, 'ownerOf' | 'asOwner'> = {}) => copyH4Files(hubRoot, cellRoot, { ...o, ownerOf: sessionSides(hubRoot, cellRoot), asOwner: ownerOf(path.join(cellRoot, 'data')) });

const sides = (hubRoot: string, cellRoot: string) => ({ ownerOf: sessionSides(hubRoot, cellRoot), asOwner: ownerOf(path.join(hubRoot, 'data')), asCell: ownerOf(path.join(cellRoot, 'data')) });

export const planH4Originals = (hubRoot: string, cellRoot: string, o: Pick<FreeOptions, 'now'> = {}) => planFreeOriginals(hubRoot, cellRoot, { ...o, ...sides(hubRoot, cellRoot) });

export const freeH4Originals = (hubRoot: string, cellRoot: string, o: Omit<ApplyOptions, 'ownerOf' | 'asOwner' | 'asCell'>) => freeOriginals(hubRoot, cellRoot, { ...o, ...sides(hubRoot, cellRoot) });

const ONLY_COPY = "Final Factory's portal goes on deleting nothing for its age: it has the only copy of files free-originals removed from the main portal";

async function main(argv: string[]) {
  const flags = argv.filter((a) => a.startsWith('-'));
  const pos = argv.filter((a) => !a.startsWith('-'));
  const free = flags[0] === '--free-originals';
  const [, , plan, by, batches = '1'] = pos;
  const count = free ? pos.length === 4 || pos.length === 5 : pos.length === 2;
  if (!count || (free && !/^[1-9]\d{0,3}$/.test(batches)) || flags.length > 1 || (flags[0] && !['--apply', '--undo', '--missing', '--originals', '--free-originals'].includes(flags[0]))) {
    console.error('Usage: node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> [--missing | --apply | --undo | --originals | --free-originals <plan> <login> [batches]]');
    process.exit(2);
  }
  const [hub, cell] = pos.slice(0, 2).map((p) => path.resolve(p));
  let out: object;
  if (flags[0] === '--undo') {
    readMarker(hub);
    const asOwner = ownerOf(path.join(cell, 'data'));
    // The copies first: they do not depend on the cell's portal running.
    const undone = undoH4Files(hub, cell, { asOwner, asHub: ownerOf(path.join(hub, 'data')) });
    console.error(`h4CopyFiles: taken back: ${JSON.stringify(undone)}`);
    out = { action: 'undo-copy-files', ...undone, settings: originalsRemoved(hub) ? { kept: ONLY_COPY } : await releaseCellFiles(cell, { asOwner }) };
  } else if (flags[0] === '--apply') {
    readMarker(hub);
    const settings = await keepCellFiles(cell, { asOwner: ownerOf(path.join(cell, 'data')) });
    out = { action: 'copy-files', settings, ...(await applyH4CopyFiles(hub, cell)) };
  } else if (flags[0] === '--originals') {
    out = { action: 'free-originals', ...(await planH4Originals(hub, cell)) };
  } else if (free) {
    const done = await freeH4Originals(hub, cell, { plan, by, batches: Number(batches) });
    if (done.stopped) {
      console.error(`h4CopyFiles: stopped at ${done.stopped.file}: ${done.stopped.why}. Nothing after it was deleted`);
      process.exitCode = 3;
    }
    out = { action: 'free-originals', ok: !done.stopped, ...done };
  } else {
    const { counts, missing, copiesInReview } = await checkH4CopyFiles(hub, cell);
    out = { action: 'check-files', ...counts, ...(flags[0] ? { missing, copiesInReview } : {}) };
  }
  console.log(JSON.stringify({ ok: true, ...out }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`h4CopyFiles: ${(e as Error).message}`);
    process.exit(1);
  }
}
