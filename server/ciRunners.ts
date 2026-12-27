// w9551: the portal's side of the ci_runners setting. It reads GitHub's runner lists (the organization's and the game's
// and ffu's repositories'), keeps the last good read, works out each machine's plan from its daemon's runners, their kinds
// (GitHub labels) and the setting (shared/ciRunnerCounts.ts planRunners), and says each runner's live state for the tool's
// read-back and list_machines. It only reads GitHub: nothing here creates, registers or deletes a runner.

import { ghGet } from './ghBudget.ts';
import type { RunOptions, RunResult } from './proc.ts';
import { nextRunnerPage } from '../machine/awayRunners.ts';
import {
  CI_RUNNER_KINDS,
  ciRunnerCountOf,
  ciRunnerStateText,
  planRunners,
  runnerKindOf,
  type CiRunnerCountsRecord,
  type CiRunnerGithub,
  type CiRunnerPlan,
  type CiRunnersReport,
  type PlanInput,
} from '../shared/ciRunnerCounts.ts';

type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

/** The runner lists read: the organization's (its runner group ffu-machines, w6824) and the repositories' own. */
export const RUNNER_LISTS = ['orgs/Final-Factory/actions/runners', 'repos/Final-Factory/ffu/actions/runners', 'repos/Final-Factory/FinalFactory/actions/runners'];
/** How often GitHub is read (each list with its etag: an unchanged one answers 304). */
export const READ_EVERY_MS = 3 * 60_000;
/** A list refused (a token without the permission) is asked for again after this. */
const REFUSED_FOR_MS = 60 * 60_000;

interface GhRunnerBody {
  runners?: { id?: number; name?: string; status?: string; busy?: boolean; labels?: { name?: string }[] }[];
  total_count?: number;
}

export interface CiRunnersGithubDeps {
  run(): Runner;
  now(): number;
  log(line: string): void;
}

/** GitHub's runners by name (lower case), as last read. */
export class CiRunnersGithub {
  private byName = new Map<string, CiRunnerGithub & { name: string }>();
  private at?: number;
  private refused = new Map<string, number>();
  private reading = false;

  private readonly d: CiRunnersGithubDeps;

  constructor(d: CiRunnersGithubDeps) {
    this.d = d;
  }

  /** When GitHub was last read whole enough to plan on (at least one list), or undefined: never. */
  readAt(): number | undefined {
    return this.at;
  }

  get(name: string): CiRunnerGithub | undefined {
    return this.byName.get(name.toLowerCase());
  }

  /** Every list once; a list that fails keeps its runners out of this read, and when none answered the last read holds. */
  async read(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      const opts: RunOptions = { timeoutMs: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
      const run = this.d.run();
      const next = new Map<string, CiRunnerGithub & { name: string }>();
      let any = false;
      for (const list of RUNNER_LISTS) {
        const until = this.refused.get(list);
        if (until !== undefined && this.d.now() < until) continue;
        const got: NonNullable<GhRunnerBody['runners']> = [];
        let ok = true;
        for (let page: number | undefined = 1; page !== undefined; ) {
          const r = await ghGet(run, `${list}?per_page=100${page > 1 ? `&page=${page}` : ''}`, opts, 'ci_runners');
          if (r.code !== 0) {
            if (/\b(403|404)\b|Resource not accessible|Not Found/i.test(`${r.stdout} ${r.stderr}`)) {
              this.refused.set(list, this.d.now() + REFUSED_FOR_MS);
              this.d.log(`[machines] ci_runners: GitHub refused ${list}; asked again in ${REFUSED_FOR_MS / 60_000} minutes (w9551)`);
            }
            ok = false;
            break;
          }
          let body: GhRunnerBody;
          try {
            body = JSON.parse(r.stdout) as GhRunnerBody;
          } catch {
            ok = false;
            break;
          }
          got.push(...(body.runners ?? []));
          page = nextRunnerPage(page, body, got.length);
        }
        if (!ok) continue;
        any = true;
        for (const g of got) {
          if (!g.name || next.has(g.name.toLowerCase())) continue;
          next.set(g.name.toLowerCase(), { name: g.name, status: g.status ?? 'unknown', busy: !!g.busy, labels: (g.labels ?? []).map((l) => l.name ?? '').filter(Boolean) });
        }
      }
      if (any) {
        this.byName = next;
        this.at = this.d.now();
      }
    } finally {
      this.reading = false;
    }
  }
}

/**
 * Machine `id`'s plan: its daemon's runners that GitHub lists (a runner GitHub does not list is never planned: it is not
 * registered, so it is left as it is), each of its kind, against the setting. Undefined until both the daemon's report
 * and a GitHub read are in.
 */
export function planFor(id: string, report: CiRunnersReport | undefined, entries: CiRunnerCountsRecord | undefined, gh: Pick<CiRunnersGithub, 'get' | 'readAt'>): CiRunnerPlan | undefined {
  if (!report || gh.readAt() === undefined) return undefined;
  const inputs: PlanInput[] = [];
  for (const r of report.runners) {
    const g = gh.get(r.name);
    if (!g) continue;
    inputs.push({ name: r.name, kind: runnerKindOf(g.labels), busy: r.state === 'busy', running: r.state === 'busy' || r.state === 'running' });
  }
  return planRunners(id, inputs, entries);
}

/** What ciRunnersText says beside the report itself. */
export interface CiRunnersSay {
  /** The hold that stops these runners, or (w11510) one of agents only, which does not. */
  stops?: string;
  agentsOnly?: string;
  /** w11634: the report's age when it is not the state now (MachineManager.ciReadingOld). */
  oldMs?: number;
  /** w11634: the main daemon runs them for the main portal; this one only shows them. */
  elsewhere?: boolean;
}

export const RUNNERS_ELSEWHERE = "the computer's main daemon runs them for the main portal, which sets their counts and holds";

const ageText = (ms: number): string => {
  if (!Number.isFinite(ms)) return 'of unknown age';
  const min = Math.round(ms / 60_000);
  const [d, h, m] = [Math.floor(min / 1440), Math.floor((min % 1440) / 60), min % 60];
  return `${d ? `${d} d ` : ''}${d || h ? `${h} h ` : ''}${m} min old`;
};

/** The read-back: each kind's count (set, default or all) and each runner's live state. */
export function ciRunnersText(id: string, report: CiRunnersReport | undefined, entries: CiRunnerCountsRecord | undefined, gh: Pick<CiRunnersGithub, 'get' | 'readAt'>, now = Date.now(), hold?: CiRunnersSay): string {
  const kinds = CI_RUNNER_KINDS.map((k) => {
    const e = entries?.[k];
    const c = ciRunnerCountOf(id, k, entries);
    const n = c.count === null ? 'all' : String(c.count);
    if (e) return `${k} ${n} (set by ${e.by} at ${e.at.slice(0, 16).replace('T', ' ')}Z: ${e.why})`;
    return c.source === 'default' ? `${k} ${n} (default: ${c.why})` : `${k} all`;
  });
  const lines = [
    hold?.elsewhere
      ? `ci runners (w9551, w11634): ${RUNNERS_ELSEWHERE}${report?.planWhy ? `. Its plan: ${report.planWhy}` : ''}`
      : `ci runners (w9551, ci_runners): ${kinds.join('; ')}`,
  ];
  // w11510: a hold that stops these runners, or one of agents only that does not
  if (hold?.stops) lines.push(`  HELD, everything: each runner stops once its job ends (${hold.stops})`);
  else if (hold?.agentsOnly) lines.push(`  HELD for agents only: these runners go on at the counts above (${hold.agentsOnly})`);
  if (report && hold?.oldMs !== undefined) lines.push(`  OLD READING, ${ageText(hold.oldMs)}: not the state now.${hold.elsewhere ? " The main portal's ci_runners shows that." : ''}`);
  if (!report && hold?.elsewhere) lines.push("  no reading here yet: the main portal's ci_runners shows them");
  else if (!report) lines.push('  its daemon has not reported its runners yet (it reports within a minute of its link, from the w9551 deploy on)');
  else {
    const seen = gh.readAt();
    lines.push(`  runners (daemon ${report.at.slice(0, 19).replace('T', ' ')}Z${report.planAt ? `, plan from ${report.planAt.slice(0, 16).replace('T', ' ')}Z` : ', no plan yet: its code defaults hold'}; GitHub ${seen === undefined ? 'not read yet' : `read ${Math.round((now - seen) / 1000)} s ago`}):`);
    if (!report.runners.length) lines.push('    none installed');
    for (const r of report.runners) lines.push(`    ${ciRunnerStateText(r, gh.get(r.name), hold?.stops?.slice(0, 120), seen === undefined ? undefined : `read ${Math.max(0, Math.round((now - seen) / 1000))} s ago`)}`);
  }
  return lines.join('\n');
}
