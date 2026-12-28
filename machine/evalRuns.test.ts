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
import { CEILING_USD, DEFAULT_MAX_USD, EVAL_BODY_LIMIT, credentialOf, evalEnv, evalRunsRpcHandlers, maskSecret, readEvalRequest, signInRefusalOf, signInSecrets, type EvalResult } from './evalRuns.ts';
import { exitCodeOf, parseEvalArgs } from './evalCli.ts';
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
  for (const args of [[], ['--context', 'handOff'], ['--context', 'resume'], ['--long', '90000']]) assert.deepEqual(readEvalRequest({ script: 'moveTrial', args }).args, args);
  for (const args of [['--context'], ['--gemini', 'neon'], ['--import', 'evil.mjs'], ['--context', 'resume', '--long', '5'], ['handOff']]) refused({ script: 'moveTrial', args }, /one of them/);
  refused({ script: 'moveTrial', args: ['--context', 'off'] }, /handOff or resume/);
  for (const n of ['0', '-1', '200001', '1e5', '9999999']) refused({ script: 'moveTrial', args: ['--long', n] }, /1 to 200000/);
  refused({ script: 'moveTrial', json: true }, /no --json/);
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
  // w11759: the move trial's stand-in, which prints both sign-ins it got, whole and in parts, and leaves one in a file.
  fs.writeFileSync(
    path.join(root, 'scripts', 'moveTrialEval.ts'),
    `import fs from 'node:fs';
const { CLAUDE_CODE_OAUTH_TOKEN: claude = '', FF_TRIAL_AGY_SIGNIN: google = '', FF_TRIAL_AGY: agy } = process.env;
fs.writeFileSync(${JSON.stringify(path.join(obs, 'script.json'))}, JSON.stringify({ claude, google, agy, argv: process.argv.slice(2) }));
fs.writeFileSync('scratch.txt', google);
if (process.argv.includes('200000')) await new Promise((r) => setTimeout(r, 60000));
const b64 = Object.values(JSON.parse(google).files)[0];
const text = Buffer.from(b64, 'base64').toString('utf8');
console.log(['KEPT', claude, google, b64, text, JSON.parse(text).token.refresh_token].join(' | '));
console.error(google);
console.log('RESULT: everything kept');
`,
  );
  return root;
}

/** A Google sign-in as the vault keeps it (server/usage.ts). */
const googleSignIn = () => {
  const refresh = `1//0g${randomBytes(24).toString('hex')}`;
  const file = Buffer.from(JSON.stringify({ token: { refresh_token: refresh }, type: 'user' })).toString('base64');
  return { refresh, file, bundle: JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': file } }) };
};

async function harness(t: { after: (f: () => void) => void }, o: { maxRunMs?: number; credential?: string | null; agySignIn?: (caller: Caller, script: string) => Promise<string>; agyPath?: string; signInRefusal?: string | null | (() => string | undefined); left?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-eval-'));
  const obs = path.join(dir, 'obs');
  fs.mkdirSync(obs);
  const root = fakeInstall(obs);
  const runs = path.join(dir, 'runs');
  if (o.left) {
    fs.mkdirSync(path.join(runs, o.left), { recursive: true });
    fs.writeFileSync(path.join(runs, o.left, 'x'), 'old');
  }
  const secret = `sk-ant-oat01-${randomBytes(24).toString('hex')}`;
  const charged: { caller: Caller; r: EvalResult }[] = [];
  const handlers = evalRunsRpcHandlers({
    dir: runs,
    root,
    credential: (s) => (s === 'worker-1' && o.credential !== null ? credentialOf({ CLAUDE_CODE_OAUTH_TOKEN: o.credential ?? secret }) : undefined),
    charge: (caller, r) => charged.push({ caller, r }),
    env: testChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: secret, ANTHROPIC_API_KEY: secret }),
    ...(o.maxRunMs ? { maxRunMs: o.maxRunMs } : {}),
    ...(o.agySignIn ? { agySignIn: o.agySignIn } : {}),
    ...(o.signInRefusal === null ? {} : { signInRefusal: () => (typeof o.signInRefusal === 'function' ? o.signInRefusal() : (o.signInRefusal ?? undefined)) }),
    agyPath: () => o.agyPath,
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

test('w11759: moveTrial gets both sign-ins, only on its stdin, and the worker sees neither, whole or in parts', async (t) => {
  const g = googleSignIn();
  const asked: string[] = [];
  const h = await harness(t, { agyPath: '/tools/agy', agySignIn: async (c, script) => (asked.push(`${c.session} ${script}`), g.bundle) });
  fs.mkdirSync(path.join(h.runs, 'left-by-a-stopped-daemon'), { recursive: true });
  fs.writeFileSync(path.join(h.runs, 'left-by-a-stopped-daemon', 'x'), 'old');
  const r = await h.cli(['moveTrial', '--context', 'resume']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(asked, ['worker-1 moveTrial']);
  const got = JSON.parse(fs.readFileSync(path.join(h.obs, 'script.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(got, { claude: h.secret, google: g.bundle, agy: '/tools/agy', argv: ['--context', 'resume'] });
  const start = fs.readFileSync(path.join(h.obs, 'start.json'), 'utf8');
  for (const [what, secret] of [['the Claude token', h.secret], ['the sign-in', g.bundle], ['its file', g.file], ['its refresh token', g.refresh]]) {
    assert.ok(!start.includes(secret) && !start.includes(JSON.stringify(secret).slice(1, -1)), `${what} is not in the starting environment or argv`);
    for (const text of [r.out, r.err]) assert.ok(!text.includes(secret), `${what} is masked`);
  }
  assert.match(r.out, /^KEPT( \| \[credential\]){5}$/m);
  assert.deepEqual(fs.readdirSync(h.runs), [], 'its folder is gone, and so is one an earlier run left');
});

test('w11759: no other eval asks for the Google sign-in, and without one moveTrial does not run', async (t) => {
  let asked = 0;
  const other = await harness(t, { agyPath: '/tools/agy', agySignIn: async () => (asked++, googleSignIn().bundle) });
  await other.cli(['promptEval', '--model', 'ok']);
  assert.equal(asked, 0);
  assert.ok(!fs.readFileSync(path.join(other.obs, 'start.json'), 'utf8').includes('FF_TRIAL_AGY'));

  const ran = (h: Awaited<ReturnType<typeof harness>>) => fs.existsSync(path.join(h.obs, 'start.json'));
  const refusing = await harness(t, { agyPath: '/tools/agy', agySignIn: async () => { throw new RpcRefused('the portal gives none: no open request', 503); } });
  const r = await refusing.cli(['moveTrial']);
  assert.equal(r.code, 2);
  assert.match(r.err, /no open request/);
  assert.ok(!ran(refusing));
  // The refused call left the session free to ask again.
  assert.match((await refusing.cli(['moveTrial'])).err, /no open request/);

  const noAgy = await harness(t, { agySignIn: async () => (asked++, googleSignIn().bundle) });
  assert.match((await noAgy.cli(['moveTrial'])).err, /not in place yet/);
  assert.equal(asked, 0);
  assert.ok(!ran(noAgy));
});

test('w11759: a machine where a worker could read the run folder is refused before the portal is asked', async (t) => {
  let asked = 0;
  const agySignIn = async () => (asked++, googleSignIn().bundle);
  const open = await harness(t, { agyPath: '/tools/agy', agySignIn, signInRefusal: 'the read fence is not enforced' });
  const r = await open.cli(['moveTrial']);
  assert.equal(r.code, 2);
  assert.match(r.err, /does not run here: the read fence is not enforced/);
  // A daemon that does not say is refused too.
  const silent = await harness(t, { agyPath: '/tools/agy', agySignIn, signInRefusal: null });
  assert.match((await silent.cli(['moveTrial'])).err, /does not run here/);
  assert.equal(asked, 0);
  for (const h of [open, silent]) assert.ok(!fs.existsSync(path.join(h.obs, 'start.json')));
  // The other evals hold no Google sign-in and run as before.
  assert.equal((await open.cli(['promptEval', '--model', 'ok'])).code, 0);
});

test('w11759: only a Windows machine with both fences on may hold the sign-ins', () => {
  assert.equal(signInRefusalOf('win32', true, true), undefined);
  // `worker_fence off` leaves the read fence saying on, and its labels stop no unfenced worker.
  assert.match(signInRefusalOf('win32', false, true)!, /worker fence is off/);
  assert.match(signInRefusalOf('win32', true, false)!, /read fence is not enforced/);
  for (const p of ['darwin', 'linux']) assert.match(signInRefusalOf(p, true, true)!, /Windows machines only/);
});

test('w11759: a fence turned off in the middle of a trial ends it and removes its folder', async (t) => {
  let off = false;
  const h = await harness(t, { agyPath: '/tools/agy', agySignIn: async () => googleSignIn().bundle, signInRefusal: () => (off ? 'the read fence is not enforced' : undefined) });
  const run = h.handlers['eval/run']({ session: 'worker-1' }, { script: 'moveTrial', args: ['--long', '200000'] }) as Promise<EvalResult>;
  for (let i = 0; i < 400 && !fs.existsSync(path.join(h.obs, 'script.json')); i++) await new Promise((r) => setTimeout(r, 50));
  off = true;
  const r = await run;
  assert.equal(r.stopped, 'fence');
  assert.equal(exitCodeOf(r), 2);
  assert.deepEqual(fs.readdirSync(h.runs), []);
});

test('w11759: what a stopped daemon left is removed when the daemon starts, with no run asked for', async (t) => {
  const h = await harness(t, { left: 'left-by-a-stopped-daemon' });
  for (let i = 0; i < 100 && fs.readdirSync(h.runs).length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(h.runs), []);
});

test('w11759: a move trial that did not reach its result is exit code 2, never "something was lost"', () => {
  const done = { script: 'moveTrial', code: 1, stdout: 'LOST | x\nRESULT: 1 lost\n' };
  assert.equal(exitCodeOf(done), 1);
  assert.equal(exitCodeOf({ ...done, code: 0, stdout: 'RESULT: everything kept\n' }), 0);
  assert.equal(exitCodeOf({ ...done, stdout: 'LOST | x\n' }), 2);
  assert.equal(exitCodeOf({ ...done, stopped: 'time' }), 2);
  assert.equal(exitCodeOf({ ...done, code: null }), 2);
  assert.equal(exitCodeOf({ script: 'promptEval', code: null, stdout: '' }), 1);
  assert.equal(exitCodeOf({ script: 'promptEval', code: 3, stdout: '', stopped: 'cap' }), 3);
});

test('w11759: every secret in a Google sign-in is masked, whatever its shape', () => {
  const g = googleSignIn();
  const s = signInSecrets(g.bundle);
  for (const want of [g.bundle, g.file, g.refresh, Buffer.from(g.file, 'base64').toString('utf8')]) assert.ok(s.includes(want));
  assert.deepEqual(signInSecrets('not json at all'), ['not json at all']);
});
