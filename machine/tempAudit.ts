/**
 * w11505: the hourly count of what appears in a temp folder outside every worker's own `ffa-*`, while daemon.json `ownTemp`
 * is "warn" or "on". It looks at the top level of the worker temp root and of the system's temp folders, deletes nothing and
 * opens nothing: names only, and in what it reports only their shape (`tmp.<rand> x3`), since a person's programs write the
 * system's folders too. The first look at a folder is the baseline, kept in `<daemon folder>/temp-audit.json` across restarts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SHARED_TEMP } from '../server/tmpWriteFence.ts';
import type { OwnTempMode } from './ownTemp.ts';
import { PROBE_NAME } from './sandboxRootLock.ts';

export const TEMP_AUDIT_MS = 60 * 60_000;
/** With nothing new the portal still hears of it this often, so silence is never read as zero. */
export const TEMP_AUDIT_QUIET_MS = 6 * TEMP_AUDIT_MS;

/** A name with its random and counted parts taken out, so a thousand temp files of one program are one line. */
export function nameShape(n: string): string {
  return n
    .replace(/^com\.apple\..*$/, 'com.apple.*')
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, '<uuid>')
    .replace(/^tmp\.[A-Za-z0-9]{6,12}$/, 'tmp.<rand>')
    .replace(/^tmp[a-z0-9_]{8}(?=$|\.)/, 'tmp<rand>')
    .replace(/^[a-z0-9]{8}\.[a-z0-9]{3}$/, '<rand>.<rand>')
    .replace(/[0-9a-f]{12,}/gi, '<hex>')
    .replace(/\d+/g, '#')
    .slice(0, 60);
}

/** Programs whose temp names may be told: anything else in a system temp folder may be a person's own file (w11505 review). */
const KNOWN = /^(xcrun_db|TemporaryItems|\.LINKS|\.X11|\.ICE|claude|node|npm|tsx|v8|clr-debug-pipe|dotnet|CoreFx|MSBuild|VBCS|NuGet|\.NET|Unity|ilpp|Bee|rust|cargo|sccache|uv|pip|pytest|playwright|puppeteer|\.org\.chromium|scoped_dir|gh|go-build|cc|clang|ffa|ffu|ffmpeg|systemd|snap|ssh|vscode|orca|zeb_def_ipc|w\d{3,5})(?=$|[^A-Za-z])/i;

/** nameShape for a folder a person uses too: a shape that is all placeholders, a known program, or `<other>`. */
export function systemShape(n: string): string {
  const s = nameShape(n);
  if (s === 'com.apple.*' || /^(tmp|[._#-]|<\w+>)+$/.test(s)) return s;
  const k = KNOWN.exec(n);
  return k ? `${k[1]}*` : '<other>';
}

/** Whether a name of the worker temp root is one that belongs there: a session's folder, an editor's, a shared one, or a daemon's start check. */
export const expectedInRoot = (n: string): boolean => /^(ffa|editor)-/i.test(n) || n.startsWith(PROBE_NAME) || (SHARED_TEMP as readonly string[]).includes(n.toLowerCase());

export interface AuditPlace {
  dir: string;
  /** The worker temp root: its own names are left out. */
  root?: boolean;
}

interface AuditState {
  at: string;
  /** When the portal last got an entry. */
  sent?: string;
  names: Record<string, string[]>;
}

export interface TempAuditDeps {
  mode: OwnTempMode;
  file: string;
  places: () => Promise<AuditPlace[]>;
  log: (s: string) => void;
  /** One line for the portal's clean-up log (portal_logs source cleanup). */
  send: (text: string) => void;
  now?: () => number;
  list?: (dir: string) => Promise<string[]>;
}

/** One look: the names new since the last one, by folder and shape, logged and sent. Answers the line, or undefined on the first look. */
export async function tempAudit(d: TempAuditDeps): Promise<string | undefined> {
  if (d.mode === 'off') return undefined;
  const now = (d.now ?? Date.now)();
  const list = d.list ?? ((dir: string) => fs.readdir(dir));
  let old: AuditState | undefined;
  try {
    const s = JSON.parse(await fs.readFile(d.file, 'utf8')) as AuditState;
    if (s && typeof s.at === 'string' && s.names && typeof s.names === 'object') old = s;
  } catch {
    // none yet, or unreadable: this look is the baseline
  }
  const names: Record<string, string[]> = {};
  const parts: string[] = [];
  let fresh = 0;
  let compared = 0;
  for (const p of await d.places()) {
    let all: string[];
    try {
      all = await list(p.dir);
    } catch (e) {
      parts.push(`${p.dir}: not read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
      // Its last list stays, so the next look that reads it compares against that.
      if (old?.names[p.dir]) names[p.dir] = old.names[p.dir]!;
      continue;
    }
    names[p.dir] = p.root ? all.filter((n) => !expectedInRoot(n)) : all;
    const before = old?.names[p.dir];
    if (!before) {
      parts.push(`${p.dir}: ${names[p.dir]!.length} there at the first look`);
      continue;
    }
    compared++;
    const had = new Set(before);
    const by = new Map<string, number>();
    for (const n of names[p.dir]!) {
      if (had.has(n)) continue;
      const s = p.root ? nameShape(n) : systemShape(n);
      by.set(s, (by.get(s) ?? 0) + 1);
    }
    const count = [...by.values()].reduce((a, b) => a + b, 0);
    fresh += count;
    const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 12);
    parts.push(`${p.dir}: ${count} new${count ? ` (${top.map(([n, c]) => `${n} x${c}`).join(', ')}${by.size > top.length ? `, ${by.size - top.length} more kinds` : ''})` : ''}`);
  }
  const text = `temp audit (w11505, ${d.mode}): outside the workers' own temp folders ${old ? `since ${old.at}` : '(baseline)'}: ${parts.join('; ')}`;
  d.log(text);
  const due = !old?.sent || now - Date.parse(old.sent) >= TEMP_AUDIT_QUIET_MS;
  const say = fresh > 0 || due;
  if (say) d.send(text);
  const next: AuditState = { at: new Date(now).toISOString(), sent: say ? new Date(now).toISOString() : old!.sent, names };
  try {
    await fs.writeFile(`${d.file}.part`, JSON.stringify(next));
    await fs.rename(`${d.file}.part`, d.file);
  } catch (e) {
    d.log(`temp audit: could not keep its list (${(e as Error).message}); the next look compares with the one before`);
  }
  return compared ? text : undefined;
}

/** The folders the audit looks at: the worker temp root, and with `system` this OS's own temp folders. */
export async function auditPlaces(o: { tempRoot: string | undefined; system: boolean; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): Promise<AuditPlace[]> {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const out: AuditPlace[] = o.tempRoot ? [{ dir: o.tempRoot, root: true }] : [];
  if (!o.system) return out;
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) out.push({ dir: path.win32.join(env.LOCALAPPDATA, 'Temp') });
  } else if (platform === 'darwin') {
    const t = await new Promise<string>((r) => execFile('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { timeout: 10_000 }, (e, so) => r(e ? '' : so.trim())));
    if (t) out.push({ dir: t.replace(/\/+$/, '') });
    out.push({ dir: '/private/tmp' });
  } else out.push({ dir: '/tmp' }, { dir: '/dev/shm' });
  const root = o.tempRoot?.replace(/[\\/]+$/, '').toLowerCase();
  return out.filter((p) => p.root || p.dir.toLowerCase() !== root);
}
