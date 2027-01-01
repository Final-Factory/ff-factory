// w5630 (w5540 stage 2): macOS sandbox editors start under the workers' Seatbelt profile, warn-only first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { bridgeInfo } from './unityHang.ts';
import { existingEditorStatusDirs } from '../machine/editorHome.ts';
import { MacUnity, licensingClientRunning, macEditorFenceFor, macEditorStatusDir, macLicensingClientBin, warnOnlyProfile, type EditorFence, type Proc, type UnityDeps } from '../machine/unity.ts';
import { SANDBOX_EXEC, seatbeltProfile, type WorkerFence } from './workerFence.ts';

const ROOT = '/Users/u/ffw';
const REPO = `${ROOT}/sandboxes/slot2`;
const BIN = '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/MacOS/Unity';
const WORKER: WorkerFence = { kind: 'seatbelt', root: ROOT, home: '/Users/u', darwinTemp: '/private/var/folders/x/T', darwinCache: '/private/var/folders/x/C', open: ['sandboxes', 'tmp', 'home'] };

test('w5630: no editor fence while the workers\' Seatbelt fence is off', () => {
  assert.equal(macEditorFenceFor(undefined, 'enforce'), undefined);
});

test('w5630: the enforced editor profile is the workers\' with <root>/home writable; its home and bridge folder are set', () => {
  const f = macEditorFenceFor(WORKER, 'enforce')!;
  assert.equal(f.kind, 'seatbelt');
  assert.equal(f.warn, false);
  assert.equal(f.profile, seatbeltProfile({ ...WORKER, extraWritable: [`${ROOT}/home`] }));
  assert.match(f.profile, /\(deny file-write\*\)/);
  assert.match(f.profile, /\(subpath "\/Users\/u\/ffw\/home"\)/);
  assert.match(f.profile, /\(deny file-link file-write\*\n {2}\(subpath "\/Users\/u\/ffw\/daemon"\)\n {2}\(subpath "\/Users\/u\/ffw\/secrets"\)/, 'the daemon and secrets folders stay read-only');
  assert.deepEqual(f.env, { HOME: `${ROOT}/home`, CFFIXED_USER_HOME: `${ROOT}/home`, UNITY_MCP_STATUS_DIR: `${ROOT}/home/.unity-mcp` });
});

test('w5630: warn-only turns every deny into a reported allow and keeps the rest', () => {
  const enforced = macEditorFenceFor(WORKER, 'enforce')!.profile;
  const warn = macEditorFenceFor(WORKER, 'warn')!;
  assert.equal(warn.warn, true);
  assert.equal(warn.profile, warnOnlyProfile(enforced));
  assert.doesNotMatch(warn.profile, /\(deny /);
  assert.match(warn.profile, /\(allow file-write\* \(with report\)\)/);
  assert.match(warn.profile, /\(allow signal \(with report\)\)/);
  assert.equal(warn.profile.split('\n').length, enforced.split('\n').length, 'line for line');
  assert.equal(warnOnlyProfile('(deny file-write*\n  (subpath "/a"))'), '(allow file-write* (with report)\n  (subpath "/a"))');
  // w8297: every operation of a rule stays before the modifier
  assert.equal(warnOnlyProfile('(deny file-link file-write*\n  (subpath "/a"))\n(deny file-link)'), '(allow file-link file-write* (with report)\n  (subpath "/a"))\n(allow file-link (with report))');
});

test('w5630: both profiles compile under sandbox-exec (macOS only)', { skip: process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC) }, () => {
  for (const mode of ['enforce', 'warn'] as const) {
    const r = spawnSync(SANDBOX_EXEC, ['-p', macEditorFenceFor(WORKER, mode)!.profile, '/usr/bin/true'], { encoding: 'utf8' });
    // Inside a worker's own fence sandbox-exec compiles the profile, then cannot apply it (sandbox_apply EPERM): either is fine;
    // a syntax error says "unbound variable" or "syntax" before that.
    assert.ok(r.status === 0 || /sandbox_apply/.test(r.stderr), `${mode}: ${r.stderr}`);
  }
});

function fakeMac(fence: EditorFence | undefined, fenced: boolean, platform: 'darwin' | 'win32' = 'darwin') {
  const world = { procs: [] as Proc[], plain: [] as string[][], fenced: [] as { fence: EditorFence; bin: string; args: string[] }[], now: 0 };
  const launchAt = (bin: string, args: string[]) => {
    const pid = 7000 + world.procs.length;
    world.procs.push({ pid, ppid: 1, cmd: `${bin} ${args.join(' ')}` });
    return pid;
  };
  const deps: UnityDeps = {
    procs: async () => [...world.procs],
    kill: () => undefined,
    launch: (bin, args) => (world.plain.push([bin, ...args]), launchAt(bin, args)),
    ...(fenced ? { launchFenced: async (f: EditorFence, bin: string, args: string[]) => (world.fenced.push({ fence: f, bin, args }), launchAt(bin, args)) } : {}),
    exists: () => false,
    remove: () => undefined,
    sleep: async (ms) => void (world.now += ms),
    now: () => world.now,
  };
  return { world, u: new MacUnity(REPO, deps, () => BIN, platform, {}, { fence: () => fence }) };
}

test('w5630: a Mac sandbox editor starts through the fenced launch with its own binary and arguments, and says how', async () => {
  const enforce = macEditorFenceFor(WORKER, 'enforce')!;
  const a = fakeMac(enforce, true);
  const said = await a.u.start();
  assert.equal(a.world.plain.length, 0, 'never the unfenced launch');
  assert.equal(a.world.fenced[0].bin, BIN);
  assert.equal(a.world.fenced[0].fence, enforce);
  assert.deepEqual(a.world.fenced[0].args, ['-ffNoSteam', '-projectPath', REPO]);
  assert.match(said, /inside the workers' Seatbelt profile/);
  assert.deepEqual(a.u.fenced, { on: true });

  const w = fakeMac(macEditorFenceFor(WORKER, 'warn')!, true);
  assert.match(await w.u.start(), /warn-only/);
  assert.deepEqual(w.u.fenced, { on: true, warn: true });
});

test('w5630: no fenced launcher, no fence (editorFence false or the workers\' fence off), or a Seatbelt fence off a Mac: the editor starts as before', async () => {
  const enforce = macEditorFenceFor(WORKER, 'enforce')!;
  const noLauncher = fakeMac(enforce, false);
  assert.match(await noLauncher.u.start(), /unfenced \(no fenced launcher here\)/);
  assert.deepEqual(noLauncher.world.plain[0], [BIN, '-ffNoSteam', '-projectPath', REPO]);

  const off = fakeMac(undefined, true);
  const saidOff = await off.u.start();
  assert.equal(off.world.fenced.length, 0);
  assert.deepEqual(off.world.plain[0], [BIN, '-ffNoSteam', '-projectPath', REPO]);
  assert.doesNotMatch(saidOff, /fence|unfenced/);

  const win = fakeMac(enforce, true, 'win32');
  await win.u.start();
  assert.equal(win.world.fenced.length, 0, 'a Seatbelt fence is never used off a Mac');
});

test('w5630: the licensing client starts outside the fence before a fenced editor, and only then; its failure is said, not fatal', async () => {
  assert.equal(macLicensingClientBin(BIN), '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/Helpers/UnityLicensingClient.app/Contents/MacOS/Unity.Licensing.Client');
  const order: string[] = [];
  const a = fakeMac(macEditorFenceFor(WORKER, 'enforce')!, true);
  const fencedLaunch = a.u['d'].launchFenced!;
  a.u['d'].licensingClient = async (bin) => void order.push(`client ${bin}`);
  a.u['d'].launchFenced = async (...xs) => (order.push('editor'), fencedLaunch(...xs));
  await a.u.start();
  assert.deepEqual(order, [`client ${BIN}`, 'editor'], 'the client is up before the fenced editor looks for its channel');

  const b = fakeMac(macEditorFenceFor(WORKER, 'enforce')!, true);
  b.u['d'].licensingClient = async () => {
    throw new Error('spawn EACCES');
  };
  const said = await b.u.start();
  assert.equal(b.world.fenced.length, 1, 'the editor still starts');
  assert.match(said, /could not start Unity's licensing client: spawn EACCES/);

  let asked = 0;
  const off = fakeMac(undefined, true);
  off.u['d'].licensingClient = async () => void asked++;
  await off.u.start();
  assert.equal(asked, 0, 'an unfenced editor starts its own client, as before');
});

test('w5630 (w5712 review): after a daemon restart, a running fenced editor\'s bridge is read from <root>/home/.unity-mcp, from the daemon\'s start', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w5630restart-'));
  const root = path.join(tmp, 'ffw');
  const project = path.join(root, 'sandboxes', 'slot2');
  const realHome = path.join(tmp, 'realhome', '.unity-mcp');
  const fenced = macEditorStatusDir(root);
  assert.equal(fenced, macEditorFenceFor({ ...WORKER, root }, 'warn')!.env.UNITY_MCP_STATUS_DIR, 'the folder the daemon reads is the one the editor is given');
  fs.mkdirSync(realHome, { recursive: true });
  fs.mkdirSync(fenced, { recursive: true });
  // An unfenced start of days ago left its port file in the real ~/.unity-mcp; the fenced editor that runs now writes under the moved home.
  const old = path.join(realHome, 'unity-mcp-port-a.json');
  fs.writeFileSync(old, JSON.stringify({ project_path: project, unity_port: 6403 }));
  fs.utimesSync(old, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  fs.writeFileSync(path.join(fenced, 'unity-mcp-status-a.json'), JSON.stringify({ project_path: project, unity_port: 6402, reloading: false }));
  // A new daemon process that read only the real folder (the bug): the stale port.
  assert.equal(bridgeInfo(project, [realHome]).port, 6403);
  // The daemon's start (fenceSetup) adds the fenced folder before any editor starts: the live port.
  assert.equal(bridgeInfo(project, [realHome, fenced]).port, 6402);
  // w5616 (review of #1816, P1): a sandbox editor in its own home writes only <root>/home/editors/<sandbox>/.unity-mcp; the
  // start reads every one already there (existingEditorStatusDirs), so it is found before any editor starts.
  const own = path.join(root, 'home', 'editors', 'slot3', '.unity-mcp');
  const project3 = path.join(root, 'sandboxes', 'slot3');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'unity-mcp-status-b.json'), JSON.stringify({ project_path: project3, unity_port: 6404, reloading: false }));
  assert.equal(bridgeInfo(project3, [realHome, fenced]).port, undefined, 'the shared folders alone miss it (the bug)');
  assert.deepEqual(existingEditorStatusDirs(root), [own]);
  assert.equal(bridgeInfo(project3, [realHome, fenced, ...existingEditorStatusDirs(root)]).port, 6404);
  // fenceSetup adds it on macOS before its early return, so with every switch off (or a fence that failed) too.
  const src = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n'); // CRLF on a Windows checkout (w6475)
  const setup = src.slice(src.indexOf('private async fenceSetup()'), src.indexOf('private editorFence(sandbox?: string)'));
  const add = setup.indexOf("if (process.platform !== 'win32' && this.cfg.root) {\n        addMcpStatusDir(macEditorStatusDir(this.cfg.root));");
  // w5616 (review of #1816, P1): every sandbox's own editor home already there is read from the start as well.
  const slots = setup.indexOf('for (const dir of existingEditorStatusDirs(this.cfg.root)) addMcpStatusDir(dir);');
  assert.ok(slots > add, 'each slot\'s status folder is added with the shared one');
  assert.ok(add > 0 && add < setup.indexOf("if (this.fence.state.state !== 'setting_up') return;"), 'read from the daemon\'s start, before the gate can return');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('w5630 (w5712 review): only this install\'s licensing client counts as running', () => {
  const lc = '/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/Helpers/UnityLicensingClient.app/Contents/MacOS/Unity.Licensing.Client';
  assert.ok(licensingClientRunning(`/sbin/launchd\n${lc}\n`, lc));
  assert.ok(licensingClientRunning(`  ${lc} --namedPipe x\n`, lc));
  assert.ok(!licensingClientRunning(`${lc.replace('6000.3.19f1', '6000.0.1f1')}\n`, lc), 'another version\'s client');
  assert.ok(!licensingClientRunning(`/bin/bash -c echo ${lc}\n`, lc), 'a process naming the path in its arguments');
});
