// w11547: the way back from the H4 split (server/h4FinalFactoryCell.ts --join, run by `fffctl migrate-h4 rollback`): the
// hub's data and the Final Factory cell's, both written since the split, in one portal again.
//
// - Nothing is guessed. Every file is read strictly; the split's own backup says what each side was given, so a change, a
//   deletion and growth on both sides are told apart (server/h4Rejoin.ts). What cannot be joined safely refuses, and a
//   refusal has changed nothing.
// - Ids both sides gave out since the split both stay: the hub's keep their number, the cell's get the next free one, in
//   every file of the cell's that names them.
// - Nothing is overwritten. All new files are made in <hubRoot>/.h4-join-<stamp>/new first; then each one takes its place by
//   a rename, with the file it replaces kept in .h4-join-<stamp>/old. A run that was cut off is taken back by the next one,
//   which starts over. No file is written in place: the caller's undo is a hard-link snapshot. The cell's folder is only read.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { WorkItem } from '../shared/types.ts';
import { HUB_PROJECT } from './auth.ts';
import { FF_ONLY_DATA_FILES, H4_REPORT, buildSplitData, listDirs, listFiles, readReportFile, splitHubConfig, splitSpend, type AgyOwner, type StateFileRaw, type StateRecord, type VaultEntryRaw, type VaultFileRaw } from './h4FinalFactoryCell.ts';
import { COPIED_FILE, FREED_SUFFIX } from './h4Files.ts';
import { KEEP_RECORD, KEEP_REQUEST } from './h4KeepSettings.ts';
import { ownerOf } from './h4Reports.ts';
import { H4JoinRefusal, isObj, joinTranscripts, newerSide, rejoin, rewriteJson, rewriter, unionLines, type Prefer, type RejoinCtx, type Renumbered } from './h4Rejoin.ts';
import { lockMedia, MEDIA_LOCK } from './mediaLock.ts';
import { readTombstone, TOMBSTONE } from './mediaRetention.ts';
import { numbersProblem, type ProjectNumbers } from './requestNumbers.ts';
import { checkState } from './store.ts';

export { H4JoinRefusal } from './h4Rejoin.ts';

export interface H4JoinResult {
  mergedWork: number;
  mergedSessions: number;
  mergedVault: number;
  mergedReports: number;
  /** Ids both sides gave out since the split: the cell's `from` is now `to`; the hub's `from` stays. */
  renumbered: { requests: Renumbered[]; reports: Renumbered[] };
  /** Where both sides changed one thing and one side's was taken: file and field names, never contents. The other is in `kept`. */
  conflicts: string[];
  /** Config keys whose value the cell had changed, now the hub's. */
  configFromCell: string[];
  /** What the cell has that is its own (sign-ins, caches, update state) and stays in its folder. */
  leftInCell: string[];
  files: { added: number; replaced: number };
  /** The replaced files, under <hubRoot>. */
  kept: string;
}

export interface H4JoinOptions {
  /** Both folders are copies: the portals the originals belong to may run. */
  onCopy?: boolean;
  now?: Date;
  /** The caller's hard-link snapshot of config/ and data/: names this join for undoH4Join. */
  snapshot?: string;
  /** Tests: called after each file took its place. */
  onStep?: (done: number, total: number) => void;
}

const STAGE_PREFIX = '.h4-join-';
/** What the caller's own snapshot puts back (fff-migrate-h4 UNDO_PARTS). */
const SNAPSHOT_PARTS = ['config', 'data'];
const MARKER = `data/${H4_REPORT}`;

/** Copied or made on both sides with no copy in the split's backup; read by several modules, so joined by shape. */
const UNION_JSON = [
  ...FF_ONLY_DATA_FILES.filter((f) => f.endsWith('.json')),
  'usage.json',
  'quota-history.json',
  'send-queue.json',
  'unreported-sends.json',
  'resume.json',
  'attachments/index.json',
];
const OR_FLAGS = new Set(['intake.json', 'resume.json', 'ledger.json']);
/** Folders of append-only logs, one per machine or month. */
const LOG_DIRS = ['spend-turns', 'usage-history', 'throttle', 'cleanup'];

// ---------------------------------------------------------------- reading

function readStrict<T>(file: string, what: string): T | undefined {
  if (!fs.existsSync(file)) {
    // The portal would restore it from there (server/durable.ts): until it has, the newest state is not in the file's place.
    if (fs.existsSync(`${file}.1`)) throw new H4JoinRefusal(`${what} is missing, but an older generation of it is there: start that portal once so it restores the file, or put it back`);
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    throw new H4JoinRefusal(`${what} cannot be read as JSON`);
  }
}

const mtime = (f: string) => fs.statSync(f).mtimeMs;
const exists = (f: string) => fs.lstatSync(f, { throwIfNoEntry: false }) !== undefined;

/** Whether two files agree over the shorter one's length, and their sizes. */
function samePrefix(a: string, b: string): { same: boolean; a: number; b: number } {
  const [fa, fb] = [fs.openSync(a, 'r'), fs.openSync(b, 'r')];
  try {
    const [sa, sb] = [fs.fstatSync(fa).size, fs.fstatSync(fb).size];
    const size = 1 << 20;
    const [ba, bb] = [Buffer.alloc(size), Buffer.alloc(size)];
    for (let at = 0; at < Math.min(sa, sb); at += size) {
      const n = Math.min(size, Math.min(sa, sb) - at);
      fs.readSync(fa, ba, 0, n, at);
      fs.readSync(fb, bb, 0, n, at);
      if (ba.compare(bb, 0, n, 0, n) !== 0) return { same: false, a: sa, b: sb };
    }
    return { same: true, a: sa, b: sb };
  } finally {
    fs.closeSync(fa);
    fs.closeSync(fb);
  }
}

// ---------------------------------------------------------------- staging and taking places

interface Op {
  rel: string;
  act: 'put' | 'del';
  /** The staged file's inode: only the file this join put there is ever taken back. */
  ino?: string;
}

interface Journal {
  phase: 'placing' | 'done' | 'undone';
  /** The inodes of config/ and data/ when the join began: another one now means the caller's snapshot is back in place. */
  parts: Record<string, string>;
  ops: Op[];
  /** Folders that were not there before, parents first. */
  dirs: string[];
  snapshot?: string;
}

const inoOf = (f: string) => fs.lstatSync(f, { bigint: true, throwIfNoEntry: false })?.ino.toString();

function writeSynced(file: string, text: string) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  fs.writeSync(fd, text);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
}

class Stage {
  readonly name: string;
  readonly dir: string;
  readonly added = new Set<string>();
  readonly replaced = new Set<string>();
  private readonly puts = new Set<string>();
  private readonly dels = new Set<string>();
  readonly hubRoot: string;

  constructor(hubRoot: string, stamp: string) {
    this.hubRoot = hubRoot;
    this.name = `${STAGE_PREFIX}${stamp}`;
    this.dir = path.join(hubRoot, this.name);
    fs.mkdirSync(path.join(this.dir, 'new'), { recursive: true, mode: 0o700 });
  }

  /** The path to write `rel`'s new content to. */
  put(rel: string): string {
    this.puts.add(rel);
    this.dels.delete(rel);
    (exists(path.join(this.hubRoot, rel)) ? this.replaced : this.added).add(rel);
    const f = path.join(this.dir, 'new', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    return f;
  }

  unput(rel: string) {
    for (const s of [this.puts, this.added, this.replaced]) s.delete(rel);
    fs.rmSync(path.join(this.dir, 'new', rel), { force: true });
  }

  text(rel: string, text: string, from?: string) {
    const f = this.put(rel);
    fs.writeFileSync(f, text, { mode: from ? fs.statSync(from).mode & 0o777 : 0o600 });
    if (from) fs.utimesSync(f, fs.statSync(from).atime, fs.statSync(from).mtime);
  }

  json(rel: string, v: unknown) {
    this.text(rel, `${JSON.stringify(v, null, 2)}\n`);
    // Older generations of what was replaced would bring one side's data back should the new file ever be lost.
    for (const n of [1, 2, 3]) this.del(`${rel}.${n}`);
  }

  copy(rel: string, src: string) {
    const f = this.put(rel);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) return fs.symlinkSync(fs.readlinkSync(src), f);
    fs.copyFileSync(src, f, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(f, st.mode & 0o777);
    fs.utimesSync(f, st.atime, st.mtime);
  }

  del(rel: string) {
    if (!this.puts.has(rel) && exists(path.join(this.hubRoot, rel))) this.dels.add(rel);
  }

  discard() {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  private newDirs(): string[] {
    const dirs = new Set<string>();
    for (const rel of this.puts) for (let d = path.dirname(rel); d !== '.' && !exists(path.join(this.hubRoot, d)); d = path.dirname(d)) dirs.add(d);
    return [...dirs].sort();
  }

  commit({ onStep, snapshot }: H4JoinOptions) {
    const outside = (rel: string) => !SNAPSHOT_PARTS.includes(rel.split('/')[0]);
    const ops: Op[] = [...this.puts].map((rel) => ({ rel, act: 'put' as const, ino: inoOf(path.join(this.dir, 'new', rel)) }));
    ops.push(...[...this.dels].map((rel) => ({ rel, act: 'del' as const })));
    ops.sort((a, b) => Number(outside(b.rel)) - Number(outside(a.rel)) || Number(a.act === 'del') - Number(b.act === 'del'));
    ops.push({ rel: MARKER, act: 'del' });
    const parts = Object.fromEntries(SNAPSHOT_PARTS.map((p) => [p, inoOf(path.join(this.hubRoot, p)) ?? '']));
    const journal: Journal = { phase: 'placing', parts, ops, dirs: this.newDirs(), snapshot };
    spawnSync('sync');
    writeSynced(path.join(this.dir, 'journal.json'), JSON.stringify(journal));
    ops.forEach((op, i) => {
      const at = path.join(this.hubRoot, op.rel);
      const old = path.join(this.dir, 'old', op.rel);
      if (exists(at)) {
        fs.mkdirSync(path.dirname(old), { recursive: true, mode: 0o700 });
        fs.linkSync(at, old);
      }
      if (op.act === 'put') {
        fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
        fs.renameSync(path.join(this.dir, 'new', op.rel), at);
      } else fs.rmSync(at, { force: true });
      onStep?.(i + 1, ops.length);
    });
    spawnSync('sync');
    writeSynced(path.join(this.dir, 'journal.json'), JSON.stringify({ ...journal, phase: 'done' }));
    fs.rmSync(path.join(this.dir, 'new'), { recursive: true, force: true });
  }
}

function takeBack(hubRoot: string, dir: string, j: Journal, outsideOnly: boolean): number {
  let n = 0;
  for (const op of [...j.ops].reverse()) {
    const part = op.rel.split('/')[0];
    if (SNAPSHOT_PARTS.includes(part) && (outsideOnly || inoOf(path.join(hubRoot, part)) !== j.parts[part])) continue;
    const at = path.join(hubRoot, op.rel);
    const old = path.join(dir, 'old', op.rel);
    if (op.act === 'put' ? inoOf(at) !== op.ino : exists(at)) continue;
    if (exists(old)) fs.renameSync(old, at);
    else if (op.act === 'put') fs.rmSync(at, { force: true });
    else continue;
    n++;
  }
  for (const d of [...j.dirs].reverse()) {
    const at = path.join(hubRoot, d);
    if (exists(at) && !fs.readdirSync(at).length) fs.rmdirSync(at);
  }
  writeSynced(path.join(dir, 'journal.json'), JSON.stringify({ ...j, phase: 'undone' }));
  return n;
}

const joinDirs = (hubRoot: string) =>
  listDirs(hubRoot)
    .filter((d) => d.startsWith(STAGE_PREFIX))
    .map((d) => path.join(hubRoot, d));

/**
 * The caller has put config/ and data/ back from `snapshot`: take back what the join run on that snapshot did outside them.
 * Returns how many files it took back; 0 when that join never began to place files.
 */
export function undoH4Join(hubRoot: string, snapshot: string): number {
  let n = 0;
  for (const dir of joinDirs(hubRoot)) {
    const j = readStrict<Journal>(path.join(dir, 'journal.json'), 'the join journal');
    if (j?.snapshot === snapshot && j.phase !== 'undone') n += takeBack(hubRoot, dir, j, true);
  }
  return n;
}

/** Earlier runs that were cut off: one that had begun to place files is taken back, one that had not is only cleared away. */
function clearCutOff(hubRoot: string) {
  for (const dir of joinDirs(hubRoot)) {
    const j = readStrict<Journal>(path.join(dir, 'journal.json'), 'the journal of an earlier join');
    if (j?.phase === 'done') continue;
    if (j?.phase === 'placing') takeBack(hubRoot, dir, j, false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- the join

interface Baseline {
  agyOwner: AgyOwner;
  dir: string;
}

/** What the split's marker says: its backup is the state both sides started from. */
export function readMarker(hubRoot: string): Baseline {
  const file = path.join(hubRoot, MARKER);
  if (!fs.existsSync(file)) throw new H4JoinRefusal(`${H4_REPORT} is not in the hub's data: no split to take back here`);
  const text = fs.readFileSync(file, 'utf8');
  const agy = /^- Antigravity \(`agy-ben`\) owner: `(hub|final-factory|both)`$/m.exec(text)?.[1] as AgyOwner | undefined;
  const recorded = /^- Backup: `(.+)`$/m.exec(text)?.[1];
  const dir = [recorded, recorded && path.join(hubRoot, 'data', 'backups', path.basename(recorded))].find((d) => d && fs.existsSync(path.join(d, 'data', 'work.json')));
  if (!agy || !dir) throw new H4JoinRefusal(`the split's own backup (${recorded ?? 'not named in the marker'}) is not there: without it, changes and deletions since the split cannot be told apart`);
  return { agyOwner: agy, dir };
}

/** Whether the cell's report is the one the hub has under that number (h4Reports.ts copied it back), with nothing added. */
export function sameReport(hubDir: string, cellDir: string): boolean {
  const [h, c] = [readReportFile(hubDir), readReportFile(cellDir)];
  if (!h?.workId || !h.createdAt || !c || h.workId !== c.workId || h.createdAt !== c.createdAt) return false;
  return (c.history ?? []).every((r, i) => h.history?.[i]?.n === r.n && h.history[i].at === r.at);
}

const numberOf = (id: string) => Number(/^[a-z](\d+)$/.exec(id)?.[1] ?? 0);
const stripUndefined = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Joins the cell's data into the hub's. Throws H4JoinRefusal, with nothing changed, when it cannot be done safely. */
export function joinH4Cell(hubRoot: string, ffCellRoot: string, opts: H4JoinOptions = {}): H4JoinResult {
  if (!opts.onCopy) {
    for (const [root, who] of [[hubRoot, 'the hub'], [ffCellRoot, 'the Final Factory cell']]) {
      if (fs.existsSync(path.join(root, 'data', 'alive.json'))) throw new H4JoinRefusal(`${who} seems to be running (its data/alive.json exists): stop it first`);
    }
  }
  if (opts.onCopy) return join(hubRoot, ffCellRoot, opts);
  // free-originals deletes the hub's files for the cell's: not while this counts on either.
  let release: () => void;
  try {
    release = lockMedia([hubRoot, ffCellRoot].map((r) => path.join(r, 'data')).map((d) => [d, ownerOf(d)]), 'rollback');
  } catch (e) {
    throw new H4JoinRefusal((e as Error).message);
  }
  try {
    return join(hubRoot, ffCellRoot, opts);
  } finally {
    release();
  }
}

const SPARE_BYTES = 256 * 1024 ** 2;

/** What of the cell's large files the hub lacks, in bytes, and what the disk has. */
function mediaToCopy(hubRoot: string, cellRoot: string): { need: number; free: number } {
  let need = 0;
  const walk = (rel: string) => {
    for (const d of listDirs(path.join(cellRoot, rel))) walk(`${rel}/${d}`);
    for (const f of listFiles(path.join(cellRoot, rel))) if (!exists(path.join(hubRoot, rel, f))) need += fs.lstatSync(path.join(cellRoot, rel, f), { throwIfNoEntry: false })?.size ?? 0;
  };
  for (const d of ['data/uploads', 'data/attachments/blobs', 'review']) if (exists(path.join(cellRoot, d))) walk(d);
  const disk = fs.statfsSync(hubRoot);
  return { need, free: disk.bavail * disk.bsize };
}

function join(hubRoot: string, ffCellRoot: string, opts: H4JoinOptions): H4JoinResult {
  // w11564: the hub would drop, at its start, the attachments this join brings back to it.
  const imports = path.join(hubRoot, 'data', 'attachments', 'import');
  if (fs.existsSync(imports) && fs.readdirSync(imports).some((d) => !d.startsWith('.') && d.endsWith(FREED_SUFFIX))) {
    throw new H4JoinRefusal('the hub has not yet dropped the attachments free-originals listed: let its portal run a minute, then try again');
  }
  clearCutOff(hubRoot); // First: what a dead join had staged is room.
  if (!opts.onCopy) {
    const { need, free } = mediaToCopy(hubRoot, ffCellRoot);
    if (need && free < need + SPARE_BYTES) throw new H4JoinRefusal(`the chat pictures, attachments and report media only the cell has take ${need} bytes and the disk has ${free} free: make room first`);
  }
  const base = readMarker(hubRoot);
  const at = opts.now ?? new Date();
  const stamp = at.toISOString().replace(/[-:.]/g, '');
  const stage = new Stage(hubRoot, stamp);
  let result: H4JoinResult;
  try {
    result = stageJoin(hubRoot, ffCellRoot, base, stage, at, !!opts.onCopy);
  } catch (e) {
    stage.discard();
    throw e;
  }
  stage.commit(opts);
  return result;
}

function stageJoin(hubRoot: string, cellRoot: string, base: Baseline, stage: Stage, at: Date, onCopy: boolean): H4JoinResult {
  const hubData = path.join(hubRoot, 'data');
  const cellData = path.join(cellRoot, 'data');
  const splitAt = mtime(path.join(hubRoot, MARKER));
  const conflicts = new Set<string>();
  const leftInCell: string[] = [];
  const consumed = new Set<string>(['work.json', 'state.json', 'vault.json', 'vault-picks.json', 'api-keys.json', 'timers.json', 'wakes.json', 'spend.json', 'spend-days.json', 'declines.json', 'attachments', 'transcripts', 'meters', 'transcript-seals', 'reports', 'orchestrator-memory', 'orchestrator-inbox', 'providers', 'uploads', 'agy-home', 'test-history.db', COPIED_FILE, KEEP_RECORD, KEEP_REQUEST, MEDIA_LOCK, ...LOG_DIRS]);

  const hubJson = <T>(rel: string) => readStrict<T>(path.join(hubData, rel), `the hub's ${rel}`);
  const cellRaw = <T>(rel: string) => readStrict<T>(path.join(cellData, rel), `the cell's ${rel}`);
  const ctx = (file: string, more: Partial<RejoinCtx> = {}): RejoinCtx & { file: string } => ({ conflicts, file, ...more });

  // The split wrote these on both sides from its original: one gone since was lost, not emptied.
  for (const rel of ['state.json', 'vault.json', 'api-keys.json', 'timers.json', 'wakes.json', 'spend.json', 'spend-days.json']) {
    if (!fs.existsSync(path.join(base.dir, 'data', rel))) continue;
    for (const [dir, who] of [[hubData, 'hub'], [cellData, 'cell']]) {
      if (!fs.existsSync(path.join(dir, rel)) && !fs.existsSync(path.join(dir, `${rel}.1`))) throw new H4JoinRefusal(`the ${who}'s ${rel} is missing, and it had one at the split`);
    }
  }

  // What each side was given.
  for (const f of ['work.json', 'state.json', 'vault.json', 'api-keys.json', 'timers.json', 'wakes.json', 'spend.json', 'spend-days.json', 'projects.json']) readStrict(path.join(base.dir, 'data', f), `the split backup's ${f}`);
  const split = buildSplitData(base.dir, base.agyOwner);
  const hubWork = hubJson<{ seq: number; items: WorkItem[] }>('work.json');
  const cellWork = cellRaw<{ seq: number; items: WorkItem[] }>('work.json');
  if (!hubWork || !Array.isArray(hubWork.items)) throw new H4JoinRefusal("the hub's work.json is missing or not a ledger");
  if (!cellWork || !Array.isArray(cellWork.items)) throw new H4JoinRefusal("the cell's work.json is missing or not a ledger");
  const splitSeq = split.workRaw.seq;
  for (const [who, w] of [['hub', hubWork], ['cell', cellWork]] as const) {
    if (!(w.seq >= splitSeq)) throw new H4JoinRefusal(`the ${who}'s request counter (${w.seq}) is below the split's (${splitSeq}): this is not the data both sides went on from`);
  }

  // A computer handed to the Final Factory project runs a daemon of the cell's: taken back by the join, its agents are orphans.
  // One only queued runs none yet (w11545): its entry goes with the project's record below.
  const projects = hubJson<{ projects?: Record<string, any>[] }>('projects.json');
  const ffProject = projects?.projects?.find((p) => p?.id === HUB_PROJECT);
  const assigned = Object.entries(isObj(ffProject?.machines) ? ffProject.machines : {}).flatMap(([id, m]) => (isObj(m) && m.pendingAssign === true ? [] : [id]));
  if (assigned.length) throw new H4JoinRefusal(`computers are assigned to the Final Factory project (${assigned.join(', ')}): unassign them on its project page first, so their agents end cleanly`);

  // w11590: a cell that handed out none of its own numbers leaves the hub's counter where it is.
  const cellFrom = numbersProblem(ffProject?.requestNumbers) ? undefined : (ffProject!.requestNumbers as ProjectNumbers);
  const cellSeq = cellFrom && cellWork.seq === cellFrom.from - 1 ? Math.max(splitSeq, cellFrom.usedBefore ?? 0) : cellWork.seq;

  // ---- ids both sides gave out
  const renumber = (hubIds: readonly string[], cellIds: readonly string[], seqs: readonly number[]): Renumbered[] => {
    const have = new Set(hubIds);
    let next = Math.max(...seqs, 0, ...hubIds.map(numberOf), ...cellIds.map(numberOf));
    return cellIds.filter((id) => have.has(id)).sort((a, b) => numberOf(a) - numberOf(b)).map((from) => ({ from, to: `${from[0]}${++next}` }));
  };
  const requests = renumber(hubWork.items.map((w) => w.id), cellWork.items.map((w) => w.id), [hubWork.seq, cellSeq]);
  const before = requests.filter((r) => split.hubWorkIds.has(r.from) || split.ffWorkIds.has(r.from));
  if (before.length) throw new H4JoinRefusal(`requests from before the split are in both ledgers: ${before.map((r) => r.from).join(', ')}`);
  const reportIds = (dir: string) => listDirs(path.join(dir, 'reports')).filter((d) => /^r\d+$/.test(d));
  const hubReports = reportIds(hubData);
  const inHub = new Set(hubReports);
  const cellReports = reportIds(cellData).filter((id) => !inHub.has(id) || !sameReport(path.join(hubData, 'reports', id), path.join(cellData, 'reports', id)));
  const [hubReportSeq, cellReportSeq] = [hubJson<{ seq?: number }>('reports/seq.json')?.seq ?? 0, cellRaw<{ seq?: number }>('reports/seq.json')?.seq ?? 0];
  const reports = renumber(hubReports, cellReports, [hubReportSeq, cellReportSeq]);

  // ---- where the cell's folders go
  const hubCfg = readStrict<Record<string, any>>(path.join(hubRoot, 'config', 'config.json'), "the hub's config.json");
  const cellCfg = readStrict<Record<string, any>>(path.join(cellRoot, 'config', 'config.json'), "the cell's config.json");
  const hubHome = typeof hubCfg?.dataDir === 'string' ? path.dirname(hubCfg.dataDir) : hubRoot;
  const cellHome = typeof cellCfg?.dataDir === 'string' ? path.dirname(cellCfg.dataDir) : cellRoot;
  const cellSandboxes = path.join(cellHome, 'sandboxes');
  const hubSandboxes = hubCfg?.sandboxRoot ?? path.join(hubHome, 'data', 'sandboxes');
  for (const [dir, at] of [['agents', hubCfg?.standingRoot ?? path.join(hubSandboxes, '_agents')], ['review', hubCfg?.review?.root ?? path.join(hubSandboxes, '_review')]]) {
    const src = path.join(cellRoot, dir);
    if (fs.existsSync(src) && fs.readdirSync(src).length && path.resolve(at) !== path.join(hubHome, dir)) throw new H4JoinRefusal(`the cell has files in ${dir}/, but the hub's config keeps that folder at ${at}, outside what this join writes`);
  }
  const folders = [
    { from: path.join(cellHome, 'agents'), to: hubCfg?.standingRoot ?? path.join(hubHome, 'agents') },
    { from: path.join(cellHome, 'review'), to: hubCfg?.review?.root ?? path.join(hubHome, 'review') },
    { from: path.join(cellHome, 'base'), to: hubCfg?.repo?.basePath ?? path.join(hubHome, 'base') },
    // Working folders on the portal's own host stay where they are.
    { from: cellSandboxes, to: '\0sandboxes' },
    { from: cellHome, to: hubHome },
  ];
  const rewrite = rewriter([...requests, ...reports], folders);
  const fix = (s: string) => rewrite(s).replaceAll('\0sandboxes', cellSandboxes);
  const cellJson = <T>(rel: string): T | undefined => {
    const v = cellRaw<T>(rel);
    return v === undefined ? undefined : rewriteJson(v, fix);
  };

  // ---- work.json
  const renamed = new Map(requests.map((r) => [r.to, r.from]));
  const cellItems = rewriteJson(cellWork.items, fix).map((w) => {
    const from = renamed.get(w.id);
    return from ? { ...w, log: [...(w.log ?? []), `${at.toISOString()} renumbered from ${from} when Final Factory's own portal was joined back: ${from} is another request, filed in the FF Factory portal at the same time. Links, branches and pull requests made before then say ${from}.`] } : w;
  });
  const hubItems = hubWork.items.map((w) => (split.hubWorkIds.has(w.id) || w.ledger ? w : { ...w, ledger: 'portal' as const }));
  const items = (rejoin(split.workRaw.items, split.hubWorkItems, split.ffWorkItems, hubItems, cellItems, 'work.json', 'hub', ctx('work.json', { strictIds: true })) as WorkItem[]).sort((a, b) => numberOf(a.id) - numberOf(b.id));
  stage.json('data/work.json', { ...hubWork, seq: Math.max(hubWork.seq, cellSeq, ...items.map((w) => numberOf(w.id))), items });

  // ---- state.json
  const hubState = hubJson<StateFileRaw>('state.json');
  const cellState = cellJson<StateFileRaw>('state.json');
  if (!hubState || !cellState) throw new H4JoinRefusal(`${hubState ? "the cell's" : "the hub's"} state.json is missing`);
  const state = rejoin(stripUndefined(split.stateRaw), stripUndefined(split.hubState), stripUndefined(split.ffState), hubState, cellState, 'state.json', 'hub', ctx('state.json', { strictIds: true })) as StateFileRaw;
  // The hub is the one that knows how to reach the computers; the dispatcher is the cell's.
  state.machines = hubState.machines;
  state.orchestratorId = cellState.orchestratorId ?? split.stateRaw.orchestratorId;
  const bad = checkState(state);
  if (bad) throw new H4JoinRefusal(`the joined state.json would not load: ${bad}`);
  stage.json('data/state.json', state);

  // ---- vault.json
  const picks = new Map<string, string>();
  const vault = joinVault(split, hubJson<VaultFileRaw>('vault.json'), cellJson<VaultFileRaw>('vault.json'), conflicts, picks);
  if (vault) stage.json('data/vault.json', vault);
  const hubPicks = hubJson<{ picks?: Record<string, string> }>('vault-picks.json');
  const cellPicks = cellJson<{ picks?: Record<string, string> }>('vault-picks.json');
  if (cellPicks?.picks) {
    const have = new Set(vault?.entries.map((e) => e.id));
    const mine = Object.fromEntries(Object.entries(cellPicks.picks).map(([s, e]) => [s, picks.get(e) ?? e]).filter(([, e]) => have.has(e)));
    stage.json('data/vault-picks.json', { ...cellPicks, ...hubPicks, picks: { ...mine, ...hubPicks?.picks } });
  }

  // ---- api-keys.json
  type Key = { name: string; sha256: string };
  const hubKeys = hubJson<Key[]>('api-keys.json');
  const cellKeys = cellJson<Key[]>('api-keys.json');
  if (hubKeys || cellKeys) {
    const orig = split.apiKeysRaw as unknown as Key[];
    // A key is its hash: a new key under an old name is another key.
    const byHash = (l: readonly Key[] | undefined) => Object.fromEntries((l ?? []).map((k) => [k.sha256, k]));
    const joined = Object.values(rejoin(byHash(orig), byHash(orig), byHash(split.ffApiKeys as unknown as Key[]), byHash(hubKeys), byHash(cellKeys), 'api-keys.json', 'hub', ctx('api-keys.json')) as Record<string, Key>);
    const names = new Set(joined.filter((k) => hubKeys?.some((h) => h.sha256 === k.sha256)).map((k) => k.name));
    stage.json('data/api-keys.json', joined.map((k) => {
      if (hubKeys?.some((h) => h.sha256 === k.sha256)) return k;
      const name = freeName(k.name, names);
      if (name !== k.name) conflicts.add(`api-keys.json[${k.name}] (now ${name})`);
      return { ...k, name };
    }));
  }

  // ---- timers.json, wakes.json
  const both = (rel: string, o: unknown, hb: unknown, cb: unknown, more: Partial<RejoinCtx> = {}) => {
    const [h, c] = [hubJson(rel), cellJson(rel)];
    if (h !== undefined || c !== undefined) stage.json(`data/${rel}`, rejoin(o, hb, cb, h, c, rel, 'hub', ctx(rel, more)) ?? {});
  };
  const t = split.timersRaw;
  both('timers.json', t, t && { ...t, timers: split.hubTimers }, t && { ...t, timers: split.ffTimers });
  const hadWakes = fs.existsSync(path.join(base.dir, 'data', 'wakes.json'));
  both('wakes.json', hadWakes ? split.wakesRaw : undefined, hadWakes ? split.hubWakes : undefined, hadWakes ? split.ffWakes : undefined);

  // ---- spend
  const spend = split.spendRaw && splitSpend(split.spendRaw, split.hubWorkIds, split.sessionOwners);
  both('spend.json', split.spendRaw, spend?.hub, spend?.ff, { sum: true });
  const days = readStrict(path.join(base.dir, 'data', 'spend-days.json'), "the split backup's spend-days.json");
  both('spend-days.json', days, days, days, { sum: true });

  // ---- declines.json: each side counted on its own
  const cellDeclines = cellJson<{ seq?: number; items?: { id?: string; at?: string }[] }>('declines.json');
  if (cellDeclines?.items?.length) {
    const hubDeclines = hubJson<typeof cellDeclines>('declines.json') ?? {};
    const text = (d: { id?: string }) => JSON.stringify({ ...d, id: undefined });
    const have = new Set((hubDeclines.items ?? []).map(text));
    let seq = Math.max(hubDeclines.seq ?? 0, cellDeclines.seq ?? 0);
    const more = cellDeclines.items.filter((d) => !have.has(text(d))).map((d) => ({ ...d, id: `d${++seq}` }));
    stage.json('data/declines.json', { ...hubDeclines, seq, items: [...(hubDeclines.items ?? []), ...more].sort((a, b) => String(a.at).localeCompare(String(b.at))) });
  }

  // ---- JSON with no copy in the backup: a file one side left alone since the split is that side's old copy
  const union = (rel: string) => {
    consumed.add(rel);
    const cellFile = path.join(cellData, rel);
    const hubFile = path.join(hubData, rel);
    const c = cellJson(rel);
    const h = hubJson(rel);
    if (c === undefined) return;
    if (h !== undefined && mtime(cellFile) <= splitAt) return;
    // The cell's attachment index began empty: the hub's holds what stayed the hub's, however old it is.
    if (h === undefined || (mtime(hubFile) <= splitAt && rel !== 'attachments/index.json')) return stage.json(`data/${rel}`, c);
    // The cell is the one that did Final Factory's part since the split.
    stage.json(`data/${rel}`, rejoin(undefined, undefined, undefined, h, c, rel, rel === 'usage.json' && mtime(hubFile) > mtime(cellFile) ? 'hub' : 'cell', ctx(rel, { orFlags: OR_FLAGS.has(rel) })));
  };
  UNION_JSON.forEach(union);
  for (const f of listFiles(path.join(cellData, 'providers'))) if (f.endsWith('.json')) union(`providers/${f}`);

  // ---- folders and single files
  type Rule = 'log' | 'append' | 'newer';
  /** One file of the cell's to the hub. Returns whose stands when both had one. */
  const file = (src: string, rel: string, rule: Rule = 'newer'): Prefer | undefined => {
    const dst = path.join(hubRoot, rel);
    const text = /\.(md|txt|jsonl?|html)(\.sending)?$/.test(rel) && !rel.startsWith('home/') && !fs.lstatSync(src).isSymbolicLink();
    const put = () => {
      const was = text ? fs.readFileSync(src, 'utf8') : '';
      const now = text ? (rel.endsWith('.jsonl') ? fixLines(was, fix) : fix(was)) : '';
      if (now === was) stage.copy(rel, src);
      else stage.text(rel, now, src);
    };
    if (!exists(dst)) {
      put();
      return undefined;
    }
    if (fs.lstatSync(src).isSymbolicLink() || fs.lstatSync(dst).isSymbolicLink()) return 'hub';
    // Named after its SHA-256: the size tells, without reading gigabytes while both portals are down.
    if (rel.startsWith('data/attachments/blobs/') && fs.statSync(src).size === fs.statSync(dst).size) return 'hub';
    const p = samePrefix(dst, src);
    if (p.same && p.a === p.b) return 'hub';
    if (path.basename(rel) === TOMBSTONE) {
      // What each side's clean-up removed (w11564: the cell has a copy of the hub's notes).
      stage.json(rel, { ...readTombstone(path.dirname(dst)), ...readTombstone(path.dirname(src)) });
      return 'cell';
    }
    const [hubAt, cellAt] = [mtime(dst), mtime(src)];
    if (cellAt <= splitAt) return 'hub';
    if (hubAt <= splitAt) {
      put();
      return 'cell';
    }
    if (rel.endsWith('.jsonl') && p.same) {
      if (p.b > p.a) put();
      return p.b > p.a ? 'cell' : 'hub';
    }
    if (rule !== 'newer') {
      const [h, c] = [fs.readFileSync(dst, 'utf8'), fs.readFileSync(src, 'utf8')];
      if (rule === 'log') stage.text(rel, unionLines(h, fixLines(c, fix)), hubAt > cellAt ? dst : src);
      else {
        const mine = fix(c);
        const have = new Set(mine.split('\n'));
        const more = h.split('\n').filter((l) => l.trim() && !have.has(l));
        stage.text(rel, more.length ? `${mine.replace(/\n*$/, '\n')}${more.join('\n')}\n` : mine, src);
      }
      return 'cell';
    }
    conflicts.add(rel);
    if (hubAt > cellAt) return 'hub';
    put();
    return 'cell';
  };
  const tree = (srcDir: string, relDir: string, o: { rule?: (name: string) => Rule; skip?: (name: string) => boolean; each?: (name: string, side: Prefer | undefined) => void } = {}, under = '') => {
    if (!fs.existsSync(srcDir)) return;
    for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const name = `${under}${e.name}`;
      if (o.skip?.(name)) continue;
      const src = path.join(srcDir, e.name);
      if (e.isDirectory()) tree(src, `${relDir}/${e.name}`, o, `${name}/`);
      else if (e.isFile() || e.isSymbolicLink()) o.each ? o.each(name, file(src, `${relDir}/${e.name}`, o.rule?.(name))) : file(src, `${relDir}/${e.name}`, o.rule?.(name));
    }
  };

  // Claude Code's own histories: a folder there is named after the working folder it ran in.
  const slug = (p: string) => p.replace(/[^A-Za-z0-9]/g, '-');
  const slugs = folders.filter((f) => f.from !== cellSandboxes).map((f) => ({ from: slug(f.from), to: slug(f.to) }));
  const cliSide = new Map<string, Prefer>();
  const cliDir = path.join(cellRoot, 'home', '.claude', 'projects');
  for (const d of listDirs(cliDir)) {
    const m = d.startsWith(slug(cellSandboxes)) ? undefined : slugs.find((s) => d === s.from || d.startsWith(`${s.from}-`));
    tree(path.join(cliDir, d), `home/.claude/projects/${m ? m.to + d.slice(m.from.length) : d}`, {
      each: (name, side) => {
        if (/^[^/]+\.jsonl$/.test(name)) cliSide.set(name.slice(0, -6), side ?? 'cell');
      },
    });
  }

  joinSessionTranscripts(path.join(hubData, 'transcripts'), path.join(cellData, 'transcripts'), splitAt, stage, (name) => file(path.join(cellData, 'transcripts', name), `data/transcripts/${name}`));
  tree(path.join(cellData, 'meters'), 'data/meters');
  // A seal is the hash of one side's history file: it goes with that file.
  for (const f of listFiles(path.join(cellData, 'transcript-seals'))) {
    const rel = `data/transcript-seals/${f}`;
    const src = path.join(cellData, 'transcript-seals', f);
    const side = cliSide.get(f.replace(/\.json$/, ''));
    if (!exists(path.join(hubRoot, rel)) || side === 'cell') stage.copy(rel, src);
    else if (!side) file(src, rel);
  }

  // ---- reports
  const reportTo = new Map(reports.map((r) => [r.from, r.to]));
  for (const id of cellReports) {
    const to = reportTo.get(id) ?? id;
    tree(path.join(cellData, 'reports', id), `data/reports/${to}`);
  }
  const reportSeq = Math.max(hubReportSeq, cellReportSeq, ...reports.map((r) => numberOf(r.to)));
  if (reportSeq) stage.json('data/reports/seq.json', { seq: reportSeq });

  // ---- the rest of data/
  for (const d of LOG_DIRS) tree(path.join(cellData, d), `data/${d}`, { rule: () => 'log' });
  tree(path.join(cellData, 'uploads'), 'data/uploads');
  tree(path.join(cellData, 'agy-home'), 'data/agy-home', { skip: (n) => /^h-/.test(n) });
  // import/: attachments the cell had not taken in yet (w11564), which the hub takes in when it starts. Its undo is not for
  // the hub: it names the hub's own originals.
  tree(path.join(cellData, 'attachments'), 'data/attachments', { skip: (n) => /^(index\.json(\.\d)?$|partial(\/|$)|import\/(\.|[^/]+-undo$))/.test(n) });
  tree(path.join(cellData, 'providers'), 'data/providers', { skip: (n) => /^[^/]+\.json(\.\d)?$/.test(n) });
  tree(path.join(cellData, 'orchestrator-inbox'), 'data/orchestrator-inbox');
  tree(path.join(cellData, 'orchestrator-memory'), 'data/orchestrator-memory', { skip: (n) => n === '.git' || n.startsWith('portal-person-'), rule: (n) => (n.endsWith('.md') ? 'append' : 'newer') });
  for (const f of listFiles(cellData)) {
    if (f.endsWith('.jsonl') || /^ledger-detach-.*\.json$/.test(f)) {
      consumed.add(f);
      file(path.join(cellData, f), `data/${f}`, 'log');
    }
  }
  joinTestHistory(hubData, cellData, splitAt, stage, conflicts, onCopy);

  // ---- outside data/
  tree(path.join(cellRoot, 'review'), 'review');
  tree(path.join(cellRoot, 'agents'), 'agents');
  tree(path.join(cellRoot, 'home', '.config', 'ffbox'), 'home/.config/ffbox');
  const connector = path.join(cellRoot, 'secrets', 'ffbox-connector-token.sha256');
  if (fs.existsSync(connector)) file(connector, 'secrets/ffbox-connector-token.sha256');

  // ---- projects.json, config.json
  if (projects?.projects) {
    const was = readStrict<{ projects?: Record<string, unknown>[] }>(path.join(base.dir, 'data', 'projects.json'), "the split backup's projects.json")?.projects?.find((p) => p?.id === HUB_PROJECT);
    stage.json('data/projects.json', { ...projects, projects: projects.projects.flatMap((p) => (p?.id === HUB_PROJECT ? (was ? [was] : []) : [p])) });
  }
  const configFromCell: string[] = [];
  if (hubCfg) stage.json('config/config.json', joinConfig(base, hubCfg, cellCfg && rewriteJson(cellCfg, fix), conflicts, configFromCell));

  const generation = /\.(json|db)[.-](\d|tmp|wal|shm)$|\.tmp$/;
  for (const name of [...listDirs(cellData), ...listFiles(cellData)]) if (!consumed.has(name) && !generation.test(name)) leftInCell.push(`data/${name}`);
  for (const name of [...listDirs(cellRoot), ...listFiles(cellRoot)]) if (!['config', 'data', 'secrets', 'home', 'review', 'agents', 'base'].includes(name) && fs.readdirSync(cellRoot, { withFileTypes: true }).some((e) => e.name === name && (!e.isDirectory() || fs.readdirSync(path.join(cellRoot, name)).length))) leftInCell.push(name);

  return {
    mergedWork: items.length,
    mergedSessions: state.sessions?.length ?? 0,
    mergedVault: vault?.entries.length ?? 0,
    mergedReports: hubReports.length + cellReports.length,
    renumbered: { requests, reports },
    conflicts: [...conflicts].sort(),
    configFromCell,
    leftInCell,
    files: { added: stage.added.size, replaced: stage.replaced.size },
    kept: `${stage.name}/old`,
  };
}

const freeName = (name: string, taken: Set<string>): string => {
  let out = name;
  for (let n = 1; taken.has(out); n++) out = `${name}-cell${n > 1 ? n : ''}`;
  taken.add(out);
  return out;
};

const fixLines = (text: string, fix: (s: string) => string) =>
  text
    .split('\n')
    .map((l) => {
      if (!l) return l;
      try {
        const v = JSON.parse(l) as unknown;
        const now = JSON.stringify(rewriteJson(v, fix));
        return now === JSON.stringify(v) ? l : now;
      } catch {
        return l;
      }
    })
    .join('\n');

/** Entries as they are sealed: an id never changes (it is sealed in), a clashing name does. */
function joinVault(split: ReturnType<typeof buildSplitData>, hub: VaultFileRaw | undefined, cell: VaultFileRaw | undefined, conflicts: Set<string>, picks: Map<string, string>): VaultFileRaw | undefined {
  if (!hub && !cell) return undefined;
  if (split.vaultEntries.length && (!hub || !cell)) throw new H4JoinRefusal(`the ${hub ? 'cell' : 'hub'}'s vault.json is missing`);
  const print = (e: VaultEntryRaw) => (typeof e.fingerprint === 'string' ? `${e.kind}|${e.fingerprint}` : `id|${e.id}`);
  const hubEntries = hub?.entries ?? [];
  const hubPrints = new Map(hubEntries.map((e) => [print(e), e.id]));
  const given = new Map(split.ffVaultEntries.map((e) => [e.id, e]));
  let cellEntries = (cell?.entries ?? []).flatMap((e) => {
    const lent = isObj(e.fromHub) ? (e.fromHub as { id?: string }) : undefined;
    const dup = hubPrints.get(print(e)) ?? (lent && hubEntries.some((h) => h.id === lent.id) ? lent.id : undefined);
    if (dup === undefined || dup === e.id) {
      if (!lent) return [e];
      const { fromHub: _lent, ...own } = e;
      return [own as VaultEntryRaw];
    }
    // The hub holds this value already, lent to the cell or added on both sides: as if the cell had left it alone.
    picks.set(e.id, dup);
    const was = given.get(e.id);
    return was ? [was] : [];
  });
  const orig = new Map(split.vaultEntries.map((e) => [e.id, e]));
  const byId = new Map(cellEntries.map((e) => [e.id, e]));
  // Both gave one entry a new value: one side's whole entry, never one's value with the other's key id.
  const oneSide = hubEntries.map((h) => {
    const c = byId.get(h.id);
    const o = orig.get(h.id);
    if (!c || !o || [h, c].some((e) => e.sealed.ct === o.sealed.ct) || h.sealed.ct === c.sealed.ct) return h;
    conflicts.add(`vault.json[${h.id}].sealed`);
    const win = newerSide(h, c, 'hub') === 'hub' ? h : c;
    cellEntries = cellEntries.map((e) => (e.id === h.id ? win : e));
    return win;
  });
  const entries = rejoin(split.vaultEntries, split.hubVaultEntries, split.ffVaultEntries, oneSide, cellEntries, 'vault.json', 'hub', { conflicts }) as VaultEntryRaw[];
  const names = new Set(entries.filter((e) => hubEntries.some((h) => h.id === e.id)).map((e) => String(e.name)));
  const tombs = [cell, hub].map((v) => (v as { deleted?: Record<string, unknown> } | undefined)?.deleted ?? {});
  const joined = entries.map((e) => {
    if (hubEntries.some((h) => h.id === e.id) || typeof e.name !== 'string') return e;
    const name = freeName(e.name, names);
    if (name !== e.name) conflicts.add(`vault.json[${e.name}] (now ${name})`);
    return name === e.name ? e : { ...e, name };
  });
  const live = new Set(joined.map((e) => e.name));
  const deleted = Object.fromEntries(Object.entries({ ...tombs[0], ...tombs[1] }).filter(([n]) => !live.has(n)));
  return { ...(cell ?? hub), ...hub, entries: joined, ...(Object.keys(deleted).length ? { deleted } : {}) } as VaultFileRaw;
}

/** The hub's config without the split's own changes, and with what was set on the cell since. */
function joinConfig(base: Baseline, hub: Record<string, any>, cell: Record<string, any> | undefined, conflicts: Set<string>, fromCell: string[]): Record<string, any> {
  const orig = readStrict<Record<string, any>>(path.join(base.dir, 'config', 'config.json'), "the split backup's config.json") ?? {};
  const mine: Record<string, any> = { ...(cell ?? orig) };
  // Where the cell listens and keeps its files is the cell's alone.
  for (const k of ['port', 'host', 'trustProxy', 'publicUrl', 'dataDir', 'sandboxRoot', 'standingRoot', 'cellMode', 'hub']) {
    if (orig[k] === undefined) delete mine[k];
    else mine[k] = orig[k];
  }
  for (const [k, f] of [['repo', 'basePath'], ['review', 'root']]) {
    if (!isObj(mine[k])) continue;
    const { [f]: _own, ...rest } = mine[k];
    mine[k] = orig[k]?.[f] === undefined ? rest : { ...rest, [f]: orig[k][f] };
    if (!Object.keys(mine[k]).length && orig[k] === undefined) delete mine[k];
  }
  // The split moved these two off the main portal's paths (configMigration.ts ownCellPaths).
  if (orig.hostDiskPaths === undefined) delete mine.hostDiskPaths;
  else mine.hostDiskPaths = orig.hostDiskPaths;
  if (isObj(mine.providers?.ffbox) && orig.providers?.ffbox?.tokenSha256File !== undefined) {
    mine.providers = { ...mine.providers, ffbox: { ...mine.providers.ffbox, tokenSha256File: orig.providers.ffbox.tokenSha256File } };
  }
  const was = stripUndefined(orig);
  for (const k of Object.keys({ ...mine, ...was })) if (JSON.stringify(mine[k]) !== JSON.stringify(was[k])) fromCell.push(k);
  const out = rejoin(was, stripUndefined(splitHubConfig(orig)), was, hub, stripUndefined(mine), 'config.json', 'hub', { conflicts }) as Record<string, any>;
  out.hub = { ...(out.hub ?? {}), finalFactoryCell: false, forwardLegacyFinalFactory: false };
  if (orig.hub?.forwardUnboundMcp === undefined) delete out.hub.forwardUnboundMcp;
  else out.hub.forwardUnboundMcp = orig.hub.forwardUnboundMcp;
  return out;
}

/** data/transcripts: a session's is one plain file, or a compressed one with its last lines beside it. */
function joinSessionTranscripts(hubDir: string, cellDir: string, splitAt: number, stage: Stage, other: (name: string) => void) {
  const forms = ['.jsonl', '.jsonl.gz'];
  const formsOf = (dir: string, sid: string) => forms.filter((f) => fs.existsSync(path.join(dir, `${sid}${f}`)));
  const read = (dir: string, sid: string, who: string) => {
    const [form] = formsOf(dir, sid);
    const raw = fs.readFileSync(path.join(dir, `${sid}${form}`));
    try {
      return (form === '.jsonl' ? raw : zlib.gunzipSync(raw)).toString('utf8');
    } catch {
      throw new H4JoinRefusal(`the ${who}'s compressed transcript of session ${sid} cannot be read`);
    }
  };
  const names = listFiles(cellDir);
  const sids = new Set<string>();
  for (const n of names) {
    const m = /^(.+?)\.jsonl(\.gz(\.tail)?)?$/.exec(n);
    if (m) sids.add(m[1]);
    else other(n);
  }
  for (const sid of sids) {
    const [form] = formsOf(cellDir, sid);
    if (!form) continue;
    const take = () => {
      stage.copy(`data/transcripts/${sid}${form}`, path.join(cellDir, `${sid}${form}`));
      const tail = `${sid}.jsonl.gz.tail`;
      if (form === '.jsonl.gz' && names.includes(tail)) stage.copy(`data/transcripts/${tail}`, path.join(cellDir, tail));
      for (const f of [...forms, '.jsonl.gz.tail']) stage.del(`data/transcripts/${sid}${f}`);
    };
    const [hubForm] = formsOf(hubDir, sid);
    if (!hubForm) {
      take();
      continue;
    }
    if (mtime(path.join(cellDir, `${sid}${form}`)) <= splitAt) continue;
    if (mtime(path.join(hubDir, `${sid}${hubForm}`)) <= splitAt) {
      take();
      continue;
    }
    const [h, c] = [read(hubDir, sid, 'hub'), read(cellDir, sid, 'cell')];
    const joined = joinTranscripts(h, c);
    if (joined === h) continue;
    if (joined === c) {
      take();
      continue;
    }
    stage.text(`data/transcripts/${sid}.jsonl`, joined);
    for (const f of ['.jsonl.gz', '.jsonl.gz.tail']) stage.del(`data/transcripts/${sid}${f}`);
  }
}

/** Tables whose rows name another row by a number of this file's own, or say what this file has read. */
const OWN_NUMBERS = new Set(['meta', 'tests', 'runs', 'results', 'test_days', 'failures', 'ci_seen', 'ci_files', 'relabel_log', 'ci_markers']);

/** test-history.db: the cell's, with the hub's CI rows it lacks. A hub's own test run stays in the kept copy, and is named. */
function joinTestHistory(hubData: string, cellData: string, splitAt: number, stage: Stage, conflicts: Set<string>, onCopy: boolean) {
  const name = 'test-history.db';
  const [hubFile, cellFile] = [path.join(hubData, name), path.join(cellData, name)];
  const newest = (f: string) => Math.max(...[f, `${f}-wal`].filter((x) => fs.existsSync(x)).map(mtime));
  if (!fs.existsSync(cellFile) || (fs.existsSync(hubFile) && newest(cellFile) <= splitAt)) return;
  // The whole database is in the main file once its log is read in.
  const settled = (src: string, dst: string) => {
    for (const x of ['', '-wal']) if (fs.existsSync(src + x)) fs.copyFileSync(src + x, dst + x, fs.constants.COPYFILE_FICLONE);
    const db = new DatabaseSync(dst);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
      const ok = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
      if (!ok || Object.values(ok)[0] !== 'ok') throw new Error('damaged');
    } finally {
      db.close();
    }
  };
  const to = stage.put(`data/${name}`);
  const hubCopy = path.join(stage.dir, 'hub-test-history.db');
  try {
    settled(cellFile, to);
    if (fs.existsSync(hubFile) && newest(hubFile) > splitAt) {
      settled(hubFile, hubCopy);
      const db = new DatabaseSync(to);
      try {
        db.exec(`ATTACH '${hubCopy.replaceAll("'", "''")}' AS hub`);
        const tables = (schema: string) => (db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map((r) => r.name);
        const mine = new Set(tables('main'));
        const columns = (schema: string, tab: string) => (db.prepare(`SELECT name FROM pragma_table_info(?, ?)`).all(tab, schema) as { name: string }[]).map((r) => r.name);
        db.exec('BEGIN');
        for (const tab of tables('hub')) {
          if (!mine.has(tab)) conflicts.add(`${name}: table ${tab} is the hub's alone`);
          else if (!OWN_NUMBERS.has(tab)) {
            const have = new Set(columns('main', tab));
            const cols = columns('hub', tab).filter((c) => have.has(c)).map((c) => `"${c}"`).join(',');
            db.exec(`INSERT OR IGNORE INTO main."${tab}"(${cols}) SELECT ${cols} FROM hub."${tab}"`);
          }
        }
        db.exec('COMMIT');
        if (mine.has('runs') && tables('hub').includes('runs')) {
          const { n } = db.prepare('SELECT count(*) AS n FROM hub.runs WHERE key NOT IN (SELECT key FROM main.runs)').get() as { n: number };
          if (n) conflicts.add(`${name}: ${n} test runs only the hub had read stay in its kept copy`);
        }
      } finally {
        db.close();
      }
    }
  } catch (e) {
    if (!onCopy) throw new H4JoinRefusal(`${name} cannot be joined: ${(e as Error).message}`);
    // Copied while a portal wrote it: that says nothing about the file a stopped portal leaves.
    conflicts.add(`${name}: not tried, its copy cannot be read (${(e as Error).message})`);
    stage.unput(`data/${name}`);
    for (const x of ['', '-wal', '-shm']) fs.rmSync(hubCopy + x, { force: true });
    return;
  }
  for (const x of ['', '-wal', '-shm']) fs.rmSync(hubCopy + x, { force: true });
  for (const x of ['-wal', '-shm']) {
    fs.rmSync(to + x, { force: true });
    stage.del(`data/${name}${x}`);
  }
}
