/**
 * No new synchronous file or process call on the daemon's or portal's loop (w10397, w11874). While one waits for a slow
 * disk, the daemon or portal answers nobody: on LothDesktop and BEAST such calls held the loop for seconds to a minute. A
 * branch may not add more of them to the code the daemon or portal loads (machine/daemon.ts, server/index.ts, and all they
 * import) than it takes away.
 *
 *   node scripts/check-sync-calls.ts <base commit>     (CI's checks job; `npm run prepush` runs it too)
 *
 * It counts calls of functions named `...Sync(` in the files the branch changed, so moving code between files is free. What
 * is left out: a line with `// sync-ok: <why>` on it or on the line above, and a file with `// sync-ok-file: <why>`.
 * It compares with the base, not with a list kept in the repository, so nothing goes stale and no merge can break main.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CALL = /\b\w+Sync(?:\.native)?\(/g;
const OK_LINE = /\/\/ sync-ok: *\S/;
const OK_FILE = /\/\/ sync-ok-file: *\S/;

/** The lines of a source file that make synchronous calls, one entry a call. */
export function syncCalls(source: string): { line: number; text: string }[] {
  if (OK_FILE.test(source)) return [];
  const lines = source.split(/\r?\n/);
  return lines.flatMap((text, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(text) || OK_LINE.test(text) || OK_LINE.test(lines[i - 1] ?? '')) return [];
    return [...text.replace(/\s\/\/ .*$/, '').matchAll(CALL)].map(() => ({ line: i + 1, text: text.trim() }));
  });
}

/** Entry points whose loaded code runs on a long-lived event loop (daemon and portal). */
export const DEFAULT_ENTRIES = ['machine/daemon.ts', 'server/index.ts'] as const;

/** `entry` (one or more paths) and every file of the repository it loads, as paths from `root` with `/`. */
export function loadedBy(root: string, entry: string | readonly string[]): Set<string> {
  const seen = new Set<string>();
  const entries = typeof entry === 'string' ? [entry] : entry;
  const todo = entries.map((e) => path.join(root, e));
  for (let f = todo.pop(); f; f = todo.pop()) {
    const rel = path.relative(root, f).replaceAll('\\', '/');
    if (seen.has(rel) || !f.endsWith('.ts') || !fs.existsSync(f)) continue;
    seen.add(rel);
    const source = fs.readFileSync(f, 'utf8').replace(/^(import|export) type .*$/gm, '');
    for (const m of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.[^'"]+)['"]/g)) todo.push(path.resolve(path.dirname(f), m[1]!));
  }
  return seen;
}

export interface SyncGrowth {
  net: number;
  files: { file: string; before: number; after: number; added: { line: number; text: string }[] }[];
}

/** What the work tree at `root` adds over commit `base`. */
export function syncGrowth(root: string, base: string, entry: string | readonly string[] = DEFAULT_ENTRIES): SyncGrowth {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });
  const loaded = loadedBy(root, entry);
  const out: SyncGrowth = { net: 0, files: [] };
  const fields = git('diff', '--name-status', '-z', '-M', base, '--', '*.ts').split('\0');
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++]!;
    const old = fields[i++]!;
    const file = /^[RC]/.test(status) ? fields[i++]! : old;
    if (/\.test\.ts$/.test(file) || (status !== 'D' && !loaded.has(file))) continue;
    // A deleted file counts as taken away only where the daemon's code is.
    if (status === 'D' && !/^(machine|server|shared)\//.test(file)) continue;
    const before = status === 'A' || status.startsWith('C') ? [] : syncCalls(git('show', `${base}:${old}`));
    const after = status === 'D' ? [] : syncCalls(fs.readFileSync(path.join(root, file), 'utf8'));
    out.net += after.length - before.length;
    if (after.length <= before.length) continue;
    const had = before.map((c) => c.text);
    const added = after.filter((c) => {
      const at = had.indexOf(c.text);
      if (at >= 0) had.splice(at, 1);
      return at < 0;
    });
    out.files.push({ file, before: before.length, after: after.length, added });
  }
  return out;
}

export function report(g: SyncGrowth): string {
  if (g.net <= 0) return `sync calls: ok (${g.net} in the daemon's and portal's code)`;
  return [
    `sync calls: this branch adds ${g.net} synchronous call(s) to the code the daemon or portal loads. Each stops the event loop while the disk is slow.`,
    ...g.files.flatMap((f) => [`  ${f.file}: ${f.before} -> ${f.after}`, ...f.added.map((a) => `    ${f.file}:${a.line}: ${a.text.slice(0, 160)}`)]),
    'Use fs.promises, or a check on a thread (server/startChecks.ts startCheck, server/fsChecks.ts offLoop) when several must be one step.',
    'Where a call may be synchronous (a thread, a helper process, start-up, a step nothing may come between), say why on it or',
    'on the line above: `// sync-ok: <why>`; for a file that never runs on the loop: `// sync-ok-file: <why>`.',
  ].join('\n');
}

if (import.meta.main) {
  const base = process.argv[2];
  if (!base) {
    console.error('usage: node scripts/check-sync-calls.ts <base commit>');
    process.exit(2);
  }
  const g = syncGrowth(path.resolve(import.meta.dirname, '..'), base);
  (g.net > 0 ? console.error : console.log)(report(g));
  process.exit(g.net > 0 ? 1 : 0);
}
