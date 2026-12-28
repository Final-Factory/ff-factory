// w11757: m3 (no-players hold ON) refused worker 45cc58f1 `/Users/.../tools-medium/shims/ff-leftovers list` on 2026-12-28 as "a
// game player launch (`finalfactory.exe`) (via leftovers.ts) (via ff-leftovers)": a path in a comment of machine/leftovers.ts. The
// commands every worker is told to run are judged here as each OS writes them, against the shims the daemon writes and the
// programs they start as they are in this repository, so a word added there later cannot bring the refusal back unseen.
// Nothing is started: the guard is only asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installFfuSlotShim } from '../machine/ffuSlots.ts';
import { installLeftoversShim } from '../machine/leftovers.ts';
import { installPrShim } from '../machine/prFlow.ts';
import { writeShims } from '../machine/unitySlots.ts';
import { OPENED_PLAYERS, STARTED_PLAYERS } from './noPlayersTestKit.ts';
import { tmpDir } from './testTmp.ts';
import { checkWorkBarsLaunch } from './workBarsGuard.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const readRepo = (rel: string) => {
  const p = path.join(ROOT, rel);
  return fs.statSync(p, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(p, 'utf8') : undefined;
};

/** A computer of one OS: its repository at `app`, its shims at `shims`, both read from this one's. */
function computer(platform: NodeJS.Platform, root: string) {
  const app = `${root}/daemon/app`;
  const shims = `${root}/tools-medium/shims`;
  const node = `${root}/tools/node/${platform === 'win32' ? 'node.exe' : 'bin/node'}`;
  const bin = tmpDir('w11757-');
  installLeftoversShim(bin, node, [], `${app}/machine/leftovers.ts`, `${root}/facts.json`);
  installFfuSlotShim(bin, `${root}/facts.json`, 3, node, [], `${app}/machine/ffuSlots.ts`);
  installPrShim(bin, node, [], `${app}/machine/prFlow.ts`);
  writeShims(bin, node, [], `${app}/machine/unitySlots.ts`);
  const read: string[] = [];
  const cache = new Map<string, string | undefined>();
  const readFile = (p: string) => {
    const file = p.replace(/\\/g, '/');
    if (!cache.has(file)) {
      const shim = file.startsWith(`${shims}/`) ? path.join(bin, file.slice(shims.length + 1)) : undefined;
      cache.set(file, shim ? (fs.existsSync(shim) ? fs.readFileSync(shim, 'utf8') : undefined) : file.startsWith(`${app}/`) ? readRepo(file.slice(app.length + 1)) : undefined);
    }
    const text = cache.get(file);
    if (text !== undefined) read.push(path.posix.basename(file));
    return text;
  };
  const judge = (cmd: string, extra: Record<string, string> = {}) =>
    checkWorkBarsLaunch(cmd, { cwd: app, platform, env: { TMPDIR: `${root}/tmp/a` }, workBars: () => ({ noPlayers: "Ben's hold" }), readFile: (p) => extra[path.posix.basename(p.replace(/\\/g, '/'))] ?? readFile(p) });
  return { platform, shims, read, judge };
}
const MAC = computer('darwin', '/Users/benryding/ffw');
const COMPUTERS = [MAC, computer('linux', '/home/u/ffw'), computer('win32', 'F:/ffw')];

/** A tool's calls: by name, by its shim's path, and on Windows through its .cmd in PowerShell and cmd. */
const calls = (c: (typeof COMPUTERS)[number], tool: string, args: string) => {
  const win = `${c.shims}/${tool}.cmd`.replace(/\//g, '\\');
  return [`${tool} ${args}`, `${c.shims}/${tool} ${args}`, `"${c.shims}/${tool}" ${args} 2>&1 | tail -5`, ...(c.platform === 'win32' ? [`${tool}.cmd ${args}`, `& "${win}" ${args}`, `cmd /c ${win} ${args}`] : [])];
};

test('w11757: the refused command, as the worker ran it on m3', () => {
  MAC.read.length = 0;
  assert.equal(MAC.judge('/Users/benryding/ffw/tools-medium/shims/ff-leftovers list'), undefined);
  assert.ok(MAC.read.includes('leftovers.ts'), 'the guard read the program behind the shim');
});

const ALLOWED: [string, string[]][] = [
  ['ff-leftovers', ['list', 'end', 'end 123', 'launch open -a Safari']],
  ['ffu-slot', ['take --branch w1-x', 'release', 'list']],
  ['ff-pr', ['push --base main --title "Player launches" --body-file body.md', 'status', 'merge']],
  ['unity-slot', ['status', 'run --count 0 --bench exclusive -- cargo test']],
];
for (const c of COMPUTERS) {
  test(`w11757: ${c.platform}: the commands every worker runs are allowed under the no-players hold`, () => {
    for (const [tool, args] of ALLOWED) for (const a of args) for (const cmd of calls(c, tool, a)) assert.equal(c.judge(cmd), undefined, cmd);
    for (const cmd of [`eval "$(${c.shims}/ffu-slot take --branch w1-x)"`, 'npm run prepush', 'npm run prepush -- --no-fetch', 'node scripts/prepush.ts', 'node machine/leftovers.ts list']) assert.equal(c.judge(cmd), undefined, cmd);
  });

  test(`w11757: ${c.platform}: a player is refused, by itself and through a launcher every worker has`, () => {
    // The kit's `ff-leftovers launch ...` is a launcher already.
    for (const cmd of [...OPENED_PLAYERS, ...STARTED_PLAYERS]) assert.match(c.judge(cmd) ?? 'allowed', /noPlayers hold ON/, cmd);
    const players = ['open -a FinalFactory', 'open -b com.Never-Games.finalfactory', '/w/build/FinalFactory.app/Contents/MacOS/FinalFactory -batchmode', './FinalFactory.x86_64', 'C:/g/finalfactory.exe', './target/release/ffu', 'ffu --vsync off', 'cargo run -p ffu-client'];
    for (const p of players) {
      for (const cmd of [...calls(c, 'ff-leftovers', `launch ${p}`), ...calls(c, 'unity-slot', `run --count 0 -- ${p}`), `node machine/leftovers.ts launch ${p}`]) assert.match(c.judge(cmd) ?? 'allowed', /noPlayers hold ON/, cmd);
    }
  });

  test(`w11757: ${c.platform}: only a comment that fills its line is not read in Python and Node code`, () => {
    const judged = (name: string, text: string) => c.judge(`${name.endsWith('.py') ? 'python3' : 'node'} ${name}`, { [name]: text }) ?? 'allowed';
    const exe = 'V:/ffw/players/slot1-1/player/finalfactory.exe';
    const js = "import { spawn } from 'node:child_process';\n";
    for (const said of [`// see ${exe}\n`, `/** ${exe} */\n`, `/**\n * a\n *\n * ${exe}, a player\n */\n`]) {
      assert.equal(judged('a.ts', `${js}${said}spawn('git', ['status']);\n`), 'allowed', said);
      assert.match(judged('a.ts', `${js}${said}spawn('${exe}');\n`), /noPlayers hold ON/, said);
    }
    assert.equal(judged('a.py', `import subprocess\n# ${exe}\nsubprocess.run(["git", "status"])\n`), 'allowed');
    const launches: [string, string][] = [
      ['a.py', `import subprocess\n# run it\nsubprocess.run(["${exe}"])\n`],
      ['a.ts', `${js}/* run it */ spawn('${exe}');\n`],
      ['a.ts', `${js}/**\n * run it\n */ spawn('${exe}');\n`],
      ['a.ts', `${js}const s = \`\n/* \nspawn('${exe}');\n\`;\n`],
      ['a.ts', `${js}class A {\n  #exe = '${exe}';\n  run() { spawn(this.#exe); }\n}\n`],
      ['a.ts', `${js}spawn('sh', ['-c', \`\n//host/player/finalfactory.exe -batchmode\n\`]);\n`],
    ];
    for (const [name, text] of launches) assert.match(judged(name, text), /noPlayers hold ON/, text);
  });
}

test('w11757: a client is no tool because it is named like one', () => {
  for (const cmd of ['./ffu.cmd', './bin/ffu-w1.cmd', './bin/ffu-client.exe', './bin/ffu-slotted.exe']) assert.match(MAC.judge(cmd) ?? 'allowed', /noPlayers hold ON/, cmd);
});
