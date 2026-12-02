import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  FFU_BROKER_MAX_WAIT_MIN,
  FFU_BROKER_SLACK_MS,
  FFU_SLOT_LEASE_VAR,
  brokeredSlotArgs,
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
import { MEDIUM_AGENT_VAR } from '../machine/mediumFolders.ts';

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
  const lost = await run(['take'], new RpcTimedOut('the daemon dropped ffu/slot before answering'));
  assert.match(lost.d.said.join(''), /ffu-slot where/, 'a lost answer says how to find the slot it may have given');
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

test("w5616: a worker's release goes through the daemon's ffu/slot end to end (the real ffu-slot run for the token's session, not the worker's own)", async (t) => {
  const dir = tmp(t, 'w5616-e2e');
  const root = path.join(dir, 'install');
  fs.mkdirSync(path.join(root, 'ffu-sandboxes'), { recursive: true });
  // aaaa1111 holds slot1 (no checkout: nothing to keep); the worker below claims to be bbbb2222 in its own environment.
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'aaaa1111', usedAt: new Date().toISOString() }] }));
  const key = loadRpcKey(path.join(dir, 'secrets', 'daemon-rpc.key'));
  const calls: { session: string; argv: string[] }[] = [];
  const rpc = new DaemonRpc({
    key,
    infoFile: path.join(dir, 'rpc', 'rpc.json'),
    handlers: {
      'ffu/slot': async (c, b) => {
        if (!c.sandbox) throw new RpcRefused('only a sandbox worker', 403);
        const argv = brokeredSlotArgs(b);
        calls.push({ session: c.session, argv });
        const a = await runFfuSlotBrokered({ root, factsFile: path.join(dir, 'no-facts.json'), max: 2, session: c.session, argv });
        return { code: a.code, say: a.say };
      },
    },
  });
  await rpc.start();
  t.after(() => rpc.close());
  const env = { FF_WORKER_ROOT: root, FF_SESSION_ID: 'bbbb2222', [FFU_SLOT_LEASE_VAR]: 'on', [RPC_ENV]: path.join(dir, 'rpc', 'rpc.json'), [TOKEN_ENV]: makeToken(key, { session: 'aaaa1111', sandbox: 'slot2' }) };
  const d = deps(root, 'bbbb2222', { lease: true, env });
  let locals = 0;
  const code = await ffuSlotBrokered(['release'], d, rpcBrokerCall(env), () => (locals++, 9));
  assert.equal(code, 0, d.said.join(''));
  assert.equal(locals, 0);
  assert.deepEqual(calls, [{ session: 'aaaa1111', argv: ['release'] }]);
  assert.match(d.said.join(''), /released slot1/);
  assert.equal(readSlotState(root).slots[0].holder, undefined, "the token's session's slot was released");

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
