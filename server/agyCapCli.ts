// w9491: the Gemini weekly cap, checked from a shell (`fffctl agy-cap`, or `node server/agyCapCli.ts` in the portal's folder).
// It runs the same deterministic agyCapState the portal runs at every agy start, on the newest Gemini reading the portal
// kept (<dataDir>/quota-history.json) and config.json's agyCap, and prints one line per Antigravity sign-in. It changes
// nothing: the threshold is set with set_app_config agyCap.weeklyPercent (owner only), and --percent only asks "what if".
//   node server/agyCapCli.ts [--percent N] [--stale-minutes N] [--sign-in NAME]... [--data-dir DIR] [--json]
// Exit 0: every sign-in free for the portal; 2: at least one held; 1: an error.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { configPath } from './config.ts';
import { agyCapState, type AgyCapConfig, type AgyCapReading, type AgyCapState } from './agyCap.ts';

interface Opts {
  percent?: number;
  staleMinutes?: number;
  signIns: string[];
  dataDir?: string;
  json: boolean;
}

export function parseArgs(argv: string[]): Opts {
  const o: Opts = { signIns: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const num = () => {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n)) throw new Error(`${a} needs a number`);
      return n;
    };
    if (a === '--percent') o.percent = num();
    else if (a === '--stale-minutes') o.staleMinutes = num();
    else if (a === '--sign-in') o.signIns.push(String(argv[++i] ?? ''));
    else if (a === '--data-dir') o.dataDir = String(argv[++i] ?? '');
    else if (a === '--json') o.json = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

/** The newest Gemini weekly reading per account in a quota-history.json body. */
export function geminiReadings(history: unknown): Map<string, AgyCapReading> {
  const out = new Map<string, AgyCapReading>();
  const samples = (history as { samples?: Record<string, unknown> })?.samples ?? {};
  for (const [account, list] of Object.entries(samples)) {
    if (!Array.isArray(list)) continue;
    const last = [...list].reverse().find((s) => s?.provider === 'gemini' && typeof s.weeklyPct === 'number');
    if (!last) continue;
    const atMs = Date.parse(last.at);
    out.set(account, { weeklyPct: last.weeklyPct, ...(last.weeklyResetsAt ? { resetsAt: last.weeklyResetsAt } : {}), ...(Number.isFinite(atMs) ? { atMs } : {}) });
  }
  return out;
}

export function capReport(o: Opts, raw: any, history: unknown, now: number): AgyCapState[] {
  const cfg: AgyCapConfig = { ...(raw?.agyCap ?? {}) };
  if (o.percent !== undefined) cfg.weeklyPercent = o.percent;
  if (o.staleMinutes !== undefined) cfg.staleMinutes = o.staleMinutes;
  const readings = geminiReadings(history);
  const names = o.signIns.length ? o.signIns : [...readings.keys()].filter((k) => !k.includes(':'));
  if (!names.length) names.push(String(raw?.orchestrator?.agySignIn || 'agy'));
  return names.map((n) => agyCapState(n, readings.get(n), cfg, now));
}

function main(argv: string[]): number {
  try {
    const o = parseArgs(argv);
    const file = configPath();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const dataDir = path.resolve(o.dataDir || raw?.dataDir || './data');
    const hp = path.join(dataDir, 'quota-history.json');
    const history = fs.existsSync(hp) ? JSON.parse(fs.readFileSync(hp, 'utf8')) : {};
    const states = capReport(o, raw, history, Date.now());
    if (o.json) console.log(JSON.stringify(states, null, 2));
    else for (const s of states) console.log(`${s.held ? 'HELD' : 'free'}  ${s.line}`);
    if (o.percent !== undefined && !o.json) console.log(`(simulated with --percent ${o.percent}; the portal uses config agyCap.weeklyPercent ${raw?.agyCap?.weeklyPercent ?? 'default 80'})`);
    return states.some((s) => s.held) ? 2 : 0;
  } catch (e) {
    console.error(`agy-cap: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
