// w7392: a light folder's (agentN) slot home, made at its first launch after the last agent tools publish, is seeded with
// the plugins from the Medium agents' folder so its agent starts there at once (slotClaudeHome on), never on the shared home
// until the next deploy. slotClaudeHome off (the way back) makes and seeds nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CARRIED_MARKER, carrySettings, ensureSlotHome, inSlotHome, moveClaudeHome, MEDIUM_VAR, NotOwnFile, readOwnJson, seedSlotPlugins, SLOT_HOME_VAR, slotHomeReady, slotStageDir, stageLabels, startSlotHomes } from './claudeHome.ts';
import { isLink } from './fsLink.ts';
import { pluginEnv } from './pluginPaths.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { tmpDir } from './testTmp.ts';

type Env = Record<string, string | undefined>;

/** plugins/ as the tools publish leaves it: each plugin at its version with a skills folder, and the marketplace checkout. */
function install(dir: string, versions: Record<string, string> = { 'ff-agents': '1.0.0', 'ff-speckit': '2.0.0' }) {
  const plugins: Record<string, unknown[]> = {};
  for (const [name, version] of Object.entries(versions)) {
    const installPath = path.join(dir, 'plugins', 'cache', 'final-factory-agents', name, version);
    fs.mkdirSync(path.join(installPath, 'skills', 'a'), { recursive: true });
    fs.writeFileSync(path.join(installPath, 'skills', 'a', 'SKILL.md'), `${name} ${version}`);
    plugins[`${name}@final-factory-agents`] = [{ scope: 'user', version, installPath }];
  }
  const mp = path.join(dir, 'plugins', 'marketplaces', 'final-factory-agents');
  fs.mkdirSync(path.join(mp, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(mp, '.claude-plugin', 'marketplace.json'), '{}');
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
  fs.writeFileSync(path.join(dir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ 'final-factory-agents': { source: { source: 'github', repo: 'Final-Factory/final-factory-agents' }, installLocation: mp } }));
}

function world() {
  const base = tmpDir('w7392-');
  const home = path.join(base, 'home');
  const root = path.join(base, 'ffw');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const env: Env = { PATH: '/bin' };
  moveClaudeHome(env, root, home);
  const shared = path.join(root, 'claude');
  const medium = env[MEDIUM_VAR]!;
  install(shared);
  install(medium);
  fs.writeFileSync(path.join(medium, 'settings.json'), JSON.stringify({ model: 'opus', enabledPlugins: { 'ff-agents@final-factory-agents': true, 'ff-speckit@final-factory-agents': true, 'other@else': true }, extraKnownMarketplaces: { 'final-factory-agents': { source: { source: 'github', repo: 'Final-Factory/final-factory-agents' } }, else: {} } }));
  return { base, root, env, shared, medium };
}

const spec = (base: string, sandbox?: string) =>
  ({ cwd: base, settingSources: ['user'], append: '', strictMcp: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, guard: { id: 'w', ownPath: base, protectedPaths: [] }, ...(sandbox ? { sandbox } : {}) }) as unknown as LaunchSpec;

test("on: a light folder's first launch seeds its home from the Medium folder and starts there, paths moved into it", () => {
  const w = world();
  const dir = path.join(w.shared, 'ff-slots', 'agent3');
  assert.ok(!fs.existsSync(dir), 'no home before its first launch (the daemon start never listed it)');
  const got = buildOptions(spec(w.base, 'agent3'), {}, { ...w.env, [SLOT_HOME_VAR]: 'on' } as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR;
  assert.equal(got, dir);
  assert.equal(slotHomeReady(dir, w.shared), true);
  const installed = JSON.parse(fs.readFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins: Record<string, { installPath: string }[]> };
  for (const [k, [e]] of Object.entries(installed.plugins)) {
    assert.ok(e.installPath.startsWith(path.join(dir, 'plugins') + path.sep), `${k} installs inside the slot home: ${e.installPath}`);
    assert.ok(fs.existsSync(path.join(e.installPath, 'skills', 'a', 'SKILL.md')), k);
  }
  const known = JSON.parse(fs.readFileSync(path.join(dir, 'plugins', 'known_marketplaces.json'), 'utf8')) as Record<string, { installLocation: string; source: unknown }>;
  assert.equal(known['final-factory-agents'].installLocation, path.join(dir, 'plugins', 'marketplaces', 'final-factory-agents'));
  assert.deepEqual(known['final-factory-agents'].source, { source: 'github', repo: 'Final-Factory/final-factory-agents' }, 'what is not a path stays');
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'marketplaces', 'final-factory-agents', '.claude-plugin', 'marketplace.json')));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('plugins.') || f.startsWith('settings.json.')), [], 'no build folder left behind');
  // the plugins are turned on as `claude plugin install` does, and nothing else of the Medium folder's settings comes along
  const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(settings.enabledPlugins, { 'ff-agents@final-factory-agents': true, 'ff-speckit@final-factory-agents': true });
  assert.deepEqual(settings.extraKnownMarketplaces, { 'final-factory-agents': { source: { source: 'github', repo: 'Final-Factory/final-factory-agents' } } });
  assert.equal(settings.model, undefined);
  // the Medium folder is read, never changed
  const medInstalled = fs.readFileSync(path.join(w.medium, 'plugins', 'installed_plugins.json'), 'utf8');
  assert.ok(medInstalled.includes(JSON.stringify(path.join(w.medium, 'plugins')).slice(1, -1)));
  // a second launch finds it ready and seeds nothing
  assert.equal(seedSlotPlugins(dir, w.shared, w.medium), undefined);
});

test('off (the way back): a light folder launch makes no home, seeds nothing and starts in the shared home', () => {
  const w = world();
  assert.equal(buildOptions(spec(w.base, 'agent3'), {}, w.env as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR, w.shared);
  assert.ok(!fs.existsSync(path.join(w.shared, 'ff-slots')));
  // a home seeded while on stays on disk, and off still starts the agent in the shared home
  buildOptions(spec(w.base, 'agent3'), {}, { ...w.env, [SLOT_HOME_VAR]: 'on' } as NodeJS.ProcessEnv);
  assert.equal(slotHomeReady(path.join(w.shared, 'ff-slots', 'agent3'), w.shared), true);
  assert.equal(buildOptions(spec(w.base, 'agent3'), {}, w.env as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR, w.shared);
});

test('warn: the home is seeded, and the agent still starts in the shared home', () => {
  const w = world();
  assert.equal(buildOptions(spec(w.base, 'agent1'), {}, { ...w.env, [SLOT_HOME_VAR]: 'warn' } as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR, w.shared);
  assert.equal(slotHomeReady(path.join(w.shared, 'ff-slots', 'agent1'), w.shared), true);
});

test("a Medium folder not on the shared home's versions seeds nothing: the agent stays shared until the publish", () => {
  const w = world();
  install(w.medium, { 'ff-agents': '0.9.0', 'ff-speckit': '2.0.0' });
  assert.equal(buildOptions(spec(w.base, 'agent2'), {}, { ...w.env, [SLOT_HOME_VAR]: 'on' } as NodeJS.ProcessEnv).env?.CLAUDE_CONFIG_DIR, w.shared);
  const dir = path.join(w.shared, 'ff-slots', 'agent2');
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')));
  assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /not on the shared home's plugins/);
  // no Medium folder named: nothing
  assert.equal(seedSlotPlugins(dir, w.shared, undefined), undefined);
});

test('a plugins folder that is not ready is moved aside, never deleted, and the seed takes its place', () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent4', undefined)!.dir;
  install(dir, { 'ff-agents': '0.5.0' });
  fs.writeFileSync(path.join(dir, 'plugins', 'mine.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'sonnet', enabledPlugins: { 'ff-agents@final-factory-agents': false, 'x@y': true } }));
  assert.equal(slotHomeReady(dir, w.shared), false);
  const backup = path.join(slotStageDir(w.shared), 'agent4.replaced');
  assert.match(seedSlotPlugins(dir, w.shared, w.medium, Date.UTC(2026, 11, 1)) ?? '', /^plugins seeded from .*moved to .*agent4\.replaced/);
  assert.equal(slotHomeReady(dir, w.shared), true);
  // w7408: kept in tools-medium, where no worker can write, not in the slot home
  assert.equal(fs.readFileSync(path.join(backup, 'mine.txt'), 'utf8'), 'x');
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.startsWith('plugins.')), []);
  const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(settings.model, 'sonnet', 'its own keys stay');
  assert.deepEqual(settings.enabledPlugins, { 'ff-agents@final-factory-agents': true, 'x@y': true, 'ff-speckit@final-factory-agents': true });
});

test('an install path outside the Medium folder is never copied: nothing seeded, no build folder left', () => {
  const w = world();
  const elsewhere = path.join(w.base, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'skills'), { recursive: true });
  const f = path.join(w.medium, 'plugins', 'installed_plugins.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8')) as { plugins: Record<string, { installPath: string }[]> };
  j.plugins['ff-speckit@final-factory-agents'][0].installPath = elsewhere;
  fs.writeFileSync(f, JSON.stringify(j));
  const dir = ensureSlotHome(w.shared, 'agent5', undefined)!.dir;
  assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /outside/);
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')));
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.startsWith('plugins.')), []);
});

test('startSlotHomes seeds and lists a light folder with the sandboxes', async () => {
  const w = world();
  const line = (await startSlotHomes(w.env, 'on', ['slot1', 'agent1']))!;
  assert.match(line, /slot1 ready; made, .*projects linked to the shared transcripts, plugins seeded from /);
  assert.match(line, /agent1 ready; made, .*plugins seeded from /);
});

// Review w7394 (P1): a worker can write its slot home, so it can plant a link (or a second hard link) to a fenced file at its
// settings.json and make the home not ready. The seed and carrySettings run in the agent host, outside every fence: they must
// never read that file nor write it back as a real file the worker reads.
const SECRET = '{"daemonSecret":"do-not-leak"}';

/** A link at `at` to `to` (a file symlink), or undefined where this process may not make one (Windows without the privilege). */
function fileLink(to: string, at: string): true | undefined {
  try {
    fs.symlinkSync(to, at, 'file');
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return undefined;
    throw e;
  }
}

/** A light folder home with no plugins (not ready), its settings.json made by `plant`, and the fenced file it points at. */
function planted(plant: (secret: string, settings: string) => true | undefined) {
  const w = world();
  const secret = path.join(w.base, 'daemon.json');
  fs.writeFileSync(secret, SECRET);
  const dir = ensureSlotHome(w.shared, 'agent6', undefined)!.dir;
  const made = plant(secret, path.join(dir, 'settings.json'));
  return { ...w, dir, secret, made };
}

const noLeak = (dir: string) => {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (f.startsWith('settings.json') && !isLink(p) && fs.lstatSync(p).isFile() && fs.statSync(p).nlink === 1) assert.ok(!fs.readFileSync(p, 'utf8').includes('do-not-leak'), `${f} holds the fenced file's content`);
  }
};

for (const [name, plant] of [
  ['a link', (s: string, at: string) => fileLink(s, at)],
  ['a second hard link', (s: string, at: string) => (fs.linkSync(s, at), true as const)],
] as const) {
  test(`w7394: a slot settings.json that is ${name} to a fenced file is moved aside, never read into the home, and the seed goes on`, (t) => {
    const p = planted(plant);
    if (!p.made) return t.skip('this process may not make a file symlink here (Windows); CI on macOS and Linux runs it');
    const said = seedSlotPlugins(p.dir, p.shared, p.medium, Date.UTC(2026, 11, 1)) ?? '';
    assert.match(said, /^plugins seeded from .*(is a link|hard links): moved to settings\.json\.replaced-2026-12-01T00-00-00-000Z/);
    assert.equal(fs.readFileSync(p.secret, 'utf8'), SECRET, 'the fenced file is untouched');
    const settings = JSON.parse(fs.readFileSync(path.join(p.dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(settings.daemonSecret, undefined, 'nothing of the fenced file comes into the slot home');
    assert.ok(settings.enabledPlugins);
    assert.equal(slotHomeReady(p.dir, p.shared), true);
    noLeak(p.dir);
  });

  test(`w7394: carrySettings never reads nor writes through a settings.json that is ${name}`, (t) => {
    const p = planted(plant);
    if (!p.made) return t.skip('this process may not make a file symlink here (Windows); CI on macOS and Linux runs it');
    const legacy = path.join(p.base, 'legacy');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    assert.match(carrySettings(legacy, p.dir), /^not carried \(.*(is a link|hard links)\)$/);
    assert.equal(fs.readFileSync(p.secret, 'utf8'), SECRET, 'the fenced file is untouched');
    assert.ok(!fs.existsSync(path.join(p.dir, CARRIED_MARKER)), 'no marker: tried again next start');
    noLeak(p.dir);
  });
}

test('w7394: a settings.json that is a folder is never read: readOwnJson refuses it, the seed moves it aside', () => {
  const p = planted((_s, at) => (fs.mkdirSync(at), true));
  assert.throws(() => readOwnJson(path.join(p.dir, 'settings.json')), NotOwnFile);
  assert.match(seedSlotPlugins(p.dir, p.shared, p.medium) ?? '', /^plugins seeded from .*not a file/);
  assert.equal(slotHomeReady(p.dir, p.shared), true);
});

test("w7394: carrySettings' marker is never written through a link standing at its name", (t) => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent7', undefined)!.dir;
  const target = path.join(w.base, 'outside.txt');
  if (!fileLink(target, path.join(dir, CARRIED_MARKER))) return t.skip('this process may not make a file symlink here (Windows)');
  const legacy = path.join(w.base, 'legacy');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ theme: 'dark' }));
  // a dangling link: existsSync says no marker, and a plain write would make `target`. Since w8332 anything at the
  // marker's name, a link too, counts as the marker: nothing is carried and nothing is tried again
  assert.equal(carrySettings(legacy, dir), 'carried before');
  assert.ok(!fs.existsSync(target), 'nothing written where the link leads');
});

test('w7408: the build is staged in tools-medium, never in the slot home: a stage folder that is a link is refused, and what it leads to is untouched', () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent8', undefined)!.dir;
  const victim = path.join(w.base, 'victim');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'keep.txt'), 'k');
  const stage = slotStageDir(w.shared);
  assert.equal(path.dirname(path.dirname(stage)), path.dirname(w.shared), 'tools-medium beside the shared home');
  assert.equal(path.basename(path.dirname(stage)), 'tools-medium');
  fs.mkdirSync(path.dirname(stage), { recursive: true });
  fs.symlinkSync(victim, stage, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins not seeded: .* not a folder of its own/);
  assert.deepEqual(fs.readdirSync(victim), ['keep.txt'], 'nothing copied where the link leads, nothing removed there');
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')));
});

test('w7408: a plugins link a worker planted in the slot home is taken away, never followed: what it leads to is untouched', () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent11', undefined)!.dir;
  // the person's own plugins, say, with a cache folder the copy would otherwise write into
  const victim = path.join(w.base, 'victim');
  fs.mkdirSync(path.join(victim, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(victim, 'installed_plugins.json'), 'theirs');
  const before = JSON.stringify(fs.readdirSync(victim, { recursive: true }).sort());
  fs.symlinkSync(victim, path.join(dir, 'plugins'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins seeded from .*a link that stood at plugins taken away/);
  assert.equal(JSON.stringify(fs.readdirSync(victim, { recursive: true }).sort()), before);
  assert.equal(fs.readFileSync(path.join(victim, 'installed_plugins.json'), 'utf8'), 'theirs');
  assert.ok(!isLink(path.join(dir, 'plugins')));
  assert.equal(slotHomeReady(dir, w.shared), true);
  assert.ok(!fs.existsSync(path.join(slotStageDir(w.shared), 'agent11.replaced')), 'a link is never kept as the backup');
});

test('w7408: one backup per slot, the stage folder gone after each seed, and the lists name the slot home', () => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent12', undefined)!.dir;
  for (const v of ['0.1.0', '0.2.0']) {
    install(dir, { 'ff-agents': v });
    assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins seeded from /);
  }
  assert.deepEqual(fs.readdirSync(slotStageDir(w.shared)), ['agent12.replaced'], 'no stage folder left, one backup');
  // w9921: the version the replaced folder named (0.2.0) is kept beside the new one for the agents running on it; the backup
  // holds the rest (0.1.0, carried by the first seed and named by nothing since)
  const cache = (base: string, v: string) => path.join(base, 'cache', 'final-factory-agents', 'ff-agents', v, 'skills', 'a', 'SKILL.md');
  assert.equal(fs.readFileSync(cache(path.join(dir, 'plugins'), '0.2.0'), 'utf8'), 'ff-agents 0.2.0');
  assert.equal(fs.readFileSync(cache(path.join(slotStageDir(w.shared), 'agent12.replaced'), '0.1.0'), 'utf8'), 'ff-agents 0.1.0');
  assert.equal(fs.existsSync(cache(path.join(dir, 'plugins'), '0.1.0')), false);
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins: Record<string, { installPath: string }[]> };
  for (const list of Object.values(j.plugins)) for (const e of list) assert.ok(e.installPath.startsWith(path.join(dir, 'plugins') + path.sep), e.installPath);
});

test('w7408 (review w7436 P3-1): a backup that cannot be kept is a note: the slot is seeded and the stage folder removed', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs a folder this process may not empty (POSIX, not root)');
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent13', undefined)!.dir;
  install(dir, { 'ff-agents': '0.1.0' });
  // the backup before, which this process cannot remove
  const stuck = path.join(slotStageDir(w.shared), 'agent13.replaced', 'locked');
  fs.mkdirSync(stuck, { recursive: true });
  fs.writeFileSync(path.join(stuck, 'f.txt'), 'x');
  fs.chmodSync(stuck, 0o500);
  try {
    assert.match(seedSlotPlugins(dir, w.shared, w.medium) ?? '', /^plugins seeded from .*what stood at plugins not kept \(/);
    assert.equal(slotHomeReady(dir, w.shared), true);
    assert.deepEqual(fs.readdirSync(slotStageDir(w.shared)), ['agent13.replaced'], 'no stage folder left');
  } finally {
    fs.chmodSync(stuck, 0o700);
  }
});

test('w7408: the Windows labeller loads at the call (no import cycle), and nothing is labelled elsewhere', () => {
  assert.equal(stageLabels('linux'), undefined);
  assert.equal(stageLabels('darwin'), undefined);
  const l = stageLabels('win32')!;
  assert.equal(typeof l.low, 'function');
  assert.equal(typeof l.medium, 'function');
});

test('w7400: a slot folder swapped for a link to a folder outside the fence after the check: nothing is written there', () => {
  const w = world();
  // the person's own ~/.claude, say: plugins and a settings.json with a key in it
  const victim = path.join(w.base, 'victim');
  fs.mkdirSync(path.join(victim, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(victim, 'plugins', 'mine.txt'), 'm');
  fs.writeFileSync(path.join(victim, 'settings.json'), SECRET);
  const before = JSON.stringify(fs.readdirSync(victim).sort());
  const dir = path.join(w.shared, 'ff-slots', 'agent9');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // swapped in after ensureSlotHome's in-place check: the step that writes is what must refuse
  fs.symlinkSync(victim, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => inSlotHome({ abs: dir, workerDir: w.shared, legacy: path.join(w.base, 'home', '.claude'), medium: w.medium, now: Date.now() }), /not a folder of its own/);
  assert.equal(JSON.stringify(fs.readdirSync(victim).sort()), before, 'no projects link, no plugins.replaced, no marker there');
  assert.equal(fs.readFileSync(path.join(victim, 'settings.json'), 'utf8'), SECRET);
  assert.deepEqual(fs.readdirSync(path.join(victim, 'plugins')), ['mine.txt']);
  // and ensureSlotHome itself refuses such a home before any of it
  assert.throws(() => ensureSlotHome(w.shared, 'agent9', undefined, Date.now(), w.medium), /not a folder of its own/);
});

test('w7400: the writes run in a child whose working folder is the home, never in this process', () => {
  const w = world();
  const cwd = process.cwd();
  const made = ensureSlotHome(w.shared, 'agent10', undefined, Date.now(), w.medium)!;
  assert.equal(process.cwd(), cwd);
  assert.match(made.did.join(' | '), /projects linked .*plugins seeded from /);
  assert.equal(slotHomeReady(made.dir, w.shared), true);
  // a ready home needs no child at all
  assert.deepEqual(ensureSlotHome(w.shared, 'agent10', undefined, Date.now(), w.medium)!.did, []);
});

test('w9921: the ff-agents version running agents loaded stays beside the new one, so their FF_SKILLS still leads to its scripts', () => {
  // BEAST slot2/slot4 and biscuit slot1, 2026-12-19: FF_SKILLS named ff-agents 1.37.202, gone after 1.37.204 was published.
  const w = world();
  install(w.shared, { 'ff-agents': '1.37.204', 'ff-speckit': '2.0.0' });
  install(w.medium, { 'ff-agents': '1.37.204', 'ff-speckit': '2.0.0' });
  const dir = ensureSlotHome(w.shared, 'slot2', undefined)!.dir;
  install(dir, { 'ff-agents': '1.37.202', 'ff-speckit': '2.0.0' });
  const skills = pluginEnv({ env: { CLAUDE_CONFIG_DIR: dir }, home: w.base }).FF_SKILLS!;
  assert.equal(path.basename(path.dirname(skills)), '1.37.202');
  const said = seedSlotPlugins(dir, w.shared, w.medium) ?? '';
  assert.match(said, /^plugins seeded from .*ff-agents 1\.37\.202, which its running agents loaded, kept beside the new plugins/);
  assert.equal(slotHomeReady(dir, w.shared), true);
  assert.equal(fs.readFileSync(path.join(skills, 'a', 'SKILL.md'), 'utf8'), 'ff-agents 1.37.202', 'the running agent finds its scripts');
  // A new launch reads the new version
  assert.equal(path.basename(path.dirname(pluginEnv({ env: { CLAUDE_CONFIG_DIR: dir }, home: w.base }).FF_SKILLS!)), '1.37.204');
});

test("w9921: a link on the loaded version's path is never followed: nothing is carried, and the seed still lands", (t) => {
  const w = world();
  const dir = ensureSlotHome(w.shared, 'agent21', undefined)!.dir;
  install(dir, { 'ff-agents': '0.9.0' });
  const outside = path.join(w.base, 'outside');
  fs.mkdirSync(path.join(outside, '0.9.0', 'skills'), { recursive: true });
  const ff = path.join(dir, 'plugins', 'cache', 'final-factory-agents', 'ff-agents');
  fs.rmSync(ff, { recursive: true });
  try {
    fs.symlinkSync(outside, ff, 'junction');
  } catch {
    t.skip('no links here');
    return;
  }
  const said = seedSlotPlugins(dir, w.shared, w.medium) ?? '';
  assert.match(said, /^plugins seeded from /);
  assert.doesNotMatch(said, /which its running agents loaded/);
  assert.equal(fs.existsSync(path.join(outside, '0.9.0', 'skills')), true, 'what the link leads to is untouched');
  assert.equal(fs.existsSync(path.join(dir, 'plugins', 'cache', 'final-factory-agents', 'ff-agents', '0.9.0')), false);
});

test('w9921: pluginEnv falls back to the newest installed version when the one installed_plugins.json names is gone', () => {
  const base = tmpDir('w9921-');
  install(base, { 'ff-agents': '1.37.202' });
  const cache = path.join(base, 'plugins', 'cache', 'final-factory-agents', 'ff-agents');
  fs.rmSync(path.join(cache, '1.37.202'), { recursive: true });
  for (const v of ['1.37.99', '1.37.204', '1.37.203']) fs.mkdirSync(path.join(cache, v, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(cache, '1.38.0'));  // no skills folder: not a plugin
  assert.deepEqual(pluginEnv({ env: { CLAUDE_CONFIG_DIR: base }, home: base }), { FF_AGENTS_PLUGIN: path.join(cache, '1.37.204'), FF_SKILLS: path.join(cache, '1.37.204', 'skills') });
});
