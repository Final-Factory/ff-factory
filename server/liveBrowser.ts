// w8927 (docs/multi-project.md §10): `fffctl user probe --browser NAME`, the probe login driven in a real browser on the live
// portal. While the probe (server/loginProbe.ts) is signed in, this runs one allow-listed Playwright script of the release,
// e2e/probe/NAME.spec.ts, against the portal over loopback as that login, at a desktop and a phone size
// (e2e/probe/playwright.config.ts), with the release's own headless Chromium (fff-update fetches it into
// $FFF_ROOT/app/browsers: the ops worker that runs the probe reaches no internet). The session cookie never leaves the VM: it
// goes to the browser as a storage-state file only fff reads, removed after. Each test becomes a PASS or FAIL line; the
// stills the script saves go to the portal's attachment store (server/probeStills.ts) and their ids are printed.
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ProbeCheck } from './loginProbe.ts';
import { STILL_NAME, MAX_STILLS } from './probeStills.ts';

/** A script's name: e2e/probe/<name>.spec.ts. */
export const LIVE_SCRIPT = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const LIVE_DIR = 'e2e/probe';
/** How long one run may take, both sizes together. */
export const LIVE_TIMEOUT_MS = 5 * 60_000;

/** The script `name` names in the release at `root`, or why it is refused. */
export function liveScript(root: string, name: string | undefined): string | Error {
  if (!name || !LIVE_SCRIPT.test(name)) return new Error(`--browser: not a script's name: "${String(name ?? '').slice(0, 40)}" (letters, digits and dashes)`);
  const rel = `${LIVE_DIR}/${name}.spec.ts`;
  if (!fs.existsSync(path.join(root, rel))) {
    const have = fs.existsSync(path.join(root, LIVE_DIR)) ? fs.readdirSync(path.join(root, LIVE_DIR)).filter((f) => f.endsWith('.spec.ts')).map((f) => f.slice(0, -'.spec.ts'.length)) : [];
    return new Error(`--browser: no script ${rel} in this release (there are: ${have.join(', ') || 'none'})`);
  }
  return rel;
}

/** The storage state of a browser signed in with `cookie` ("a=b; c=d", as loginProbe's cookieOf joins them) at `base`. */
export function storageState(base: string, cookie: string) {
  const domain = new URL(base).hostname;
  const cookies = cookie
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const i = c.indexOf('=');
      return { name: c.slice(0, i), value: c.slice(i + 1), domain, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' as const };
    })
    .filter((c) => c.name);
  return { cookies, origins: [] };
}

interface JsonAnnotation {
  type?: string;
  description?: string;
}
interface JsonResult {
  status?: string;
  annotations?: JsonAnnotation[];
  /** What the script printed: a `measured: ...` line is shown with the checks (w8913: a tab switch's time). */
  stdout?: { text?: string }[];
  error?: { message?: string };
  errors?: { message?: string }[];
}
interface JsonTest {
  projectName?: string;
  status?: string;
  annotations?: JsonAnnotation[];
  results?: JsonResult[];
}
interface JsonSpec {
  title?: string;
  tests?: JsonTest[];
}
interface JsonSuite {
  title?: string;
  specs?: JsonSpec[];
  suites?: JsonSuite[];
}
export interface JsonReport {
  suites?: JsonSuite[];
  errors?: { message?: string }[];
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
const firstLine = (s: string | undefined) => (s ?? '').replace(ANSI, '').split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? '';

/** One check per test and size of Playwright's JSON report. */
export function reportChecks(report: JsonReport): ProbeCheck[] {
  const out: ProbeCheck[] = [];
  const walk = (s: JsonSuite) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const last = t.results?.[t.results.length - 1];
        const status = last?.status ?? 'not run';
        // w8993: a skipped test checked nothing, so it is no pass: its line fails with the skip's reason. A script leaves out
        // a test that does not apply to a size (a tag the config's grepInvert drops), not test.skip() it.
        const skip = [...(last?.annotations ?? []), ...(t.annotations ?? [])].find((a) => a.type === 'skip')?.description;
        const why = status === 'skipped' ? firstLine(skip) || 'no reason given' : firstLine(last?.error?.message ?? last?.errors?.[0]?.message);
        const ok = status === 'passed';
        out.push({ what: `browser, ${t.projectName ?? '?'}: ${spec.title ?? '?'}`, want: 'passed', got: `${status}${!ok && why ? `: ${why}` : ''}`, ok });
        for (const line of (last?.stdout ?? []).flatMap((o) => (o.text ?? '').split('\n'))) {
          const m = /^measured: (.+)$/.exec(line.replace(ANSI, '').trim());
          if (m) out.push({ what: `browser, ${t.projectName ?? '?'}: measured`, want: 'a number', got: m[1].slice(0, 300), ok: true });
        }
      }
    }
    for (const c of s.suites ?? []) walk(c);
  };
  for (const s of report.suites ?? []) walk(s);
  for (const e of report.errors ?? []) out.push({ what: 'browser: the script', want: 'no error', got: firstLine(e.message), ok: false });
  return out;
}

export interface LiveRun {
  /** The release: its e2e/probe and node_modules. */
  root: string;
  /** e2e/probe/<name>.spec.ts (liveScript). */
  script: string;
  base: string;
  cookie: string;
  login: string;
  /** The projects the login holds (what the script checks). */
  projects: string[];
  /** Where the stills go (data/probe-stills/<id>/). */
  outDir: string;
  /** Scratch: the storage state, Playwright's output and temp files; removed after. */
  tmp: string;
  /** PLAYWRIGHT_BROWSERS_PATH: where fff-update fetched the browser. */
  browsers?: string;
  timeoutMs?: number;
  spawn?: typeof nodeSpawn;
}

/** Runs the script; its checks, and the stills it saved in outDir (names). Never throws for a failed run: it says so. */
export async function runLive(r: LiveRun): Promise<{ checks: ProbeCheck[]; stills: string[] }> {
  fs.mkdirSync(r.tmp, { recursive: true, mode: 0o700 });
  fs.mkdirSync(r.outDir, { recursive: true, mode: 0o700 });
  const state = path.join(r.tmp, 'state.json');
  const reportFile = path.join(r.tmp, 'report.json');
  try {
    fs.writeFileSync(state, JSON.stringify(storageState(r.base, r.cookie)), { mode: 0o600 });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: r.tmp, // Chromium's own files (fontconfig cache, crash pad, .pki) land in the scratch and go with it
      LANG: 'C.UTF-8',
      TMPDIR: r.tmp,
      FFF_LIVE_BASE: r.base,
      FFF_LIVE_STATE: state,
      FFF_LIVE_OUT: r.outDir,
      FFF_LIVE_TMP: path.join(r.tmp, 'results'),
      FFF_LIVE_LOGIN: r.login,
      FFF_LIVE_PROJECTS: r.projects.join(','),
      PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile,
      ...(r.browsers ? { PLAYWRIGHT_BROWSERS_PATH: r.browsers } : {}),
    };
    const cli = path.join(r.root, 'node_modules/@playwright/test/cli.js');
    const args = [cli, 'test', '-c', `${LIVE_DIR}/playwright.config.ts`, r.script, '--reporter=json'];
    const { code, stderr, timedOut } = await new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolve) => {
      const child = (r.spawn ?? nodeSpawn)(process.execPath, args, { cwd: r.root, env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      let timedOut = false;
      child.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, r.timeoutMs ?? LIVE_TIMEOUT_MS);
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ code: -1, stderr: e.message, timedOut });
      });
      child.on('close', (c) => {
        clearTimeout(timer);
        resolve({ code: c, stderr: err, timedOut });
      });
    });
    let checks: ProbeCheck[] = [];
    try {
      checks = reportChecks(JSON.parse(fs.readFileSync(reportFile, 'utf8')) as JsonReport);
    } catch {
      // no report: said below
    }
    if (timedOut) checks.push({ what: 'browser: the run', want: `done within ${Math.round((r.timeoutMs ?? LIVE_TIMEOUT_MS) / 1000)} s`, got: 'stopped at the limit', ok: false });
    else if (!checks.length) checks.push({ what: 'browser: the run', want: 'a report', got: `exit ${code}: ${firstLine(stderr.split('\n').filter((l) => l.trim()).slice(-3).join('\n')) || 'no output'}`, ok: false });
    const stills = fs
      .readdirSync(r.outDir)
      .filter((f) => STILL_NAME.test(f))
      .sort()
      .slice(0, MAX_STILLS);
    return { checks, stills };
  } finally {
    fs.rmSync(r.tmp, { recursive: true, force: true });
  }
}
