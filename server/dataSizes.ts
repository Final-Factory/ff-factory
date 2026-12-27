import fs from 'node:fs';
import path from 'node:path';

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/**
 * What a portal's data folder holds, for its log at start (w11540): a project's portal ran out of memory at each start, and
 * how big its files were could not be read from outside. Counts and sizes only; no transcript is named.
 */
export async function dataSizes(dataDir: string): Promise<string> {
  const size = (f: string) => fs.promises.stat(f).then((s) => s.size, () => undefined);
  const records = await Promise.all(['state.json', 'work.json', 'spend.json'].map(async (n) => [n, await size(path.join(dataDir, n))] as const));
  const dir = path.join(dataDir, 'transcripts');
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  const kind = { plain: { n: 0, bytes: 0, largest: 0 }, gz: { n: 0, bytes: 0, largest: 0 } };
  for (const n of names) {
    const k = n.endsWith('.jsonl') ? kind.plain : n.endsWith('.jsonl.gz') ? kind.gz : undefined;
    const bytes = k && (await size(path.join(dir, n)));
    if (!k || bytes === undefined) continue;
    k.n++;
    k.bytes += bytes;
    k.largest = Math.max(k.largest, bytes);
  }
  const say = (k: { n: number; bytes: number; largest: number }, what: string) => `${k.n} ${what} (${mb(k.bytes)}, the largest ${mb(k.largest)})`;
  return `${records.map(([n, b]) => `${n} ${b === undefined ? 'none' : mb(b)}`).join(', ')}; ${say(kind.plain, 'plain transcript(s)')}, ${say(kind.gz, 'compressed')}`;
}
