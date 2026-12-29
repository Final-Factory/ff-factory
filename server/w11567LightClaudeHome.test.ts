// w11567: a light project's workers ran on the person's ~/.claude, where no fence lets them write, since their own root never got
// plugins: their transcripts were never saved and their conversations were lost at the first stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { bringTranscript, fillProjectHomes, LEGACY_VAR, MEDIUM_VAR, moveClaudeHome, pluginsReady, projectHomesDue, projectSlug } from './claudeHome.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { AgentSession, setQueryForTesting } from './sessions.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';
import type { SessionInfo } from '../shared/types.ts';

const LINK = process.platform === 'win32' ? 'junction' : 'dir';
const KEY = 'ff-agents@final-factory-agents';

function install(dir: string, version: string) {
  const installPath = path.join(dir, 'plugins', 'cache', 'final-factory-agents', 'ff-agents', version);
  fs.mkdirSync(path.join(installPath, 'skills', 'a'), { recursive: true });
  fs.writeFileSync(path.join(installPath, 'skills', 'a', 'SKILL.md'), version);
  const mp = path.join(dir, 'plugins', 'marketplaces', 'final-factory-agents');
  fs.mkdirSync(mp, { recursive: true });
  fs.writeFileSync(path.join(mp, 'marketplace.json'), '{}');
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { [KEY]: [{ scope: 'user', version, installPath }] } }));
  fs.writeFileSync(path.join(dir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ 'final-factory-agents': { source: { source: 'github', repo: 'x/y' }, installLocation: mp } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { [KEY]: true } }));
}

/** The computer's main root with its plugins in, and a light project's root whose daemon has just moved its Claude home. */
function world() {
  const base = tmpDir('w11567-');
  const home = path.join(base, 'home');
  const parent = path.join(base, 'ffw');
  const root = path.join(base, 'projects', 'demo');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  install(path.join(parent, 'claude-medium'), '1.0.0');
  const env: Record<string, string | undefined> = { PATH: process.env.PATH };
  moveClaudeHome(env, root, home);
  return { base, legacy: path.join(home, '.claude'), parent, medium: path.join(parent, 'claude-medium'), root, env, dir: path.join(root, 'claude'), own: env[MEDIUM_VAR]! };
}
/** process.env's own values for one test (os.homedir reads HOME, USERPROFILE on Windows). */
function setEnv(t: { after(f: () => void): void }, set: Record<string, string>) {
  const was = Object.keys(set).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, set);
  t.after(() => {
    for (const [k, v] of was) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}
const version = (dir: string) => (JSON.parse(fs.readFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins: Record<string, { version: string; installPath: string }[]> }).plugins[KEY][0];

test("a light project's two homes are filled from the main root's Medium folder, again at its next version, and not otherwise", async () => {
  const w = world();
  assert.deepEqual(projectHomesDue(w.root, w.medium), ['claude-medium', 'claude']);
  const did = await fillProjectHomes(w.root, w.parent);
  assert.equal(did.length, 2, did.join('; '));
  for (const d of [w.dir, w.own]) {
    assert.ok(pluginsReady(d), `${d}: ${did.join('; ')}`);
    assert.ok(version(d).installPath.startsWith(path.join(d, 'plugins') + path.sep), version(d).installPath);
    assert.ok((JSON.parse(fs.readFileSync(path.join(d, 'settings.json'), 'utf8')) as { enabledPlugins: Record<string, boolean> }).enabledPlugins[KEY]);
  }
  assert.deepEqual(await fillProjectHomes(w.root, w.parent), [], 'nothing to do');
  install(w.medium, '1.1.0');
  await fillProjectHomes(w.root, w.parent);
  assert.equal(version(w.dir).version, '1.1.0');
  assert.equal(version(w.own).version, '1.1.0');
});

test('nothing is filled in a root that is the main one, or from a main root without plugins, or through a link', async () => {
  const w = world();
  assert.deepEqual(await fillProjectHomes(w.parent, w.parent), []);
  const elsewhere = path.join(w.base, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.rmSync(w.dir, { recursive: true });
  fs.symlinkSync(elsewhere, w.dir, LINK);
  const did = await fillProjectHomes(w.root, w.parent);
  assert.ok(did.some((l) => l.startsWith('claude: plugins not filled')), did.join('; '));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.rmSync(path.join(w.medium, 'plugins'), { recursive: true });
  assert.deepEqual(projectHomesDue(w.root, w.medium), []);
});

test('a sandbox agent starts on its root\'s own home before the plugins are in, with its skills read from the legacy folder', (t) => {
  const w = world();
  setEnv(t, { HOME: path.dirname(w.legacy), USERPROFILE: path.dirname(w.legacy) });
  install(w.legacy, '0.9.0');
  const spec = { cwd: w.base, settingSources: ['user'], append: '', strictMcp: true, sandbox: 'agent1', env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, guard: { id: 'w', ownPath: w.base, protectedPaths: [], workerRoot: w.root } } as unknown as LaunchSpec;
  const env = buildOptions(spec, {}, w.env as NodeJS.ProcessEnv).env;
  assert.equal(env?.CLAUDE_CONFIG_DIR, w.dir);
  assert.ok(env?.FF_SKILLS?.startsWith(w.legacy), String(env?.FF_SKILLS));
});

const SID = '11111111-2222-3333-4444-555555555555';

test('a conversation from the legacy folder is copied to the home that resumes it, never over one there or through a link', async () => {
  const w = world();
  const cwd = path.join(w.base, 'work');
  const slug = projectSlug(cwd);
  const from = path.join(w.legacy, 'projects', slug);
  const env = { CLAUDE_CONFIG_DIR: w.dir };
  assert.equal(await bringTranscript(w.legacy, env, cwd, SID), undefined, 'none to bring');
  fs.mkdirSync(path.join(from, SID), { recursive: true });
  fs.writeFileSync(path.join(from, `${SID}.jsonl`), 'said\n');
  fs.writeFileSync(path.join(from, SID, 'sub.jsonl'), 'sub\n');
  assert.equal(await bringTranscript(undefined, env, cwd, SID), undefined);
  const to = await bringTranscript(w.legacy, env, cwd, SID);
  assert.equal(to, path.join(w.dir, 'projects', slug, `${SID}.jsonl`));
  assert.equal(fs.readFileSync(to!, 'utf8'), 'said\n');
  assert.equal(fs.readFileSync(path.join(w.dir, 'projects', slug, SID, 'sub.jsonl'), 'utf8'), 'sub\n');
  assert.ok(fs.existsSync(path.join(from, `${SID}.jsonl`)), 'the original stays');
  fs.appendFileSync(to!, 'more\n');
  assert.equal(await bringTranscript(w.legacy, env, cwd, SID), undefined);
  assert.equal(fs.readFileSync(to!, 'utf8'), 'said\nmore\n');
  // a folder a worker replaced with a link
  fs.rmSync(path.join(w.dir, 'projects', slug), { recursive: true });
  const elsewhere = path.join(w.base, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(w.dir, 'projects', slug), LINK);
  await assert.rejects(bringTranscript(w.legacy, env, cwd, SID), /is a link/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

/** One session whose fake Claude Code answers each message, saving its transcript only when `saves()`. */
function session(t: { after(f: () => void): void }, w: ReturnType<typeof world>, saves: () => boolean, sdkSessionId?: string) {
  const cwd = path.join(w.base, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const runs: (string | undefined)[] = [];
  setQueryForTesting((({ prompt, options }: { prompt: AsyncIterable<unknown>; options: { sessionId?: string; resume?: string } }) => {
    runs.push(options.resume);
    const sid = options.resume ?? options.sessionId!;
    const file = path.join(w.dir, 'projects', projectSlug(cwd), `${sid}.jsonl`);
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sid, model: 'm', uuid: 'init' };
      let n = 0;
      for await (const _ of prompt) {
        if (saves()) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.appendFileSync(file, `${JSON.stringify({ type: 'user', uuid: `u${++n}`, message: { role: 'user', content: 'x' } })}\n`);
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 1, session_id: sid, uuid: `r-${Math.random()}` };
      }
    })();
  }) as never);
  t.after(() => setQueryForTesting(fakeQuery() as never));
  const store = new Store(path.join(w.base, 'data'));
  const info: SessionInfo = { id: 'sess-11567', kind: 'worker', title: 't', status: 'idle', permissionMode: 'bypassPermissions', createdAt: 'x', lastActivityAt: 'x', turns: 0, costUsd: 0, pendingPermissions: [], sdkSessionId } as unknown as SessionInfo;
  store.putSession(info);
  const s = new AgentSession({ ...info }, store, () => ({ cwd, env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: w.dir } }) as never, new EventEmitter());
  t.after(() => {
    s.stop();
    store.flush();
  });
  const say = async (text: string) => {
    const before = s.info.turns;
    s.send(text);
    for (let i = 0; i < 400 && s.info.turns === before; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(s.info.turns > before, `the turn of "${text}" ended`);
    await new Promise((r) => setTimeout(r, 50));
  };
  const warned = () => store.readTranscript('sess-11567').filter((e) => 'text' in e && /not saving this conversation/.test(String(e.text)));
  return { say, warned, runs, cwd };
}

test('a worker whose transcript is not being saved is told once, after two turns; one whose transcript grows never is', async (t) => {
  let saves = false;
  const bad = session(t, world(), () => saves);
  await bad.say('one');
  assert.equal(bad.warned().length, 0);
  await bad.say('two');
  assert.equal(bad.warned().length, 1);
  await bad.say('three');
  assert.equal(bad.warned().length, 1, 'once');
  saves = true;
  const good = session(t, world(), () => saves);
  for (const m of ['one', 'two', 'three']) await good.say(m);
  assert.equal(good.warned().length, 0);
});

test('a session whose last process ran on the legacy folder resumes its conversation', async (t) => {
  const w = world();
  setEnv(t, { [LEGACY_VAR]: w.legacy });
  const from = path.join(w.legacy, 'projects', projectSlug(path.join(w.base, 'work')));
  fs.mkdirSync(from, { recursive: true });
  fs.writeFileSync(path.join(from, `${SID}.jsonl`), `${JSON.stringify({ type: 'user', uuid: 'u0', message: { role: 'user', content: 'before' } })}\n`);
  const s = session(t, w, () => true, SID);
  await s.say('go on');
  assert.deepEqual(s.runs, [SID]);
  assert.match(fs.readFileSync(path.join(w.dir, 'projects', projectSlug(s.cwd), `${SID}.jsonl`), 'utf8'), /before[\s\S]*u1/);
});
