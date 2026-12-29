import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './testTmp.ts';

/**
 * w11818: `worker.ts tools` and the update job run from <root>/daemon/src, a checkout with no node_modules (the packages are in
 * <root>/daemon/app). A check thread that came to import the Claude Agent SDK (startChecksThread.ts > usageHistory.ts >
 * logRedact.ts > secrets.ts > usage.ts) left every slot's Claude Code home unfilled on every computer, and CI, which has a
 * node_modules, stayed green.
 */
const ROOT = path.resolve(import.meta.dirname, '..');

/** publishAgentTools with git and registerAgents.sh faked; the check thread and the slot-fill child process are the real ones. */
const DRIVER = `
import fs from 'node:fs';
import path from 'node:path';
import { publishAgentTools } from './agentTools.ts';
import { slotHomeReady } from './claudeHome.ts';
const [root] = process.argv.slice(2);
const shared = path.join(root, 'claude');
const medium = path.join(root, 'claude-medium');
const slots = ['slot1', 'slot2'];
const plugins = ['ff-agents', 'ff-speckit', 'ff-discord'];
const slotDir = (s) => path.join(shared, 'ff-slots', s);
for (const s of slots) fs.mkdirSync(slotDir(s), { recursive: true });
fs.mkdirSync(path.join(root, 'tmp'));
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const exec = async (cmd, args, x = {}) => {
  if (cmd === 'git' && args.includes('clone')) {
    fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
    fs.mkdirSync(path.join(args.at(-1), '.claude-plugin'));
    fs.writeFileSync(path.join(args.at(-1), '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'final-factory-agents', plugins: plugins.map((name) => ({ name, version: '1.2.3', source: './plugins/' + name })) }));
  }
  if (cmd === 'git') return ok('a8449abd845705a5e56b8964c912d8f4e6d9a305');
  const at = path.join(x.env.CLAUDE_CONFIG_DIR, 'plugins');
  const installed = {};
  for (const p of plugins) {
    const installPath = path.join(at, 'cache', 'final-factory-agents', p, '1.2.3');
    fs.mkdirSync(path.join(installPath, 'skills'), { recursive: true });
    installed[p + '@final-factory-agents'] = [{ scope: 'user', version: '1.2.3', installPath }];
  }
  fs.writeFileSync(path.join(at, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: installed }));
  return ok();
};
const env = { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: shared };
await publishAgentTools(root, { exec, say: (l) => console.log(l), env, home: root, platform: 'linux', tmpdir: path.join(root, 'tmp') }, { medium, slots });
for (const s of slots) console.log(s + ' ready: ' + slotHomeReady(slotDir(s), shared));
process.exit(0);
`;

test("w11818: the tools step fills the slot homes from a tree without node_modules, as an installed computer's daemon/src has it", () => {
  const root = tmpDir('no-packages-');
  const src = path.join(root, 'daemon', 'src');
  for (const d of ['server', 'shared', 'machine', 'scripts']) {
    fs.cpSync(path.join(ROOT, d), path.join(src, d), { recursive: true, filter: (p) => path.basename(p) !== 'node_modules' && !/\.test\.ts$/.test(p) });
  }
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(src, 'package.json'));
  for (let d = src; ; d = path.dirname(d)) {
    assert.ok(!fs.existsSync(path.join(d, 'node_modules', '@anthropic-ai')), `${d} has the package: this test would prove nothing`);
    if (path.dirname(d) === d) break;
  }
  fs.writeFileSync(path.join(src, 'server', 'driver.ts'), DRIVER);
  const { NODE_TEST_CONTEXT: _, NODE_PATH: __, ...env } = process.env;
  const r = spawnSync(process.execPath, ['server/driver.ts', root], { cwd: src, env, encoding: 'utf8', timeout: 120_000, windowsHide: true });
  const out = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 0, out.slice(-4000));
  assert.doesNotMatch(out, /Cannot find package/);
  assert.doesNotMatch(out, /^WARNING: slot /m, out);
  assert.match(out, /^slot1 ready: true\r?$/m, out);
  assert.match(out, /^slot2 ready: true\r?$/m, out);
  assert.match(out, /^Agent tools slots: 2 of 2 filled\r?$/m, out);
});

/** What `file` loads when it runs: its static imports (a type-only one is stripped), and the threads and modules it starts by name. */
function loads(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const of = (re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);
  return [
    ...of(/^(?:import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?'([\w@./:-]+)'/gm),
    ...of(/new URL\('(\.{1,2}\/[^']+\.ts)', import\.meta\.url\)/g),
    ...of(/\bawait import\('([\w@./:-]+)'\)/g),
  ];
}

test('w11818: nothing the installer, the tools step or the update job loads from daemon/src, threads included, imports a package', () => {
  const from = new Map<string, string | undefined>();
  // `migrate` (an old layout moved into a root) is run by hand from a checkout with its packages, never from daemon/src.
  const skip = path.join(ROOT, 'scripts/worker/migrate.ts');
  const queue = ['scripts/worker/worker.ts', 'scripts/worker/linkJob.ts', 'server/slotHomeChild.ts', 'server/startChecksThread.ts', 'server/fsChecksThread.ts'].map((f) => path.join(ROOT, f));
  for (const f of queue) from.set(f, undefined);
  const chain = (f: string | undefined): string => (f ? `${from.get(f) ? `${chain(from.get(f))} > ` : ''}${path.relative(ROOT, f)}` : '');
  const bad: string[] = [];
  for (let f = queue.shift(); f; f = queue.shift()) {
    for (const s of loads(f)) {
      if (s.startsWith('node:')) continue;
      if (!s.startsWith('.')) {
        bad.push(`${s}: ${chain(f)}`);
        continue;
      }
      const to = path.resolve(path.dirname(f), s);
      if (to === skip || from.has(to) || !fs.existsSync(to)) continue;
      from.set(to, f);
      queue.push(to);
    }
  }
  assert.ok(from.size > 200, `only ${from.size} modules found: the reader of imports is broken`);
  assert.deepEqual(bad, []);
});
