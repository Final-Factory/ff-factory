// w11551: the main portal's own reports, back from the Final Factory cell. The split of 2026-12-25 read a report's request
// from a file no report has, so it sent every report to the cell.
//
//   node server/h4Reports.ts <hubRoot> <ffCellRoot>            counts only; writes nothing
//   node server/h4Reports.ts <hubRoot> <ffCellRoot> --apply    copies them into the hub
//
// It only adds: a report the hub has is never touched, and the cell keeps its copies (h4Join.ts knows the pairs). Both
// portals may run: each report takes its place whole by one rename, under a number given out before the split, which the
// hub never gives again. The portal reads its reports when it starts, so they show after its next start.
// The split's backup holds no reports; it says whose each request was.
import fs from 'node:fs';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { listDirs, readReportFile, reportSide, type ReportFileRaw } from './h4FinalFactoryCell.ts';
import { H4JoinRefusal, readMarker, sameReport } from './h4Join.ts';
import { REPORT_ID } from './reports.ts';

/** In the hub's data once reports were restored: which, so that it can be undone by deleting those folders. */
export const RESTORED_FILE = 'h4-reports-restored.json';
const STAGE_PREFIX = '.restore-';
/** Disk space that must stay free after the copy. */
export const KEEP_FREE_BYTES = 2 * 1024 ** 3;

export interface H4ReportsCounts {
  hubNow: number;
  cellNow: number;
  /** The cell's, filed after the split: its own. */
  cellSinceSplit: number;
  /** The cell's from before the split that are Final Factory's. */
  cellOwn: number;
  toRestore: number;
  /** Of toRestore: the request is no longer in the ledger, so its title decided. */
  toRestoreByTitle: number;
  alreadyBack: number;
  /** The hub has another report under that number: the hub's stays, the cell's is not copied. */
  numberTaken: number;
  /** No readable report.json, or something in the folder that is not a plain file: not copied. */
  unreadable: number;
  bytes: number;
  restored: number;
}

interface PlanFile {
  rel: string;
  size: number;
}

export function splitTime(backupDir: string): number {
  const m = /^h4-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(path.basename(backupDir));
  if (!m) throw new H4JoinRefusal(`the split's backup folder ${path.basename(backupDir)} does not say when the split was`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

/** A report's files, or undefined when anything in the folder is neither a plain file nor its media/ folder. */
function reportFiles(dir: string): PlanFile[] | undefined {
  const out: PlanFile[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile()) out.push({ rel: e.name, size: fs.lstatSync(path.join(dir, e.name)).size });
    else if (e.isDirectory() && e.name === 'media') {
      for (const m of fs.readdirSync(path.join(dir, 'media'), { withFileTypes: true })) {
        if (!m.isFile()) return undefined;
        out.push({ rel: path.join('media', m.name), size: fs.lstatSync(path.join(dir, 'media', m.name)).size });
      }
    } else return undefined;
  }
  return out;
}

function plan(hubRoot: string, cellRoot: string) {
  const base = readMarker(hubRoot);
  const at = splitTime(base.dir);
  const work = JSON.parse(fs.readFileSync(path.join(base.dir, 'data', 'work.json'), 'utf8')) as { items: WorkItem[] };
  const hubIds = new Set(work.items.filter((w) => w.ledger === 'portal').map((w) => w.id));
  const ffIds = new Set(work.items.filter((w) => w.ledger !== 'portal').map((w) => w.id));
  const [hubReports, cellReports] = [hubRoot, cellRoot].map((r) => path.join(r, 'data', 'reports'));
  const ids = (dir: string) => listDirs(dir).filter((d) => REPORT_ID.test(d));
  const hubHas = new Set(ids(hubReports));
  const cellHas = ids(cellReports);
  const n: H4ReportsCounts = { hubNow: hubHas.size, cellNow: cellHas.length, cellSinceSplit: 0, cellOwn: 0, toRestore: 0, toRestoreByTitle: 0, alreadyBack: 0, numberTaken: 0, unreadable: 0, bytes: 0, restored: 0 };
  const todo: { id: string; files: PlanFile[] }[] = [];
  for (const id of cellHas) {
    const dir = path.join(cellReports, id);
    const f: ReportFileRaw | undefined = readReportFile(dir);
    const created = Date.parse(f?.createdAt ?? '');
    if (!f || f.id !== id || !f.workId || Number.isNaN(created)) {
      n.unreadable++;
      continue;
    }
    if (created > at) {
      n.cellSinceSplit++;
      continue;
    }
    if (reportSide(f, hubIds, ffIds) === 'ff') {
      n.cellOwn++;
      continue;
    }
    if (hubHas.has(id)) {
      if (sameReport(path.join(hubReports, id), dir)) n.alreadyBack++;
      else n.numberTaken++;
      continue;
    }
    const files = reportFiles(dir);
    const last = f.history?.at(-1)?.n;
    if (!files || !files.some((x) => x.rel === `rev-${last}.md`)) {
      n.unreadable++;
      continue;
    }
    todo.push({ id, files });
    n.toRestore++;
    if (!hubIds.has(f.workId)) n.toRestoreByTitle++;
    n.bytes += files.reduce((s, x) => s + x.size, 0);
  }
  const seq = (JSON.parse(fs.readFileSync(path.join(hubReports, 'seq.json'), 'utf8')) as { seq?: number }).seq ?? 0;
  const highest = Math.max(0, ...todo.map((t) => Number(t.id.slice(1))));
  if (seq < highest) throw new H4JoinRefusal(`the hub's report counter (${seq}) is below a report to restore (${highest}): the hub could give that number to a new report`);
  return { todo, counts: n, hubReports, cellReports };
}

/** Counts what a restore would do; writes nothing. */
export const planH4Reports = (hubRoot: string, cellRoot: string): H4ReportsCounts => plan(hubRoot, cellRoot).counts;

/**
 * Runs `fn` as the account that owns `dir`: root reads one portal's files, but writes into the other's folders,
 * which that account could have put links in, only with that account's rights.
 */
export function ownerOf(dir: string): <T>(fn: () => T) => T {
  const { uid, gid } = fs.statSync(dir);
  if (process.geteuid?.() !== 0 || uid === 0) return (fn) => fn();
  return (fn) => {
    // Root's other groups too: with them a file could be read that the account itself cannot.
    const groups = process.getgroups!();
    process.setgroups!([gid]);
    process.setegid!(gid);
    process.seteuid!(uid);
    try {
      return fn();
    } finally {
      process.seteuid!(0);
      process.setegid!(0);
      process.setgroups!(groups);
    }
  };
}

export function copyFile(src: string, dst: string, asOwner: <T>(fn: () => T) => T) {
  const from = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(from);
    if (!st.isFile()) throw new Error(`${path.basename(src)} is not a plain file`);
    asOwner(() => {
      const to = fs.openSync(dst, 'wx', 0o600);
      try {
        const buf = Buffer.alloc(1 << 20);
        for (let n = fs.readSync(from, buf); n > 0; n = fs.readSync(from, buf)) fs.writeFileSync(to, buf.subarray(0, n));
        fs.fchmodSync(to, st.mode & 0o777);
        fs.futimesSync(to, st.atime, st.mtime);
        fs.fsyncSync(to);
      } finally {
        fs.closeSync(to);
      }
    });
  } finally {
    fs.closeSync(from);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Copies the hub's own reports back from the cell. Run again after a cut-off run, it does what is left. */
export function restoreH4Reports(hubRoot: string, cellRoot: string, now = new Date()): H4ReportsCounts {
  const { todo, counts, hubReports, cellReports } = plan(hubRoot, cellRoot);
  if (!todo.length) return counts;
  const disk = fs.statfsSync(hubReports);
  const free = disk.bavail * disk.bsize;
  if (free < counts.bytes + KEEP_FREE_BYTES) throw new H4JoinRefusal(`the reports take ${counts.bytes} bytes and the disk has ${free} free: ${KEEP_FREE_BYTES} must stay free`);
  const asOwner = ownerOf(hubReports);
  const stage = path.join(hubReports, `${STAGE_PREFIX}${process.pid}`);
  asOwner(() => {
    for (const d of listDirs(hubReports)) {
      const pid = d.startsWith(STAGE_PREFIX) ? Number(d.slice(STAGE_PREFIX.length)) : 0;
      if (pid && (pid === process.pid || !alive(pid))) fs.rmSync(path.join(hubReports, d), { recursive: true, force: true });
    }
    fs.mkdirSync(stage, { mode: 0o700 });
  });
  try {
    // Named before any takes its place: a run cut off half way can be undone too.
    asOwner(() => {
      const file = path.join(hubRoot, 'data', RESTORED_FILE);
      const runs = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { runs: unknown[] }).runs : [];
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ runs: [...runs, { at: now.toISOString(), ids: todo.map((t) => t.id) }] }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    });
    for (const { id, files } of todo) {
      const [src, tmp] = [path.join(cellReports, id), path.join(stage, id)];
      asOwner(() => fs.mkdirSync(path.join(tmp, 'media'), { recursive: true }));
      for (const f of files) copyFile(path.join(src, f.rel), path.join(tmp, f.rel), asOwner);
      asOwner(() => {
        // A rename onto a folder that has files fails, so even a report that came in just now stays.
        fs.renameSync(tmp, path.join(hubReports, id));
      });
      counts.restored++;
    }
  } finally {
    asOwner(() => fs.rmSync(stage, { recursive: true, force: true }));
  }
  return counts;
}

function main(argv: string[]) {
  const apply = argv.includes('--apply');
  const pos = argv.filter((a) => a !== '--apply');
  if (pos.length !== 2 || pos.some((p) => p.startsWith('-'))) {
    console.error('Usage: node server/h4Reports.ts <hubRoot> <ffCellRoot> [--apply]');
    process.exit(2);
  }
  const [hub, cell] = pos.map((p) => path.resolve(p));
  const counts = apply ? restoreH4Reports(hub, cell) : planH4Reports(hub, cell);
  console.log(JSON.stringify({ ok: true, action: apply ? 'restore-reports' : 'check-reports', ...counts }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`h4Reports: ${(e as Error).message}`);
    process.exit(1);
  }
}
