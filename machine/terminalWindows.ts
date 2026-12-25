import fs from 'node:fs';
import path from 'node:path';
import { runOffThread } from '../server/hostProbe.ts';
import { openConsoleProbeEnv } from './openConsoleOrphans.ts';

/**
 * w11484: Windows Terminal windows our CI runners left open. A cancelled GitHub job made the runner lose its hidden console,
 * so every program it started afterwards opened a window of its own, and the windows stayed when the programs had ended.
 * machine/runnerConsoleHook.ts stops that at the source; this is the clean-up behind it.
 *
 * One Terminal process holds every window, the owner's too, and Windows keeps no record of who opened one. So a window is
 * ours only by a match with the runner's own log: the windows that appeared together are exactly as many as the programs a
 * runner started after a cancel in that time. A group that does not match, and every window that was there before the
 * daemon looked, is left alone and said. While any program is attached to a Terminal (an OpenConsole.exe runs), nothing is
 * closed: which window it sits in cannot be read. Windows are closed one by one, by handle; no process is ever ended.
 */
export type TerminalWindowsMode = 'off' | 'log' | 'end';

export interface TermWindow {
  hwnd: string;
  pid: number;
  /** The Terminal process's start (ISO), so a handle of an earlier process is never taken for this one. */
  start: string;
  title: string;
}
interface Seen extends TermWindow {
  proof: 'pending' | 'ours' | 'unproven';
}
export interface TerminalState {
  at: number;
  windows: Seen[];
  /** The group still growing: how many windows appeared and how many programs were started. */
  group?: { windows: number; launches: number };
  /** Since when no program was attached to any Terminal. */
  emptySince?: number;
}

/** A longer gap between two looks (the daemon was off): what appeared in it is not matched. */
export const LOOK_GAP_MS = 5 * 60_000;
/** Nothing is closed before Terminal was seen without programs for this long. */
export const EMPTY_MS = 60_000;

const key = (w: TermWindow) => `${w.pid}|${w.start}|${w.hwnd}`;

/** Fewer programs than this prove nothing: one of ours that opened no window and one window of the owner's would match. */
export const MIN_GROUP = 3;

/** One look: what is ours by now, and what may be closed. Pure. */
export function terminalLook(
  prev: TerminalState | undefined,
  look: { now: number; windows: TermWindow[]; launches: number; attached: boolean },
): { state: TerminalState; close: TermWindow[]; ours: number; unproven: number; pending: number } {
  const known = new Map((prev?.windows ?? []).map((w) => [key(w), w]));
  const fresh = look.windows.filter((w) => !known.has(key(w))).length;
  const tracked = !!prev && look.now - prev.at <= LOOK_GAP_MS;
  const grows = tracked && (fresh > 0 || look.launches > 0);
  let group = tracked ? prev.group : undefined;
  let settled: Seen['proof'] | undefined;
  if (grows) group = { windows: (group?.windows ?? 0) + fresh, launches: (group?.launches ?? 0) + look.launches };
  else {
    settled = group && group.launches >= MIN_GROUP && group.windows === group.launches ? 'ours' : 'unproven';
    group = undefined;
  }
  const windows = look.windows.map((w): Seen => {
    // A process this account cannot read (one run as administrator) is not one our runners' programs opened a window in.
    if (!w.start) return { ...w, proof: 'unproven' };
    const k = known.get(key(w));
    // A title that changed after it was proven: someone used it since.
    if (k?.proof === 'ours' && k.title !== w.title) return { ...w, proof: 'unproven' };
    const proof = k?.proof ?? (tracked ? 'pending' : 'unproven');
    return { ...w, proof: proof === 'pending' && settled ? settled : proof };
  });
  const emptySince = look.attached ? undefined : tracked && prev.emptySince !== undefined ? prev.emptySince : look.now;
  const n = (p: Seen['proof']) => windows.filter((w) => w.proof === p).length;
  const quiet = emptySince !== undefined && look.now - emptySince >= EMPTY_MS;
  return {
    state: { at: look.now, windows, ...(group ? { group } : {}), ...(emptySince !== undefined ? { emptySince } : {}) },
    close: quiet ? windows.filter((w) => w.proof === 'ours') : [],
    ours: n('ours'),
    unproven: n('unproven'),
    pending: n('pending'),
  };
}

/** Counts the programs a runner's Worker started after a cancel, from the lines each look finds new in its logs. */
export class RunnerLaunches {
  private readonly files = new Map<string, { offset: number; cancelled: boolean; rest: string }>();
  private started = false;
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  async read(now: number): Promise<number> {
    let n = 0;
    const base = path.join(this.root, 'ffu-runners');
    for (const runner of await fs.promises.readdir(base).catch(() => [] as string[])) {
      const diag = path.join(base, runner, '_diag');
      for (const name of await fs.promises.readdir(diag).catch(() => [] as string[])) {
        if (!/^Worker_.*\.log$/.test(name)) continue;
        const file = path.join(diag, name);
        const st = await fs.promises.lstat(file).catch(() => undefined);
        if (!st?.isFile()) continue;
        const f = this.files.get(file);
        if (now - st.mtimeMs > 60 * 60_000) {
          this.files.delete(file);
          continue;
        }
        if (f && st.size <= f.offset) continue;
        const at = f ?? { offset: 0, cancelled: false, rest: '' };
        const text = at.rest + (await readFrom(file, at.offset, st.size));
        const cut = text.lastIndexOf('\n') + 1;
        let here = 0;
        for (const line of text.slice(0, cut).split('\n')) {
          if (line.includes('Successfully send CTRL_')) at.cancelled = true;
          else if (at.cancelled && line.includes('Process started with process id')) here++;
        }
        this.files.set(file, { offset: st.size, cancelled: at.cancelled, rest: text.slice(cut) });
        // What a log held before the first look happened before it: its windows are not tracked either.
        if (this.started) n += here;
      }
    }
    this.started = true;
    return n;
  }
}

async function readFrom(file: string, from: number, to: number): Promise<string> {
  const h = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(to - from);
    const { bytesRead } = await h.read(b, 0, b.length, from);
    // latin1: one byte is one character, so a cut inside a character moves nothing; the lines matched are ASCII.
    return b.toString('latin1', 0, bytesRead);
  } finally {
    await h.close();
  }
}

const CS = [
  'using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;',
  'public static class FFTermWindows {',
  '  delegate bool Cb(IntPtr h, IntPtr l);',
  '  [DllImport("user32.dll")] static extern bool EnumWindows(Cb f, IntPtr l);',
  '  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
  '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);',
  '  public static string One(IntPtr h) {',
  '    if (!IsWindowVisible(h)) return null;',
  '    var c = new StringBuilder(64); GetClassName(h, c, 64); if (c.ToString() != "CASCADIA_HOSTING_WINDOW_CLASS") return null;',
  '    uint p; GetWindowThreadProcessId(h, out p); var t = new StringBuilder(512); GetWindowText(h, t, 512);',
  '    return h.ToInt64() + "|" + p + "|" + Convert.ToBase64String(Encoding.UTF8.GetBytes(t.ToString()));',
  '  }',
  '  public static string[] All() { var r = new List<string>(); EnumWindows((h, l) => { var s = One(h); if (s != null) r.Add(s); return true; }, IntPtr.Zero); return r.ToArray(); }',
  '  public static bool Close(long h) { return PostMessage(new IntPtr(h), 0x10, IntPtr.Zero, IntPtr.Zero); }',
  '}',
].join('\n');
const HEAD = [
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
  `Add-Type -TypeDefinition @'\n${CS}\n'@`,
  "function Start-Of($p) { try { (Get-Process -Id $p -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch { '' } }",
];

export const listScript = (): string =>
  [...HEAD, '$s = @{}', "foreach ($w in [FFTermWindows]::All()) { $p = $w.Split('|')[1]; if (-not $s.ContainsKey($p)) { $s[$p] = Start-Of $p }; \"$w|$($s[$p])\" }", "'end'"].join('\n');

/** Closes the listed windows one by one, each checked again right before; stops at the first program attached to a Terminal. */
export function closeScript(windows: TermWindow[], program = 'OpenConsole'): string {
  const rows = windows.filter((w) => /^\d+$/.test(w.hwnd)).map((w) => `'${w.hwnd}|${Math.trunc(w.pid)}|${Buffer.from(w.title, 'utf8').toString('base64')}|${w.start.replace(/[^0-9TZ:.+-]/g, '')}'`);
  return [
    ...HEAD,
    '$n = 0',
    `foreach ($row in @(${rows.join(',')})) {`,
    `  if (Get-Process -Name ${program} -ErrorAction SilentlyContinue) { "attached"; break }`,
    "  $f = $row.Split('|')",
    "  if ([FFTermWindows]::One([IntPtr][long]$f[0]) -ne ($f[0..2] -join '|') -or (Start-Of $f[1]) -ne $f[3]) { continue }",
    '  if ([FFTermWindows]::Close([long]$f[0])) { $n++ }',
    '  Start-Sleep -Milliseconds 50',
    '}',
    '"asked $n"',
  ].join('\n');
}

/** The list script's lines; undefined when it did not finish. */
export function parseList(out: string): TermWindow[] | undefined {
  const lines = out.split(/\r?\n/).filter(Boolean);
  if (lines.pop() !== 'end') return undefined;
  const all: TermWindow[] = [];
  for (const l of lines) {
    const [hwnd, pid, title, start] = l.split('|');
    if (!hwnd || !Number(pid)) return undefined;
    all.push({ hwnd, pid: Number(pid), start: start ?? '', title: Buffer.from(title ?? '', 'base64').toString('utf8') });
  }
  return all;
}

export interface TerminalPassDeps {
  root: string;
  tempDir: string;
  mode: () => TerminalWindowsMode;
  log: (line: string) => void;
  now?: () => number;
  run?: (script: string) => Promise<string>;
}

/** The daemon's pass, once a minute with the other leftovers. */
export class TerminalWindowsPass {
  private readonly d: TerminalPassDeps;
  private readonly launches: RunnerLaunches;
  private state?: TerminalState;
  private said = '';
  constructor(d: TerminalPassDeps) {
    this.d = d;
    this.launches = new RunnerLaunches(d.root);
    try {
      this.state = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as TerminalState;
    } catch {
      // first start here, or unreadable: every window open now is unproven
    }
  }
  private file(): string {
    return path.join(this.d.tempDir, 'terminal-windows.json');
  }
  private async run(script: string): Promise<string> {
    if (this.d.run) return this.d.run(script);
    const r = await runOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], 30_000, {
      env: openConsoleProbeEnv(process.env, this.d.tempDir),
    });
    if (r.code !== 0) throw new Error((r.stderr || `exit ${r.code}`).trim().slice(0, 200));
    return r.stdout;
  }

  /** `names`: the program names running now, as the caller already listed them. */
  async look(names: string[]): Promise<void> {
    const mode = this.d.mode();
    if (mode === 'off') return;
    const now = (this.d.now ?? Date.now)();
    const has = (n: string) => names.some((x) => x.toLowerCase() === n);
    const launches = await this.launches.read(now);
    // No Terminal runs: no windows, and no PowerShell started to find that out.
    const windows = has('windowsterminal.exe') ? parseList(await this.run(listScript())) : [];
    if (!windows) throw new Error('the windows could not all be read');
    const r = terminalLook(this.state, { now, windows, launches, attached: has('openconsole.exe') });
    this.state = r.state;
    fs.mkdirSync(this.d.tempDir, { recursive: true });
    fs.writeFileSync(this.file(), JSON.stringify(r.state));
    const list = r.close.slice(0, 30).map((w) => w.hwnd).join(' ') + (r.close.length > 30 ? ` and ${r.close.length - 30} more` : '');
    const text =
      `terminal windows (${mode}, w11484): ${windows.length} open: ${r.ours} ours, ${r.pending} not settled, ${r.unproven} left alone (not proven ours)` +
      (r.ours && !r.close.length ? '; none closed: a program is attached to a Terminal, or was a moment ago' : '') +
      (r.close.length ? `; ${mode === 'end' ? 'closing' : 'would close'} ${r.close.length}: ${list}` : '');
    if (text !== this.said && (windows.length || this.said)) this.d.log(text);
    this.said = text;
    if (mode === 'end' && r.close.length) this.d.log(`terminal windows (w11484): ${(await this.run(closeScript(r.close))).trim().replace(/\s+/g, ' ')} of ${r.close.length} to close`);
  }
}
