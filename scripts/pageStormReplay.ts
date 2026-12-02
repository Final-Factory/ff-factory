/**
 * w7668: the reconnect storm of 2026-12-02 replayed on a synthetic portal, before and after the fix. Local only: CI runs no
 * load, performance or timing tests (lothsahn, w1173; CONTRIBUTING.md "Performance").
 *
 *   node --import ./scripts/testEnv.ts scripts/pageStormReplay.ts --mode before|after [--seconds 120] [--pages 3]
 *     [--daemons 4] [--folders 90] [--work 7000] [--events 10] [--burst 30] [--stateMb 4.5] [--buildMs 400]
 *
 * The portal side runs here: a ledger of --work requests, one machine of --folders light folders with 5 stopped workers each,
 * --events session events a second (each views the machine, as index.ts's agentsAtWork does, twice when it moved: once for
 * the check, once for the broadcast), a saved request every second, and a ws server whose page path builds the machine view
 * and serialises a state of --stateMb for each open (deflated as the portal's PAGE_DEFLATE), after a spin of --buildMs for the
 * rest of a real page build (0.2-1 s each on the portal, measured in its stall profiles of 2026-12-02). A child process runs the clients:
 * --pages dashboard pages that reconnect by the page's rules, and --daemons machine links with the daemon's 8 s handshake
 * timeout (machine/daemon.ts), each dropped every 20-40 s and linked again 1 s after a drop or a timeout. Each link that opens
 * brings a burst of --burst session events in one tick (a daemon reports its sessions right after its hello, machines.ts): so a
 * handshake that timed out brings another burst, the loop the live portal fell into. Each page also drops its open socket every 20-40 s, as the live pages did.
 *
 *   before: the requests-by-worker index is built afresh for each sandbox of each view (as before w7668), a page's state is
 *     built in its upgrade's own callback, and pages retry with a 10 s timeout and at most 2 s between attempts (w6336).
 *   after: the index is kept per ledger rev (Agents.byWorkerNow), opens are built one per loop turn and never for a closed
 *     socket (PageOpenQueue), and pages back off by shared/socketPolicy.ts.
 *
 * It prints the event loop's worst block and how many blocks passed 1 s (a 20 ms interval's gaps and monitorEventLoopDelay),
 * the daemons' handshakes (opened, timed out) and the pages' attempts. Read the numbers as a ratio: the portal VM's two shared
 * vCPUs are slower than a workstation.
 */
import { fork } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { SOCKET_CONNECT_TIMEOUT_MS, SOCKET_MAX_BACKOFF_MS, socketBackoffMs, socketConnectTimeoutMs } from '../shared/socketPolicy.ts';

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const MODE = arg('mode', 'after') as 'before' | 'after';
const SECONDS = Number(arg('seconds', '120'));

if (process.argv.includes('--clients')) await clients(Number(arg('port', '0')));
else await portal();

async function portal() {
  const { Store } = await import('../server/store.ts');
  const { SessionManager } = await import('../server/sessions.ts');
  const { MachineManager } = await import('../server/machines.ts');
  const { Agents } = await import('../server/agents.ts');
  const { Identity } = await import('../server/identity.ts');
  const { PageOpenQueue } = await import('../server/pageOpenQueue.ts');
  const { PAGE_DEFLATE } = await import('../server/connectTiming.ts');
  type Config = import('../server/config.ts').Config;
  type SessionInfo = import('../shared/types.ts').SessionInfo;
  type WorkItem = import('../shared/types.ts').WorkItem;
  type MachineSandbox = import('../shared/types.ts').MachineSandbox;

  const FOLDERS = Number(arg('folders', '90'));
  const WORK = Number(arg('work', '7000'));
  const EVENTS = Number(arg('events', '10'));
  const STATE_MB = Number(arg('stateMb', '4.5'));
  const T = new Date(Date.now() - 3_600_000).toISOString();
  const BEN = { userId: 'ben', displayName: 'Ben' };
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'page-storm-'));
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
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => [{ ...BEN, role: 'owner' } as never]));
  const s = (id: string, sb: string): SessionInfo =>
    ({ id, kind: 'worker', title: `Worker ${id}`, status: 'stopped', permissionMode: 'default', createdAt: T, lastActivityAt: T, turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', machineSandbox: sb, releaseDue: { at: T, why: 'stopped while idle' } }) as SessionInfo;
  const folders: MachineSandbox[] = [];
  for (let f = 0; f < FOLDERS; f++) {
    const ids = Array.from({ length: 5 }, (_, k) => `s${f}x${k}`);
    for (const id of ids) store.putSession(s(id, `agent${f}`));
    folders.push({ id: `agent${f}`, kind: 'light', sessionIds: ids } as unknown as MachineSandbox);
  }
  const brief = 'b'.repeat(300);
  for (let n = 0; n < WORK; n++)
    store.putWork({ id: `w${n}`, title: `w${n}`, brief, priority: 'normal', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: n % 10 ? 'done' : 'active', createdAt: T, updatedAt: T, sessionIds: [`s${n % FOLDERS}x${n % 5}`], overlaps: [], asks: 0, log: [] } as unknown as WorkItem);
  const kept = agents as unknown as { byWorkerKept?: unknown };
  /** One sandbox's agents at work, as index.ts views it (before: the index built afresh per sandbox, as before w7668). */
  const view = () => (MODE === 'before' ? folders.map((sb) => ((kept.byWorkerKept = undefined), agents.agentIdsAtWork(sb))) : agents.withPlacesOnce(() => folders.map((sb) => agents.agentIdsAtWork(sb))));
  const pad = 'p'.repeat(Math.max(0, Math.round(STATE_MB * 1048576 - JSON.stringify([...store.work.values()]).length)));
  // The rest of a real page build (appState: sessions, places, holds, people), which this portal lacks: a spin of --buildMs.
  const BUILD_MS = Number(arg('buildMs', '400'));
  const spin = (ms: number) => {
    const until = performance.now() + ms;
    while (performance.now() < until);
  };
  const buildState = () => (spin(BUILD_MS), JSON.stringify({ type: 'state', machines: [view()], work: [...store.work.values()], pad }));
  const t0 = performance.now();
  const stateBytes = buildState().length;
  const buildMs = performance.now() - t0;
  const v0 = performance.now();
  view();
  const viewMs = performance.now() - v0;

  // The loop's blocks: a 20 ms interval's gaps, and the histogram the portal's loopBlocks reads.
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let last = performance.now();
  let worst = 0;
  const blocks: number[] = [];
  const tick = setInterval(() => {
    const now = performance.now();
    const gap = now - last - 20;
    last = now;
    worst = Math.max(worst, gap);
    if (gap > 1_000) blocks.push(Math.round(gap));
  }, 20);

  // Session events: each views the machine, and again for the broadcast when its agents moved (index.ts).
  let events = 0;
  let linked = 0;
  const BURST = Number(arg('burst', '30'));
  const sessionEvent = () => {
    events++;
    view();
    if (events % 3 === 0) view();
  };
  const ev = setInterval(sessionEvent, 1_000 / EVENTS);
  const save = setInterval(() => {
    const w = store.work.get(`w${events % WORK}`)!;
    store.putWork({ ...w, updatedAt: new Date().toISOString() });
  }, 1_000);

  const queue = new PageOpenQueue();
  let built = 0;
  let builtClosed = 0;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { ...PAGE_DEFLATE, zlibDeflateOptions: { ...PAGE_DEFLATE.zlibDeflateOptions } } });
  const links = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const server = http.createServer();
  server.on('upgrade', (req, sock, head) => {
    if (req.url === '/daemon')
      return links.handleUpgrade(req, sock, head, (ws) => {
        ws.send('hello');
        // Right after its hello a daemon reports each of its sessions (machines.ts 'hello'), parsed in one tick from one read:
        // a burst of session events, each viewing the machine as above.
        linked++;
        for (let i = 0; i < BURST; i++) sessionEvent();
      });
    wss.handleUpgrade(req, sock, head, (ws) => {
      const send = () => {
        built++;
        if (ws.readyState !== ws.OPEN) builtClosed++;
        ws.send(buildState());
      };
      if (MODE === 'before') send();
      else queue.add(() => ws.readyState === ws.OPEN, send);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  console.log(`mode ${MODE}: ${WORK} requests, ${FOLDERS} folders, ${EVENTS} events/s; one machine view ${viewMs.toFixed(1)} ms, one page state ${(stateBytes / 1048576).toFixed(2)} MB built in ${buildMs.toFixed(0)} ms`);

  const child = fork(import.meta.filename, ['--clients', '--port', String(port), '--mode', MODE, '--seconds', String(SECONDS), '--pages', arg('pages', '3'), '--daemons', arg('daemons', '4')], { execArgv: process.execArgv });
  const result = await new Promise<Record<string, number>>((r) => child.on('message', (m) => r(m as Record<string, number>)));
  clearInterval(tick);
  clearInterval(ev);
  clearInterval(save);
  h.disable();
  console.log(
    `mode ${MODE}: worst loop block ${Math.round(worst)} ms (histogram max ${Math.round(h.max / 1e6)} ms, p99 ${Math.round(h.percentile(99) / 1e6)} ms); blocks over 1 s: ${blocks.length}${blocks.length ? ` [${blocks.slice(0, 12).join(', ')}]` : ''}`,
  );
  console.log(`mode ${MODE}: ${events} session events served (${linked} daemon links, ${BURST} each); page states built ${built} (for a socket already closed: ${builtClosed}; skipped as closed: ${queue.skipped})`);
  console.log(`mode ${MODE}: daemon handshakes ${result.daemonOk} opened, ${result.daemonTimeout} timed out (8 s), ${result.daemonError} failed; slowest ${result.daemonWorstMs} ms`);
  console.log(`mode ${MODE}: page attempts ${result.pageAttempts}, opened ${result.pageOpened}, timed out ${result.pageTimeout}; states received ${result.pageStates}`);
  for (const c of [...wss.clients, ...links.clients]) c.terminate();
  server.close();
  agents.orchestrators.close();
  agents.close();
  sessions.stopAll();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}

/** The clients, in a process of their own so the portal's stalls never delay them. */
async function clients(port: number) {
  const PAGES = Number(arg('pages', '3'));
  const DAEMONS = Number(arg('daemons', '4'));
  const end = Date.now() + SECONDS * 1_000;
  const r = { daemonOk: 0, daemonTimeout: 0, daemonError: 0, daemonWorstMs: 0, pageAttempts: 0, pageOpened: 0, pageTimeout: 0, pageStates: 0 };
  const live = new Set<WebSocket>();

  /** A machine link: held open, re-linked 1 s after a drop or a handshake that timed out, and dropped every 20-40 s (live they dropped far more often). */
  const daemon = () => {
    if (Date.now() > end) return;
    const t = Date.now();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon`, { handshakeTimeout: 8_000 });
    live.add(ws);
    ws.on('open', () => {
      r.daemonOk++;
      r.daemonWorstMs = Math.max(r.daemonWorstMs, Date.now() - t);
      setTimeout(() => ws.close(), 20_000 + Math.random() * 20_000);
    });
    ws.on('error', (e) => {
      if (/timed? ?out/i.test(e.message)) r.daemonTimeout++;
      else r.daemonError++;
    });
    ws.on('close', () => {
      live.delete(ws);
      setTimeout(daemon, 1_000);
    });
  };

  const page = () => {
    let attempt = 0;
    let slow = 0;
    const tryOpen = () => {
      if (Date.now() > end) return;
      r.pageAttempts++;
      const connectMs = MODE === 'before' ? SOCKET_CONNECT_TIMEOUT_MS : socketConnectTimeoutMs(slow, Math.random());
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: { clientNoContextTakeover: true, serverNoContextTakeover: true } });
      live.add(ws);
      let opened = false;
      let gaveUp = false;
      const hung = setTimeout(() => {
        gaveUp = true;
        r.pageTimeout++;
        slow++;
        ws.terminate();
      }, connectMs);
      ws.on('open', () => {
        clearTimeout(hung);
        opened = true;
        r.pageOpened++;
        attempt = 0;
        slow = 0;
        // The live pages dropped their open sockets every so often (stale, a network blip): 20-40 s here.
        setTimeout(() => ws.close(), 20_000 + Math.random() * 20_000);
      });
      ws.on('message', () => void r.pageStates++);
      ws.on('error', () => undefined);
      ws.on('close', () => {
        clearTimeout(hung);
        live.delete(ws);
        const wait = MODE === 'before' ? Math.min(SOCKET_MAX_BACKOFF_MS, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5) : socketBackoffMs(attempt, Math.random(), slow);
        if (!opened || gaveUp) attempt++;
        setTimeout(tryOpen, wait);
      });
    };
    tryOpen();
  };

  for (let i = 0; i < DAEMONS; i++) setTimeout(daemon, i * 700);
  for (let i = 0; i < PAGES; i++) setTimeout(page, i * 300);
  await new Promise((res) => setTimeout(res, SECONDS * 1_000 + 9_000));
  for (const ws of live) ws.terminate();
  process.send!(r);
  process.exit(0);
}
