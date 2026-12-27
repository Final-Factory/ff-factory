// The kernel's out-of-memory kills of one project cell (w11542): what `fffctl cell logs ID` (deploy/vm/guest/fff-cell) pipes
// the kernel's journal through. Every line that is not part of a kill in that cell's cgroup is dropped (server/cellOom.ts).
//
//   journalctl _TRANSPORT=kernel -o short-iso --utc ... | node server/cellOomCli.ts <id>
import readline from 'node:readline';
import { cellOomKills, oomKillLines, unattributedNote } from './cellOom.ts';

/** Kills printed, the newest. */
const KILLS_SHOWN = 30;

const cell = process.argv[2] ?? '';
if (process.argv.length !== 3 || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(cell)) {
  process.stderr.write('cellOomCli: one cell id\n');
  process.exit(2);
}
const lines: string[] = [];
let read = 0;
for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  read++;
  // Kept: what the parser reads, so a long kernel journal is not held whole.
  if (/ invoked oom-killer: | kernel: (memory: usage |\[|oom-kill:|Tasks in )|: Killed process /.test(line)) lines.push(line);
}
const { kills, unattributed } = cellOomKills(lines, cell);
const out = [`${kills.length} kill(s) in cell ${cell}'s cgroup, in ${read} kernel line(s) read${kills.length > KILLS_SHOWN ? `; the newest ${KILLS_SHOWN}` : ''}`];
for (const k of kills.slice(-KILLS_SHOWN)) out.push(...oomKillLines(k));
if (unattributed) out.push(unattributedNote(unattributed));
process.stdout.write(`${out.join('\n')}\n`);
