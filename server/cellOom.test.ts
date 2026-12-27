import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { cellOomKills, oomKillLines } from './cellOom.ts';

// The line forms are mm/oom_kill.c's and mm/memcontrol.c's of Linux 6.8; the values are made up.
const CELL = '/system.slice/system-fff\\x2dcell.slice/fff-cell@final-factory.service';
const at = (s: string, zone = '+00:00') => `2026-12-25T22:${s}${zone} fff kernel: `;
const dump = (p: string, limit: string | undefined, task: string, pid: number, uid = 990) => [
  `${p}node invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0`,
  `${p}CPU: 2 PID: ${pid} Comm: node Not tainted 6.8.0-90-generic`,
  `${p}memory: usage 1572864kB, limit 1572864kB, failcnt 210`,
  `${p}Tasks state (memory values in pages):`,
  `${p}[  pid  ]   uid  tgid total_vm      rss rss_anon rss_file rss_shmem pgtables_bytes swapents oom_score_adj name`,
  `${p}[    700]   990   700    20000     1024     1000       24         0   100000        0             0 git`,
  `${p}[    ${pid}]   ${uid}   ${pid}   600000   375000   370000     5000         0  9000000        0             0 node`,
  `${p}[    901]  1500   901    30000     2048     2000       48         0   100000        0             0 tailscaled`,
  `${p}oom-kill:constraint=${limit ? 'CONSTRAINT_MEMCG' : 'CONSTRAINT_NONE'},nodemask=(null),cpuset=x,mems_allowed=0,${limit ? `oom_memcg=${limit}` : 'global_oom'},task_memcg=${task},task=node,pid=${pid},uid=${uid}`,
];
const killed = (p: string, pid: number, name = 'node', head = 'Memory cgroup out of memory') =>
  `${p}${head}: Killed process ${pid} (${name}) total-vm:2400000kB, anon-rss:1480000kB, file-rss:20000kB, shmem-rss:0kB, UID:990 pgtables:9000kB oom_score_adj:0`;

test("w11542: a cell's kill gives time in UTC, process, sizes, the cgroup and the largest processes", () => {
  const p = at('45:07', '-07:00').replace('T22', 'T15');
  const { kills, unattributed } = cellOomKills([...dump(p, CELL, CELL, 812), killed(p, 812), `${p}oom_reaper: reaped process 812 (node), now anon-rss:0kB`], 'final-factory');
  assert.equal(unattributed, 0);
  assert.equal(kills.length, 1);
  const k = kills[0];
  assert.deepEqual([k.at, k.process, k.pid, k.anonRssKb, k.totalVmKb, k.limitCgroup, k.limitKb], ['2026-12-25T22:45:07Z', 'node', 812, 1480000, 2400000, CELL, 1572864]);
  assert.deepEqual(k.tasks.map((t) => [t.name, t.rssKb, t.totalVmKb]), [['node', 1500000, 2400000], ['tailscaled', 8192, 120000], ['git', 4096, 80000]]);
  const text = oomKillLines(k);
  assert.ok(text.every((l) => l.startsWith('2026-12-25T22:45:07Z cell final-factory:')), text.join('\n'));
  assert.ok(!text.join('\n').includes('CPU:'));
});

test('w11542: another service, another cell and other kernel lines are left out', () => {
  const p = at('46:00');
  const other = '/system.slice/fff-portal.service';
  const lines = [
    `${p}Drop: IN=eth0 SRC=203.0.113.9`,
    ...dump(p, other, other, 500),
    killed(p, 500),
    ...dump(p, CELL.replace('final-factory', 'legal'), CELL.replace('final-factory', 'legal'), 600),
    killed(p, 600),
  ];
  assert.deepEqual(cellOomKills(lines, 'final-factory'), { kills: [], unattributed: 0 });
  assert.deepEqual(cellOomKills(lines).kills.map((k) => k.cell), ['legal']);
  assert.deepEqual(cellOomKills(dump(p, CELL + 'x', '/fff-cell@final-factory.service.evil', 5).concat(killed(p, 5))).kills, []);
});

test("w11542: when the whole VM is out of memory, only the cell account's processes are listed", () => {
  const p = at('47:00');
  const { kills } = cellOomKills([...dump(p, undefined, CELL, 812), killed(p, 812, 'node', 'Out of memory')], 'final-factory');
  assert.equal(kills[0].limitCgroup, undefined);
  assert.deepEqual(kills[0].tasks.map((t) => t.name), ['node', 'git']);
  assert.match(oomKillLines(kills[0])[1], /the whole VM was out of memory/);
});

test('w11542: a kill whose details the kernel did not print is counted, never given to a cell', () => {
  const p = at('48:00');
  const { kills, unattributed } = cellOomKills([...dump(p, CELL, CELL, 812), killed(p, 812), killed(p, 813, 'secretive')], 'final-factory');
  assert.deepEqual(kills.map((k) => k.pid), [812]);
  assert.equal(unattributed, 1);
});

test('w11542: memory.oom.group: every process of the group is shown', () => {
  const p = at('49:00');
  const { kills } = cellOomKills([...dump(p, CELL, CELL, 812), killed(p, 812), `${p}Tasks in ${CELL} are going to be killed due to memory.oom.group set`, killed(p, 812), killed(p, 700, 'git')], 'final-factory');
  assert.deepEqual(kills.map((k) => [k.pid, k.process, k.limitCgroup]), [[812, 'node', CELL], [700, 'git', CELL]]);
  const legal = CELL.replace('final-factory', 'legal');
  const late = cellOomKills([...dump(p, CELL, CELL, 812), killed(p, 812), killed(p, 600), `${p}Tasks in ${legal} are going to be killed due to memory.oom.group set`, killed(p, 601, 'git')]);
  assert.deepEqual([late.kills.map((k) => [k.pid, k.cell]), late.unattributed], [[[812, 'final-factory'], [601, 'legal']], 1]);
});

test('w11542: the CLI prints the kills alone and refuses anything but one cell id', () => {
  const cli = path.join(import.meta.dirname, 'cellOomCli.ts');
  const p = at('50:00');
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { input: [`${p}usb 1-1: PLANTED`, ...dump(p, CELL, CELL, 812), killed(p, 812)].join('\n'), encoding: 'utf8' });
  const ok = run(['final-factory']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^1 kill\(s\) in cell final-factory's cgroup/);
  assert.match(ok.stdout, /killed node \(pid 812/);
  assert.ok(!ok.stdout.includes('PLANTED'));
  for (const bad of [[], ['../x'], ['a', 'b'], ['--help']]) assert.equal(run(bad).status, 2, bad.join(' '));
});
