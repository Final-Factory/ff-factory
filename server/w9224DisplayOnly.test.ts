import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { Requester, TranscriptEvent, UserInfo } from '../shared/types.ts';
import { classifyOrchestratorNotice, DISPLAY_DIGEST_MARK, formatDisplayDigest, MAX_DISPLAY_DIGEST } from '../shared/displayOnly.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { setVaultContext } from './vault.ts';
import { useFakeVault } from './testVault.ts';

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const CARA: Requester = { userId: 'cara', displayName: 'Cara' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner', portal: true },
  { ...LOTH, role: 'member', portal: true },
  { ...CARA, role: 'member' },
];

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makePortal(t: { after: (fn: () => void | Promise<void>) => void }, opts: { cellMode?: boolean; projectName?: string } = {}) {
  useFakeVault();
  t.after(() => setVaultContext(undefined));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w9224-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    ...(opts.cellMode ? { cellMode: true } : {}),
    ...(opts.projectName ? { project: { name: opts.projectName, description: `${opts.projectName} project` } } : {}),
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const o = agents.orchestrators;
  t.after(async () => {
    o.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    // a background save still running writes into the folder being removed (ENOTEMPTY on CI, w11591)
    await store.saved();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cfg, store, sessions, agents, o };
}

test('w9224 classifier: routine display-only notices skip waking; actionable or uncertain notices fail open to wake', () => {
  const displayOnlyCases = [
    '[dispatch] w9196 "FFU: video memory analysis": started worker 64f81f8a "w9196: FFU VRAM" in lothdesktop/agent13 on gemini-4-neon.',
    '[dispatch] w9212 "worker-fence.md facts": blocked on CI on Final-Factory/ff-factory#2264 (CI on PR #2264); its worker aa3076f3 stopped polling and is resumed when that clears.',
    '[dispatch] w9219 "FFU: prefer DX12 on Intel Arc": blocked on w9217 finishing (w9217 DX12 fix); it starts by itself when that clears.',
    '[dispatch] w9220 "FF1: video memory breakdown": queued for capacity on lothdesktop.',
    '[dispatch] w8878 "FFU one map step 9": unblocked: it waited on CI on Final-Factory/ffu#2317 (CI on ffu PR #2317), and CI finished: all 1 workflow runs passed; its worker abc12345 carries on now.',
    '[dispatch] w9219 "FFU: prefer DX12 on Intel Arc": unblocked: it waited on w9217 finishing (w9217 DX12 fix), and w9217 closed as done; the dispatcher starts it next.',
    '[dispatch] w9150 "Post-deploy probe": unblocked: it waited on portal deploy (PR #2260), and the portal deployed; its worker def45678 carries on now.',
    '[dispatch] w9001 "Fix belts": sent to worker ab12cd34 "Belts" in m3/slot1.',
    '[dispatch] w9002 "Crash report": sent to FFBox (ffagent class).',
    '[dispatch] w9003 "Same bug": linked to running worker ab12cd34.',
    '[dispatch] w9004 "Same bug": merged into w9003 "Fix belts" (active: worker ab12).',
    '[dispatch] w9005 "Post deploy check": the deploy happened (abc123); its worker ab12cd34 carries on with its step after it.',
    '[worker update] agent "w9212: worker-fence.md" (session aa3076f3) (requested by lothsahn) in sandbox lothdesktop/agent9 finished a turn. Its final message:\n\nw9212: still open: blocked on CI on Final-Factory/ff-factory#2264',
    '[worker update] agent "w9213: cache rebuild" (session 5a8d3558) (requested by ben) in sandbox lothdesktop/slot1 finished a turn. Its final message:\n\nw9213: still open: waiting on PR #4724',
    '[intake auto-closed] 3 intake requests closed as done because their work already merged: w101, w102, w103.',
    '[ledger cleanup] asked its worker whether it is done 1: w8989 "project tab under 100 ms" (worker 48c6701e, no word for 26 h).',
    '[ledger cleanup] resumed 1: w9100 "fix shader" (worker ab12cd34).',
  ];
  for (const text of displayOnlyCases) {
    const r = classifyOrchestratorNotice(text);
    assert.equal(r.displayOnly, true, `expected displayOnly for: ${text} (got ${r.reason})`);
    assert.ok(r.digestLine && r.digestLine.length > 0, `expected digestLine for: ${text}`);
  }

  const mustWakeCases = [
    // Questions, [needs you], [orchestrator step], [follow-ups to file]
    '[needs you] w9202 "Spend meter"\nQuestion (its worker a7ba8ec5 stopped and waits on lothsahn):\nLet this worker read the spend record?',
    '[orchestrator step] w8989 "project tab under 100 ms"\nIts worker 48c6701e ended its turn waiting on you, ben\'s orchestrator.',
    '[follow-ups to file] w9216 "Intel Arc Vulkan leak"\nIts worker f2d8588d wrote 2 follow-up requests to file.',
    // Dispatch notices that must wake (quiet chat ALWAYS_SHOWS + questions + failures/declines + non-CI machine unblocks)
    '[dispatch] w9001 "Fix belts": a question.\nWhich save shows it?',
    '[dispatch] w8879 "FFU one map": may wait forever: w9211 has nothing to wake it.',
    '[dispatch] w8900 "Old work": stalled: no worker for 48 h. Close it, or reopen it.',
    '[dispatch] w8901 "Handoff": handed to you by Ben; it is yours now.',
    '[dispatch] w8902 "Duplicate": declined.\nAlready covered.',
    '[dispatch] w9138 "m5 fence": unblocked: it waited on m5 coming back online (offline since 12:57Z), and m5 is online; the dispatcher starts it next.',
    '[dispatch] w9138 "m5 fence": blocked on m5 coming back online (m5 dropped); it starts by itself when that clears.',
    '[dispatch] w9139 "Deploy gate": blocked on CI on Final-Factory/ff-factory#2200, which cannot clear while the portal\'s automatic deploy waits on that CI.',
    '[dispatch] w9140 "Pair run": queued for capacity; note: pair run w9130 of the same pull request already finished: if this runs the same commit it is a repeat, so reject it (w2057).',
    // Worker updates that must wake (empty, quota/error, DONE, substantive findings, permission wait, waiting on person, question)
    '[worker update] agent "w9196: FFU VRAM" (session 64f81f8a) (requested by lothsahn) in sandbox lothdesktop/agent13 finished a turn. Its final message:\n\n',
    '[worker update] agent "w8946: Cell plan" (session da1440b8) (requested by ben) in sandbox biscuit/agent2 finished a turn. Its final message:\n\n⚠ Individual quota reached. Resets in 55h.',
    '[worker update] agent "w9213: cache rebuild" (session 5a8d3558) (requested by ben) in sandbox lothdesktop/slot1 finished a turn. Its final message:\n\nDONE: w9213\nAll checks passed.',
    '[worker update] agent "w9213: cache rebuild" (session 5a8d3558) (requested by ben) in sandbox lothdesktop/slot1 finished a turn. Its final message:\n\nw9213: still open: waiting on Ben to approve the rebuild',
    '[worker update] agent "w9213: cache rebuild" (session 5a8d3558) (requested by ben) in sandbox lothdesktop/slot1 finished a turn. Its final message:\n\nShould I rebuild the other 7 entries too?',
    '[worker update] agent "w9213: cache rebuild" (session 5a8d3558) (requested by ben) in sandbox lothdesktop/slot1 finished a turn. Its final message:\n\nI found the root cause in build_player.sh and opened PR #4724.',
    '[worker update] agent "Host" (session s1) (requested by Ben) on machine m5 is waiting for permission to use Bash with {"command":"ls"}. You cannot approve it; tell the user it needs them.',
    // Quiet chat ALWAYS_SHOWS and other actionable notices
    '[heartbeat] 2 worker(s) busy:\n- ab12',
    '[from another owner] Ben added a note to your request w1.',
    '[from another person] Cara sent a message for your worker ab12.',
    '[app restarted] FF Factory restarted while you were working on a message.',
    '[person message] From Ben\'s orchestrator (user id ben), written for Ben:\n\nCan we ship?\n\nThis is Ben\'s message to Lothsahn, relayed by FF Factory.',
    '[ledger] w9202 "Spend meter" (lothsahn\'s) closed as done: worker a7ba8ec5 said DONE: w9202.',
    '[ledger cleanup] stalled, for you to close or reopen 1: w9001 "Old task" (no worker).',
    '[ledger cleanup] escalated to you: its error needs a person 1: w9002 "Broken" (auth error).',
    '[ops worker] finished a turn (job: live probe):\nAll 39 checks passed.',
    '[ffu main RED] ffu main is red: run 49192568299 failed.',
    '[wake_me] Time is up. Your note: check m5.',
    '[timer t1 "Daily check"] Time to run the check.',
    '[unknown future tag] Something new we have never seen before.',
  ];
  for (const text of mustWakeCases) {
    const r = classifyOrchestratorNotice(text);
    assert.equal(r.displayOnly, false, `expected WAKE (fail-open) for: ${text} (got displayOnly: ${r.reason})`);
  }
});

test('w9224 multi-person & multi-project: shared no-wake rule applies to Ben, Lothsahn, and Cara across hub project, portal chat, and a second project cell', async (t) => {
  // Project 1: Hub ("Final Factory") — also hosts portal orchestrators ("FF Factory")
  const hub = makePortal(t, { cellMode: false, projectName: 'Final Factory' });
  // Project 2: Second project cell ("Wingman") — cellMode: true
  const cell = makePortal(t, { cellMode: true, projectName: 'Wingman' });

  // Verify zero per-person config: neither quietChat nor any per-person flag is set.
  assert.equal(hub.cfg.orchestrator.quietChat, undefined);
  assert.equal(cell.cfg.orchestrator.quietChat, undefined);

  // Send display-only [dispatch] and [worker update] notices to 3 people across 2 projects (plus portal chat)
  const d1 = '[dispatch] w101 "Fix belts": started worker ab12cd34 "w101: Fix belts" in m3/slot1 on sonnet.';
  const d2 = '[dispatch] w101 "Fix belts": blocked on CI on Final-Factory/FinalFactory#999 (CI on PR #999); its worker ab12cd34 stopped polling and is resumed when that clears.';
  const wu = '[worker update] agent "w101: Fix belts" (session ab12cd34) (requested by Ben) in sandbox m3/slot1 finished a turn. Its final message:\n\nw101: still open: blocked on CI on Final-Factory/FinalFactory#999';

  hub.o.toPeople([BEN, LOTH, CARA], d1);
  hub.o.toPeople([BEN, LOTH, CARA], d2);
  hub.o.toPeople([BEN, LOTH, CARA], d2); // duplicate consecutive notice collapses in digest
  hub.o.toPeople([BEN, LOTH, CARA], wu);

  // Second project (Wingman cell) — same shared code path for Ben and Lothsahn
  const cellNotice = '[dispatch] w201 "Wingman HUD": started worker ef56ab78 "w201: Wingman HUD" in beast/agent1 on opus.';
  cell.o.toPeople([BEN, LOTH], cellNotice);

  // Give any accidental async turn a chance to start
  await new Promise((r) => setTimeout(r, 40));

  for (const [label, portal, people, expectedCount] of [
    ['hub/Final Factory', hub, [BEN, LOTH, CARA], 4],
    ['cell/Wingman', cell, [BEN, LOTH], 1],
  ] as const) {
    for (const person of people) {
      const chat = portal.o.personalOf(person.userId);
      assert.ok(chat, `${label}: ${person.displayName}'s orchestrator exists`);
      // Orchestrator did NOT wake: 0 turns, no process started, no 'user' transcript events
      assert.equal(chat.info.turns, 0, `${label}: ${person.displayName} got 0 orchestrator turns`);
      assert.equal(chat.live, false, `${label}: ${person.displayName}'s process was never started`);
      const events = portal.store.readTranscript(chat.info.id);
      const userEvents = events.filter((e) => e.kind === 'user');
      const sysEvents = events.filter((e): e is Extract<TranscriptEvent, { kind: 'system' }> => e.kind === 'system');
      assert.equal(userEvents.length, 0, `${label}: ${person.displayName} has 0 user turn events`);
      assert.equal(sysEvents.length, expectedCount, `${label}: ${person.displayName} sees all ${expectedCount} plain system lines in feed`);
      assert.ok((chat.info.displayDigest?.length ?? 0) > 0, `${label}: ${person.displayName} has pending displayDigest`);
    }
  }

  // Verify consecutive duplicate collapse in Ben's hub digest: 4 feed lines -> 3 digest entries, with (×2) on the repeated blocked line
  const benHub = hub.o.personalOf(BEN.userId)!;
  assert.equal(benHub.info.displayDigest!.length, 3);
  assert.match(benHub.info.displayDigest![1], /\(×2\)$/);

  // Now send a REAL message from Ben to his hub orchestrator and verify the digest is delivered and cleared,
  // while the transcript keeps Ben's own message clean (without the digest pasted into his bubble).
  hub.sessions.send(benHub.info.id, 'What is the status of w101?', 'human', undefined, { requestedBy: BEN });
  await until('Ben hub orchestrator finishes real turn', () => benHub.info.turns >= 1 && benHub.info.status === 'idle');

  assert.equal(benHub.info.displayDigest, undefined, 'displayDigest cleared after next real turn');
  const benEvents = hub.store.readTranscript(benHub.info.id);
  const humanMsg = benEvents.find((e): e is Extract<TranscriptEvent, { kind: 'user' }> => e.kind === 'user' && e.from === 'human');
  assert.equal(humanMsg?.text, 'What is the status of w101?', 'person transcript bubble stays clean');
  // fakeQuery echoes the prompt it received in its assistant reply, proving the model received the compact digest
  const assistantReply = benEvents.find((e): e is Extract<TranscriptEvent, { kind: 'assistant' }> => e.kind === 'assistant');
  assert.ok(assistantReply?.text.includes(DISPLAY_DIGEST_MARK), 'model received the batched display digest on its next real turn');
  assert.ok(assistantReply?.text.includes('[dispatch] w101'), 'digest includes skipped dispatch update');
  assert.ok(assistantReply?.text.includes('[worker update]'), 'digest includes skipped status-only worker update');

  // Verify actionable notice STILL wakes Lothsahn's orchestrator immediately on the cell project
  const lothCell = cell.o.personalOf(LOTH.userId)!;
  assert.equal(lothCell.info.turns, 0);
  cell.o.toPeople([LOTH], '[needs you] w201 "Wingman HUD"\nQuestion (its worker ef56ab78 stopped and waits on Lothsahn):\nApprove the new layout?');
  await until('Lothsahn cell orchestrator wakes for [needs you]', () => lothCell.info.turns >= 1 && lothCell.info.status === 'idle');
  assert.equal(lothCell.info.displayDigest, undefined, 'cell orchestrator drained its digest on actionable wake');
});

test('w9224 digest cap and persistence: caps at MAX_DISPLAY_DIGEST with omitted count and survives Store reload', (t) => {
  const hub = makePortal(t);
  const ben = hub.o.personalFor(BEN);
  for (let i = 1; i <= MAX_DISPLAY_DIGEST + 5; i++) {
    hub.o.toPeople([BEN], `[dispatch] w${i} "Task ${i}": started worker s${i} in m3/slot1.`);
  }
  assert.equal(ben.info.turns, 0);
  assert.equal(ben.info.displayDigest?.length, MAX_DISPLAY_DIGEST);
  assert.equal(ben.info.displayDigestOmitted, 5);

  const formatted = formatDisplayDigest(ben.info.displayDigest!, ben.info.displayDigestOmitted);
  assert.ok(formatted.includes('(+5 earlier routine updates omitted)'));

  // Simulate portal restart: flush and reload Store from disk and confirm displayDigest persisted
  hub.store.flush();
  const reloaded = new Store(hub.dir);
  const saved = reloaded.sessions.get(ben.info.id);
  assert.equal(saved?.displayDigest?.length, MAX_DISPLAY_DIGEST);
  assert.equal(saved?.displayDigestOmitted, 5);
});
