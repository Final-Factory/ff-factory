import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents, DISCORD_RULES, FF1_STILLS_RULE, MERGE_RULES } from './agents.ts';
import { Identity } from './identity.ts';
import { PROJECT_DEFAULTS, brandName, branded, checkProjectConfig, productName, projectBrief, projectOf, projectView, type Config, type ProjectConfig } from './config.ts';
import type { Requester, UserInfo } from '../shared/types.ts';
import { PROJECT_SUGGESTIONS, PROJECT_TIMER_EXAMPLE, homeSuggestions, timerExample } from '../shared/projectHome.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';

/**
 * The project seam (docs/project.md): one FF Factory core, a portal per job. Config `project` names the job, points at
 * its brief files and drops the Unity, community and pull-request parts of the briefs; with it unset the briefs are
 * Final Factory's, unchanged.
 */

useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner' }];
const SB = { id: 'alpha', path: '/sb/alpha', branch: 'front-desk', purpose: 'a task', unity: { state: 'stopped' } };
const MACHINE = { id: 'office', repoPath: '/r', platform: 'linux', sandboxRoot: '/s' };

type Briefs = {
  machineSandboxBrief(m: unknown, sb: unknown): string;
  dispatcherBrief(): string;
  personalBrief(r: Requester): string;
};

function world(t: { after: (fn: () => void | Promise<void>) => void }, project?: Partial<ProjectConfig>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-project-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    machines: {},
    ...(project ? { project } : {}),
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const append = () => (agents.orchestratorOptions(agents.orchestrators.personalFor(BEN).info) as { systemPrompt: { append: string } }).systemPrompt.append;
  return { briefs: agents as unknown as Briefs, append, dir, agents };
}

test('unset, the project is Final Factory and every brief keeps its game parts', (t) => {
  assert.deepEqual(projectOf({}), PROJECT_DEFAULTS);
  assert.equal(projectBrief({}, 'workerBriefFile'), '');
  const { briefs, append } = world(t);
  const worker = briefs.machineSandboxBrief(MACHINE, SB);
  assert.match(worker, /isolated sandbox of the Final Factory repo on the machine/);
  for (const part of ['\n## Unity\n', '\n## Waiting on CI\n', DISCORD_RULES, MERGE_RULES, "The user wants work landing on the game repo's `master`"]) assert.ok(worker.includes(part), part.slice(0, 40));
  assert.ok(!worker.includes('## This deployment'));
  for (const brief of [briefs.dispatcherBrief(), briefs.personalBrief(BEN)]) {
    assert.match(brief, /parallel work on \*\*Final Factory\*\* \(a Unity 6 DOTS space automation game with deterministic lockstep multiplayer\)/);
    assert.match(brief, /\*\*Sandboxes\*\*: git worktrees of the game repo/);
  }
  assert.ok(!append().includes('## This deployment'));
});

test("another job's portal: its name, its own world and deployment briefs, and no Unity, community or pull-request rules", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-project-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string) => {
    fs.writeFileSync(path.join(dir, name), `${text}\n`);
    return path.join(dir, name);
  };
  const { briefs, append } = world(t, {
    name: 'Ken Martin Audiology',
    description: "a three-person audiology practice's front office",
    unity: false,
    community: false,
    integration: 'local',
    worldBriefFile: file('world.md', '- **Workspaces**: git worktrees of the practice-ops repo.'),
    orchestratorBriefFile: file('orch.md', 'Patients here are made up.'),
    workerBriefFile: file('worker.md', 'Propose; a person approves on a card, then you merge to main.'),
  });
  const worker = briefs.machineSandboxBrief(MACHINE, SB);
  assert.match(worker, /isolated sandbox of the Ken Martin Audiology repo on the machine/);
  for (const gone of ['\n## Unity\n', '\n## Waiting on CI\n', DISCORD_RULES, MERGE_RULES, "landing on the game repo's"]) assert.ok(!worker.includes(gone), `dropped: ${gone.slice(0, 40)}`);
  assert.match(worker, /Commit on `front-desk` as you reach good checkpoints\. This project takes no pull requests and runs no CI/);
  assert.match(worker, /## Evidence before you act\n/, 'the evidence rule stays');
  assert.ok(worker.includes('## This deployment\nPropose; a person approves on a card, then you merge to main.\n\n## Reporting\n'), 'deployment brief before Reporting');
  for (const brief of [briefs.dispatcherBrief(), briefs.personalBrief(BEN)]) {
    assert.match(brief, /parallel work on \*\*Ken Martin Audiology\*\* \(a three-person audiology practice's front office\)/);
    assert.ok(brief.includes('- **Workspaces**: git worktrees of the practice-ops repo.\n- **Your tools**: '), 'its own world');
    assert.ok(!/git worktrees of the game repo|\*\*FFBox\*\* \(Lothsahn/.test(brief), "Final Factory's world is gone");
  }
  assert.ok(append().includes('\n\n## This deployment\nPatients here are made up.'));
});

test('a brief file that cannot be read leaves the brief as it was', (t) => {
  const { briefs } = world(t, { workerBriefFile: path.join(os.tmpdir(), 'ffsb-no-such-brief.md') });
  assert.ok(!briefs.machineSandboxBrief(MACHINE, SB).includes('## This deployment'));
});

test('config project is checked at load', () => {
  checkProjectConfig({});
  checkProjectConfig({ project: { name: 'X', unity: false, integration: 'local' } });
  for (const [bad, why] of [
    [[], /is an object/],
    [{ name: '' }, /project\.name is a non-empty string/],
    [{ unity: 'no' }, /project\.unity is true or false/],
    [{ integration: 'push' }, /project\.integration is "pull-request" or "local"/],
    [{ suggestions: 'Check benefits' }, /project\.suggestions is a list of at most 6/],
    [{ suggestions: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, /project\.suggestions is a list of at most 6/],
    [{ heading: ' ' }, /project\.heading is a non-empty string/],
    [{ timerExample: '' }, /project\.timerExample is a non-empty string/],
    [{ timerExample: ['every hour'] }, /project\.timerExample is a non-empty string/],
  ] as const) assert.throws(() => checkProjectConfig({ project: bad as never }), why);
  checkProjectConfig({ project: { name: 'X', suggestions: ['Check the queue'], timerExample: 'check the queue every hour' } });
});

// w8938 ("Final Factory is just one of the projects"): a project's page offered the game's chips ("Start work on spec
// 098", "Read the Discord forums and find bugs") and the game's timer ("check FFBox for new desync PRs every hour")
// unless its config named its own, and a new project's config names none (deploy/vm/guest/fff-cell writes its name only).
test("a project's home is its own: its config's lines win, Final Factory keeps the game's, any other project gets neutral ones", () => {
  const home = (cfg: Parameters<typeof projectView>[0]) => {
    const view = projectView(cfg);
    return { chips: homeSuggestions(view), timer: timerExample(view) };
  };
  // Final Factory with no key: exactly what its page showed before.
  assert.deepEqual(home({}), {
    chips: ["What's running, and what needs me?", 'Start work on spec 098', 'Play the tutorial single-player and log the bugs', 'Read the Discord forums and find bugs'],
    timer: 'check FFBox for new desync PRs every hour',
  });
  // A project as the hub creates it (its name and nothing else): lines that hold for any repository.
  const cell = home({ project: { name: 'Wingman' } });
  assert.deepEqual(cell, { chips: [...PROJECT_SUGGESTIONS], timer: PROJECT_TIMER_EXAMPLE });
  assert.ok(cell.chips.length >= 3 && cell.chips.length <= 6);
  for (const line of [...cell.chips, cell.timer]) assert.doesNotMatch(line, /spec \d|tutorial|discord|ffbox|desync|unity|final factory|\bmax\b/i, line);
  // The project's own lines win, each by itself: chips without a timer example keep the neutral example, and the reverse.
  assert.deepEqual(home({ project: { name: 'Ken Martin Audiology', suggestions: ["Check tomorrow's benefits"], timerExample: "check tomorrow's schedule every morning at 7" } }), {
    chips: ["Check tomorrow's benefits"],
    timer: "check tomorrow's schedule every morning at 7",
  });
  assert.deepEqual(home({ project: { name: 'Wingman', suggestions: ['Triage the inbox'] } }), { chips: ['Triage the inbox'], timer: PROJECT_TIMER_EXAMPLE });
  assert.deepEqual(home({ project: { name: 'Wingman', timerExample: 'check the inbox every hour' } }), { chips: [...PROJECT_SUGGESTIONS], timer: 'check the inbox every hour' });
  // Final Factory's own config may replace its lines too.
  assert.deepEqual(home({ project: { suggestions: ['Cut a release'] } }), { chips: ['Cut a release'], timer: 'check FFBox for new desync PRs every hour' });
  // The page before its state has loaded, and a state from a server older than the project view: as before.
  assert.equal(homeSuggestions(undefined).length, 4);
  assert.equal(timerExample(undefined), 'check FFBox for new desync PRs every hour');
  // A cell's tab whose state names no project of its own (web/src/brand.ts pageProject marks it custom): neutral.
  assert.deepEqual(homeSuggestions({ custom: true }), PROJECT_SUGGESTIONS);
  assert.equal(timerExample({ custom: true, timerExample: '  ' }), PROJECT_TIMER_EXAMPLE);
});

test('the web app sees the project: Final Factory unchanged, another job by name with its own chips', () => {
  assert.deepEqual(projectView({}), { name: 'Final Factory', custom: false, product: 'Ryding Factory', community: true });
  assert.deepEqual(projectView({ project: { name: 'Ken Martin Audiology', community: false, heading: 'What should the office work on?', suggestions: ["Check tomorrow's benefits"] } }), {
    name: 'Ken Martin Audiology',
    custom: true,
    product: 'Ryding Factory',
    community: false,
    heading: 'What should the office work on?',
    suggestions: ["Check tomorrow's benefits"],
  });
  // w8938: the Timers dialog's example rides the same view, sent only when the config sets it.
  assert.deepEqual(projectView({ project: { name: 'Wingman', timerExample: 'check the inbox every hour' } }), { name: 'Wingman', custom: true, product: 'Ryding Factory', community: true, timerExample: 'check the inbox every hour' });
});

// w15 (Ben, 2026-11-14): the shared product is "Ryding Factory"; Final Factory's install keeps "FF Factory" for itself.
test("the product's name: Final Factory's install (the hub) reads Ryding Factory (w9003), another Ryding Factory for its project", () => {
  assert.equal(productName({}), 'Ryding Factory');
  assert.equal(brandName({}), 'Ryding Factory');
  assert.equal(branded('FF Factory ends the rest by itself; FF Factory\'s tools.', {}), 'FF Factory ends the rest by itself; FF Factory\'s tools.');
  const lens = { project: { name: 'Lens Scout' } as ProjectConfig };
  assert.equal(productName(lens), 'Ryding Factory');
  assert.equal(brandName(lens), 'Ryding Factory for Lens Scout');
  assert.equal(branded('FF Factory ends the rest by itself; FF Factory\'s tools. Final-Factory/ff-factory stays.', lens), "Ryding Factory ends the rest by itself; Ryding Factory's tools. Final-Factory/ff-factory stays.");
});

test("the briefs and tool texts name the product of their install", (t) => {
  const ff = world(t);
  const ffInfo = ff.agents.orchestrators.personalFor(BEN).info;
  assert.ok(ff.append().includes('FF Factory'), "Final Factory's briefs unchanged");
  assert.ok(!ff.append().includes('Ryding Factory'));
  assert.ok(ff.agents.orchestratorBelt(ffInfo).some((tl) => tl.description.includes('FF Factory')));
  const lens = world(t, { name: 'Lens Scout', unity: false, community: false });
  const lensInfo = lens.agents.orchestrators.personalFor(BEN).info;
  assert.ok(lens.append().includes('Ryding Factory'));
  assert.ok(!lens.append().includes('FF Factory'), 'no FF Factory left in its orchestrator brief');
  assert.ok(lens.agents.orchestratorBelt(lensInfo).every((tl) => !tl.description.includes('FF Factory')), 'nor in its tool texts');
});

test('w7865: the dispatcher and every orchestrator are pointed at the ui rules for FF1 stills, which route them to the cached-player tool, unpinned and batched', (t) => {
  const { briefs, agents } = world(t);
  assert.match(briefs.dispatcherBrief(), /`read_rules ui` before you brief it or pass on its stills[^\n]*FF1 reference stills too \(w7865/);
  assert.match(briefs.personalBrief(BEN), /`read_rules ui` before you brief FF1 stills \(w7865\)/);
  for (const owner of [undefined, BEN]) assert.ok(agents.rulesText('ui', owner).includes(`\n6. ${FF1_STILLS_RULE}`), 'the ui topic carries the rule');
  assert.match(FF1_STILLS_RULE, /scripts\/stills\/ff1_stills\.py/);
  assert.match(FF1_STILLS_RULE, /Never pin one to a computer for its screen or its player cache/);
  assert.match(FF1_STILLS_RULE, /one batch: start one worker on them all/);
});
