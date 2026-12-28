// The nightly e2e lab's results into the ledger (docs/intake.md, "Nightly e2e regressions"): what a night's report
// must look like, which results become work, and the request each becomes. Pure: server/intake.ts matches them
// against the ledger and files them. The lab is the team's own (FinalFactory scripts/nightly/ffnightly.py) and posts
// with a scoped API key, but its text is still cleaned and cut before it reaches a brief.
import { cleanLine, type IntakeDraft, type IntakeSettings } from './intakeRules.ts';
import { wordFailure, type Failure } from './failurePriority.ts';
import type { NightlyNight, NightlyRelease, WorkPriority, WorkTriage } from '../shared/types.ts';

export const NIGHTLY_REPORT_VERSION = 1;
const MAX_RESULTS = 60;
/** The most of the lab's report.md a night keeps (a report holds 400,000 characters; the rest is the sections). */
const MAX_MARKDOWN = 300_000;

export type NightlyClass = 'new' | 'still' | 'flaky' | 'loaded';

/** One failing or flaky scenario of a night, as the lab reports it. */
export interface NightlyResult {
  scenario: string;
  title?: string;
  /** The scenario's file in the game repo ("scripts/nightly/scenarios/chaos-mp.json" for a generated chaos scenario). */
  file?: string;
  /** new: passed (or was not run) the night before; still: failed then too; flaky: failed, then passed on the rerun. */
  class: NightlyClass;
  step?: string;
  reason?: string;
  /** The first attempt's oracle, when the rerun failed too. */
  firstTry?: string;
  /** The scenario's evidence folder on the lab machine. */
  evidence?: string;
  desyncReports?: string[];
  lastGreen?: { night: string; sha: string };
  /** The first night of the current red streak (tonight for a new regression). */
  firstRed?: { night: string; sha: string };
  /** Nights running it has been flaky, tonight included. */
  flakyNights?: number;
  /** Entries of the lab's regression ledger (scripts/nightly/ledger.json) this scenario proves. */
  ledger?: { id: string; title: string; status: string }[];
  /** Whether the failing code is in a release (the lab checks the first red commit against the release commits). */
  release?: NightlyRelease;
  compare?: string;
  repro?: string;
}

export interface NightlyReport {
  v: number;
  /** The night ("2026-09-30"), the lab's name and the master commit it tested. */
  date: string;
  lab: string;
  sha: string;
  /** The release that contains the tested commit, or none yet. */
  release?: NightlyRelease;
  /** Where the night's report.md is: on the lab, and BEAST's copy. */
  report?: { lab?: string; beast?: string };
  /** The night's report.md as the lab wrote it (w2613), when it sends it: filed on the request, so any computer reads it. */
  markdown?: string;
  results: NightlyResult[];
  /** w11425: speed-floor failures on a loaded lab ("lab loaded, not judged"), queued for a quiet rerun instead of filed as regressions. */
  loadedReruns?: NightlyResult[];
  /** w4445: resend that only records the night without filing regressions or posting to #dev-chat. */
  recordOnly?: boolean;
  /**
   * How the night went (w864; a lab from before says nothing, and its results decide): passed, failed (a new or still
   * failing scenario), or broken (one cause, a failed build or a startup error across the battery, the lab; its
   * results are not filed one by one). A broken night may have no commit yet (sha "").
   */
  status?: 'passed' | 'failed' | 'broken';
  cause?: string;
  counts?: NonNullable<NightlyNight['counts']>;
  /** The portal's run request that started the night ("w901"), when a worker did. */
  request?: string;
  /** w11661: the night's Windows player, published for the Steam lobby test that FF Factory runs after the report. */
  steamPair?: { player: string };
}

const SCENARIO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SHA = /^[0-9a-f]{7,40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;
const SCENARIO_FILE = /^scripts\/nightly\/scenarios\/[\w.-]+\.json$/;
const COMPARE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/compare\/[0-9a-f]{7,40}\.\.\.[0-9a-f]{7,40}$/;

const str = (v: unknown, max: number) => (typeof v === 'string' ? cleanLine(v, max) : '');
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

function nightSha(v: unknown): { night: string; sha: string } | undefined {
  const o = obj(v);
  const night = str(o?.night, 20);
  const sha = str(o?.sha, 40).toLowerCase();
  return DATE.test(night) && SHA.test(sha) ? { night, sha } : undefined;
}

function release(v: unknown): NightlyRelease | undefined {
  const o = obj(v);
  if (!o || !['yes', 'maybe', 'no'].includes(o.shipped as string)) return undefined;
  const version = str(o.version, 40);
  const sha = str(o.sha, 40).toLowerCase();
  const latest = str(o.latest, 40);
  const shipped = o.shipped as NightlyRelease['shipped'];
  return {
    // A release that ships it names its version; without one it cannot say it shipped.
    shipped: shipped !== 'no' && !VERSION.test(version) ? 'no' : shipped,
    ...(shipped !== 'no' && VERSION.test(version) ? { version } : {}),
    ...(shipped !== 'no' && SHA.test(sha) ? { sha } : {}),
    ...(VERSION.test(latest) ? { latest } : {}),
  };
}

/** A night's report as the lab posted it, checked field by field: a report, or why it is refused. */
export function parseNightlyReport(body: unknown): { report: NightlyReport } | { error: string } {
  const b = obj(body);
  if (!b) return { error: 'expected a JSON object' };
  if (b.v !== NIGHTLY_REPORT_VERSION)
    return {
      error: `unknown report version ${JSON.stringify(b.v)} (this portal reads ${NIGHTLY_REPORT_VERSION})`,
    };
  const date = str(b.date, 20);
  const lab = str(b.lab, 40);
  const sha = str(b.sha, 40).toLowerCase();
  if (!DATE.test(date)) return { error: 'date must be YYYY-MM-DD' };
  if (!/^[\w.-]{1,40}$/.test(lab)) return { error: 'lab must be a name (letters, digits, . _ -)' };
  const status = ['passed', 'failed', 'broken'].includes(b.status as string) ? (b.status as NightlyReport['status']) : undefined;
  if (b.status !== undefined && !status) return { error: 'status must be passed, failed or broken' };
  // A broken night may end before it knows the commit (the fetch failed).
  if (!/^[0-9a-f]{40}$/.test(sha) && !(status === 'broken' && sha === '')) return { error: 'sha must be the full 40-character commit' };
  if (!Array.isArray(b.results)) return { error: 'results must be a list' };
  const parseList = (rawList: unknown, allowed: readonly string[]): NightlyResult[] => {
    if (!Array.isArray(rawList)) return [];
    const out: NightlyResult[] = [];
    for (const raw of rawList.slice(0, MAX_RESULTS)) {
      const r = obj(raw);
      const scenario = str(r?.scenario, 80);
      if (!r || !SCENARIO.test(scenario) || !allowed.includes(r.class as string)) continue;
      const ledger = Array.isArray(r.ledger)
        ? r.ledger
            .map(obj)
            .filter((e): e is Record<string, unknown> => !!e && /^[\w.-]{1,20}$/.test(String(e.id ?? '')))
            .slice(0, 5)
            .map((e) => ({
              id: String(e.id),
              title: str(e.title, 160),
              status: str(e.status, 20) || 'open',
            }))
        : [];
      const compare = str(r.compare, 200);
      const file = str(r.file, 120);
      const rel = release(r.release);
      const lastGreen = nightSha(r.lastGreen);
      const firstRed = nightSha(r.firstRed);
      out.push({
        scenario,
        class: r.class as NightlyClass,
        ...(str(r.title, 160) ? { title: str(r.title, 160) } : {}),
        ...(SCENARIO_FILE.test(file) ? { file } : {}),
        ...(str(r.step, 200) ? { step: str(r.step, 200) } : {}),
        ...(str(r.reason, 600) ? { reason: str(r.reason, 600) } : {}),
        ...(str(r.firstTry, 400) ? { firstTry: str(r.firstTry, 400) } : {}),
        ...(str(r.evidence, 300) ? { evidence: str(r.evidence, 300) } : {}),
        ...(Array.isArray(r.desyncReports) && r.desyncReports.length
          ? {
              desyncReports: r.desyncReports
                .slice(0, 6)
                .map((x) => str(x, 200))
                .filter(Boolean),
            }
          : {}),
        ...(lastGreen ? { lastGreen } : {}),
        ...(firstRed ? { firstRed } : {}),
        ...(typeof r.flakyNights === 'number' && Number.isFinite(r.flakyNights) ? { flakyNights: Math.max(0, Math.min(365, Math.round(r.flakyNights))) } : {}),
        ...(ledger.length ? { ledger } : {}),
        ...(rel ? { release: rel } : {}),
        ...(COMPARE.test(compare) ? { compare } : {}),
        ...(str(r.repro, 400) ? { repro: str(r.repro, 400) } : {}),
      });
    }
    return out;
  };
  const results = parseList(b.results, ['new', 'still', 'flaky']);
  const loadedReruns = parseList(b.loadedReruns, ['loaded']);
  const rep = obj(b.report);
  const rel = release(b.release);
  const c = obj(b.counts);
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(10_000, Math.round(v))) : 0);
  const request = str(b.request, 12);
  const markdown = typeof b.markdown === 'string' ? b.markdown.replace(/\0/g, '').slice(0, MAX_MARKDOWN).trim() : '';
  return {
    report: {
      v: NIGHTLY_REPORT_VERSION,
      date,
      lab,
      sha,
      ...(status ? { status } : {}),
      ...(str(b.cause, 600) ? { cause: str(b.cause, 600) } : {}),
      ...(c ? { counts: { ran: count(c.ran), passed: count(c.passed), failed: count(c.failed), flaky: count(c.flaky), env: count(c.env), ...(c.loaded ? { loaded: count(c.loaded) } : {}) } } : {}),
      ...(/^w\d{1,7}$/.test(request) ? { request } : {}),
      ...(rel ? { release: rel } : {}),
      ...(markdown ? { markdown } : {}),
      ...(/^att_[a-z0-9]{6,40}$/.test(str(obj(b.steamPair)?.player, 60)) ? { steamPair: { player: str(obj(b.steamPair)?.player, 60) } } : {}),
      ...(b.recordOnly === true ? { recordOnly: true } : {}),
      ...(rep
        ? {
            report: {
              ...(str(rep.lab, 300) ? { lab: str(rep.lab, 300) } : {}),
              ...(str(rep.beast, 300) ? { beast: str(rep.beast, 300) } : {}),
            },
          }
        : {}),
      ...(loadedReruns.length ? { loadedReruns } : {}),
      results,
    },
  };
}

/** Why a result does not become work: a flaky scenario below the nights threshold. Undefined when it does. */
export function nightlySkip(r: NightlyResult, s: IntakeSettings['nightly']): string | undefined {
  if (r.class !== 'flaky') return undefined;
  const n = r.flakyNights ?? 1;
  return n >= s.flakyNights ? undefined : `flaky ${n} night(s) running, under the ${s.flakyNights} that file it`;
}

/**
 * A nightly regression that is a desync, a crash or a hang (w4810): the desync reports the lab attached, else the lab's own
 * oracle line (its reason, or the first attempt's) naming one. A hitch or a slow frame is not a hang (failurePriority.ts).
 */
export function nightlyFailure(r: NightlyResult): Failure | undefined {
  if (r.desyncReports?.length) return { kind: 'desync', why: `the lab attached desync report ${r.desyncReports[0]}` };
  const f = wordFailure(r.reason ?? '') ?? wordFailure(r.firstTry ?? '');
  return f ? { ...f, why: `the lab's oracle line says "${f.why.replace(/^its \w+ says "|"$/g, '')}"` } : undefined;
}

/**
 * Urgent when the failing code shipped to players (Ben, 2026-09-30) or a scenario failed on a desync, a crash or a hang
 * (lothsahn, w4810: "Desyncs and crashes and hangs should be urgent"); high otherwise.
 */
export function nightlyPriority(results: readonly NightlyResult[]): WorkPriority {
  return results.some((r) => r.release?.shipped === 'yes' || nightlyFailure(r)) ? 'urgent' : 'high';
}

const short = (sha: string) => sha.slice(0, 9);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** "shipped in 0.50.0.53", "may have shipped in 0.50.0.53", "in no release yet (newest 0.50.0.53)". */
export function releaseLine(rel: NightlyRelease | undefined): string {
  if (!rel) return 'unknown (the lab could not check the releases)';
  if (rel.shipped === 'yes') return `shipped in ${rel.version} (the first release that contains the first failing commit${rel.sha ? `, ${short(rel.sha)}` : ''})`;
  if (rel.shipped === 'maybe') return `may have shipped in ${rel.version} (a release between the last green and the first red night${rel.sha ? `, ${short(rel.sha)}` : ''}; bisect to tell)`;
  return `in no release yet${rel.latest ? ` (newest release ${rel.latest})` : ''}`;
}

function what(r: NightlyResult): string {
  if (r.class === 'flaky') return `flaky ${r.flakyNights ?? '?'} nights running`;
  return r.class === 'still' ? 'still failing' : 'new regression';
}

/** The request's title for one scenario. */
export function nightlyTitle(r: NightlyResult, sha: string): string {
  const where = r.release?.shipped === 'yes' ? ` (shipped in ${r.release.version})` : '';
  const head = r.class === 'flaky' ? `${r.scenario} flaky ${r.flakyNights ?? '?'} nights running` : `${r.scenario} fails on master ${short(sha)}`;
  return clip(`Nightly e2e: ${head}${where}`, 120);
}

/** The facts of one scenario, as a brief's section. */
export function scenarioBlock(r: NightlyResult): string[] {
  return [
    `### ${r.scenario} (${what(r)})`,
    `- Scenario: ${r.scenario}${r.title ? `, "${r.title}"` : ''}${r.file ? ` (\`${r.file}\`)` : ''}`,
    `- Oracle: ${r.step ? `failed at step ${r.step}: ` : ''}${r.reason ?? 'no reason recorded'}`,
    ...(r.firstTry ? [`- First try said: ${r.firstTry}`] : []),
    `- Last green night: ${r.lastGreen ? `${r.lastGreen.night} (\`${short(r.lastGreen.sha)}\`)` : 'none on record'}; first red night: ${r.firstRed ? `${r.firstRed.night} (\`${short(r.firstRed.sha)}\`)` : 'tonight'}`,
    ...(r.compare ? [`- Commits in between: ${r.compare}`] : []),
    `- Release: ${releaseLine(r.release)}`,
    ...(r.ledger?.length
      ? [`- Regression ledger (\`scripts/nightly/ledger.json\`): ${r.ledger.map((e) => `${e.id} [${e.status}] ${e.title}`).join('; ')}`]
      : ['- Regression ledger: no entry names this scenario']),
    ...(r.evidence ? [`- Evidence on the lab (every peer's log, snapshots, screenshots): \`${r.evidence}\``] : []),
    ...(r.desyncReports?.length ? [`- Desync reports: ${r.desyncReports.map((d) => `\`${d}\``).join(', ')}`] : []),
    ...(r.repro ? [`- Repro: \`${r.repro}\``] : []),
  ];
}

const TODO = [
  'What to do: reproduce it first (the repro line above, on a player built from the commit tested). Then, when the scenario itself is wrong, fix the scenario and say why with the evidence. When the game crashes, hangs, stalls or desyncs, fix it. Any other game bug is not fixed here: hand up a brief, for lothsahn reviews FF1 game changes before work starts (w100240). Never weaken an oracle to make a real regression pass.',
  'For the dispatcher: this is determinism-critical work; start its worker on Opus (model opus). One worker may take several nightly requests from the same night (decide_work link).',
];

function header(rep: NightlyReport): string[] {
  return [
    `The nightly e2e lab \`${rep.lab}\` ran the battery on ${rep.date} against master \`${rep.sha}\`.`,
    `- The commit tested is ${releaseLine(rep.release)}.`,
    ...(rep.report?.lab || rep.report?.beast
      ? [
          `- The night's report: ${[rep.report.lab && `\`${rep.report.lab}\` on ${rep.lab}`, rep.report.beast && `\`${rep.report.beast}\` on BEAST`].filter(Boolean).join(', ')}; Max posts its TL;DR in #dev-chat with the report attached.`,
        ]
      : []),
  ];
}

/** The keys that make a later night's result the same work: `nightly:<scenario>` (server/intakeRules.ts identityKeys). */
export const nightlyKey = (scenario: string) => `nightly:${scenario.toLowerCase()}`;

/**
 * The longest brief a nightly request gets: fileIntake keeps 8,000 characters of any intake brief, and a brief cut there
 * once lost four of a night's eleven scenarios (w2613). nightlyBrief fits under it by leaving out whole sections.
 */
export const NIGHTLY_BRIEF_MAX = 7800;
/** The text the intake replaces with the id of the night's report once it filed it on the request (w2613). */
export const NIGHT_REPORT_REF = "the night's report filed on this request (its id is on read_work's Reports line)";

/** One line per failing scenario (w2613): its id, its class, the step it failed at and why, the reason cut to `reasonMax`. */
export function scenarioLine(r: NightlyResult, reasonMax: number): string {
  const why = reasonMax > 0 ? `: ${r.step ? `step ${r.step}: ` : ''}${clip(r.reason ?? 'no reason recorded', reasonMax)}` : r.step ? `: step ${r.step}` : '';
  return `- ${r.scenario} (${what(r)})${why}`;
}

/** The list of every failing scenario, its reasons cut as short as it takes to stay within `budget` characters. */
export function scenarioList(results: readonly NightlyResult[], budget: number): string[] {
  for (const n of [240, 160, 100, 60, 0]) {
    const lines = results.map((r) => scenarioLine(r, n));
    if (n === 0 || lines.join('\n').length <= budget) return lines;
  }
  return [];
}

/**
 * A batch's brief (w2613): the header, then every failing scenario on one line, then as many whole sections as fit, then
 * the rest named, then what to do. Only whole sections are left out, never a scenario's name: a worker reads every one.
 */
function batchBrief(rep: NightlyReport, results: readonly NightlyResult[]): string {
  const head = [
    ...header(rep),
    `- ${results.length} scenarios failed at once, more than intake.nightly.batchOver, so they are one request: often one cause (a broken build, the lab). Split it with decide_work if they turn out to differ.`,
    `- Every scenario's whole section${rep.markdown ? " and the lab's report.md" : ''} is in ${NIGHT_REPORT_REF}: read_report from any computer.`,
    '',
    `Failing scenarios (${results.length}, every one; the sections below give each one's facts):`,
  ].join('\n');
  const tail = ['', ...TODO].join('\n');
  const room = NIGHTLY_BRIEF_MAX - head.length - tail.length - 2;
  const list = scenarioList(results, Math.floor(room / 2)).join('\n');
  const sections: string[] = [];
  let left = room - list.length - 1;
  let i = 0;
  for (; i < results.length; i++) {
    const block = ['', ...scenarioBlock(results[i])].join('\n');
    // Room kept for the line naming the sections left out.
    const keep = i < results.length - 1 ? 600 : 0;
    if (block.length + keep > left) break;
    sections.push(block);
    left -= block.length + 1;
  }
  const rest = results.slice(i).map((r) => r.scenario);
  const cut = rest.length
    ? ['', clip(`The sections of ${rest.length} more are left out for length (the brief holds ${NIGHTLY_BRIEF_MAX} characters): ${rest.join(', ')}. Each is on the list above, and whole in ${NIGHT_REPORT_REF}.`, Math.max(200, left))]
    : [];
  return clip([head, list, ...sections, ...cut, tail].join('\n'), NIGHTLY_BRIEF_MAX);
}

/**
 * The night's whole report for a request (w2613), filed on it so a worker on any computer reads it with read_report: the
 * list, every section uncut and, when the lab sent it, its report.md as written. The lab's own copy is on the lab only.
 */
export function nightlyReportBody(rep: NightlyReport, results: readonly NightlyResult[]): string {
  return [
    `# Nightly e2e ${rep.date}: ${results.length} failing scenario${results.length === 1 ? '' : 's'} on master ${short(rep.sha)}`,
    '',
    ...header(rep),
    '',
    `## Failing scenarios (${results.length})`,
    ...results.map((r) => scenarioLine(r, 600)),
    '',
    '## Each scenario',
    ...results.flatMap((r) => ['', ...scenarioBlock(r)]),
    ...(rep.markdown ? ['', `## The lab's report.md, as written`, '', rep.markdown] : []),
  ].join('\n');
}

/** The request for one scenario, or for a night's batch when more fail at once than intake.nightly.batchOver. */
export function nightlyDraft(rep: NightlyReport, results: readonly NightlyResult[]): IntakeDraft & { priority: WorkPriority; triage: WorkTriage } {
  const batch = results.length > 1;
  const release = results.find((r) => r.release?.shipped === 'yes')?.release ?? results.find((r) => r.release?.shipped === 'maybe')?.release ?? rep.release;
  const title = batch
    ? clip(`Nightly e2e ${rep.date}: ${results.length} regressions on master ${short(rep.sha)}${results.some((r) => r.release?.shipped === 'yes') ? ' (some shipped)' : ''}`, 120)
    : nightlyTitle(results[0], rep.sha);
  const brief = batch
    ? batchBrief(rep, results)
    : [...header(rep), ...(rep.markdown ? [`- The lab's report.md is in ${NIGHT_REPORT_REF}: read_report from any computer.`] : []), '', ...scenarioBlock(results[0]), '', ...TODO].join('\n');
  return {
    title,
    brief: clip(brief, NIGHTLY_BRIEF_MAX),
    priority: nightlyPriority(results),
    triage: {
      class: 'regression',
      reason: `nightly e2e: ${batch ? `${results.length} scenarios` : what(results[0])} on master ${short(rep.sha)}, ${release?.shipped === 'yes' ? `shipped in ${release.version}` : release?.shipped === 'maybe' ? `may have shipped in ${release.version}` : 'not released yet'}`,
    },
    source: {
      kind: 'nightly',
      untrusted: false,
      channel: 'nightly e2e',
      ...(results.length === 1 && results[0].compare ? { url: results[0].compare } : {}),
      ...(release?.version && release.shipped !== 'no' ? { version: release.version } : {}),
      nightly: {
        scenarios: results.map((r) => r.scenario),
        date: rep.date,
        lab: rep.lab,
        sha: rep.sha,
        nights: results.map((r) => `${rep.date} ${r.scenario}`),
        ...(release ? { release } : {}),
      },
    },
  };
}

/** The line a later night adds to the open request already on a scenario (once per night and scenario). */
export function nightlyAgainLine(rep: NightlyReport, r: NightlyResult): string {
  return `nightly ${rep.date}: ${r.scenario} ${r.class === 'flaky' ? `flaky again (${r.flakyNights ?? '?'} nights running)` : 'failed again'} on master ${short(rep.sha)}${r.reason ? `: ${clip(r.reason, 160)}` : ''}; ${releaseLine(r.release)}`;
}

/** How the night went: what the lab said, else (a lab from before w864) red when a scenario is new or still failing. */
export function nightStatus(rep: NightlyReport): 'passed' | 'failed' | 'broken' {
  return rep.status ?? (rep.results.some((r) => r.class !== 'flaky') ? 'failed' : 'passed');
}

/** The key of a broken night's request: later broken nights join the open one (one cause until someone fixes it). */
export const NIGHT_BROKEN = 'night-broken';

/** The one request for a broken night (w864): find the cause, the game or the lab, instead of N regressions. */
export function brokenNightDraft(rep: NightlyReport, runId?: string): IntakeDraft & { priority: WorkPriority; triage: WorkTriage } {
  const at = rep.sha ? ` on master ${short(rep.sha)}` : '';
  return {
    title: clip(`Nightly e2e ${rep.date}: the night broke${at}: ${rep.cause ?? 'no reason given'}`, 120),
    brief: clip(
      [
        `The nightly e2e lab \`${rep.lab}\` reported the night ${rep.date} broken${at}: one cause stopped the battery, so its scenarios have no verdict and none is filed as a regression.`,
        `- Cause, as the lab saw it: ${rep.cause ?? 'none given'}`,
        ...(rep.counts ? [`- Counts: ${rep.counts.ran} ran, ${rep.counts.passed} passed, ${rep.counts.failed} failed, ${rep.counts.env} could not run.`] : []),
        ...(rep.report?.lab ? [`- The night's report (or its no-verdict note) on ${rep.lab}: \`${rep.report.lab}\`; its log is logs/nightly-${rep.date}.log in the same nightly root.`] : []),
        ...(runId ? [`- The run request: ${runId}.`] : []),
        `- The commit tested is ${releaseLine(rep.release)}.`,
        '',
        'What to do: find whether the cause is in the game (a startup error, a failed build of master: fix it like any regression, red before and green after; a game bug that is no crash, hang, stall, desync or failed build is handed up, not fixed, w100240) or in the lab (the machine, the scripts in scripts/nightly, a missing tool or file: fix the lab). Rerun a few scenarios on a player built from that commit to show which (python3 scripts/nightly/ffnightly.py run --scenario <id> --no-retry). Do not change any oracle or allowlist to make the night pass.',
      ].join('\n'),
      7800,
    ),
    priority: rep.release?.shipped === 'yes' ? 'urgent' : 'high',
    triage: { class: 'regression', reason: `nightly e2e: the night ${rep.date} broke${at}` },
    source: {
      kind: 'nightly',
      untrusted: false,
      channel: 'nightly e2e',
      nightly: { scenarios: [NIGHT_BROKEN], date: rep.date, lab: rep.lab, sha: rep.sha, nights: [`${rep.date} ${NIGHT_BROKEN}`], ...(rep.release ? { release: rep.release } : {}) },
    },
  };
}

/** The night's run request the portal's nightly schedule files (w864; docs/intake.md, "The nightly run"). */
export function nightlyRunDraft(a: { date: string; machine: string; time: string; tz: string; dueBy: string }): IntakeDraft & { priority: WorkPriority; triage: WorkTriage; constraints: string } {
  return {
    title: `Nightly e2e run ${a.date} on ${a.machine}`,
    brief: [
      `Run the nightly e2e lab for the night ${a.date} on ${a.machine}, filed by the portal's nightly schedule (${a.time} ${a.tz}). The intake rules below say how: start it with scripts/nightly/nightly_worker.sh, check it at every check-in, and end with its outcome once it has delivered.`,
      `- Its report must reach FF Factory by ${a.dueBy}; with none by then, the portal raises the missing-night alarm.`,
      '- The lab posts its own summary in #dev-chat as Max and files its regressions through the nightly intake: nothing to post or file by hand.',
      '- For the dispatcher: the worker mostly waits and reads a report (a check every 25 minutes for about two and a half hours), so start it on Sonnet at medium effort. It is high priority (lothsahn, 2026-10-12, w1099: "Please also change the job so it runs at high priority. That will help it get queued"): start it in the next free sandbox of its machine ahead of normal requests, like any high one; no sandbox, Unity slot or room is held free for it.',
    ].join('\n'),
    // lothsahn, 2026-10-12 (w1099): "Please also change the job so it runs at high priority. That will help it get queued.
    // Don't ask the dispatcher to keep LothDesktop underutilized": high, so it goes ahead of normal work; nothing reserved.
    priority: 'high',
    triage: { class: 'follow-up', reason: `the nightly e2e run of ${a.date}, filed by the portal's schedule` },
    constraints: `Run it on ${a.machine}, in one of its sandboxes, and nowhere else: Lothsahn chose ${a.machine} for the nightly run ("Create a portal timer that happens and when it does it triggers a run on LothDesktop to do the desync run", 2026-10-10), the one exception to his rule that work avoids it.`,
    source: { kind: 'nightly-run', untrusted: false, channel: 'nightly e2e', nightlyRun: { date: a.date, machine: a.machine } },
  };
}

/** The night's merge review request the portal's job timer files (w905; docs/intake.md, "The nightly merge review"). */
export function nightlyReviewDraft(a: { date: string; machine: string; time: string; tz: string; since?: string; covered?: readonly { id: string; title: string }[] }): IntakeDraft & { priority: WorkPriority; triage: WorkTriage; constraints: string } {
  return {
    title: `Nightly merge review ${a.date} on ${a.machine}`,
    brief: [
      `Review the merges to master for the night ${a.date}, as the Nightly Regression Sentry did, filed by the portal's job timer (${a.time} ${a.tz}): Duty A, regression checks on risky merges; Duty B, a guarding test for every merged fix. The intake rules below say how; the instructions are scripts/nightly/merge-review.md in the game repo.`,
      a.since ? `- The last review got to master \`${a.since}\`: review the merges after it.` : '- No earlier review is on record: review the merges of the last 24 hours.',
      '- You write the jobs; the portal files them as auto-approved requests for the dispatcher to place on any machine.',
      ...(a.covered?.length
        ? ['- Already in the ledger from the nightly lab (its own regression filing, intake.nightly.enabled): do not file a job for what these cover; name them instead.', ...a.covered.slice(0, 30).map((c) => `  - ${c.id}: ${clip(c.title, 140)}`)]
        : ['- No nightly lab regression request is open now.']),
      '- For the dispatcher: this is judgment work (ranking regression risk and writing briefs), so start it on Opus at high effort. It is high priority, as the nightly run is (w1099): ahead of normal requests, with nothing held free for it.',
    ].join('\n'),
    // w1099: high like the nightly run (lothsahn: "Please also change the job so it runs at high priority"), so the day's merges
    // get their regression checks the same morning; like the run, it reserves nothing.
    priority: 'high',
    triage: { class: 'follow-up', reason: `the nightly merge review of ${a.date}, filed by the portal's job timer` },
    constraints: `Run it on ${a.machine}, in one of its sandboxes: Lothsahn asked for the Sentry's job to run on ${a.machine} as an ordinary job ("We had a thing where we wanted this to be a standard job sent to a worker on LothDesktop like any other", 2026-10-10). The jobs it files go through normal placement.`,
    source: { kind: 'nightly-review', untrusted: false, channel: 'nightly e2e', nightlyReview: { date: a.date, machine: a.machine, ...(a.since ? { since: a.since } : {}) } },
  };
}

/** One verifier or test-writer job a merge review wrote (Duty A or B), for the portal to file (w905). */
export interface NightlyJob {
  title: string;
  task: string;
  model?: string;
  effort?: string;
}

/** At most this many jobs from one review's report: a guard against a runaway message, not a cost cap (the Sentry filed 2-5 a day). */
export const NIGHTLY_JOBS_MAX = 12;

/**
 * The jobs and the REVIEWED-THROUGH commit at the end of a merge review's message (w905): `NIGHTLY-JOB: <title>`, an
 * optional `Model: <model>, <effort>` line, the brief, `END-NIGHTLY-JOB`. A block without its end line is not filed.
 */
export function parseNightlyJobs(text: string): { jobs: NightlyJob[]; reviewedThrough?: string } {
  const jobs: NightlyJob[] = [];
  const re = /^[ \t>*_`-]*NIGHTLY-JOB:[ \t]*(.+?)[ \t]*\r?\n([\s\S]*?)^[ \t>*_`-]*END-NIGHTLY-JOB[ \t`*_]*$/gm;
  for (const m of text.matchAll(re)) {
    if (jobs.length >= NIGHTLY_JOBS_MAX) break;
    const title = cleanLine(m[1].replace(/[`*_]+$/, ''), 120);
    let body = m[2].replace(/\r/g, '');
    let model: string | undefined;
    let effort: string | undefined;
    const head = /^[ \t]*Model:[ \t]*(opus|sonnet|haiku|fable)\b[ \t]*,?[ \t]*(low|medium|high|xhigh|max)?[ \t]*\n/i.exec(body);
    if (head) {
      model = head[1].toLowerCase();
      effort = head[2]?.toLowerCase();
      body = body.slice(head[0].length);
    }
    const task = body.trim().slice(0, 8000);
    if (title && task) jobs.push({ title, task, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  }
  const sha = /^[\s*_>`-]*REVIEWED-THROUGH:?\s+`?([0-9a-f]{7,40})\b/im.exec(text)?.[1]?.toLowerCase();
  return { jobs, ...(sha ? { reviewedThrough: sha } : {}) };
}

/** Whether open work names a scenario: its id as a whole word in the title or brief (a person filed the fix by hand). */
export function mentionsScenario(text: string, scenario: string): boolean {
  const esc = scenario.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])${esc}(?![\\w-])`, 'i').test(text);
}

/**
 * w11425: True only when `date` (YYYY-MM-DD) is current (within 36 hours of `nowMs` UTC), so resends of old nights
 * never post to #dev-chat.
 */
export function isCurrentNight(date: string, nowMs: number = Date.now()): boolean {
  if (!DATE.test(date)) return false;
  const nightEndUtc = Date.parse(`${date}T23:59:59Z`);
  if (!Number.isFinite(nightEndUtc)) return false;
  return nowMs - nightEndUtc <= 36 * 3_600_000 && nightEndUtc - nowMs <= 36 * 3_600_000;
}

/**
 * w11425: The #dev-chat TL;DR message FF Factory posts as Max through FFBox (server/ffboxPost.ts).
 * Strips markdown bold and any @mention/<@..>/<#..> (FFBox refuses mentions in post_as_max) and fits <= 1900 chars.
 */
export function nightlyDevChatText(rep: NightlyReport): string {
  const st = nightStatus(rep);
  const sha = rep.sha ? ` on master ${short(rep.sha)}` : '';
  const head = `Nightly e2e ${rep.date}${sha} (${rep.lab})`;
  let body = '';
  const m = rep.markdown ? /^\*\*TL;DR:\*\*\s*(.+)$/m.exec(rep.markdown) : null;
  if (m) {
    body = m[1].replace(/\*\*/g, '').trim();
  } else if (st === 'broken') {
    body = `No verdict tonight: ${rep.cause || 'broken night'}.`;
  } else if (rep.counts) {
    const c = rep.counts;
    const parts = [`${c.passed} of ${c.ran} passed`];
    if (c.failed) parts.push(`${c.failed} failed`);
    if (c.loaded) parts.push(`${c.loaded} speed-floor under load (not judged)`);
    if (c.flaky) parts.push(`${c.flaky} flaky`);
    if (c.env) parts.push(`${c.env} lab trouble`);
    body = `${st === 'passed' ? 'All green' : 'Failed'}: ${parts.join(', ')}.`;
  } else {
    body = `Status: ${st}.`;
  }
  const safe = `${head}. ${body}`
    .replace(/<[@#][^>]*>/g, '')
    .replace(/@(?=\w)/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return safe.length <= 1900 ? safe : `${safe.slice(0, 1885).trimEnd()}... (trimmed)`;
}

/** w11425: Quiet-computer rerun request for speed-floor failures observed on a loaded lab (not filed as a regression). */
export function loadedRerunDraft(rep: NightlyReport, loaded: readonly NightlyResult[]): IntakeDraft & { priority: WorkPriority; triage: WorkTriage } {
  const ids = loaded.map((r) => r.scenario);
  return {
    title: clip(`Nightly e2e ${rep.date}: quiet rerun of ${ids.length} speed-floor scenario(s) on master ${short(rep.sha)}`, 120),
    brief: clip(
      [
        `On ${rep.date} (\`${rep.lab}\`, master \`${rep.sha}\`), ${ids.length} scenario(s) failed only on the game-speed/UPS floor while the lab CPU was loaded, so they were marked "lab loaded, not judged" rather than filed as game regressions.`,
        '',
        'Rerun each scenario on a quiet computer (under a bench ticket / idle machine) against the same commit:',
        ...loaded.map((r) => `- ${r.scenario}: ${r.reason ?? 'speed-floor under load'}${r.repro ? ` (\`${r.repro}\`)` : ''}`),
        '',
        'If a scenario passes on a quiet computer, close this request with the measured rates. If it still fails on a quiet computer, hand up a regression request with the quiet-run evidence.',
      ].join('\n'),
      NIGHTLY_BRIEF_MAX,
    ),
    priority: 'normal',
    triage: { class: 'follow-up', reason: `nightly e2e ${rep.date}: quiet rerun of ${ids.length} speed-floor failure(s) under load` },
    source: {
      kind: 'nightly',
      untrusted: false,
      channel: 'nightly e2e',
      nightly: {
        scenarios: [`loaded-rerun-${rep.date}`],
        date: rep.date,
        lab: rep.lab,
        sha: rep.sha,
        nights: [`${rep.date} loaded-rerun`],
      },
    },
  };
}
