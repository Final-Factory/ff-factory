/**
 * w10912: how many Windows process listings this daemon ran, by the code that asked, for the usage history. A listing is a
 * PowerShell and a WMI query over every process of the computer; callers within 5 s share one (machine/sandboxes.ts), so
 * only the caller that started it is counted.
 */
const counts = new Map<string, number>();

const PASS_THROUGH = /^(?:procs|freshProcs|noteListing|listingCaller)$/;

/** The first named function in `stack` that is not one of the wrappers handing the listing on; else the first place outside them. */
export function listingCaller(stack: string): string {
  let place: string | undefined;
  for (const line of stack.split('\n').slice(1)) {
    const m = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/)?(.*?):(\d+):\d+\)?$/.exec(line);
    if (!m || m[2].startsWith('node:')) continue;
    const file = m[2].split(/[\\/]/).pop()!;
    const fn = m[1]?.replace(/ \[as .*\]$/, '').replace(/^(?:async|new) /, '');
    const last = fn?.split('.').pop();
    if (last && PASS_THROUGH.test(last)) continue;
    if (fn && last && !/<anonymous>|^Object$/.test(last)) return fn.replace(/^Object\./, '').slice(0, 48);
    place ??= `${file}:${m[3]}`;
  }
  return (place ?? 'unknown').slice(0, 48);
}

export function noteListing(stack = new Error().stack ?? ''): void {
  const who = listingCaller(stack);
  counts.set(who, (counts.get(who) ?? 0) + 1);
}

/** The listings since the last call. */
export function takeListings(): Map<string, number> {
  const out = new Map(counts);
  counts.clear();
  return out;
}
