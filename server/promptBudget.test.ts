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
import { EARLY_COMPACT_DEFAULTS } from './autoCompact.ts';
import { opsBrief } from './opsWorker.ts';
import { workerRuleText, WORKER_RULE_TOPICS } from './workerRules.ts';
import type { Config } from './config.ts';
import type { SessionInfo, UserInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';

useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

/**
 * Prompt budgets (w8914, docs/harness-cleanup in final-factory-agents, plan PR 6). Every worker turn carries the
 * rendered brief and the tool descriptions, and every call re-reads them; they grew by a line at a time (the
 * audit measured 34 to 37 KB of brief and 47 KB of tool descriptions in December 2026). Each text below has a cap
 * two-sided, like the skills' budgets in final-factory-agents (scripts/check_sizes.py):
 * - more than HEADROOM over its SIZE fails: cut as many bytes as the change adds, from the same text. Raise a SIZE only
 *   with an owner's own words raising it, quoted in the comment and the pull request (Ben, 2026-12-17, w8978: "Added always-loaded text costs as many bytes cut, unless an owner raises the cap.");
 * - more than SLACK under it fails too: a cut lowers its SIZE in the same pull request, so the room does not fill again.
 * SIZE is what was measured on 2026-12-08 (UTF-8 bytes of the rendered text). HEADROOM (1 KB) is room for the work then
 * under way on w8913 (one portal for many projects), which touches these briefs; a later pull request may take it away.
 */
const HEADROOM = 1024;
const SLACK = 0.05;
const SIZE: Record<string, number> = {
  'worker brief, game sandbox, Windows': 36_472,
  'worker brief, game sandbox, macOS': 34_880,
  'worker brief, light folder, Windows': 34_092,
  'worker tool descriptions, game sandbox, Windows (sum)': 47_209,
  'ops brief': 19_079,
  'read_rules cleanup': 5_783,
  'read_rules saves': 2_832,
  'read_rules unity': 3_823,
};
/** Request ids (w1234) in the tool descriptions and read_rules topics, which every worker carries. A rule may keep its
 * incident; the count may not rise (beyond ID_HEADROOM, w8913's room) and a cut lowers it. */
const IDS = 80;
const ID_HEADROOM = 3;

const PEOPLE: UserInfo[] = [{ userId: 'ben', displayName: 'Ben', role: 'owner' }];

function world(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-budget-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/develop',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    machines: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return agents;
}

type Private = {
  machineSandboxBrief(m: unknown, sb: unknown): string;
  machineSandboxSpec(info: unknown, m: unknown, sb: unknown): { mcp?: { tools: { name: string; description: string }[] } };
};

function texts(agents: Agents): { sizes: Record<string, number>; ids: number } {
  const a = agents as unknown as Private;
  const win = { id: 'beast', repoPath: 'D:/work/FinalFactory', platform: 'win32', sandboxRoot: 'V:/ffw/sandboxes' };
  const mac = { id: 'm5', repoPath: '/Users/dev/FinalFactory', platform: 'darwin', sandboxRoot: '/Users/dev/ffsb' };
  const game = { id: 'alpha', path: 'V:/ffw/sandboxes/alpha', branch: 'fix-x', purpose: 'a fix', unity: { state: 'stopped' } };
  const light = { id: 'agent9', kind: 'light', path: 'V:/ffw/sandboxes/agent-work/agent9', branch: '', purpose: 'x' };
  const info = { id: 'sess1', requestedBy: { userId: 'ben', displayName: 'Ben' }, model: 'opus' } as unknown as SessionInfo;
  const tools = a.machineSandboxSpec(info, win, game).mcp?.tools ?? [];
  assert.ok(tools.length > 20, `expected the worker's machine tools, found ${tools.length}`);
  const descriptions = tools.map((t) => t.description).join('\n');
  const topics = Object.fromEntries(WORKER_RULE_TOPICS.map((t) => [`read_rules ${t}`, workerRuleText(t)]));
  const all: Record<string, string> = {
    'worker brief, game sandbox, Windows': a.machineSandboxBrief(win, game),
    'worker brief, game sandbox, macOS': a.machineSandboxBrief(mac, game),
    'worker brief, light folder, Windows': a.machineSandboxBrief(win, light),
    'worker tool descriptions, game sandbox, Windows (sum)': tools.map((t) => t.description).join(''),
    'ops brief': opsBrief('Ben'),
    ...topics,
  };
  const sizes = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, Buffer.byteLength(v)]));
  const ids = (descriptions + Object.values(topics).join('\n')).match(/(?<![\w/#-])w\d{3,5}(?![\w-])/g)?.length ?? 0;
  return { sizes, ids };
}

test('prompt budgets: each brief, topic and the tool descriptions stay within two-sided caps (w8914)', (t) => {
  const { sizes, ids } = texts(world(t));
  if (process.env.FF_PROMPT_BUDGET_MEASURE) console.log(JSON.stringify({ sizes, ids }, null, 1));
  assert.deepEqual(Object.keys(sizes).sort(), Object.keys(SIZE).sort(), 'every measured text has a SIZE and every SIZE a text');
  const problems: string[] = [];
  for (const [name, now] of Object.entries(sizes)) {
    const size = SIZE[name];
    if (now > size + HEADROOM) problems.push(`${name}: ${now} bytes, over its budget of ${size} + ${HEADROOM}. Cut as many bytes as the change adds from the same text; raise its SIZE in server/promptBudget.test.ts only with an owner's words raising it, quoted in the comment and the pull request (Ben, w8978)`);
    else if (now < size * (1 - SLACK)) problems.push(`${name}: ${now} bytes, more than ${SLACK * 100}% under its SIZE of ${size}. Lower its SIZE to ${now} in server/promptBudget.test.ts`);
  }
  if (ids > IDS + ID_HEADROOM) problems.push(`request ids in tool descriptions and read_rules topics: ${ids}, more than ${IDS} + ${ID_HEADROOM}. Keep the incident in the docs or the test that guards the rule, not in the text every worker carries`);
  else if (ids < IDS) problems.push(`request ids in tool descriptions and read_rules topics: ${ids}, fewer than ${IDS}. Lower IDS to ${ids} in server/promptBudget.test.ts`);
  assert.deepEqual(problems, []);
});

test('the per-call context figure in the worker brief is re-measured when early compaction changes (w8914)', () => {
  // FEWER_CALLS says "about 94k tokens, measured": docs/spend.md measured it under these defaults ("Result, rolled
  // out"). The figure went stale once (it said 345k after early compaction had cut it to 94k). If you change these,
  // measure the per-call context again (docs/spend.md), update FEWER_CALLS and the doc, then update this pin.
  assert.deepEqual({ ...EARLY_COMPACT_DEFAULTS }, { pilotPercent: 100, atTokens: 120_000, midTurnTokens: 150_000 });
});
