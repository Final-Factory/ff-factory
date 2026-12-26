/**
 * The kernel's out-of-memory kills of the project cells (w11542), read out of its journal lines: `fffctl cell logs`
 * (server/cellOomCli.ts) and portal_logs' `cell_oom` source. Only what the parser recognises is printed, rebuilt from the
 * parsed fields, so no other kernel line can come through. A kill counts as a cell's when the cgroup that hit its limit or
 * the killed task's cgroup is an `fff-cell@<id>.service`. The formats are mm/oom_kill.c's and mm/memcontrol.c's
 * (v6.8; the task table's columns are read from its own header, which gained rss_anon and others in that version).
 */

/** The kernel's page on the VM (x86-64); the task table counts in pages. */
const PAGE_KB = 4;
/** Processes shown per kill, largest first. */
export const OOM_TASKS_SHOWN = 8;

export interface OomTask {
  pid: number;
  uid: number;
  name: string;
  rssKb: number;
  totalVmKb: number;
}

export interface OomKill {
  /** ISO, UTC. */
  at: string;
  process: string;
  pid: number;
  uid?: number;
  totalVmKb: number;
  anonRssKb: number;
  /** The cell whose group the kill was in. */
  cell: string;
  /** The cgroup that hit its limit; undefined when the whole VM ran out (`global`) or the kernel did not print it. */
  limitCgroup?: string;
  global?: boolean;
  taskCgroup?: string;
  usageKb?: number;
  limitKb?: number;
  tasks: OomTask[];
}

export interface OomKills {
  kills: OomKill[];
  /** Kills the kernel printed without their cgroup (it rate-limits the details): whose they are is unknown. */
  unattributed: number;
}

const LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:[.,]\d+)?)(Z|[+-]\d\d:?\d\d) \S+ kernel: (.*)$/;
const CELL_CGROUP = /(?:^|\/)fff-cell@([a-z0-9][a-z0-9-]{1,31})\.service(?:\/|$)/;
const cellOf = (cgroup: string | undefined) => CELL_CGROUP.exec(cgroup ?? '')?.[1];

/** One line of `journalctl -o short-iso` from the kernel: its time in UTC and its text. */
function kernelLine(line: string): { at: string; text: string } | undefined {
  const m = LINE.exec(line);
  if (!m) return undefined;
  const zone = m[2] === 'Z' ? 'Z' : `${m[2].slice(0, 3)}:${m[2].slice(-2)}`;
  const ms = Date.parse(m[1].replace(',', '.') + zone);
  return Number.isNaN(ms) ? undefined : { at: new Date(ms).toISOString().replace('.000Z', 'Z'), text: m[3] };
}

/** One oom-killer run, as its lines come in. */
interface Run {
  columns?: string[];
  tasks: OomTask[];
  usageKb?: number;
  limitKb?: number;
  limitCgroup?: string;
  taskCgroup?: string;
  cell?: string;
  pid?: number;
  /** memory.oom.group: every process of the group is killed, each with its own line. */
  group?: boolean;
  global?: boolean;
  /** The pids whose kill was read: the group's victim is printed twice. */
  seen: Set<number>;
}
const newRun = (): Run => ({ tasks: [], seen: new Set() });

function taskRow(run: Run, text: string): OomTask | undefined {
  const m = /^\[\s*(\d+)\]\s+(.*)$/.exec(text);
  if (!m || !run.columns) return undefined;
  const cols = run.columns;
  const words = m[2].split(/\s+/);
  if (words.length < cols.length) return undefined;
  const num = (name: string) => Number(words[cols.indexOf(name)]);
  const task = { pid: Number(m[1]), uid: num('uid'), name: words.slice(cols.length - 1).join(' '), rssKb: num('rss') * PAGE_KB, totalVmKb: num('total_vm') * PAGE_KB };
  return [task.uid, task.rssKb, task.totalVmKb].every(Number.isFinite) ? task : undefined;
}

/**
 * The cells' kills in `lines` (`journalctl _TRANSPORT=kernel -o short-iso`, oldest first), only `cell`'s when given.
 */
export function cellOomKills(lines: Iterable<string>, cell?: string): OomKills {
  const kills: OomKill[] = [];
  let unattributed = 0;
  let run = newRun();
  for (const raw of lines) {
    const k = kernelLine(raw);
    if (!k) continue;
    const { text } = k;
    if (/ invoked oom-killer: /.test(text)) {
      run = newRun();
      continue;
    }
    const usage = /^memory: usage (\d+)kB, limit (\d+)kB/.exec(text);
    if (usage) {
      run.usageKb = Number(usage[1]);
      run.limitKb = Number(usage[2]);
      continue;
    }
    if (/^\[\s*pid\s*\]\s/.test(text)) {
      run.columns = text.replace(/^\[\s*pid\s*\]\s+/, '').trim().split(/\s+/);
      continue;
    }
    const task = taskRow(run, text);
    if (task) {
      run.tasks.push(task);
      continue;
    }
    if (text.startsWith('oom-kill:')) {
      run.limitCgroup = /,oom_memcg=([^,]*)/.exec(text)?.[1];
      run.taskCgroup = /,task_memcg=([^,]*)/.exec(text)?.[1];
      run.global = /,global_oom,/.test(text);
      run.pid = Number(/,pid=(\d+)/.exec(text)?.[1]);
      run.cell = cellOf(run.taskCgroup) ?? cellOf(run.limitCgroup);
      continue;
    }
    const group = /^Tasks in (.*) are going to be killed due to memory\.oom\.group set$/.exec(text);
    if (group) {
      // After a kill without details `run` is an earlier one's: the group's own path says whose this is.
      if (run.pid === undefined) run = { ...newRun(), pid: 0, taskCgroup: group[1], cell: cellOf(group[1]) };
      run.group = true;
      continue;
    }
    const killed = /: Killed process (\d+) \((.*)\) total-vm:(\d+)kB, anon-rss:(\d+)kB(?:.*?\bUID:(\d+))?/.exec(text);
    if (!killed) continue;
    const pid = Number(killed[1]);
    if (run.pid === undefined || (run.pid !== pid && !run.group)) {
      unattributed++;
      run = newRun();
      continue;
    }
    if (run.seen.has(pid)) continue;
    run.seen.add(pid);
    if (run.cell && (!cell || run.cell === cell)) {
      const uid = killed[5] === undefined ? undefined : Number(killed[5]);
      // The table of a limit set above the cell (or of the whole VM) lists other services' processes: only the account's own.
      const own = cellOf(run.limitCgroup) === run.cell ? run.tasks : run.tasks.filter((t) => t.uid === uid);
      kills.push({
        at: k.at,
        process: killed[2],
        pid,
        uid,
        totalVmKb: Number(killed[3]),
        anonRssKb: Number(killed[4]),
        cell: run.cell,
        limitCgroup: run.limitCgroup,
        global: run.global,
        taskCgroup: run.taskCgroup,
        usageKb: run.usageKb,
        limitKb: run.limitKb,
        tasks: [...own].sort((a, b) => b.rssKb - a.rssKb),
      });
    }
  }
  return { kills, unattributed };
}

const mb = (kb: number) => `${Math.round(kb / 1024)} MB`;
const size = (kb: number) => `${kb} kB (${mb(kb)})`;

/** One kill as lines, each starting with its time and cell (so a grep for the cell keeps them). */
export function oomKillLines(k: OomKill): string[] {
  const limit = k.limitCgroup ? `${k.limitCgroup}${k.limitKb === undefined ? '' : ` at ${size(k.limitKb)}, using ${size(k.usageKb ?? 0)}`}` : k.global ? 'no cgroup: the whole VM was out of memory' : 'not printed by the kernel';
  const shown = k.tasks.slice(0, OOM_TASKS_SHOWN);
  const more = `${k.at} cell ${k.cell}:  `;
  return [
    `${k.at} cell ${k.cell}: the kernel killed ${k.process} (pid ${k.pid}${k.uid === undefined ? '' : `, uid ${k.uid}`}): anon-rss ${size(k.anonRssKb)}, total-vm ${size(k.totalVmKb)}`,
    `${more} limit hit: ${limit}`,
    ...(k.taskCgroup && k.taskCgroup !== k.limitCgroup ? [`${more} its cgroup: ${k.taskCgroup}`] : []),
    ...shown.map((t) => `${more} task ${t.name} (pid ${t.pid}): rss ${mb(t.rssKb)}, total-vm ${mb(t.totalVmKb)}`),
    ...(k.tasks.length > shown.length ? [`${more} and ${k.tasks.length - shown.length} smaller`] : []),
  ];
}

export const unattributedNote = (n: number) => `${n} more kill(s) printed without a cgroup (the kernel limits how often it prints the details): whose they are is unknown, so they are not shown`;
