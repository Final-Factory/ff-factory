/**
 * w11632: where a worker's local test run is recorded. Since the split (H4, 2026-12-25) a machine runs two daemons on one
 * worker root, the hub's and the Final Factory cell's, and both read the same spool (machine/testHistorySpool.ts): the runs
 * the hub's daemon took were in the hub's test-history.db only, with no worker, because Final Factory's workers are the
 * cell's. Now that daemon leaves the spool to the cell's, and what still reaches a portal-only hub (an older daemon, a
 * machine with no daemon of the cell's) goes on to the cell by the signed POST /internal/test-history-run. The cell reads,
 * tags and stores it with the code that stores its own daemons' runs. The same call moves, once, the runs the hub stored
 * between the split and this change.
 */
import fs from 'node:fs';
import { NO_SUCH_CALL } from './cellIdentity.ts';
import { localRunKey, localRunTags, parseLocalRecord, type RunInfo, type RunTagSource, type TestCase, type TestHistory } from './testHistory.ts';

/** retry: nothing is wrong with the record, so the daemon is not answered: any answer makes it delete the file. */
export type LocalRunAnswer = { ok: boolean; error?: string; retry?: boolean };

/** A record is at most 12 MB (MAX_RECORD_BYTES) and is quoted again inside the call's JSON. */
export const LOCAL_RUN_BODY_MAX = 32 * 1024 * 1024;
/** A full suite's inserts took up to 13 s, behind whatever the writer thread does first; the first moved run waits for the backup. */
export const LOCAL_RUN_CALL = { deadlineMs: 120_000 };

export interface LocalRunsDeps {
  history: TestHistory;
  tags: RunTagSource;
  /** The repository of a record that names none (the game's recorder). */
  repo: () => string;
}

/** Record a daemon's test run here. Rejects when it could not be stored; `ok: false` is a record nothing can read. */
export async function recordLocalRun(d: LocalRunsDeps, machine: string, sandbox: string, file: string, record: string): Promise<LocalRunAnswer> {
  const r = parseLocalRecord(record);
  if (!r) return { ok: false, error: 'not a test history record (version 1)' };
  // A finished run with no test ran nothing; a run that never finished is kept even empty: it was started.
  if (!r.tests.length && !r.running) return { ok: true };
  const key = localRunKey(machine, sandbox, file);
  const tags = localRunTags(d.tags, machine, sandbox, r.session, d.history.startTags(key));
  // In the writer thread (w6415: 13.2 s on the loop on 2026-11-27); answered once the run is committed.
  await d.history.addRunApart({ ...r.info, source: 'local', key, repo: r.info.repo ?? d.repo(), machine, sandbox: sandbox || undefined, ...tags }, r.tests);
  return { ok: true };
}

/** A run's workers as it starts: the daemon sends its finished file later, maybe after the worker has left the sandbox. */
export async function noteLocalRunStart(d: LocalRunsDeps, machine: string, sandbox: string, file: string): Promise<void> {
  const tags = localRunTags(d.tags, machine, sandbox);
  if (tags.tagged === 'none') return;
  await d.history.idle();
  d.history.noteStart(localRunKey(machine, sandbox, file), tags);
}

// ---------------------------------------------------------------- the hub's side

export type LocalRunCall =
  | { kind: 'record'; machine: string; sandbox: string; file: string; record: string }
  | { kind: 'started'; machine: string; sandbox: string; file: string }
  | { kind: 'moved'; run: RunInfo; tests: TestCase[] };

/** Asks the Final Factory cell; undefined when the hub has no such cell. */
export type LocalRunAsk = (body: LocalRunCall) => Promise<{ status: number; body: string }> | undefined;

/** The cell's answer; anything but a stored or an unreadable record is `retry`. */
export async function sendLocalRun(ask: LocalRunAsk, body: LocalRunCall): Promise<LocalRunAnswer & { added?: boolean }> {
  const later = (error: string) => ({ ok: false, retry: true, error });
  const r = await ask(body);
  if (!r) return later('this hub has no Final Factory cell registered');
  let a: { ok?: unknown; added?: unknown; error?: unknown } | undefined;
  try {
    a = JSON.parse(r.body) as typeof a;
  } catch {
    // Not the route's answer: said below with its status.
  }
  if (r.status === 200 && a?.ok === true) return { ok: true, ...(typeof a.added === 'boolean' ? { added: a.added } : {}) };
  const why = typeof a?.error === 'string' ? a.error : r.body.slice(0, 200);
  // Only the route's own word that the record is unreadable is final.
  if (r.status === 200 && a?.ok === false) return { ok: false, error: why };
  if (r.status === 404 && a?.error === NO_SUCH_CALL) return later('the Final Factory cell runs code from before w11632');
  return later(`the Final Factory cell did not store it (${r.status || 'no connection'}: ${why})`);
}

// ---------------------------------------------------------------- the cell's side

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** POST /internal/test-history-run in the cell. */
export async function cellLocalRunAnswer(d: LocalRunsDeps, body: unknown): Promise<{ status: number; body: unknown }> {
  const b = (body ?? {}) as Record<string, unknown>;
  try {
    if (b.kind === 'moved') {
      const run = b.run as RunInfo | undefined;
      if (!run || run.source !== 'local' || !text(run.key, 400) || !run.key.startsWith('local:') || !text(run.finished, 40) || !Array.isArray(b.tests)) {
        return { status: 400, body: { error: 'a moved run needs run (a local one, with its key) and tests' } };
      }
      return { status: 200, body: { ok: true, added: await addMovedRun(d, run, b.tests as TestCase[]) } };
    }
    const { machine, sandbox, file } = b;
    if (!text(machine, 200) || !machine || !text(sandbox, 80) || !text(file, 80) || !file) return { status: 400, body: { error: 'a local run needs machine, sandbox and file' } };
    if (b.kind === 'started') {
      await noteLocalRunStart(d, machine, sandbox, file);
      return { status: 200, body: { ok: true } };
    }
    if (b.kind === 'record' && typeof b.record === 'string') return { status: 200, body: await recordLocalRun(d, machine, sandbox, file, b.record) };
    return { status: 400, body: { error: 'kind must be record, started or moved' } };
  } catch (e) {
    return { status: 500, body: { error: String((e as Error)?.message ?? e).slice(0, 200) } };
  }
}

/** Set in the cell's meta once its database was copied, so there is one copy, from before the first moved run. */
export const MOVE_BACKUP_META = 'local_runs_move_backup';
export const moveBackupFile = (h: TestHistory) => `${h.file}.before-w11632`;

async function addMovedRun(d: LocalRunsDeps, run: RunInfo, tests: TestCase[]): Promise<boolean> {
  const h = d.history;
  // Already here: nothing to write, so nothing to back up either.
  if (h.hasRun(run.key)) return false;
  // The writer thread takes one ask at a time, so a second call finds the first one's copy.
  await h.backupOnceApart(moveBackupFile(h), MOVE_BACKUP_META);
  // Its worker by the session in its record, or as its start was noted here (the cell's own daemon saw the file too). Never
  // by who is in the sandbox today: no sandbox is passed.
  const tags = localRunTags(d.tags, run.machine ?? '', '', run.sessions?.length === 1 ? run.sessions[0] : undefined, h.startTags(run.key));
  return (await h.addRunApart({ ...run, ...(tags.tagged === 'none' ? {} : tags) }, tests)).added;
}

const BACKUP_DAYS = 14;
/** The copy is as large as the database (1.5 GB at the split): removed two weeks after it was made. */
export function dropOldMoveBackup(h: TestHistory, now = Date.now()): boolean {
  const at = Date.parse(h.meta(MOVE_BACKUP_META) ?? '');
  const file = moveBackupFile(h);
  if (!(now - at > BACKUP_DAYS * 86_400_000) || !fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}

// ---------------------------------------------------------------- the hub's one move

/** Set in the hub's meta once every run was answered for. */
export const MOVED_META = 'local_runs_moved';
/** Read from a little before the split: a run the cell has already is not added again (its key). */
const BEFORE_SPLIT_MS = 2 * 60 * 60_000;

/**
 * Send the cell every local run this hub stored since the split. Rejects at the first one the cell did not take, and the
 * next try starts over: a run is added once per key. Undefined: it was done before.
 */
export async function moveLocalRuns(h: TestHistory, splitAt: number, ask: LocalRunAsk, now = Date.now()): Promise<{ added: number; had: number } | undefined> {
  if (h.meta(MOVED_META)) return undefined;
  const runs = h.all("SELECT * FROM runs WHERE source = 'local' AND recorded >= ? ORDER BY id", new Date(splitAt - BEFORE_SPLIT_MS).toISOString());
  const done = { added: 0, had: 0 };
  for (const r of runs) {
    const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const list = (v: unknown) => s(v)?.split(',');
    const run: RunInfo = {
      source: 'local', key: String(r.key), repo: s(r.repo), sha: s(r.sha), base: s(r.base), branch: s(r.branch), machine: s(r.machine), sandbox: s(r.sandbox),
      requests: list(r.requests), sessions: list(r.sessions), tagged: s(r.tagged) as RunInfo['tagged'], started: s(r.started), finished: String(r.finished),
      mode: s(r.mode), verdict: s(r.verdict), changes: s(r.changes) ? (JSON.parse(String(r.changes)) as Record<string, string>) : null, url: s(r.url),
    };
    const tests = h
      .all(
        `SELECT t.name, t.categories, x.outcome, x.ms, f.message FROM results x JOIN tests t ON t.id = x.test_id
         LEFT JOIN failures f ON f.run_id = x.run_id AND f.test_id = x.test_id WHERE x.run_id = ? ORDER BY t.id`,
        Number(r.id),
      )
      .map((t): TestCase => ({ name: String(t.name), outcome: t.outcome as TestCase['outcome'], ms: Number(t.ms), ...(s(t.categories) ? { categories: list(t.categories) } : {}), ...(s(t.message) ? { message: String(t.message) } : {}) }));
    const a = await sendLocalRun(ask, { kind: 'moved', run, tests });
    if (!a.ok) throw new Error(`${run.key}: ${a.error}`);
    if (a.added) done.added++;
    else done.had++;
  }
  h.setMeta(MOVED_META, JSON.stringify({ at: new Date(now).toISOString(), ...done }));
  return done;
}
