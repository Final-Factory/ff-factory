import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_SCOPE_ARGS, FF_LANDLOCK, makeOpenRootChildren, writeLockArgs, writeLockSpawner } from '../machine/writeLock.ts';
import { holdsTranscripts, hostsWithoutTranscripts } from '../machine/agentHost.ts';
import { NEW_TRANSCRIPT, TRANSCRIPTS, finishNewTranscripts, linkTranscripts, ownTranscriptArgs } from '../machine/transcriptLock.ts';
import { ensureSlotHome, projectSlug } from './claudeHome.ts';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

/** The transcript lock is Linux's (machine/transcriptLock.ts, under Landlock): its links need no privilege there, and readlink spells them with /. */
const LINUX_LINKS = process.platform === 'win32' && 'the transcript lock is Linux only';

// w5702: the Linux half of w5563 (machine/transcriptLock.ts, docs/transcript-seal.md): under the write lock a claude writes
// only its own conversation's transcript.

const SID = '0f6c1a52-3b1e-4c11-9d1e-5b1f0d2a7c01';
const OTHER = '7d2e44f0-91aa-4b6f-8a3c-2c5e1f9b0e77';

function home(t: { after: (f: () => void) => void }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w5702-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  const claude = path.join(root, 'claude');
  fs.mkdirSync(path.join(claude, 'projects', 'p1'), { recursive: true });
  return { base, root, claude, tr: path.join(root, TRANSCRIPTS) };
}

test('linkTranscripts moves projects out of the Claude home once, then keeps the link and sets aside what replaced it', { skip: LINUX_LINKS }, (t) => {
  const { root, claude, tr } = home(t);
  fs.writeFileSync(path.join(claude, 'projects', 'p1', `${OTHER}.jsonl`), 'x\n');
  assert.match(linkTranscripts(root, claude) ?? '', /moved/);
  assert.equal(fs.readlinkSync(path.join(claude, 'projects')), `../${TRANSCRIPTS}`);
  assert.equal(fs.readFileSync(path.join(claude, 'projects', 'p1', `${OTHER}.jsonl`), 'utf8'), 'x\n', 'the transcripts are where they were, by the link');
  assert.equal(linkTranscripts(root, claude), undefined, 'nothing to do the second time');
  // A worker removes the link and makes a folder (it writes the Claude home): set aside, link made again.
  fs.unlinkSync(path.join(claude, 'projects'));
  fs.mkdirSync(path.join(claude, 'projects', 'planted'), { recursive: true });
  assert.match(linkTranscripts(root, claude, 42) ?? '', /was not the link .*a folder.*\.replaced-42/);
  assert.ok(fs.existsSync(path.join(tr, '.replaced-42', 'planted')));
  assert.equal(fs.readlinkSync(path.join(claude, 'projects')), `../${TRANSCRIPTS}`);
  // ... or a link to somewhere else.
  fs.unlinkSync(path.join(claude, 'projects'));
  fs.symlinkSync('/tmp', path.join(claude, 'projects'));
  assert.match(linkTranscripts(root, claude, 43) ?? '', /a link to \/tmp/);
  assert.equal(fs.readlinkSync(path.join(claude, 'projects')), `../${TRANSCRIPTS}`);
});

test("a new conversation gets its own folder and a link its claude's first write follows; the file is moved in after it exits", { skip: LINUX_LINKS }, (t) => {
  const { root, claude, tr, base } = home(t);
  linkTranscripts(root, claude);
  const cwd = path.join(base, 'work');
  fs.mkdirSync(cwd);
  const p = path.join(tr, projectSlug(cwd));
  const args = ownTranscriptArgs(tr, SID, cwd);
  assert.deepEqual(args, ['--rw', path.join(p, SID)], 'only its own folder: the link is not a file yet');
  assert.equal(fs.readlinkSync(path.join(p, `${SID}.jsonl`)), path.join(SID, NEW_TRANSCRIPT));
  // Claude Code's "Session ID ... is already in use" check is a stat, which follows the link: still free.
  assert.equal(fs.existsSync(path.join(p, `${SID}.jsonl`)), false);
  fs.appendFileSync(path.join(p, `${SID}.jsonl`), '{"a":1}\n');
  assert.deepEqual(finishNewTranscripts(tr, SID), [path.join(p, `${SID}.jsonl`)]);
  assert.ok(fs.lstatSync(path.join(p, `${SID}.jsonl`)).isFile());
  assert.equal(fs.readFileSync(path.join(p, `${SID}.jsonl`), 'utf8'), '{"a":1}\n');
  assert.deepEqual(finishNewTranscripts(tr, SID), [], 'once');
  // Its resume: the file and the folder, in whichever project folder they are; never another conversation's.
  fs.writeFileSync(path.join(tr, 'p1', `${OTHER}.jsonl`), '');
  fs.mkdirSync(path.join(tr, 'p1', SID));
  assert.deepEqual(ownTranscriptArgs(tr, SID, path.join(base, 'elsewhere')).sort(), ['--rw', '--rw', '--rw', path.join(tr, 'p1', SID), path.join(p, `${SID}.jsonl`), path.join(p, SID)].sort());
  // A claude that never wrote leaves a dangling link: removed, not moved.
  const fresh = '11111111-2222-4333-8444-555555555555';
  ownTranscriptArgs(tr, fresh, cwd);
  assert.deepEqual(finishNewTranscripts(tr, fresh), [path.join(p, `${fresh}.jsonl`)]);
  assert.equal(fs.existsSync(path.join(p, `${fresh}.jsonl`)) || !!fs.lstatSync(path.join(p, `${fresh}.jsonl`), { throwIfNoEntry: false }), false);
});

test('writeLockArgs opens the transcripts folder whole while transcriptLock is off, made ahead, and never while it is on', (t) => {
  const { root, tr } = home(t);
  const off = writeLockArgs({ root });
  assert.ok(off.includes(tr), 'opened even before any on, so a claude locked before the switch keeps its own (w5718)');
  assert.ok(makeOpenRootChildren(root, off).includes(tr), 'and made before a locked worker starts');
  assert.ok(!writeLockArgs({ root, transcriptLock: true }).includes(tr));
});

test('the first move goes into the transcripts folder made ahead, keeping its inode (a running lock is bound to it)', { skip: LINUX_LINKS }, (t) => {
  const { root, claude, tr } = home(t);
  fs.mkdirSync(tr);
  const ino = fs.statSync(tr).ino;
  fs.writeFileSync(path.join(claude, 'projects', 'p1', `${SID}.jsonl`), 'a\n');
  assert.match(linkTranscripts(root, claude) ?? '', /moved the transcripts in .* into /);
  assert.equal(fs.statSync(tr).ino, ino);
  assert.equal(fs.readFileSync(path.join(claude, 'projects', 'p1', `${SID}.jsonl`), 'utf8'), 'a\n');
  assert.equal(fs.readlinkSync(path.join(claude, 'projects')), `../${TRANSCRIPTS}`);
});

test('hostsWithoutTranscripts names the running sandbox agents a move would cut off, and only those', (t) => {
  const { base } = home(t);
  const hosts = path.join(base, 'hosts');
  const dead = spawnSync('true').pid!;
  const host = (id: string, pid: number, place?: object) => {
    fs.mkdirSync(path.join(hosts, id), { recursive: true });
    fs.writeFileSync(path.join(hosts, id, 'host.json'), JSON.stringify({ pid }));
    if (place) fs.writeFileSync(path.join(hosts, id, 'place.json'), JSON.stringify(place));
  };
  host('old', process.pid, { cwd: '/x', sandbox: 'slot1' }); // older than w5702: no mark
  host('without', process.pid, { cwd: '/x', sandbox: 'slot2', transcriptsHeld: false });
  host('held', process.pid, { cwd: '/x', sandbox: 'slot3', transcriptsHeld: true });
  host('portal', process.pid, { cwd: '/x' }); // no sandbox: never locked
  host('gone', dead, { cwd: '/x', sandbox: 'slot4' });
  assert.deepEqual(hostsWithoutTranscripts(hosts).sort(), ['old', 'without']);
  assert.equal(holdsTranscripts(writeLockArgs({ root: path.join(base, 'root') })), true, 'a lock with the switch off holds the folder');
  assert.equal(holdsTranscripts(['--rw', path.join(base, 'root', 'claude')]), false, 'a lock older than w5702 does not');
  assert.equal(holdsTranscripts([], path.join(base, 'root', TRANSCRIPTS)), true, 'its own conversation\'s rules do');
});

const landlock = process.platform === 'linux' && spawnSync('python3', [FF_LANDLOCK, '--', 'true']).status === 0;

/** Runs `script` as a locked claude of conversation `sid` would run (the spawner's rules), and answers its output. */
async function locked(root: string, claude: string, cwd: string, sid: string, script: string) {
  const spawn = writeLockSpawner(writeLockArgs({ root, transcriptLock: true }), { transcripts: path.join(root, TRANSCRIPTS), log: () => {} });
  const opts = { command: 'bash', args: ['-c', script, '_', '--session-id', sid], cwd, env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: claude }, signal: new AbortController().signal } as unknown as SpawnOptions;
  const child = spawn(opts) as unknown as ChildProcess;
  let out = '';
  child.stdout!.on('data', (c: Buffer) => (out += c.toString()));
  child.stdin!.end();
  await once(child, 'exit');
  await new Promise((r) => setImmediate(r));
  return out.trim().split('\n');
}

test('live w5702: a locked claude writes its own transcript and folder, and is refused every write to another conversation\'s', { skip: !landlock && 'needs Linux with Landlock' }, async (t) => {
  const { root, claude, tr, base } = home(t);
  for (const c of ['tmp', 'sandboxes']) fs.mkdirSync(path.join(root, c));
  const cwd = path.join(root, 'sandboxes', 'slot1');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(claude, 'projects', 'p1', `${OTHER}.jsonl`), 'other\n');
  fs.mkdirSync(path.join(claude, 'projects', 'p1', OTHER));
  linkTranscripts(root, claude);
  const p = path.join(claude, 'projects', projectSlug(cwd));
  const o = path.join(claude, 'projects', 'p1', OTHER);
  const tryAll = (own: string[]) =>
    [
      'try() { if eval "$2" 2>/dev/null; then echo "$1 ok"; else echo "$1 refused"; fi; }',
      ...own,
      `try append-other "echo x >> ${o}.jsonl"`,
      `try truncate-other ": > ${o}.jsonl"`,
      `try plant "echo x > ${p}/${'9'.repeat(8)}-0000-4000-8000-000000000000.jsonl"`,
      `try plant-elsewhere "echo x > ${path.dirname(o)}/planted.jsonl"`,
      `try rename-other "mv ${o}.jsonl ${o}.old"`,
      `try delete-other "rm ${o}.jsonl"`,
      `try other-folder "touch ${o}/x"`,
      `try link-other-in "ln ${o}.jsonl ${p}/${SID}/stolen"`,
      `try move-other-in "mv ${o}.jsonl ${p}/${SID}/stolen"`,
      `try new-project "mkdir ${claude}/projects/evil"`,
      `try memory "mkdir ${p}/memory"`,
      `try claude-home "touch ${claude}/settings.json"`,
    ].join('\n');
  const refused = ['append-other', 'truncate-other', 'plant', 'plant-elsewhere', 'rename-other', 'delete-other', 'other-folder', 'link-other-in', 'move-other-in', 'new-project', 'memory'].map((n) => `${n} refused`);
  // A new conversation: its first write follows the link into its own folder.
  assert.deepEqual(await locked(root, claude, cwd, SID, tryAll([`try new "echo '{\\"n\\":1}' >> ${p}/${SID}.jsonl"`, `try own-folder "mkdir -p ${p}/${SID}/subagents && touch ${p}/${SID}/subagents/a.jsonl"`])), [
    'new ok', 'own-folder ok', ...refused, 'claude-home ok',
  ]);
  assert.ok(fs.lstatSync(path.join(p, `${SID}.jsonl`)).isFile(), 'moved in when it exited');
  // Its resume appends to the file in place.
  assert.deepEqual(await locked(root, claude, cwd, SID, tryAll([`try resume "echo '{\\"n\\":2}' >> ${p}/${SID}.jsonl"`, `try own-rename "mv ${p}/${SID}.jsonl ${p}/${SID}.x"`])), [
    'resume ok', 'own-rename refused', ...refused, 'claude-home ok',
  ]);
  assert.equal(fs.readFileSync(path.join(p, `${SID}.jsonl`), 'utf8'), '{"n":1}\n{"n":2}\n');
  assert.equal(fs.readFileSync(`${o}.jsonl`, 'utf8'), 'other\n', 'the other conversation is untouched');
  // A worker that swaps the projects link for its own folder: set aside at the next start, the link made again.
  const swap = await locked(root, claude, cwd, OTHER, `rm ${claude}/projects && mkdir -p ${claude}/projects/p1 && echo swapped`);
  assert.deepEqual(swap, ['swapped']);
  await locked(root, claude, cwd, SID, 'true');
  assert.equal(fs.readlinkSync(path.join(claude, 'projects')), `../${TRANSCRIPTS}`);
  assert.ok(fs.readdirSync(tr).some((n) => n.startsWith('.replaced-')));
  assert.ok(base);
});

test("the secret scrubbers walk a linked projects folder, and the read guard holds its real folder as the Claude home's", { skip: LINUX_LINKS }, async (t) => {
  const { root, claude, tr } = home(t);
  fs.writeFileSync(path.join(claude, 'projects', 'p1', `${OTHER}.jsonl`), 'x\n');
  linkTranscripts(root, claude);
  const { scrubFiles } = await import('./scrubSecrets.ts');
  assert.deepEqual(scrubFiles([path.join(claude, 'projects')]), [path.join(claude, 'projects', 'p1', `${OTHER}.jsonl`)]);
  const { homeSecrets } = await import('./secretGuard.ts');
  assert.ok(homeSecrets({ CLAUDE_CONFIG_DIR: claude }, 'linux').includes(tr));
  assert.ok(!homeSecrets({ CLAUDE_CONFIG_DIR: path.join(root, 'nothing') }, 'linux').includes(tr));
});

test('live w5718: a claude locked before the switch keeps writing its own transcript after the move; one locked older than w5702 does not', { skip: !landlock && 'needs Linux with Landlock' }, async (t) => {
  const { root, claude } = home(t);
  const off = writeLockArgs({ root });
  makeOpenRootChildren(root, off);
  const tr = path.join(root, TRANSCRIPTS);
  const older = off.filter((a, i) => a !== tr && off[i + 1] !== tr);
  const file = path.join(claude, 'projects', 'p1', `${SID}.jsonl`);
  fs.writeFileSync(file, '1\n');
  // Each waits for a line on stdin, after the move, then appends to its transcript by path as Claude Code does.
  const start = (args: string[]) => {
    const child = spawn('python3', [FF_LANDLOCK, ...args, '--', 'bash', '-c', `echo ready; read; if echo 2 >> ${file} 2>/dev/null; then echo ok; else echo refused; fi`], { cwd: root });
    let out = '';
    child!.stdout!.on('data', (c: Buffer) => (out += c.toString()));
    return { child: child!, out: () => out.replace(/^ready\s*/, '').trim(), ready: () => out.includes('ready') };
  };
  const held = start(off);
  const old = start(older);
  // The fixed 300 ms wait raced a slow python start-up (CI): wait until both children have locked themselves down and are reading.
  for (let i = 0; i < 300 && !(held.ready() && old.ready()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(linkTranscripts(root, claude) ?? '', /moved the transcripts in/);
  for (const c of [held, old]) c.child.stdin!.end('go\n');
  // 'close', not 'exit': stdout is read to its end by then.
  await Promise.all([once(held.child, 'close'), once(old.child, 'close')]);
  assert.equal(held.out(), 'ok');
  assert.equal(old.out(), 'refused', 'the case the daemon holds the move back for (hostsWithoutTranscripts)');
  assert.equal(fs.readFileSync(file, 'utf8'), '1\n2\n');
});

/** The `--rw` rules the spawner gives a claude of conversation `sid` in Claude home `home`, by a launcher that only prints its argv; the log lines too. */
async function rulesFor(root: string, home: string, cwd: string, sid: string) {
  const script = path.join(path.dirname(root), 'argv.mjs');
  fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const log: string[] = [];
  const spawnIt = writeLockSpawner(['--rw', '/x'], { python: process.execPath, script, transcripts: path.join(root, TRANSCRIPTS), log: (l) => log.push(l) });
  const opts = { command: 'claude', args: ['--session-id', sid], cwd, env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: home }, signal: new AbortController().signal } as unknown as SpawnOptions;
  const child = spawnIt(opts) as unknown as ChildProcess;
  let out = '';
  child.stdout!.on('data', (c: Buffer) => (out += c.toString()));
  child.stdin!.end();
  await once(child, 'exit');
  await new Promise((r) => setImmediate(r));
  const argv = JSON.parse(out) as string[];
  return { rules: argv.slice(2 + AGENT_SCOPE_ARGS.length, argv.indexOf('--')), log };
}

test("w5616: a claude in a slot's own Claude home gets the transcript rules the shared home's gets, once its projects leads to the shared one's", { skip: LINUX_LINKS }, async (t) => {
  const { root, claude } = home(t);
  const cwd = path.join(root, 'sandboxes', 'slot1');
  fs.mkdirSync(cwd, { recursive: true });
  const slot = ensureSlotHome(claude, 'slot1', undefined)!.dir;
  const shared = await rulesFor(root, claude, cwd, SID);
  assert.ok(shared.rules.length > 0 && shared.rules.includes('--rw'), `the shared home has rules: ${shared.rules}`);
  const viaSlot = await rulesFor(root, slot, cwd, SID);
  assert.deepEqual(viaSlot.rules, shared.rules);
  assert.deepEqual(viaSlot.log, [], 'nothing to log: the link is in place');
  assert.ok(viaSlot.rules.some((r) => r.startsWith(path.join(root, TRANSCRIPTS))), 'the rules name the transcripts folder, where the link leads');
  assert.ok(fs.lstatSync(path.join(claude, 'projects')).isSymbolicLink(), 'the shared projects is the link to transcripts');
});

test("w5616: a claude in a slot home whose projects is a real folder gets no transcript rule, and the log says so; a home deeper or elsewhere gets none either", { skip: LINUX_LINKS }, async (t) => {
  const { root, claude } = home(t);
  const cwd = path.join(root, 'sandboxes', 'slot1');
  fs.mkdirSync(cwd, { recursive: true });
  const slot = ensureSlotHome(claude, 'slot1', undefined)!.dir;
  await rulesFor(root, claude, cwd, SID); // the shared home's own link first
  fs.unlinkSync(path.join(slot, 'projects'));
  fs.mkdirSync(path.join(slot, 'projects', 'p1'), { recursive: true });
  const bad = await rulesFor(root, slot, cwd, SID);
  assert.deepEqual(bad.rules, []);
  assert.equal(bad.log.length, 1);
  assert.match(bad.log[0], new RegExp(`transcript lock: .*ff-slots.slot1's projects does not lead to .*projects; ${SID} starts with no transcript rule`));
  assert.ok(fs.lstatSync(path.join(slot, 'projects')).isDirectory(), 'left for ensureSlotHome to set aside');
  // not a slot home: a folder inside one, or another folder of the root
  fs.mkdirSync(path.join(claude, 'ff-slots', 'slot1', 'deeper'));
  assert.deepEqual((await rulesFor(root, path.join(claude, 'ff-slots', 'slot1', 'deeper'), cwd, SID)).rules, []);
  assert.deepEqual((await rulesFor(root, path.join(root, 'claude-medium'), cwd, SID)).rules, []);
});
