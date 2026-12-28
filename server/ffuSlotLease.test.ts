import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  FFU_BROKER_MAX_WAIT_MIN,
  FFU_BROKER_SLACK_MS,
  FFU_SLOT_RPC_OWNED,
  FFU_BROKER_LOCK_BUSY,
  abortableSleep,
  killProcessTree,
  armRunWatchdog,
  RUN_WATCHDOG_SCRIPT,
  FFU_RUN_LIMIT_VAR,
  FFU_RUN_LIMIT_MARGIN_MS,
  brokeredDeadlineMs,
  brokeredTake,
  ffuSlotRpcHandler,
  whereCargoHome,
  FFU_SLOT_LEASE_VAR,
  brokeredSlotArgs,
  DAEMON_BACK_MS,
  brokerWanted,
  cargoHomeFor,
  envLines,
  ffuSlotBrokered,
  ffuSlotMain,
  readSlotState,
  realFfuSlotDeps,
  releaseSlot,
  rpcBrokerCall,
  runFfuSlotBrokered,
  slotLeaseCargoHome,
  slotOfEnvLines,
  takeSlot,
  type BrokeredAnswer,
  type FfuSlotDeps,
} from '../machine/ffuSlots.ts';
import { DaemonRpc, RPC_ENV, RpcRefused, RpcTimedOut, RpcUnavailable, TOKEN_ENV, loadRpcKey, makeToken, rpcCallLong } from '../machine/daemonRpc.ts';
import { slotOwnedTop } from '../machine/slotFence.ts';
import { DaemonWrites } from '../machine/slotCaches.ts';
import { MEDIUM_AGENT_VAR } from '../machine/mediumFolders.ts';
import { fencedPs } from './testProcs.ts';

// w5616 (lothsahn: "Lease one ffu slot to an FFU worker when it starts, writable by that worker only"), its first stage:
// under daemon.json ffuSlotLease "on" the daemon runs a sandbox worker's take, release and sweep (the `ffu/slot` call), and
// each slot builds with a CARGO_HOME of its own.

const NOW = Date.now();
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));
const fwd = (p: string) => p.split(path.sep).join('/');

function git(args: string[], cwd?: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const tmp = (t: { after: (fn: () => void) => void }, name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ff-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};

/** An install folder and an "origin" ffu repo with main (as server/ffuSlots.test.ts's world). */
function world(t: { after: (fn: () => void) => void }) {
  const base = tmp(t, 'w5616-lease');
  const work = path.join(base, 'src');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'main'], work);
  git(['config', 'user.email', 't@example.com'], work);
  git(['config', 'user.name', 't'], work);
  fs.writeFileSync(path.join(work, 'Cargo.toml'), '[workspace]\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'one'], work);
  const remote = path.join(base, 'origin.git');
  git(['clone', '-q', '--bare', work, remote]);
  const root = path.join(base, 'install');
  fs.mkdirSync(root);
  return { root, remote };
}

function deps(root: string, session: string, o: { live?: string[]; lease?: boolean; env?: NodeJS.ProcessEnv } = {}): FfuSlotDeps & { out: string[]; said: string[] } {
  const out: string[] = [];
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session, ...(o.lease ? { [FFU_SLOT_LEASE_VAR]: 'on' } : {}), ...o.env });
  return {
    ...real,
    max: 2,
    facts: { at: new Date(NOW).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: o.live ?? [session], resumable: [], open: [], closed: [] } as FfuSlotDeps['facts'],
    freeGB: () => 500,
    write: (s) => void out.push(s),
    say: (s) => void said.push(s),
    out,
    said,
  };
}

test('w5616: under the lease each slot builds with its own CARGO_HOME, recorded on the slot and exported by take and where; off, the machine one as before', (t) => {
  const { root, remote } = world(t);
  const shared = path.join(root, 'cache', 'cargo');
  const a = { ...deps(root, 'aaaa1111', { lease: true }), cargoHome: shared };
  assert.equal(a.lease, true, `${FFU_SLOT_LEASE_VAR}=on sets the lease`);
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0].cargoHome, fwd(slotLeaseCargoHome(root, 'slot1')), "the slot records its own home, not the taker's");
  assert.equal(cargoHomeFor(a, 'slot1'), slotLeaseCargoHome(root, 'slot1'));
  assert.equal(ffuSlotMain(['where'], a), 0);
  assert.ok(a.out.join('').includes(`export CARGO_HOME='${fwd(slotLeaseCargoHome(root, 'slot1'))}'`), a.out.join(''));
  assert.equal(slotLeaseCargoHome(root, 'slot1'), path.join(root, 'ffu-sandboxes', 'slot1', 'cargo'), "beside the slot's checkout and target");

  // A Medium agent keeps its own home under the lease too (w5947).
  assert.equal(cargoHomeFor({ ...a, medium: 'warn' }, 'slot1'), undefined);
  // Off: the machine one, as before.
  const off = { ...deps(root, 'bbbb2222'), cargoHome: shared };
  assert.equal(off.lease, undefined);
  assert.equal(cargoHomeFor(off, 'slot1'), shared);
  assert.deepEqual(releaseSlot(a), ['slot1']);
});

test("w5616: under the lease no slot is preferred for the taker's home (every slot has its own); the warmest free one goes, as with no home known", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...deps(root, 'aaaa1111', { lease: true, live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotA') };
  const b = { ...deps(root, 'bbbb2222', { lease: true, live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotB'), now: () => Date.now() + 60_000 };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  // slot1 as a take before the lease left it: built with slotA's home. Off, that would send this taker there; under it, slot2 (used last) goes.
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8')) as { slots: { id: string; cargoHome?: string }[] };
  st.slots.find((s) => s.id === 'slot1')!.cargoHome = fwd(home('slotA'));
  fs.writeFileSync(file, JSON.stringify(st));
  const c = { ...deps(root, 'cccc3333', { lease: true, live: ['cccc3333'] }), cargoHome: home('slotA'), now: () => Date.now() + 120_000 };
  assert.equal(takeSlot(c, { remote }), 'slot2');
  assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/, 'its own home built it');
});

test('w5616: the ffu/slot body becomes only take, release or sweep with checked values; anything else is refused', () => {
  assert.deepEqual(brokeredSlotArgs({ cmd: 'take' }), ['take']);
  assert.deepEqual(brokeredSlotArgs({ cmd: 'take', branch: 'w5616-x/y', base: 'main', wait: 9 }), ['take', '--branch', 'w5616-x/y', '--base', 'main', '--wait', '9']);
  assert.deepEqual(brokeredSlotArgs({ cmd: 'take', wait: 0 }), ['take'], 'no wait: a plain take');
  assert.deepEqual(brokeredSlotArgs({ cmd: 'release', slot: 'slot12' }), ['release', '--slot', 'slot12']);
  assert.deepEqual(brokeredSlotArgs({ cmd: 'release', branch: 'feat' }), ['release', '--branch', 'feat']);
  assert.deepEqual(brokeredSlotArgs({ cmd: 'sweep' }), ['sweep']);
  const refused: Record<string, unknown>[] = [
    {},
    { cmd: 'list' },
    { cmd: 'where' },
    { cmd: 'toString' },
    { cmd: 'take', slot: 'slot1' },
    { cmd: 'sweep', branch: 'x' },
    { cmd: 'take', root: '/elsewhere' },
    { cmd: 'take', branch: '--upload-pack=evil' },
    { cmd: 'take', branch: '-x' },
    { cmd: 'take', branch: 'a..b' },
    { cmd: 'take', branch: 'a b' },
    { cmd: 'take', branch: 'a;rm' },
    { cmd: 'take', branch: 7 },
    { cmd: 'take', branch: 'x'.repeat(201) },
    { cmd: 'take', wait: -1 },
    { cmd: 'take', wait: 1.5 },
    { cmd: 'take', wait: '9' },
    { cmd: 'take', wait: FFU_BROKER_MAX_WAIT_MIN + 1 },
    { cmd: 'release', slot: '../slot1' },
    { cmd: 'release', slot: 'repo' },
  ];
  for (const b of refused) assert.throws(() => brokeredSlotArgs(b), Error, JSON.stringify(b));
});

test('w5616: only a sandbox worker under the lease asks the daemon, and only for take, release and sweep', () => {
  const env = { [FFU_SLOT_LEASE_VAR]: 'on', [RPC_ENV]: '/x/rpc.json', [TOKEN_ENV]: 't' };
  assert.equal(brokerWanted(['take', '--branch', 'b'], env, {}), true);
  assert.equal(brokerWanted(['release'], env, {}), true);
  assert.equal(brokerWanted(['sweep'], env, {}), true);
  assert.equal(brokerWanted(['where'], env, {}), false, 'where and list write nothing: they stay here');
  assert.equal(brokerWanted(['list'], env, {}), false);
  assert.equal(brokerWanted(['take'], env, { medium: 'warn' }), false, 'a Medium agent has no sandbox: it runs ffu-slot itself');
  assert.equal(brokerWanted(['take'], { ...env, [FFU_SLOT_LEASE_VAR]: 'run' }, {}), false, "the daemon's own run never asks the daemon");
  assert.equal(brokerWanted(['take'], { [FFU_SLOT_LEASE_VAR]: 'on' }, {}), false, 'no rpc: runs here');
  assert.equal(brokerWanted(['take'], { [RPC_ENV]: '/x', [TOKEN_ENV]: 't' }, {}), false, 'lease off');
});

test("w5616: a brokered take writes the daemon's slot with the worker's own lines; an unreachable or lease-off daemon runs it here; a refusal or a lost answer does not", async (t) => {
  const root = tmp(t, 'w5616-broker');
  const run = async (argv: string[], answer: BrokeredAnswer | Error) => {
    const d = deps(root, 'aaaa1111', { lease: true });
    const asked: { body: Record<string, unknown>; ms: number }[] = [];
    let locals = 0;
    const code = await ffuSlotBrokered(
      argv,
      d,
      async (body, ms) => {
        asked.push({ body, ms });
        if (answer instanceof Error) throw answer;
        return answer;
      },
      () => (locals++, 42),
    );
    return { code, d, asked, locals };
  };
  const took = await run(['take', '--branch', 'feat', '--wait', '9'], { code: 0, slot: 'slot3', say: 'ffu-slot: made slot3: its first build is cold\n' });
  assert.equal(took.code, 0);
  assert.deepEqual(took.asked, [{ body: { cmd: 'take', branch: 'feat', wait: 9 }, ms: 9 * 60_000 + FFU_BROKER_SLACK_MS }]);
  assert.equal(took.d.out.join(''), envLines(root, 'slot3', slotLeaseCargoHome(root, 'slot3')));
  assert.match(took.d.said.join(''), /made slot3/);
  assert.equal(took.locals, 0);

  const none = await run(['take'], { code: 4, say: 'ffu-slot: all 2 ffu slots are held\n' });
  assert.equal(none.code, 4, "the daemon's exit code");
  assert.equal(none.d.out.join(''), '', 'no lines without a slot');

  const rel = await run(['release', '--slot', 'slot2'], { code: 0, say: 'ffu-slot: released slot2\n' });
  assert.deepEqual(rel.asked[0].body, { cmd: 'release', slot: 'slot2' });

  for (const e of [new RpcUnavailable('no daemon rpc'), new RpcRefused('ffu/slot: daemon.json ffuSlotLease is off', 409), new RpcRefused('no such call', 404)]) {
    const r = await run(['take'], e);
    assert.equal(r.code, 42, `${e.message}: the local run's code`);
    assert.equal(r.locals, 1);
    assert.match(r.d.said.join(''), /running it here/);
  }
  for (const e of [new RpcRefused('ffu/slot: not a branch name', 400), new RpcRefused('only a sandbox worker', 403), new RpcTimedOut('no answer within 54 min')]) {
    const r = await run(['take'], e);
    assert.equal(r.code, 3, e.message);
    assert.equal(r.locals, 0, `${e.message}: not run here as well`);
  }
  // w11592: where only the daemon may write in the slots' folder, a local run cannot work: the ask is repeated until it is back.
  const away = async (answers: (BrokeredAnswer | Error)[], argv = ['take', '--branch', 'feat']) => {
    let at = NOW;
    const d = { ...deps(root, 'aaaa1111', { lease: true }), now: () => at };
    let asked = 0;
    const code = await ffuSlotBrokered(
      argv,
      d,
      async () => {
        const a = answers[Math.min(asked++, answers.length - 1)]!;
        if (a instanceof Error) throw a;
        return a;
      },
      () => assert.fail('not run here'),
      async (ms) => void (at += ms),
      undefined,
      () => true,
    );
    return { code, asked, said: d.said.join(''), waited: at - NOW };
  };
  const gone = new RpcUnavailable('no daemon rpc');
  const back = await away([gone, new RpcRefused('no such call', 404), { code: 0, slot: 'slot3', say: '' }]);
  assert.deepEqual([back.code, back.asked], [0, 3]);
  assert.equal(back.said.match(/only it may write in/g)?.length, 1, 'said once');
  assert.deepEqual([(await away([gone, { code: 0, say: '' }], ['release'])).code, (await away([new RpcRefused('bad', 400)])).code], [0, 3]);
  const never = await away([gone]);
  assert.deepEqual([never.code, never.waited], [3, DAEMON_BACK_MS]);
  assert.match(never.said, /Nothing was changed; run the same command again later/);
  const lost = await run(['take'], new RpcTimedOut('the daemon dropped ffu/slot before answering'));
  assert.match(lost.d.said.join(''), /ffu-slot where/, 'a lost answer says how to find the slot it may have given');
});

test("w7864: the daemon's run of ffu-slot gets none of the compile cache's variables, whatever the daemon's own environment says", async (t) => {
  const dir = tmp(t, 'w7864-child');
  const script = path.join(dir, 'fake-ffu-slot.mjs');
  fs.writeFileSync(
    script,
    `const e = Object.keys(process.env).filter((n) => /^FF_SCCACHE|^FF_COMPILE_CACHE_/i.test(n));\n` +
      `process.stderr.write(JSON.stringify({ cache: e, keep: process.env.FF_KEEP_ME ?? null }));\n` +
      `process.stdout.write("export FFU_SLOT='slot1'\\n");\n`,
  );
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, { FF_SCCACHE: '/s/sccache', FF_SCCACHE_PORT: '4400', FF_SCCACHE_SLOT_PORTS: '1:4701', FF_COMPILE_CACHE_URL: 'http://h:1', FF_COMPILE_CACHE_DIR: '/c', FF_COMPILE_CACHE_GB: '5', FF_COMPILE_CACHE_CARGO_ENV: '{}', FF_KEEP_ME: 'yes' });
  const a = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'facts.json'), max: 3, session: 'aaaa1111', argv: ['take'], script });
  assert.equal(a.code, 0);
  assert.deepEqual(JSON.parse(a.say), { cache: [], keep: 'yes' });
});

test("w5616: the daemon's run of ffu-slot gets the caller's session and the lease's 'run', never the daemon's rpc token, a Medium mark or a pinned Rust", async (t) => {
  const dir = tmp(t, 'w5616-child');
  const script = path.join(dir, 'fake-ffu-slot.mjs');
  fs.writeFileSync(
    script,
    `const k = ['FF_SESSION_ID','${FFU_SLOT_LEASE_VAR}','${RPC_ENV}','${TOKEN_ENV}','${MEDIUM_AGENT_VAR}','FF_PINNED_RUST_BIN','FF_WORKER_ROOT','FF_FFU_SLOTS_MAX'];\n` +
      `process.stderr.write(JSON.stringify({ argv: process.argv.slice(2), env: Object.fromEntries(k.map((n) => [n, process.env[n] ?? null])) }));\n` +
      `process.stdout.write("export FFU_SLOT='slot7'\\nexport FFU_DIR='/x'\\n");\n` +
      `process.exit(process.argv[2] === 'take' ? 0 : 4);\n`,
  );
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, { [RPC_ENV]: '/daemon/rpc.json', [TOKEN_ENV]: 'daemon-token', [MEDIUM_AGENT_VAR]: 'on', FF_PINNED_RUST_BIN: '/rust/bin', FF_SESSION_ID: 'daemon-m5' });
  const a = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'facts.json'), max: 3, session: 'aaaa1111', argv: ['take', '--branch', 'feat'], script });
  assert.equal(a.code, 0);
  assert.equal(a.slot, 'slot7');
  const seen = JSON.parse(a.say) as { argv: string[]; env: Record<string, string | null> };
  assert.deepEqual(seen.argv, ['take', '--branch', 'feat']);
  assert.deepEqual(seen.env, { FF_SESSION_ID: 'aaaa1111', [FFU_SLOT_LEASE_VAR]: 'run', [RPC_ENV]: null, [TOKEN_ENV]: null, [MEDIUM_AGENT_VAR]: null, FF_PINNED_RUST_BIN: null, FF_WORKER_ROOT: dir, FF_FFU_SLOTS_MAX: '3' });
  const b = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'facts.json'), max: 3, session: 'aaaa1111', argv: ['release'], script });
  assert.equal(b.code, 4, 'the exit code comes back');
  assert.equal(b.slot, undefined, 'only a take names a slot');
  assert.equal(slotOfEnvLines(envLines('/r', 'slot12', '/r/c')), 'slot12');
  assert.equal(slotOfEnvLines("export FFU_SLOT='../x'\n"), undefined);
});

/** Review w7827 note: the end-to-end test's own run limit (random per run, so a concurrent copy's sleeps never match this one's pattern), and the watchdog sleeps it left (pgrep, Mac and Linux). */
const E2E_RUN_LIMIT_MS = 1_000_000 + Math.floor(Math.random() * 9_000_000);
function e2eSleeps(): number[] {
  if (process.platform === 'win32') return [];
  const out = String(spawnSync('pgrep', ['-f', `^sleep ${E2E_RUN_LIMIT_MS / 1000}$`], { encoding: 'utf8' }).stdout ?? '');
  return out.split('\n').map(Number).filter((n) => n > 0);
}

test("w5616: a worker's release goes through the daemon's ffu/slot end to end (the real ffu-slot run for the token's session, not the worker's own)", async (t) => {
  const dir = tmp(t, 'w5616-e2e');
  const root = path.join(dir, 'install');
  fs.mkdirSync(path.join(root, 'ffu-sandboxes'), { recursive: true });
  // aaaa1111 holds slot1 (no checkout: nothing to keep); the worker below claims to be bbbb2222 in its own environment.
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'aaaa1111', usedAt: new Date().toISOString() }] }));
  const key = loadRpcKey(path.join(dir, 'secrets', 'daemon-rpc.key'));
  const calls: { session: string; argv: string[] }[] = [];
  // Review w7747 E: the daemon's own handler (ffuSlotRpcHandler, which machine/daemon.ts registers), not a copy of it.
  const rpc = new DaemonRpc({
    key,
    infoFile: path.join(dir, 'rpc', 'rpc.json'),
    handlers: {
      'ffu/slot': ffuSlotRpcHandler({
        root,
        leaseOn: () => true,
        factsFile: () => path.join(dir, 'no-facts.json'),
        checkoutPin: () => 'warn',
        sharedWrite: (f) => f(),
        seed: async () => '',
        log: () => {},
        // Review w7827 note: a limit of its own, so the watchdog's sleep is `sleep <limit>` and the test can find it (a
        // regression left two 46-minute sleeps behind on the reviewer's machine), check it went, and end any left.
        run: (o) => (calls.push({ session: o.session, argv: o.argv }), runFfuSlotBrokered({ ...o, max: 2, runLimitMs: E2E_RUN_LIMIT_MS })),
      }),
    },
  });
  await rpc.start();
  t.after(() => rpc.close());
  t.after(() => {
    for (const p of e2eSleeps()) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // gone
      }
    }
  });
  const env = { FF_WORKER_ROOT: root, FF_SESSION_ID: 'bbbb2222', [FFU_SLOT_LEASE_VAR]: 'on', [RPC_ENV]: path.join(dir, 'rpc', 'rpc.json'), [TOKEN_ENV]: makeToken(key, { session: 'aaaa1111', sandbox: 'slot2' }) };
  const d = deps(root, 'bbbb2222', { lease: true, env });
  let locals = 0;
  const code = await ffuSlotBrokered(['release'], d, rpcBrokerCall(env), () => (locals++, 9));
  assert.equal(code, 0, d.said.join(''));
  assert.equal(locals, 0);
  assert.deepEqual(calls, [{ session: 'aaaa1111', argv: ['release'] }]);
  assert.match(d.said.join(''), /released slot1/);
  assert.equal(readSlotState(root).slots[0].holder, undefined, "the token's session's slot was released");
  if (process.platform !== 'win32') {
    // Review w7827 note: the run ended, so its watchdog's sleep went with it (a TERM at exit), not left for the limit.
    const until = Date.now() + 5_000;
    while (e2eSleeps().length && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(e2eSleeps(), [], "the run's watchdog sleep outlived the run");
  }

  // A token with no sandbox (a Medium agent's, the daemon's own) is refused, and nothing runs here either.
  const medium = { ...env, [TOKEN_ENV]: makeToken(key, { session: 'cccc3333' }) };
  const m = deps(root, 'cccc3333', { lease: true, env: medium });
  assert.equal(await ffuSlotBrokered(['release'], m, rpcBrokerCall(medium), () => 9), 3);
  assert.match(m.said.join(''), /only a sandbox worker/);
});

test('w5616: rpcCallLong answers, refuses, says unreachable before anything was asked, and times out after', async (t) => {
  const dir = tmp(t, 'w5616-long');
  const key = loadRpcKey(path.join(dir, 'secrets', 'daemon-rpc.key'));
  const rpc = new DaemonRpc({
    key,
    infoFile: path.join(dir, 'rpc.json'),
    handlers: {
      'ffu/slot': async (_c, b) => {
        if (b.slow) await new Promise((r) => setTimeout(r, 400));
        if (b.no) throw new RpcRefused('lease off', 409);
        return { code: 0, echo: b.v };
      },
    },
  });
  await rpc.start();
  t.after(() => rpc.close());
  const env = { [RPC_ENV]: path.join(dir, 'rpc.json'), [TOKEN_ENV]: makeToken(key, { session: 'aaaa1111', sandbox: 'slot1' }) };
  assert.deepEqual(await rpcCallLong('ffu/slot', { v: 'x' }, env, 5_000), { ok: true, code: 0, echo: 'x' });
  await assert.rejects(rpcCallLong('ffu/slot', { no: true }, env, 5_000), (e: unknown) => e instanceof RpcRefused && e.status === 409);
  await assert.rejects(rpcCallLong('ffu/slot', { slow: true }, env, 100), RpcTimedOut);
  await assert.rejects(rpcCallLong('ffu/slot', {}, { [RPC_ENV]: path.join(dir, 'missing.json'), [TOKEN_ENV]: 't' }, 5_000), RpcUnavailable);
  await assert.rejects(rpcCallLong('ffu/slot', {}, { ...env, [TOKEN_ENV]: 'forged' }, 5_000), (e: unknown) => e instanceof RpcRefused && e.status === 403);
  rpc.close();
  await assert.rejects(rpcCallLong('ffu/slot', {}, env, 5_000), RpcUnavailable, 'a closed daemon: nothing was asked, so the worker may run it itself');
});

test("w5616: under the lease the warn watch skips each slot's own folder in ffu-sandboxes, never the shared clone, slots.json or the lock", () => {
  const root = path.resolve('/w');
  const top = path.join(root, 'ffu-sandboxes');
  const on = slotOwnedTop({ root, ffuSlotLease: true });
  const off = slotOwnedTop({ root });
  for (const n of ['slot1', 'slot12']) {
    assert.equal(on(top, n), true, n);
    assert.equal(off(top, n), false, `${n} with the lease off`);
  }
  for (const n of ['repo', 'slots.json', '.lock', '.lock-line', 'hooks', 'slot1x', 'slot']) assert.equal(on(top, n), false, n);
  assert.equal(on(path.join(root, 'cache'), 'slot1'), false, 'only in ffu-sandboxes');
});

// ---------------------------------------------------------------- review w7747 of #1855 (findings A to E)

/** The daemon's ffu/slot handler with recording fakes around it. */
function handlerProbe(o: { leaseOn?: boolean; run?: Parameters<typeof ffuSlotRpcHandler>[0]['run']; seed?: (id: string) => Promise<string>; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; heldSlots?: (session: string) => string[] } = {}) {
  const seen = { folders: [] as string[][], seeded: [] as string[], logs: [] as string[], runs: [] as { argv: string[]; session: string; timeoutMs?: number }[] };
  const h = ffuSlotRpcHandler({
    root: path.resolve('/w'),
    leaseOn: () => o.leaseOn ?? true,
    factsFile: () => '/w/facts.json',
    checkoutPin: () => 'warn',
    sharedWrite: (f, folders) => (seen.folders.push(folders), f()),
    seed: o.seed ?? (async (id) => (seen.seeded.push(id), `seeded ${id}`)),
    log: (l) => void seen.logs.push(l),
    waiterSince: () => undefined,
    ...(o.sleep ? { sleep: o.sleep } : {}),
    ...(o.heldSlots ? { heldSlots: o.heldSlots } : {}),
    run:
      o.run ??
      (async (r) => {
        seen.runs.push({ argv: r.argv, session: r.session, timeoutMs: r.timeoutMs });
        return { code: 0, ...(r.argv[0] === 'take' ? { slot: 'slot3' } : {}), say: 'ok\n' };
      }),
  });
  return { h, seen };
}

test('review w7747 E: the daemon handler answers 409 while the lease is off (before any 403), 403 to no sandbox, 400 to a bad body, and seeds a taken slot', async () => {
  const off = handlerProbe({ leaseOn: false });
  await assert.rejects(Promise.resolve(off.h({ session: 'aaaa1111' }, { cmd: 'take' })), (e: unknown) => e instanceof RpcRefused && e.status === 409);
  assert.equal(off.seen.runs.length, 0);
  const p = handlerProbe();
  await assert.rejects(Promise.resolve(p.h({ session: 'aaaa1111' }, { cmd: 'take' })), (e: unknown) => e instanceof RpcRefused && e.status === 403);
  await assert.rejects(Promise.resolve(p.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'list' })), (e: unknown) => e instanceof RpcRefused && e.status === 400);
  assert.equal(p.seen.runs.length, 0, 'nothing ran for a refused call');
  const out = await p.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'take', branch: 'feat', wait: 5 });
  assert.deepEqual(out, { code: 0, slot: 'slot3', say: 'ok\n' });
  assert.deepEqual(p.seen.runs[0].argv, ['take', '--branch', 'feat'], 'the daemon waits between one-try runs (review w7766 2)');
  assert.equal(p.seen.runs[0].session, 'aaaa1111');
  assert.equal(p.seen.runs[0].timeoutMs, FFU_BROKER_SLACK_MS, 'one run is killed past the slack, never the wait');
  assert.deepEqual(p.seen.seeded, ['slot3']);
  assert.deepEqual(p.seen.folders[0], FFU_SLOT_RPC_OWNED.map((n) => path.join(path.resolve('/w'), 'ffu-sandboxes', n)));
  await p.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'release' });
  assert.deepEqual(p.seen.seeded, ['slot3'], 'a release seeds nothing');
  assert.equal(p.seen.runs[1].timeoutMs, FFU_BROKER_SLACK_MS);
  // A seed that throws still answers the take (cargo downloads what it needs).
  const bad = handlerProbe({ seed: async () => { throw new Error('disk full'); } });
  assert.deepEqual(await bad.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'take' }), { code: 0, slot: 'slot3', say: 'ok\n' });
  assert.match(bad.seen.logs.join('\n'), /could not seed its cargo home \(disk full\)/);
});

test("review w7747 B: the daemon's own-files list covers slots.json.tmp and the native hooks' .build folders, and no slot's own folder", async () => {
  const base = path.join(path.resolve('/w'), 'ffu-sandboxes');
  const w = new DaemonWrites({ graceMs: 1 });
  const seen: Record<string, boolean> = {};
  await w.run(FFU_SLOT_RPC_OWNED.map((n) => path.join(base, n)), () => {
    // ensureNativeSlotHooks builds in nativeSlotHooksBase, ffu-sandboxes/hooks.
    for (const f of ['slots.json', 'slots.json.tmp', '.lock', '.lock-line', 'repo/objects/pack/x', `hooks/.build-123-${Date.now()}/reference-transaction`, 'hooks/0123456789ab/reference-transaction', 'slot1/ffu/a.rs', 'slot1/cargo/config.toml'])
      seen[f.split('/')[0].replace(/-\d+$/, '')] = w.owns(path.join(base, f));
  });
  assert.deepEqual(seen, { 'slots.json': true, 'slots.json.tmp': true, '.lock': true, '.lock-line': true, repo: true, hooks: true, slot1: false });
});

test('review w7747 C: a fallback under the lease runs with the machine CARGO_HOME, and where exports the home the take recorded', async (t) => {
  const root = tmp(t, 'rvC');
  const d = deps(root, 'aaaa1111', { lease: true });
  let home: string | undefined;
  let leased: boolean | undefined;
  const code = await ffuSlotBrokered(['take'], d, async () => { throw new RpcUnavailable('daemon restarting'); }, (dd) => ((home = cargoHomeFor(dd, 'slot1')), (leased = dd.lease), 0));
  assert.equal(code, 0);
  assert.equal(leased, false);
  assert.equal(home, d.cargoHome, 'the machine home, not the slot home only the daemon seeds');
  const slotHome = slotLeaseCargoHome(root, 'slot1').replace(/\\/g, '/');
  assert.equal(whereCargoHome(d, { id: 'slot1', cargoHome: '/m/cache/cargo' }), '/m/cache/cargo', 'a slot taken by a fallback');
  assert.equal(whereCargoHome(d, { id: 'slot1', cargoHome: slotHome }), slotHome, 'a slot the daemon took');
  assert.equal(whereCargoHome(d, { id: 'slot1' }), slotLeaseCargoHome(root, 'slot1'));
  assert.equal(whereCargoHome({ ...d, lease: false }, { id: 'slot1', cargoHome: slotHome }), d.cargoHome, 'off: the machine home, as before');
});

test('review w7747 A, w7766 2: a caller that hangs up while the daemon waits ends the waiting at once, with nothing taken', async (t) => {
  const dir = tmp(t, 'rvA');
  const key = loadRpcKey(path.join(dir, 'secrets', 'daemon-rpc.key'));
  let ended: (() => void) | undefined;
  const done = new Promise<void>((r) => (ended = r));
  // Every look finds no slot; the real abortableSleep (30 s between looks) is what the hang-up must cut short.
  const p = handlerProbe({ run: async (r) => (p.seen.runs.push({ argv: r.argv, session: r.session }), { code: 4, say: 'ffu-slot: all 2 ffu slots are held. Wait for one: x\n' }) });
  const h: typeof p.h = async (c, b, signal) => {
    try {
      return await p.h(c, b, signal);
    } finally {
      ended?.();
    }
  };
  const rpc = new DaemonRpc({ key, infoFile: path.join(dir, 'rpc.json'), handlers: { 'ffu/slot': h } });
  await rpc.start();
  t.after(() => rpc.close());
  const env = { [RPC_ENV]: path.join(dir, 'rpc.json'), [TOKEN_ENV]: makeToken(key, { session: 'aaaa1111', sandbox: 'slot2' }) };
  await assert.rejects(rpcCallLong('ffu/slot', { cmd: 'take', wait: 10 }, env, 150), RpcTimedOut);
  await Promise.race([done, new Promise((_, no) => setTimeout(() => no(new Error('the waiting went on after the caller left')), 3_000))]);
  assert.equal(p.seen.runs.length, 1, 'no look after the hang-up');
  assert.equal(p.seen.folders.length, 1, 'marked as the daemon\'s only while a run ran');
  assert.match(p.seen.logs.join('\n'), /exit 4 \(the caller hung up\)/);
});

test('review w7747 A, w7766 1: a take that finishes after its caller hung up gives its slot back; it is never killed inside the lock', async () => {
  const ac = new AbortController();
  const p = handlerProbe({
    run: async (r) => {
      p.seen.runs.push({ argv: r.argv, session: r.session });
      if (r.argv[0] === 'release') return { code: 0, say: 'ffu-slot: released slot3\n' };
      ac.abort(); // the caller leaves while this take fetches and checks out
      await new Promise((ok) => setTimeout(ok, 20));
      return { code: 0, slot: 'slot3', say: '' };
    },
  });
  const out = (await p.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'take', wait: 5 }, ac.signal)) as { code: number; slot?: string; say: string };
  // Review w7786 1: that slot alone; a plain release would give back every slot the session holds.
  assert.deepEqual(p.seen.runs.map((r) => r.argv), [['take'], ['release', '--slot', 'slot3']]);
  assert.equal(out.code, 3);
  assert.equal(out.slot, undefined);
  assert.match(out.say, /hung up; slot3 is given back/);
  assert.deepEqual(p.seen.seeded, [], 'a slot given back is not seeded');
  // A slot the session held before the look (take keeps the one held on that branch) is not given back.
  const ac2 = new AbortController();
  const q = handlerProbe({
    heldSlots: (s) => (s === 'aaaa1111' ? ['slot1', 'slot3'] : []),
    run: async (r) => {
      q.seen.runs.push({ argv: r.argv, session: r.session });
      ac2.abort();
      return { code: 0, slot: 'slot3', say: '' };
    },
  });
  const kept = (await q.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'take', branch: 'x', wait: 5 }, ac2.signal)) as { code: number; slot?: string; say: string };
  assert.deepEqual(q.seen.runs.map((r) => r.argv[0]), ['take'], 'nothing released');
  assert.equal(kept.code, 0);
  assert.equal(kept.slot, 'slot3');
  assert.match(kept.say, /slot3 stays its own/);
  // Review w7796 1: a release that is refused (a swept slot came back with its changes) leaves the slot the worker's:
  // answered 0 with it and seeded, never "given back".
  const ac3 = new AbortController();
  const v = handlerProbe({
    run: async (r) => {
      v.seen.runs.push({ argv: r.argv, session: r.session });
      if (r.argv[0] === 'release') return { code: 3, say: 'ffu-slot: slot3 has uncommitted changes; commit or stash them first\n' };
      ac3.abort();
      return { code: 0, slot: 'slot3', say: '' };
    },
  });
  const refused = (await v.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd: 'take', wait: 5 }, ac3.signal)) as { code: number; slot?: string; say: string };
  assert.deepEqual(v.seen.runs.map((r) => r.argv), [['take'], ['release', '--slot', 'slot3']]);
  assert.equal(refused.code, 0);
  assert.equal(refused.slot, 'slot3');
  assert.match(refused.say, /slot3 stays its own, as its release was refused \(slot3 has uncommitted changes/);
  assert.doesNotMatch(refused.say, /given back/);
  assert.deepEqual(v.seen.seeded, ['slot3'], 'a slot that stays the worker\'s is seeded');
});

test('review w7786 2: a busy lock\'s 5 reaches no worker, for a release and a sweep too', async () => {
  const p = handlerProbe({ run: async (r) => (p.seen.runs.push({ argv: r.argv, session: r.session }), { code: FFU_BROKER_LOCK_BUSY, say: 'ffu-slot: lock held\n' }) });
  for (const cmd of ['release', 'sweep', 'take'])
    assert.equal(((await p.h({ session: 'aaaa1111', sandbox: 'slot2' }, { cmd })) as { code: number }).code, 3, cmd);
  assert.match(p.seen.logs.join('\n'), /release for aaaa1111 in slot2: exit 3/);
});

test('review w7786 3: what a look between the first and the last says besides its refusal is said, once', async () => {
  let now = 1_000_000;
  const refusal = (n: number) => `ffu-slot: all 2 ffu slots are held (slot1: busy ${n} min). Wait for one: ffu-slot take --wait\n`;
  const rescue = 'ffu-slot: your slot2 went to another worker; your work is on branch rescue/aaaa1111-x\n';
  const says = [refusal(1), refusal(2), rescue + refusal(3), rescue + refusal(4), 'ffu-slot: took slot2\n'];
  const a = await brokeredTake({
    argv: ['take'],
    waitMin: 10,
    once: async () => {
      const say = says.shift() ?? '';
      return { code: says.length ? 4 : 0, ...(says.length ? {} : { slot: 'slot2' }), say };
    },
    release: async () => ({ code: 0, say: '' }),
    sleep: async (ms: number) => void (now += ms),
    now: () => now,
  });
  assert.equal(a.code, 0);
  assert.equal(a.say.match(/rescue\/aaaa1111-x/g)?.length, 1, a.say);
  assert.equal(a.say.match(/Wait for one|busy [234] min/g), null, 'the refusals of the looks after the first are not repeated');
  assert.match(a.say, /took slot2/);
});

test('review w7786 4: on Windows the run is ended with taskkill /T /F by full path, the tree and not the pid alone', async () => {
  const calls: { cmd: string; args: string[] }[] = [];
  await killProcessTree(4242, 'win32', ((cmd: string, args: string[], _o: unknown, cb: (e: null, a: string, b: string) => void) => {
    calls.push({ cmd, args });
    cb(null, '', '');
  }) as never);
  assert.equal(calls.length, 1);
  assert.match(calls[0].cmd, /System32[\\/]taskkill\.exe$/);
  assert.deepEqual(calls[0].args, ['/PID', '4242', '/T', '/F']);
});

test('review w7786 6: a run that ends 0 just as its limit fires answers its slot, not 3', async (t) => {
  const dir = tmp(t, 'rv6');
  const script = path.join(dir, 'late.mjs');
  fs.writeFileSync(script, `setTimeout(() => { process.stdout.write("export FFU_SLOT='slot2'\\n"); process.exit(0); }, 400);\n`);
  const a = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'f.json'), max: 2, session: 'aaaa1111', argv: ['take'], script, timeoutMs: 50, killTree: async () => undefined });
  assert.equal(a.code, 0, a.say);
  assert.equal(a.slot, 'slot2');
  assert.doesNotMatch(a.say, /limit/);
});

test('w7766 2: brokeredTake looks every 30 s within the wait, keeps a busy lock waiting, says the wait and the move once, and ends at the wait', async () => {
  let now = 1_000_000;
  const codes = [4, FFU_BROKER_LOCK_BUSY, 4, 0];
  const looks: string[][] = [];
  const sleeps: number[] = [];
  const once = async (argv: string[]) => {
    looks.push(argv);
    const code = codes.shift() ?? 4;
    return { code, ...(code === 0 ? { slot: 'slot2' } : {}), say: code === 4 ? 'ffu-slot: all 2 ffu slots are held (slot1: busy). Wait for one: ffu-slot take --wait\n' : code ? 'ffu-slot: lock held\n' : '' };
  };
  const base = { argv: ['take'], once, release: async (_slot: string) => ({ code: 0, say: '' }), sleep: async (ms: number) => void (sleeps.push(ms), (now += ms)), now: () => now };
  const a = await brokeredTake({ ...base, waitMin: 5, since: () => new Date(now - 60 * 60_000).toISOString() });
  assert.deepEqual(a.slot, 'slot2');
  assert.equal(a.code, 0);
  assert.equal(looks.length, 4);
  assert.deepEqual(sleeps, [30_000, 30_000, 30_000]);
  assert.equal(a.say.match(/waiting up to 5 min for one \(all 2 ffu slots are held \(slot1: busy\)\)/g)?.length, 1, a.say);
  assert.equal(a.say.match(/move you to a computer/g)?.length, 1);
  // The wait's end: no look that could not finish within it; a busy lock at the end is the CLI's 3.
  codes.push(...Array(20).fill(FFU_BROKER_LOCK_BUSY));
  looks.length = 0;
  const b = await brokeredTake({ ...base, waitMin: 2 });
  assert.equal(b.code, 3);
  assert.equal(looks.length, 5, '0 to 120 s, as takeSlotWaiting: the next would pass 2 min');
  // No wait: one look.
  looks.length = 0;
  codes.length = 0;
  assert.equal((await brokeredTake({ ...base, waitMin: 0 })).code, 4);
  assert.equal(looks.length, 1);
  // abortableSleep ends at once on an abort.
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 30);
  await abortableSleep(60_000, ac.signal);
  assert.ok(Date.now() - t0 < 5_000);
});

test('review w7766 1: a run past its limit is killed with what it started (a git it runs would otherwise outlive it)', async (t) => {
  const dir = tmp(t, 'rvK');
  const kidFile = path.join(dir, 'kid.pid');
  const script = path.join(dir, 'tree.mjs');
  // A run that starts a child of its own (as ffu-slot starts git) and waits.
  fs.writeFileSync(script, `import { spawn } from 'node:child_process'; import fs from 'node:fs';\nconst k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 90_000)'], { stdio: 'ignore' });\nfs.writeFileSync(${JSON.stringify(kidFile)}, String(k.pid));\nprocess.stderr.write('ffu-slot: fetching\\n');\nsetTimeout(() => {}, 90_000);\n`);
  const t0 = Date.now();
  let kid = 0;
  t.after(() => {
    try {
      if (kid) process.kill(kid, 'SIGKILL');
    } catch {
      // gone, as it should be
    }
  });
  const a = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'f.json'), max: 2, session: 'aaaa1111', argv: ['take'], script, timeoutMs: 1_500 });
  kid = Number(fs.readFileSync(kidFile, 'utf8'));
  assert.equal(a.code, 3);
  assert.match(a.say, /limit, with what it started/);
  assert.ok(Date.now() - t0 < 20_000, 'ended long before the run would have');
  const alive = () => {
    try {
      process.kill(kid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + 10_000;
  while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(), false, 'the run\'s own child went with it');
});

test('review w7796 2: a run the daemon no longer stops (a Mac daemon restart) ends at its own limit, with what it started', { skip: process.platform === 'win32' ? 'no process group on Windows: nothing is armed there' : false }, async (t) => {
  const dir = tmp(t, 'rvW');
  const kidFile = path.join(dir, 'kid.pid');
  const script = path.join(dir, 'tree.mjs');
  const lib = pathToFileURL(path.join(import.meta.dirname, '..', 'machine', 'ffuSlots.ts')).href;
  // As ffu-slot's entry: the watchdog armed, then a child (as git) and a run that holds the loop (ffuSlotMain is synchronous).
  fs.writeFileSync(script, `import { spawn } from 'node:child_process'; import fs from 'node:fs'; import { armRunWatchdog } from ${JSON.stringify(lib)};\nif (!armRunWatchdog()) process.exit(9);\nconst k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 90_000)'], { stdio: 'ignore' });\nfs.writeFileSync(${JSON.stringify(kidFile)}, String(k.pid));\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);\n`);
  let kid = 0;
  t.after(() => {
    try {
      if (kid) process.kill(kid, 'SIGKILL');
    } catch {
      // gone, as it should be
    }
  });
  const t0 = Date.now();
  // The daemon's own kill does nothing here (as when the daemon is gone); only the run's watchdog can end it.
  const a = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'f.json'), max: 2, session: 'aaaa1111', argv: ['take'], script, timeoutMs: 60_000, runLimitMs: 2_000, killTree: async () => undefined });
  kid = Number(fs.readFileSync(kidFile, 'utf8'));
  assert.notEqual(a.code, 0);
  assert.notEqual(a.code, 9, 'the watchdog was armed');
  assert.ok(Date.now() - t0 < 20_000, `ended by its own limit, not the 60 s run (${Date.now() - t0} ms)`);
  const alive = () => {
    try {
      process.kill(kid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + 10_000;
  while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(), false, "the run's own child went with it");
});

test('PR #1883 Linux CI: the watchdog\'s kill ends the whole group under every shell present (dash refused `kill -KILL -- -<pgid>`)', { skip: process.platform === 'win32' ? 'no process group on Windows: nothing is armed there' : false }, async (t) => {
  const shells = ['/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s));
  assert.ok(shells.includes('/bin/sh'));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const sh of shells) {
    // A group leader (as the detached run) with a child (as its git).
    const leader = spawn(process.execPath, ['-e', "const k = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' }); console.log(k.pid); setTimeout(() => {}, 30_000);"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const kid = await new Promise<number>((resolve) => leader.stdout!.once('data', (d) => resolve(Number(String(d).trim()))));
    t.after(() => {
      for (const p of [kid, leader.pid!]) {
        try {
          process.kill(p, 'SIGKILL');
        } catch {
          // gone, as it should be
        }
      }
    });
    const r = spawnSync(sh, ['-c', RUN_WATCHDOG_SCRIPT, 'ffu-slot-watchdog', '0', String(leader.pid)], { encoding: 'utf8' });
    const until = Date.now() + 5_000;
    while ((alive(leader.pid!) || alive(kid)) && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
    assert.equal(alive(kid), false, `${sh}: the run's child went with the group (kill said: ${r.stderr.trim() || 'nothing'})`);
    assert.equal(alive(leader.pid!), false, `${sh}: the run went (kill said: ${r.stderr.trim() || 'nothing'})`);

    // Review w7801 1: a TERM (the run ended) ends the watchdog and its own sleep, and kills nothing.
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { detached: true, stdio: 'ignore' });
    const w = spawn(sh, ['-c', RUN_WATCHDOG_SCRIPT, 'ffu-slot-watchdog', '30', String(bystander.pid)], { stdio: 'ignore' });
    const wGone = new Promise<void>((res) => w.once('exit', () => res()));
    let sleeper = 0;
    for (let i = 0; i < 100 && !sleeper; i++) {
      await new Promise((res) => setTimeout(res, 50));
      sleeper = Number(String(spawnSync('pgrep', ['-P', String(w.pid)], { encoding: 'utf8' }).stdout).trim().split('\n')[0]) || 0;
    }
    t.after(() => {
      for (const p of [sleeper, w.pid!, bystander.pid!]) {
        try {
          if (p) process.kill(p, 'SIGKILL');
        } catch {
          // gone
        }
      }
    });
    assert.ok(sleeper > 0, `${sh}: the watchdog's sleep was seen`);
    w.kill('SIGTERM');
    await Promise.race([wGone, new Promise((res) => setTimeout(res, 5_000))]);
    const until2 = Date.now() + 5_000;
    while (alive(sleeper) && Date.now() < until2) await new Promise((res) => setTimeout(res, 50));
    assert.notEqual(w.exitCode ?? w.signalCode, null, `${sh}: the watchdog ended on TERM`);
    assert.equal(alive(sleeper), false, `${sh}: the watchdog's sleep went with it, not orphaned for the limit`);
    assert.equal(alive(bystander.pid!), true, `${sh}: a TERM kills no group`);
  }
});

test('review w7827: a TERM before the watchdog has recorded its sleep still ends the sleep (the trap kills $!, not $s)', { skip: process.platform === 'win32' ? 'no process group on Windows: nothing is armed there' : false }, async (t) => {
  const shells = ['/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s));
  // Widen the gap between starting the sleep and `s=$!` to a second, as w7827 did to reproduce it, and TERM inside it.
  const widened = RUN_WATCHDOG_SCRIPT.replace('& s=$!', '& sleep 1; s=$!');
  assert.notEqual(widened, RUN_WATCHDOG_SCRIPT, 'the script still starts its sleep with `& s=$!`');
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const kids = (pid: number) => String(spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout ?? '').split('\n').map(Number).filter((n) => n > 0);
  for (const sh of shells) {
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { detached: true, stdio: 'ignore' });
    const w = spawn(sh, ['-c', widened, 'ffu-slot-watchdog', '30', String(bystander.pid)], { stdio: 'ignore' });
    const wGone = new Promise<void>((res) => w.once('exit', () => res()));
    let both: number[] = [];
    for (let i = 0; i < 100 && both.length < 2; i++) {
      await new Promise((res) => setTimeout(res, 10));
      both = kids(w.pid!);
    }
    t.after(() => {
      for (const p of [...both, w.pid!, bystander.pid!]) {
        try {
          process.kill(p, 'SIGKILL');
        } catch {
          // gone
        }
      }
    });
    assert.equal(both.length, 2, `${sh}: TERM lands while the watchdog still waits on its gap (the sleep and the gap's sleep 1 both run)`);
    w.kill('SIGTERM');
    await Promise.race([wGone, new Promise((res) => setTimeout(res, 5_000))]);
    const until = Date.now() + 5_000;
    while (both.some(alive) && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
    assert.notEqual(w.exitCode ?? w.signalCode, null, `${sh}: the watchdog ended on TERM`);
    assert.deepEqual(both.filter(alive), [], `${sh}: the sleep went too, though TERM came before \`s=$!\``);
    assert.equal(alive(bystander.pid!), true, `${sh}: a TERM kills no group`);
  }
});

test('w8999: the trap ends a sleep that does not die on TERM (dash\'s child before its exec), so no sleep outlives its run', { skip: process.platform === 'win32' ? 'no process group on Windows: nothing is armed there' : false }, async (t) => {
  fencedPs(t);
  const shells = ['/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s));
  // dash's forked child catches a TERM with dash's own handler until it resets its traps, then execs `sleep` and the TERM is
  // lost (w8999: 12 left in 1,600 TERMs on biscuit). Stand that in for good: a sleep that ignores TERM from its start.
  const deaf = RUN_WATCHDOG_SCRIPT.replace('sleep "$1" &', `(trap '' TERM; exec sleep "$1") &`);
  assert.notEqual(deaf, RUN_WATCHDOG_SCRIPT, 'the script still starts its sleep with `sleep "$1" &`');
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const sh of shells) {
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { detached: true, stdio: 'ignore' });
    const w = spawn(sh, ['-c', deaf, 'ffu-slot-watchdog', '30', String(bystander.pid)], { stdio: 'ignore' });
    const wGone = new Promise<void>((res) => w.once('exit', () => res()));
    let sleeper = 0;
    // The subshell execs `sleep`: wait for the exec, so the TERM below finds the sleep itself ignoring it.
    for (let i = 0; i < 200 && !sleeper; i++) {
      await new Promise((res) => setTimeout(res, 25));
      const kid = Number(String(spawnSync('pgrep', ['-P', String(w.pid)], { encoding: 'utf8' }).stdout).trim().split('\n')[0]) || 0;
      if (kid && /^sleep\b/.test(String(spawnSync('ps', ['-o', 'args=', '-p', String(kid)], { encoding: 'utf8' }).stdout).trim())) sleeper = kid;
    }
    t.after(() => {
      for (const p of [sleeper, w.pid!, bystander.pid!]) {
        try {
          if (p) process.kill(p, 'SIGKILL');
        } catch {
          // gone
        }
      }
    });
    assert.ok(sleeper > 0, `${sh}: the watchdog's sleep was seen`);
    w.kill('SIGTERM');
    await Promise.race([wGone, new Promise((res) => setTimeout(res, 5_000))]);
    const until = Date.now() + 5_000;
    while (alive(sleeper) && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
    assert.notEqual(w.exitCode ?? w.signalCode, null, `${sh}: the watchdog ended on TERM`);
    assert.equal(alive(sleeper), false, `${sh}: the sleep went though it ignores TERM (the trap kills it with KILL)`);
    assert.equal(alive(bystander.pid!), true, `${sh}: a TERM kills no group`);
  }
});

test('review w7801 2a: the daemon sets the run\'s own limit a minute past its own timeout, and passes on none it did not set', async (t) => {
  const dir = tmp(t, 'rvL');
  const out = path.join(dir, 'limit.txt');
  const script = path.join(dir, 'env.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(out)}, process.env[${JSON.stringify(FFU_RUN_LIMIT_VAR)}] ?? 'none');\n`);
  const run = async (o: { timeoutMs?: number; runLimitMs?: number }) => {
    fs.rmSync(out, { force: true });
    await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'f.json'), max: 2, session: 'aaaa1111', argv: ['take'], script, killTree: async () => undefined, ...o });
    return fs.readFileSync(out, 'utf8');
  };
  assert.equal(await run({ timeoutMs: 45 * 60_000 }), String(45 * 60_000 + 60_000), 'a minute past the daemon\'s limit');
  assert.equal(await run({ timeoutMs: 45 * 60_000, runLimitMs: 7_000 }), '7000');
  const was = process.env[FFU_RUN_LIMIT_VAR];
  process.env[FFU_RUN_LIMIT_VAR] = '5';
  try {
    assert.equal(await run({}), 'none', 'a limit the daemon inherited is not passed on');
  } finally {
    if (was === undefined) delete process.env[FFU_RUN_LIMIT_VAR];
    else process.env[FFU_RUN_LIMIT_VAR] = was;
  }
});

test('review w7801 2b: a run that ends sends its watchdog TERM, and the watchdog and its sleep both go', { skip: process.platform === 'win32' ? 'no process group on Windows: nothing is armed there' : false }, async (t) => {
  const dir = tmp(t, 'rvE');
  const pids = path.join(dir, 'pids.json');
  const script = path.join(dir, 'ends.mjs');
  const lib = pathToFileURL(path.join(import.meta.dirname, '..', 'machine', 'ffuSlots.ts')).href;
  // As ffu-slot's entry: the watchdog armed, its sleep seen, then the run ends on its own, long before its limit.
  fs.writeFileSync(script, `import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import { armRunWatchdog } from ${JSON.stringify(lib)};\nconst w = armRunWatchdog(); if (!w) process.exit(9);\nlet s = 0;\nfor (let i = 0; i < 100 && !s; i++) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); s = Number(String(spawnSync('pgrep', ['-P', String(w)], { encoding: 'utf8' }).stdout).trim().split('\\n')[0]) || 0; }\nfs.writeFileSync(${JSON.stringify(pids)}, JSON.stringify({ w, s }));\n`);
  const a = await runFfuSlotBrokered({ root: dir, factsFile: path.join(dir, 'f.json'), max: 2, session: 'aaaa1111', argv: ['take'], script, timeoutMs: 60_000, runLimitMs: 60_000, killTree: async () => undefined });
  assert.notEqual(a.code, 9, 'the watchdog was armed');
  const { w, s } = JSON.parse(fs.readFileSync(pids, 'utf8')) as { w: number; s: number };
  t.after(() => {
    for (const p of [s, w]) {
      try {
        if (p) process.kill(p, 'SIGKILL');
      } catch {
        // gone, as it should be
      }
    }
  });
  assert.ok(w > 0 && s > 0, `the watchdog (${w}) and its sleep (${s}) were seen`);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + 5_000;
  while ((alive(w) || alive(s)) && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(w), false, 'the watchdog went when its run ended');
  assert.equal(alive(s), false, 'its sleep went too, not left for the 60 s limit');
});

test('review w7796 2: the watchdog is armed only for the daemon\'s run, with a limit, off Windows; the daemon sets the limit a minute past its own', () => {
  assert.equal(armRunWatchdog({ [FFU_SLOT_LEASE_VAR]: 'on', [FFU_RUN_LIMIT_VAR]: '1000' }, 'darwin'), 0);
  assert.equal(armRunWatchdog({ [FFU_SLOT_LEASE_VAR]: 'run' }, 'linux'), 0);
  assert.equal(armRunWatchdog({ [FFU_SLOT_LEASE_VAR]: 'run', [FFU_RUN_LIMIT_VAR]: 'x' }, 'linux'), 0);
  assert.equal(armRunWatchdog({ [FFU_SLOT_LEASE_VAR]: 'run', [FFU_RUN_LIMIT_VAR]: '1000' }, 'win32'), 0);
  assert.equal(FFU_RUN_LIMIT_MARGIN_MS, 60_000);
});

test('review w7747 D: rpcCallLong reads an answer with no JSON, or one that breaks off, as asked (no fallback) and leaves no timer behind', async (t) => {
  const dir = tmp(t, 'rvD');
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.endsWith('/nojson')) return void res.end('<html>proxy</html>');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      res.write('{"ok":');
      setTimeout(() => res.destroy(), 50);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  fs.writeFileSync(path.join(dir, 'rpc.json'), JSON.stringify({ v: 1, port: (server.address() as { port: number }).port }));
  const env = { [RPC_ENV]: path.join(dir, 'rpc.json'), [TOKEN_ENV]: 't' };
  // Two minutes each, far past this test's run; review w7766 3: one left armed is counted here, so the test fails at once and the file ends within 2 min instead of hanging.
  // Only the timers rpcCallLong arms are counted (w7898: counting every Timeout in the process read 4 for 5 on CI when an
  // earlier test's timer fired in between).
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const armed = new Set<unknown>();
  let arms = 0;
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    const h = realSet(fn, ms, ...rest);
    if (ms === 120_000) { arms++; armed.add(h); }
    return h;
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((h: Parameters<typeof clearTimeout>[0]) => { armed.delete(h); realClear(h); }) as typeof clearTimeout);
  await assert.rejects(rpcCallLong('ffu/nojson', {}, env, 120_000), RpcTimedOut);
  await assert.rejects(rpcCallLong('ffu/broken', {}, env, 120_000), RpcTimedOut);
  await new Promise((r) => setImmediate(r));
  t.mock.restoreAll();
  assert.equal(arms, 2, 'each call armed its timer');
  assert.equal(armed.size, 0, 'no timer left armed');
});
