// w7181: reading a runner's logon entry that runs the standard start file (machine/runnerStart.ts pointerText). A leaf
// module: runnerUnits.ts and runnerEnv.ts find a runner by its unit or plist and must know a pointed one, without importing
// runnerStart.ts (which imports runnerMove.ts, which imports them).
import path from 'node:path';

/** The items of a systemd command line: whitespace-split, a double- or single-quoted item taken whole. */
export function execItems(v: string): string[] {
  const out: string[] = [];
  for (const m of v.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** The runner folder a pointer names: [<x>/runner-start/start-runner.sh, <root>, <script>?]; undefined for anything else. */
export function pointedRoot(items: unknown[], script: string): string | undefined {
  const [file, root, s] = items;
  if (typeof file !== 'string' || typeof root !== 'string') return undefined;
  if (path.posix.basename(file) !== 'start-runner.sh' || path.posix.basename(path.posix.dirname(file)) !== 'runner-start') return undefined;
  if (s !== undefined && s !== script) return undefined;
  return items.length <= 3 && root.startsWith('/') ? root.replace(/\/+$/, '') : undefined;
}
