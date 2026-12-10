// The w8945 migration (docs/multi-project.md §8.1 H3): FF Factory's own requests, filed in the hub's one ledger before the
// portal had a ledger of its own, move to the portal's ledger (WorkItem.ledger 'portal'). A move is one field on the
// request: its id, notes, log, chats (sessionIds and their transcripts), timers and wakes stay where they are, so nothing
// can be lost; the counts before and after prove it. It runs once, on the first start of a portal with w8945: it copies
// work.json, timers.json, wakes.json and state.json to data/backups/w8945-<time>/ first, writes the dry run (every request
// it moves, and why) with the counts to data/w8945-portal-ledger.md, then moves them and adds the counts after.
//
// Run by hand on a copy, it changes nothing unless told to:
//   node server/w8945PortalLedger.ts <data folder>            the dry run: the report on stdout, nothing written
//   node server/w8945PortalLedger.ts <data folder> --apply    on a COPY of a data folder only (the portal keeps its
//                                                             ledger in memory and would write over it)
import fs from 'node:fs';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { namesPortal, isPortalRepo, repoSlugOf } from '../shared/portalWork.ts';
import { logLine } from './work.ts';

/** Where the report goes, and the mark that it ran. */
export const W8945_REPORT = 'w8945-portal-ledger.md';
/** The files copied aside before anything moves. */
export const W8945_BACKED_UP = ['work.json', 'timers.json', 'wakes.json', 'state.json'] as const;

export type MoveWhy = 'repo' | 'title';

/** One request the migration moves to the portal's ledger. */
export interface PortalMove {
  id: string;
  title: string;
  status: string;
  why: MoveWhy;
}

/**
 * Which requests are FF Factory's own: its repo is FF Factory's (Final-Factory/ff-factory), or it names no repository of
 * ours and its title names FF Factory. A brief that only mentions FF Factory is not enough (a game request often does):
 * those are listed in the report for a person to read, and stay. Already in a ledger: left as it is.
 */
export function planPortalLedger(items: readonly WorkItem[], gameRepo?: string): { moves: PortalMove[]; mentions: PortalMove[] } {
  const game = repoSlugOf(gameRepo);
  const moves: PortalMove[] = [];
  const mentions: PortalMove[] = [];
  for (const w of items) {
    if (w.ledger) continue;
    const row = (why: MoveWhy): PortalMove => ({ id: w.id, title: w.title, status: w.status, why });
    if (isPortalRepo(w.repo)) {
      moves.push(row('repo'));
      continue;
    }
    const slug = repoSlugOf(w.repo);
    const ours = !!slug && (slug.startsWith('final-factory/') || slug === game);
    if (ours) continue;
    if (namesPortal(w.title)) moves.push(row('title'));
    else if (namesPortal(`${w.brief}\n${w.constraints ?? ''}`)) mentions.push(row('title'));
  }
  return { moves, mentions };
}

/** What the migration must keep: counted before and after. */
export interface LedgerCounts {
  requests: number;
  portal: number;
  project: number;
  notes: number;
  logLines: number;
  sessions: number;
  transcripts: number;
  timers: number;
  timersOnRequests: number;
  wakes: number;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The counts of `items` and of the data folder's timers, wakes and transcripts. */
export function ledgerCounts(items: readonly WorkItem[], dataDir: string): LedgerCounts {
  const ids = new Set(items.map((w) => w.id));
  const sessions = new Set(items.flatMap((w) => w.sessionIds ?? []));
  const tdir = path.join(dataDir, 'transcripts');
  const timersFile = readJson(path.join(dataDir, 'timers.json')) as { timers?: { workIds?: string[] }[] } | undefined;
  const timers = Array.isArray(timersFile?.timers) ? timersFile.timers : [];
  const wakes = readJson(path.join(dataDir, 'wakes.json'));
  return {
    requests: items.length,
    portal: items.filter((w) => w.ledger === 'portal').length,
    project: items.filter((w) => w.ledger !== 'portal').length,
    notes: items.reduce((n, w) => n + (w.notes?.length ?? 0), 0),
    logLines: items.reduce((n, w) => n + (w.log?.length ?? 0), 0),
    sessions: sessions.size,
    transcripts: [...sessions].filter((s) => fs.existsSync(path.join(tdir, `${s}.jsonl`))).length,
    timers: timers.length,
    timersOnRequests: timers.filter((t) => (t.workIds ?? []).some((id) => ids.has(id))).length,
    wakes: wakes && typeof wakes === 'object' ? Object.keys(wakes).length : 0,
  };
}

const COUNT_LABEL: Record<keyof LedgerCounts, string> = {
  requests: 'Requests',
  portal: "In the portal's ledger",
  project: "In the project's ledger",
  notes: 'Notes',
  logLines: 'Log lines',
  sessions: 'Chats (sessions) on requests',
  transcripts: 'Their transcripts on disk',
  timers: 'Timers',
  timersOnRequests: 'Timers on requests',
  wakes: 'Wakes',
};

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** The dry run as Markdown: every move with its reason, the mentions that stay, and the counts. */
export function dryRunReport(o: { at: string; moves: PortalMove[]; mentions: PortalMove[]; before: LedgerCounts; after?: LedgerCounts; backup?: string }): string {
  const lines = [`# w8945: FF Factory's requests move to the portal's ledger (${o.at})`, ''];
  lines.push(`A move sets one field on the request (\`ledger: portal\`); its id, notes, log, chats, timers and wakes stay as they are.`);
  if (o.backup) lines.push('', `Backup before anything moved: \`${o.backup}\` (${W8945_BACKED_UP.join(', ')}).`);
  lines.push('', `## Moves (${o.moves.length})`, '');
  if (o.moves.length) {
    lines.push('| Request | Status | Why | Title |', '| --- | --- | --- | --- |');
    for (const m of o.moves) lines.push(`| ${m.id} | ${m.status} | ${m.why === 'repo' ? 'repo is FF Factory' : 'title names FF Factory'} | ${cell(m.title)} |`);
  } else lines.push('None.');
  lines.push('', `## Mention FF Factory only in their brief: they stay (${o.mentions.length})`, '');
  lines.push(o.mentions.length ? o.mentions.map((m) => `- ${m.id} (${m.status}): ${cell(m.title)}`).join('\n') : 'None.');
  lines.push('', '## Counts', '', `| What | Before |${o.after ? ' After |' : ''}`, `| --- | --- |${o.after ? ' --- |' : ''}`);
  for (const k of Object.keys(COUNT_LABEL) as (keyof LedgerCounts)[]) lines.push(`| ${COUNT_LABEL[k]} | ${o.before[k]} |${o.after ? ` ${o.after[k]} |` : ''}`);
  if (o.after) lines.push('', countsProblem(o.before, o.after, o.moves.length) ?? `Nothing lost: every count is the same, but the ${o.moves.length} moved from the project's ledger to the portal's and one log line on each.`);
  return `${lines.join('\n')}\n`;
}

/** Why the counts after a move of `moved` requests are wrong, or undefined: only the ledgers' split and one log line each change. */
export function countsProblem(before: LedgerCounts, after: LedgerCounts, moved: number): string | undefined {
  const want: LedgerCounts = { ...before, portal: before.portal + moved, project: before.project - moved, logLines: before.logLines + moved };
  const off = (Object.keys(want) as (keyof LedgerCounts)[]).filter((k) => want[k] !== after[k]);
  return off.length ? `COUNTS DIFFER: ${off.map((k) => `${COUNT_LABEL[k]} ${after[k]} (expected ${want[k]})`).join(', ')}.` : undefined;
}

/** Copy the ledger's files aside; answers the folder. */
export function backupLedger(dataDir: string, at: string): string {
  const dir = path.join(dataDir, 'backups', `w8945-${at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of W8945_BACKED_UP) {
    const from = path.join(dataDir, f);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, f));
  }
  return dir;
}

export interface PortalLedgerDeps {
  dataDir: string;
  gameRepo?: string;
  items: () => WorkItem[];
  /** Set the request's ledger, add the log line (moveOne), and save it. */
  move: (id: string, line: string) => void;
  /** Write the ledger to disk now (Store.flush), so the counts after read what is saved. */
  flush?: () => void;
  now?: () => Date;
  log?: (line: string) => void;
}

/** The startup migration: once (its report is its mark), never in a cell. Answers the report, or undefined when it did not run. */
export function runPortalLedgerMigration(d: PortalLedgerDeps): string | undefined {
  const marker = path.join(d.dataDir, W8945_REPORT);
  if (fs.existsSync(marker)) return undefined;
  const at = (d.now ?? (() => new Date()))().toISOString();
  const items = d.items();
  const { moves, mentions } = planPortalLedger(items, d.gameRepo);
  const before = ledgerCounts(items, d.dataDir);
  const backup = backupLedger(d.dataDir, at);
  // The dry run is on disk before anything moves: a crash half way leaves the plan and the backup to read.
  fs.writeFileSync(`${marker}.dry-run`, dryRunReport({ at, moves, mentions, before, backup }));
  for (const m of moves) d.move(m.id, `w8945: moved to the portal's ledger (${m.why === 'repo' ? 'its repo is FF Factory' : 'its title names FF Factory'}); its id, notes, chats and timers are unchanged`);
  d.flush?.();
  const after = ledgerCounts(d.items(), d.dataDir);
  const report = dryRunReport({ at, moves, mentions, before, after, backup });
  fs.writeFileSync(marker, report);
  const problem = countsProblem(before, after, moves.length);
  (d.log ?? console.log)(`w8945: ${moves.length} request${moves.length === 1 ? '' : 's'} moved to the portal's ledger (${path.basename(backup)} backed up first; ${marker})${problem ? `; ${problem}` : ''}`);
  return report;
}

/**
 * The move itself: the ledger and one log line, nothing else. Not Orchestrators.ledgerEdit: its stamp keeps 40 log lines
 * and changes gates and updatedAt; this drops no line (the next stamp trims as it always does) and keeps updatedAt.
 */
export function moveOne(w: WorkItem, line: string, now: Date): void {
  w.ledger = 'portal';
  w.log = [...(w.log ?? []), logLine(now, line)];
}

/** The hand-run form, on a data folder's files: the dry run, or (`apply`, on a copy) the move itself. */
export function runOnFolder(dataDir: string, apply: boolean, gameRepo?: string): string {
  const file = path.join(dataDir, 'work.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { seq: number; items: WorkItem[] };
  if (!apply) {
    const { moves, mentions } = planPortalLedger(saved.items, gameRepo);
    return dryRunReport({ at: new Date().toISOString(), moves, mentions, before: ledgerCounts(saved.items, dataDir) });
  }
  return (
    runPortalLedgerMigration({
      dataDir,
      gameRepo,
      items: () => saved.items,
      move: (id, line) => {
        moveOne(saved.items.find((x) => x.id === id)!, line, new Date());
      },
      flush: () => fs.writeFileSync(file, JSON.stringify(saved)),
    }) ?? `Already ran: ${path.join(dataDir, W8945_REPORT)} exists.`
  );
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`) {
  const [dir, flag] = process.argv.slice(2);
  if (!dir) {
    console.error('usage: node server/w8945PortalLedger.ts <data folder> [--apply]   (--apply on a copy only)');
    process.exit(2);
  }
  process.stdout.write(runOnFolder(dir, flag === '--apply', process.env.FFF_GAME_REPO));
}
