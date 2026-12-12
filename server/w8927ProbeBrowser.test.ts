import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setQueryForTesting } from './sessions.ts';
import { Auth } from './auth.ts';
import { BEN, PEOPLE, setup } from './orchestratorsTestKit.ts';
import { PROBE_ANSWERED, PROBE_OPTIONS, PROBE_QUESTION, PROBE_REPLY, goneProbeChats, isProbeLogin } from './probeChat.ts';
import { MAX_STILLS, PROBE_STILLS_DIR, pickStills, serveProbeStills, stillsWaitSeconds } from './probeStills.ts';
import { LIVE_DIR, liveScript, reportChecks, runLive, storageState } from './liveBrowser.ts';
import { ASK_TOOL } from '../shared/ask.ts';
import type { Requester, SessionInfo, TranscriptEvent } from '../shared/types.ts';

/** w8927: `fffctl user probe --browser` (server/liveBrowser.ts): the probe login's chat, its stills, the browser run. */

const PROBE: Requester = { userId: 'probe-0a1b2c3d', displayName: 'w8913 probe' };

test('a probe login: probe- and 8 hex digits only', () => {
  assert.equal(isProbeLogin('probe-0a1b2c3d'), true);
  for (const n of ['probe-0A1B2C3D', 'probe-0a1b2c3', 'probe-0a1b2c3d4', 'xprobe-0a1b2c3d', 'ben', undefined]) assert.equal(isProbeLogin(n), false, String(n));
});

test("a probe login's own orchestrator never starts: its message gets the probe's line and a card, and the card's answer closes it", async (t) => {
  const started: unknown[] = [];
  setQueryForTesting(((args: unknown) => {
    started.push(args);
    throw new Error('no orchestrator may start for a probe login');
  }) as never);
  t.after(() => setQueryForTesting(undefined as never));
  const env = setup(t, { people: [...PEOPLE, { ...PROBE, role: 'member' }] });
  env.store.onEvent = (sid, e) => env.o.observeAsk(sid, e);
  const mine = env.o.personalFor(PROBE);
  const sid = mine.info.id;

  await env.agents.sendWithAttachments(sid, 'hello from the probe', 'human', { requestedBy: PROBE });
  const tx = () => env.store.readTranscript(sid);
  const said = tx().filter((e): e is Extract<TranscriptEvent, { kind: 'user' }> => e.kind === 'user' && e.from === 'human');
  assert.deepEqual(
    said.map((e) => e.text),
    ['hello from the probe'],
  );
  assert.deepEqual(said[0].requestedBy, PROBE);
  assert.ok(tx().some((e) => e.kind === 'assistant' && e.text === PROBE_REPLY), 'the probe answers');
  const ask = tx().find((e): e is Extract<TranscriptEvent, { kind: 'tool_use' }> => e.kind === 'tool_use' && e.name === ASK_TOOL);
  assert.ok(ask, 'and asks with buttons');
  assert.deepEqual((ask.input as { question: string }).question, PROBE_QUESTION);

  // The card is open: its button answers it, through the same words as a click on the page.
  const words = env.o.answerWords(sid, ask.seq, 0);
  assert.match(words, new RegExp(PROBE_OPTIONS[0].label.replace('.', '\\.')));
  await env.agents.sendWithAttachments(sid, words, 'human', { requestedBy: PROBE });
  assert.ok(tx().some((e) => e.kind === 'assistant' && e.text === PROBE_ANSWERED), 'the answer is recorded');
  assert.throws(() => env.o.answerWords(sid, ask.seq, 1), /already answered/, 'and the card is closed');
  assert.equal(tx().filter((e) => e.kind === 'tool_use').length, 1, 'an answer asks nothing new');

  assert.equal(started.length, 0, 'nothing started');
  assert.ok(!['starting', 'running'].includes(env.sessions.get(sid).info.status), env.sessions.get(sid).info.status);
  // A person's own login is not a probe: Ben's message goes to a real orchestrator (here, the stub that refuses).
  assert.equal(isProbeLogin(BEN.userId), false);
});

// w8913: a cell drops its chats of probe logins the hub no longer lists (stills on 3c0d870 showed old ones in four sidebars).
test("a cell's chats of probe logins go once the hub's people list no longer names them; nobody else's do", () => {
  const chat = (id: string, userId: string | undefined, role: SessionInfo['orchestratorRole'] = 'personal') =>
    ({ id, kind: 'orchestrator', orchestratorRole: role, requestedBy: userId ? { userId, displayName: 'w8913 probe' } : undefined }) as SessionInfo;
  const sessions = [
    chat('old-probe', 'probe-0a1b2c3d'),
    chat('live-probe', 'probe-11112222'),
    chat('ben', 'ben'),
    chat('gone-person', 'scott'),
    chat('dispatcher', undefined, 'dispatcher'),
    { id: 'worker', kind: 'agent', requestedBy: { userId: 'probe-0a1b2c3d', displayName: 'x' } } as unknown as SessionInfo,
  ];
  assert.deepEqual(goneProbeChats(sessions, new Set(['ben', 'probe-11112222'])), ['old-probe']);
  assert.deepEqual(goneProbeChats(sessions, new Set(['ben', 'probe-0a1b2c3d', 'probe-11112222'])), []);
});

test('a probe-shaped name is reserved for fffctl user probe', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8927-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('ben', 'ben-password-1234');
  await assert.rejects(auth.setUser('probe-0a1b2c3d', 'probe-password-1234', { role: 'member' }), /reserved for fffctl user probe/);
  await auth.setUser('probe-0a1b2c3d', 'probe-password-1234', { role: 'member', probe: true });
  assert.ok(auth.accounts().some((u) => u.userId === 'probe-0a1b2c3d'));
  assert.ok(!JSON.stringify(fs.readdirSync(dir).map((f) => (f.endsWith('.json') ? fs.readFileSync(path.join(dir, f), 'utf8') : ''))).includes('"probe":true'), 'the flag is not stored');
});

test("the probe's stills become attachments: plain names in the request's own folder only, and the folder goes", async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'w8927-stills-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const dir = path.join(data, PROBE_STILLS_DIR);
  const ask = (id: string, files: string[], make = files) => {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    for (const f of make) fs.writeFileSync(path.join(dir, id, f), 'png');
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ files, by: 'ben' }));
  };
  const added: string[] = [];
  const add = async (file: string, by: string) => {
    added.push(`${path.basename(file)} by ${by}`);
    return { id: `att-${added.length}` };
  };
  const answer = (id: string) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.result.json`), 'utf8'));

  ask('11111111-good', ['desktop-01-all-projects.png', 'phone-01-all-projects.png']);
  ask('22222222-escape', ['../secret.png'], []);
  ask('33333333-missing', ['desktop-01-x.png'], []);
  fs.writeFileSync(path.join(data, 'outside.png'), 'secret');
  ask('44444444-link', ['link.png'], []);
  let linked = true;
  try {
    fs.symlinkSync(path.join(data, 'outside.png'), path.join(dir, '44444444-link', 'link.png'));
  } catch {
    linked = false; // Windows without the right to make links
  }
  assert.equal(await serveProbeStills(data, add), 4);
  assert.deepEqual(answer('11111111-good'), { ok: true, stills: [{ name: 'desktop-01-all-projects.png', id: 'att-1' }, { name: 'phone-01-all-projects.png', id: 'att-2' }] });
  assert.deepEqual(added, ['desktop-01-all-projects.png by ben', 'phone-01-all-projects.png by ben']);
  assert.match(answer('22222222-escape').error, /not a still's name/);
  assert.equal(answer('33333333-missing').ok, false);
  if (linked) assert.match(answer('44444444-link').error, /not a file/);
  assert.equal(added.length, 2, 'nothing else was added');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.endsWith('.result.json')), [], 'every request and folder is gone');
});

test('--browser takes only a script of the release (e2e/probe/NAME.spec.ts)', () => {
  const root = path.join(import.meta.dirname, '..');
  assert.equal(liveScript(root, 'master-view'), `${LIVE_DIR}/master-view.spec.ts`);
  for (const bad of ['../master-view', 'master-view.spec', 'Master', '', undefined, 'a/b']) assert.ok(liveScript(root, bad) instanceof Error, String(bad));
  const none = liveScript(root, 'no-such-check');
  assert.ok(none instanceof Error && /there are: .*master-view/.test(none.message), String(none));
});

test("the browser gets the probe's session as a storage state, and each test of the report becomes a check", () => {
  assert.deepEqual(storageState('http://127.0.0.1:8787', 'ffsb_session=abc; ffsb_device=d=1'), {
    cookies: [
      { name: 'ffsb_session', value: 'abc', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' },
      { name: 'ffsb_device', value: 'd=1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Strict' },
    ],
    origins: [],
  });
  const checks = reportChecks({
    suites: [
      {
        title: 'master-view.spec.ts',
        specs: [
          {
            title: 'All projects',
            tests: [
              { projectName: 'desktop', results: [{ status: 'passed' }] },
              { projectName: 'phone', results: [{ status: 'failed', error: { message: '\u001b[31mError: final-factory: its card is on the Waiting list\u001b[39m\n\nExpected: visible' } }] },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(checks, [
    { what: 'browser, desktop: All projects', want: 'passed', got: 'passed', ok: true },
    { what: 'browser, phone: All projects', want: 'passed', got: 'failed: Error: final-factory: its card is on the Waiting list', ok: false },
  ]);
  // w8913: what the script printed as `measured: ...` is shown with its test's check; other output is not.
  const timed = reportChecks({
    suites: [
      {
        specs: [
          {
            title: 'tabs',
            tests: [{ projectName: 'phone', results: [{ status: 'passed', stdout: [{ text: 'measured: wingman: its page up 412 ms\nnoise\n' }, { text: '\u001b[2mmeasured: legal: 380 ms\u001b[22m\n' }] }] }],
          },
        ],
      },
    ],
  });
  assert.deepEqual(timed, [
    { what: 'browser, phone: tabs', want: 'passed', got: 'passed', ok: true },
    { what: 'browser, phone: measured', want: 'a number', got: 'wingman: its page up 412 ms', ok: true },
    { what: 'browser, phone: measured', want: 'a number', got: 'legal: 380 ms', ok: true },
  ]);
  // w8993: a skipped test checked nothing: it fails, with the skip's reason (the voice probe's phone clip read "skipped" as a PASS).
  const skipped = reportChecks({
    suites: [
      {
        specs: [
          {
            title: 'a clip',
            tests: [
              { projectName: 'phone', annotations: [{ type: 'skip', description: 'one size is enough' }], results: [{ status: 'skipped' }] },
              { projectName: 'desktop', results: [{ status: 'skipped', annotations: [] }] },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(skipped, [
    { what: 'browser, phone: a clip', want: 'passed', got: 'skipped: one size is enough', ok: false },
    { what: 'browser, desktop: a clip', want: 'passed', got: 'skipped: no reason given', ok: false },
  ]);
});

test('a browser run that writes no report, or runs over its limit, fails with the reason; its scratch goes either way', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8927-run-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const fake = (exit: number | null, stderr = '') =>
    (() => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => setImmediate(() => child.emit('close', null)) });
      if (exit !== null)
        setImmediate(() => {
          child.stderr.emit('data', Buffer.from(stderr));
          child.emit('close', exit);
        });
      return child;
    }) as never;
  const run = (name: string, spawn: never, timeoutMs?: number) =>
    runLive({ root: base, script: 'e2e/probe/x.spec.ts', base: 'http://127.0.0.1:1', cookie: 'a=b', login: 'probe-0a1b2c3d', projects: ['a', 'b'], outDir: path.join(base, name, 'out'), tmp: path.join(base, name, 'tmp'), spawn, timeoutMs });
  const crashed = await run('crash', fake(1, 'browserType.launch: Executable does not exist at /srv/fff/app/browsers/chromium\n'));
  assert.equal(crashed.checks.length, 1);
  assert.equal(crashed.checks[0].ok, false);
  assert.match(crashed.checks[0].got, /exit 1: browserType\.launch: Executable does not exist/);
  assert.equal(fs.existsSync(path.join(base, 'crash', 'tmp')), false, 'the storage state and scratch are gone');
  const slow = await run('slow', fake(null), 50);
  assert.match(slow.checks.at(-1)!.got, /stopped at the limit/);
  assert.equal(fs.existsSync(path.join(base, 'slow', 'tmp')), false);
});

// w8988: the live look probe took about twenty stills at each size; the first 20 by name were all the desktop's, and a busy
// portal took longer than 30 s to keep twenty, so the run came back with no stills at all.
test('a run with more stills than the portal keeps hands over some of every size, and waits as long as their count needs', () => {
  const names = [...Array(30)].flatMap((_, i) => [`desktop-${String(i).padStart(2, '0')}.png`, `phone-${String(i).padStart(2, '0')}.png`]);
  const kept = pickStills(names);
  assert.equal(kept.length, MAX_STILLS);
  assert.equal(kept.filter((n) => n.startsWith('phone-')).length, MAX_STILLS / 2);
  assert.ok(kept.includes('desktop-00.png') && kept.includes('phone-00.png'));
  assert.deepEqual(pickStills(['phone-a.png', 'desktop-b.png']), ['desktop-b.png', 'phone-a.png']);
  assert.deepEqual(pickStills(['a-1.png', 'a-2.png', 'a-3.png', 'b-1.png'], 3), ['a-1.png', 'a-2.png', 'b-1.png']);
  assert.equal(stillsWaitSeconds(30, 0), 30);
  assert.ok(stillsWaitSeconds(30, 20) >= 60);
});
