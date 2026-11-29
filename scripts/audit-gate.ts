/**
 * CI: fail when a production dependency of the server (the repo root) or the web UI (web/) has a high or critical
 * advisory (w5519, finding 13 of the w5452 security audit; lothsahn: "npm audit fix plus an audit step in CI").
 *
 *   node scripts/audit-gate.ts            audits . and web, as CI does
 *
 * It runs `npm audit --omit=dev --audit-level=high --json` in each project (from the lockfile; no install needed) and
 * fails on every high or critical advisory that .github/npm-audit-allow.json does not allow. An advisory's own severity
 * counts, not its package's: a moderate advisory in a package that also has a high one is not gated.
 *
 * The allowlist is for an advisory with no fix yet, and is narrow on purpose (docs/ci.md, "npm audit"): each entry
 * names one advisory (GHSA id) in one package in one project, with a reason, the request that added it and an `until`
 * date at most 90 days away. An expired entry fails, and so does an entry that no longer matches anything, so the list
 * holds only advisories that are still open.
 *
 * npm's audit service going down (a 5xx or no answer) is tried again after 10, 30 and 60 s. If it stays down, that
 * project is reported NOT CHECKED with a WARNING line and a GitHub ::warning annotation, and does not fail the step
 * (w7083): an outage is not a finding, and every later pull request and push to main audits the whole tree again.
 * Any other npm error (a 4xx, no lockfile, unreadable output) still fails.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const PROJECTS = ['.', 'web'] as const;
export const ALLOW_FILE = '.github/npm-audit-allow.json';
export const MAX_ALLOW_DAYS = 90;
const GATED = new Set(['high', 'critical']);

export interface Advisory {
  project: string;
  package: string;
  id: string;
  severity: string;
  title: string;
  url: string;
}

export interface AllowEntry {
  advisory: string;
  package: string;
  project: string;
  reason: string;
  request: string;
  until: string;
}

interface AuditVia {
  name?: string;
  title?: string;
  url?: string;
  severity?: string;
}

export interface AuditReport {
  vulnerabilities?: Record<string, { via?: (string | AuditVia)[] }>;
  error?: { code?: string; summary?: string; detail?: string };
  // When the audit endpoint fails, npm 11 prints the request's outcome beside `error` (lib/utils/audit-error.js):
  // `statusCode` when the registry answered, only `message` when the request never got an answer.
  message?: string;
  statusCode?: number;
}

const advisoryId = (url: string) => url.split('/').filter(Boolean).pop() ?? url;

const reportError = (r: AuditReport) =>
  [r.error?.code, r.error?.summary, r.message ?? r.statusCode].filter((x) => x !== undefined && x !== '').join(' ');

// A request that got no answer, as npm words it: "request to <uri> failed, reason: connect ECONNREFUSED ...".
const NETWORK = /^request to \S+ failed, reason: .*\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up)\b/i;

/**
 * Whether a failed report is npm's audit service being down: a 5xx from the registry, or a network error with no
 * answer at all. A 4xx, a missing lockfile or anything else is not, and stays a failure.
 */
export function isOutage(report: AuditReport): boolean {
  if (!report.error) return false;
  if (report.statusCode !== undefined) return report.statusCode >= 500 && report.statusCode <= 599;
  return NETWORK.test(report.message ?? '');
}

/** The high and critical advisories of one `npm audit --json` report, each once. */
export function gatedAdvisories(project: string, report: AuditReport): Advisory[] {
  if (report.error) throw new Error(`npm audit failed in ${project}: ${reportError(report)}`.trim());
  const seen = new Map<string, Advisory>();
  for (const [pkg, vuln] of Object.entries(report.vulnerabilities ?? {})) {
    for (const via of vuln.via ?? []) {
      if (typeof via === 'string' || !via.url || !GATED.has(via.severity ?? '')) continue;
      const a: Advisory = {
        project,
        package: via.name ?? pkg,
        id: advisoryId(via.url),
        severity: via.severity!,
        title: via.title ?? '',
        url: via.url,
      };
      seen.set(`${a.package}\0${a.id}`, a);
    }
  }
  return [...seen.values()];
}

const DAY_MS = 86_400_000;

/** The allowlist's own problems: a malformed, too long or expired entry. */
export function allowProblems(allow: AllowEntry[], today: Date): string[] {
  const problems: string[] = [];
  allow.forEach((e, i) => {
    const at = `${ALLOW_FILE} entry ${i + 1} (${e.advisory ?? '?'})`;
    if (!/^GHSA(-[0-9a-z]{4}){3}$/.test(e.advisory ?? '')) problems.push(`${at}: "advisory" must be one GHSA id`);
    if (!e.package) problems.push(`${at}: "package" is required`);
    if (!(PROJECTS as readonly string[]).includes(e.project)) problems.push(`${at}: "project" must be one of ${PROJECTS.join(', ')}`);
    if (!e.reason || e.reason.trim().length < 20) problems.push(`${at}: "reason" must say why (no fix yet, not reachable, ...)`);
    if (!/^w\d+$/.test(e.request ?? '')) problems.push(`${at}: "request" must name the request that allowed it (wNNN)`);
    const until = /^\d{4}-\d{2}-\d{2}$/.test(e.until ?? '') ? Date.parse(`${e.until}T23:59:59Z`) : NaN;
    if (Number.isNaN(until)) problems.push(`${at}: "until" must be a date, YYYY-MM-DD`);
    else if (until < today.getTime()) problems.push(`${at}: expired on ${e.until}; fix it or renew it with a reason`);
    else if (until > today.getTime() + MAX_ALLOW_DAYS * DAY_MS) problems.push(`${at}: "until" is more than ${MAX_ALLOW_DAYS} days away`);
  });
  return problems;
}

/**
 * Every failure: gated advisories not allowed, allowlist problems, and entries that match nothing any more. An entry of
 * a project that could not be checked (npm's audit service down) is not called stale: nothing was read to match it.
 */
export function evaluate(
  advisories: Advisory[],
  allow: AllowEntry[],
  today: Date,
  unchecked: readonly string[] = [],
): { failures: string[]; allowed: Advisory[] } {
  const failures = allowProblems(allow, today);
  const matches = (e: AllowEntry, a: Advisory) => e.advisory === a.id && e.package === a.package && e.project === a.project;
  const allowed: Advisory[] = [];
  for (const a of advisories) {
    if (allow.some((e) => matches(e, a))) allowed.push(a);
    else failures.push(`${a.project}: ${a.package} ${a.severity}: ${a.title} (${a.url})`);
  }
  for (const e of allow) {
    if (!unchecked.includes(e.project) && !advisories.some((a) => matches(e, a))) failures.push(`${ALLOW_FILE}: ${e.advisory} in ${e.package} (${e.project}) matches nothing now; remove it`);
  }
  return { failures, allowed };
}

function npmAudit(root: string, project: string): AuditReport {
  try {
    const out = execFileSync('npm', ['audit', '--omit=dev', '--audit-level=high', '--json'], {
      cwd: path.join(root, project),
      encoding: 'utf8',
      shell: process.platform === 'win32',
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(out);
  } catch (err) {
    // npm audit exits 1 when it finds anything; its report is still on stdout.
    const stdout = (err as { stdout?: string }).stdout;
    if (stdout) return JSON.parse(stdout);
    throw err;
  }
}

/** Waits between tries when npm's audit service is down: about 1.5 minutes in all, per project (w7083). */
export const RETRY_DELAYS_MS = [10_000, 30_000, 60_000];

export type AuditResult = { report: AuditReport } | { outage: string };

/**
 * One project's report, tried again after each of `delays` while npm's audit service is down (isOutage). Any other
 * report, with an error or not, is returned at once for gatedAdvisories to judge, so a 4xx or a parse failure still
 * fails. `{ outage }` means the service stayed down through every try: that project was not checked.
 */
export async function auditWithRetry(
  project: string,
  run: () => AuditReport,
  sleep: (ms: number) => Promise<void>,
  delays: readonly number[] = RETRY_DELAYS_MS,
  log: (line: string) => void = console.log,
): Promise<AuditResult> {
  for (let attempt = 0; ; attempt++) {
    const report = run();
    if (!isOutage(report)) return { report };
    const why = reportError(report);
    if (attempt >= delays.length) return { outage: `${why} (${attempt + 1} tries)` };
    log(`npm audit in ${project}: the audit service is down (${why}); trying again in ${delays[attempt] / 1000} s`);
    await sleep(delays[attempt]);
  }
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const root = path.resolve(import.meta.dirname, '..');
  const allow: AllowEntry[] = JSON.parse(readFileSync(path.join(root, ALLOW_FILE), 'utf8')).allow ?? [];
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const advisories: Advisory[] = [];
  const unchecked: string[] = [];
  for (const p of PROJECTS) {
    const result = await auditWithRetry(p, () => npmAudit(root, p), sleep);
    if ('outage' in result) {
      unchecked.push(p);
      // Not checked, said loudly: an outage on npm's side does not fail a pull request (w7083), and the next pull
      // request or push to main audits the whole tree again.
      console.log(`WARNING: npm audit in ${p} NOT CHECKED: npm's audit service is down: ${result.outage}`);
      console.log(`::warning title=npm audit not checked (${p})::npm's audit service was down through every retry (${result.outage}); the production dependencies of ${p} were not audited. Run it again later: node scripts/audit-gate.ts`);
    } else advisories.push(...gatedAdvisories(p, result.report));
  }
  const { failures, allowed } = evaluate(advisories, allow, new Date(), unchecked);
  for (const a of allowed) console.log(`allowed by ${ALLOW_FILE}: ${a.project}: ${a.package} ${a.id} (${a.severity})`);
  if (failures.length) {
    console.error(`npm audit (production dependencies, high and critical): ${failures.length} problem(s)`);
    for (const f of failures) console.error(`  ${f}`);
    console.error(`Fix: npm audit fix (or a targeted bump) in that project; with no fix yet, see docs/ci.md, "npm audit".`);
    process.exit(1);
  }
  const checked = PROJECTS.filter((p) => !unchecked.includes(p));
  if (checked.length) console.log(`npm audit: no high or critical advisory in the production dependencies of ${checked.join(' and ')}`);
  if (unchecked.length) console.log(`npm audit: ${unchecked.join(' and ')} NOT CHECKED (npm's audit service down)`);
}
