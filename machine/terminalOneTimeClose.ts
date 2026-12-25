import { runOffThread } from '../server/hostProbe.ts';
import { daemonTempDir } from './daemonTemp.ts';
import { openConsoleProbeEnv } from './openConsoleOrphans.ts';

/** The windows of one process a person said may be closed, once: the process's pid, name and start, and each window's handle. */
export interface WindowGrant {
  machine: string;
  pid: number;
  /** The process's name without .exe. */
  name: string;
  /** Its start time, to the second (ISO, UTC). */
  startedAt: string;
  /** The windows' class, and the title each had when it was listed: another title means someone uses it since. */
  cls: string;
  title: string;
  handles: readonly number[];
}

/** The windows open on lothlaptop at 2026-12-25T18:54:31Z, from the listing a worker there took. */
const LOTHLAPTOP_WINDOWS: readonly number[] = [
  134090, 134110, 198584, 198638, 198758, 199274, 199288, 199474, 199484, 199488, 199490, 199496, 199514, 199516,
  199528, 199596, 199606, 199622, 199638, 199656, 199666, 199676, 199688, 199698, 199716, 199898, 199982, 200026,
  200030, 200052, 200082, 200086, 200088, 200090, 200112, 200174, 200208, 200260, 200268, 200548, 200640, 200644,
  200662, 200664, 200678, 200698, 200704, 200800, 263764, 264124, 264796, 264852, 264910, 264928, 264952, 265036,
  265062, 265076, 265108, 265246, 265250, 265494, 265558, 265620, 265724, 265878, 265934, 265988, 266012, 266032,
  266224, 266478, 328702, 329644, 329678, 329692, 330370, 330684, 331328, 331482, 331488, 331496, 331510, 331526,
  331542, 331692, 331862, 331992, 395254, 395870, 395942, 396398, 396764, 397554, 459768, 461104, 461256, 461994,
  462036, 462330, 462414, 462654, 524348, 526284, 526844, 527108, 527316, 528006, 528552, 528596, 589842, 592324,
  592326, 592456, 592596, 657842, 658150, 658572, 723936, 724148, 724692, 725260, 786786, 853556, 855900, 986206,
  986584, 1115692, 1246768, 1249228, 1313740, 1314988, 1315072, 1380422, 1445960, 1509826, 1509888, 1510690, 1641922,
  1705080, 1708116, 1837952, 1838140, 1903134, 1903408, 1969034, 2034746, 2035488, 2098724, 2099312, 2100782, 2231056,
  2494224, 2494430, 2494598, 2690500, 2755852, 2821884, 2887758, 2952034, 3017274, 3018802, 3738200, 3933814, 3935486,
  4067524, 4131590, 4197062, 4260344, 4328032, 5112510, 5505982, 5572170, 5639788, 5703180, 5705396, 5835348, 5901804,
  6427148, 6489788, 6490534, 6817304, 7144352, 7279014, 8261502, 8586138, 8979086, 8980022, 9569472, 9765774, 9963136,
  10030728, 10159672, 10354734, 10356292, 10946978, 11076712, 11603788, 12257388, 13503186, 13635994, 14222224,
  16452648, 18482282, 19270298, 25101164,
];

/**
 * w11484, lothsahn 2026-12-25 19:18Z, "Yes it can close the terminal windows.": the 206 Windows Terminal windows open on
 * lothlaptop then, their own two included, and none opened since. One process holds them all, so it is never ended: each listed
 * window is asked to close by its handle. Workers there run at Low integrity and cannot see them, so the daemon asks. One yes
 * for these windows: no rule for any other (the standing clean-up closes only windows proven ours), so nothing is ever added
 * here without a person's words for those very windows.
 */
export const WINDOW_GRANTS: readonly WindowGrant[] = [
  { machine: 'lothlaptop', pid: 21528, name: 'WindowsTerminal', startedAt: '2026-12-25T13:42:51Z', cls: 'CASCADIA_HOSTING_WINDOW_CLASS', title: 'Terminal', handles: LOTHLAPTOP_WINDOWS },
];

const quoted = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Asks each listed window to close (WM_CLOSE, what its X does), one at a time, each checked right before: still a visible window
 * of that process, class and title. Windows gives a closed window's handle to a new one only after 65,536 uses of its slot, so a
 * window opened later is never one of these. Then it waits for them to go and counts what is left.
 */
export function windowGrantScript(g: WindowGrant): string {
  const cs = [
    'public delegate bool Cb(IntPtr h, IntPtr l);',
    '[DllImport("user32.dll")] public static extern bool EnumWindows(Cb f, IntPtr l);',
    '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);',
    '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);',
    'public static bool Is(IntPtr h, uint want, string cls) { uint p; GetWindowThreadProcessId(h, out p); if (p != want || !IsWindowVisible(h)) return false; var s = new System.Text.StringBuilder(256); GetClassName(h, s, 256); return s.ToString() == cls; }',
    'public static string Title(IntPtr h) { var s = new System.Text.StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }',
    'public static int Count(uint want, string cls) { int n = 0; EnumWindows((h, l) => { if (Is(h, want, cls)) n++; return true; }, IntPtr.Zero); return n; }',
    'public static bool Close(IntPtr h) { return PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); }',
  ].join(' ');
  const pid = Math.trunc(g.pid);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    "if (-not $p) { 'gone'; exit 0 }",
    '$null = $p.Handle',
    "$s = $p.StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    `if ($p.ProcessName -ne ${quoted(g.name)} -or $s -ne ${quoted(g.startedAt)}) { "other $($p.ProcessName) $s"; exit 0 }`,
    `Add-Type -Name FFWinGrant -Namespace FFFactory -MemberDefinition '${cs}'`,
    '$t = [FFFactory.FFWinGrant]',
    `$cls = ${quoted(g.cls)}`,
    `$before = $t::Count(${pid}, $cls)`,
    '$asked = @(); $retitled = 0; $missing = 0; $refused = 0',
    `foreach ($n in @(${g.handles.map((h) => Math.trunc(h)).join(',')})) {`,
    '  $h = [IntPtr][long]$n',
    `  if (-not $t::Is($h, ${pid}, $cls)) { $missing++; continue }`,
    `  if ($t::Title($h) -cne ${quoted(g.title)}) { $retitled++; continue }`,
    '  if ($t::Close($h)) { $asked += $h } else { $refused++ }',
    '  Start-Sleep -Milliseconds 40',
    '}',
    '$until = (Get-Date).AddSeconds(20)',
    `do { $open = @($asked | Where-Object { $t::Is($_, ${pid}, $cls) }).Count; if ($open) { Start-Sleep -Milliseconds 250 } } while ($open -and (Get-Date) -lt $until)`,
    `$after = $t::Count(${pid}, $cls)`,
    '"before $before, closed $($asked.Count - $open), still open after being asked $open, left (in use since: other title) $retitled, refused $refused, listed but gone $missing, after $after"',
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

/** Closes the windows granted for this computer, only when the process's pid, name and start all match; says what it did. */
export async function closeGrantedWindows(o: { machine: string; root?: string; log: (line: string) => void; grants?: readonly WindowGrant[]; run?: RunScript }): Promise<void> {
  for (const g of (o.grants ?? WINDOW_GRANTS).filter((x) => x.machine === o.machine)) {
    const what = `${g.name}.exe pid ${g.pid} started ${g.startedAt}`;
    o.log(`one-time window close (w11484): ${what}: asking its ${g.handles.length} listed windows to close, and no other`);
    try {
      const said = (await (o.run ?? runScript(o.root))(windowGrantScript(g))).trim();
      o.log(`one-time window close (w11484): ${what}: ${said}`);
    } catch (e) {
      o.log(`one-time window close (w11484): ${what}: failed (${(e as Error).message})`);
    }
  }
}
