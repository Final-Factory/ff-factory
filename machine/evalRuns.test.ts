// w8920: ff-eval, a model eval the daemon runs on the calling worker's own Claude credential (machine/evalRuns.ts,
// machine/evalCli.ts). The secrets property is tested end to end with a stand-in eval script: the credential is never in the
// run's starting environment block or argv, never in a file left behind, never in the worker's shell, and never in what the
// worker gets back; the run still has it in its own memory. Also: only the listed scripts and arguments run, the cap ends a
// run that ignores it, and what it spent is charged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DaemonRpc, RPC_ENV, RpcRefused, TOKEN_ENV, makeToken, type Caller } from './daemonRpc.ts';
import { CEILING_USD, DEFAULT_MAX_USD, EVAL_BODY_LIMIT, credentialOf, evalEnv, evalRunsRpcHandlers, maskSecret, readEvalRequest, type EvalResult } from './evalRuns.ts';
import { parseEvalArgs } from './evalCli.ts';
import { testChildEnv } from '../server/testChildEnv.ts';

const HERE = import.meta.dirname;
const REPO = path.resolve(HERE, '..');
const url = (f: string) => pathToFileURL(f).href;

test('w8920: only the listed scripts run, with checked arguments', () => {
  const ok = readEvalRequest({ script: 'promptEval', args: ['--trials', '5', '--model', 'claude-opus-5-5', '--effort', 'medium', '--only', 'S1,S12'], arms: [{ name: 'today', text: 'brief' }], json: true });
  assert.deepEqual(ok.args, ['--trials', '5', '--model', 'claude-opus-5-5', '--effort', 'medium', '--only', 'S1,S12']);
  assert.equal(ok.maxUsd, DEFAULT_MAX_USD);
  assert.deepEqual(readEvalRequest({ script: 'ownerAckEval', args: ['haiku'] }).args, ['haiku']);
  const refused = (body: Record<string, unknown>, re: RegExp) => assert.throws(() => readEvalRequest(body), (e: unknown) => e instanceof RpcRefused && re.test(e.message));
  for (const script of ['build', '../scripts/promptEval', 'scripts/promptEval.ts', '__proto__', 'constructor', 'hasOwnProperty', '']) refused({ script }, /no eval/);
  refused({ script: 'promptEval', args: ['--dump', 'x.txt'] }, /not "--dump"/);
  refused({ script: 'promptEval', args: ['--json', 'C:/x.json'] }, /not "--json"/);
  refused({ script: 'promptEval', args: ['--arm', 'a=/etc/passwd'] }, /not "--arm"/);
  refused({ script: 'promptEval', args: ['--import', 'evil.mjs'] }, /not "--import"/);
  refused({ script: 'promptEval', args: ['--trials', '50'] }, /1 to 10/);
  refused({ script: 'promptEval', args: ['--trials', '1', '--trials', '2'] }, /twice/);
  refused({ script: 'promptEval', args: ['--model', 'opus --evil'] }, /not a model name/);
  refused({ script: 'promptEval', args: ['--effort', 'ultra'] }, /--effort is one of/);
  refused({ script: 'promptEval', args: ['--only', 'S1;rm'] }, /scenario ids/);
  refused({ script: 'promptEval', args: ['--trials'] }, /needs a value/);
  refused({ script: 'ownerAckEval', args: ['haiku', 'x'] }, /one argument/);
  refused({ script: 'ownerAckEval', args: ['--require=x'] }, /not a model name/);
  refused({ script: 'ownerAckEval', arms: [{ name: 'a', text: 'b' }] }, /no --arm/);
  refused({ script: 'ownerAckEval', json: true }, /no --json/);
  refused({ script: 'promptEval', arms: [{ name: '../x', text: 'b' }] }, /arm name/);
  refused({ script: 'promptEval', arms: [{ name: 'a', text: 'b' }, { name: 'a', text: 'c' }] }, /two arms/);
  refused({ script: 'promptEval', arms: [{ name: 'a', text: 'x'.repeat(300 * 1024) }] }, /over 256 KB/);
  refused({ script: 'promptEval', maxUsd: CEILING_USD + 1 }, /at most 60/);
  refused({ script: 'promptEval', maxUsd: -1 }, /more than 0/);
  refused({ script: 'promptEval', maxUsd: 'lots' }, /more than 0/);
});

test('w8920: the run\'s environment keeps the basics and no credential, whatever the daemon\'s own holds', () => {
  const base = { PATH: '/bin', HOME: '/h', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ANTHROPIC_API_KEY: 'sk-ant-api03-y', GH_TOKEN: 'ghp_z', FF_DAEMON_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 'a', NODE_OPTIONS: '--require evil.js' };
  const env = evalEnv({ ...base, CLAUDE_CODE_GIT_BASH_PATH: 'F:/ffw/tools/git/bin/bash.exe' }, '/runs/r1', 5);
  assert.equal(env.CLAUDE_CODE_GIT_BASH_PATH, undefined, "the workers' own bash, which a claude would hand this run's credential (w11616)");
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/h');
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'FF_DAEMON_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS']) assert.equal(env[k], undefined, k);
  assert.equal(env.FF_EVAL_CREDENTIAL, 'stdin');
  assert.equal(env.FF_EVAL_MAX_USD, '5');
  assert.equal(env.CLAUDE_CONFIG_DIR, path.join('/runs/r1', 'claude'));
  assert.deepEqual(credentialOf({ CLAUDE_CODE_OAUTH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b' }), { CLAUDE_CODE_OAUTH_TOKEN: 'a' });
  assert.deepEqual(credentialOf({ ANTHROPIC_API_KEY: 'b' }), { ANTHROPIC_API_KEY: 'b' });
  assert.equal(credentialOf({ PATH: 'x' }), undefined);
  assert.equal(maskSecret('a sk-ant-oat01-SECRET b sk-ant-oat01-SECRET', 'sk-ant-oat01-SECRET'), 'a [credential] b [credential]');
});

test('w8920: ff-eval reads its command line here; --dump and unknown options are refused', () => {
  const c = parseEvalArgs(['--max-usd', '7', 'promptEval', '--trials', '5', '--arm', 'today=brief.txt', '--json', 'out.json'], (f) => `text of ${f}`);
  assert.deepEqual(c.body, { script: 'promptEval', args: ['--trials', '5'], arms: [{ name: 'today', text: 'text of brief.txt' }], json: true, maxUsd: 7 });
  assert.equal(c.jsonOut, 'out.json');
  assert.throws(() => parseEvalArgs(['promptEval', '--dump', 'x']), /--dump calls no model/);
  assert.throws(() => parseEvalArgs(['--nope', 'promptEval']), /unknown option/);
  assert.throws(() => parseEvalArgs([]), /usage/);
});

/** A stand-in FF Factory install: the real preload behind a recorder of its starting state, and a fake promptEval. */
function fakeInstall(obs: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-eval-root-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  // The preload: what the process started with (its environment block and argv, before it reads stdin), then the real one.
  fs.writeFileSync(
    path.join(root, 'scripts', 'evalToken.ts'),
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(path.join(obs, 'start.json'))}, JSON.stringify({ env: process.env, argv: process.argv, execArgv: process.execArgv, cwd: process.cwd() }));\nawait import(${JSON.stringify(url(path.join(REPO, 'scripts', 'evalToken.ts')))});\n`,
  );
  fs.writeFileSync(
    path.join(root, 'scripts', 'promptEval.ts'),
    `import fs from 'node:fs';
import { evalSpent } from ${JSON.stringify(url(path.join(REPO, 'scripts', 'evalSpend.ts')))};
const a = process.argv.slice(2);
const get = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : undefined);
const mode = get('--model');
const secret = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '';
const arm = get('--arm');
fs.writeFileSync(${JSON.stringify(path.join(obs, 'script.json'))}, JSON.stringify({ secret, argv: process.argv, cwd: process.cwd(), arm: arm ? fs.readFileSync(arm.slice(arm.indexOf('=') + 1), 'utf8') : undefined, cap: process.env.FF_EVAL_MAX_USD }));
// a file of its own in its folder, with the credential in it: the folder goes when the run ends
fs.writeFileSync('scratch.txt', secret);
if (mode === 'ok') {
  await evalSpent(0.5, { in: 10, out: 20, cr: 30, cw: 40 }, 'claude-opus-5-5');
  await evalSpent(0.25, { in: 1, out: 2, cr: 3, cw: 4 }, 'claude-opus-5-5');
  console.log('S1 5/5, and the credential is ' + secret);
  console.error('stderr line ' + secret);
  const j = get('--json');
  if (j) fs.writeFileSync(j, JSON.stringify({ results: { S1: 5 }, leak: secret }));
  process.exit(0);
}
if (mode === 'runaway') setInterval(() => process.send({ evalSpent: { usd: 1, in: 1, out: 1, cr: 0, cw: 0, model: 'claude-opus-5-5' } }), 20);
if (mode === 'hang') setInterval(() => {}, 1000);
`,
  );
  return root;
}

async function harness(t: { after: (f: () => void) => void }, o: { maxRunMs?: number; credential?: string | null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-eval-'));
  const obs = path.join(dir, 'obs');
  fs.mkdirSync(obs);
  const root = fakeInstall(obs);
  const runs = path.join(dir, 'runs');
  const secret = `sk-ant-oat01-${randomBytes(24).toString('hex')}`;
  const charged: { caller: Caller; r: EvalResult }[] = [];
  const handlers = evalRunsRpcHandlers({
    dir: runs,
    root,
    credential: (s) => (s === 'worker-1' && o.credential !== null ? credentialOf({ CLAUDE_CODE_OAUTH_TOKEN: o.credential ?? secret }) : undefined),
    charge: (caller, r) => charged.push({ caller, r }),
    env: testChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: secret, ANTHROPIC_API_KEY: secret }),
    ...(o.maxRunMs ? { maxRunMs: o.maxRunMs } : {}),
  });
  const key = randomBytes(32);
  const rpc = new DaemonRpc({ key, infoFile: path.join(dir, 'rpc.json'), handlers, bodyLimits: { 'eval/run': EVAL_BODY_LIMIT } });
  await rpc.start();
  t.after(() => {
    rpc.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  // The worker's shell: no credential of any kind, only the daemon's address and its session's token.
  const shellEnv: Record<string, string> = {};
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) if (process.env[k]) shellEnv[k] = process.env[k]!;
  shellEnv[RPC_ENV] = path.join(dir, 'rpc.json');
  shellEnv[TOKEN_ENV] = makeToken(key, { session: 'worker-1', sandbox: 'agent11' });
  const cli = (args: string[], env = shellEnv) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const p = spawn(process.execPath, [path.join(HERE, 'evalCli.ts'), ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (c) => (out += c));
      p.stderr.on('data', (c) => (err += c));
      p.on('exit', (code) => resolve({ code, out, err }));
    });
  return { dir, obs, runs, secret, charged, handlers, cli, shellEnv };
}

/** Every file under `dir`, read as text. */
const allText = (dir: string): string => {
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'))
    .join('\n');
};

test('w8920: the credential reaches the eval only on its stdin: never its env block, argv, a file left behind, the shell or the answer', async (t) => {
  const h = await harness(t);
  const brief = path.join(h.dir, 'brief.txt');
  fs.writeFileSync(brief, 'the brief under test');
  const out = path.join(h.dir, 'out', 'result.json');
  const r = await h.cli(['--max-usd', '3', 'promptEval', '--model', 'ok', '--trials', '1', '--arm', `today=${brief}`, '--json', out]);
  assert.equal(r.code, 0, r.err);
  // The eval had the credential in its memory (the stdin route works) ...
  const script = JSON.parse(fs.readFileSync(path.join(h.obs, 'script.json'), 'utf8')) as { secret: string; argv: string[]; arm: string; cap: string };
  assert.equal(script.secret, h.secret);
  assert.equal(script.arm, 'the brief under test');
  assert.equal(script.cap, '3');
  // ... but not in the environment block or the command line it started with, though the daemon's own environment had it.
  const start = fs.readFileSync(path.join(h.obs, 'start.json'), 'utf8');
  assert.ok(!start.includes(h.secret), 'the starting environment and argv carry no credential');
  const s = JSON.parse(start) as { env: Record<string, string>; argv: string[]; execArgv: string[] };
  assert.equal(s.env.FF_EVAL_CREDENTIAL, 'stdin');
  assert.equal(s.env.ANTHROPIC_API_KEY, undefined);
  assert.ok(!JSON.stringify(script.argv).includes(h.secret));
  // It ran from the install's code, not the caller's checkout.
  assert.ok(s.execArgv.some((a) => a.includes('ff-eval-root-')), s.execArgv.join(' '));
  // Nothing it wrote is left: its folder is gone.
  assert.deepEqual(fs.existsSync(h.runs) ? fs.readdirSync(h.runs) : [], []);
  // What the worker got: its output and the --json result, with the credential masked, and the spend line.
  assert.ok(r.out.includes('S1 5/5, and the credential is [credential]'), r.out);
  assert.ok(r.err.includes('stderr line [credential]'), r.err);
  assert.match(r.err, /2 model call\(s\), \$0\.75 of a \$3 cap/);
  const written = fs.readFileSync(out, 'utf8');
  assert.equal((JSON.parse(written) as { leak: string }).leak, '[credential]');
  for (const [what, text] of [['stdout', r.out], ['stderr', r.err], ['what ff-eval wrote', allText(path.join(h.dir, 'out'))], ['the runs folder', allText(h.runs)]] as const) assert.ok(!text.includes(h.secret), `${what} carries no credential`);
  // The worker's shell never had it either.
  assert.ok(!JSON.stringify(h.shellEnv).includes(h.secret));
  // Charged to the caller's session: what the eval reported, by model.
  assert.equal(h.charged.length, 1);
  assert.equal(h.charged[0].caller.session, 'worker-1');
  assert.equal(h.charged[0].r.spend.usd, 0.75);
  assert.equal(h.charged[0].r.spend.calls, 2);
  assert.deepEqual(h.charged[0].r.spend.models['claude-opus-5-5'], { usd: 0.75, in: 11, out: 22, cr: 33, cw: 44 });
});

test('w8920: the cap ends a run that ignores it, and the spend up to then is charged', async (t) => {
  const h = await harness(t);
  const r = await h.cli(['--max-usd', '3', 'promptEval', '--model', 'runaway']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /stopped at its cap/);
  assert.equal(h.charged.length, 1);
  assert.ok(h.charged[0].r.spend.usd >= 3 && h.charged[0].r.spend.usd < 6, String(h.charged[0].r.spend.usd));
  assert.equal(h.charged[0].r.stopped, 'cap');
});

test('w8920: the time limit ends a run; one run per session; no credential, no run', async (t) => {
  const h = await harness(t, { maxRunMs: 1500 });
  const caller = { session: 'worker-1' };
  const first = h.handlers['eval/run'](caller, { script: 'promptEval', args: ['--model', 'hang'] }) as Promise<EvalResult>;
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(Promise.resolve(h.handlers['eval/run'](caller, { script: 'promptEval', args: ['--model', 'hang'] })), (e: unknown) => e instanceof RpcRefused && e.status === 409);
  const done = await first;
  assert.equal(done.stopped, 'time');
  assert.equal(h.charged.length, 0, 'nothing spent, nothing charged');
  await assert.rejects(Promise.resolve(h.handlers['eval/run']({ session: 'someone-else' }, { script: 'promptEval', args: [] })), (e: unknown) => e instanceof RpcRefused && e.status === 403);
  // A dropped call ends its run.
  const ctl = new AbortController();
  const dropped = h.handlers['eval/run'](caller, { script: 'promptEval', args: ['--model', 'hang'] }, ctl.signal) as Promise<EvalResult>;
  setTimeout(() => ctl.abort(), 200);
  assert.equal((await dropped).stopped, 'caller');
});

test('w8920: ff-eval outside an agent\'s shell, and a refused script, say so and exit 2', async (t) => {
  const h = await harness(t);
  const none = await h.cli(['promptEval'], { PATH: process.env.PATH ?? '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) });
  assert.equal(none.code, 2);
  assert.match(none.err, /no daemon to ask/);
  const bad = await h.cli(['build', '--all']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /no eval "build"/);
});
