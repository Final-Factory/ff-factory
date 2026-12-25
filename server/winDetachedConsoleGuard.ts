/**
 * w11317: prevent Windows workers from launching detached child processes with `DETACHED_PROCESS` (`0x8`)
 * without `CREATE_NO_WINDOW` (`0x08000000`).
 *
 * On Windows 11 with Windows Terminal as Default Terminal, a Low-integrity worker process started with
 * `DETACHED_PROCESS` has no attached console. Every console-subsystem child it subsequently spawns
 * (`ffu-server.exe`, `ffu-bots.exe`, `python.exe`, etc.) allocates a brand-new console at Low integrity,
 * which triggers DCOM (`svchost.exe -k DcomLaunch -p`) to activate a Medium-integrity `OpenConsole.exe -Embedding`
 * server. Because the Low-to-Medium COM handoff fails, Windows falls back to legacy `ConsoleWindowClass` and
 * the `OpenConsole.exe -Embedding` process leaks indefinitely (1,328 leaked on LothDesktop on 2026-12-25).
 *
 * Passing `CREATE_NO_WINDOW` (`0x08000000`) instead of `DETACHED_PROCESS` (`0x8`) gives the child a hidden
 * console that its grandchildren inherit without allocating new consoles or activating `OpenConsole.exe`.
 */

const DETACHED_BIT = 0x8;
const CREATE_NO_WINDOW_BIT = 0x08000000;

const REFUSAL =
  'w11317: DETACHED_PROCESS (0x8) strips the console from the child so every console program it spawns allocates a ' +
  'new console at Low integrity, leaking OpenConsole.exe -Embedding processes under Windows Terminal. Use ' +
  'CREATE_NO_WINDOW (0x08000000) instead of DETACHED_PROCESS (0x8) (for example, creationflags=0x08000000 | 0x200), ' +
  'or use the Bash tool\'s run_in_background.';

/** Evaluate a simple bitwise-OR expression of integer literals and known Win32 flag names. */
function exprSetsDetachedWithoutNoWindow(expr: string): boolean {
  if (/\bCREATE_NO_WINDOW\b/.test(expr)) return false;
  let mask = 0;
  let sawDetached = false;
  if (/\bDETACHED_PROCESS\b/.test(expr)) sawDetached = true;
  for (const m of expr.matchAll(/\b0x([0-9a-fA-F]+)\b|\b(\d+)\b/g)) {
    const val = m[1] !== undefined ? Number.parseInt(m[1], 16) : Number.parseInt(m[2], 10);
    if (!Number.isSafeInteger(val) || val < 0) continue;
    // Bitwise ops in JS are 32-bit signed; treat flags as unsigned 32-bit.
    mask = (mask | (val >>> 0)) >>> 0;
  }
  if ((mask & CREATE_NO_WINDOW_BIT) !== 0) return false;
  return sawDetached || (mask & DETACHED_BIT) !== 0;
}

/**
 * Return a refusal reason if a Windows worker command uses `DETACHED_PROCESS` (`0x8`) in `creationflags`
 * without `CREATE_NO_WINDOW` (`0x08000000`). Returns undefined on non-Windows or safe commands.
 */
export function checkWinDetachedConsole(cmd: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return undefined;
  // Fast path: ignore commands that mention neither creationflags nor DETACHED_PROCESS.
  if (!/creationflags|DETACHED_PROCESS/i.test(cmd)) return undefined;

  // Match `creationflags = <expr>` up to a comma, closing paren, semicolon, or newline.
  for (const m of cmd.matchAll(/\bcreationflags\s*=\s*([^,)\n;]+)/g)) {
    const expr = m[1].trim();
    if (exprSetsDetachedWithoutNoWindow(expr)) return REFUSAL;
  }

  // Also catch `subprocess.DETACHED_PROCESS` assigned to a variable used with Popen/run/call,
  // unless `CREATE_NO_WINDOW` or `0x08000000` / `0x8000000` is also present in the command.
  if (
    /\bsubprocess\.DETACHED_PROCESS\b/.test(cmd) &&
    !/\bCREATE_NO_WINDOW\b|\b0x0*8000000\b/i.test(cmd)
  ) {
    return REFUSAL;
  }

  return undefined;
}
