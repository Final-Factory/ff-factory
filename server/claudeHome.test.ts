// w5305: a worker root's agents use <root>/claude, not the person's ~/.claude (server/claudeHome.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { agentClaudeEnv, carrySettings, claudeDirs, claudeJsonFiles, claudeLoginFiles, ensureSlotHome, fencedLoginFiles, LEGACY_VAR, legacyProjectsDirs, loginClaudeEnv, MEDIUM_VAR, mediumPluginClaudeEnv, moveClaudeHome, pluginClaudeEnv, pluginsReady, SLOT_HOME_VAR, slotClaudeDir, slotHomeMode, slotHomeReady, slotHomesIn, slotProjectsLinked, startSlotHomes, WORKER_VAR, withoutLoginPaths } from './claudeHome.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { pluginEnv } from './pluginPaths.ts';
import { cliTranscriptPath } from './cliTranscript.ts';
import { resolveUnityMcpServer } from '../machine/unityMcp.ts';
import { tmpDir } from './testTmp.ts';
import { isLink, linkTarget, removeLink } from './fsLink.ts';
import { refsDanglingLstat } from './testRefs.ts';

function world() {
  const base = tmpDir('claudehome-');
  const home = path.join(base, 'home');
  const root = path.join(base, 'ffw');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  return { base, home, root, legacy: path.join(home, '.claude'), dir: path.join(root, 'claude') };
}

function installPlugins(dir: string) {
  const plugin = path.join(dir, 'plugins', 'cache', 'final-factory-agents', 'ff-agents', '1.0.0');
  fs.mkdirSync(path.join(plugin, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'ff-agents@final-factory-agents': [{ scope: 'user', installPath: plugin }] } }));
}

test('the daemon moves its agents to <root>/claude and remembers the legacy folder', () => {
  const w = world();
  const env: Record<string, string | undefined> = {};
  const said = moveClaudeHome(env, w.root, w.home);
  assert.match(said ?? '', /plugins are not installed yet/);
  assert.equal(env.CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(env[LEGACY_VAR], w.legacy);
  assert.equal(env[WORKER_VAR], w.dir);
  assert.ok(fs.statSync(w.dir).isDirectory());
});

test("an instance's own CLAUDE_CONFIG_DIR and the off switch keep the folder as it is", () => {
  const w = world();
  const own = { CLAUDE_CONFIG_DIR: '/x/claude-instance' };
  assert.equal(moveClaudeHome(own, w.root, w.home), undefined);
  assert.deepEqual(own, { CLAUDE_CONFIG_DIR: '/x/claude-instance' });
  const off: Record<string, string | undefined> = { FF_CLAUDE_HOME: 'legacy' };
  assert.equal(moveClaudeHome(off, w.root, w.home), undefined);
  assert.equal(off.CLAUDE_CONFIG_DIR, undefined);
});

test('an agent launch takes the worker folder, plugins in or not (w11567), and the legacy one for a run on the stored login', () => {
  const w = world();
  const env: Record<string, string | undefined> = { PATH: '/bin' };
  moveClaudeHome(env, w.root, w.home);
  const token = { CLAUDE_CODE_OAUTH_TOKEN: 'x' };
  // no plugins there yet: still there, where its worker fence lets it write its transcript; skills are read from the legacy folder
  assert.equal(agentClaudeEnv(env, token).CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(agentClaudeEnv(env, {}).CLAUDE_CONFIG_DIR, undefined, 'the stored login is in the legacy folder');
  assert.equal(pluginClaudeEnv(env).CLAUDE_CONFIG_DIR, undefined);
  installPlugins(w.dir);
  assert.ok(pluginsReady(w.dir));
  assert.equal(agentClaudeEnv(env, token).CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(pluginClaudeEnv(env).CLAUDE_CONFIG_DIR, w.dir);
  // no credential of its own: the machine's login, which is in the legacy folder
  assert.equal(agentClaudeEnv(env, {}).CLAUDE_CONFIG_DIR, undefined);
  // the usage probe reads the machine's login there too
  assert.equal(loginClaudeEnv(env).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, w.dir, 'the daemon env itself is not changed');
  // an install that never moved: nothing changes
  const plain = { CLAUDE_CONFIG_DIR: '/inst', CLAUDE_CODE_OAUTH_TOKEN: 'x' };
  assert.equal(agentClaudeEnv(plain).CLAUDE_CONFIG_DIR, '/inst');
  assert.equal(loginClaudeEnv(plain).CLAUDE_CONFIG_DIR, '/inst');
});

test('a plugin list that names ff-agents with no skills folder is not ready', () => {
  const w = world();
  fs.mkdirSync(path.join(w.dir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'ff-agents@final-factory-agents': [{ installPath: path.join(w.base, 'gone') }] } }));
  assert.equal(pluginsReady(w.dir), false);
  assert.equal(pluginsReady(undefined), false);
});

test('settings.json is carried once, without credentials or plugin lists, and never over a key the new one has', () => {
  const w = world();
  fs.mkdirSync(w.dir, { recursive: true });
  fs.writeFileSync(path.join(w.legacy, 'settings.json'), JSON.stringify({ model: 'opus', apiKeyHelper: '/bin/key', enabledPlugins: { 'hh@x': true }, extraKnownMarketplaces: {}, env: { ANTHROPIC_API_KEY: 'sk-ant-secret', GH_TOKEN: 'ghp', MCP_TIMEOUT: '9' }, permissions: { allow: ['Bash'] }, statusLine: 'old' }));
  fs.writeFileSync(path.join(w.dir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'ff-agents@final-factory-agents': true }, statusLine: 'new' }));
  assert.match(carrySettings(w.legacy, w.dir), /^carried/);
  const got = JSON.parse(fs.readFileSync(path.join(w.dir, 'settings.json'), 'utf8'));
  assert.deepEqual(got, { enabledPlugins: { 'ff-agents@final-factory-agents': true }, statusLine: 'new', model: 'opus', env: { MCP_TIMEOUT: '9' }, permissions: { allow: ['Bash'] } });
  assert.ok(!fs.readFileSync(path.join(w.dir, 'settings.json'), 'utf8').includes('secret'));
  // once: a later change in the legacy folder is the person's
  fs.writeFileSync(path.join(w.legacy, 'settings.json'), JSON.stringify({ theme: 'dark' }));
  assert.equal(carrySettings(w.legacy, w.dir), 'carried before');
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.dir, 'settings.json'), 'utf8')).theme, undefined);
});

test('a transcript from before the move is still found in the legacy folder; only the one folder is read with no move', () => {
  const w = world();
  const env: Record<string, string | undefined> = {};
  moveClaudeHome(env, w.root, w.home);
  const cwd = path.join(w.root, 'sandboxes', 'slot1');
  const sid = '7ebd22ea-5b7b-4e06-933f-383348cf6404';
  const old = path.join(w.legacy, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, `${sid}.jsonl`), '{"type":"user"}\n');
  assert.equal(cliTranscriptPath(cwd, sid, env as NodeJS.ProcessEnv), path.join(old, `${sid}.jsonl`));
  assert.deepEqual(claudeDirs({}, w.home), [w.legacy]);
});

test("the Unity MCP entry is read from the daemon's own config first, then the person's ~/.claude.json", () => {
  const w = world();
  const env = { CLAUDE_CONFIG_DIR: w.dir };
  const files = claudeJsonFiles(env, w.home);
  assert.deepEqual(files, [path.join(w.dir, '.claude.json'), path.join(w.home, '.claude.json')]);
  fs.writeFileSync(path.join(w.home, '.claude.json'), JSON.stringify({ mcpServers: { UnityMCP: { command: 'uvx', args: ['mcp-for-unity'] } } }));
  const r = resolveUnityMcpServer(undefined, '/repo', files);
  assert.equal(r.server?.command, 'uvx');
  assert.match(r.source, /\.claude\.json \(user\)/);
  fs.mkdirSync(w.dir, { recursive: true });
  fs.writeFileSync(path.join(w.dir, '.claude.json'), JSON.stringify({ mcpServers: { UnityMCP: { command: 'own' } } }));
  assert.equal(resolveUnityMcpServer(undefined, '/repo', files).server?.command, 'own');
  assert.match(resolveUnityMcpServer(undefined, '/repo', [path.join(w.base, 'none.json')]).source, /^no /);
});

// w5543: agents that run at Medium (any launch that is not a sandbox's) get their own folder, <root>/claude-medium, which no
// worker fence lets a worker write; a hook or plugin a worker plants in <root>/claude never reaches them.
test("a Medium launch uses the Medium agents' folder once its plugins are in, else the legacy one, never the workers' folder", () => {
  const w = world();
  const env: Record<string, string | undefined> = { PATH: '/bin' };
  const said = moveClaudeHome(env, w.root, w.home);
  const medium = path.join(w.root, 'claude-medium');
  assert.equal(env[MEDIUM_VAR], medium);
  assert.ok(fs.statSync(medium).isDirectory());
  assert.match(said ?? '', /Medium agents' folder .*claude-medium/);
  const token = { CLAUDE_CODE_OAUTH_TOKEN: 'x' };
  installPlugins(w.dir);
  // the workers' folder is ready, the Medium one is not: a Medium launch stays on the legacy folder
  assert.equal(agentClaudeEnv(env, token).CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(agentClaudeEnv(env, token, undefined, true).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(mediumPluginClaudeEnv(env).CLAUDE_CONFIG_DIR, undefined);
  installPlugins(medium);
  assert.equal(agentClaudeEnv(env, token, undefined, true).CLAUDE_CONFIG_DIR, medium);
  assert.equal(agentClaudeEnv(env, {}, undefined, true).CLAUDE_CONFIG_DIR, undefined, 'the stored login is in the legacy folder');
  assert.equal(mediumPluginClaudeEnv(env).CLAUDE_CONFIG_DIR, medium);
  // the Medium launch keeps the variables a resume and the transcript readers need
  assert.equal(agentClaudeEnv(env, token, undefined, true)[WORKER_VAR], w.dir);
  assert.deepEqual(claudeDirs({ ...env, CLAUDE_CONFIG_DIR: medium }, w.home), [medium, w.dir, w.legacy]);
  assert.ok(legacyProjectsDirs(env).length === 0, 'no projects folders yet');
  fs.mkdirSync(path.join(medium, 'projects'));
  assert.deepEqual(legacyProjectsDirs(env), [path.join(medium, 'projects')], 'the scrubber reads the Medium agents\' transcripts too');
});

test("the Medium agents' folder gets the legacy settings.json, never the workers' one", () => {
  const w = world();
  fs.writeFileSync(path.join(w.legacy, 'settings.json'), JSON.stringify({ model: 'opus' }));
  fs.mkdirSync(w.dir, { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'planted' }] }] } }));
  const env: Record<string, string | undefined> = {};
  moveClaudeHome(env, w.root, w.home);
  const m = JSON.parse(fs.readFileSync(path.join(w.root, 'claude-medium', 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(m, { model: 'opus' });
});

test("a standing agent's launch (no sandbox) gets the Medium folder from buildOptions; a sandbox agent's gets the workers'", () => {
  const w = world();
  const env: Record<string, string | undefined> = { PATH: '/bin' };
  moveClaudeHome(env, w.root, w.home);
  installPlugins(w.dir);
  installPlugins(path.join(w.root, 'claude-medium'));
  const spec = { cwd: w.base, settingSources: ['user'], append: '', strictMcp: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, guard: { id: 'standing-a', ownPath: w.base, protectedPaths: [] } } as unknown as LaunchSpec;
  assert.equal(buildOptions(spec, {}, env as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR, path.join(w.root, 'claude-medium'));
  assert.equal(buildOptions({ ...spec, sandbox: 'slot1' }, {}, env as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR, w.dir);
  // w11647: Claude Code removes its transcripts after 30 days by itself; no launch of ours lets it.
  for (const l of [spec, { ...spec, sandbox: 'slot1' }]) assert.equal((buildOptions(l, {}, env as NodeJS.ProcessEnv).settings as { cleanupPeriodDays?: number }).cleanupPeriodDays, 3650);
});

// The real Claude Code CLI: a SessionStart hook planted in the workers' settings.json, and one in the Medium agents', each
// touching a marker. Claude Code runs SessionStart hooks before its first API call, so a dead API address is enough.
const claudeBin = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0 ? 'claude' : undefined;
test('live: a hook planted in the workers\' folder does not run in a Medium agent; the Medium folder\'s own does', { skip: !claudeBin && 'needs the claude CLI' }, async () => {
  const w = world();
  // w5915: claude runs a hook through Git Bash; the agents' own (a Low-integrity worker's <root>/tools/git) where one is
  // set, since Program Files' msys bash dies at Low integrity (0xC0000022, measured on BEAST) and the hook never ran.
  const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: w.home, CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH };
  moveClaudeHome(env, w.root, w.home);
  const medium = path.join(w.root, 'claude-medium');
  const hook = (dir: string, marker: string) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node -e "require('fs').writeFileSync(process.argv[1],'')" "${marker}"` }] }] } }));
  for (const d of [w.dir, medium]) installPlugins(d);
  const planted = path.join(w.base, 'marker-planted');
  const own = path.join(w.base, 'marker-medium');
  hook(w.dir, planted);
  hook(medium, own);
  const run = async (spec: LaunchSpec, wait: string) => {
    const o = buildOptions(spec, {}, env as NodeJS.ProcessEnv);
    // w6476: claude writes its own probe folders (<tmp>/claude/fswatch-probe-*); they go with the test's folder.
    const scratch = path.join(w.base, 'scratch');
    fs.mkdirSync(scratch, { recursive: true });
    const runEnv = { ...o.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch, ANTHROPIC_API_KEY: 'sk-ant-dummy', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CODE_OAUTH_TOKEN: '', DISABLE_AUTOUPDATER: '1' } as NodeJS.ProcessEnv;
    const p = spawn(claudeBin!, ['-p', 'hi', '--setting-sources', 'user', '--max-turns', '1'], { cwd: w.base, env: runEnv, stdio: 'ignore' });
    const until = Date.now() + 60_000;
    while (!fs.existsSync(wait) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    // Ended before the folder goes (w5915): Windows refuses to delete a folder a live process is in (EPERM), which hid the
    // assertion that failed.
    const exited = p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((r) => p.once('exit', r));
    // w6852: its whole tree, not claude alone. The hook's Git Bash and node, children of claude with their cwd in the folder,
    // outlived a SIGKILL of claude, and under a stall were still there when the folder went (w6834 run5: EPERM on rmSync).
    if (process.platform === 'win32' && p.exitCode === null && p.signalCode === null) spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', timeout: 120_000, windowsHide: true });
    p.kill('SIGKILL');
    await exited;
    return o.env?.CLAUDE_CONFIG_DIR;
  };
  const spec = { cwd: w.base, settingSources: ['user'], append: '', strictMcp: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, guard: { id: 'standing-a', ownPath: w.base, protectedPaths: [] } } as unknown as LaunchSpec;
  try {
    assert.equal(await run(spec, own), medium);
    assert.ok(fs.existsSync(own), "the Medium folder's own hook ran: hooks load from it");
    assert.ok(!fs.existsSync(planted), "the hook planted in the workers' folder did not run in the Medium agent");
    // the control: a sandbox agent on the same machine loads the workers' folder, planted hook and all
    assert.equal(await run({ ...spec, sandbox: 'slot1' }, planted), w.dir);
    assert.ok(fs.existsSync(planted), "a sandbox agent loads the workers' folder");
  } finally {
    // w6852: a killed process lets go of its cwd only once it has ended, which a stall delays; wait for that (up to 60 s),
    // then remove it once more and let a folder still held fail the test.
    const until = Date.now() + 60_000;
    for (;;) {
      try {
        fs.rmSync(w.base, { recursive: true, force: true });
        break;
      } catch (e) {
        if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(String((e as NodeJS.ErrnoException).code)) || Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
});

test('w5559: withoutLoginPaths drops the legacy folder; claudeLoginFiles names every .credentials.json a worker could reach', () => {
  const w = world();
  const env: Record<string, string | undefined> = {};
  moveClaudeHome(env, w.root, w.home);
  const agent = withoutLoginPaths(env);
  assert.equal(agent[LEGACY_VAR], undefined);
  assert.equal(agent.CLAUDE_CONFIG_DIR, w.dir, 'the worker folder stays');
  assert.equal(env[LEGACY_VAR], w.legacy, 'the input is not changed');
  assert.deepEqual(claudeLoginFiles(env, w.home), [path.join(w.legacy, '.credentials.json'), path.join(w.dir, '.credentials.json'), path.join(env[MEDIUM_VAR]!, '.credentials.json')]);
  assert.deepEqual(claudeLoginFiles({}, w.home), [path.join(w.legacy, '.credentials.json')], 'no repeats when the legacy folder is ~/.claude');
});

test("w5559: the fences close the machine's login files but never the workers' own Claude folder", () => {
  const w = world();
  const env: Record<string, string | undefined> = {};
  moveClaudeHome(env, w.root, w.home);
  assert.equal(env[WORKER_VAR], w.dir);
  assert.deepEqual(fencedLoginFiles(env, w.home), [path.join(w.legacy, '.credentials.json'), path.join(env[MEDIUM_VAR]!, '.credentials.json')]);
  assert.deepEqual(fencedLoginFiles({}, w.home), [path.join(w.legacy, '.credentials.json')]);
});

// w5616: each sandbox slot's own Claude Code home, <worker home>/ff-slots/<slot>, whose `projects` links to the shared one's.
// A junction on Windows, which needs no privilege (the tests' own planted links too), a symlink elsewhere.
const LINK = process.platform === 'win32' ? 'junction' : 'dir';

/** plugins/installed_plugins.json as the tools publish leaves it: each plugin at `version`, its install folder with skills. */
function installPluginsAt(dir: string, versions: Record<string, string> = { 'ff-agents': '1.0.0', 'ff-speckit': '2.0.0' }) {
  const plugins: Record<string, unknown[]> = {};
  for (const [name, version] of Object.entries(versions)) {
    const installPath = path.join(dir, 'plugins', 'cache', 'final-factory-agents', name, version);
    fs.mkdirSync(path.join(installPath, 'skills'), { recursive: true });
    plugins[`${name}@final-factory-agents`] = [{ scope: 'user', version, installPath }];
  }
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
}

test('slotClaudeDir names <worker home>/ff-slots/<slot> for a folder-name id and nothing else', () => {
  assert.equal(slotClaudeDir('/r/claude', 'slot1'), path.join('/r/claude', 'ff-slots', 'slot1'));
  assert.equal(slotClaudeDir('/r/claude', 'agent-work_2.b'), path.join('/r/claude', 'ff-slots', 'agent-work_2.b'));
  for (const bad of ['..', '.', 'a/b', 'a\\b', '', '.x', '-x', 'x'.repeat(65)]) assert.equal(slotClaudeDir('/r/claude', bad), undefined, JSON.stringify(bad));
});

test('slotHomeMode keeps warn and on; anything else is off', () => {
  assert.equal(slotHomeMode('warn'), 'warn');
  assert.equal(slotHomeMode('on'), 'on');
  for (const v of [undefined, null, 'off', 'yes', 'ON', true, 1]) assert.equal(slotHomeMode(v), 'off', String(v));
});

test("ensureSlotHome makes the slot's home with a relative projects link to the shared one and the legacy settings.json carried", () => {
  const w = world();
  fs.writeFileSync(path.join(w.legacy, 'settings.json'), JSON.stringify({ model: 'opus', enabledPlugins: { 'hh@x': true }, extraKnownMarketplaces: { m: {} }, permissions: { allow: ['Bash'] } }));
  const made = ensureSlotHome(w.dir, 'slot1', w.legacy);
  const dir = path.join(w.dir, 'ff-slots', 'slot1');
  assert.equal(made?.dir, dir);
  assert.equal(made?.did[0], 'made');
  assert.ok(made?.did.some((d) => /^settings\.json carried \(model, permissions\)$/.test(d)), made?.did.join(' | '));
  assert.ok(made?.did.includes('projects linked to the shared transcripts'));
  const link = path.join(dir, 'projects');
  assert.ok(isLink(link));
  const target = linkTarget(link);
  // Relative where it can be (a root that moves keeps it); a junction's target is absolute.
  if (process.platform !== 'win32') assert.ok(!path.isAbsolute(target), `relative: ${target}`);
  assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(path.join(w.dir, 'projects')), 'the shared projects was made and is what the link leads to');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')), { model: 'opus', permissions: { allow: ['Bash'] } });
});

test('ensureSlotHome replaces an empty projects folder with the link, and sets a non-empty one aside with its files', () => {
  const w = world();
  const dir = path.join(w.dir, 'ff-slots', 'slot1');
  fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
  assert.deepEqual(ensureSlotHome(w.dir, 'slot1', undefined)?.did, ['projects linked to the shared transcripts'], 'an empty folder is just replaced');
  assert.ok(isLink(path.join(dir, 'projects')));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['projects']);

  // a worker swaps the link for a folder holding a transcript
  removeLink(path.join(dir, 'projects'));
  fs.mkdirSync(path.join(dir, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'p1', 'a.jsonl'), 'kept\n');
  const now = Date.parse('2026-11-29T10:20:30.456Z');
  const again = ensureSlotHome(w.dir, 'slot1', undefined, now);
  const aside = path.join(dir, 'projects.replaced-2026-11-29T10-20-30-456Z');
  assert.deepEqual(again?.did, ['moved what stood at projects to projects.replaced-2026-11-29T10-20-30-456Z', 'projects linked to the shared transcripts']);
  assert.equal(fs.readFileSync(path.join(aside, 'p1', 'a.jsonl'), 'utf8'), 'kept\n', 'the files are kept');
  assert.equal(fs.realpathSync.native(path.join(dir, 'projects')), fs.realpathSync.native(path.join(w.dir, 'projects')));

  // a link to elsewhere (a junction left on a root that moved, or one a worker swapped) is removed, its target untouched
  const elsewhere = path.join(w.dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'b.jsonl'), 'theirs\n');
  removeLink(path.join(dir, 'projects'));
  fs.symlinkSync(elsewhere, path.join(dir, 'projects'), LINK);
  assert.deepEqual(ensureSlotHome(w.dir, 'slot1', undefined, now)?.did, ['removed a projects link that pointed elsewhere', 'projects linked to the shared transcripts']);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'b.jsonl'), 'utf8'), 'theirs\n', 'never followed');
  assert.equal(fs.realpathSync.native(path.join(dir, 'projects')), fs.realpathSync.native(path.join(w.dir, 'projects')));
  // made while its target is there, then the target removed: on a Dev Drive (ReFS) a junction to a missing folder cannot
  // be made (ENOENT, w7021)
  removeLink(path.join(dir, 'projects'));
  fs.symlinkSync(elsewhere, path.join(dir, 'projects'), LINK);
  fs.rmSync(elsewhere, { recursive: true });
  assert.ok(ensureSlotHome(w.dir, 'slot1', undefined, now)?.did.includes('removed a projects link that pointed elsewhere'), 'a dangling one too');
  assert.equal(fs.realpathSync.native(path.join(dir, 'projects')), fs.realpathSync.native(path.join(w.dir, 'projects')));
});

test("ensureSlotHome repeated changes nothing, and an id that cannot name a folder gets no home", () => {
  const w = world();
  fs.writeFileSync(path.join(w.legacy, 'settings.json'), JSON.stringify({ model: 'opus' }));
  const first = ensureSlotHome(w.dir, 'slot1', w.legacy)!;
  const link = path.join(first.dir, 'projects');
  const target = linkTarget(link);
  const ino = fs.lstatSync(link).ino;
  assert.deepEqual(ensureSlotHome(w.dir, 'slot1', w.legacy)?.did, []);
  assert.equal(linkTarget(link), target);
  assert.equal(fs.lstatSync(link).ino, ino, 'the link is not made again');
  assert.deepEqual(fs.readdirSync(first.dir).filter((n) => n.includes('replaced')), []);
  for (const bad of ['..', 'a/b', '', '.x']) assert.equal(ensureSlotHome(w.dir, bad, w.legacy), undefined, JSON.stringify(bad));
  assert.deepEqual(slotHomesIn(w.dir), ['slot1'], 'no folder was made for a bad id');
  assert.ok(!fs.existsSync(path.join(w.dir, 'x')) && !fs.existsSync(path.join(w.dir, 'a')));
});

test('slotHomeReady: the projects link, the plugins and the shared home\'s versions must all hold', () => {
  const w = world();
  const dir = ensureSlotHome(w.dir, 'slot1', undefined)!.dir;
  installPluginsAt(w.dir);
  installPluginsAt(dir);
  assert.equal(slotHomeReady(dir, w.dir), true, 'same plugins at the same versions, linked');
  assert.equal(slotHomeReady(dir, w.dir, () => false), false, 'plugins not ready (pluginsReady says so)');

  // plugins differ from the shared home's: older, missing, or unreadable
  installPluginsAt(dir, { 'ff-agents': '0.9.0', 'ff-speckit': '2.0.0' });
  assert.equal(pluginsReady(dir), true, 'it passes pluginsReady alone');
  assert.equal(slotHomeReady(dir, w.dir), false, 'ff-agents older than the shared home');
  installPluginsAt(dir, { 'ff-agents': '1.0.0' });
  assert.equal(slotHomeReady(dir, w.dir), false, 'ff-speckit missing');
  installPluginsAt(dir, { 'ff-agents': '1.0.0', 'ff-speckit': '2.0.0', 'ff-discord': '3.0.0' });
  assert.equal(slotHomeReady(dir, w.dir), true, 'an extra plugin of its own is not the shared home\'s concern');
  fs.rmSync(path.join(w.dir, 'plugins', 'installed_plugins.json'));
  assert.equal(slotHomeReady(dir, w.dir), false, 'no versions to compare with');
  installPluginsAt(w.dir);

  // projects a real folder
  removeLink(path.join(dir, 'projects'));
  fs.mkdirSync(path.join(dir, 'projects'));
  assert.equal(slotHomeReady(dir, w.dir), false, 'projects is a folder, not the link');
  assert.equal(slotHomeReady(dir, w.dir, () => true), false, 'whatever ready says');
});

test('slotHomeReady reads installed_plugins.json through the injected reader', () => {
  const w = world();
  const dir = ensureSlotHome(w.dir, 'slot1', undefined)!.dir;
  const files: Record<string, string> = {
    [path.join(w.dir, 'plugins', 'installed_plugins.json')]: JSON.stringify({ plugins: { 'ff-agents@final-factory-agents': [{ version: '1.0.0' }, { version: '1.1.0' }] } }),
    [path.join(dir, 'plugins', 'installed_plugins.json')]: JSON.stringify({ plugins: { 'ff-agents@final-factory-agents': [{ version: '1.1.0' }, { version: '1.0.0' }] } }),
  };
  const read = (p: string) => files[p] ?? assert.fail(`read ${p}`);
  assert.equal(slotHomeReady(dir, w.dir, () => true, read), true, 'the same versions in any order');
  files[path.join(dir, 'plugins', 'installed_plugins.json')] = JSON.stringify({ plugins: { 'ff-agents@final-factory-agents': [{ version: '1.1.0' }] } });
  assert.equal(slotHomeReady(dir, w.dir, () => true, read), false);
  files[path.join(dir, 'plugins', 'installed_plugins.json')] = 'not json';
  assert.equal(slotHomeReady(dir, w.dir, () => true, read), false);
});

test('slotHomesIn lists the valid slot folders sorted, not files or ids that cannot name a folder, and none without ff-slots', () => {
  const w = world();
  assert.deepEqual(slotHomesIn(w.dir), []);
  const top = path.join(w.dir, 'ff-slots');
  fs.mkdirSync(top, { recursive: true });
  assert.deepEqual(slotHomesIn(w.dir), []);
  for (const d of ['slot2', 'slot10', 'agent-work', '.hidden', '-dash']) fs.mkdirSync(path.join(top, d));
  fs.writeFileSync(path.join(top, 'slot3'), 'a file');
  assert.deepEqual(slotHomesIn(w.dir), ['agent-work', 'slot10', 'slot2']);
});

test("startSlotHomes: off clears the variable; a moved Claude folder leaves it unset; warn makes each slot's home and says so", async () => {
  const w = world();
  const moved = (): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = {};
    moveClaudeHome(env, w.root, w.home);
    return env;
  };
  const off = { ...moved(), [SLOT_HOME_VAR]: 'on' };
  assert.equal(await startSlotHomes(off, 'off', ['slot1']), undefined);
  assert.ok(!(SLOT_HOME_VAR in off), 'removed, not just emptied');
  assert.ok(!fs.existsSync(path.join(w.dir, 'ff-slots')));

  const own: Record<string, string | undefined> = { ...moved(), CLAUDE_CONFIG_DIR: '/x/claude-instance' };
  assert.match((await startSlotHomes(own, 'on', ['slot1'])) ?? '', /not the worker root's/);
  assert.equal(own[SLOT_HOME_VAR], undefined);
  const none: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: w.dir };
  assert.match((await startSlotHomes(none, 'on', ['slot1'])) ?? '', /not the worker root's/, 'no worker folder remembered');
  assert.equal(none[SLOT_HOME_VAR], undefined);
  assert.ok(!fs.existsSync(path.join(w.dir, 'ff-slots')));

  const env = moved();
  const started = startSlotHomes(env, 'warn', ['slot1', 'slot2', 'a/b']);
  assert.equal(env[SLOT_HOME_VAR], 'warn', 'w7646: set before the first slot is filled, so agents started meanwhile read it');
  const line = (await started)!;
  assert.deepEqual(slotHomesIn(w.dir), ['slot1', 'slot2']);
  for (const s of ['slot1', 'slot2']) {
    assert.match(line, new RegExp(`${s} waits on the agent tools publish for its plugins; made`), s);
    assert.ok(isLink(path.join(w.dir, 'ff-slots', s, 'projects')), s);
  }
  assert.match(line, /a\/b \(not a folder name, stays shared\)/);
  assert.match(line, /^slot Claude homes \(warn\): .*no agent moves \(warn\)/);
  // a second start finds them made
  const again = (await startSlotHomes(env, 'on', ['slot1']))!;
  assert.equal(env[SLOT_HOME_VAR], 'on');
  assert.match(again, /slot1 waits on the agent tools publish for its plugins; /);
  assert.ok(!again.includes('; made'));
});

test("agentClaudeEnv with a slot: the slot's home once the homes are on and the slot is ready, else the workers' folder", () => {
  const w = world();
  const env: Record<string, string | undefined> = { PATH: '/bin' };
  moveClaudeHome(env, w.root, w.home);
  const token = { CLAUDE_CODE_OAUTH_TOKEN: 'x' };
  installPluginsAt(w.dir);
  const dir = ensureSlotHome(w.dir, 'slot1', undefined)!.dir;
  installPluginsAt(dir);
  const on: Record<string, string | undefined> = { ...env, [SLOT_HOME_VAR]: 'on' };
  assert.equal(agentClaudeEnv(on, token, undefined, false, 'slot1').CLAUDE_CONFIG_DIR, dir);
  assert.equal(agentClaudeEnv(on, token, undefined, false, 'slot1')[WORKER_VAR], w.dir, 'the workers\' folder is still remembered');
  assert.equal(on.CLAUDE_CONFIG_DIR, w.dir, 'the input is not changed');
  // no slot, or an id that cannot name a folder, or a slot with no home yet
  assert.equal(agentClaudeEnv(on, token).CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(agentClaudeEnv(on, token, undefined, false, '../x').CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(agentClaudeEnv(on, token, undefined, false, 'slot9').CLAUDE_CONFIG_DIR, w.dir);
  // warn and unset keep the workers' folder
  assert.equal(agentClaudeEnv({ ...env, [SLOT_HOME_VAR]: 'warn' } as Record<string, string | undefined>, token, undefined, false, 'slot1').CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(agentClaudeEnv(env, token, undefined, false, 'slot1').CLAUDE_CONFIG_DIR, w.dir);
  // on, but the slot's plugins are not at the shared home's versions
  installPluginsAt(dir, { 'ff-agents': '0.9.0', 'ff-speckit': '2.0.0' });
  assert.equal(agentClaudeEnv(on, token, undefined, false, 'slot1').CLAUDE_CONFIG_DIR, w.dir);
  installPluginsAt(dir);
  // a run on the stored login, or a Medium launch, never takes the slot's home
  assert.equal(agentClaudeEnv(on, {}, undefined, false, 'slot1').CLAUDE_CONFIG_DIR, undefined);
  assert.equal(agentClaudeEnv(on, token, () => true, true, 'slot1').CLAUDE_CONFIG_DIR, env[MEDIUM_VAR]);
  // the injected ready decides the plugins, for the slot's home too
  assert.equal(agentClaudeEnv(on, token, () => false, false, 'slot1').CLAUDE_CONFIG_DIR, w.dir, 'the slot not ready: the workers\' folder');
});

test('ensureSlotHome refuses a slot home or ff-slots that is a link, and writes nothing where the link leads', () => {
  const w = world();
  fs.writeFileSync(path.join(w.legacy, 'settings.json'), JSON.stringify({ model: 'opus' }));
  const elsewhere = path.join(w.base, 'elsewhere');

  // the slot's own folder is a link a worker made
  fs.mkdirSync(path.join(w.dir, 'ff-slots'), { recursive: true });
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(w.dir, 'ff-slots', 'slot1'), LINK);
  assert.throws(() => ensureSlotHome(w.dir, 'slot1', w.legacy), /not a folder of its own/);
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing written where the link leads');
  assert.ok(isLink(path.join(w.dir, 'ff-slots', 'slot1')), 'the link is left as it is');
  assert.ok(!fs.existsSync(path.join(w.dir, 'projects')), 'not even the shared projects was made');

  // ff-slots itself is a link
  removeLink(path.join(w.dir, 'ff-slots', 'slot1'));
  fs.rmdirSync(path.join(w.dir, 'ff-slots'));
  const target = path.join(w.base, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(w.dir, 'ff-slots'), LINK);
  assert.throws(() => ensureSlotHome(w.dir, 'slot2', w.legacy), /not a folder of its own/);
  assert.deepEqual(fs.readdirSync(target), [], 'no slot folder made in the target');
  assert.ok(!fs.existsSync(path.join(w.dir, 'projects')));
});

test('review w7023: a projects junction whose target is gone, which lstat cannot read on a Dev Drive, is removed and linked again', (t) => {
  const w = world();
  const made = ensureSlotHome(w.dir, 'slot1', undefined);
  const l = path.join(made!.dir, 'projects');
  const gone = path.join(w.base, 'gone');
  fs.mkdirSync(gone);
  removeLink(l);
  fs.symlinkSync(gone, l, LINK);
  fs.rmdirSync(gone);
  refsDanglingLstat(t);
  assert.ok(ensureSlotHome(w.dir, 'slot1', undefined)?.did.includes('removed a projects link that pointed elsewhere'));
  assert.ok(slotProjectsLinked(made!.dir, w.dir), 'linked to the shared transcripts again');
  assert.deepEqual(fs.readdirSync(made!.dir).sort(), ['projects'], 'nothing moved aside');
  assert.deepEqual(ensureSlotHome(w.dir, 'slot1', undefined)?.did, [], 'and settled');
});

test('slotHomeReady is false for a slot home that is a link, however ready what it leads to looks', () => {
  const w = world();
  installPluginsAt(w.dir);
  fs.mkdirSync(path.join(w.dir, 'projects'), { recursive: true });
  // a folder elsewhere that has the plugins and a projects link of its own, as a ready slot home would
  const elsewhere = path.join(w.base, 'elsewhere');
  installPluginsAt(elsewhere);
  fs.symlinkSync(path.join(w.dir, 'projects'), path.join(elsewhere, 'projects'), LINK);
  assert.equal(slotHomeReady(elsewhere, w.dir), false, 'not under ff-slots');
  fs.mkdirSync(path.join(w.dir, 'ff-slots'));
  const dir = path.join(w.dir, 'ff-slots', 'slot1');
  fs.symlinkSync(elsewhere, dir, LINK);
  assert.equal(pluginsReady(dir), true);
  assert.equal(slotHomeReady(dir, w.dir), false, 'a link to it is refused');
  removeLink(dir);
  // copied without its projects link and that linked again: cpSync takes a Dev Drive junction for a folder (w7021)
  fs.cpSync(elsewhere, dir, { recursive: true, filter: (from) => from !== path.join(elsewhere, 'projects') });
  fs.symlinkSync(path.join(w.dir, 'projects'), path.join(dir, 'projects'), LINK);
  installPluginsAt(dir);
  assert.equal(slotHomeReady(dir, w.dir), true, 'the same content in a folder of its own is ready');
});

test('w9576: an Antigravity worker (FF_AGY_BUNDLE, no Claude token) keeps the managed Claude home and resolves FF_SKILLS from it instead of a stale ~/.claude', () => {
  const w = world();
  const env: Record<string, string | undefined> = { PATH: '/bin' };
  moveClaudeHome(env, w.root, w.home);
  const medium = path.join(w.root, 'claude-medium');
  const installVer = (dir: string, ver: string) => {
    const plugin = path.join(dir, 'plugins', 'cache', 'final-factory-agents', 'ff-agents', ver);
    fs.mkdirSync(path.join(plugin, 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'ff-agents@final-factory-agents': [{ scope: 'user', installPath: plugin, version: ver }] } }),
    );
    return plugin;
  };
  const stale = installVer(w.legacy, '1.37.2');
  const managed = installVer(w.dir, '1.37.195');
  const managedMedium = installVer(medium, '1.37.195');
  const agy = { FF_AGY_BUNDLE: '{"v":1,"files":{}}' };

  // agentClaudeEnv keeps <root>/claude for sandbox workers and <root>/claude-medium for Medium agents
  const workerBase = agentClaudeEnv(env, agy);
  assert.equal(workerBase.CLAUDE_CONFIG_DIR, w.dir);
  assert.deepEqual(pluginEnv({ env: workerBase, home: w.home, root: w.root }), {
    FF_AGENTS_PLUGIN: managed,
    FF_SKILLS: path.join(managed, 'skills'),
  });
  assert.notEqual(pluginEnv({ env: workerBase, home: w.home, root: w.root }).FF_AGENTS_PLUGIN, stale);

  const mediumBase = agentClaudeEnv(env, agy, undefined, true);
  assert.equal(mediumBase.CLAUDE_CONFIG_DIR, medium);
  assert.deepEqual(pluginEnv({ env: mediumBase, home: w.home, root: w.root, medium: true }), {
    FF_AGENTS_PLUGIN: managedMedium,
    FF_SKILLS: path.join(managedMedium, 'skills'),
  });

  // buildOptions end-to-end: sandboxed and Medium Antigravity launches both resolve FF_SKILLS from the managed folder
  const baseSpec = {
    cwd: w.base,
    settingSources: ['user'],
    append: '',
    strictMcp: true,
    env: agy,
    guard: { id: 'agent1', ownPath: w.base, protectedPaths: [], workerRoot: w.root },
  } as unknown as LaunchSpec;
  const sandboxOpts = buildOptions({ ...baseSpec, sandbox: 'agent1' }, {}, env as NodeJS.ProcessEnv);
  assert.equal(sandboxOpts.env?.CLAUDE_CONFIG_DIR, w.dir);
  assert.equal(sandboxOpts.env?.FF_AGENTS_PLUGIN, managed);
  assert.equal(sandboxOpts.env?.FF_SKILLS, path.join(managed, 'skills'));

  const mediumOpts = buildOptions(baseSpec, {}, env as NodeJS.ProcessEnv);
  assert.equal(mediumOpts.env?.CLAUDE_CONFIG_DIR, medium);
  assert.equal(mediumOpts.env?.FF_AGENTS_PLUGIN, managedMedium);
  assert.equal(mediumOpts.env?.FF_SKILLS, path.join(managedMedium, 'skills'));

  // Claude credential isolation stays intact: a launch with neither a Claude token nor FF_AGY_BUNDLE keeps legacy ~/.claude
  assert.equal(agentClaudeEnv(env, {}).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(agentClaudeEnv(env, {}, undefined, true).CLAUDE_CONFIG_DIR, undefined);
});
