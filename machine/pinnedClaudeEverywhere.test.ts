import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isMusl, pinnedClaude, pinnedClaudePathDir } from './baseline.ts';
import { updateLocalPlugin } from './evidenceGate.ts';
import { REGISTER_ENV, claudeFirstPath } from '../server/agentTools.ts';
import { pluginClaude } from './prFlow.ts';
import { toolsClaude } from '../scripts/worker/worker.ts';

// w7004 step 7: every claude FF Factory runs on a computer is the pinned one, the Agent SDK's binary, with its updater off.

test('w7004 step 7: on a musl Linux the pinned claude is the SDK\'s -musl build, then its glibc one; elsewhere never -musl', () => {
  const ids: string[] = [];
  const have = new Set<string>();
  const resolve = (id: string) => {
    ids.push(id);
    if (!have.has(id)) throw new Error('not installed');
    return `X/${id}`;
  };
  const isFile = () => true;
  have.add('@anthropic-ai/claude-agent-sdk-linux-x64-musl/package.json');
  have.add('@anthropic-ai/claude-agent-sdk-linux-x64/package.json');
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile, musl: true }), path.join('X/@anthropic-ai/claude-agent-sdk-linux-x64-musl', 'claude'));
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile, musl: false }), path.join('X/@anthropic-ai/claude-agent-sdk-linux-x64', 'claude'));
  have.delete('@anthropic-ai/claude-agent-sdk-linux-x64-musl/package.json');
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile, musl: true }), path.join('X/@anthropic-ai/claude-agent-sdk-linux-x64', 'claude'), 'no -musl package: the glibc one, as before');
  ids.length = 0;
  assert.equal(pinnedClaude('darwin', 'arm64', { resolve: (id) => (ids.push(id), 'X/d/package.json'), isFile, musl: true }), path.join('X/d', 'claude'));
  assert.deepEqual(ids, ['@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json'], 'musl means nothing off Linux');
  const whys: string[] = [];
  assert.equal(pinnedClaude('linux', 'arm64', { resolve: () => { throw new Error('x'); }, isFile, musl: true, why: (w) => void whys.push(w) }), undefined);
  assert.deepEqual(whys, ['no @anthropic-ai/claude-agent-sdk-linux-arm64-musl or @anthropic-ai/claude-agent-sdk-linux-arm64 installed']);
  if (process.platform !== 'linux') assert.equal(isMusl(), false);
  // w10281: isMusl detects musl vs glibc from /proc/self/maps and /lib fallback without calling process.report.getReport.
  const origGetReport = process.report?.getReport;
  if (process.report) process.report.getReport = () => { throw new Error('must not call getReport'); };
  try {
    assert.equal(isMusl({ platform: 'win32' }), false);
    assert.equal(isMusl({ platform: 'linux', readFile: () => '7f00 /lib/x86_64-linux-gnu/libc.so.6\n', readdir: () => ['ld-musl-x86_64.so.1'] }), false);
    assert.equal(isMusl({ platform: 'linux', readFile: () => '7f00 /lib/ld-musl-x86_64.so.1\n', readdir: () => [] }), true);
    assert.equal(isMusl({ platform: 'linux', readFile: () => { throw new Error('EACCES'); }, readdir: () => ['ld-musl-aarch64.so.1'] }), true);
  } finally {
    if (process.report && origGetReport) process.report.getReport = origGetReport;
  }
  // The lockfile carries both musl builds at the SDK's version, so npm ci can place them.
  const lock = fs.readFileSync(path.join(import.meta.dirname, '..', 'package-lock.json'), 'utf8');
  assert.ok(lock.includes('"node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl"') && lock.includes('"node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl"'));
});

test('w7004 step 7: the plugin update runs the pinned claude straight, with its updater off; the PATH claude only without one', () => {
  const calls: { cmd: string; args?: readonly string[]; env?: NodeJS.ProcessEnv; shell?: unknown }[] = [];
  const spawn = ((cmd: string, args: readonly string[] | object, opts?: { env?: NodeJS.ProcessEnv; shell?: unknown }) => {
    const a = Array.isArray(args) ? args : undefined;
    const o = (a ? opts : args) as { env?: NodeJS.ProcessEnv; shell?: unknown };
    calls.push({ cmd, args: a, env: o.env, shell: o.shell });
    return { status: 0, stdout: '', stderr: '' };
  }) as never;
  const exe = 'F:\\ffw\\daemon\\app\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe';
  assert.equal(updateLocalPlugin({ PATH: 'p' }, 'win32', exe, spawn), undefined);
  assert.deepEqual(calls.map((c) => [c.cmd, c.args?.join(' '), c.shell]), [
    [exe, 'plugin marketplace update final-factory-agents', undefined],
    [exe, 'plugin update ff-agents@final-factory-agents', undefined],
  ]);
  assert.ok(calls.every((c) => c.env?.DISABLE_AUTOUPDATER === '1' && c.env?.PATH === 'p'));
  calls.length = 0;
  updateLocalPlugin({}, 'win32', undefined, spawn);
  assert.equal(calls[0]!.cmd, 'claude plugin marketplace update final-factory-agents', 'no pinned claude: the PATH one, as before');
  assert.equal(calls[0]!.shell, true);
  assert.equal(calls[0]!.env?.DISABLE_AUTOUPDATER, '1');
  // What ff-pr passes: the claude the daemon's agents run (its choice, pinnedClaude 'off' included), else the pinned one.
  assert.equal(pluginClaude({ FF_AGENT_CLAUDE: '/opt/person/claude' }, () => '/pin/claude'), '/opt/person/claude', "daemon.json 'off': the daemon's own pick");
  assert.equal(pluginClaude({ FF_AGENT_CLAUDE: '/pin/claude' }, () => assert.fail('not asked')), '/pin/claude');
  assert.equal(pluginClaude({}, () => '/pin/claude'), '/pin/claude', 'no daemon (an older one, or a run outside it): the pinned one');
  assert.equal(pluginClaude({ FF_AGENT_CLAUDE: '' }, () => undefined), undefined, 'neither: the PATH claude');
});

test('w7004 step 7: worker.ts tools publishes the plugins with the claude the daemon\'s agents run, its updater off, ~/.local/bin behind it', () => {
  assert.equal(REGISTER_ENV.DISABLE_AUTOUPDATER, '1');
  const pin = () => '/ffw/daemon/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude';
  assert.equal(toolsClaude('/home/u/.local/bin/claude', false, pin), pin(), 'the pinned one over daemon.json claude');
  assert.equal(toolsClaude('/home/u/.local/bin/claude', true, () => assert.fail('off: not asked')), '/home/u/.local/bin/claude', "'off': daemon.json claude");
  assert.equal(toolsClaude(undefined, true, pin), undefined, "'off' and no daemon.json claude: the PATH's");
  assert.equal(toolsClaude('/home/u/.local/bin/claude', false, () => undefined), '/home/u/.local/bin/claude', 'no pinned claude: daemon.json claude, as before');
  assert.equal(toolsClaude(undefined, false, () => undefined), undefined);

  // The PATH registerAgents.sh gets: the pinned claude's folder, then ~/.local/bin (so the script's own "add ~/.local/bin
  // first when missing" finds it there and changes nothing), then the rest.
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
  claudeFirstPath(env, pin(), '/home/u', 'linux');
  assert.equal(env.PATH, '/ffw/daemon/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64:/home/u/.local/bin:/usr/bin:/bin');
  const w: NodeJS.ProcessEnv = { Path: 'C:\\Windows' };
  claudeFirstPath(w, 'F:\\ffw\\daemon\\app\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe', 'C:\\Users\\u', 'win32');
  assert.equal(w.Path, 'F:\\ffw\\daemon\\app\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64;C:\\Users\\u\\.local\\bin;C:\\Windows');
  assert.equal(w.PATH, undefined, 'the PATH key keeps its case');
  const none: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
  claudeFirstPath(none, undefined, '/home/u', 'linux');
  claudeFirstPath(none, 'claude', '/home/u', 'linux');
  assert.equal(none.PATH, '/usr/bin', 'no claude, or a bare name: the PATH as it was');

  // w7166: ~/.local/bin spelled from $HOME as the script spells it, a trailing slash or another case included.
  const slash: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/home/u/' };
  claudeFirstPath(slash, '/pin/claude', '/home/u', 'linux');
  assert.equal(slash.PATH, '/pin:/home/u//.local/bin:/usr/bin');
  const cased: NodeJS.ProcessEnv = { Path: 'C:\\Windows', HOME: 'c:/users/u' };
  claudeFirstPath(cased, 'F:\\pin\\claude.exe', 'C:\\Users\\u', 'win32');
  assert.equal(cased.Path, 'F:\\pin;c:/users/u\\.local\\bin;C:\\Windows');
  const posixHome: NodeJS.ProcessEnv = { Path: 'C:\\Windows', HOME: '/c/Users/u' };
  claudeFirstPath(posixHome, 'F:\\pin\\claude.exe', 'C:\\Users\\u', 'win32');
  assert.equal(posixHome.Path, 'F:\\pin;C:\\Users\\u\\.local\\bin;C:\\Windows', 'a HOME with no drive letter on Windows: the profile folder');
});

test('w7462: the agents\' PATH gets the pinned claude\'s folder only when it holds claude and its package\'s metadata, else why', () => {
  const win = 'F:\\ffw\\daemon\\app\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64';
  const whys: string[] = [];
  const why = (w: string) => void whys.push(w);
  // As npm places the win32 package (measured on LothDesktop, 0.3.323): claude.exe, LICENSE.md, README.md, package.json.
  const pkg = ['claude.exe', 'LICENSE.md', 'README.md', 'package.json'];
  assert.equal(pinnedClaudePathDir(`${win}\\claude.exe`, 'win32', { readdir: () => pkg }), win);
  assert.equal(pinnedClaudePathDir('/ffw/daemon/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', 'linux', { readdir: () => ['claude', 'LICENSE.md', 'README.md', 'package.json'] }), '/ffw/daemon/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64');
  assert.equal(pinnedClaudePathDir(`${win}\\claude.exe`, 'win32', { readdir: () => ['CLAUDE.EXE'] }), win, 'Windows names in any case');
  // Anything else there would shadow a tool: left off, and why.
  assert.equal(pinnedClaudePathDir(`${win}\\claude.exe`, 'win32', { readdir: () => [...pkg, 'node.exe', 'rg.exe'], why }), undefined);
  assert.equal(pinnedClaudePathDir(undefined, 'win32', { why }), undefined);
  assert.equal(pinnedClaudePathDir('claude', 'linux', { why }), undefined);
  assert.equal(pinnedClaudePathDir('/pin/claude', 'linux', { readdir: () => { throw new Error('ENOENT'); }, why }), undefined);
  assert.equal(pinnedClaudePathDir('/pin/claude', 'linux', { readdir: () => ['package.json'], why }), undefined);
  assert.deepEqual(whys, [
    `${win} also holds node.exe, rg.exe, which would shadow the agents' own`,
    'no pinned claude',
    'the pinned claude claude is not an absolute path',
    'cannot read /pin: ENOENT',
    'no claude in /pin',
  ]);
  // The real one, where this checkout has it: the folder npm ci placed passes, so the daemon puts it on PATH.
  const own = pinnedClaude();
  if (own) assert.equal(pinnedClaudePathDir(own), path.dirname(own), fs.readdirSync(path.dirname(own)).join(', '));
});
