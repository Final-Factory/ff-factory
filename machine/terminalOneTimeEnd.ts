import { runOffThread } from '../server/hostProbe.ts';
import { daemonTempDir } from './daemonTemp.ts';
import { openConsoleProbeEnv } from './openConsoleOrphans.ts';

/** One process a person said may be ended, once: its computer, pid, name and start, and the windows their yes covered. */
export interface TerminalGrant {
  machine: string;
  pid: number;
  /** The process's name without .exe. */
  name: string;
  /** Its start time, to the second (ISO, UTC). */
  startedAt: string;
  /** The most windows it may hold: with more, some were opened after the yes, and it is left alone. */
  maxWindows: number;
}

/**
 * w11484, lothsahn 2026-12-25 19:18Z, "Yes it can close the terminal windows.": the 206 Windows Terminal windows open on
 * lothlaptop, all of one process, their own two included. Workers there run at Low integrity and cannot see that process, so
 * the daemon ends it. One yes for one process: no rule for any other terminal (the standing clean-up closes only windows
 * proven ours), so nothing is ever added here without a person's words for that very process.
 */
export const TERMINAL_GRANTS: readonly TerminalGrant[] = [
  { machine: 'lothlaptop', pid: 21528, name: 'WindowsTerminal', startedAt: '2026-12-25T13:42:51Z', maxWindows: 206 },
];

/** Reads the process through a handle it keeps, so the process checked is the one ended even if the pid is used again. */
export function terminalGrantScript(g: TerminalGrant): string {
  const cs = [
    'public delegate bool Cb(IntPtr h, IntPtr l);',
    '[DllImport("user32.dll")] public static extern bool EnumWindows(Cb f, IntPtr l);',
    '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);',
    'public static int Count(uint want) { int n = 0; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == want && IsWindowVisible(h)) { var s = new System.Text.StringBuilder(64); GetClassName(h, s, 64); if (s.ToString() == "CASCADIA_HOSTING_WINDOW_CLASS") n++; } return true; }, IntPtr.Zero); return n; }',
  ].join(' ');
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-Process -Id ${Math.trunc(g.pid)} -ErrorAction SilentlyContinue`,
    "if (-not $p) { 'gone'; exit 0 }",
    '$null = $p.Handle',
    "$s = $p.StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    `if ($p.ProcessName -ne '${g.name.replace(/'/g, "''")}' -or $s -ne '${g.startedAt.replace(/'/g, "''")}') { "other $($p.ProcessName) $s"; exit 0 }`,
    `Add-Type -Name FFTermGrant -Namespace FFFactory -MemberDefinition '${cs}'`,
    `$n = [FFFactory.FFTermGrant]::Count(${Math.trunc(g.pid)})`,
    `if ($n -gt ${Math.trunc(g.maxWindows)}) { "more $n"; exit 0 }`,
    '$p.Kill()',
    "if ($p.WaitForExit(20000)) { \"ended $n\" } else { \"still $n\" }",
  ].join('\n');
}

export type RunScript = (script: string) => Promise<string>;

const runScript =
  (root: string | undefined): RunScript =>
  async (script) => {
    const r = await runOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], 60_000, {
      env: openConsoleProbeEnv(process.env, root ? daemonTempDir(root) : undefined),
    });
    if (r.code !== 0) throw new Error((r.stderr || `exit ${r.code}`).trim().slice(0, 300));
    return r.stdout;
  };

/** Ends the processes granted for this computer, each only when pid, name and start all match; says what it did. */
export async function endGrantedTerminals(o: { machine: string; root?: string; log: (line: string) => void; grants?: readonly TerminalGrant[]; run?: RunScript }): Promise<void> {
  for (const g of (o.grants ?? TERMINAL_GRANTS).filter((x) => x.machine === o.machine)) {
    const what = `${g.name}.exe pid ${g.pid} started ${g.startedAt}`;
    try {
      const said = (await (o.run ?? runScript(o.root))(terminalGrantScript(g))).trim();
      o.log(`one-time terminal end (w11484): ${what}: ${said}`);
    } catch (e) {
      o.log(`one-time terminal end (w11484): ${what}: failed (${(e as Error).message})`);
    }
  }
}
