// w11564: the chat pictures and attachments the split of 2026-12-25 left behind in the main portal (server/h4Files.ts).
//
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot>              counts only; writes nothing
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --missing    the same, with the names of what is nowhere
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --removed [--archive-list]
//                                                    also names what the main portal's clean-up removed since the split;
//                                                    --archive-list: compared with the names on standard input
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --apply      copies them into the cell, whose clean-up it stops first
//   node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> --undo       takes the copies back, and puts the clean-up back
//
// Both portals may run. The main portal is only read.
import fs from 'node:fs';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { ATTACHMENT_DEFAULTS } from './attachments.ts';
import { DEFAULT_CLEANUP } from './config.ts';
import { classifySessions, listFiles } from './h4FinalFactoryCell.ts';
import { copyH4Files, planH4Files, undoH4Files, type FileSide, type H4FilesOptions } from './h4Files.ts';
import { readMarker } from './h4Join.ts';
import { keepCellFiles, releaseCellFiles } from './h4KeepSettings.ts';
import { ownerOf, splitTime } from './h4Reports.ts';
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

/** A file the main portal's clean-up removed after the split, and does not have again. */
interface Removed {
  /** Its path below uploads/ or review/. */
  file: string;
  at: string;
  inCell: boolean;
}

function removedBelow(hubDir: string, cellDir: string, splitAt: number): Removed[] {
  const out: Removed[] = [];
  const walk = (rel: string) => {
    const dir = path.join(hubDir, rel);
    for (const [name, t] of Object.entries(readTombstone(dir))) {
      if (!(Date.parse(t.at) >= splitAt) || fs.existsSync(path.join(dir, name))) continue;
      out.push({ file: path.posix.join(rel, name), at: t.at, inCell: fs.existsSync(path.join(cellDir, rel, name)) });
    }
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(path.posix.join(rel, e.name));
  };
  if (fs.existsSync(hubDir)) walk('');
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** The pictures an archive's list of names holds, as `<session>/<file>`, whatever folder the archive was made from. */
function archivedPictures(list: string): Set<string> {
  return new Set([...list.matchAll(/(?:^|\/)uploads\/([^/\r\n]+\/[^/\r\n]+?)\r?$/gm)].map((m) => m[1]));
}

/** After how many days each portal deletes attachments nobody used and pictures (0: never). */
function cleanUpDays(root: string) {
  const c = readJson<{ attachments?: { retentionDays?: number }; hostGuard?: { cleanup?: { mediaDays?: number } } }>(path.join(root, 'config', 'config.json'));
  return { attachments: c?.attachments?.retentionDays ?? ATTACHMENT_DEFAULTS.retentionDays, pictures: c?.hostGuard?.cleanup?.mediaDays ?? DEFAULT_CLEANUP.mediaDays };
}

/**
 * `archiveList`: the names in a backup's archives, one per line. `removed`: what the main portal's clean-up removed since
 * the split; a chat picture with whose it is, whether Final Factory's data shows it and whether that list has it.
 */
export function checkH4CopyFiles(hubRoot: string, cellRoot: string, archiveList?: string) {
  const sideOf = sessionSides(hubRoot, cellRoot);
  const { counts, missing, isNamed } = planH4Files(hubRoot, cellRoot, { ownerOf: sideOf });
  const { copied: _, damaged: __, ...found } = counts;
  const splitAt = splitTime(readMarker(hubRoot).dir);
  const gone = (what: string) => removedBelow(path.join(hubRoot, what), path.join(cellRoot, what), splitAt);
  const archived = archiveList === undefined ? undefined : archivedPictures(archiveList);
  const pictures = gone('data/uploads').map((r) => ({
    ...r,
    owner: sideOf(r.file.split('/')[0]),
    named: isNamed(r.file.replace(/\.[^./]+$/, '')),
    ...(archived ? { inArchive: archived.has(r.file) } : {}),
  }));
  const reportMedia = gone('review');
  const tally = (list: typeof pictures) => ({
    removed: list.length,
    inCell: list.filter((r) => r.inCell).length,
    ...(archived ? { inArchive: list.filter((r) => r.inArchive).length, nowhere: list.filter((r) => !r.inCell && !r.inArchive).length } : {}),
  });
  const removedSinceSplit = {
    ...(archived ? { archiveNames: archived.size } : {}),
    pictures: { ...tally(pictures), finalFactorys: tally(pictures.filter((r) => r.owner === 'ff' || r.owner === 'both')), named: tally(pictures.filter((r) => r.named)) },
    reportMedia: { removed: reportMedia.length, inCell: reportMedia.filter((r) => r.inCell).length },
  };
  return {
    counts: { ...found, removedSinceSplit, cleanUpDays: { mainPortal: cleanUpDays(hubRoot), cell: cleanUpDays(cellRoot) } },
    missing,
    removed: { pictures, reportMedia },
  };
}

export const applyH4CopyFiles = (hubRoot: string, cellRoot: string, o: Omit<H4FilesOptions, 'ownerOf' | 'asOwner'> = {}) => copyH4Files(hubRoot, cellRoot, { ...o, ownerOf: sessionSides(hubRoot, cellRoot), asOwner: ownerOf(path.join(cellRoot, 'data')) });

async function main(argv: string[]) {
  const flags = argv.filter((a) => a.startsWith('-'));
  const pos = argv.filter((a) => !a.startsWith('-'));
  if (pos.length !== 2 || !['', '--missing', '--removed', '--removed --archive-list', '--apply', '--undo'].includes(flags.join(' '))) {
    console.error('Usage: node server/h4CopyFiles.ts <hubRoot> <ffCellRoot> [--missing | --removed [--archive-list] | --apply | --undo]');
    process.exit(2);
  }
  const [hub, cell] = pos.map((p) => path.resolve(p));
  let out: object;
  if (flags[0] === '--undo') {
    readMarker(hub);
    const asOwner = ownerOf(path.join(cell, 'data'));
    // The copies first: they do not depend on the cell's portal running.
    const undone = undoH4Files(cell, { asOwner });
    console.error(`h4CopyFiles: taken back: ${JSON.stringify(undone)}`);
    out = { action: 'undo-copy-files', ...undone, settings: await releaseCellFiles(cell, { asOwner }) };
  } else if (flags[0] === '--apply') {
    readMarker(hub);
    const settings = await keepCellFiles(cell, { asOwner: ownerOf(path.join(cell, 'data')) });
    out = { action: 'copy-files', settings, ...applyH4CopyFiles(hub, cell) };
  }
  else {
    const list = flags[1] ? fs.readFileSync(0, 'utf8') : undefined;
    const { counts, missing, removed } = checkH4CopyFiles(hub, cell, list);
    if (list !== undefined && !counts.removedSinceSplit.archiveNames) throw new Error('the list on standard input names no file below uploads/');
    // The names go to a file as a rule: the counts are then still seen.
    if (flags[0] === '--removed') console.error(JSON.stringify(counts, null, 2));
    out = { action: 'check-files', ...counts, ...(flags[0] ? { missing } : {}), ...(flags[0] === '--removed' ? { removed } : {}) };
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
