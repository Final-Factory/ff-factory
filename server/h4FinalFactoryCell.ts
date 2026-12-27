// w8946 (H4 PR 7): Deterministic, auditable data split & symmetric rollback tool for moving Final Factory into its
// own project cell (`/p/final-factory/`) while making the hub (`/`) portal-only.
//
// Usage:
//   node server/h4FinalFactoryCell.ts <hubRoot> <ffCellRoot> [--port N] [--public-url URL] [--agy-owner hub|final-factory]
//       Dry run (default): reads only, writes nothing, prints Markdown report + counts to stdout.
//   node server/h4FinalFactoryCell.ts <hubRoot> <ffCellRoot> --apply [--on-copy] [--port N] [--public-url URL] [--agy-owner hub|final-factory] [--computers LIST|none]
//       Backs up hub files, splits data, verifies every before/after count + byte-for-byte vault equality.
//   node server/h4FinalFactoryCell.ts --join <hubRoot> <ffCellRoot> [--on-copy] [--snapshot DIR]
//       The way back (server/h4Join.ts, w11547): joins what both sides wrote since the split into <hubRoot>. Prints counts,
//       the ids that got a new number and what it could not decide; refuses, changing nothing, when it cannot join safely.
//   node server/h4FinalFactoryCell.ts --join-undo <hubRoot> --snapshot DIR
//       After fff-migrate-h4 put the hub's config/ and data/ back from DIR: takes back what the join run with that
//       --snapshot wrote outside those two. Does nothing when there was no such join.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { namesPortal } from '../shared/portalWork.ts';
import type { WorkItem } from '../shared/types.ts';
import { HUB_PROJECT } from './auth.ts';
import { ownCellPaths } from './configMigration.ts';
import { planComputers, projectComputers, type H4Computers } from './h4Computers.ts';
import { copyH4Files, type H4FilesCounts } from './h4Files.ts';
import { freeBlock, type RequestNumbers } from './requestNumbers.ts';
import { SCRUB_MARKER } from './scrubSecrets.ts';
import { checkState } from './store.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';

/** Marker and report written to `<hubRoot>/data/` once H4 has been applied. */
export const H4_REPORT = 'h4-final-factory-cell.md';

/** FF-only data files copied from hub/data to ffCell/data (retained in hub backup). */
export const FF_ONLY_DATA_FILES = [
  'intake.json',
  'max.json',
  'bug-threads.json',
  'batch-reverts.json',
  'master-batch.json',
  'ffu-postmerge.json',
  'builds.json',
  'symbol-owners.json',
  'timed-runs.json',
  'bench-hours.json',
  'ledger.json',
  'dispatcher-stop.json',
  'model-switches.json',
  'token-switches.json',
  'test-history.db',
] as const;

/** Data files copied identically to both hub and FF cell. */
const COPY_BOTH_DATA_FILES = ['usage.json', 'scheduled-runs.json', SCRUB_MARKER] as const;

export type AgyOwner = 'hub' | 'final-factory' | 'both';
export type Side = 'hub' | 'ff' | 'both';

export interface H4Options {
  port?: number;
  publicUrl?: string;
  agyOwner?: AgyOwner;
  onCopy?: boolean;
  now?: Date;
  /** w11545: what happens to each computer the project had (h4Computers.ts); the split refuses without it. */
  computers?: string;
}

export interface H4Counts {
  work: number;
  workSeq: number;
  notes: number;
  logLines: number;
  sessions: number;
  transcripts: number;
  timers: number;
  wakes: number;
  reports: number;
  vaultEntries: number;
  agyEntries: number;
  apiKeys: number;
  claudeLendingSha256: string;
}

export interface H4PlanResult {
  before: H4Counts;
  hub: H4Counts;
  ff: H4Counts;
  sharedHistoricalWorkers: string[];
  danglingHubSessions: string[];
  danglingFfSessions: string[];
  preExistingMissingSessions: string[];
  agyOwner: AgyOwner;
  backupDir?: string;
  /** w11564: the chat pictures and attachments copied to the cell (after a split). */
  files?: H4FilesCounts;
  /** w11545: the computers queued for the cell, and those left with the hub (after a split). */
  computers?: H4Computers;
  problems: string[];
}

export interface VaultEntryRaw {
  id: string;
  name?: string;
  kind: string;
  owner?: string;
  share?: unknown;
  roles?: unknown;
  machines?: unknown;
  keyId?: string;
  fromHub?: boolean;
  sealed: { iv: string; tag: string; ct: string };
  [k: string]: unknown;
}

export interface VaultFileRaw {
  version: number;
  entries: VaultEntryRaw[];
}

export interface StateRecord {
  id: string;
  [k: string]: unknown;
}

export interface StateFileRaw {
  sandboxes?: StateRecord[];
  sessions?: StateRecord[];
  orchestratorId?: string;
  standingAgents?: StateRecord[];
  delegations?: StateRecord[];
  machines?: StateRecord[];
  settings?: Record<string, unknown>;
  [k: string]: unknown;
}

function asIdList(raw: unknown): StateRecord[] {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is StateRecord => !!x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string');
  }
  return [];
}

function transcriptSessionId(filename: string): string {
  return filename.replace(/(\.jsonl(\.gz(\.tail)?)?|\.json)$/, '');
}

function listTranscriptFiles(dir: string): string[] {
  return listFiles(dir).filter((f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.gz'));
}

interface WorkFileRaw {
  seq: number;
  items: WorkItem[];
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
}

function sha256File(file: string): string {
  if (!fs.existsSync(file)) return '';
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function copyIfExists(src: string, dst: string): boolean {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    // Links as they are: by default cpSync makes a relative one absolute, which git reads as a modified file (w11565).
    fs.cpSync(src, dst, { recursive: true, force: true, verbatimSymlinks: true });
  } else {
    fs.copyFileSync(src, dst);
  }
  return true;
}

export function listFiles(dir: string, ext?: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (!ext || e.name.endsWith(ext)))
    .map((e) => e.name)
    .sort();
}

export function listDirs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** What decides a report's side, as server/reports.ts writes it to reports/r<N>/report.json. */
export interface ReportFileRaw {
  id?: string;
  workId?: string;
  workTitle?: string;
  createdAt?: string;
  history?: { n: number; at: string }[];
}

export const readReportFile = (reportDir: string) => readJson<ReportFileRaw>(path.join(reportDir, 'report.json'));

/** A report goes with its request; when the ledger no longer keeps that one (server/work.ts pruneIds), its title decides. */
export function reportSide(f: ReportFileRaw | undefined, hubWorkIds: ReadonlySet<string>, ffWorkIds: ReadonlySet<string>): 'hub' | 'ff' {
  if (f?.workId && hubWorkIds.has(f.workId)) return 'hub';
  if (!f?.workId || ffWorkIds.has(f.workId)) return 'ff';
  return namesPortal(f.workTitle ?? '') ? 'hub' : 'ff';
}

/** Deterministic session ownership rule (r441 PR 7 table). */
export function classifySessions(
  sessions: readonly StateRecord[],
  hubWork: readonly WorkItem[],
  ffWork: readonly WorkItem[],
  spendSessions?: Record<string, unknown>,
): { map: Map<string, Side>; sharedHistoricalWorkers: string[] } {
  const hubWorkSids = new Set(hubWork.flatMap((w) => w.sessionIds ?? []));
  const ffWorkSids = new Set(ffWork.flatMap((w) => w.sessionIds ?? []));
  const map = new Map<string, Side>();
  const shared: string[] = [];

  for (const s of sessions) {
    const id = s.id;
    const kind = String(s.kind ?? 'worker');
    if (kind === 'ops') {
      map.set(id, 'hub');
    } else if (kind === 'orchestrator') {
      map.set(id, s.portal === true ? 'hub' : 'ff');
    } else if (kind === 'standing') {
      map.set(id, 'ff');
    } else {
      const inHub = hubWorkSids.has(id);
      const inFf = ffWorkSids.has(id);
      if (inHub && inFf) {
        map.set(id, 'both');
        shared.push(id);
      } else if (inHub) {
        map.set(id, 'hub');
      } else if (inFf) {
        map.set(id, 'ff');
      } else {
        // Orphan worker: check spend attribution if available, else FF
        const sp = spendSessions?.[id] as { role?: string } | undefined;
        map.set(id, sp?.role === 'ops' ? 'hub' : 'ff');
      }
    }
  }
  return { map, sharedHistoricalWorkers: shared.sort() };
}

/** Vault entry classification: ZERO re-sealing, ZERO fromHub; hub-authoritative broker (w10805) allows antigravity on hub, ff, or both without OAuth refresh collisions. */
export function classifyVaultEntry(entry: VaultEntryRaw, agyOwner: AgyOwner): Side {
  if (entry.kind === 'antigravity') return agyOwner === 'both' ? 'both' : agyOwner === 'hub' ? 'hub' : 'ff';
  if (entry.kind === 'env' || entry.kind === 'github-app') return 'ff';
  // claude & github entries copied byte-for-byte to both (plain copy, no fromHub, no lending change)
  return 'both';
}

function vaultEntryFingerprint(e: VaultEntryRaw): string {
  return JSON.stringify({
    id: e.id,
    kind: e.kind,
    owner: e.owner,
    share: e.share,
    roles: e.roles,
    machines: e.machines,
    keyId: e.keyId,
    sealed: e.sealed,
  });
}

function countSide(dataDir: string): H4Counts {
  const workFile = readJson<WorkFileRaw>(path.join(dataDir, 'work.json')) ?? { seq: 0, items: [] };
  const items = Array.isArray(workFile.items) ? workFile.items : [];
  const state = readJson<StateFileRaw>(path.join(dataDir, 'state.json')) ?? {};
  const sessions = asIdList(state.sessions);
  const timersRaw = readJson<{ timers?: unknown[] }>(path.join(dataDir, 'timers.json'));
  const wakesRaw = readJson<Record<string, unknown>>(path.join(dataDir, 'wakes.json'));
  const vaultRaw = readJson<VaultFileRaw>(path.join(dataDir, 'vault.json')) ?? { version: 1, entries: [] };
  const entries = Array.isArray(vaultRaw.entries) ? vaultRaw.entries : [];
  const apiKeysRaw = readJson<unknown[]>(path.join(dataDir, 'api-keys.json'));
  const reportsDir = path.join(dataDir, 'reports');
  const reportIds = listDirs(reportsDir).filter((d) => /^r\d+$/.test(d));

  return {
    work: items.length,
    workSeq: typeof workFile.seq === 'number' ? workFile.seq : 0,
    notes: items.reduce((n, w) => n + (w.notes?.length ?? 0), 0),
    logLines: items.reduce((n, w) => n + (w.log?.length ?? 0), 0),
    sessions: sessions.length,
    transcripts: listTranscriptFiles(path.join(dataDir, 'transcripts')).length,
    timers: Array.isArray(timersRaw?.timers) ? timersRaw.timers.length : 0,
    wakes: wakesRaw && typeof wakesRaw === 'object' ? Object.keys(wakesRaw).length : 0,
    reports: reportIds.length,
    vaultEntries: entries.length,
    agyEntries: entries.filter((e) => e.kind === 'antigravity').length,
    apiKeys: Array.isArray(apiKeysRaw) ? apiKeysRaw.length : 0,
    claudeLendingSha256: sha256File(path.join(dataDir, 'claude-lending.json')),
  };
}

/** Verify all mandatory H4 split invariants; returns list of problems (empty = OK). */
export function h4CountsProblem(
  before: H4Counts,
  hub: H4Counts,
  ff: H4Counts,
  sharedHistoricalWorkers: readonly string[],
  danglingHub: readonly string[],
  danglingFf: readonly string[],
  beforeVault: readonly VaultEntryRaw[],
  hubVault: readonly VaultEntryRaw[],
  ffVault: readonly VaultEntryRaw[],
  /** w11590: the cell's counter starts at its own block. */
  ffSeq = before.workSeq,
): string[] {
  const problems: string[] = [];
  if (hub.work + ff.work !== before.work) problems.push(`work count mismatch: hub(${hub.work}) + ff(${ff.work}) !== before(${before.work})`);
  if (hub.workSeq !== before.workSeq || ff.workSeq !== ffSeq) problems.push(`work seq mismatch: hub(${hub.workSeq}) !== before(${before.workSeq}), or ff(${ff.workSeq}) !== its first number less one (${ffSeq})`);
  if (hub.notes + ff.notes !== before.notes) problems.push(`notes mismatch: hub(${hub.notes}) + ff(${ff.notes}) !== before(${before.notes})`);
  if (hub.logLines + ff.logLines !== before.logLines) problems.push(`logLines mismatch: hub(${hub.logLines}) + ff(${ff.logLines}) !== before(${before.logLines})`);
  if (hub.sessions + ff.sessions !== before.sessions + sharedHistoricalWorkers.length) {
    problems.push(`sessions mismatch: hub(${hub.sessions}) + ff(${ff.sessions}) !== before(${before.sessions}) + shared(${sharedHistoricalWorkers.length})`);
  }
  if (danglingHub.length) problems.push(`dangling hub sessionIds: ${danglingHub.join(', ')}`);
  if (danglingFf.length) problems.push(`dangling ff sessionIds: ${danglingFf.join(', ')}`);
  if (hub.transcripts + ff.transcripts < before.transcripts) problems.push(`transcripts lost: hub(${hub.transcripts}) + ff(${ff.transcripts}) < before(${before.transcripts})`);
  if (hub.timers + ff.timers !== before.timers) problems.push(`timers mismatch: hub(${hub.timers}) + ff(${ff.timers}) !== before(${before.timers})`);
  if (hub.wakes + ff.wakes !== before.wakes) problems.push(`wakes mismatch: hub(${hub.wakes}) + ff(${ff.wakes}) !== before(${before.wakes})`);
  if (hub.reports + ff.reports !== before.reports) problems.push(`reports mismatch: hub(${hub.reports}) + ff(${ff.reports}) !== before(${before.reports})`);
  if (hub.claudeLendingSha256 !== before.claudeLendingSha256) problems.push('claude-lending.json was modified!');
  if (before.agyEntries > 0 && hub.agyEntries + ff.agyEntries < before.agyEntries) {
    problems.push(`antigravity entries lost: hub(${hub.agyEntries}) + ff(${ff.agyEntries}) < before(${before.agyEntries})`);
  }
  if (hub.agyEntries > before.agyEntries || ff.agyEntries > before.agyEntries) {
    problems.push(`antigravity entries duplicated beyond source: hub(${hub.agyEntries}), ff(${ff.agyEntries}) > before(${before.agyEntries})`);
  }
  const beforeById = new Map(beforeVault.map((e) => [e.id, vaultEntryFingerprint(e)]));
  for (const [side, list] of [['hub', hubVault], ['ff', ffVault]] as const) {
    for (const e of list) {
      if (e.fromHub) problems.push(`${side} vault entry ${e.id} has fromHub set (must be plain copy)`);
      const orig = beforeById.get(e.id);
      if (!orig || orig !== vaultEntryFingerprint(e)) {
        problems.push(`${side} vault entry ${e.id} sealed bytes or metadata changed`);
      }
    }
  }
  return problems;
}

export function buildSplitData(hubRoot: string, agyOwner: AgyOwner) {
  const hubData = path.join(hubRoot, 'data');
  const workRaw = readJson<WorkFileRaw>(path.join(hubData, 'work.json')) ?? { seq: 0, items: [] };
  const items = Array.isArray(workRaw.items) ? workRaw.items : [];
  const hubWorkItems = items.filter((w) => w.ledger === 'portal');
  const ffWorkItems = items.filter((w) => w.ledger !== 'portal');
  const hubWorkIds = new Set(hubWorkItems.map((w) => w.id));
  const ffWorkIds = new Set(ffWorkItems.map((w) => w.id));

  const stateRaw = readJson<StateFileRaw>(path.join(hubData, 'state.json')) ?? {};
  const sessionsRaw = asIdList(stateRaw.sessions);
  const preExistingSessionIds = new Set(sessionsRaw.map((s) => s.id));
  const spendRaw = readJson<Record<string, any>>(path.join(hubData, 'spend.json'));
  const { map: sessionOwners, sharedHistoricalWorkers } = classifySessions(sessionsRaw, hubWorkItems, ffWorkItems, spendRaw?.sessions);

  const hubSessions: StateRecord[] = [];
  const ffSessions: StateRecord[] = [];
  const hubSessionIds = new Set<string>();
  const ffSessionIds = new Set<string>();
  for (const s of sessionsRaw) {
    const owner = sessionOwners.get(s.id) ?? 'ff';
    if (owner === 'hub' || owner === 'both') {
      hubSessions.push(s);
      hubSessionIds.add(s.id);
    }
    if (owner === 'ff' || owner === 'both') {
      ffSessions.push(s);
      ffSessionIds.add(s.id);
    }
  }

  const hubDelegations: StateRecord[] = [];
  const ffDelegations: StateRecord[] = [];
  for (const d of asIdList(stateRaw.delegations)) {
    const wid = typeof d.workId === 'string' ? d.workId : '';
    if (hubWorkIds.has(wid)) hubDelegations.push(d);
    else ffDelegations.push(d);
  }

  const ffMachines: StateRecord[] = [];
  for (const m of asIdList(stateRaw.machines)) {
    // w11634: the CI runners stay the main portal's: a copy of their state or counts would never be refreshed there
    const { ssh: _ssh, sshPending: _sp, daemonExtras: _de, ciRunners: _cr, ciRunnerCounts: _cc, runnerHold: _rh, ...rest } = m;
    ffMachines.push({ ...rest, id: m.id, online: false });
  }

  const settings = stateRaw.settings ?? {};
  const hubState: StateFileRaw = {
    ...stateRaw,
    sandboxes: [],
    sessions: hubSessions,
    orchestratorId: undefined,
    standingAgents: [],
    delegations: hubDelegations,
    machines: asIdList(stateRaw.machines),
    settings: { ...settings, heartbeatMinutes: null },
  };
  const ffState: StateFileRaw = {
    ...stateRaw,
    sandboxes: asIdList(stateRaw.sandboxes),
    sessions: ffSessions,
    standingAgents: asIdList(stateRaw.standingAgents),
    delegations: ffDelegations,
    machines: ffMachines,
    settings: (() => {
      const { dismissedEvents: _de, ...rest } = settings;
      return rest;
    })(),
  };

  // Vault split (byte-for-byte, zero re-sealing)
  const vaultRaw = readJson<VaultFileRaw>(path.join(hubData, 'vault.json')) ?? { version: 1, entries: [] };
  const vaultEntries = Array.isArray(vaultRaw.entries) ? vaultRaw.entries : [];
  const hubVaultEntries: VaultEntryRaw[] = [];
  const ffVaultEntries: VaultEntryRaw[] = [];
  for (const e of vaultEntries) {
    const side = classifyVaultEntry(e, agyOwner);
    if (side === 'hub' || side === 'both') hubVaultEntries.push(e);
    if (side === 'ff' || side === 'both') ffVaultEntries.push(e);
  }

  // API keys split: FF cell gets ONLY nightly & ffbox scoped keys
  const apiKeysRaw = readJson<{ scope?: string; [k: string]: unknown }[]>(path.join(hubData, 'api-keys.json')) ?? [];
  const ffApiKeys = apiKeysRaw.filter((k) => k.scope === 'nightly' || k.scope === 'ffbox');

  // Timers & wakes split (TimerRecord.owner is the session id; fall back to legacy sessionId)
  const timersRaw = readJson<{ timers?: { owner?: string; sessionId?: string; workIds?: string[]; [k: string]: unknown }[]; [k: string]: unknown }>(path.join(hubData, 'timers.json'));
  const timersList = Array.isArray(timersRaw?.timers) ? timersRaw.timers : [];
  const hubTimers = timersList.filter((t) => {
    const ownerSid = t.owner ?? t.sessionId;
    if (ownerSid && sessionOwners.get(ownerSid) === 'hub') return true;
    return Array.isArray(t.workIds) && t.workIds.length > 0 && t.workIds.every((id) => hubWorkIds.has(id));
  });
  const hubTimerSet = new Set(hubTimers);
  const ffTimers = timersList.filter((t) => !hubTimerSet.has(t));

  const wakesRaw = readJson<Record<string, unknown>>(path.join(hubData, 'wakes.json')) ?? {};
  const hubWakes: Record<string, unknown> = {};
  const ffWakes: Record<string, unknown> = {};
  for (const [sid, w] of Object.entries(wakesRaw)) {
    const owner = sessionOwners.get(sid) ?? 'ff';
    if (owner === 'hub') hubWakes[sid] = w;
    else ffWakes[sid] = w;
  }

  // Reports go with their request
  const reportsDir = path.join(hubData, 'reports');
  const hubReportIds: string[] = [];
  const ffReportIds: string[] = [];
  for (const rId of listDirs(reportsDir)) {
    if (!/^r\d+$/.test(rId)) continue;
    if (reportSide(readReportFile(path.join(reportsDir, rId)), hubWorkIds, ffWorkIds) === 'hub') hubReportIds.push(rId);
    else ffReportIds.push(rId);
  }

  // Check for dangling worker sessionIds: only flag worker sessions that existed in pre-split state.json and went
  // missing from their side after the split. Fixed-side system sessions (ops, orchestrator, standing) stay strictly
  // on their designated side even if an older cross-ledger work item mentions them, and historical pruned/removed
  // sessions already absent from pre-split state.json are tracked separately for reporting.
  const preExistingWorkerIds = new Set(
    sessionsRaw.filter((s) => !s.kind || s.kind === 'worker').map((s) => s.id),
  );
  const hubRefSids = [...new Set(hubWorkItems.flatMap((w) => w.sessionIds ?? []))];
  const ffRefSids = [...new Set(ffWorkItems.flatMap((w) => w.sessionIds ?? []))];
  const danglingHub = hubRefSids.filter((s) => preExistingWorkerIds.has(s) && !hubSessionIds.has(s));
  const danglingFf = ffRefSids.filter((s) => preExistingWorkerIds.has(s) && !ffSessionIds.has(s));
  const preExistingMissingSessions = [...new Set([...hubRefSids, ...ffRefSids].filter((s) => !preExistingSessionIds.has(s)))].sort();

  return {
    workRaw,
    hubWorkItems,
    ffWorkItems,
    hubWorkIds,
    ffWorkIds,
    stateRaw,
    hubState,
    ffState,
    sessionOwners,
    sharedHistoricalWorkers,
    vaultRaw,
    vaultEntries,
    hubVaultEntries,
    ffVaultEntries,
    apiKeysRaw,
    ffApiKeys,
    timersRaw,
    hubTimers,
    ffTimers,
    wakesRaw,
    hubWakes,
    ffWakes,
    hubReportIds,
    ffReportIds,
    spendRaw,
    danglingHub,
    danglingFf,
    preExistingMissingSessions,
  };
}

/** w11590: the numbers Final Factory's requests get from the split on: a block free of the other projects' and of every number used. */
function ffNumbersOf(hubData: string, seq: number): RequestNumbers {
  const projects = readJson<{ projects?: { id?: unknown }[] }>(path.join(hubData, 'projects.json'))?.projects;
  return freeBlock((Array.isArray(projects) ? projects : []).filter((p) => p?.id !== HUB_PROJECT), seq);
}

/** Dry run: reads `<hubRoot>`, computes exact before/after counts without writing a single byte. */
export function planH4Split(hubRoot: string, _ffCellRoot: string, opts: H4Options = {}): H4PlanResult {
  const agyOwner: AgyOwner = opts.agyOwner ?? 'hub';
  const hubData = path.join(hubRoot, 'data');
  const before = countSide(hubData);
  const split = buildSplitData(hubRoot, agyOwner);
  const ffNumbers = ffNumbersOf(hubData, split.workRaw.seq);

  const tFiles = listTranscriptFiles(path.join(hubData, 'transcripts'));
  let hubTranscripts = 0;
  let ffTranscripts = 0;
  for (const f of tFiles) {
    const sid = transcriptSessionId(f);
    const o = split.sessionOwners.get(sid) ?? 'ff';
    if (o === 'hub' || o === 'both') hubTranscripts++;
    if (o === 'ff' || o === 'both') ffTranscripts++;
  }

  const hub: H4Counts = {
    work: split.hubWorkItems.length,
    workSeq: split.workRaw.seq,
    notes: split.hubWorkItems.reduce((n, w) => n + (w.notes?.length ?? 0), 0),
    logLines: split.hubWorkItems.reduce((n, w) => n + (w.log?.length ?? 0), 0),
    sessions: (split.hubState.sessions ?? []).length,
    transcripts: hubTranscripts,
    timers: split.hubTimers.length,
    wakes: Object.keys(split.hubWakes).length,
    reports: split.hubReportIds.length,
    vaultEntries: split.hubVaultEntries.length,
    agyEntries: split.hubVaultEntries.filter((e) => e.kind === 'antigravity').length,
    apiKeys: split.apiKeysRaw.length,
    claudeLendingSha256: before.claudeLendingSha256,
  };
  const ff: H4Counts = {
    work: split.ffWorkItems.length,
    workSeq: ffNumbers.from - 1,
    notes: split.ffWorkItems.reduce((n, w) => n + (w.notes?.length ?? 0), 0),
    logLines: split.ffWorkItems.reduce((n, w) => n + (w.log?.length ?? 0), 0),
    sessions: (split.ffState.sessions ?? []).length,
    transcripts: ffTranscripts,
    timers: split.ffTimers.length,
    wakes: Object.keys(split.ffWakes).length,
    reports: split.ffReportIds.length,
    vaultEntries: split.ffVaultEntries.length,
    agyEntries: split.ffVaultEntries.filter((e) => e.kind === 'antigravity').length,
    apiKeys: split.ffApiKeys.length,
    claudeLendingSha256: '',
  };

  const problems = h4CountsProblem(
    before,
    hub,
    ff,
    split.sharedHistoricalWorkers,
    split.danglingHub,
    split.danglingFf,
    split.vaultEntries,
    split.hubVaultEntries,
    split.ffVaultEntries,
    ffNumbers.from - 1,
  );
  const hubStateErr = checkState(split.hubState);
  if (hubStateErr) problems.push(`hub state.json failed checkState: ${hubStateErr}`);
  const ffStateErr = checkState(split.ffState);
  if (ffStateErr) problems.push(`ff state.json failed checkState: ${ffStateErr}`);

  return {
    before,
    hub,
    ff,
    sharedHistoricalWorkers: split.sharedHistoricalWorkers,
    danglingHubSessions: split.danglingHub,
    danglingFfSessions: split.danglingFf,
    preExistingMissingSessions: split.preExistingMissingSessions,
    agyOwner,
    problems,
  };
}

/** Which side keeps which spend record; a shared session's is on both. */
export function splitSpend(spendRaw: Record<string, any>, hubWorkIds: ReadonlySet<string>, sessionOwners: ReadonlyMap<string, Side>) {
  const side = { hub: { requests: {}, sessions: {} }, ff: { requests: {}, sessions: {} } } as Record<'hub' | 'ff', Record<'requests' | 'sessions', Record<string, unknown>>>;
  for (const [k, v] of Object.entries(spendRaw.requests ?? {})) side[k === '_ops' || hubWorkIds.has(k) ? 'hub' : 'ff'].requests[k] = v;
  for (const [sid, v] of Object.entries(spendRaw.sessions ?? {})) {
    const owner = sessionOwners.get(sid) ?? 'ff';
    if (owner !== 'ff') side.hub.sessions[sid] = v;
    if (owner !== 'hub') side.ff.sessions[sid] = v;
  }
  return { hub: { ...spendRaw, ...side.hub }, ff: { ...spendRaw, ...side.ff } };
}

/** The hub's config after the split; the join takes the same change back out. */
export const splitHubConfig = (cfg: Record<string, any>): Record<string, any> => ({
  ...cfg,
  hub: { ...(cfg.hub ?? {}), finalFactoryCell: true, forwardLegacyFinalFactory: true, forwardUnboundMcp: true },
  providers: cfg.providers ? { ...cfg.providers, ffbox: { ...(cfg.providers.ffbox ?? {}), enabled: false } } : undefined,
});

/** Apply H4 split: backs up hub files first, splits data into hub + ffCell, updates configs & projects.json, verifies all invariants. */
export async function applyH4Split(hubRoot: string, ffCellRoot: string, opts: H4Options = {}): Promise<H4PlanResult> {
  const agyOwner: AgyOwner = opts.agyOwner ?? 'hub';
  const port = opts.port ?? 7411;
  const hubData = path.join(hubRoot, 'data');
  const hubConfigDir = path.join(hubRoot, 'config');
  const ffData = path.join(ffCellRoot, 'data');
  const ffConfigDir = path.join(ffCellRoot, 'config');

  if (!opts.onCopy && fs.existsSync(path.join(hubData, 'alive.json'))) {
    throw new Error('refusing --apply: hub appears to be running (data/alive.json exists); stop fff-portal.service first or pass --on-copy');
  }
  if (!fs.existsSync(path.join(hubData, W8945_REPORT))) {
    throw new Error(`refusing --apply: H3 marker ${W8945_REPORT} is missing from ${hubData}`);
  }
  if (fs.existsSync(path.join(hubData, H4_REPORT))) {
    throw new Error(`refusing --apply: H4 marker ${H4_REPORT} already exists in ${hubData} (already applied)`);
  }

  const computers = planComputers(projectComputers(hubRoot), opts.computers);

  const before = countSide(hubData);
  const split = buildSplitData(hubRoot, agyOwner);

  // 1. Local backup before any mutation
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const backupDir = path.join(hubData, 'backups', `h4-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  for (const f of ['work.json', 'state.json', 'vault.json', 'api-keys.json', 'timers.json', 'wakes.json', 'spend.json', 'spend-days.json', 'projects.json', 'claude-lending.json']) {
    copyIfExists(path.join(hubData, f), path.join(backupDir, 'data', f));
  }
  copyIfExists(path.join(hubConfigDir, 'config.json'), path.join(backupDir, 'config', 'config.json'));

  // 2. Ensure FF cell directories
  for (const sub of ['config', 'data', 'secrets', 'home']) fs.mkdirSync(path.join(ffCellRoot, sub), { recursive: true, mode: 0o700 });

  // 3. Copy FF-only files & folders
  for (const f of FF_ONLY_DATA_FILES) copyIfExists(path.join(hubData, f), path.join(ffData, f));
  for (const name of listFiles(hubData)) {
    if (name.startsWith('ledger-detach-') && name.endsWith('.json')) copyIfExists(path.join(hubData, name), path.join(ffData, name));
  }
  for (const d of ['providers']) copyIfExists(path.join(hubData, d), path.join(ffData, d));
  for (const d of ['review', 'base', 'agents']) copyIfExists(path.join(hubRoot, d), path.join(ffCellRoot, d));
  copyIfExists(path.join(hubRoot, 'secrets', 'ffbox-connector-token.sha256'), path.join(ffCellRoot, 'secrets', 'ffbox-connector-token.sha256'));
  copyIfExists(path.join(hubRoot, 'home', '.config', 'ffbox'), path.join(ffCellRoot, 'home', '.config', 'ffbox'));

  // 4. Copy-to-both files
  for (const f of COPY_BOTH_DATA_FILES) copyIfExists(path.join(hubData, f), path.join(ffData, f));
  copyIfExists(path.join(hubData, 'reports', 'seq.json'), path.join(ffData, 'reports', 'seq.json'));

  // 5. Write split JSON files (work, state, vault, api-keys, timers, wakes); w11590: Final Factory goes on with numbers of its own
  const ffNumbers = ffNumbersOf(hubData, split.workRaw.seq);
  writeJson(path.join(hubData, 'work.json'), { seq: split.workRaw.seq, items: split.hubWorkItems });
  writeJson(path.join(ffData, 'work.json'), { seq: ffNumbers.from - 1, items: split.ffWorkItems });

  writeJson(path.join(hubData, 'state.json'), split.hubState);
  writeJson(path.join(ffData, 'state.json'), split.ffState);

  writeJson(path.join(hubData, 'vault.json'), { version: split.vaultRaw.version ?? 1, entries: split.hubVaultEntries });
  writeJson(path.join(ffData, 'vault.json'), { version: split.vaultRaw.version ?? 1, entries: split.ffVaultEntries });

  if (split.ffApiKeys.length || fs.existsSync(path.join(hubData, 'api-keys.json'))) {
    writeJson(path.join(ffData, 'api-keys.json'), split.ffApiKeys);
  }

  if (split.timersRaw) {
    writeJson(path.join(hubData, 'timers.json'), { ...split.timersRaw, timers: split.hubTimers });
    writeJson(path.join(ffData, 'timers.json'), { ...split.timersRaw, timers: split.ffTimers });
  }
  if (fs.existsSync(path.join(hubData, 'wakes.json'))) {
    writeJson(path.join(hubData, 'wakes.json'), split.hubWakes);
    writeJson(path.join(ffData, 'wakes.json'), split.ffWakes);
  }

  // 6. Split transcripts, meters, transcript-seals by session owner
  for (const sub of ['transcripts', 'meters', 'transcript-seals']) {
    const srcDir = path.join(hubData, sub);
    if (!fs.existsSync(srcDir)) continue;
    for (const f of listFiles(srcDir)) {
      const sid = transcriptSessionId(f);
      const owner = split.sessionOwners.get(sid) ?? 'ff';
      if (owner === 'ff' || owner === 'both') copyIfExists(path.join(srcDir, f), path.join(ffData, sub, f));
      if (owner === 'ff') fs.rmSync(path.join(srcDir, f), { force: true });
    }
  }

  // 7. Split reports/r<N>/
  for (const rId of split.ffReportIds) {
    copyIfExists(path.join(hubData, 'reports', rId), path.join(ffData, 'reports', rId));
    fs.rmSync(path.join(hubData, 'reports', rId), { recursive: true, force: true });
  }

  // 8. Copy orchestrator-memory (portal-person-* stays on hub; dispatcher/person-*/.git -> FF cell)
  const memDir = path.join(hubData, 'orchestrator-memory');
  if (fs.existsSync(memDir)) {
    for (const entry of fs.readdirSync(memDir)) {
      if (entry.startsWith('portal-person-')) continue;
      copyIfExists(path.join(memDir, entry), path.join(ffData, 'orchestrator-memory', entry));
    }
  }

  // 9. Copy Claude CLI transcripts (home/.claude/projects/*/<sdkSessionId>.jsonl) for FF sessions
  const ffSdkIds = new Set(
    (split.ffState.sessions ?? [])
      .map((s) => (typeof s.sdkSessionId === 'string' ? s.sdkSessionId : ''))
      .filter(Boolean),
  );
  const claudeProjDir = path.join(hubRoot, 'home', '.claude', 'projects');
  if (ffSdkIds.size && fs.existsSync(claudeProjDir)) {
    for (const proj of listDirs(claudeProjDir)) {
      const pDir = path.join(claudeProjDir, proj);
      for (const f of listFiles(pDir, '.jsonl')) {
        const id = f.replace(/\.jsonl$/, '');
        if (ffSdkIds.has(id)) {
          copyIfExists(path.join(pDir, f), path.join(ffCellRoot, 'home', '.claude', 'projects', proj, f));
        }
      }
    }
  }

  // 10. Split spend.json & spend-days.json
  if (split.spendRaw) {
    const { hub, ff } = splitSpend(split.spendRaw, split.hubWorkIds, split.sessionOwners);
    writeJson(path.join(hubData, 'spend.json'), hub);
    writeJson(path.join(ffData, 'spend.json'), ff);
  }
  copyIfExists(path.join(hubData, 'spend-days.json'), path.join(ffData, 'spend-days.json'));

  // w11564: chat pictures and attachments, now that all that names them is in the cell. The hub keeps its own copies
  // until `fffctl migrate-h4 free-originals --apply`; a rollback's join brings back what the hub has no more. The cell takes the attachments in when it starts.
  const files = await copyH4Files(hubRoot, ffCellRoot, { ownerOf: (sid) => split.sessionOwners.get(sid) ?? 'ff', now: opts.now });

  // 11. Update hub config.json, ff config.json, and hub projects.json
  const hubCfg = readJson<Record<string, any>>(path.join(hubConfigDir, 'config.json'));
  if (hubCfg) {
    const publicUrl = opts.publicUrl ?? (typeof hubCfg.publicUrl === 'string' && hubCfg.publicUrl ? `${hubCfg.publicUrl.replace(/\/+$/, '')}/p/${HUB_PROJECT}` : `http://127.0.0.1:${port}/p/${HUB_PROJECT}`);
    const ffCfg = {
      ...ownCellPaths(hubCfg, ffCellRoot).out,
      port,
      host: '127.0.0.1',
      trustProxy: false,
      publicUrl,
      dataDir: ffData,
      sandboxRoot: path.join(ffCellRoot, 'sandboxes'),
      standingRoot: path.join(ffCellRoot, 'agents'),
      repo: { ...(hubCfg.repo ?? {}), basePath: path.join(ffCellRoot, 'base') },
      review: { ...(hubCfg.review ?? {}), root: path.join(ffCellRoot, 'review') },
      cellMode: {
        project: HUB_PROJECT,
        hubPeer: 'loopback',
        secretFile: path.join(ffCellRoot, 'secrets', 'hub-secret'),
      },
    };
    delete (ffCfg as Record<string, unknown>).hub;
    writeJson(path.join(ffConfigDir, 'config.json'), ffCfg);

    writeJson(path.join(hubConfigDir, 'config.json'), splitHubConfig(hubCfg));
  }

  const projRaw = readJson<{ projects?: Record<string, unknown>[] }>(path.join(hubData, 'projects.json')) ?? { projects: [] };
  const projList = (Array.isArray(projRaw.projects) ? projRaw.projects : []).filter((p) => p?.id !== HUB_PROJECT);
  projList.unshift({
    id: HUB_PROJECT,
    name: 'Final Factory',
    cell: { dir: ffCellRoot, port },
    // Every number up to the split is one request's in one of the two ledgers, so none is used twice.
    requestNumbers: { ...ffNumbers, usedBefore: split.workRaw.seq },
    createdBy: 'h4-migration',
    createdAt: (opts.now ?? new Date()).toISOString(),
    ...(Object.keys(computers.machines).length ? { machines: computers.machines } : {}),
  });
  writeJson(path.join(hubData, 'projects.json'), { ...projRaw, projects: projList });

  // 12. Verify all invariants against actual on-disk files!
  const hubAfter = countSide(hubData);
  const ffAfter = countSide(ffData);
  const hubVaultAfter = readJson<VaultFileRaw>(path.join(hubData, 'vault.json'))?.entries ?? [];
  const ffVaultAfter = readJson<VaultFileRaw>(path.join(ffData, 'vault.json'))?.entries ?? [];
  const problems = h4CountsProblem(
    before,
    hubAfter,
    ffAfter,
    split.sharedHistoricalWorkers,
    split.danglingHub,
    split.danglingFf,
    split.vaultEntries,
    hubVaultAfter,
    ffVaultAfter,
    ffNumbers.from - 1,
  );

  const [filesDone, filesDue] = [files.copied.pictures + files.copied.attachments + files.damaged, files.pictures.files + files.attachments.files];
  if (filesDone !== filesDue) problems.push(`chat pictures and attachments: ${filesDue} to copy, ${filesDone} done`);

  const hubStateAfter = readJson<StateFileRaw>(path.join(hubData, 'state.json'));
  const ffStateAfter = readJson<StateFileRaw>(path.join(ffData, 'state.json'));
  const hubStateErr = checkState(hubStateAfter);
  if (hubStateErr) problems.push(`hub state.json failed checkState: ${hubStateErr}`);
  const ffStateErr = checkState(ffStateAfter);
  if (ffStateErr) problems.push(`ff state.json failed checkState: ${ffStateErr}`);

  const result: H4PlanResult = {
    before,
    hub: hubAfter,
    ff: ffAfter,
    sharedHistoricalWorkers: split.sharedHistoricalWorkers,
    danglingHubSessions: split.danglingHub,
    danglingFfSessions: split.danglingFf,
    preExistingMissingSessions: split.preExistingMissingSessions,
    agyOwner,
    backupDir,
    files,
    computers,
    problems,
  };

  if (problems.length) {
    throw new Error(`COUNTS DIFFER:\n- ${problems.join('\n- ')}`);
  }

  fs.writeFileSync(path.join(hubData, H4_REPORT), formatH4Report(result), { mode: 0o600 });
  return result;
}

export function formatH4Report(r: H4PlanResult): string {
  const row = (name: string, b: number | string, h: number | string, f: number | string) => `| ${name} | ${b} | ${h} | ${f} |`;
  return [
    '# H4 Migration Report (w8946: Final Factory -> /p/final-factory/)',
    '',
    `- Antigravity (\`agy-ben\`) owner: \`${r.agyOwner}\``,
    ...(r.backupDir ? [`- Backup: \`${r.backupDir}\``] : []),
    `- Shared historical workers: ${r.sharedHistoricalWorkers.length}`,
    `- Pre-existing pruned session refs (already absent from pre-split state.json): ${r.preExistingMissingSessions.length}`,
    ...(r.computers ? [`- Computers queued for the cell: ${Object.entries(r.computers.machines).map(([id, m]) => `${id} ${m.cap}/${m.reserve}`).join(', ') || 'none'}; left with the portal: ${r.computers.out.join(', ') || 'none'}`] : []),
    `- Problems: ${r.problems.length ? r.problems.join('; ') : 'none'}`,
    '',
    '| Metric | Before | Hub (portal) | Final Factory cell |',
    '|---|---:|---:|---:|',
    row('Work requests', r.before.work, r.hub.work, r.ff.work),
    row('Work seq', r.before.workSeq, r.hub.workSeq, r.ff.workSeq),
    row('Notes', r.before.notes, r.hub.notes, r.ff.notes),
    row('Log lines', r.before.logLines, r.hub.logLines, r.ff.logLines),
    row('Sessions', r.before.sessions, r.hub.sessions, r.ff.sessions),
    row('Transcripts', r.before.transcripts, r.hub.transcripts, r.ff.transcripts),
    row('Timers', r.before.timers, r.hub.timers, r.ff.timers),
    row('Wakes', r.before.wakes, r.hub.wakes, r.ff.wakes),
    row('Reports', r.before.reports, r.hub.reports, r.ff.reports),
    row('Vault entries', r.before.vaultEntries, r.hub.vaultEntries, r.ff.vaultEntries),
    row('Antigravity entries', r.before.agyEntries, r.hub.agyEntries, r.ff.agyEntries),
    row('API keys', r.before.apiKeys, r.hub.apiKeys, r.ff.apiKeys),
    '',
    ...(r.files
      ? [
          `- Chat pictures copied to the cell: ${r.files.copied.pictures}; named there and found nowhere: ${r.files.pictures.missing}`,
          `- Attachments copied to the cell: ${r.files.copied.attachments}; named there and found nowhere: ${r.files.attachments.missing}`,
          `- Of both, damaged in the portal and not copied: ${r.files.damaged}`,
          '',
        ]
      : []),
  ].join('\n');
}

async function main(argv: string[]) {
  let join = false;
  let joinUndo = false;
  let apply = false;
  let onCopy = false;
  let snapshot: string | undefined;
  let port: number | undefined;
  let publicUrl: string | undefined;
  let agyOwner: AgyOwner = 'hub';
  let computers: string | undefined;
  const pos: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--join') join = true;
    else if (a === '--join-undo') joinUndo = true;
    else if (a === '--apply') apply = true;
    else if (a === '--on-copy') onCopy = true;
    else if (a === '--snapshot') snapshot = argv[++i];
    else if (a === '--port') port = Number(argv[++i]);
    else if (a === '--public-url') publicUrl = argv[++i];
    else if (a === '--computers') computers = argv[++i];
    else if (a === '--agy-owner') {
      const v = argv[++i];
      if (v !== 'hub' && v !== 'final-factory') throw new Error('--agy-owner must be "hub" or "final-factory"');
      agyOwner = v;
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else pos.push(a);
  }
  if (joinUndo && snapshot && pos.length === 1 && !join && !apply) {
    const { undoH4Join } = await import('./h4Join.ts');
    console.log(JSON.stringify({ ok: true, action: 'join-undo', undone: undoH4Join(path.resolve(pos[0]), snapshot) }));
    return;
  }
  if (joinUndo || pos.length !== 2) {
    console.error('Usage: node server/h4FinalFactoryCell.ts [--join [--on-copy] [--snapshot DIR] | --apply [--on-copy]] <hubRoot> <ffCellRoot> [--port N] [--public-url URL] [--agy-owner hub|final-factory] [--computers ID=AGENTS/KEPT|ID=out,...|none] | --join-undo <hubRoot> --snapshot DIR');
    process.exit(2);
  }
  const [hubRoot, ffCellRoot] = pos.map((p) => path.resolve(p));
  if (join) {
    // Not at the top: h4Join.ts imports this file.
    const { joinH4Cell } = await import('./h4Join.ts');
    const res = joinH4Cell(hubRoot, ffCellRoot, { onCopy, snapshot });
    console.log(JSON.stringify({ ok: true, action: 'join', ...res }, null, 2));
    return;
  }
  const res = apply ? await applyH4Split(hubRoot, ffCellRoot, { port, publicUrl, agyOwner, onCopy, computers }) : planH4Split(hubRoot, ffCellRoot, { port, publicUrl, agyOwner });
  console.log(formatH4Report(res));
  if (res.problems.length) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`h4FinalFactoryCell: ${(e as Error).message}`);
    process.exit(1);
  }
}
