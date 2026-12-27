/**
 * w11630: whose per-test and CI history test_history answers from. Since the split (H4, 2026-12-25) the portal-only hub
 * runs no project features, so the CI collector (server/ciMetricsCollect.ts) fills the Final Factory cell's
 * test-history.db, and the hub's copy stopped where the split left it. The hub therefore asks the cell, by the signed
 * POST /internal/test-history, for every query and every write (a label belongs where the rows are). A cell that does
 * not answer is an error that says so: the hub's old copy is never passed off as today's.
 */
import { NO_SUCH_CALL } from './cellIdentity.ts';

export type TestHistoryQuery = (a: Record<string, unknown>, by: string) => Promise<string>;

/** 200 rows of cut cells pass the 64 KB an /internal answer may hold by default; a SELECT alone may run 10 s. */
export const TEST_HISTORY_CALL = { maxBytes: 4 * 1024 * 1024, deadlineMs: 45_000 };

/** The queries that read no local run, so that the hub's own rows cannot be missing from them; the writes too. */
const NO_LOCAL_RUNS = new Set(['ci_scoreboard', 'ci_breaks', 'ci_markers', 'ci_mark', 'gate_tuning', 'set_label', 'relabel']);

export const HUB_LOCAL_NOTE =
  "Note: some workers' local runs since the split of 2026-12-25 are recorded at the hub only and are not counted here; query local_runs lists them.";
export const HUB_LOCAL_TITLE =
  "The hub's own record of local runs (some reached only the hub since the split of 2026-12-25; a run from before it is in both lists, count it once):";

export interface HubTestHistoryDeps {
  /** Asks the Final Factory cell; undefined when the hub has no such cell. */
  call: (body: { args: Record<string, unknown>; by: string }) => Promise<{ status: number; body: string }> | undefined;
  /** This process's own test-history.db: only its local runs are still written. */
  own: TestHistoryQuery;
}

/** test_history on a portal-only hub. */
export function hubTestHistoryQuery(d: HubTestHistoryDeps): TestHistoryQuery {
  const ask = async (args: Record<string, unknown>, by: string): Promise<string> => {
    const stale = "The hub's own copy ends at the split of 2026-12-25, so it is not shown.";
    const r = await d.call({ args, by });
    if (!r) throw new Error(`The test and CI history is kept by the Final Factory cell, and this hub has none registered. ${stale}`);
    let parsed: { text?: unknown; error?: unknown } | undefined;
    try {
      parsed = JSON.parse(r.body) as typeof parsed;
    } catch {
      // Not the route's answer: said below with its status.
    }
    if (r.status === 200 && typeof parsed?.text === 'string') return parsed.text;
    if (r.status === 404 && parsed?.error === NO_SUCH_CALL) {
      throw new Error(`The Final Factory cell runs code from before w11630 and cannot answer test_history yet; it can once it is updated. ${stale}`);
    }
    // The query's own refusal (a bad SELECT, a missing argument) reads as it would here.
    if (r.status === 400 && typeof parsed?.error === 'string') throw new Error(parsed.error);
    const why = typeof parsed?.error === 'string' ? parsed.error : r.body.slice(0, 200);
    throw new Error(`The Final Factory cell, which keeps the test and CI history, did not answer (${r.status || 'no connection'}: ${why}). ${stale}`);
  };
  return async (args, by) => {
    const text = await ask(args, by);
    const query = String(args.query);
    if (NO_LOCAL_RUNS.has(query)) return text;
    if (query !== 'local_runs') return `${text}\n\n${HUB_LOCAL_NOTE}`;
    return `${text}\n\n${HUB_LOCAL_TITLE}\n${await d.own(args, by)}`;
  };
}

/** POST /internal/test-history in the cell: its own history answers, and a refused query is a 400 with the reason. */
export async function cellTestHistoryAnswer(own: TestHistoryQuery, body: unknown): Promise<{ status: number; body: unknown }> {
  const b = body as { args?: unknown; by?: unknown } | null;
  if (!b?.args || typeof b.args !== 'object' || Array.isArray(b.args) || typeof b.by !== 'string' || !b.by) {
    return { status: 400, body: { error: 'test-history needs args and by' } };
  }
  try {
    return { status: 200, body: { text: await own(b.args as Record<string, unknown>, b.by) } };
  } catch (e) {
    return { status: 400, body: { error: (e as Error).message } };
  }
}
