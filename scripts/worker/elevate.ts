/**
 * The PowerShell that launches worker.ts's elevated half (one UAC prompt). Its own file so that the Windows job, which
 * runs these for real (scripts/worker/elevate.test.ts, .github/windows-tests.txt), runs only when they change.
 */

/** The default launch, unchanged since before w6665: a failed or declined Start-Process leaves $p null, and `exit $null` exits 0. */
export const ELEVATE_PS = '$p = Start-Process $env:FFW_NODE -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList $env:FFW_ARGS; exit $p.ExitCode';

/** w6665: the strict launch (every install, update and heal since w6913): a failed or declined Start-Process exits 1223 (ERROR_CANCELLED), never 0. */
export const ELEVATE_STRICT_PS = 'try { $p = Start-Process $env:FFW_NODE -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList $env:FFW_ARGS -ErrorAction Stop } catch { exit 1223 }; if (-not $p) { exit 1223 }; exit $p.ExitCode';
