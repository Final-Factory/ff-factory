import type { Page } from '@playwright/test';
import type { AppState, LiveViewInfo, Machine, MachineSandbox, MachineStats, ServerEvent, SessionInfo, SystemStats, WorkItem } from '../shared/types.ts';
import { expect, expectNoHorizontalOverflow, isMobile, openSidebar, settle, signIn, test } from './fixtures.ts';
import { solidPng } from '../server/testLiveGame.ts';
import { boardCards, wholeBoard } from './probe/viewsCheck.ts';

// The sidebar's computers and the Overview board (web/src/components/Fleet.tsx, shared/fleet.ts): BEAST, then
// each machine with its sandboxes and their live agents (w536: none in a main clone). The page's WebSocket is intercepted and
// its state replaced with a fixed fleet, as in e2e/meters.spec.ts. The seeded worker "gallery1" stands in for an
// agent in a machine sandbox, so its page has a real transcript.

const NOW = new Date('2026-09-29T12:00:00Z');
const GB = 2 ** 30;
const min = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const git = (branch: string) => ({ branch, dirty: 0, untracked: 0, ahead: 1, behind: 0, upstream: `origin/${branch}`, at: NOW.toISOString(), head: { sha: 'abc1234', subject: 'Nightly: Windows runner', date: min(30) } });

const SYSTEM: SystemStats = {
  hostname: 'BEAST',
  platform: 'win32 10.0.26100',
  cpuModel: 'AMD Ryzen 9 7950X',
  cpuCount: 32,
  loadPct: 38,
  memTotalBytes: 128 * GB,
  memFreeBytes: 57 * GB,
  diskTotalBytes: 4000 * GB,
  diskFreeBytes: 1100 * GB,
  gpu: { name: 'NVIDIA GeForce RTX 5090', memTotalMiB: 32607, memUsedMiB: 14540, utilPct: 41 },
};

const stats = (loadPct: number, usedGB: number, totalGB: number, gpu: MachineStats['gpu']): MachineStats => ({
  hostname: 'x',
  platform: 'x',
  cpuModel: 'x',
  cpuCount: 16,
  loadPct,
  memTotalBytes: totalGB * GB,
  memFreeBytes: (totalGB - usedGB) * GB,
  memUsedBytes: usedGB * GB,
  diskTotalBytes: 2000 * GB,
  diskFreeBytes: 640 * GB,
  gpu,
  at: NOW.toISOString(),
});

const worker = (base: SessionInfo, id: string, title: string, status: SessionInfo['status'], ago: number, where: Partial<SessionInfo>): SessionInfo => ({
  ...base,
  // None of the live orchestrator's own pending facts: a wake_me another test set on it (e2e/compact.spec.ts) makes a
  // stopped copy one that resumes at its check-in, which holds its place and counts as live (shared/agentState.ts).
  wakeAt: undefined,
  wakeNote: undefined,
  queuedSend: undefined,
  backgroundTasks: undefined,
  backgroundJobs: undefined,
  heldSince: undefined,
  // w6863: nor its last reply. The fake orchestrator echoes other tests' messages, and one ending in "?" made a copy's
  // request read as waiting on its requester (shared/workState.ts asksAPerson), so it sorted above sb1's permission (w1521).
  lastResult: undefined,
  lastResultAt: undefined,
  waitingOn: undefined,
  id,
  kind: 'worker',
  title,
  status,
  lastActivityAt: min(ago),
  pendingPermissions: [],
  sandboxId: undefined,
  ...where,
});

const machineSb = (id: string, purpose: string, sessionIds: string[], unity: MachineSandbox['unity']['state'], branch: string): MachineSandbox => ({
  id,
  branch,
  base: 'origin/develop',
  path: `D:/work/ffsb/${id}`,
  purpose,
  status: 'ready',
  createdAt: min(300),
  unity: { state: unity, logPath: `D:/work/ffsb/${id}/Logs/sandbox-editor.log` },
  sessionIds,
  git: git(branch),
  // list_sandboxes' FREE, as the portal sends it (server/index.ts machineView, w2067).
  free: sessionIds.length === 0,
});

const machine = (id: string, extra: Partial<Machine>): Machine => ({
  id,
  host: id,
  purpose: 'unused',
  status: 'ready',
  online: true,
  repoPath: 'D:/work/mainrepo',
  home: 'C:/Users/dev',
  portalUrl: 'https://portal.example.ts.net',
  sessionIds: [],
  createdAt: min(9000),
  ...extra,
});

/** A request in the ledger (w1430: a chat on an open one is listed; one on a closed one folds behind "+N older"). */
const request = (id: string, status: WorkItem['status'], sessionIds: string[], extra: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: id,
  brief: '',
  priority: 'normal',
  keys: [],
  requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' },
  requesters: [{ userId: 'lothsahn', displayName: 'Lothsahn' }],
  humanAsked: true,
  status,
  createdAt: min(600),
  updatedAt: min(10),
  sessionIds,
  overlaps: [],
  asks: 0,
  log: [],
  ...extra,
});

/**
 * The fleet as the machines report it, before BEAST's sandboxes are put on its own daemon (onBeastsDaemon): BEAST's two
 * workers name their sandbox only. LothDesktop with a sandbox pool, the M5 without one (so no workers, w536), an offline M3.
 */
function fleetBase(s: AppState): AppState {
  const orch = s.sessions.find((x) => x.id === s.orchestratorId)!;
  const gallery = s.sessions.find((x) => x.id === 'gallery1')!;
  const sessions = [
    orch,
    worker(orch, 'b-play', 'Honest co-op: BEAST client', 'running', 1, { sandboxId: 'agent-a' }),
    worker(orch, 'b-old', 'Old build check', 'stopped', 400, { sandboxId: 'agent-a' }),
    { ...gallery, title: 'Nightly e2e: Windows leg', status: 'running' as const, lastActivityAt: min(2), sandboxId: undefined, machineId: 'lothdesktop', machineSandbox: 'sb1' },
    worker(orch, 'l-review', 'Review the nightly report', 'idle', 25, { machineId: 'lothdesktop', machineSandbox: 'sb1', requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' } }),
  ];
  return {
    ...s,
    sessions,
    // The idle reviewer is on an open request, so it is listed (w1430).
    work: [...(s.work ?? []), request('w900', 'active', ['l-review'])],
    standingAgents: [],
    delegations: [],
    providers: [],
    system: SYSTEM,
    host: { elevated: false },
    machines: [
      machine('lothdesktop', {
        name: 'LothDesktop',
        platform: 'win32',
        purpose: 'Spec 075 nightly e2e',
        sandboxRoot: 'D:/work/ffsb',
        maxSandboxes: 3,
        maxUnity: 2,
        sessionIds: ['l-review', 'gallery1'],
        git: git('075-nightly-windows'),
        sandboxes: [machineSb('sb2', 'unused', [], 'stopped', 'sandbox/sb2'), machineSb('sb1', 'Nightly e2e run', ['l-review', 'gallery1'], 'running', 'feature/fleet-view')],
      }),
      machine('m5', { platform: 'darwin', purpose: 'Honest co-op host', git: git('develop') }),
      machine('m3', { platform: 'darwin', online: false, lastSeen: min(180) }),
    ],
    machineStats: {
      lothdesktop: { ...stats(22, 41, 64, { name: 'NVIDIA GeForce RTX 4080', memTotalMiB: 16376, memUsedMiB: 6100, utilPct: 18 }), capacity: { agents: { used: 1, limit: 10 } } },
      m5: stats(64, 34, 64, { name: 'Apple M5 Max', memTotalMiB: 65536, memUsedMiB: 9216, utilPct: 71, unified: true }),
    },
  };
}

/**
 * The fixed fleet: BEAST's own daemon, machine "beast", holds BEAST's two sandboxes (docs/beast-machine.md; the portal
 * holds none of its own, w510). `online` false: that daemon is down.
 */
function onBeastsDaemon(online = true) {
  return (s: AppState): AppState => {
    const f = fleetBase(s);
    const onBeast = (x: SessionInfo) => (x.sandboxId ? { ...x, sandboxId: undefined, machineId: 'beast', machineSandbox: x.sandboxId } : x);
    const beast = machine('beast', {
      name: 'BEAST',
      local: true,
      host: 'localhost',
      platform: 'win32',
      online,
      repoPath: 'C:/ffsb/_base',
      sandboxRoot: 'F:/ffsb',
      maxSandboxes: 5,
      maxUnity: 4,
      agentLimit: 6,
      sessionIds: ['b-play', 'b-old'],
      sandboxes: [
        { ...machineSb('agent-a', 'Honest co-op playthrough', ['b-play', 'b-old'], 'running', 'feature/honest-coop'), path: 'F:/ffsb/agent-a' },
        { ...machineSb('agent-b', 'unused', [], 'stopped', 'sandbox/agent-b'), path: 'F:/ffsb/agent-b' },
      ],
    });
    return { ...f, sessions: f.sessions.map(onBeast), machines: [beast, ...f.machines] };
  };
}
const fleet = onBeastsDaemon();

async function fixedFleet(page: Page, hash = '#/', shape: (s: AppState) => AppState = fleet, own = { work: false }) {
  // own.work: the shared server's requests are not this fleet's either: its live request events are dropped, and the state the
  // page fetches before its socket opens is shaped too (w6825: the Overview counts what waits on you).
  if (own.work) {
    await page.route(/\/api\/state(\?|$)/, async (route) => {
      const res = await route.fetch();
      if (!res.ok()) return route.fulfill({ response: res });
      await route.fulfill({ response: res, json: shape((await res.json()) as AppState) });
    });
  }
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    let orchId = '';
    server.onMessage((raw) => {
      const e = JSON.parse(String(raw)) as ServerEvent;
      if (e.type === 'state') {
        orchId = e.state.orchestratorId;
        ws.send(JSON.stringify({ type: 'state', state: shape(e.state) } satisfies ServerEvent));
        return;
      }
      // What the live server says about sandboxes, machines and other tests' agents is not this fleet.
      if (['system', 'host', 'usage', 'accounts', 'machine_stats', 'machine', 'machine_removed', 'sandbox', 'sandbox_removed', 'standing', 'delegation', 'provider', 'live'].includes(e.type)) return;
      if ((e.type === 'session' && e.session.id !== orchId) || e.type === 'session_removed') return;
      if (own.work && e.type === 'work') return;
      if (own.work && e.type === 'session') return ws.send(JSON.stringify({ type: 'session', session: { ...e.session, pendingPermissions: [], openAsks: undefined } } satisfies ServerEvent));
      ws.send(raw);
    });
    ws.onMessage((m) => server.send(m));
  });
  // The log is read on the machine through its daemon; this fleet has none, so the page gets these lines.
  await page.context().route(/\/api\/machines\/lothdesktop\/sandboxes\/sb1\/unity-log/, (r) =>
    r.fulfill({ json: { lines: ['[Licensing::Module] Channel doesn\'t exist', 'Refreshing native plugins compatible for Editor', 'error CS0103: The name \'Foo\' does not exist'] } }),
  );
  await page.clock.setFixedTime(NOW);
  // This fleet is a rewrite of a whole first state: a reload must not draw the page's saved copy of the last one, nor
  // open its socket with that copy's rev and hashes (w6763), which would bring a delta `shape` cannot rewrite.
  await page.addInitScript(() => void indexedDB.deleteDatabase('ff-page'));
  // Every group open at the start of a test; a reload inside it keeps what the test folded.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('fleet-test')) return;
    sessionStorage.setItem('fleet-test', '1');
    localStorage.removeItem('ffsb.fleet.collapsed');
  });
  await signIn(page);
  await page.goto(`/${hash}`);
  await expect(page.locator('.sidebar')).toBeAttached();
}

/** A proof image for the PR, kept with the run's results (test-results/…), and attached to the report. */
async function proof(page: Page, name: string) {
  await settle(page);
  const file = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: file });
  await test.info().attach(name, { path: file, contentType: 'image/png' });
}

test('fleet: the sidebar groups every computer, with its sandboxes and their agents (w536: no main clone)', async ({ page }) => {
  await fixedFleet(page);
  const sidebar = await openSidebar(page);
  const groups = sidebar.locator('.fl-group');
  await expect(groups).toHaveCount(4);
  expect(await groups.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))).toEqual(['fl-group-host', 'fl-group-lothdesktop', 'fl-group-m5', 'fl-group-m3']);

  const beast = sidebar.getByTestId('fl-group-host');
  await expect(beast.locator('.fl-name')).toHaveText('BEAST');
  await expect(beast.getByTestId('fl-capacity')).toHaveText('1 of 5 sandboxes taken · 1 of 4 editors');
  await expect(beast.getByTestId('fl-agents')).toHaveText('Agents: not counted yet, limit 6');
  await expect(beast.getByTestId('meter-CPU')).toHaveText('CPU 38%');
  await expect(beast.getByTestId('meter-GPU')).toHaveText('GPU 45%');
  await expect(beast.getByTestId('meter-Disk')).toHaveText('Disk 1.1T');
  // The four meters sit on one line in the sidebar's width, none of them cut.
  const cells = await beast.locator('.fl-meter').evaluateAll((els) => els.map((e) => ({ top: Math.round(e.getBoundingClientRect().top), cut: e.scrollWidth > e.clientWidth + 1, text: e.textContent })));
  expect(new Set(cells.map((c) => c.top)).size, 'meters on one line').toBe(1);
  expect(cells.filter((c) => c.cut).map((c) => c.text), 'meters cut short').toEqual([]);
  // Nor is the counts line.
  expect(await beast.getByTestId('fl-capacity').evaluate((e) => e.scrollWidth <= e.clientWidth + 1), 'counts line cut short').toBe(true);
  // A live agent: its title, busy or idle, and how long since it last did something; a stopped one is a count.
  const play = beast.getByTestId('fl-sandbox-beast/agent-a');
  await expect(play.getByTestId('fl-agent')).toHaveCount(1);
  await expect(play.getByTestId('fl-agent')).toContainText(/Honest co-op: BEAST client\s*busy\s*1m/);
  // w6993: no "+N older" for the finished ones.
  await expect(play.getByTestId('fl-older')).toHaveCount(0);
  await expect(beast.getByTestId('fl-sandbox-beast/agent-b').locator('.fl-free')).toHaveText('FREE');

  const loth = sidebar.getByTestId('fl-group-lothdesktop');
  await expect(loth.locator('.fl-title')).toContainText('LothDesktop');
  await expect(loth.locator('.fl-title')).toContainText('Windows');
  await expect(loth.getByTestId('fl-capacity')).toHaveText('1 of 3 sandboxes taken · 1 of 2 editors');
  await expect(loth.getByTestId('fl-agents')).toHaveText('Agents: 1 used, 9 available of 10');
  const sb1 = loth.getByTestId('fl-sandbox-lothdesktop/sb1');
  // Its label is its name (w575); what it is doing is its live agents' titles, the Working one first.
  await expect(sb1.locator('.row-title')).toHaveText('sb1');
  // w8985: both its agents have rows below it, so the line under it names neither.
  await expect(sb1.locator('.row-sub')).toHaveText('Working · feature/fleet-view');
  await expect(sb1.locator('.fl-unity')).toHaveAttribute('title', 'Unity running');
  // Working first, then Idle (w475).
  await expect(sb1.getByTestId('fl-agent')).toHaveText([/Nightly e2e: Windows leg\s*busy\s*2m/, /Review the nightly report\s*idle\s*25m/]);
  await expect(loth.getByTestId('fl-sandbox-lothdesktop/sb2').locator('.fl-free')).toBeVisible();
  // No main-clone row (w536): a machine's places are its sandboxes.
  await expect(sidebar.locator('[data-testid^="fl-main-"]')).toHaveCount(0);

  // The M5 has no sandbox pool, so no workers; the M3 is offline.
  await expect(sidebar.getByTestId('fl-group-m5').getByTestId('fl-capacity')).toHaveText('no sandboxes');
  await expect(sidebar.getByTestId('fl-group-m5').getByTestId('fl-agents')).toHaveCount(0);
  await expect(sidebar.getByTestId('fl-group-m3').locator('.fl-meters')).toHaveText('offline · seen 3h ago');
  if (!isMobile(page)) await proof(page, 'sidebar');
});

test('fleet: a group folds away, and stays folded after a reload', async ({ page }) => {
  await fixedFleet(page);
  let sidebar = await openSidebar(page);
  const head = sidebar.getByTestId('fl-group-lothdesktop').locator('.fl-head');
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await expect(sidebar.getByTestId('fl-group-lothdesktop').locator('.fl-places')).toHaveCount(0);
  // Folded, the header still says what is there: the counts and what waits on the user.
  await expect(head.getByTestId('fl-capacity')).toContainText('1 of 3 sandboxes taken');

  expect(await page.evaluate(() => localStorage.getItem('ffsb.fleet.collapsed'))).toBe('["lothdesktop"]');

  await page.reload();
  sidebar = await openSidebar(page);
  await expect(sidebar.getByTestId('fl-group-lothdesktop').locator('.fl-head')).toHaveAttribute('aria-expanded', 'false');
  await expect(sidebar.getByTestId('fl-group-host').locator('.fl-head')).toHaveAttribute('aria-expanded', 'true');
  // And opens again.
  await sidebar.getByTestId('fl-group-lothdesktop').locator('.fl-head').click();
  await expect(sidebar.getByTestId('fl-sandbox-lothdesktop/sb1')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('ffsb.fleet.collapsed'))).toBeNull();
});

test('fleet: the Overview board shows every computer as a card with its live agents', async ({ page }) => {
  // Nothing waits on the tester here: the shared server's requests from other tests are not this fleet's, only its own w900
  // (the summary's "N waiting on you" would count them, w6825).
  // The server's own sessions it borrows (the orchestrator, gallery1) bring no prompts or asks either.
  const quiet = (s: AppState): AppState => {
    const f = fleet(s);
    return { ...f, work: (f.work ?? []).filter((w) => w.id === 'w900'), sessions: f.sessions.map((x) => ({ ...x, pendingPermissions: [], openAsks: undefined })) };
  };
  await fixedFleet(page, '#/overview', quiet, { work: true });
  const board = page.getByTestId('overview');
  await expect(board.locator('.page-title')).toHaveText('Overview');
  await expect(board.locator('.overview-sum')).toHaveText('3 agents live · 2 busy');
  await expect(board.locator('.board-card')).toHaveCount(4);
  const loth = board.getByTestId('board-lothdesktop');
  await expect(loth.getByTestId('fl-capacity')).toHaveText('1 of 3 sandboxes taken · 1 of 2 editors');
  await expect(loth.getByTestId('fl-agents')).toHaveText('Agents: 1 used, 9 available of 10');
  // Free sandboxes are one line of chips on the board; the requester shows on each agent.
  await expect(loth.getByTestId('fl-free-line')).toHaveText(/FREE\s*sb2/);
  await expect(loth.getByTestId('fl-agent').filter({ hasText: 'Review the nightly report' })).toContainText('Lothsahn');
  await expect(board.getByTestId('board-host').getByTestId('fl-free-line')).toHaveText(/FREE\s*agent-b/);
  await proof(page, 'overview');

  // An agent opens its sandbox's page, on that agent.
  await loth.getByTestId('fl-agent').filter({ hasText: 'Nightly e2e: Windows leg' }).click();
  await expect(page).toHaveURL(/#\/machine\/lothdesktop\/sandbox\/sb1\/gallery1$/);
  await expect(page.getByTestId('machine-sandbox-panel')).toBeVisible();
});

test('w1837: the Overview switches to one card per worker, keeps the choice across a reload, and a card opens its worker', async ({ page }) => {
  await fixedFleet(page, '#/overview');
  const board = page.getByTestId('overview');
  await expect(board).toHaveAttribute('data-mode', 'machines');
  await board.getByTestId('overview-mode-workers').click();
  await expect(board).toHaveAttribute('data-mode', 'workers');
  await expect(board.locator('.board-card')).toHaveCount(0);
  const card = (title: string) => board.getByTestId('wc-card').filter({ hasText: title });
  // The running worker reads Working where it runs; the idle one carries its request and person.
  await expect(card('Nightly e2e: Windows leg').getByTestId('wc-status')).toHaveText('Working');
  await expect(card('Nightly e2e: Windows leg')).toContainText('LothDesktop/sb1');
  // Idle on an open request with nothing waiting on a person: its request is Stalled, red, as the Dispatcher says.
  await expect(card('Review the nightly report').getByTestId('wc-status')).toHaveText('Stalled');
  await expect(card('Review the nightly report')).toContainText(/w900\s*·?\s*Lothsahn/);
  // Working before held up.
  const titles = await board.getByTestId('wc-open').allTextContents();
  expect(titles.indexOf('Nightly e2e: Windows leg')).toBeLessThan(titles.indexOf('Review the nightly report'));

  // A status filter, remembered with the mode.
  await board.getByTestId('wc-group-working').click();
  await expect(card('Review the nightly report')).toHaveCount(0);
  await page.reload();
  await expect(board).toHaveAttribute('data-mode', 'workers');
  await expect(board.getByTestId('wc-group-working')).toHaveAttribute('aria-pressed', 'true');
  await expect(card('Review the nightly report')).toHaveCount(0);
  await board.getByTestId('wc-clear').click();
  await expect(card('Review the nightly report')).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem('ffsb.overview.cardFilter'))).toBeNull();

  // The card opens its worker's page.
  await card('Nightly e2e: Windows leg').getByTestId('wc-open').click();
  await expect(page).toHaveURL(/#\/machine\/lothdesktop\/sandbox\/sb1\/gallery1$/);

  // Back to the machine view: nothing is stored for the default.
  await page.goto('/#/overview');
  await board.getByTestId('overview-mode-machines').click();
  await expect(board.locator('.board-card')).toHaveCount(4);
  expect(await page.evaluate(() => localStorage.getItem('ffsb.overview.mode'))).toBeNull();
});

test('fleet: a machine sandbox has its own page: agents as tabs, Unity with its log, and git', async ({ page, browserName }) => {
  await fixedFleet(page, '#/machine/lothdesktop/sandbox/sb1');
  const panel = page.getByTestId('machine-sandbox-panel');
  await expect(panel.locator('.ph-name')).toHaveText('Nightly e2e run');
  // The newest agent is selected, and its transcript loads.
  await expect(panel.locator('.msg-assistant').first()).toBeVisible();
  if (!isMobile(page)) {
    await expect(panel.locator('.ph-facts')).toContainText('lothdesktop/sb1');
    await expect(panel.locator('.ph-facts')).toContainText('feature/fleet-view');
    // Working first, then Idle (w475).
    await expect(panel.getByRole('tab')).toHaveText([/Nightly e2e: Windows leg/, /Review the nightly report\s*Lothsahn/]);
  }
  await panel.getByRole('button', { name: 'Details' }).click();
  const details = page.locator('.details-sheet');
  await expect(details).toContainText('lothdesktop/sb1');
  await expect(details.locator('.unity-bar')).toContainText('Unity running');
  await expect(details.getByRole('button', { name: 'Stop Unity' })).toBeEnabled();
  await expect(details).toContainText('Nightly: Windows runner');
  if (!isMobile(page)) await proof(page, 'machine-sandbox');
  await details.getByRole('button', { name: 'Log', exact: true }).click();
  const log = page.locator('.drawer');
  await expect(log).toContainText('Nightly e2e run (lothdesktop/sb1)');
  // WebKit did not hand this fetch to the route mock in local runs (the real server answered "no machine"), so the
  // lines themselves are checked in Chromium.
  if (browserName === 'chromium') await expect(log.locator('.log-err')).toHaveText("error CS0103: The name 'Foo' does not exist");
});

// w8938: a computer's page was titled with its label, so one with no label read "Unused" and named no computer, and its
// body was one sentence about its sandboxes with a link to none of them.
test("fleet: a computer's page is titled with its name, and lists its sandboxes as links (w8938)", async ({ page }) => {
  await fixedFleet(page, '#/machine/lothdesktop');
  const panel = page.locator('.sb-panel');
  await expect(panel.locator('.ph-name')).toHaveText('LothDesktop');
  // Its label stands beside its state, on a phone too.
  await expect(panel.getByTestId('machine-purpose')).toContainText('Spec 075 nightly e2e');
  await expect(panel.getByTestId('machine-purpose')).toBeVisible();
  const places = panel.getByTestId('machine-places');
  // Over two rows "1/3 sandboxes" read as a wrong count: the page says what the rows show, and the room left.
  await expect(places.getByTestId('machine-capacity')).toHaveText('1 taken, 1 free · room for 1 more · 1 of 2 Unity editors');
  // Every sandbox is a row, the free one too, with the agents at work in it.
  await expect(places.getByTestId('fl-sandbox-row')).toHaveCount(2);
  await expect(places.getByTestId('fl-sandbox-lothdesktop/sb1')).toContainText('Nightly e2e: Windows leg');
  await expect(places.getByTestId('fl-sandbox-lothdesktop/sb2').locator('.fl-free')).toBeVisible();
  // The editor's state stands in words at each row's end, the free one's too, where a phone does not cut it; the line
  // under the name no longer repeats it (a critic: a grey "UNITY" beside "Unity off" claimed nothing a person could read).
  await expect(places.getByTestId('fl-sandbox-lothdesktop/sb1').locator('.fl-unity')).toHaveText('Unity running');
  // w8985: an editor that is off has no mark (the sidebar and the Overview the same); the row's hover says it.
  await expect(places.getByTestId('fl-sandbox-lothdesktop/sb2').locator('.fl-unity')).toHaveCount(0);
  await expect(places.getByTestId('fl-sandbox-lothdesktop/sb2').getByTestId('fl-sandbox-row')).toHaveAttribute('title', /Unity off/);
  for (const sb of ['sb1']) {
    const row = places.getByTestId(`fl-sandbox-lothdesktop/${sb}`).getByTestId('fl-sandbox-row');
    await expect(row.locator('.row-sub')).not.toContainText('Unity');
    expect(await row.locator('.fl-unity').evaluate((e) => e.scrollWidth <= e.clientWidth + 1), `${sb}: its editor state is cut`).toBe(true);
  }
  await expectNoHorizontalOverflow(page);
  await proof(page, 'computer-page');
  // A row opens the sandbox's own page.
  await places.getByTestId('fl-sandbox-lothdesktop/sb2').getByTestId('fl-sandbox-row').click();
  await expect(page).toHaveURL(/#\/machine\/lothdesktop\/sandbox\/sb2$/);

  // A computer with no label and no sandboxes: its name, never "Unused", and the page says by name that it has none.
  await page.goto('/#/machine/m3');
  await expect(panel.locator('.ph-name')).toHaveText('m3');
  await expect(panel.locator('.ph-name')).not.toHaveClass(/is-unused/);
  await expect(panel.getByTestId('machine-purpose')).toHaveCount(0);
  await expect(panel.getByTestId('machine-no-places')).toContainText('m3 has no sandboxes, so it takes no workers.');
  // An offline computer's page says since when, on a phone too, and what that means (a critic: "Offline" alone was a dead end).
  await expect(panel.getByTestId('machine-last-seen')).toHaveText(/last seen 3h ago/);
  await expect(panel.getByTestId('machine-last-seen')).toBeVisible();
  await expect(panel.getByTestId('machine-no-places')).toContainText('Nothing starts on m3 until it connects again.');
  await expect(panel.getByTestId('machine-places')).toHaveCount(0);
  await proof(page, 'computer-page-none');
});

test('fleet: the machine sandbox routes answer, and name what is missing', async ({ page }) => {
  await signIn(page);
  const r = await page.request.get('/api/machines/nosuch/sandboxes/sb1/unity-log');
  expect(r.ok()).toBeFalsy();
  expect(await r.text()).toMatch(/nosuch/);
  const u = await page.request.post('/api/machines/nosuch/sandboxes/sb1/unity', { data: { action: 'reboot' } });
  expect(u.status()).toBe(400);
});

test("fleet: BEAST's own daemon holds its sandboxes: they stay under BEAST, and open as its machine sandboxes", async ({ page }) => {
  await fixedFleet(page, '#/', onBeastsDaemon());
  const sidebar = await openSidebar(page);
  const groups = sidebar.locator('.fl-group');
  // No group of its own for the daemon: the same four computers as before the migration. Counted first, as above: the
  // machines' groups render a moment after the sidebar, and a read before that failed about half the time.
  await expect(groups).toHaveCount(4);
  expect(await groups.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))).toEqual(['fl-group-host', 'fl-group-lothdesktop', 'fl-group-m5', 'fl-group-m3']);
  await expect(sidebar.locator('.section-head', { hasText: 'Computers' }).locator('.count')).toHaveText('4');
  const beast = sidebar.getByTestId('fl-group-host');
  await expect(beast.locator('.fl-name')).toHaveText('BEAST');
  await expect(beast.getByTestId('fl-os')).toHaveText('Windows · host');
  // Its limits are the daemon's pool now (max_sandboxes 5, max_unity 4).
  await expect(beast.getByTestId('fl-capacity')).toHaveText('1 of 5 sandboxes taken · 1 of 4 editors');
  await expect(beast.getByTestId('fl-agents')).toHaveText('Agents: not counted yet, limit 6');
  const play = beast.getByTestId('fl-sandbox-beast/agent-a');
  await expect(play.getByTestId('fl-agent')).toContainText(/Honest co-op: BEAST client\s*busy\s*1m/);
  await expect(beast.getByTestId('fl-sandbox-beast/agent-b').locator('.fl-free')).toHaveText('FREE');
  if (!isMobile(page)) await proof(page, 'sidebar-beast-daemon');
  await play.getByTestId('fl-agent').click();
  await expect(page).toHaveURL(/#\/machine\/beast\/sandbox\/agent-a\/b-play$/);
  await expect(page.getByTestId('machine-sandbox-panel')).toBeVisible();
});

test("fleet: BEAST's card says when its daemon is down, and opens the daemon's page", async ({ page }) => {
  await fixedFleet(page, '#/overview', onBeastsDaemon(false));
  const board = page.getByTestId('overview');
  await expect(board.locator('.board-card')).toHaveCount(4);
  const card = board.getByTestId('board-host');
  await expect(card.getByTestId('fl-os')).toHaveText('Windows · host · daemon offline');
  await expect(card.locator('.board-head-link')).toHaveAttribute('title', "Open BEAST's daemon (beast)");
  await card.locator('.board-head-link').click();
  await expect(page).toHaveURL(/#\/machine\/beast$/);
});

/**
 * w1430 (Ben: "there are so many inactive chats in every slot ... i also feel like if there is work waiting for live view
 * workflow, it should be obvious maybe as a go button next to the slot"): LothDesktop's free sb2 holds a worker stopped
 * while it waits on the viewer in its Live view, and three older chats. `live`: whether that worker streams one; `on`: whom
 * it waits on.
 */
function waitingInSb2(opts: { live: boolean; on?: string }) {
  return (s: AppState): AppState => {
    const f = fleet(s);
    const orch = f.sessions.find((x) => x.id === f.orchestratorId)!;
    const me = opts.on ?? s.me!.displayName;
    const sb2 = { machineId: 'lothdesktop', machineSandbox: 'sb2' };
    const sessions = [
      ...f.sessions,
      worker(orch, 'l-knob', 'w1325: Radiators: slower, smaller panel fold', 'stopped', 9, { ...sb2, waitingOn: { who: me, what: "Drag the fin colour in sb2's Live view", at: min(9), request: 'w1325' } }),
      worker(orch, 'l-done1', 'w1301: Belt splitter tooltip', 'stopped', 300, sb2),
      worker(orch, 'l-done2', 'w1288: Deck research scroll', 'stopped', 500, sb2),
      worker(orch, 'l-fin', 'w1428: Windows saves on the Mac', 'idle', 30, sb2),
    ];
    const view: LiveViewInfo = { liveId: 'live-sb2', sessionId: 'l-knob', machineId: 'lothdesktop', sandbox: 'sb2', state: 'live', detail: '', fps: 15, width: 960, materials: ['heatExchangerMaterial'], startedAt: min(12), updatedAt: min(0), frames: 100 };
    return {
      ...f,
      sessions,
      work: [...(f.work ?? []), request('w1325', 'active', ['l-knob']), request('w1428', 'done', ['l-fin'])],
      config: { ...f.config, live: { enabled: true } },
      live: opts.live ? [view] : [],
      machines: f.machines.map((m) =>
        m.id === 'lothdesktop' ? { ...m, sandboxes: m.sandboxes!.map((x) => (x.id === 'sb2' ? { ...x, sessionIds: ['l-done2', 'l-done1', 'l-fin', 'l-knob'] } : x)) } : m,
      ),
    };
  };
}

test('fleet: a slot lists the chats that matter now, no finished ones (w6993), and calls you to its Live view (w1430)', async ({ page }) => {
  await fixedFleet(page, '#/', waitingInSb2({ live: true }));
  const sidebar = await openSidebar(page);
  const sb2 = sidebar.getByTestId('fl-sandbox-lothdesktop/sb2');
  // Only the worker that waits on you; the stopped and finished chats fold.
  await expect(sb2.getByTestId('fl-agent')).toHaveCount(1);
  await expect(sb2.getByTestId('fl-agent')).toContainText(/w1325: Radiators.*asked you/);
  await expect(sb2.getByTestId('fl-older')).toHaveCount(0);
  await expect(sb2.getByTestId('fl-call')).toHaveText('Live view: go');
  // The call is the first line under the slot's row, on the row's text edge; the row keeps its name and branch whole, and
  // no FREE chip says the slot is free while its work waits on you.
  await expect(sb2.getByTestId('fl-sandbox-row').locator('.row-title')).toHaveText('sb2');
  await expect(sb2.locator('.fl-free')).toHaveCount(0);
  // It says the worker asked you, quietly (w1521): "Needs you" and its badge are a permission's.
  // w8985: the line under the sandbox names no agent listed below it: it counts the others.
  await expect(sb2.getByTestId('fl-sandbox-row').locator('.row-sub')).toContainText(/^Asked you · 1 more agent · /);
  await expect(sb2.getByTestId('fl-sandbox-row').locator('.row-sub')).not.toContainText('Radiators');
  await expect(sb2.getByTestId('fl-sandbox-row').locator('.badge-amber')).toHaveCount(0);
  // A thumb's target on a phone.
  if (isMobile(page)) expect((await sb2.getByTestId('fl-call').boundingBox())!.height).toBeGreaterThanOrEqual(36);
  const row = (await sb2.getByTestId('fl-sandbox-row').boundingBox())!;
  const name = (await sb2.getByTestId('fl-sandbox-row').locator('.row-title').boundingBox())!;
  const call = (await sb2.getByTestId('fl-call').boundingBox())!;
  const first = (await sb2.getByTestId('fl-agent').first().boundingBox())!;
  expect(call.y, 'the call is under the row').toBeGreaterThanOrEqual(row.y + row.height - 1);
  expect(first.y, 'and above the chats').toBeGreaterThanOrEqual(call.y + call.height - 1);
  expect(Math.abs(call.x - name.x), "the call starts on the row's text edge").toBeLessThan(1.5);
  if (!isMobile(page)) await proof(page, 'sidebar-slot-call');
  // One click opens the waiting worker's Live view.
  await sb2.getByTestId('fl-call').click();
  await expect(page).toHaveURL(/#\/live\/l-knob$/);
});

test("fleet: an owner sees a quiet \"Live view: go\" on a slot whose view is for someone else's request, beside the amber call (w1599)", async ({ page }) => {
  // lothsahn: "Give everyone a button to go to the live view even if it's not theirs". sb2's worker waits on the viewer (amber);
  // sb1's idle reviewer was asked for by Lothsahn and streams a view the viewer, an owner, may watch (quiet, outlined chip).
  const both = (s: AppState): AppState => {
    const f = waitingInSb2({ live: true })(s);
    const view: LiveViewInfo = { liveId: 'live-sb1', sessionId: 'l-review', machineId: 'lothdesktop', sandbox: 'sb1', state: 'live', detail: '', fps: 15, width: 960, materials: ['VfxComet'], startedAt: min(8), updatedAt: min(0), frames: 100 };
    // A worker copies its orchestrator's lastRequestedBy, which an earlier test of the shared server may have set to the viewer.
    const lothsahn = { userId: 'lothsahn', displayName: 'Lothsahn' };
    const sessions = f.sessions.map((x) => (x.id === 'l-review' ? { ...x, requestedBy: lothsahn, lastRequestedBy: lothsahn } : x));
    return { ...f, sessions, live: [...(f.live ?? []), view] };
  };
  await fixedFleet(page, '#/', both);
  const sidebar = await openSidebar(page);
  const sb2 = sidebar.getByTestId('fl-sandbox-lothdesktop/sb2');
  const sb1 = sidebar.getByTestId('fl-sandbox-lothdesktop/sb1');
  await expect(sb2.getByTestId('fl-call')).toHaveClass(/needs-you/);
  await expect(sb1.getByTestId('fl-call')).toHaveText('Live view: go');
  await expect(sb1.getByTestId('fl-call')).toHaveClass(/fl-call-quiet/);
  await expect(sb1.getByTestId('fl-call')).not.toHaveClass(/needs-you/);
  // It calls nobody: the row keeps its state (no "Asked you"), no amber badge.
  await expect(sb1.getByTestId('fl-sandbox-row').locator('.row-sub')).not.toContainText(/Asked you/);
  await expect(sb1.getByTestId('fl-sandbox-row').locator('.badge-amber')).toHaveCount(0);
  // The quiet one is as tall as the amber one and on the same text edge.
  const quiet = (await sb1.getByTestId('fl-call').boundingBox())!;
  const amber = (await sb2.getByTestId('fl-call').boundingBox())!;
  const name = (await sb1.getByTestId('fl-sandbox-row').locator('.row-title').boundingBox())!;
  expect(Math.abs(quiet.height - amber.height)).toBeLessThan(1.5);
  expect(Math.abs(quiet.x - name.x), "the button starts on the row's text edge").toBeLessThan(1.5);
  if (isMobile(page)) expect(quiet.height).toBeGreaterThanOrEqual(36);
  await sb1.evaluate((el) => el.scrollIntoView({ block: 'start' })); // both slots in the shot, on a phone too
  await proof(page, 'sidebar-slot-call-quiet');
  await sb1.getByTestId('fl-call').click();
  await expect(page).toHaveURL(/#\/live\/l-review$/);
});

test('fleet: the slot says "Live view: go" only when its view can be used, and the panel and knobs say what it waits on (w1838)', async ({ page }) => {
  // Ben, 2026-10-23: "don't show the live view go sticker thing on the slot. Only show that when it's ready and can be used".
  // His case: the w1466 view held for hours with its editor stopped, under a green "go", over red knobs.
  test.setTimeout(240_000); // ten states, each a reload
  const BUILD = 'building since 07:40Z (Urgent hotfix release after 1.0.0.9, the dispatcher for w1836; w1606): no new work until it is done';
  const states: { name: string; view: Partial<LiveViewInfo>; unity: MachineSandbox['unity']; idleClosed?: MachineSandbox['idleClosed']; badge: string; title: RegExp }[] = [
    { name: 'go', view: { state: 'live' }, unity: { state: 'running' }, badge: 'Live view: go', title: /^$/ },
    { name: 'starting', view: { state: 'starting', detail: 'asking the game to stream' }, unity: { state: 'running' }, badge: 'Live view: starting', title: /Starting/ },
    { name: 'editor-stopped', view: { state: 'holding', detail: 'the sandbox editor is not running' }, unity: { state: 'stopped' }, badge: 'Live view: editor stopped', title: /Editor stopped/ },
    { name: 'held', view: { state: 'holding', detail: 'the sandbox editor is not running', hold: BUILD }, unity: { state: 'stopped' }, badge: 'Live view: paused for a build', title: /Paused/ },
    { name: 'idle-closed', view: { state: 'holding', detail: 'editor closed: idle 15 min; reopens on resume' }, unity: { state: 'stopped' }, idleClosed: { at: '2026-10-23T06:52:00.000Z', minutes: 15 }, badge: 'Live view: editor closed', title: /Editor closed/ },
    { name: 'queued', view: { state: 'holding', detail: 'the sandbox editor is not running' }, unity: { state: 'starting', detail: 'queued in the bench queue: 1 timed leg ahead (w1785 bench dev build)' }, badge: 'Live view: queued', title: /Queued/ },
    { name: 'editor-starting', view: { state: 'holding', detail: 'the sandbox editor is not running' }, unity: { state: 'starting', detail: 'loading' }, badge: 'Live view: editor starting', title: /Editor starting/ },
    { name: 'no-play', view: { state: 'holding', detail: 'the game is not in play mode (no agent channel)', wake: { at: '2026-10-23T07:50:00.000Z', who: 'Ben' } }, unity: { state: 'running' }, badge: 'Live view: not in play mode', title: /Not in play mode/ },
    { name: 'stalled', view: { state: 'holding', detail: 'no frame from the game for 12 s (its editor may be busy, minimized or hung)' }, unity: { state: 'running' }, badge: 'Live view: no frames', title: /No frames/ },
    { name: 'holding', view: { state: 'holding', detail: 'the game stopped streaming (left play mode, or a script reload); showing the last frame' }, unity: { state: 'running' }, badge: 'Live view: holding', title: /Holding/ },
  ];
  let st = states[0];
  const shape = (s: AppState): AppState => {
    const f = waitingInSb2({ live: true })(s);
    return {
      ...f,
      live: f.live?.map((v) => ({ ...v, detail: '', ...st.view })),
      machines: f.machines.map((m) => (m.id === 'lothdesktop' ? { ...m, sandboxes: m.sandboxes!.map((x) => (x.id === 'sb2' ? { ...x, unity: st.unity, ...(st.idleClosed ? { idleClosed: st.idleClosed } : {}) } : x)) } : m)),
    };
  };
  // The game's knobs while it streams (this fleet has no daemon behind the view).
  await page.route(/\/api\/live\/l-knob\/knobs/, (r) =>
    r.fulfill({ json: [{ material: 'heatExchangerMaterial', shader: 'FF/Radiator', knobs: [{ name: '_FinColor', label: 'Fin colour', type: 'color', value: [0.32, 0.55, 0.78, 1] }, { name: '_Glow', label: 'Glow', type: 'range', value: 0.4, min: 0, max: 2 }] }] }),
  );
  // The worker is this fleet's own, not the server's: its "no session" toasts are the fixture's, not the view's.
  await page.route(/\/api\/sessions\/l-knob\//, (r) => r.fulfill({ json: [] }));
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => document.head.append(Object.assign(document.createElement('style'), { textContent: '.toasts { display: none; }' }))));
  // The game's frames, as the portal passes them (a page draws the newest): a held view keeps the last one, dimmed.
  const frame = solidPng(640, 360, 38, 58, 84);
  await page.routeWebSocket(/\/live\/l-knob$/, (ws) => {
    const t = setInterval(() => ws.send(frame), 100);
    ws.onClose(() => clearInterval(t));
  });
  await fixedFleet(page, '#/', shape);
  for (const next of states) {
    st = next;
    // A new socket gets the state again, shaped for this case.
    await page.goto('/#/');
    await page.reload();
    const sidebar = await openSidebar(page);
    const sb2 = sidebar.getByTestId('fl-sandbox-lothdesktop/sb2');
    await expect(sb2.getByTestId('fl-call'), st.name).toHaveText(st.badge);
    await expect(sb2.getByTestId('fl-call')).toHaveClass(st.name === 'go' ? /needs-you/ : /fl-call-quiet/);
    await sb2.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await proof(page, `live-ready-slot-${st.name}`);
    await sb2.getByTestId('fl-call').click();
    await expect(page).toHaveURL(/#\/live\/l-knob$/);
    await expect(page.getByTestId('live-readout'), 'a frame is drawn').toBeVisible();
    if (st.name === 'go') {
      await expect(page.getByTestId('live-chip')).toHaveText(/live/i);
      await expect(page.getByTestId('live-hold')).toHaveCount(0);
    } else {
      await expect(page.getByTestId('live-hold')).toHaveAttribute('data-ready', st.name === 'editor-stopped' ? 'editor-stopped' : st.name);
      await expect(page.getByTestId('live-chip')).toHaveText(new RegExp(st.title.source, 'i'));
      // Never the old promise, and no red knobs: one calm line names the materials.
      await expect(page.getByTestId('live-hold')).not.toContainText(/knobs still work/);
      if (!isMobile(page)) {
        await expect(page.getByTestId('live-knobs-wait')).toContainText(/heatExchangerMaterial: its knobs come back when the view is live/);
        await expect(page.locator('.lv-err')).toHaveCount(0);
      }
    }
    await proof(page, `live-ready-panel-${st.name}`);
  }
});

test("fleet: the request's card on the Dispatcher's Waiting tab opens the waiting worker's Live view too (w1430)", async ({ page }) => {
  await fixedFleet(page, '#/dispatcher/waiting', waitingInSb2({ live: true }));
  const card = page.getByTestId('wait-w1325');
  await expect(card.getByTestId('wait-live-w1325')).toHaveText('Watch it in the Live view');
  await card.getByTestId('wait-live-w1325').click();
  await expect(page).toHaveURL(/#\/live\/l-knob$/);
});

test('fleet: a worker\'s question to you shows "Asked you" with no Needs-you badge or button; a pending permission keeps both (w1521)', async ({ page }) => {
  // Ben: "needs you should just be approving/denying coommands, if they have questions for me they should pipe it through you
  // and then i answer you". sb2's worker asked the viewer a question (no Live view); sb1's worker waits on a permission.
  const permission = (s: AppState): AppState => ({
    ...s,
    sessions: s.sessions.map((x) =>
      x.machineSandbox === 'sb1' && x.status === 'running'
        ? { ...x, status: 'waiting_permission', pendingPermissions: [{ requestId: 'p1', toolName: 'Bash', input: { command: 'git push origin w1521' }, createdAt: min(1) }] }
        : x,
    ),
  });
  await fixedFleet(page, '#/', (s) => permission(waitingInSb2({ live: false })(s)));
  const sidebar = await openSidebar(page);
  const sb2 = sidebar.getByTestId('fl-sandbox-lothdesktop/sb2');
  // w8985: the line under the sandbox names no agent listed below it: it counts the others.
  await expect(sb2.getByTestId('fl-sandbox-row').locator('.row-sub')).toContainText(/^Asked you · 1 more agent · /);
  await expect(sb2.getByTestId('fl-sandbox-row').locator('.row-sub')).not.toContainText('Radiators');
  await expect(sb2.getByTestId('fl-agent')).toContainText(/w1325: Radiators.*asked you/);
  await expect(sb2.getByTestId('fl-call')).toHaveCount(0);
  await expect(sb2.locator('.badge-amber')).toHaveCount(0);
  await expect(sb2).not.toContainText(/needs you/i);
  // The question is in the row's hint, with where to answer it.
  await expect(sb2.getByTestId('fl-sandbox-row')).toHaveAttribute('title', /Asked you: Drag the fin colour in sb2's Live view \(answer it in your orchestrator chat\)/);
  const sb1 = sidebar.getByTestId('fl-sandbox-lothdesktop/sb1');
  await expect(sb1.getByTestId('fl-sandbox-row').locator('.row-sub')).toContainText(/^Needs you/);
  await expect(sb1.getByTestId('fl-sandbox-row').locator('.badge-amber')).toHaveText('1');
  await expect(sb1.getByTestId('fl-agent').first()).toContainText(/needs you/);
  if (!isMobile(page)) await proof(page, 'sidebar-asked-after');
});

test("fleet: a worker that waits on someone else is listed with whom, and the slot calls nobody (w1430)", async ({ page }) => {
  // No Live view: one up for the person who asked for the worker would call them (slotCall).
  await fixedFleet(page, '#/', waitingInSb2({ live: false, on: 'Somebody Else' }));
  const sb2 = (await openSidebar(page)).getByTestId('fl-sandbox-lothdesktop/sb2');
  await expect(sb2.getByTestId('fl-agent')).toContainText(/w1325.*waits on Somebody Else/);
  await expect(sb2.getByTestId('fl-call')).toHaveCount(0);
});

/**
 * w1835 (lothsahn: "Please display on FF factory's webpage for the machine view whether each machine is in shared or
 * exclusive lock mode"): each machine's bench queue, as its daemon's stats report it (machine/benchState.ts). BEAST holds
 * a timed leg (Exclusive) warned its turn ends (w1832), with the editors and player its turn closed (w1829); LothDesktop
 * runs two shared tickets, the nightly's among them, with a timed leg next; the M5 is free.
 */
function benchModes(s: AppState, over: Record<string, MachineStats['bench']> = {}): AppState {
  const f = fleet(s);
  const t = (m: number) => new Date(NOW.getTime() + m * 60_000).toISOString();
  const bench: Record<string, MachineStats['bench']> = {
    beast: {
      mode: 'exclusive',
      running: [{ ticket: 't00000412', mode: 'exclusive', what: 'probe_ab.sh radius A round 2', session: '10d5850f4c2e', requests: ['w1243'], host: 'BEAST', sandbox: 'slot4', since: t(-26), until: t(4), turnMin: 30, deadline: t(4), warned: t(-1), why: 'the 30-minute exclusive turn' }],
      runningCount: 1,
      waiting: 2,
      closed: { editors: ['slot2', 'slot3'], players: 1 },
    },
    lothdesktop: {
      mode: 'shared',
      running: [
        { ticket: 't00000088', mode: 'shared', what: 'nightly e2e: Windows leg', session: 'aa20a6a1ffff', since: t(-40), exempt: 'nightly' },
        { ticket: 't00000089', mode: 'shared', what: 'editor boot slot3', since: t(-1) },
      ],
      runningCount: 2,
      waiting: 1,
      nextExclusive: { ticket: 't00000090', mode: 'exclusive', what: 'bench JustPlay1003', session: '17e0097f0000', requests: ['w1785'], since: t(-3), ahead: 0 },
    },
    m5: { mode: 'free', running: [], runningCount: 0, waiting: 0 },
    ...over,
  };
  const gpu = { name: 'NVIDIA GeForce RTX 5090', memTotalMiB: 32607, memUsedMiB: 14540, utilPct: 41 };
  const ms = { ...f.machineStats, beast: stats(38, 71, 128, gpu) };
  return { ...f, machineStats: Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, bench[k] ? { ...v, bench: bench[k] } : v])) };
}

test('fleet: each machine says its bench lock mode, Exclusive, Shared or Free, with the holder and what waits (w1835)', async ({ page }) => {
  await fixedFleet(page, '#/overview', benchModes);
  const board = page.getByTestId('overview');
  const beast = board.getByTestId('board-host').getByTestId('fl-bench');
  await expect(beast).toHaveAttribute('data-mode', 'exclusive');
  await expect(beast.locator('.fl-bench-line').first()).toHaveText('Bench lock Exclusive · w1243 · worker 10d5850f');
  // Warned (w1832): its turn ends in 4 minutes, said first and in the mode's colour; what its turn closed (w1829).
  await expect(beast.getByTestId('fl-bench-sub')).toHaveText('held 26m, warned: ends in 4m · 2 waiting · for it: 2 editors closed, 1 player asked to quit');
  await expect(beast.getByTestId('fl-bench-sub').locator('b.tone-amber')).toHaveText('held 26m, warned: ends in 4m');
  await expect(beast).toHaveAttribute('title', /Bench queue: Exclusive\nexclusive t00000412 · w1243 · worker 10d5850f · BEAST\/slot4 · "probe_ab.sh radius A round 2" · held 26m, warned: ends in 4m · \(the 30-minute exclusive turn\)\neditors closed for the turn: slot2, slot3\ngame players asked to quit: 1\n2 waiting/);
  const loth = board.getByTestId('board-lothdesktop').getByTestId('fl-bench');
  await expect(loth).toHaveAttribute('data-mode', 'shared');
  // The nightly runs on, whoever waits (w1832): the timed leg waits for it.
  await expect(loth.locator('.fl-bench-line').first()).toHaveText('Bench lock Shared · 2 tickets running, the nightly among them');
  await expect(loth.getByTestId('fl-bench-sub')).toHaveText('1 waiting · next timed: w1785 after the nightly');
  const m5 = board.getByTestId('board-m5').getByTestId('fl-bench');
  await expect(m5).toHaveAttribute('data-mode', 'free');
  await expect(m5).toHaveText('Bench lock Free');
  // The offline M3 says nothing about a queue it cannot report.
  await expect(board.getByTestId('board-m3').getByTestId('fl-bench')).toHaveCount(0);
  // The mode word carries the colour, as the states do elsewhere: no fill.
  expect(await beast.locator('b').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor))).toEqual(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
  // No line is cut on the board, nor runs past its card's edge.
  const cut = await board.locator('.board-card').evaluateAll((cards) =>
    cards.flatMap((card) => {
      const edge = card.getBoundingClientRect().right;
      return [...card.querySelectorAll('.fl-bench-line')].filter((e) => e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().right > edge).map((e) => e.textContent);
    }),
  );
  expect(cut, 'bench lines cut short or past the card on the board').toEqual([]);
  // The lock line never widens a card's head: the agent count beside the name stays where it is without it (critic).
  const countAt = () => board.locator('.board-card [data-testid="fl-agents"]').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().right)));
  const withLine = await countAt();
  await page.addStyleTag({ content: '.fl-bench { display: none !important; }' });
  expect(withLine, 'the agent counts stay put beside a long bench line').toEqual(await countAt());
  await page.addStyleTag({ content: '.fl-bench { display: flex !important; }' });
  await proof(page, 'bench-overview');

  // The sidebar shows the same, the full line in its hover when its width cuts it.
  const sidebar = await openSidebar(page);
  await expect(sidebar.getByTestId('fl-group-host').getByTestId('fl-bench')).toHaveAttribute('data-mode', 'exclusive');
  await expect(sidebar.getByTestId('fl-group-lothdesktop').getByTestId('fl-bench')).toHaveAttribute('data-mode', 'shared');
  await expect(sidebar.getByTestId('fl-group-m5').getByTestId('fl-bench')).toHaveText('Bench lock Free');
  // The sidebar keeps two short lines: the holder without its worker, its times and how many wait; the rest in the hover.
  const sideBeast = sidebar.getByTestId('fl-group-host').getByTestId('fl-bench');
  await expect(sideBeast.locator('.fl-bench-line').first()).toHaveText('Bench lock Exclusive · w1243');
  await expect(sideBeast.getByTestId('fl-bench-sub')).toHaveText('held 26m, warned: ends in 4m · 2 waiting');
  await expect(sidebar.getByTestId('fl-group-lothdesktop').getByTestId('fl-bench').locator('.fl-bench-line').first()).toHaveText('Bench lock Shared · 2 tickets running');
  // No line is cut in the sidebar: a long one wraps (CI's Linux fonts cut one Windows fit whole at 280 px).
  if (!isMobile(page)) {
    const sideCut = await sidebar.locator('.fl-bench-line').evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
    expect(sideCut, 'bench lines cut short in the sidebar').toEqual([]);
  }
  if (!isMobile(page)) await proof(page, 'bench-sidebar');

  // The machine's own page says it in its details.
  await page.goto('/#/machine/lothdesktop');
  const row = page.getByTestId('machine-bench');
  await expect(page.getByTestId('fl-group-host').or(page.locator('.sb-panel'))).not.toHaveCount(0);
  if (!(await row.isVisible())) await page.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(row).toHaveAttribute('data-mode', 'shared');
  await expect(row).toContainText('Bench lock Shared');
  // The short holder text: the pane above the sandboxes is short (the nightly is in "after the nightly" and the hover).
  await expect(row).toContainText('2 tickets running · 1 waiting · next timed: w1785 after the nightly');
  // Its text wraps whole beside the chip, and the sandboxes under it stay in view (critic).
  expect(await row.locator('.bench-row-text').evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
  await expect(page.locator('.fl-sb-links button').first()).toBeInViewport();
  await proof(page, 'bench-machine-page');
});

/**
 * w3730 (lothsahn, about bench locks: "Make sure that this situation can never happen again… get it fixed"): a Stop button
 * for a worker's bench ticket. The board shows it for the exclusive holder only (BEAST's w1243), never for the nightly's or
 * an editor's (LothDesktop); the machine page shows it for each worker's ticket, shared ones too. It asks first, then posts
 * the stop; the server's answer is its toast.
 */
test.describe('bench Stop (w3730)', () => {
  // The service worker answers the page's fetches in WebKit, out of the route's reach (attachments.spec.ts does the same).
  test.use({ serviceWorkers: 'block' });
  test("fleet: a person stops a worker's bench ticket from the dashboard, after a confirm, and never a harness or nightly ticket (w3730)", async ({ page }) => {
    const shared = { ticket: 't00000091', mode: 'shared' as const, what: 'profile capture JustPlay', session: '5e5e5e5e0000', requests: ['w2001'], since: new Date(NOW.getTime() - 5 * 60_000).toISOString() };
    await fixedFleet(page, '#/overview', (s) => {
      const f = benchModes(s);
      const loth = f.machineStats!.lothdesktop!.bench!;
      return { ...f, machineStats: { ...f.machineStats, lothdesktop: { ...f.machineStats!.lothdesktop!, bench: { ...loth, running: [...loth.running, shared], runningCount: 3 } } } };
    });
    // The server refuses what it cannot stop, with the reason (the live server knows no machine "nowhere").
    const unknown = await page.request.post('/api/machines/nowhere/bench/t00000001/stop', { data: {} });
    expect(unknown.status()).toBe(404);
    expect((await unknown.json()).error).toMatch(/^no machine "nowhere"/);
    const asked: { url: string }[] = [];
    // A context route, as fixedFleet's: WebKit did not take a page route's glob here (the POST reached the server).
    await page.context().route(/\/api\/machines\/[^/]+\/bench\/t\d{8}\/stop$/, (r) => {
      asked.push({ url: new URL(r.request().url()).pathname });
      return r.fulfill({ json: { note: "Stopping beast's exclusive bench ticket t00000412: its worker 10d5850f was told." } });
    });
    const board = page.getByTestId('overview');
    const stops = board.getByTestId('board-host').getByTestId('bench-stop');
    await expect(stops).toHaveCount(1);
    await expect(stops).toHaveText('Stop w1243');
    await expect(stops).toHaveAttribute('data-ticket', 't00000412');
    // The nightly's, an editor's and a shared worker ticket get none on the board; a free machine none.
    await expect(board.getByTestId('board-lothdesktop').getByTestId('bench-stop')).toHaveCount(0);
    await expect(board.getByTestId('board-m5').getByTestId('bench-stop')).toHaveCount(0);

    // Cancel sends nothing.
    await stops.click();
    const dialog = page.getByRole('dialog').filter({ hasText: "Stop beast's bench ticket t00000412?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('probe_ab.sh radius A round 2');
    if (!isMobile(page)) await proof(page, 'bench-stop-confirm');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(asked).toEqual([]);
    // Confirm posts the stop for that ticket on that machine, and shows the server's answer.
    await stops.click();
    await dialog.getByRole('button', { name: 'Stop ticket' }).click();
    await expect.poll(() => asked).toEqual([{ url: '/api/machines/beast/bench/t00000412/stop' }]);
    await expect(page.locator('.toast', { hasText: "Stopping beast's exclusive bench ticket t00000412" })).toBeVisible();

    // The machine page offers each worker's ticket, the shared one too, and still not the nightly's or the editor's.
    await page.goto('/#/machine/lothdesktop');
    const row = page.getByTestId('machine-bench');
    await expect(page.getByTestId('fl-group-host').or(page.locator('.sb-panel'))).not.toHaveCount(0);
    if (!(await row.isVisible())) await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(row.getByTestId('bench-stop')).toHaveCount(1);
    await expect(row.getByTestId('bench-stop')).toHaveAttribute('data-ticket', 't00000091');
    await expect(row.getByTestId('bench-stop')).toHaveText('Stop w2001');
    await proof(page, 'bench-stop-machine-page');
  });
});

test('fleet: an urgent release holding a machine says so, with no turn limit, and the timed leg waits for it (w1835 after w1832)', async ({ page }) => {
  const t = (m: number) => new Date(NOW.getTime() + m * 60_000).toISOString();
  await fixedFleet(page, '#/overview', (s) =>
    benchModes(s, {
      beast: {
        mode: 'exclusive',
        running: [{ ticket: 't00000420', mode: 'exclusive', what: 'urgent release 1.0.0.4', session: '5c945083aaaa', requests: ['w1900'], host: 'BEAST', sandbox: 'slot1', since: t(-3), turnMin: 30, exempt: 'release', preempt: true }],
        runningCount: 1,
        waiting: 1,
        nextExclusive: { ticket: 't00000421', mode: 'exclusive', what: 'probe_ab.sh radius A round 3', session: '10d5850f4c2e', requests: ['w1243'], since: t(-2), ahead: 0 },
        closed: { editors: ['slot2'], players: 0 },
      },
    }),
  );
  const beast = page.getByTestId('overview').getByTestId('board-host').getByTestId('fl-bench');
  await expect(beast).toHaveAttribute('data-mode', 'exclusive');
  await expect(beast.locator('.fl-bench-line').first()).toHaveText('Bench lock Exclusive · urgent release · w1900 · worker 5c945083');
  await expect(beast.getByTestId('fl-bench-sub')).toHaveText('held 3m, no turn limit · 1 waiting · next timed: w1243 after the urgent release · for it: 1 editor closed');
  if (!isMobile(page)) {
    const side = (await openSidebar(page)).getByTestId('fl-group-host').getByTestId('fl-bench');
    await expect(side.locator('.fl-bench-line').first()).toHaveText('Bench lock Exclusive · urgent release · w1900');
    await expect(side.getByTestId('fl-bench-sub')).toHaveText('held 3m, no turn limit · 1 waiting');
  }
  await proof(page, 'bench-urgent-release');
});

/**
 * w5912 (lothsahn: "Does FFU have its own set of slots the same way? Can we show those on the portal?"): LothDesktop's ffu
 * build slots, as its daemon reports them (machine/ffuSlots.ts slotsReport): one held by the fleet's reviewer, one held
 * by a worker that is gone with its work pushed (stale, w5885), one released. A set of their own on the machine's page.
 */
function ffuSlotsFleet(s: AppState): AppState {
  const f = fleet(s);
  const t = (m: number) => new Date(NOW.getTime() + m * 60_000).toISOString();
  const ffuSlots: NonNullable<MachineStats['ffuSlots']> = {
    at: t(-1),
    max: 4,
    slots: [
      { id: 'slot1', holder: 'l-review', holderIs: 'live', branch: 'w5655-heat-links', commit: 'abcdef123456', takenAt: t(-180), usedAt: t(-5), free: false, stale: false, targetBytes: 9.3 * 2 ** 30, sizedAt: t(-20) },
      { id: 'slot2', holder: '23762b98', holderIs: 'gone', branch: 'w5633-shared-fleet', commit: '0123456789ab', takenAt: t(-2900), usedAt: t(-2880), free: true, stale: true, targetBytes: 14.2 * 2 ** 30, sizedAt: t(-50) },
      { id: 'slot3', branch: 'w5592-belts', commit: 'fedcba987654', usedAt: t(-600), free: true, stale: false },
    ],
  };
  return { ...f, machineStats: { ...f.machineStats, lothdesktop: { ...f.machineStats!.lothdesktop, ffuSlots } } };
}

test("fleet: a machine's page shows its ffu slots apart from its sandboxes: holder, branch and commit, since when, and a stale hold (w5912)", async ({ page }) => {
  await fixedFleet(page, '#/machine/lothdesktop', ffuSlotsFleet);
  const list = page.getByTestId('ffu-slots');
  await expect(page.locator('.sb-panel')).not.toHaveCount(0);
  if (!(await list.isVisible())) await page.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(page.getByText('ffu slots · 2 of 3 held, 1 stale (up to 4)')).toBeVisible();
  const held = list.getByTestId('ffu-slot-slot1');
  await expect(held).toHaveClass(/ffu-slot-held/);
  await expect(held).toContainText('9.3 GB target');
  await expect(held.getByRole('button', { name: 'Review the nightly report' })).toBeVisible();
  await expect(held).toContainText('runs · since 3h');
  await expect(held).toContainText('w5655-heat-links @ abcdef12 · used 5m');
  const stale = list.getByTestId('ffu-slot-slot2');
  await expect(stale).toHaveClass(/ffu-slot-stale/);
  await expect(stale).toContainText('23762b98 · gone');
  await expect(list.getByTestId('ffu-slot-slot3')).toContainText('released');
  // No action in the set: it is a view (the next ffu-slot take frees a stale hold itself).
  await expect(stale.getByRole('button')).toHaveCount(0);
  await list.scrollIntoViewIfNeeded();
  await proof(page, 'ffu-slots-machine-page');
});

/** w10946: a computer's changed ssh host key waits on its page; the owner sees both fingerprints and decides on the one shown. */
test.describe('ssh host key (w10946)', () => {
  test.use({ serviceWorkers: 'block' });
  test('machine page: an owner reviews a changed ssh host key and confirms it', async ({ page }) => {
    const sshPending = {
      id: 'c'.repeat(64),
      user: 'me',
      host: 'loth2800',
      hostKeys: [],
      at: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
      from: '100.64.0.1',
      fingerprints: ['ssh-ed25519 SHA256:+koIIWWHiEW6W/H2EFiCG17x2EIDf72DS7j28i/PtKU'],
      pinned: ['ssh-ed25519 SHA256:N7Pjq33sORBtFSpWpAH1PmtZVKQ2cqLnisgHOSku3rs', 'ssh-rsa SHA256:UWKF6TsVsl8bD7e4ASQ/zuiABl98l95+FIMAW/NQivE'],
    };
    await fixedFleet(page, '#/machine/lothdesktop', (s) => {
      const f = fleet(s);
      return { ...f, machines: f.machines.map((m) => (m.id === 'lothdesktop' ? { ...m, sshPending } : m)) };
    });
    const asked: unknown[] = [];
    await page.context().route(/\/api\/machines\/lothdesktop\/ssh-key\/(confirm|reject)$/, (r) => {
      asked.push([new URL(r.request().url()).pathname, r.request().postDataJSON()]);
      return r.fulfill({ status: 409, json: { error: 'lothdesktop has registered another key since this page showed it' } });
    });
    const row = page.getByTestId('machine-ssh-key');
    await expect(page.getByTestId('fl-group-host').or(page.locator('.sb-panel'))).not.toHaveCount(0);
    if (!(await row.isVisible())) await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(row).toContainText('ssh key changed');
    if (!isMobile(page)) await proof(page, 'ssh-key-row');
    await row.getByRole('button', { name: 'Review' }).click();
    const dialog = page.locator('.modal[role="dialog"]', { hasText: 'Is this LothDesktop\'s new ssh key?' });
    for (const f of [...sshPending.fingerprints, ...sshPending.pinned]) await expect(dialog).toContainText(f);
    await proof(page, isMobile(page) ? 'ssh-key-review-phone' : 'ssh-key-review');
    await dialog.getByRole('button', { name: 'Confirm new key' }).click();
    await expect.poll(() => asked).toEqual([['/api/machines/lothdesktop/ssh-key/confirm', { change: sshPending.id }]]);
    await expect(page.locator('.toast', { hasText: 'another key since' })).toBeVisible();
  });
});

/** w11111: six computers with the counts the real ones had (list_machines, 2026-12-24 16:11Z): m5 offline, BEAST's free slot spoken for. */
function sixComputers(s: AppState): AppState {
  const f = benchModes(s);
  const at = NOW.toISOString();
  const beast = f.machines.find((m) => m.id === 'beast')!;
  const loth = f.machines.find((m) => m.id === 'lothdesktop')!;
  const pool = { sandboxRoot: '/w/sandboxes', maxSandboxes: 2, maxUnity: 1, sandboxes: [] };
  const caps: Record<string, { agents: NonNullable<MachineStats['capacity']>['agents']; ffu: [held: number, max: number, stale?: number]; ffuWhy?: string }> = {
    beast: { agents: { used: 3, limit: 12 }, ffu: [3, 4], ffuWhy: 'workers already started take them' },
    biscuit: { agents: { used: 5, limit: 5 }, ffu: [3, 3, 1] },
    lothdesktop: { agents: { used: 4, limit: 20 }, ffu: [4, 4] },
    lothlaptop: { agents: { used: 2, limit: 2 }, ffu: [3, 4], ffuWhy: 'no agent slot free' },
    m3: { agents: { used: 3, limit: 3 }, ffu: [2, 2] },
  };
  const machineStats = Object.fromEntries(
    Object.entries(caps).map(([id, { agents, ffu: [held, max, stale = 0], ffuWhy }]) => {
      const slots = Array.from({ length: max }, (_, i) => ({ id: `slot${i + 1}`, ...(i < held ? { holder: `holder-${id}-${i}`, holderIs: 'live' as const } : {}), free: i >= held || i < stale, stale: i < stale }));
      return [id, { ...(f.machineStats?.[id] ?? stats(35, 20, 64, undefined)), capacity: { agents, ...(ffuWhy ? { ffuWhy } : {}) }, ffuSlots: { at, max, slots } }];
    }),
  );
  return {
    ...f,
    machines: [
      { ...beast, agentLimit: 12 },
      machine('biscuit', { platform: 'linux', agentLimit: 5, ...pool }),
      { ...loth, agentLimit: 20 },
      machine('lothlaptop', { name: 'LothLaptop', platform: 'win32', agentLimit: 2, ...pool }),
      machine('m3', { platform: 'darwin', agentLimit: 3, ...pool }),
      machine('m5', { platform: 'darwin', agentLimit: 6, online: false, lastSeen: min(180), ...pool }),
    ],
    machineStats,
  };
}

test('fleet: each of six computers shows its agents and FFU build slots whole, at desktop and phone width (w11111)', async ({ page }) => {
  await fixedFleet(page, '#/overview', sixComputers);
  const board = page.locator('.board:visible');
  await expect(board.getByTestId('board-m5')).toBeAttached();
  const want: Record<string, [agents: string, ffu?: string]> = {
    beast: ['Agents: 3 used, 9 available of 12', 'FFU build slots: 3 of 4 held, 1 free · workers already started take them'],
    biscuit: ['Agents: 5 used, 0 available of 5', 'FFU build slots: 3 of 3 held (1 may be taken over)'],
    lothdesktop: ['Agents: 4 used, 16 available of 20', 'FFU build slots: 4 of 4 held'],
    lothlaptop: ['Agents: 2 used, 0 available of 2', 'FFU build slots: 3 of 4 held, 1 free · no agent slot free'],
    m3: ['Agents: 3 used, 0 available of 3', 'FFU build slots: 2 of 2 held'],
    m5: ['Agents: offline, limit 6'],
  };
  const own = page.viewportSize()!;
  for (const size of isMobile(page) ? [own] : [own, { width: 390, height: 664 }]) {
    await page.setViewportSize(size);
    await settle(page);
    for (const [id, [agents, ffu]] of Object.entries(want)) {
      const card = board.getByTestId(`board-${id === 'beast' ? 'host' : id}`);
      await expect(card.getByTestId('fl-agents')).toHaveText(agents);
      if (ffu) await expect(card.getByTestId('fl-ffu')).toHaveText(ffu);
      else await expect(card.getByTestId('fl-ffu')).toHaveCount(0);
    }
    const cards = await boardCards(page);
    expect(cards).toHaveLength(6);
    expect(cards.flatMap((c) => c.cut), `lines cut short at ${size.width} px`).toEqual([]);
    await expect(board).not.toContainText(/light agent/i);
    await expectNoHorizontalOverflow(page);
    // The probe's stills reach the last card (a full-page screenshot stops at the board's first screen).
    let lastSeen = false;
    const tour = await wholeBoard(page, async (n) => {
      const file = test.info().outputPath(`board-${size.width}-${n}.png`);
      await page.screenshot({ path: file, animations: 'disabled' });
      lastSeen = await board.evaluate((b) => [...b.querySelectorAll('.board-card')].at(-1)!.getBoundingClientRect().bottom <= b.getBoundingClientRect().bottom + 1);
    });
    expect(tour.whole).toBe(true);
    expect(lastSeen, 'the last still shows the end of the last card').toBe(true);
  }
});

test("fleet: the box behind a pointed-at computer's head covers its bench line too (w11111)", async ({ page }) => {
  test.skip(isMobile(page), 'a pointer over the head; a touch screen has none');
  await fixedFleet(page, '#/overview', sixComputers);
  const card = page.locator('.board:visible').getByTestId('board-host');
  await card.locator('button.board-head-link').hover();
  await settle(page);
  // The box that is filled: the nearest filled element around the name, inside the card. It ends below the bench line.
  const gap = await card.evaluate((c) => {
    const card = getComputedStyle(c).backgroundColor;
    let e: Element | null = c.querySelector('.fl-name');
    while (e && e !== c && ['rgba(0, 0, 0, 0)', card].includes(getComputedStyle(e).backgroundColor)) e = e.parentElement;
    if (!e || e === c) return null;
    return e.getBoundingClientRect().bottom - c.querySelector('.board-bench')!.getBoundingClientRect().bottom;
  });
  expect(gap, 'a hover box, to below the bench line').not.toBeNull();
  expect(gap!).toBeGreaterThanOrEqual(0);
  await proof(page, 'head-hover');
});
