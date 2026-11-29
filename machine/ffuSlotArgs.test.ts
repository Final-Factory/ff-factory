import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ffuSlotMain, installFfuSlotShim, parseSlotArgs, readSlotState, realFfuSlotDeps, USAGE, type FfuSlotDeps } from './ffuSlots.ts';

// w6977: `ffu-slot release --help` on BEAST was read as a plain `release` and gave back both of a worker's slots (w6868).
// --help and -h on every subcommand print the usage and change nothing; a flag a subcommand does not take changes nothing.
// Every leg runs on a scratch slots.json in a temp folder, never a machine's own.

const ME = 'aaaa1111';
const SUBCOMMANDS = ['take', 'where', 'release', 'list', 'sweep'];
const HELP = ['--help', '-h'];
// A flag or word no subcommand takes, a value flag with no value, and a flag given twice.
const BAD: string[][] = [
  ['release', '--all'],
  ['release', '--force'],
  ['release', 'slot2'],
  ['release', '--branch'],
  ['release', '--slot', '--branch', 'feat'],
  ['release', '--slot', 'slot1', '--slot', 'slot2'],
  ['take', '--brnch', 'feat'],
  ['take', '--wait'],
  ['where', '--slot', 'slot1'],
  ['list', '--jsno'],
  ['list', '--json=1'],
  ['sweep', '--now'],
  ['relase'],
  [],
];

/** A scratch install root whose slots.json has two slots held by ME and one free; no checkouts, so release needs no git. */
function scratch(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6977-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify({ slots: [{ id: 'slot1', holder: ME, branch: 'a', takenAt: at }, { id: 'slot2', holder: ME, branch: 'b', takenAt: at }, { id: 'slot3', usedAt: at }] }));
  const facts = path.join(root, 'facts.json');
  fs.writeFileSync(facts, JSON.stringify({ at, connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: [ME], resumable: [], open: [], closed: [] }));
  return { root, file, facts, bytes: () => fs.readFileSync(file, 'utf8') };
}

function deps(root: string, facts: string) {
  const out: string[] = [];
  const said: string[] = [];
  const gitCalls: string[][] = [];
  const d: FfuSlotDeps = {
    ...realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: ME, FF_CLEANUP_FACTS: facts }),
    git: (args) => (gitCalls.push(args), { code: 1, out: '', err: 'no git in this test' }),
    write: (s) => void out.push(s),
    say: (s) => void said.push(s),
  };
  return { d, out, said, gitCalls };
}

test('w6977: the parser takes each subcommand\'s own flags, in both spellings, and refuses the rest', () => {
  assert.deepEqual(parseSlotArgs(['release', '--slot', 'slot2']), { cmd: 'release', opts: new Map([['--slot', 'slot2']]) });
  assert.deepEqual(parseSlotArgs(['take', '--branch=feat/x', '--wait', '9']), { cmd: 'take', opts: new Map([['--branch', 'feat/x'], ['--wait', '9']]) });
  assert.deepEqual(parseSlotArgs(['list', '--json']), { cmd: 'list', opts: new Map([['--json', true]]) });
  assert.deepEqual(parseSlotArgs(['release']), { cmd: 'release', opts: new Map() });
  for (const cmd of SUBCOMMANDS) for (const h of [...HELP, '-?']) assert.deepEqual(parseSlotArgs([cmd, h]), { help: true }, `${cmd} ${h}`);
  assert.deepEqual(parseSlotArgs(['help']), { help: true });
  assert.deepEqual(parseSlotArgs(['--help']), { help: true });
  assert.deepEqual(parseSlotArgs(['release', '--slot', '--help']), { help: true }, 'help wins wherever it stands');
  for (const argv of BAD) assert.ok('bad' in parseSlotArgs(argv), argv.join(' '));
  assert.match((parseSlotArgs(['release', 'slot2']) as { bad: string }).bad, /--slot slot2/);
});

test('w6977: --help and -h on every subcommand print the usage, exit 0, and change nothing', (t) => {
  const s = scratch(t);
  const before = s.bytes();
  for (const cmd of SUBCOMMANDS) {
    for (const h of HELP) {
      for (const argv of [[cmd, h], [cmd, '--branch', 'feat', h]]) {
        if (cmd === 'list' || cmd === 'sweep') argv.splice(1, argv.length - 2);
        const { d, out, said, gitCalls } = deps(s.root, s.facts);
        assert.equal(ffuSlotMain(argv, d), 0, argv.join(' '));
        assert.equal(said.join(''), USAGE, `${argv.join(' ')}: the usage, on stderr`);
        assert.deepEqual(out, [], `${argv.join(' ')}: nothing on stdout for eval to run`);
        assert.deepEqual(gitCalls, [], `${argv.join(' ')}: no git`);
        assert.equal(s.bytes(), before, `${argv.join(' ')}: slots.json unchanged`);
      }
    }
  }
  assert.deepEqual(readSlotState(s.root).slots.filter((x) => x.holder === ME).map((x) => x.id), ['slot1', 'slot2']);
});

test('w6977: a flag a subcommand does not take exits 2 and changes nothing', (t) => {
  const s = scratch(t);
  const before = s.bytes();
  for (const argv of BAD) {
    const { d, out, said, gitCalls } = deps(s.root, s.facts);
    assert.equal(ffuSlotMain(argv, d), 2, argv.join(' '));
    assert.match(said.join(''), /nothing was changed\nusage: ffu-slot/, argv.join(' '));
    assert.deepEqual(out, []);
    assert.deepEqual(gitCalls, []);
    assert.equal(s.bytes(), before, `${argv.join(' ')}: slots.json unchanged`);
  }
});

test('w6977: release --slot gives back that slot only; a plain release gives back every one and says so', (t) => {
  const s = scratch(t);
  const one = deps(s.root, s.facts);
  assert.equal(ffuSlotMain(['release', '--slot', 'slot2'], one.d), 0);
  assert.match(one.said.join(''), /^ffu-slot: released slot2; its target stays warm/);
  assert.deepEqual(readSlotState(s.root).slots.filter((x) => x.holder === ME).map((x) => x.id), ['slot1']);
  // Both held again: a plain release names both and that it took every one (the docs' plain release, w5885).
  fs.writeFileSync(s.file, JSON.stringify({ slots: [{ id: 'slot1', holder: ME, branch: 'a' }, { id: 'slot2', holder: ME, branch: 'b' }] }));
  const all = deps(s.root, s.facts);
  assert.equal(ffuSlotMain(['release'], all.d), 0);
  assert.match(all.said.join(''), /^ffu-slot: released slot1, slot2 \(every slot you held; --slot <id> gives back one\)/);
  assert.deepEqual(readSlotState(s.root).slots.filter((x) => x.holder), []);
});

/** The shells a worker runs the shim from on this OS: sh everywhere it is found, and cmd.exe (the .cmd shim) on Windows. */
function shells(bin: string): { name: string; run: (args: string[], env: NodeJS.ProcessEnv) => { status: number | null; stderr: string } }[] {
  const sh = path.join(bin, 'ffu-slot');
  const list = [];
  if (spawnSync('sh', ['-c', 'exit 0'], { windowsHide: true }).status === 0) {
    list.push({ name: 'sh', run: (args: string[], env: NodeJS.ProcessEnv) => spawnSync('sh', [sh.split(path.sep).join('/'), ...args], { env, encoding: 'utf8', windowsHide: true }) });
  }
  if (process.platform === 'win32') {
    // cmd.exe /s /c "..." as PowerShell and a .cmd's caller start it: %* passes every word through.
    list.push({ name: 'cmd', run: (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${[`${sh}.cmd`, ...args].map((a) => `"${a}"`).join(' ')}"`], { env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }) });
  }
  return list;
}

test('w6977: through the installed shim on this OS, release --help and an unknown flag change nothing; release --slot does', (t) => {
  const s = scratch(t);
  const bin = path.join(s.root, 'shims');
  installFfuSlotShim(bin, s.facts, 4);
  const list = shells(bin);
  assert.ok(list.length, 'a shell to run the shim from');
  if (process.platform === 'win32') assert.ok(list.some((x) => x.name === 'cmd'));
  else assert.ok(list.some((x) => x.name === 'sh'));
  const env = { ...process.env, FF_WORKER_ROOT: s.root, FF_SESSION_ID: ME };
  for (const sh of list) {
    fs.writeFileSync(s.file, JSON.stringify({ slots: [{ id: 'slot1', holder: ME, branch: 'a' }, { id: 'slot2', holder: ME, branch: 'b' }] }));
    const before = s.bytes();
    for (const h of HELP) {
      const r = sh.run(['release', h], env);
      assert.equal(r.status, 0, `${sh.name}: release ${h}: ${r.stderr}`);
      assert.match(r.stderr, /^usage: ffu-slot take/, `${sh.name}: release ${h}`);
      assert.equal(s.bytes(), before, `${sh.name}: release ${h} changed slots.json`);
    }
    // No FF_WORKER_ROOT, no facts: help still answers, as it reads no state.
    const bare = sh.run(['take', '--help'], { ...process.env, FF_WORKER_ROOT: '', FF_CLEANUP_FACTS: '', FF_SESSION_ID: '' });
    assert.equal(bare.status, 0, `${sh.name}: take --help with no root: ${bare.stderr}`);
    const bad = sh.run(['release', '--all'], env);
    assert.equal(bad.status, 2, `${sh.name}: release --all: ${bad.stderr}`);
    assert.match(bad.stderr, /release takes no --all; nothing was changed/);
    assert.equal(s.bytes(), before, `${sh.name}: release --all changed slots.json`);
    // The control: the same shim and state, asked properly, does give back slot2 alone.
    const one = sh.run(['release', '--slot', 'slot2'], env);
    assert.equal(one.status, 0, `${sh.name}: release --slot slot2: ${one.stderr}`);
    assert.deepEqual(readSlotState(s.root).slots.filter((x) => x.holder === ME).map((x) => x.id), ['slot1'], sh.name);
  }
});
