// w9551: how many CI runners of each kind a machine runs, as a live setting (the ci_runners tool), the plan the portal sends
// each daemon from it, and the runners' live state the daemon reports back. No imports: light modules read it.
//
// lothsahn, 2026-12-17 (w9551): "make the number of workers that are enabled on a machine (for each type, category,
// whatever) configurable via a setting you can just adjust. That way it's not hardcoded in code and doesn't require a PR.
// You should be able to upscale and downscale CI runners, as long as those runners are already created in github".
//
// Nothing here creates, registers, unregisters or deletes a runner: a runner is scaled only when it is already registered on
// GitHub and installed on its machine. Scaling down drains: an idle listener is suspended at once, a busy one after its job
// (machine/loadRunners.ts, the hold's own path). Scaling up resumes what the setting suspended, and starts a stopped runner
// only when its kind has a count set (an entry or a machine default), never by the "all" every machine has by default.

/**
 * The kinds of runner, by their GitHub labels (runnerKindOf): the game's (FinalFactory's FFBox containers, label
 * ffgithubrunners), ffu's GPU runners (ffu-gpu), ffu's world runner (ffu-world), the other ffu runners (ffu), and anything
 * else (other). Read from GitHub's runner list on 2026-12-17: ffgithubrunners on ffghr-loth2400-1..7; ffu on
 * ffghr-loth2400-ffu1/ffu3, ffu-beast-2/-3, ffu-lothlaptop-3/-4; ffu-gpu on ffu-beast, ffu-biscuit, ffu-lothdesktop-1/-2,
 * ffu-lothlaptop-1/-2; ffu-world on ffu-biscuit-world.
 */
export const CI_RUNNER_KINDS = ['game', 'ffu', 'ffu-gpu', 'ffu-world', 'other'] as const;
export type CiRunnerKind = (typeof CI_RUNNER_KINDS)[number];

/** A runner's kind from its GitHub labels: ffu-gpu before ffu (a GPU runner carries both), ffu-world, the game's, ffu, other. */
export function runnerKindOf(labels: readonly string[]): CiRunnerKind {
  const has = (l: string) => labels.some((x) => x.toLowerCase() === l);
  if (has('ffu-gpu')) return 'ffu-gpu';
  if (has('ffu-world')) return 'ffu-world';
  if (has('ffgithubrunners')) return 'game';
  if (has('ffu') || labels.some((x) => /^ffu-/i.test(x))) return 'ffu';
  return 'other';
}

/** One kind's count as an orchestrator or the dispatcher set it (ci_runners): a number, or null for all; who, why, when. */
export interface CiRunnerCountEntry {
  count: number | null;
  why: string;
  by: string;
  at: string;
}
export type CiRunnerCountsRecord = Partial<Record<CiRunnerKind, CiRunnerCountEntry>>;

/** A machine's defaults: a count per kind, and `rest` for every kind not named (absent: all). */
export interface CiRunnerDefault {
  counts: Partial<Record<CiRunnerKind, number>>;
  rest?: number;
  why: string;
}

/**
 * The defaults, for a kind nobody has set on that machine (its Machine.ciRunnerCounts has no entry): what the code held before
 * w9551, so nothing changes on the deploy. LothLaptop: w8413's ban (every kind 0, machine/noCiRunners.ts NO_CI_RUNNERS) with
 * w9541's four ffu runners on (lothsahn, 2026-12-17: "Actually turn on all 4": ffu-lothlaptop-1/-2 are ffu-gpu, -3/-4 ffu).
 * Every other machine: all its runners, of every kind (no entry).
 */
export const CI_RUNNER_COUNT_DEFAULTS: Record<string, CiRunnerDefault> = {
  lothlaptop: {
    counts: { ffu: 2, 'ffu-gpu': 2 },
    rest: 0,
    why: 'w8413\'s ban ("LothLaptop takes no build or test work") with w9541\'s four ffu runners on (lothsahn: "Actually turn on all 4")',
  },
};

/** The largest count the tool takes (a machine has a handful of runners; this only catches a typo). */
export const MAX_CI_RUNNER_COUNT = 64;

/**
 * The tool's count as given: a number, or text an MCP client sent in its place ("1", " 0 ", "ALL"). A whole number as text
 * becomes the number, all and default their word; anything else is passed on as it is, so the range check refuses it.
 */
export function ciRunnerCountArg(v: number | string | undefined): number | 'all' | 'default' | undefined {
  if (v === undefined || typeof v === 'number') return v;
  const t = v.trim().toLowerCase();
  if (t === 'all' || t === 'default') return t;
  if (/^\d{1,3}$/.test(t)) return Number(t);
  return Number.NaN;
}

/** Kind `kind`'s count on machine `id`: its entry, else its default, else null (all); `set` when one of those named it. */
export function ciRunnerCountOf(id: string, kind: CiRunnerKind, entries: CiRunnerCountsRecord | undefined): { count: number | null; set: boolean; source: 'entry' | 'default' | 'all'; why?: string } {
  const e = entries?.[kind];
  if (e) return { count: e.count, set: e.count !== null, source: 'entry', why: e.why };
  const d = Object.hasOwn(CI_RUNNER_COUNT_DEFAULTS, id.toLowerCase()) ? CI_RUNNER_COUNT_DEFAULTS[id.toLowerCase()] : undefined;
  if (d) {
    const n = Object.hasOwn(d.counts, kind) ? d.counts[kind] : d.rest;
    if (n !== undefined) return { count: n, set: true, source: 'default', why: d.why };
  }
  return { count: null, set: false, source: 'all' };
}

/** w9597: listener health/stall/restart status reported by machine/runnerListenerHeal.ts. */
export interface CiRunnerHealth {
  status: 'healthy' | 'dead' | 'stalled';
  mode?: 'off' | 'warn' | 'enforce';
  logAgeMin?: number;
  githubSocket?: boolean;
  detail?: string;
  restarts24h?: number;
  lastRestartAt?: string;
}

/** One runner installed on a machine, as its daemon reports it (CiRunnersReport). */
export interface CiRunnerLocal {
  /** Its GitHub name (its .runner's agentName, else its folder's name). */
  name: string;
  /** Its folder. */
  root: string;
  /**
   * busy: its listener runs a job; running: its listener runs (polls GitHub for a job); suspended: its listener is suspended
   * (this setting, a hold or a timed run: `by`); stopped: no listener runs; set-aside: no listener, and its registration is
   * set aside (w8413), so nothing can connect it.
   */
  state: 'busy' | 'running' | 'suspended' | 'stopped' | 'set-aside';
  /** Who suspended it: the setting (scaled), a person's hold (hold), the machine's own pause (pause), a timed run (timed), the CPU gate (gate). */
  by?: 'scaled' | 'hold' | 'pause' | 'timed' | 'gate';
  /** The plan's word on it: on, off, or absent when the plan does not name it. */
  plan?: 'on' | 'off';
  /** w9597: listener health/stall/restart status from machine/runnerListenerHeal.ts. */
  health?: CiRunnerHealth;
}

/** What a daemon reports of its CI runners (w9551): each one installed, and when its plan came. */
export interface CiRunnersReport {
  runners: CiRunnerLocal[];
  /** When the plan in force came from the portal; absent: no plan yet (the machine's code defaults hold). */
  planAt?: string;
  at: string;
  /** w11634: the plan's own words (CiRunnerPlan.why): the counts in force, for a portal that does not set them. */
  planWhy?: string;
  /** w11634: a project's daemon passed on the main daemon's report: `at` is the main daemon's look. */
  via?: 'main';
}

/** w11634: a reading nothing keeps current is called old past this. A project's daemon passes a fresh one on every 5 minutes. */
export const CI_READING_OLD_MS = 15 * 60_000;

/**
 * w11634: how old a report is once it can no longer be taken for the state now, else undefined. `linked`: the runners' own
 * daemon is linked to this portal, and it reports every change, so its last report holds however long ago it was.
 */
export function ciReadingOldMs(report: CiRunnersReport, now: number, linked: boolean): number | undefined {
  if (linked) return undefined;
  const at = Date.parse(report.at);
  const age = Number.isFinite(at) ? now - at : Infinity;
  return age > CI_READING_OLD_MS ? age : undefined;
}

/** The plan the portal sends a daemon: the runners to run (on) and to drain (off), by name; one it does not name is left as it is. */
export interface CiRunnerPlan {
  on: string[];
  off: string[];
  /** The runners of `on` whose kind has a count set: started when no listener of theirs runs (never by "all"). */
  start: string[];
  /** One line per kind it applies, for the daemon's log. */
  why: string;
}

/** A runner the plan decides on: its name, kind, and whether it runs a job or polls now (kept on in that order when scaling down). */
export interface PlanInput {
  name: string;
  kind: CiRunnerKind;
  busy?: boolean;
  running?: boolean;
}

/**
 * The plan for machine `id`: for each kind, its count's runners stay on and the rest are drained. Kept on first: one running a
 * job, then one whose listener runs, then by name (ffu-x-1 before ffu-x-2); so scaling down drains idle runners before busy
 * ones, and a runner already drained stays drained when the count does not change (no flapping between looks).
 */
export function planRunners(id: string, runners: readonly PlanInput[], entries: CiRunnerCountsRecord | undefined): CiRunnerPlan {
  const plan: CiRunnerPlan = { on: [], off: [], start: [], why: '' };
  const lines: string[] = [];
  for (const kind of CI_RUNNER_KINDS) {
    const mine = runners.filter((r) => r.kind === kind);
    if (!mine.length) continue;
    const c = ciRunnerCountOf(id, kind, entries);
    const ranked = [...mine].sort((a, b) => Number(!!b.busy) - Number(!!a.busy) || Number(!!b.running) - Number(!!a.running) || a.name.localeCompare(b.name, 'en', { numeric: true }));
    const keep = c.count === null ? ranked.length : Math.min(c.count, ranked.length);
    for (const [i, r] of ranked.entries()) {
      if (i < keep) {
        plan.on.push(r.name);
        if (c.set) plan.start.push(r.name);
      } else plan.off.push(r.name);
    }
    lines.push(`${kind} ${keep} of ${mine.length} (${c.count === null ? 'all' : c.count}${c.source === 'entry' ? ', set' : c.source === 'default' ? ', default' : ''})`);
  }
  plan.on.sort();
  plan.off.sort();
  plan.start.sort();
  plan.why = lines.join('; ');
  return plan;
}

const names = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(s)) ? v.slice(0, 64) : undefined;

/** A plan as the daemon takes it from the wire: undefined for a malformed one (ignored, the kept plan holds). */
export function ciRunnerPlanOf(v: unknown): CiRunnerPlan | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const on = names(o.on);
  const off = names(o.off);
  const start = names(o.start ?? []);
  if (!on || !off || !start) return undefined;
  return { on, off, start: start.filter((s) => on.includes(s)), why: typeof o.why === 'string' ? o.why.slice(0, 500) : '' };
}

const STATES = new Set(['busy', 'running', 'suspended', 'stopped', 'set-aside']);
const BYS = new Set(['scaled', 'hold', 'pause', 'timed', 'gate']);
const HEALTH_STATES = new Set(['healthy', 'dead', 'stalled']);
const HEAL_MODES = new Set(['off', 'warn', 'enforce']);

function ciRunnerHealthOf(v: unknown): CiRunnerHealth | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const h = v as Record<string, unknown>;
  if (!HEALTH_STATES.has(h.status as string)) return undefined;
  return {
    status: h.status as CiRunnerHealth['status'],
    ...(HEAL_MODES.has(h.mode as string) ? { mode: h.mode as CiRunnerHealth['mode'] } : {}),
    ...(typeof h.logAgeMin === 'number' && Number.isFinite(h.logAgeMin) ? { logAgeMin: Math.max(0, Math.round(h.logAgeMin)) } : {}),
    ...(typeof h.githubSocket === 'boolean' ? { githubSocket: h.githubSocket } : {}),
    ...(typeof h.detail === 'string' && h.detail ? { detail: h.detail.slice(0, 240) } : {}),
    ...(typeof h.restarts24h === 'number' && Number.isFinite(h.restarts24h) && h.restarts24h > 0 ? { restarts24h: Math.round(h.restarts24h) } : {}),
    ...(typeof h.lastRestartAt === 'string' && h.lastRestartAt ? { lastRestartAt: h.lastRestartAt.slice(0, 40) } : {}),
  };
}

/** A daemon's report as the portal keeps it, or undefined for a malformed one. */
export function ciRunnersReportOf(v: unknown): CiRunnersReport | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.runners) || typeof o.at !== 'string') return undefined;
  const runners: CiRunnerLocal[] = [];
  for (const r of o.runners.slice(0, 64) as Record<string, unknown>[]) {
    if (!r || typeof r.name !== 'string' || typeof r.root !== 'string' || !STATES.has(r.state as string)) continue;
    const health = ciRunnerHealthOf(r.health);
    runners.push({
      name: r.name.slice(0, 120),
      root: r.root.slice(0, 300),
      state: r.state as CiRunnerLocal['state'],
      ...(BYS.has(r.by as string) ? { by: r.by as CiRunnerLocal['by'] } : {}),
      ...(r.plan === 'on' || r.plan === 'off' ? { plan: r.plan } : {}),
      ...(health ? { health } : {}),
    });
  }
  return {
    runners,
    at: o.at.slice(0, 40),
    ...(typeof o.planAt === 'string' ? { planAt: o.planAt.slice(0, 40) } : {}),
    ...(typeof o.planWhy === 'string' && o.planWhy ? { planWhy: o.planWhy.slice(0, 500) } : {}),
    ...(o.via === 'main' ? { via: 'main' as const } : {}),
  };
}

/** A runner's GitHub side, as the portal last read it (org and repository runner lists). */
export interface CiRunnerGithub {
  status: string;
  busy: boolean;
  labels: string[];
}

/** One runner's live state in a few words: "ffu-beast-2 (ffu): busy, plan on, GitHub online busy". `hold`: the hold on its machine, named for a runner it stopped (w11510). `ghAge`: how old the GitHub reading is ("2 min old"; w11667). */
export function ciRunnerStateText(r: CiRunnerLocal, gh: CiRunnerGithub | undefined, hold?: string, ghAge?: string): string {
  const local = r.state === 'suspended' ? `suspended${r.by ? ` (${r.by === 'scaled' ? 'scaled down' : r.by === 'hold' ? `stopped by the hold${hold ? `: ${hold}` : ''}` : r.by === 'pause' ? "stopped by the computer's pause" : r.by === 'timed' ? 'timed run' : 'CPU gate'})` : ''}` : r.state;
  const kind = gh ? runnerKindOf(gh.labels) : undefined;
  // w11667: GitHub's side lags (it is read every few minutes, and GitHub itself notices a stopped listener late): where it
  // and the computer's own look disagree, say so, or "suspended, GitHub offline busy" reads as a job cut off
  const stale = !gh ? '' : gh.busy && r.state !== 'busy' ? 'STALE or late: the computer sees no job on it' : gh.status === 'online' && (r.state === 'suspended' || r.state === 'stopped') ? `STALE or late: it is ${r.state} on the computer` : '';
  const note = [ghAge ?? '', stale].filter(Boolean).join('; ');
  const github = gh ? `GitHub ${gh.status}${gh.busy ? ' busy' : ''}${note ? ` (${note})` : ''}` : 'GitHub not read';
  const heal = r.health
    ? (() => {
        const h = r.health;
        const modeTag = h.mode ? ` [${h.mode}]` : '';
        const restarts = h.restarts24h ? `, ${h.restarts24h} heal restart${h.restarts24h === 1 ? '' : 's'} in 24h` : '';
        if (h.status === 'healthy') return `, listener healthy${modeTag}${restarts}`;
        return `, listener ${h.status.toUpperCase()}${modeTag}${h.detail ? ` (${h.detail})` : ''}${restarts}`;
      })()
    : '';
  return `${r.name}${kind ? ` (${kind})` : ''}: ${local}${r.plan ? `, plan ${r.plan}` : ''}, ${github}${heal}`;
}
