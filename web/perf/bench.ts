// A performance benchmark for the web UI: the built page (web/dist) against the mock backend at a real portal's
// scale (web/mock/scale.ts), in headless Chromium, measured with the page's own timers and the DevTools protocol.
//
//   npm --prefix web run build
//   node web/perf/bench.ts                              # synthetic: 7,000 stopped agents, an 8,000-event chat
//   node web/perf/bench.ts --cpu 4 --idle 30 --memory 10  # 4x slower CPU, 30 s idle, a 10-minute memory run
//   MOCK_STATE_FILE=… MOCK_TRANSCRIPT_FILE=… MOCK_WORK_FILE=… node web/perf/bench.ts   # a real portal's data
//   node web/perf/bench.ts --json out.json --dist other/dist   # write the numbers; measure another build
//   node web/perf/bench.ts --route '#/machine/beast/sandbox/agent-mcp'  # the chat beside the sandbox holding most past agents
//   node web/perf/bench.ts --master --live 0 --idle 13   # the All projects view: 300 lines over two projects
//
// What it reports:
//   typing   each key typed into the orchestrator's message box: `work` from the keydown to the first task after
//            it (the handler, React's render, and anything queued ahead), and p50/p95/max to the next frame (a rAF
//            then a task, so it includes waiting for the display's refresh, up to 16.7 ms at 60 Hz); React
//            commits and component renders per key; long tasks while typing. Live agent traffic runs meanwhile.
//   idle     the main thread's busy share (DevTools TaskDuration) and React commits per second, sitting on the
//            home page with live traffic and nothing typed.
//   --check  fail (exit 1) when a budget is broken: components per key, DOM size, typing p95, long tasks, layouts
//            per second at rest (with --live 0). `npm run perf` runs it on the orchestrator and on the busiest
//            sandbox; agents run that locally (CI runs no perf tests, w1173).
//   --master the All projects view (w8987) with its own budgets (MASTER_BUDGET below), on frozen mock data.
//   memory   the JS heap after a forced GC, sampled each minute over --memory minutes of live traffic.
//   payload  the size of /api/state and the time to the first usable page.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page, type CDPSession } from '@playwright/test';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const CPU = Number(opt('cpu', '1'));
const KEYS = Number(opt('keys', '200'));
const KEY_GAP = Number(opt('gap', '60'));
const IDLE_S = Number(opt('idle', '20'));
const MEMORY_MIN = Number(opt('memory', '0'));
const LIVE = opt('live', '4');
const PORT = Number(opt('port', '8799'));
const DIST = opt('dist', path.join(HERE, '..', 'dist'));
const JSON_OUT = opt('json', '');
// The page to measure on: '' (the orchestrator), or e.g. '#/machine/beast/sandbox/agent-mcp' (on a wide screen the orchestrator's
// chat beside a sandbox with thousands of past agents).
const ROUTE = opt('route', '');
// --check: exit 1 when a budget below is broken (npm run perf). Counts, not milliseconds, where possible: they do not
// depend on how fast the machine is.
const CHECK = args.includes('--check');
const BUDGET = { rendersPerKey: 30, domNodes: 8000, workP95Ms: 50, layoutsPerSecIdle: 20, longTasksTyping: 2 };
// --master: the All projects view instead (w8987): 300 lines over two projects, polls that bring nothing, a line arriving,
// a notice opening, typing. Its budgets are about twice what biscuit measured on 2026-12-10 over 18 runs of main and of the
// builds before and after #2134, #2136, #2144 and #2150 (view 4102-4426 nodes; quiet 13 s: 2 commits, 0 layouts; a line:
// 17-21 renders; a notice: 0 renders; typing 7-10.7 renders and 1 commit a key; 0-1 long tasks).
const MASTER = args.includes('--master');
const MASTER_BUDGET = { viewNodes: 5000, quietCommits: 4, layoutsPerSecQuiet: 1, rendersLineArrives: 60, rendersNoticeOpens: 20, rendersPerKey: 20, longTasks: 2 };

// Counts React commits and the components each one rendered, through the hook React DevTools uses (it works in a
// production build). As DevTools does, only fibers whose parent re-created its children are visited (a skipped
// subtree keeps the flags of its last render); PerformedWork (1) marks a component that ran.
const INIT = `
(() => {
  const perf = (window.__perf = { commits: 0, renders: 0, count: false, keys: [], work: [], longtasks: [] });
  const COMPONENT = new Set([0, 1, 11, 14, 15]);
  const walk = (root) => {
    let n = 0;
    const stack = [root];
    while (stack.length) {
      const f = stack.pop();
      if (COMPONENT.has(f.tag) && (f.flags & 1)) n++;
      if (f.alternate && f.child === f.alternate.child) continue;
      for (let c = f.child; c; c = c.sibling) stack.push(c);
    }
    return n;
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject(r) { this.renderers.set(this.renderers.size + 1, r); return this.renderers.size; },
    onCommitFiberRoot(_id, root) { perf.commits++; if (perf.count) perf.renders += walk(root.current); },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    checkDCE() {},
  };
  new PerformanceObserver((l) => { for (const e of l.getEntries()) perf.longtasks.push(e.duration); }).observe({ type: 'longtask', buffered: true });
  addEventListener('keydown', (e) => {
    const t0 = e.timeStamp;
    const w = new MessageChannel();
    w.port1.onmessage = () => perf.work.push(performance.now() - t0);
    w.port2.postMessage(0);
    requestAnimationFrame(() => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => perf.keys.push(performance.now() - t0);
      ch.port2.postMessage(0);
    });
  }, true);
})();
`;

/** What the init script above collects in the page. */
interface Perf {
  commits: number;
  renders: number;
  count: boolean;
  keys: number[];
  work: number[];
  longtasks: number[];
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const r1 = (x: number) => Math.round(x * 10) / 10;

async function startMock() {
  const child = spawn(process.execPath, [path.join(HERE, '..', 'mock', 'server.ts')], {
    // --master: the meters stand still (MOCK_FROZEN), so what is measured is the view's: each 3 s meter event re-renders the
    // project's own page under it (about 120 components), whatever the view does.
    env: { MOCK_SCALE: '7000', MOCK_TRANSCRIPT_EVENTS: '8000', ...(MASTER ? { MOCK_FROZEN: '1' } : {}), ...process.env, PORT: String(PORT), MOCK_NOAUTH: '1', MOCK_DIST: DIST, MOCK_LIVE: LIVE },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    child.on('exit', (c) => reject(new Error(`mock exited ${c}`)));
    child.stdout!.on('data', (d: Buffer) => d.toString().includes('http://localhost') && resolve());
  });
  return child;
}

async function metric(cdp: CDPSession, name: string) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return metrics.find((m) => m.name === name)?.value ?? 0;
}

async function metrics(cdp: CDPSession): Promise<Record<string, number>> {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
}

async function heapMB(cdp: CDPSession) {
  await cdp.send('HeapProfiler.collectGarbage');
  return (await metric(cdp, 'JSHeapUsedSize')) / 2 ** 20;
}

async function typing(page: Page, cdp: CDPSession, boxAt = '.composer-input') {
  const before = await metrics(cdp);
  const box = page.locator(boxAt).first();
  await box.click({ timeout: 120_000 });
  await page.evaluate(() => {
    const p = (window as unknown as { __perf: Perf }).__perf;
    p.keys = [];
    p.work = [];
    p.longtasks = [];
    p.commits = 0;
    p.renders = 0;
    p.count = true;
  });
  const text = 'Start work on spec 098 and tell me what is running on the belts, then the fleet ';
  for (let i = 0; i < KEYS; i++) await page.keyboard.type(text[i % text.length], { delay: 0 }).then(() => page.waitForTimeout(KEY_GAP));
  await page.waitForTimeout(300);
  const after = await metrics(cdp);
  const perKey = (k: string) => r1(((after[k] - before[k]) * 1000) / KEYS);
  const p = await page.evaluate(() => (window as unknown as { __perf: Perf }).__perf);
  await page.evaluate(() => ((window as unknown as { __perf: Perf }).__perf.count = false));
  // Leave the box empty for the next run (the draft is kept per chat).
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  return {
    keys: p.keys.length,
    workP50: r1(pct(p.work, 50)),
    workP95: r1(pct(p.work, 95)),
    workMax: r1(Math.max(...p.work)),
    p50: r1(pct(p.keys, 50)),
    p95: r1(pct(p.keys, 95)),
    max: r1(Math.max(...p.keys)),
    over16: p.keys.filter((x) => x > 16).length,
    commitsPerKey: r1(p.commits / KEYS),
    rendersPerKey: r1(p.renders / KEYS),
    longTasks: p.longtasks.length,
    longTaskMs: Math.round(p.longtasks.reduce((a, b) => a + b, 0)),
    // Main-thread time per key by kind (DevTools Performance.getMetrics), live traffic included.
    msPerKey: { script: perKey('ScriptDuration'), style: perKey('RecalcStyleDuration'), layout: perKey('LayoutDuration'), task: perKey('TaskDuration') },
  };
}

async function idle(page: Page, cdp: CDPSession) {
  await page.evaluate(() => {
    const p = (window as unknown as { __perf: Perf }).__perf;
    p.commits = 0;
    p.longtasks = [];
  });
  const m0 = await metrics(cdp);
  await page.waitForTimeout(IDLE_S * 1000);
  const m1 = await metrics(cdp);
  const d = (k: string) => m1[k] - m0[k];
  const p = await page.evaluate(() => (window as unknown as { __perf: Perf }).__perf);
  return {
    seconds: IDLE_S,
    busyPct: r1((d('TaskDuration') / IDLE_S) * 100),
    scriptPct: r1((d('ScriptDuration') / IDLE_S) * 100),
    commitsPerSec: r1(p.commits / IDLE_S),
    // A page that lays itself out every frame with nothing happening (an animation of a layout property) shows here.
    layoutsPerSec: r1(d('LayoutCount') / IDLE_S),
    longTasks: p.longtasks.length,
  };
}

// ---- --master: the All projects view (w8987, docs/master-view.md). 300 lines over two projects (the hub's and a cell's),
// read 50 at a time as the page does; then the polls that bring nothing, a line arriving, a notice opening and typing in
// its box. The two projects' /api/projects and /for-me are answered here (the mock serves the page and the hub's state).

/** A notice as the harness writes one: the row shows its sentence, opened its person's part (w8938). */
const NOTICE =
  '[needs you] w8013 "Google sign-in for the agy accounts"\nWhat it is: The agy accounts sign in with Google, so their first sign-in needs a person in a browser.\n\n' +
  'Question (its worker 6d1c0a52 stopped and waits on Ben):\n\nSign in at accounts.google.com with the agy account, then say "done".\n\n' +
  'Its card asks it on the Waiting tab, these answers as the buttons:\n\nHave you signed in to the agy account?\n1. Done - I signed in; carry on\n2. Not now - Leave agy off for tonight\n\n' +
  'Pull requests: Final-Factory/ff-factory#2117';
const MASTER_PROJECTS = [
  { id: 'final-factory', name: 'Final Factory', role: 'owner', path: '/' },
  { id: 'wingman', name: 'Wingman', role: 'owner', path: '/p/wingman/' },
] as const;
const MASTER_LINES = 150;
/** As shared/forMe.ts CHAT_MAX: one read brings at most this many lines. */
const CHAT_MAX = 50;

type BenchLine = { seq: number; at: string; from: 'person' | 'orchestrator' | 'notice'; text: string; forYou?: true };

function benchLines(project: string): BenchLine[] {
  const t0 = Date.now() - 2 * 86_400_000;
  return Array.from({ length: MASTER_LINES }, (_, i): BenchLine => {
    const seq = i + 1;
    // Over two days, a few minutes apart, a quiet spell now and then: day lines and gaps as a real chat has them.
    const at = new Date(t0 + i * 17 * 60_000 + (i % 25 === 0 ? 3 * 3_600_000 : 0)).toISOString();
    if (i % 10 === 4) return { seq, at, from: 'notice', text: NOTICE.replace('w8013', `w${8000 + i}`) };
    if (i % 3 === 0) return { seq, at, from: 'person', text: `Line ${seq} in ${project}: start the next spec and tell me what is running on the belts.` };
    return {
      seq,
      at,
      from: 'orchestrator',
      ...(i % 7 === 0 ? { forYou: true as const } : {}),
      text: `Line ${seq} in ${project}: w${7000 + i} is on its way. **The build passed**, the PR is open, and CI runs now; I will say when it is merged.\n\n- one\n- two`,
    };
  });
}

async function masterCase(browser: Browser) {
  const lines = new Map<string, BenchLine[]>(MASTER_PROJECTS.map((p) => [p.id, benchLines(p.id)]));
  let reads = 0;
  let emptyReads = 0;
  // The service worker would answer /for-me before page.route sees it. No portal grant: the portal's own entry (w8945)
  // would read the hub's /for-me again, as a third project.
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await page.addInitScript(INIT);
  await page.route('**/api/projects', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: { projects: MASTER_PROJECTS, current: 'final-factory', admin: true, portal: false, user: 'mock' } }) : route.continue(),
  );
  await page.route(/\/api\/for-me\?/, (route) => {
    const u = new URL(route.request().url());
    const id = u.pathname.startsWith('/p/wingman/') ? 'wingman' : 'final-factory';
    const after = Number(u.searchParams.get('after') ?? 0);
    const chat = lines.get(id)!.filter((l) => l.seq > after).slice(0, CHAT_MAX);
    reads++;
    if (!chat.length) emptyReads++;
    return route.fulfill({ json: { project: id, orchestrator: { id: `o-${id}`, status: 'idle' }, chat, cards: [], recent: [] } });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  if (CPU > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.locator('.composer-input').first().waitFor({ timeout: 120_000 });
  await page.getByTestId('project-tab-all').click({ timeout: 120_000 });
  const t = Date.now();
  const shown = page.locator('[data-testid^="master-line-"]');
  await shown.first().waitFor({ timeout: 60_000 });
  const firstLineMs = Date.now() - t;
  // Every line read: three reads a project at the 4 s pace.
  const total = MASTER_PROJECTS.length * MASTER_LINES;
  const deadline = Date.now() + 60_000;
  while ((await shown.count()) < total && Date.now() < deadline) await page.waitForTimeout(250);
  const allLinesMs = Date.now() - t;
  await page.waitForTimeout(1000);
  const domNodes = await page.evaluate(() => document.getElementsByTagName('*').length);
  const viewNodes = await page.evaluate(() => document.querySelector('[data-testid="master-view"]')?.getElementsByTagName('*').length ?? 0);
  const lineCount = await shown.count();

  /** What the page did over `run`: React commits and components rendered, main-thread time, layouts, long tasks. */
  const over = async (run: () => Promise<void>) => {
    await page.evaluate(() => {
      const p = (window as unknown as { __perf: Perf }).__perf;
      Object.assign(p, { commits: 0, renders: 0, longtasks: [], count: true });
    });
    const m0 = await metrics(cdp);
    const r0 = reads;
    const e0 = emptyReads;
    await run();
    const m1 = await metrics(cdp);
    const p = await page.evaluate(() => {
      const p = (window as unknown as { __perf: Perf }).__perf;
      p.count = false;
      return p;
    });
    const d = (k: string) => m1[k] - m0[k];
    return {
      reads: reads - r0,
      emptyReads: emptyReads - e0,
      commits: p.commits,
      renders: p.renders,
      taskMs: Math.round(d('TaskDuration') * 1000),
      scriptMs: Math.round(d('ScriptDuration') * 1000),
      layouts: d('LayoutCount'),
      styleRecalcs: d('RecalcStyleCount'),
      longTasks: p.longtasks.length,
    };
  };

  // Polls that bring nothing: they must change nothing on the page (shared/masterChat.ts mergeRead answers the same project).
  const quiet = await over(() => page.waitForTimeout(IDLE_S * 1000));
  // A line arriving in one project: drawn at the next read (at most 4 s), with what that costs.
  const seq = MASTER_LINES + 1;
  const arrive = await over(async () => {
    lines.get('wingman')!.push({ seq, at: new Date().toISOString(), from: 'orchestrator', text: 'A new line: the build passed and the PR is merged.' });
    await page.getByTestId(`master-line-wingman-${seq}`).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);
  });
  // A notice opening: its person's part shows under its sentence.
  // Found by its <details>, which every build since the view has (#2134's data-notice is newer), so --dist of an older
  // build opens one too. Typing after it is slower on every build (p95 about 16 ms against 3 ms with none open, measured
  // 2026-12-10 on builds before and after #2134): the typing below is measured in that state, the worse one.
  const notice = page.locator('details.master-notice[data-testid^="master-line-"]').last();
  const hasNotice = (await notice.count()) > 0;
  if (hasNotice) {
    await notice.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
  }
  const open = hasNotice
    ? await over(async () => {
        await notice.locator('summary').click();
        await notice.locator('.master-notice-body').waitFor({ timeout: 10_000 });
        await page.waitForTimeout(300);
      })
    : null;
  const typed = await typing(page, cdp, '.master-composer .composer-input');
  const result = {
    setup: { route: 'all-projects', cpuThrottle: CPU, projects: MASTER_PROJECTS.length, lines: total, keys: KEYS, keyGapMs: KEY_GAP, quietSeconds: IDLE_S },
    open: { firstLineMs, allLinesMs, lines: lineCount, domNodes, viewNodes },
    quietPolls: { ...quiet, busyPct: r1((quiet.taskMs / 10) / IDLE_S) },
    lineArrives: arrive,
    noticeOpens: open,
    typing: typed,
    heapMB: r1(await heapMB(cdp)),
  };
  await page.close();
  return result;
}

async function main() {
  const mock = await startMock();
  const browser = await chromium.launch();
  try {
    if (MASTER) {
      const m = await masterCase(browser);
      console.log(JSON.stringify(m, null, 2));
      if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(m, null, 2));
      if (CHECK) {
        const b = MASTER_BUDGET;
        const broken = [
          m.open.lines < m.setup.lines && `${m.open.lines} of ${m.setup.lines} lines shown`,
          m.open.viewNodes > b.viewNodes && `${m.open.viewNodes} DOM nodes in the view (budget ${b.viewNodes})`,
          m.quietPolls.emptyReads < 2 && `only ${m.quietPolls.emptyReads} polls in ${IDLE_S} s: nothing measured`,
          m.quietPolls.commits > b.quietCommits && `${m.quietPolls.commits} React commits for ${m.quietPolls.emptyReads} polls that brought nothing (budget ${b.quietCommits})`,
          m.quietPolls.layouts / IDLE_S > b.layoutsPerSecQuiet && `${r1(m.quietPolls.layouts / IDLE_S)} layouts per second while the polls bring nothing (budget ${b.layoutsPerSecQuiet})`,
          m.lineArrives.renders > b.rendersLineArrives && `${m.lineArrives.renders} components rendered for one line arriving (budget ${b.rendersLineArrives})`,
          m.lineArrives.longTasks > b.longTasks && `${m.lineArrives.longTasks} long tasks for one line arriving (budget ${b.longTasks})`,
          !m.noticeOpens && 'no notice to open',
          m.noticeOpens && m.noticeOpens.renders > b.rendersNoticeOpens && `${m.noticeOpens.renders} components rendered for a notice opening (budget ${b.rendersNoticeOpens})`,
          m.noticeOpens && m.noticeOpens.longTasks > b.longTasks && `${m.noticeOpens.longTasks} long tasks for a notice opening (budget ${b.longTasks})`,
          m.typing.rendersPerKey > b.rendersPerKey && `${m.typing.rendersPerKey} components rendered per key in the All projects box (budget ${b.rendersPerKey})`,
          m.typing.workP95 > BUDGET.workP95Ms * CPU && `typing p95 ${m.typing.workP95} ms (budget ${BUDGET.workP95Ms * CPU})`,
          m.typing.longTasks > BUDGET.longTasksTyping && `${m.typing.longTasks} long tasks while typing (budget ${BUDGET.longTasksTyping})`,
        ].filter(Boolean);
        for (const x of broken) console.error(`perf budget broken: ${x}`);
        if (broken.length) process.exitCode = 1;
        else console.error('perf budgets met');
      }
      return;
    }
    const stateRes = await fetch(`http://127.0.0.1:${PORT}/api/state`);
    const stateBytes = (await stateRes.arrayBuffer()).byteLength;
    const state = JSON.parse(await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).text());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(INIT);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    if (CPU > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    const t = Date.now();
    await page.goto(`http://127.0.0.1:${PORT}/${ROUTE}`);
    // A slow build on a throttled CPU can take a while to show thousands of agents.
    await page.locator('.composer-input').first().waitFor({ timeout: 120_000 });
    await page.locator('.transcript .msg').first().waitFor({ timeout: 120_000 });
    const firstUsableMs = Date.now() - t;
    await page.waitForTimeout(2000);
    const domNodes = await page.evaluate(() => document.getElementsByTagName('*').length);

    const result: Record<string, unknown> = {
      setup: { route: ROUTE || 'home', cpuThrottle: CPU, liveEventsPerSec: Number(LIVE), sessions: state.sessions.length, ledger: (state.work ?? []).length, keys: KEYS, keyGapMs: KEY_GAP },
      payload: { stateKB: Math.round(stateBytes / 1024), firstUsableMs, domNodes },
      typing: await typing(page, cdp),
      idle: await idle(page, cdp),
    };
    if (MEMORY_MIN > 0) {
      const samples: number[] = [r1(await heapMB(cdp))];
      for (let m = 1; m <= MEMORY_MIN; m++) {
        await page.waitForTimeout(60_000);
        samples.push(r1(await heapMB(cdp)));
        console.error(`memory ${m}/${MEMORY_MIN} min: ${samples.at(-1)} MB`);
      }
      result.memory = { minutes: MEMORY_MIN, heapMB: samples, growthMB: r1(samples.at(-1)! - samples[0]) };
    }
    result.heapMB = r1(await heapMB(cdp));
    console.log(JSON.stringify(result, null, 2));
    if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(result, null, 2));
    if (CHECK) {
      const t = result.typing as Awaited<ReturnType<typeof typing>>;
      const i = result.idle as Awaited<ReturnType<typeof idle>>;
      const broken = [
        t.rendersPerKey > BUDGET.rendersPerKey && `${t.rendersPerKey} components rendered per key (budget ${BUDGET.rendersPerKey})`,
        (result.payload as { domNodes: number }).domNodes > BUDGET.domNodes && `${(result.payload as { domNodes: number }).domNodes} DOM nodes (budget ${BUDGET.domNodes})`,
        t.workP95 > BUDGET.workP95Ms * CPU && `typing p95 ${t.workP95} ms (budget ${BUDGET.workP95Ms * CPU})`,
        t.longTasks > BUDGET.longTasksTyping && `${t.longTasks} long tasks while typing (budget ${BUDGET.longTasksTyping})`,
        Number(LIVE) === 0 && i.layoutsPerSec > BUDGET.layoutsPerSecIdle && `${i.layoutsPerSec} layouts per second with nothing happening (budget ${BUDGET.layoutsPerSecIdle})`,
      ].filter(Boolean);
      for (const b of broken) console.error(`perf budget broken: ${b}`);
      if (broken.length) process.exitCode = 1;
      else console.error('perf budgets met');
    }
  } finally {
    await browser.close();
    mock.kill();
  }
}

await main();
