import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { labelLow, lowTargets, NO_LABEL, type Exec } from '../machine/lowIntegrity.ts';
import { agentNodeExe, agentNodePathDir, agentsCannotRun, lowProbeCmd } from './agentNode.ts';
import { LOWRUN } from './lowRunTest.ts';

/**
 * w5717, for real on Windows (listed in .github/windows-tests.txt): the agents' node at `<root>\tools\node` keeps its
 * path (the firewall rule "Final Factory agent node" names it), and a Low worker can no longer take it away. Before,
 * `tools` was Low and its FILE_DELETE_CHILD let a Low process rename `tools\node` aside and plant its own node.exe,
 * which Medium agents, BEAST's instance portals and the elevated `worker.ts tools` then ran (measured on LothDesktop
 * from a Low worker: DELETE granted on V:\ffw\tools\node). Here real icacls labels an old-layout tree the way the
 * daemon's labelLow did, this node started with a worker's token (Low, no privileges, Administrators deny-only: LOWRUN)
 * shows the hole, labelLow with the tools children closes it, the same Low process still writes cargo and git, the
 * planted binary never runs, and a revert (labelLow without the children) gives back the old layout.
 *
 * It needs a process that may set a Medium label (a GitHub runner, a daemon); a Low worker cannot, and skips.
 */

const run = (cmd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120_000 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      const code = err ? (typeof c === 'number' ? c : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
const exec: Exec = (cmd, args) => run(cmd, args);
const label = async (p: string) => /Mandatory Label\\(\w+) Mandatory Level:([^\s]*)/i.exec((await run('icacls', [p])).stdout)?.slice(1, 3).join(' ') ?? 'none';
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** What the Low process tries, each on its own: prints one JSON object of action -> 'ok' or the error code. */
export const PROBE = `
const fs = require('node:fs');
const path = require('node:path');
const [root, ...acts] = process.argv.slice(2);
const t = path.join(root, 'tools');
const did = {};
const tr = (k, f) => { try { f(); did[k] = 'ok'; } catch (e) { did[k] = e.code || String(e.message); } };
for (const a of acts) {
  if (a === 'control') tr(a, () => fs.writeFileSync(path.join(root, 'medium', 'x.txt'), 'x'));
  if (a === 'rename-node') tr(a, () => { fs.renameSync(path.join(t, 'node'), path.join(t, 'node-taken')); fs.renameSync(path.join(t, 'node-taken'), path.join(t, 'node')); });
  for (const [k, d] of [['rename-low', path.join(t, 'low')], ['rename-tools', t]]) if (a === k) tr(a, () => { fs.renameSync(d, d + '-taken'); fs.renameSync(d + '-taken', d); });
  if (a === 'plant-node') tr(a, () => fs.copyFileSync(process.execPath, path.join(t, 'node', 'node.exe')));
  if (a === 'add-to-node') tr(a, () => fs.writeFileSync(path.join(t, 'node', 'planted.dll'), 'x'));
  if (a === 'new-tools-child') tr(a, () => fs.mkdirSync(path.join(t, 'planted')));
  if (a === 'cargo') tr(a, () => fs.writeFileSync(path.join(t, 'cargo', 'registry', 'g.txt'), 'x'));
  if (a === 'cargo-new') tr(a, () => fs.mkdirSync(path.join(t, 'cargo', 'git', 'db'), { recursive: true }));
  if (a === 'git') tr(a, () => fs.writeFileSync(path.join(t, 'git', 'bin', 'y.txt'), 'x'));
  const cp = require('node:child_process');
  const out = (f, args) => { try { return cp.execFileSync(f, args, { encoding: 'utf8', windowsHide: true }); } catch (e) { return String(e.stdout || '') + String(e.message); } };
  if (a === 'whoami') did.diag = (did.diag || '') + out(path.join(process.env.SystemRoot || process.env.windir, 'System32', 'whoami.exe'), ['/groups', '/priv']).split(/\\r?\\n/).filter((l) => /Mandatory Label|S-1-5-32-544|Se\\w+Privilege/.test(l)).map((l) => l.replace(/\\s+/g, ' ').trim()).join('\\n') + '\\n';
}
process.stdout.write(JSON.stringify(did));
`;

test('w5717: a Low worker can no longer rename or replace tools\\node, still writes the rest of tools, and a revert restores the old layout', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w5717-'));
  try {
    const tools = path.join(root, 'tools');
    // Can this process set a Medium label at all? A Low worker cannot (icacls: "may not be assigned as the label").
    fs.mkdirSync(path.join(root, 'medium'));
    const can = await run('icacls', [path.join(root, 'medium'), '/setintegritylevel', '(OI)(CI)medium']);
    if (can.code !== 0) {
      t.skip(`this process cannot set a Medium label: ${(can.stderr || can.stdout).trim().slice(-120)}`);
      return;
    }
    for (const d of ['cargo/registry', 'git/bin', 'node', 'low']) fs.mkdirSync(path.join(tools, d), { recursive: true });
    fs.writeFileSync(path.join(tools, 'cargo', 'registry', 'f.txt'), 'x');
    fs.copyFileSync(process.execPath, agentNodeExe(root));
    const realNode = sha(agentNodeExe(root));
    fs.mkdirSync(path.join(root, 'bin'));
    const probe = path.join(root, 'bin', 'probe.cjs');
    fs.writeFileSync(probe, PROBE);
    const launcher = path.join(root, 'bin', 'lowrun.ps1');
    fs.writeFileSync(launcher, LOWRUN);
    let n = 0;
    const lowTry = (...acts: string[]): Record<string, string> => {
      const cmd = path.join(root, 'bin', `cmd${++n}.txt`);
      const out = path.join(root, 'bin', `out${n}.txt`);
      fs.writeFileSync(cmd, [process.execPath, probe, root, ...acts].map((a) => `"${a}"`).join(' '));
      const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, cmd, out], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
      const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
      assert.equal(r.status, 0, `the probe ran with a worker's token: ${r.stderr}${r.stdout}${text}`);
      return JSON.parse(text);
    };

    // The old layout, as the daemon's labelLow left it before w5717: tools Low on its own, node Medium on its own.
    const children = [{ name: 'tools', dir: true }];
    const listTools = () => fs.readdirSync(tools, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() }));
    const said: string[] = [];
    const say = (l: string) => void said.push(l);
    assert.equal(await labelLow(lowTargets({ root, appDir: path.join(root, 'daemon'), children }), exec, say), true, said.join('\n'));
    assert.match(await label(tools), /^Low \(OI\)\(CI\)/);
    assert.match(await label(path.join(tools, 'node')), /^Medium/);
    // The probe is Low: it cannot write a Medium folder.
    assert.notEqual(lowTry('control').control, 'ok', 'the probe runs at Low');
    // The hole: inside a Low tools, the Low process renames the Medium node folder away (and back).
    assert.equal(lowTry('rename-node')['rename-node'], 'ok', 'before w5717 a Low worker could take tools\\node away');
    const old = lowTry('rename-low', 'rename-tools'); // w11809
    t.diagnostic(`w11809, old layout: rename-low ${old['rename-low']}, rename-tools ${old['rename-tools']}`);

    // w5717: labelLow with the tools children.
    said.length = 0;
    assert.equal(await labelLow(lowTargets({ root, appDir: path.join(root, 'daemon'), children, toolsChildren: listTools() }), exec, say), true, said.join('\n'));
    assert.match(await label(tools), /^Medium/, said.join('\n'));
    assert.match(await label(path.join(tools, 'cargo')), /^Low \(OI\)\(CI\)/, 'cargo Low on its own');
    assert.match(await label(path.join(tools, 'cargo', 'registry', 'f.txt')), /^Low \(I\)/, 'what is in cargo inherits Low from it');
    assert.match(await label(path.join(tools, 'git')), /^Low \(OI\)\(CI\)/);
    assert.match(await label(path.join(tools, 'node')), /^Medium/);
    const after = lowTry('rename-node', 'rename-low', 'rename-tools', 'plant-node', 'add-to-node', 'new-tools-child', 'cargo', 'cargo-new', 'git');
    // w5717 review: on the runner the rename went through (run 45635881985) though on LothDesktop a Low process is
    // refused DELETE on a Medium folder under a Medium parent (measured). Say what the Low token and each right were.
    const diag = lowTry('whoami').diag ?? '';
    t.diagnostic(diag);
    t.diagnostic(`labels: ${(await run('icacls', [tools])).stdout}\n${(await run('icacls', [path.join(tools, 'node')])).stdout}`);
    assert.notEqual(after['rename-node'], 'ok', `tools\\node cannot be renamed away\n${diag}`);
    // w11809: nor the daemon's own Low copies' folder, nor the folder above it.
    assert.match(await label(path.join(tools, 'low')), /^Medium/);
    assert.match(after['rename-low'], /^E(PERM|ACCES)$/, 'tools\\low cannot be renamed away');
    assert.match(after['rename-tools'], /^E(PERM|ACCES)$/, 'nor tools');
    t.diagnostic(`w11809: rename-low ${after['rename-low']}, rename-tools ${after['rename-tools']}`);
    assert.notEqual(after['plant-node'], 'ok', 'node.exe cannot be replaced');
    assert.notEqual(after['add-to-node'], 'ok', 'nothing can be added beside node.exe');
    assert.notEqual(after['new-tools-child'], 'ok', 'no new folder in tools');
    assert.deepEqual([after.cargo, after['cargo-new'], after.git], ['ok', 'ok', 'ok'], `workers still write cargo and git: ${JSON.stringify(after)}`);
    // The planted binary never runs: the node on the agents' PATH is the one put there.
    assert.equal(sha(agentNodeExe(root)), realNode);
    assert.ok(!fs.existsSync(path.join(tools, 'node', 'planted.dll')) && !fs.existsSync(path.join(tools, 'node-taken')));
    assert.equal(agentNodePathDir(root, 'win32'), path.join(tools, 'node'));
    const v = spawnSync(path.join(agentNodePathDir(root, 'win32')!, 'node.exe'), ['-p', 'process.version'], { encoding: 'utf8' });
    assert.equal(v.stdout.trim(), process.version);
    // A second start changes nothing.
    said.length = 0;
    assert.equal(await labelLow(lowTargets({ root, appDir: path.join(root, 'daemon'), children, toolsChildren: listTools() }), exec, say), true);
    assert.deepEqual(said, [], 'nothing labelled again');

    // A revert (a daemon from before w5717 passes no children): tools goes back to Low and nothing is lost.
    said.length = 0;
    assert.equal(await labelLow(lowTargets({ root, appDir: path.join(root, 'daemon'), children }), exec, say), true, said.join('\n'));
    assert.match(await label(tools), /^Low/);
    assert.match(await label(path.join(tools, 'node')), /^Medium/);
    const back = lowTry('cargo', 'git');
    assert.deepEqual([back.cargo, back.git], ['ok', 'ok']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** w6865: sets the SDDL label `$Sddl` on `$Path`, inherited by what is in it; icacls cannot set No-Read-Up. */
const SET_LABEL = `param([string]$Path, [string]$Sddl)
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class SetLabel {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, IntPtr size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool def);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint SetNamedSecurityInfoW(string path, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  public static uint Set(string path, string sddl) {
    IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return (uint)Marshal.GetLastWin32Error();
    bool p, d; IntPtr sacl; GetSecurityDescriptorSacl(sd, out p, out sacl, out d);
    return SetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
  }
}
"@
exit [SetLabel]::Set($Path, $Sddl)
`;

test("w6865: a node folder the daemon's walk left No-Read-Up on (BEAST's tools\\node, 2026-11-28) is found, labelled plain Medium again, and then runs with a worker's token", { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6865-'));
  try {
    const dir = path.join(root, 'tools', 'node');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
    const setter = path.join(root, 'setlabel.ps1');
    fs.writeFileSync(setter, SET_LABEL);
    // BEAST's tools\node after relabelInside: Medium, No-Write-Up and No-Read-Up, inherited by node.exe.
    const set = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', setter, dir, 'S:(ML;OICI;NWNR;;;ME)']);
    if (set.code !== 0) {
      t.skip(`this process cannot set a Medium label: ${set.code} ${(set.stderr || set.stdout).trim().slice(-120)}`);
      return;
    }
    assert.match((await run('icacls', [dir])).stdout, /Medium Mandatory Level:\(OI\)\(CI\)\(NW,NR\)/);
    // An elevated runner's copy carries its own explicit High label, which beats the folder's inherited one (run
    // 46200609695: it ran at Low); on BEAST the Medium daemon's node.exe inherited it. Take it off (NO_LABEL, w5749).
    const exe = path.join(dir, 'node.exe');
    const off = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', setter, exe, NO_LABEL]);
    assert.equal(off.code, 0, `node.exe's own label taken off: ${off.stderr}${off.stdout}`);
    assert.match((await run('icacls', [exe])).stdout, /Medium Mandatory Level:\(I\)\(NW,NR\)/, 'node.exe inherits the No-Read-Up');
    // Before: a worker's token cannot start it (BEAST: "CreateProcessAsUser failed: 5", measured from a Low sandbox).
    const launcher = path.join(root, 'lowrun.ps1');
    fs.writeFileSync(launcher, LOWRUN);
    fs.writeFileSync(path.join(root, 'cmd.txt'), lowProbeCmd(path.join(dir, 'node.exe')));
    spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, path.join(root, 'cmd.txt'), path.join(root, 'out.txt'), root], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
    const before = fs.existsSync(path.join(root, 'out.txt')) ? fs.readFileSync(path.join(root, 'out.txt'), 'utf8').trim() : '';
    assert.notEqual(before, process.version, 'a No-Read-Up node does not run at Low');

    const said: string[] = [];
    const r = await agentsCannotRun(dir, path.join(root, 'probe'), { exec: (c, a) => run(c, a), say: (l) => void said.push(l), platform: 'win32' }, process.version);
    assert.equal(r.problem, undefined, JSON.stringify(r));
    assert.match(r.repaired ?? '', /\(NW,NR\).*labelled plain Medium again/);
    // Only the label line: the folder's random name can hold "NR" (run 46934341063: w6865-QjNR6E).
    assert.doesNotMatch((await run('icacls', [path.join(dir, 'node.exe')])).stdout, /Mandatory Label\\[^\r\n]*\bN[RX]\b/);
    // A second check finds nothing to repair.
    assert.deepEqual(await agentsCannotRun(dir, path.join(root, 'probe2'), { exec: (c, a) => run(c, a), say: () => {}, platform: 'win32' }, process.version), { repaired: undefined });
  } finally {
    // The copied node.exe was just run (at Low and by the probes): Windows refuses to remove a folder while a process still
    // holds an exe in it, and the clean-up once lost that race (EPERM on the folder, PR #1994's run 47477671567, w8332).
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});
