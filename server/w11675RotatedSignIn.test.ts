import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, setAgyQueryForTesting, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext } from './vault.ts';
import { ClaudeLending, lentFor, type LendingPeople } from './claudeLending.ts';
import { TokenSwitch } from './tokenSwitch.ts';
import { liveCounter } from './secrets.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';

/**
 * w11675: the quota check saves Google's refreshed sign-in under the same vault entry, and a hub push carries it to a
 * project's portal. A process keeps the key of the value it started with, so it was told its account "was removed" and
 * restarted. A rotated entry is the same account, for Claude and Google, on the main portal and in a project; one that is
 * removed, disabled or no longer lent still stops being used at the next turn.
 */
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
setAgyQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const INVITEE: Requester = { userId: 'invitee', displayName: 'Invitee' };
const PEOPLE: UserInfo[] = [
  { userId: 'ben', displayName: 'Ben', role: 'owner' },
  { ...INVITEE, role: 'member' },
];
type Kind = 'claude' | 'antigravity';
type Where = 'main portal' | 'project portal';
/** A made-up value of a kind; another `n` is another value. */
const valueOf = (kind: Kind, n: string) =>
  kind === 'claude' ? `sk-ant-oat01-${n.repeat(44)}` : JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from(JSON.stringify({ made: n })).toString('base64') } });
const REFUSED = { claude: 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}', antigravity: 'UNAUTHENTICATED: invalid authentication credentials' };

function world(t: { after: (fn: () => Promise<void>) => void }, where: Where, orchestrator: Record<string, unknown> = {}) {
  const dir = tmpDir('ffsb-w11675-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vaultAt = (name: string) => new Vault({ file: path.join(dir, name), key: () => ({ file: keyFile }) });
  const hub = vaultAt('hub.json');
  const mine = where === 'main portal' ? hub : vaultAt('cell.json');
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...orchestrator },
    agentProvider: { orchestrator: 'agy', dispatcher: 'agy', workers: 'agy' },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  const held = new Set<string>();
  setVaultContext({
    vault: mine,
    payer: () => 'ben',
    poolOf: (u) => agents.poolOf(u),
    usageOf: () => undefined,
    agyPath: () => '/opt/agy',
    agyHeld: (name) => (held.has(name) ? { why: `${name} is held at the weekly cap` } : undefined),
  });
  // As server/index.ts wires them.
  agents.tokenOwner = (a) => (a.startsWith('token:') ? mine.accountEntry(a)?.owner : undefined);
  agents.tokenServes = (a, person) => mine.claudeServes(a, person, agents.poolOf(person));
  agents.tokenGone = (a) => mine.gone(a);
  agents.tokenReplaced = (a) => mine.currentKey(a) !== a;
  agents.tokenUnusable = (a) => (a.startsWith('token:') && mine.gone(a) ? 'a vault token that was removed or disabled' : undefined);
  agents.dispatcherAccountMove = () => ({ why: 'its process runs on vault token a token no longer in the vault', out: false });

  const people: LendingPeople = {
    accounts: () => PEOPLE.map((p) => ({ userId: p.userId })),
    roleIn: (u, p) => (p !== 'lens' ? undefined : u === 'ben' ? 'owner' : 'member'),
  };
  const lending = new ClaudeLending(dir);
  /** What the hub does after each change of its vault; nothing on the main portal. */
  const push = (lend = true) => {
    if (where === 'project portal') mine.syncFromHub(lend ? (lentFor({ id: 'lens', remote: false }, people, lending, (o) => hub.lendable(o)) ?? []) : [], () => true);
  };
  t.after(async () => {
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    setVaultContext(undefined);
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  const add = (kind: Kind, name = 'acct', n = 'a') => {
    hub.add({ name, kind, owner: 'ben', value: valueOf(kind, n), share: 'anyone', email: `${name}@example.com` });
    push();
    return keyOf(name);
  };
  /** The account key a process started now on `name` records. */
  const keyOf = (name = 'acct') => {
    const e = mine.list().find((x) => x.name === name)!;
    return `${e.kind === 'claude' ? 'token' : 'agy'}:${e.fingerprint}`;
  };
  const move = (info: Partial<SessionInfo>) => (agents as unknown as { accountMove(s: unknown): string | undefined }).accountMove({ info: { id: 'w', status: 'idle', ...info }, live: true });
  const worker = (account: string, more: Partial<SessionInfo> = {}) => move({ kind: 'worker', machineId: 'm3', account, ranFor: 'invitee', requestedBy: INVITEE, ...more });
  const orchestratorOf = (account: string, more: Partial<SessionInfo> = {}) => move({ ...agents.orchestrators.personalFor(INVITEE).info, status: 'idle', account, ...more });
  return { hub, mine, agents, held, push, add, keyOf, move, worker, orchestratorOf };
}

for (const where of ['main portal', 'project portal'] as const)
  for (const kind of ['claude', 'antigravity'] as const) {
    const google = kind === 'antigravity';
    const words = google ? /a Google sign-in/ : /a Claude account|a vault token that was removed/;
    const both = (w: ReturnType<typeof world>, account: string) => [w.worker(account), w.orchestratorOf(account)];

    test(`w11675: ${where}, ${kind}: a rotated account is the same account: nothing restarts, however often it rotates`, (t) => {
      const w = world(t, where);
      const started = w.add(kind);
      for (const n of ['b', 'c', 'd']) {
        w.hub.rotate('acct', valueOf(kind, n));
        w.push();
        assert.ok(w.keyOf() !== started, 'the vault holds another value now');
        assert.deepEqual(both(w, started), [undefined, undefined]);
      }
      assert.ok(w.mine.currentKey(started) === w.keyOf());
      assert.equal(liveCounter([{ account: started }, { account: w.keyOf() }], w.mine.keyNow())(w.keyOf()), 2, 'both count as live on it');
      assert.ok(!JSON.stringify(w.mine.list()).includes('former'), 'no listing carries the earlier fingerprints');
    });

    for (const [what, end] of [
      ['removed', (w: ReturnType<typeof world>) => w.hub.remove('acct')],
      ['disabled', (w: ReturnType<typeof world>) => w.hub.update('acct', { disabled: true })],
    ] as const)
      for (const rotated of [false, true])
        test(`w11675: ${where}, ${kind}: a ${what} account${rotated ? ', rotated before,' : ''} is left at the next turn`, (t) => {
          const w = world(t, where);
          const started = w.add(kind);
          if (rotated) {
            w.hub.rotate('acct', valueOf(kind, 'b'));
            w.push();
          }
          end(w);
          w.push();
          for (const why of both(w, started)) {
            assert.match(why ?? 'no move', words);
            if (google) assert.doesNotMatch(why!, /Claude/);
            else assert.doesNotMatch(why!, /Google/);
          }
          if (google) assert.equal(w.worker(started, { status: 'running' }), undefined, 'never during a turn');
        });

    test(`w11675: ${where}, ${kind}: an account no longer lent is left at the next turn, rotated or not`, (t) => {
      const w = world(t, where);
      const started = w.add(kind);
      w.hub.rotate('acct', valueOf(kind, 'b'));
      w.push();
      const now = w.keyOf();
      // The main portal lends to a person (share), the hub to a project.
      if (where === 'main portal') w.hub.update('acct', { share: 'owner' });
      else w.push(false);
      for (const account of [started, now])
        for (const why of both(w, account)) {
          assert.ok(why, 'it moves');
          if (google) assert.doesNotMatch(why, /Claude/);
        }
    });

    test(`w11675: ${where}, ${kind}: a process whose earlier value was refused restarts on the new one`, (t) => {
      const w = world(t, where);
      const started = w.add(kind);
      const last = { lastResult: REFUSED[kind] };
      assert.equal(w.worker(started, last), undefined, 'not rotated: nothing newer to start on');
      w.hub.rotate('acct', valueOf(kind, 'b'));
      w.push();
      for (const why of [w.worker(started, last), w.orchestratorOf(started, last)]) assert.match(why ?? 'no move', /earlier value .* refused/);
      assert.equal(w.worker(w.keyOf(), last), undefined, 'on the new value: no loop');
    });

    test(`w11675: ${where}, ${kind}: another email makes the entry another account`, (t) => {
      const w = world(t, where);
      const started = w.add(kind);
      w.hub.rotate('acct', valueOf(kind, 'b'));
      w.hub.update('acct', { email: 'someone-else@example.com' });
      w.push();
      assert.equal(w.mine.gone(started), true);
      assert.equal(w.mine.gone(w.keyOf()), false);
    });
  }

test('w11675: a rotated Google sign-in that the cap holds still rotates to a free one', (t) => {
  const w = world(t, 'main portal');
  const started = w.add('antigravity');
  w.add('antigravity', 'other', 'z');
  w.hub.rotate('acct', valueOf('antigravity', 'b'));
  assert.equal(w.worker(started), undefined);
  w.held.add('acct');
  assert.match(w.worker(started) ?? 'no move', /acct is unavailable .* rotates to other/);
});

test('w11675: a dispatcher on a Google sign-in is not restarted by the Claude pool rule before every message', (t) => {
  const w = world(t, 'main portal');
  const started = w.add('antigravity');
  w.add('antigravity', 'other', 'z');
  const dispatcher = (account: string, more: Partial<SessionInfo> = {}) => w.move({ id: 'dispatcher', kind: 'orchestrator', orchestratorRole: 'dispatcher', account, ...more });
  assert.equal(dispatcher(started), undefined);
  w.hub.rotate('acct', valueOf('antigravity', 'b'));
  assert.equal(dispatcher(started), undefined);
  assert.match(dispatcher(started, { lastResult: REFUSED.antigravity }) ?? 'no move', /earlier value of its Google sign-in/);
  w.held.add('acct');
  assert.match(dispatcher(started) ?? 'no move', /rotates to other/);
  w.hub.remove('acct');
  assert.match(dispatcher(started) ?? 'no move', /a Google sign-in/);
  assert.match(dispatcher('token:000000000000') ?? 'no move', /its model list picks gemini-4-neon now/, 'on a Claude token, with none in the vault: it goes on to Gemini (w11700)');
});

test('w11675: under config orchestrator.agySignIn an orchestrator is not sent off the sign-in its restart would land on', (t) => {
  const w = world(t, 'main portal', { agySignIn: 'vault:acct' });
  const started = w.add('antigravity');
  w.hub.update('acct', { share: 'owner' });
  assert.equal(w.orchestratorOf(started), undefined);
  assert.ok(w.worker(started), 'a worker is not under that setting');
});

test('w11675: a refusal of an earlier value does not mark the new one, and the turn runs again once', () => {
  const marked: string[] = [];
  const resumed: string[] = [];
  const ts = new TokenSwitch({
    label: () => 'acct …made',
    meters: () => undefined,
    markOut: () => {},
    out: () => false,
    serves: () => false,
    resume: (_s, text) => void resumed.push(text),
    hold: () => [],
    note: () => [],
    log: () => {},
    markRefused: (a) => !!marked.push(a),
    replaced: (a) => a === 'token:old',
  });
  const ended = (account: string) => ts.turnEnded({ id: 's', kind: 'worker', status: 'idle', account, lastResult: REFUSED.claude } as SessionInfo);
  ended('token:old');
  ended('token:old');
  assert.deepEqual(marked, []);
  assert.equal(resumed.length, 1);
  assert.match(resumed[0], /was given a new one since/);
  ended('token:new');
  assert.deepEqual(marked, ['token:new']);
});
