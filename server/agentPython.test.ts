import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agentPythonDir, agentPythonStamp, ensureAgentPython, pinnedAgentPython, pinnedAgentPythonReady, type AgentPythonDeps } from './agentPython.ts';
import { AGENT_PYTHON_FOLDER, DAEMON_PYTHON } from './daemonPythonPin.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w7004 step 6: the agents' python a Windows root keeps at <root>\tools\python, put there by the pinned uv. These hold its
 * placement with a fake uv: uv runs with its install, cache and temp folders inside this run's stage and no UV_ setting of
 * the computer, the build is run and its Lib compiled once before the swap, its stamp covers every file (w7107 review), a
 * stamped copy is left alone, a failure leaves what was there, a copy left aside with nothing in its place comes back, no
 * pinned uv places nothing, and Mac and Linux skip (tools.sh places theirs).
 */

const V = DAEMON_PYTHON.version;
const KEYS = ['python.exe', 'pythonw.exe', 'python3.dll', `python${V.split('.').slice(0, 2).join('')}.dll`, path.join('Lib', 'EXTERNALLY-MANAGED')];

/** `icacls <dir> /T /C` for a folder that inherits Medium everywhere (as agentUvGh.test.ts icaclsTree, one entry). */
const icaclsOk = (dir: string) =>
  `${dir} BEAST\\rydin:(I)(F)\r\n${' '.repeat(dir.length + 1)}BUILTIN\\Users:(I)(RX)\r\n${' '.repeat(dir.length + 1)}Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;

function deps(o: { says?: string; uvFails?: boolean; uvOk?: boolean; content?: string; compileFails?: boolean } = {}) {
  const lines: string[] = [];
  const uvCalls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const ran: string[] = [];
  const compiled: string[] = [];
  const d: AgentPythonDeps = {
    platform: 'win32',
    say: (l) => void lines.push(l),
    now: () => 1_800_000_000_000,
    uv: 'X:\\uv.exe',
    uvReady: () => (o.uvOk === false ? { ok: false, why: 'none there' } : { ok: true, why: 'stamped' }),
    runUv: async (_uv, args, env) => {
      uvCalls.push({ args, env });
      if (o.uvFails) return { code: 2, stdout: '', stderr: 'error: Hash mismatch for `cpython-3.13.17-windows-x86_64-none`' };
      const into = env.UV_PYTHON_INSTALL_DIR!;
      const built = path.join(into, `cpython-${V}-windows-x86_64-none`);
      for (const k of KEYS) {
        fs.mkdirSync(path.dirname(path.join(built, k)), { recursive: true });
        fs.writeFileSync(path.join(built, k), `${k} ${o.content ?? 'one'}`);
      }
      fs.writeFileSync(path.join(into, '.lock'), '');
      return { code: 0, stdout: '', stderr: `Installed Python ${V}` };
    },
    exec: async (cmd, args) => {
      ran.push(cmd);
      if (cmd === 'icacls') return { code: 0, stdout: icaclsOk(args[0]!), stderr: '' };
      if (args.includes('compileall')) {
        // As python -m compileall: a .pyc for the library, inside the stage.
        const lib = args[args.length - 1]!;
        compiled.push(lib);
        if (o.compileFails) return { code: 1, stdout: '', stderr: 'Compiling ... SyntaxError' };
        fs.mkdirSync(path.join(lib, '__pycache__'), { recursive: true });
        fs.writeFileSync(path.join(lib, '__pycache__', 'os.cpython-313.pyc'), 'pyc');
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: `${o.says ?? V}\r\n`, stderr: '' };
    },
  };
  return { d, lines, uvCalls, ran, compiled };
}

test('w7004 step 6: the agents\' python is put at tools\\python by the pinned uv in a stage of its own, run once there, stamped, then left alone', async (t) => {
  const root = tmpDir('agent-python-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.UV_PYTHON_INSTALL_MIRROR = 'https://example.invalid/mirror';
  t.after(() => delete process.env.UV_PYTHON_INSTALL_MIRROR);
  const a = deps();
  assert.deepEqual(await ensureAgentPython(root, a.d), { dir: agentPythonDir(root), status: 'installed' });
  for (const k of KEYS) assert.ok(fs.existsSync(path.join(agentPythonDir(root), k)), k);
  const [call] = a.uvCalls;
  assert.deepEqual(call!.args, ['python', 'install', V, '--no-bin', '--no-registry']);
  const stage = path.join(root, 'tools', `python-${V}.part-1800000000000`);
  assert.equal(call!.env.UV_PYTHON_INSTALL_DIR, path.join(stage, 'install'));
  for (const k of ['UV_CACHE_DIR', 'TEMP', 'TMP'] as const) assert.ok(call!.env[k]!.startsWith(stage), `${k} is inside the stage`);
  assert.equal(call!.env.UV_PYTHON_INSTALL_MIRROR, undefined, "the computer's UV_ settings never choose the build");
  assert.equal(call!.env.UV_NO_CONFIG, '1');
  assert.ok(a.ran[0]!.startsWith(stage), 'the copy in the stage is run, never the installed one');
  assert.deepEqual(a.compiled.map((l) => l.startsWith(stage)), [true], 'its Lib is compiled once, in the stage');
  assert.ok(fs.existsSync(path.join(agentPythonDir(root), 'Lib', '__pycache__', 'os.cpython-313.pyc')), 'the compiled library is placed with it');
  const st = JSON.parse(fs.readFileSync(agentPythonStamp(root), 'utf8'));
  assert.equal(st.tree, true);
  assert.ok('Lib/__pycache__/os.cpython-313.pyc' in st.files && 'python.exe' in st.files, 'the stamp covers every file');
  assert.ok(!fs.existsSync(stage), 'the stage is gone');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['python', 'python.json']);
  assert.ok(pinnedAgentPythonReady(root).ok);
  const b = deps();
  assert.deepEqual(await ensureAgentPython(root, b.d), { dir: agentPythonDir(root), status: 'current' });
  assert.equal(b.uvCalls.length, 0);
  assert.deepEqual(b.ran, ['icacls'], 'a stamped copy is only read, never run');
  // Any file added or changed makes it another copy (w7107 review): a .pyc or a sitecustomize.py, or a changed DLL; a hard
  // link to a file outside does too.
  const added = path.join(agentPythonDir(root), 'Lib', '__pycache__', 'sitecustomize.cpython-313.pyc');
  fs.writeFileSync(added, 'x');
  assert.match(pinnedAgentPythonReady(root).why, /sitecustomize\.cpython-313\.pyc/);
  fs.rmSync(added);
  assert.ok(pinnedAgentPythonReady(root).ok);
  const outside = path.join(root, 'outside.txt');
  fs.linkSync(path.join(agentPythonDir(root), 'pythonw.exe'), outside);
  assert.match(pinnedAgentPythonReady(root).why, /hard link .*pythonw\.exe/);
  fs.rmSync(outside);
  fs.writeFileSync(path.join(agentPythonDir(root), 'python3.dll'), 'tampered');
  assert.match(pinnedAgentPythonReady(root).why, /python3\.dll/);
  const c = deps({ content: 'two' });
  assert.equal((await ensureAgentPython(root, c.d))?.status, 'installed');
  assert.ok(c.lines.some((l) => /is placed again/.test(l)));
  assert.ok(pinnedAgentPythonReady(root).ok);
});

test('w7004 step 6: a failed uv, a build that says another version, or no pinned uv leaves what was there and only warns', async (t) => {
  const root = tmpDir('agent-python-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const none = deps({ uvOk: false });
  assert.equal(await ensureAgentPython(root, none.d), undefined);
  assert.equal(none.uvCalls.length, 0);
  assert.match(none.lines.join('\n'), /WARNING: Agents' python: not placed, since the pinned uv/);
  const bad = deps({ uvFails: true });
  assert.equal(await ensureAgentPython(root, bad.d), undefined);
  assert.match(bad.lines.join('\n'), /WARNING: .*Hash mismatch/);
  assert.equal(await ensureAgentPython(root, deps().d).then((r) => r?.status), 'installed');
  const before = fs.readFileSync(agentPythonStamp(root), 'utf8');
  fs.writeFileSync(path.join(agentPythonDir(root), 'python.exe'), 'tampered');
  const wrong = deps({ says: '3.12.0', content: 'two' });
  assert.equal(await ensureAgentPython(root, wrong.d), undefined);
  assert.match(wrong.lines.join('\n'), /says 3\.12\.0, not/);
  assert.equal(fs.readFileSync(agentPythonStamp(root), 'utf8'), before, 'the copy that was there stays');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['python', 'python.json'], 'no stage is left');
  assert.equal(await ensureAgentPython(root, { ...deps().d, platform: 'linux' }), undefined, 'tools.sh places Mac and Linux');
  const cc = deps({ compileFails: true, content: 'three' });
  assert.equal(await ensureAgentPython(root, cc.d), undefined);
  assert.match(cc.lines.join('\n'), /WARNING: .*compileall of its Lib failed/);
  assert.equal(fs.readFileSync(agentPythonStamp(root), 'utf8'), before, 'a failed compile leaves the copy that was there');
});

test('w7004 step 6: an old key-files stamp is replaced, and a copy put aside with nothing in its place comes back (w7107 review)', async (t) => {
  const root = tmpDir('agent-python-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal((await ensureAgentPython(root, deps().d))?.status, 'installed');
  const stamp = agentPythonStamp(root);
  const st = JSON.parse(fs.readFileSync(stamp, 'utf8'));
  fs.writeFileSync(stamp, JSON.stringify({ version: st.version, files: { 'python.exe': st.files['python.exe'] } }));
  assert.match(pinnedAgentPythonReady(root).why, /key files only/);
  assert.equal((await ensureAgentPython(root, deps().d))?.status, 'installed');
  assert.ok(pinnedAgentPythonReady(root).ok);
  // A run that stopped between putting the old copy aside and the new one in (deps().now is 1_800_000_000_000).
  const aside = path.join(root, 'tools', `python.old-${1_800_000_000_000 - 2 * 3600_000}`);
  fs.renameSync(agentPythonDir(root), aside);
  const back = deps();
  assert.deepEqual(await ensureAgentPython(root, back.d), { dir: agentPythonDir(root), status: 'current' });
  assert.ok(back.lines.some((l) => /put .*python\.old-.* back at/.test(l)), back.lines.join('\n'));
  assert.equal(back.uvCalls.length, 0, 'nothing downloaded');
  assert.ok(!fs.existsSync(aside));
  // One set aside less than an hour ago may be a live run's: it stays, and the copy is placed.
  const recent = path.join(root, 'tools', `python.old-${1_800_000_000_000 - 60_000}`);
  fs.renameSync(agentPythonDir(root), recent);
  assert.equal((await ensureAgentPython(root, deps().d))?.status, 'installed');
  assert.ok(fs.existsSync(recent));
});

test('w7004 step 6: pinnedAgentPython is tools\\python on Windows once its stamp checks, the daemon folder\'s agent-python bin elsewhere, else undefined and why', () => {
  const whys: string[] = [];
  const why = (w: string) => void whys.push(w);
  assert.equal(pinnedAgentPython('F:\\ffw', 'F:\\ffw\\daemon', 'win32', { ready: () => ({ ok: true, why: 'stamped' }) }), path.join('F:\\ffw', 'tools', 'python'));
  assert.equal(pinnedAgentPython('F:\\ffw', 'F:\\ffw\\daemon', 'win32', { ready: () => ({ ok: false, why: 'none there' }), why }), undefined);
  assert.equal(pinnedAgentPython(undefined, 'F:\\ffw\\daemon', 'win32', { why }), undefined);
  const bin = path.join('/ffw/daemon', AGENT_PYTHON_FOLDER, 'bin');
  assert.equal(pinnedAgentPython('/ffw', '/ffw/daemon', 'linux', { isFile: (p) => p === path.join(bin, 'python3') }), bin);
  assert.equal(pinnedAgentPython('/ffw', '/ffw/daemon', 'darwin', { isFile: () => false, why }), undefined);
  assert.equal(pinnedAgentPython('/ffw', '/ffw/daemon', 'freebsd', { why }), undefined);
  assert.deepEqual(whys.map((w) => w.replace(/ at .*/, ' at')), ['none there', 'no worker root', 'no file at', "no agents' python for freebsd"]);
});

test('w7004 step 6: the daemon puts the agents\' python on their PATH and the python shim\'s search from one logged decision, never the daemon\'s own python', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.ok(src.includes('ghExe && path.dirname(ghExe), this.agentPythonDir()].filter('), "agents' PATH");
  assert.ok(src.includes('installPythonShim(bin, [this.agentPythonDir(), process.env.PATH]'), 'the Mac and Linux python shim');
  assert.ok(src.includes('pinnedAgentPython(this.cfg.root, appDirOfConfig(this.cfg), process.platform'), 'one decision');
  assert.ok(src.includes('this.pinnedPythonMemo === null && Date.now() - this.pinnedPythonMissAt >= 60_000'), 'a miss is looked at again: the update places it after the daemon restarts (w7004 step 6d)');
  const tools = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'tools.sh'), 'utf8');
  assert.match(tools, /ff_place_pinned\(\) \{[^}]*ff_place_agent_python "\$1" \|\| true/, 'every update places it on Mac and Linux');
  assert.match(tools, /ff_agent_python_dir\(\) \{ printf '%s\/daemon\/agent-python-%s'/, 'at the folder the daemon looks in');
  assert.ok(AGENT_PYTHON_FOLDER === `agent-python-${V}`);
  const worker = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'worker.ts'), 'utf8');
  assert.ok(worker.indexOf('ensureAgentPython(l.root') > worker.indexOf('await ensureAgentUv(l.root'), 'Windows places it after the pinned uv');
});
