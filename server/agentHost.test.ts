// w605: agents outlive their daemon. A real daemon process runs a worker in a real agent host process (the scripted
// fake agent instead of Claude Code); the daemon is killed mid-turn and a new one takes the host back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Store } from './store.ts';
import { SessionManager, isMidTurn, type SessionHandle, type TurnEndMeta } from './sessions.ts';
import { MachineManager, RESUME_DELAY_MS } from './machines.ts';
import { EventEmitter } from 'node:events';
import { HostedSession, LineTail, hostAlive, hostFiles, offsetText, pidAlive, takeSignalPos } from '../machine/agentHost.ts';
import type { SignalName, SignalPos } from './machineProtocol.ts';
import type { Config } from './config.ts';
import type { CatalogTool, LaunchSpec } from './launch.ts';
import type { MachineSandbox } from '../shared/types.ts';
import { testChildEnv } from './testChildEnv.ts';

const DAEMON = path.join(import.meta.dirname, '..', 'machine', 'daemon.ts');

const until = async (what: string, cond: () => boolean, ms = 20_000, more = () => '') => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${more() ? `\n${more()}` : ''}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** A throwaway portal with one machine, and a way to start that machine's daemon as a process of its own. */
async function setup(o: { env?: Record<string, string>; secretEnv?: string[]; daemonEnv?: Record<string, string>; mcp?: () => LaunchSpec['mcp'] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-hosts-'));
  const cfg = { dataDir: path.join(tmp, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  fs.mkdirSync(cfg.dataDir);
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const agentDir = path.join(tmp, 'app', 'agents', 'sb');
  // The worker is in sandbox "sb" on the portal's side; this daemon has no pool, so its spec names no sandbox (as in
  // machines.test.ts) and it runs under the machine's agent cap.
  mm.hooks = {
    specFor: (info) => ({ cwd: agentDir, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: agentDir, protectedPaths: [], gameRepos: [] }, model: info.model, ...(o.env ? { env: o.env } : {}), ...(o.secretEnv ? { secretEnv: o.secretEnv } : {}), ...(o.mcp ? { mcp: o.mcp() } : {}) }),
    handlersFor: () => ({}),
  };
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sb: MachineSandbox = { id: 'sb', branch: 'sandbox/sb', base: 'origin/develop', path: agentDir, purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] };
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const { token } = mm.register({ id: 'mx', host: 'mx', purpose: 'unused', status: 'ready', repoPath: repo, home: tmp, portalUrl: url, sandboxes: [sb] });
  const appDir = path.join(tmp, 'app');
  const configFile = path.join(tmp, 'daemon.json');
  // Nothing of the real computer's: its own slots mailbox, temp folder and no clean-up, no Unity MCP, no Max events.
  fs.writeFileSync(
    configFile,
    JSON.stringify({ portalUrl: url, id: 'mx', token, repoPath: repo, appDir, tempDir: path.join(tmp, 'agent-tmp'), unitySlotsDir: path.join(tmp, 'slots'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, cleanup: { everyMinutes: 0, softFreeGB: 0 }, unityMcpServer: { command: 'no-such-unity-mcp', args: [] } }),
  );
  const daemons: ChildProcess[] = [];
  let logs = '';
  const daemon = (env: Record<string, string> = {}) => {
    // CONTRIBUTING.md: daemons and their fake agent hosts are ended with SIGKILL, so they must not inherit NODE_V8_COVERAGE.
    const d = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON, configFile], { env: testChildEnv({ NODE_V8_COVERAGE: '', FF_AGENT_HOST_FAKE: '1', ...o.daemonEnv, ...env }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    d.stdout!.on('data', (c) => (logs += c));
    d.stderr!.on('data', (c) => (logs += c));
    daemons.push(d);
    return d;
  };
  /** Kill a daemon at once (TerminateProcess on Windows, SIGKILL elsewhere): nothing of it runs its shutdown. */
  const kill = async (d: ChildProcess) => {
    d.kill('SIGKILL');
    await until('the daemon gone', () => d.exitCode !== null || d.signalCode !== null);
    await until('the portal sees it gone', () => !mm.isOnline('mx'), 60_000);
  };
  const hostDir = (sid: string) => path.join(appDir, 'hosts', sid);
  const hostPid = (sid: string) => (JSON.parse(fs.readFileSync(hostFiles(hostDir(sid)).host, 'utf8')) as { pid: number }).pid;
  const said = (sid: string, kind: 'user' | 'assistant') => store.readTranscript(sid).filter((e) => e.kind === kind).map((e) => (e as { text: string }).text);
  const cleanup = async () => {
    for (const d of daemons) if (d.exitCode === null && d.signalCode === null) d.kill('SIGKILL');
    // Its hosts close when their agent stops; any left (a failed test) are ended here.
    for (const name of fs.existsSync(path.join(appDir, 'hosts')) ? fs.readdirSync(path.join(appDir, 'hosts')) : []) {
      try {
        process.kill(hostPid(name), 'SIGKILL');
      } catch {
        // gone
      }
    }
    server.close();
    // The link's close comes after the last update the daemon sent; then the saves land before the folder goes.
    await until('the portal sees the daemon gone', () => !mm.isOnline('mx'), 20_000).catch(() => undefined);
    store.flush();
    await store.saved();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  // What failed: the daemons' output, then each host's own log and files.
  const allLogs = () => {
    const hosts = path.join(appDir, 'hosts');
    const each = fs.existsSync(hosts)
      ? fs.readdirSync(hosts).map((n) => {
          const f = hostFiles(path.join(hosts, n));
          const read = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').slice(-3000) : '(none)');
          return `--- host ${n}: ${fs.readdirSync(f.dir).join(', ')}\nhost.log:\n${read(f.log)}\nout.jsonl:\n${read(f.out)}\nin.jsonl:\n${read(f.in)}`;
        })
      : [];
    return [logs, ...each].join('\n');
  };
  return { tmp, store, sessions, mm, daemon, daemons, kill, hostDir, hostPid, said, cleanup, logs: allLogs };
}

test('w605: an agent mid-turn outlives its daemon being killed, the next daemon takes it back, and its turn reaches the portal; idle, it stays live too', { timeout: 180_000 }, async (t) => {
  const { store, sessions, mm, daemon, daemons, kill, hostDir, hostPid, said, cleanup, logs } = await setup();
  t.after(cleanup);
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  assert.ok(mm.agentHostsOf('mx'), 'its hello says its agents outlive it');

  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, '#wait 8');
  await until('mid-turn in its host', () => s.live && said(id, 'assistant').some((t) => /Working for 8 s/.test(t)), 60_000, logs);
  const pid = hostPid(id);
  assert.ok(pidAlive(pid));

  // The daemon dies mid-turn (an update or reinstall stops it; here harder than that, with no shutdown at all).
  await kill(d1);
  assert.ok(pidAlive(pid), 'the agent host runs on without its daemon');
  assert.ok(hostAlive(hostDir(id)), 'and keeps its heartbeat');

  daemon();
  await until('the turn reaches the portal through the next daemon', () => turnEnds.includes('Waited 8 s.'), 60_000, logs);
  assert.deepEqual(said(id, 'assistant'), ['Working for 8 s...', 'Waited 8 s.']);
  assert.deepEqual(said(id, 'user').length, 1, 'taken back, not resumed: no resume message');
  const seqs = store.readTranscript(id).map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'one transcript, in order');
  assert.equal(new Set(seqs).size, seqs.length, 'no event twice');

  // Idle now, its process up (2026-10-07: a reinstall stopped every idle agent): a daemon restart keeps it live.
  await until('idle', () => s.info.status === 'idle');
  assert.ok(s.live);
  await kill(daemons.at(-1)!);
  daemon();
  await until('back online', () => mm.isOnline('mx'), 60_000, logs);
  await until('reported live again', () => s.live, 20_000, logs);
  assert.equal(hostPid(id), pid, 'the same host');
  sessions.send(id, 'hello again');
  await until('answered', () => turnEnds.includes('Echo: hello again'), 30_000, logs);
  assert.equal(hostPid(id), pid, 'answered by the same agent process');

});

test('w605: a host that died with its agent is not taken back; the portal resumes the agent, and a new host carries on its conversation', { timeout: 180_000 }, async (t) => {
  const { sessions, mm, daemon, kill, hostDir, hostPid, said, cleanup, logs } = await setup();
  t.after(cleanup);
  // The portal resumes a cut-off agent 3 s after the daemon's hello, so the daemon's session reports come first; they are
  // sent right behind the hello, so 300 ms is plenty here.
  RESUME_DELAY_MS.value = 300;
  t.after(() => (RESUME_DELAY_MS.value = 3000));
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, '#wait 60');
  await until('mid-turn', () => s.live && said(id, 'assistant').some((t) => /Working for 60 s/.test(t)), 60_000, logs);
  const conversation = s.info.sdkSessionId;
  assert.ok(conversation);
  const pid = hostPid(id);
  // The machine loses both (a crash, a power cut). The daemon first: a daemon still up when its host dies tells the portal
  // so itself ("its agent host stopped unexpectedly", agentHost.ts), which on a loaded machine it did before its own kill
  // landed (BEAST, w5915). The host runs on without its daemon (the test above), so this order loses both all the same.
  await kill(d1);
  process.kill(pid, 'SIGKILL');
  await until('the host gone', () => !pidAlive(pid));
  const goneAt = Date.now();
  daemon();
  // The portal's resume after a dropped link (resumeCutOff), as for any agent cut off mid-turn.
  await until('resumed', () => said(id, 'user').length === 2, 60_000, logs);
  assert.match(said(id, 'user')[1], /daemon on this machine/);
  await until('the resume answered', () => turnEnds.some((t) => /^Echo: /.test(t)), 60_000, logs);
  assert.equal(s.info.sdkSessionId, conversation, 'the same conversation (claude --resume)');
  // A new host: its record written by a process started after the old one died, and alive. Not told by its pid alone:
  // Windows hands a freed pid out again, and the new host got the old one's (w636, CI: 6276 both times).
  const rec = JSON.parse(fs.readFileSync(hostFiles(hostDir(id)).host, 'utf8')) as { startedAt: string };
  assert.ok(Date.parse(rec.startedAt) >= goneAt, `in a new host (started ${rec.startedAt}, the old one gone at ${new Date(goneAt).toISOString()})`);
  assert.ok(hostAlive(hostDir(id)));
});

test("w2625: a host started before a daemon update that added a worker tool: the worker's next turn, restarted on the new code, runs in a new host and sees the tool", { timeout: 180_000 }, async (t) => {
  // w2618, worker bcd8d4e5 on beast, 2026-10-30: its agent host (pid 50752) started at 19:51:45 MDT, during the daemon
  // update that finished at 19:52:09, so it loaded the code from before PR #773 (the bug-thread listing). At 19:54:19 the
  // portal stopped its idle process to start it again on the new code (w1166, agents.ts codeMove), and the daemon handed
  // the next message to the old host, still closing, which started the agent again inside itself, on its own code and the
  // launch spec it was started with. The tool stayed missing, and the worker waited two hours for a restart nobody could do.
  let tools: { name: CatalogTool; description: string }[] = [{ name: 'wake_me', description: 'Come back later.' }];
  const { store, sessions, mm, daemon, kill, hostPid, cleanup, logs } = await setup({ mcp: () => ({ server: 'machine', tools }) });
  t.after(cleanup);
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  // FF_AGENT_HOST_CODE stands in for the commit each install's machine/VERSION names (fake hosts only).
  const d1 = daemon({ FF_AGENT_HOST_CODE: 'aaaaaaa' });
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, '#tools');
  await until('its first turn', () => turnEnds.includes('Tools: wake_me'), 60_000, logs);
  await until('idle', () => s.info.status === 'idle');
  const pid = hostPid(id);

  // The update: the old daemon stops, the new code (a tool more) is installed, and the new daemon takes the host back.
  await kill(d1);
  tools = [...tools, { name: 'list_ffbox_files', description: 'Bug threads.' }];
  daemon({ FF_AGENT_HOST_CODE: 'bbbbbbb' });
  await until('back online', () => mm.isOnline('mx'), 60_000, logs);
  await until('reported live again', () => s.live, 20_000, logs);
  assert.equal(hostPid(id), pid, 'the host outlived the update (w605)');
  // Between turns, as the portal's move needs (a mid-turn status is never moved, sessions.ts moveFor): the new daemon's
  // first report may not have brought the session back to idle yet on a slow runner (w5839: failed once on Windows CI).
  await until('idle again', () => s.info.status === 'idle', 20_000, logs);

  // The portal's w1166 path: its process started on other code, so between turns it stops, and its next process starts
  // with the next message (the portal then records that process as on the new code).
  let moved = false;
  // Each time the portal asked, what it saw: printed if the move never comes, so a failure names its cause.
  const asked: string[] = [];
  sessions.codeMove = (h) => {
    if (h.info.id === id) asked.push(`live=${h.live} status=${h.info.status}`);
    if (h.info.id !== id || moved) return undefined;
    if (!h.live) {
      moved = true;
      return undefined;
    }
    return isMidTurn(h.info) ? undefined : 'its process started on FF Factory aaaaaaa and mx runs bbbbbbb now';
  };
  sessions.send(id, '#tools');
  await until('its next turn', () => turnEnds.length === 2, 60_000, logs);
  // What the move saw, for any assert below that fails, printed too: Linux CI's log of run 46073307022 kept no assert
  // text, and its cause (the first turn's end sent twice by the next daemon, w6548) was found from timestamps alone.
  const saw = () => `moved=${moved}; the portal asked: ${asked.join('; ') || 'never'}; turn ends: ${JSON.stringify(turnEnds)}; host pid ${pid} then ${hostPid(id)}\ntranscript: ${JSON.stringify(store.readTranscript(id).map((e) => `${e.kind}: ${(e as { text?: string }).text ?? ''}`.slice(0, 160)))}\n${logs()}`;
  if (!moved || turnEnds[1] !== 'Tools: list_ffbox_files, wake_me' || hostPid(id) === pid) console.log(`w2625: what the test saw: ${saw()}`);
  assert.ok(moved, `its process was started again: ${saw()}`);
  assert.equal(turnEnds[1], 'Tools: list_ffbox_files, wake_me', `the next turn sees the tool the update added: ${saw()}`);
  assert.notEqual(hostPid(id), pid, `in a new host, on the code the machine runs now: ${saw()}`);
});

test('w8417: a night running in a worker\'s checkout: its daemon reports it, the update\'s restart onto new code waits, the host and the night live on, and the move comes once the night is over', { timeout: 240_000 }, async (t) => {
  // 2026-12-05 09:33:25Z on LothDesktop: the portal restarted nightly worker 1dd88208's idle process onto c4214e6 (w1166)
  // during w8398's night, and Windows ended the night with it (w8414). The same on 11-28 (w6962) and twice on 12-03.
  let tools: { name: CatalogTool; description: string }[] = [{ name: 'wake_me', description: 'Come back later.' }];
  const { tmp, sessions, mm, daemon, kill, hostPid, cleanup, logs } = await setup({ mcp: () => ({ server: 'machine', tools }) });
  t.after(cleanup);
  const nightly = path.join(tmp, 'nightly');
  fs.mkdirSync(path.join(nightly, 'state'), { recursive: true });
  const env = { FF_NIGHTLY_ROOT: nightly };
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  const d1 = daemon({ ...env, FF_AGENT_HOST_CODE: 'aaaaaaa' });
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, '#tools');
  await until('its first turn', () => turnEnds.includes('Tools: wake_me'), 60_000, logs);
  await until('idle', () => s.info.status === 'idle');
  const pid = hostPid(id);
  assert.equal(mm.longRunOf('mx', id), undefined, 'no night yet');

  // The night: a live process, and its state file as scripts/nightly writes it once its build step began (w11689: builds is
  // the machine's shared player cache, outside the worker's checkout; workerSession names the worker), watchdog.py's float start.
  const night = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { env: testChildEnv({ NODE_V8_COVERAGE: '' }), stdio: 'ignore' });
  t.after(() => void night.kill('SIGKILL'));
  const stateFile = path.join(nightly, 'state', '2026-12-05.json');
  const state = (status: string) =>
    fs.writeFileSync(stateFile, JSON.stringify({ tag: '2026-12-05', status, request: 'w8398', attempt: 1, step: 'BAL-early-economy-gatling', started: Date.now() / 1000, pid: night.pid, builds: path.join(tmp, 'player-cache'), workerSession: id }));
  state('running');
  const reported = () => /^night 2026-12-05 \(w8398\), attempt 1, step BAL-early-economy-gatling, pid \d+$/.test(mm.longRunOf('mx', id) ?? '');
  await until('its daemon reports the night under it', reported, 40_000, logs);

  // The update: a new daemon (a tool more) adopts the host, and reports the night again.
  await kill(d1);
  tools = [...tools, { name: 'list_ffbox_files', description: 'Bug threads.' }];
  daemon({ ...env, FF_AGENT_HOST_CODE: 'bbbbbbb' });
  await until('back online', () => mm.isOnline('mx'), 60_000, logs);
  await until('reported live again', () => s.live, 20_000, logs);
  await until('idle again', () => s.info.status === 'idle', 20_000, logs);
  await until('the new daemon reports the night', reported, 40_000, logs);

  // The portal's w1166 move, held by the night as server/agents.ts codeMove is (nightHolds; tested in orchestratorsWaits).
  let moves = 0;
  sessions.codeMove = (h) => {
    if (h.info.id !== id || !h.live || isMidTurn(h.info) || mm.longRunOf('mx', id)) return undefined;
    moves++;
    return 'its process started on FF Factory aaaaaaa and mx runs bbbbbbb now';
  };
  sessions.send(id, '#tools');
  await until('its check-in during the night', () => turnEnds.length === 2, 60_000, logs);
  assert.equal(moves, 0, 'no move while the night runs');
  assert.equal(turnEnds[1], 'Tools: wake_me', 'answered by the host it had, on the code it started on');
  assert.equal(hostPid(id), pid, 'the same host');
  assert.ok(pidAlive(pid), 'its host lives');
  assert.ok(night.exitCode === null && night.signalCode === null && pidAlive(night.pid!), 'the night lives');

  // The night is over: its daemon's next report names none, and the next message moves it onto the new code.
  state('done');
  await until('its daemon reports no night', () => mm.longRunOf('mx', id) === undefined, 40_000, logs);
  sessions.send(id, '#tools');
  await until('its next turn', () => turnEnds.length === 3, 60_000, logs);
  assert.ok(moves >= 1, 'moved once the night was over');
  assert.equal(turnEnds[2], 'Tools: list_ffbox_files, wake_me', 'the next turn runs on the new code');
  assert.notEqual(hostPid(id), pid, 'in a new host');

  // w11689: a night begun during a turn is known at that turn's end, when the portal may move the worker, not 15 s later.
  let atEnd: string | undefined;
  sessions.events.on('turnEnd', () => (atEnd = mm.longRunOf('mx', id)));
  await until('idle after it', () => s.info.status === 'idle' && mm.longRunOf('mx', id) === undefined);
  state('running');
  sessions.send(id, '#tools');
  await until('the turn the night began in', () => turnEnds.length === 4, 60_000, logs);
  assert.match(atEnd ?? '', /^night 2026-12-05/);
});

test("w6548: a daemon killed before its offset save landed: the next daemon reads the host's lines again from that offset, and its turn end reaches the portal once", { timeout: 180_000 }, async (t) => {
  const { sessions, mm, daemon, kill, hostDir, hostPid, cleanup, logs } = await setup();
  t.after(cleanup);
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, 'hello');
  await until('its turn', () => turnEnds.includes('Echo: hello'), 60_000, logs);
  await until('idle', () => s.info.status === 'idle');
  const pid = hostPid(id);
  await kill(d1);
  // The daemon's offset save runs off its loop after each poll (w6486), so a kill can land before it: here the whole of
  // out.jsonl, its turn end included, was forwarded and none of it saved (Linux CI run 46073307022, the w2625 test).
  const f = hostFiles(hostDir(id));
  fs.writeFileSync(f.offset, offsetText(0));
  fs.rmSync(f.offsetStop, { force: true });
  daemon();
  await until('back online', () => mm.isOnline('mx'), 60_000, logs);
  await until('reported live again', () => s.live, 20_000, logs);
  assert.equal(hostPid(id), pid, 'the same host, taken back');
  // The new daemon has read the host's lines again to their end once it saved that offset.
  const end = fs.statSync(f.out).size;
  await until('read to the end', () => Number(fs.readFileSync(f.offset, 'utf8')) === end, 20_000, logs);
  assert.deepEqual(turnEnds, ['Echo: hello'], 'one turn, one turn end');
  sessions.send(id, 'again');
  await until('its next turn', () => turnEnds.length === 2, 60_000, logs);
  assert.deepEqual(turnEnds, ['Echo: hello', 'Echo: again'], 'a turn after it still ends as it should');
});

test("w7104: a daemon killed between forwarding a turn end and saving daemon.signalled: the next daemon reads that turn end again, and the portal takes it once", { timeout: 180_000 }, async (t) => {
  const { sessions, mm, daemon, kill, hostDir, hostPid, cleanup, logs } = await setup();
  t.after(cleanup);
  const turnEnds: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => turnEnds.push(text));
  const d1 = daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, 'hello');
  await until('its turn', () => turnEnds.includes('Echo: hello'), 60_000, logs);
  await until('idle', () => s.info.status === 'idle');
  const pid = hostPid(id);
  await kill(d1);
  // Linux CI run 46308319233 (the w2625 test): the daemon sends a signal, then saves daemon.signalled. The test killed it
  // the moment the portal had the turn end, between the two. Its daemon.signalled was still at the turn's result signal,
  // and daemon.offset (saved off the loop, w6486) was short of both.
  const f = hostFiles(hostDir(id));
  const out = fs.readFileSync(f.out);
  const turnEndAt = out.indexOf('{"op":"signal","name":"turnEnd"');
  assert.ok(turnEndAt > 0, 'its turn end is in out.jsonl');
  fs.writeFileSync(f.signalled, offsetText(turnEndAt));
  fs.writeFileSync(f.offset, offsetText(0));
  fs.rmSync(f.offsetStop, { force: true });
  daemon();
  await until('back online', () => mm.isOnline('mx'), 60_000, logs);
  await until('reported live again', () => s.live, 20_000, logs);
  assert.equal(hostPid(id), pid, 'the same host, taken back');
  const end = fs.statSync(f.out).size;
  await until('read to the end', () => Number(fs.readFileSync(f.offset, 'utf8')) === end, 20_000, logs);
  assert.deepEqual(turnEnds, ['Echo: hello'], 'one turn, one turn end');
  sessions.send(id, 'again');
  await until('its next turn', () => turnEnds.length === 2, 60_000, logs);
  assert.deepEqual(turnEnds, ['Echo: hello', 'Echo: again'], 'a turn after it still ends as it should');
});

test("w7104: a signal set off inside another signal's emit (an 'ended' a listener causes) goes without that signal's position, so the portal never drops it as a repeat", async () => {
  // PR #1713's review: the position rides on the host while its signal is emitted; a listener that ends the agent there
  // (endNow, 'ended') would have sent its 'ended' with the cap hit's position, and the portal dropped it as a repeat.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w7104-'));
  const sent: { name: SignalName; pos?: SignalPos }[] = [];
  const events = new EventEmitter();
  // The daemon's forwarder (machine/daemon.ts) for these two, then a listener that ends the agent on a cap hit.
  for (const n of ['workerCap', 'ended'] as SignalName[]) events.on(n, (h: unknown) => sent.push({ name: n, pos: takeSignalPos(h, n) }));
  let s!: HostedSession;
  events.on('workerCap', () => void s.endNow('cap'));
  s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
    root, out: () => {}, events, handlers: () => ({}), spec: () => ({ cwd: root }) as never, editorUp: () => undefined, changed: () => {}, log: () => {},
    launch: () => process.pid, procs: { alive: () => false, startedAt: async () => undefined, killTree: async () => {}, sleep: async () => {} },
  } as never);
  try {
    s.send('hi');
    const f = hostFiles(path.join(root, 'sess'));
    fs.appendFileSync(f.out, JSON.stringify({ op: 'signal', name: 'workerCap', arg: { kind: 'memory' } }) + '\n');
    (s as unknown as { poll: () => void }).poll();
    const key = fs.readFileSync(f.key, 'utf8').trim();
    assert.deepEqual(sent.map((x) => x.name), ['workerCap', 'ended']);
    assert.deepEqual(sent[0].pos, { host: key, at: fs.statSync(f.out).size }, 'the cap hit goes with its host start and line end');
    assert.equal(sent[1].pos, undefined, 'the ended it set off goes without one');
    await s.settled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('w6548: LineTail says where each line it hands on ends, in bytes, across reads and a half line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-linetail-'));
  try {
    const file = path.join(dir, 'out.jsonl');
    const ends: [string, number][] = [];
    const tail: LineTail = new LineTail(file, (l) => ends.push([l, tail.lineEnd]));
    fs.appendFileSync(file, 'one\r\nzwei ü\nhal');
    tail.poll();
    fs.appendFileSync(file, 'f\n\nlast\n');
    tail.poll();
    // 'ü' is two bytes; the empty line is skipped but counted.
    assert.deepEqual(ends, [['one', 5], ['zwei ü', 13], ['half', 18], ['last', 24]]);
    assert.equal(tail.position, fs.statSync(file).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w605: LineTail reads whole lines only, any length, from an offset kept across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-linetail-'));
  try {
    const file = path.join(dir, 'out.jsonl');
    const got: string[] = [];
    const t1 = new LineTail(file, (l) => got.push(l));
    t1.poll();
    assert.deepEqual(got, [], 'no file yet');
    const long = 'x'.repeat(3 * 1024 * 1024);
    fs.appendFileSync(file, `one\r\n${long}\ntw`);
    t1.poll();
    assert.deepEqual(got.map((l: string) => l.length), [3, long.length]);
    const at = t1.position;
    fs.appendFileSync(file, 'o\nthree\n');
    // A new reader from the kept position: the half line is read whole, nothing twice.
    const again: string[] = [];
    const t2 = new LineTail(file, (l) => again.push(l), at);
    t2.poll();
    assert.deepEqual(again, ['two', 'three']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w1469: the portal compacts an idle worker through its daemon and host; the compaction comes back marked as one, the last report kept', { timeout: 180_000 }, async (t) => {
  const { sessions, mm, daemon, cleanup, logs } = await setup();
  t.after(cleanup);
  const ends: { text: string; meta?: TurnEndMeta }[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string, meta?: TurnEndMeta) => ends.push({ text, meta }));
  daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  assert.ok(mm.canCompact('mx'), 'its hello offers compact');
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  sessions.send(s.info.id, 'big #ctx 210000');
  await until('the turn', () => ends.length === 1 && s.info.status === 'idle', 60_000, logs);
  assert.equal(s.info.contextTokens, 210_000);
  assert.ok(s.compact, 'a worker on a daemon that offers it can be compacted');
  sessions.compact(s.info.id, 'keep the PR numbers', undefined, { trigger: 'tokens', reason: 'the context passed 200,000 tokens' });
  // lastCompaction is set at the compact boundary, before the result that ends the turn: wait for that turn's end too.
  await until('compacted', () => !!s.info.lastCompaction && s.info.status === 'idle' && ends.length >= 2, 60_000, logs);
  assert.equal(s.info.lastCompaction?.trigger, 'tokens');
  assert.equal(s.info.contextTokens, 18_000);
  assert.deepEqual(ends.at(-1), { text: 'Echo: big #ctx 210000', meta: { compaction: 'tokens' } });
  assert.equal(s.info.lastResult, 'Echo: big #ctx 210000');
  assert.throws(() => sessions.compact(s.info.id, 'x'), /orchestrators/, 'a worker is never compacted on a message');
});

test("w1688: a worker that prints vault secrets, whatever they are called, leaves them masked in its transcript, its tool result and Claude Code's own transcript", { timeout: 180_000 }, async (t) => {
  // fake secrets, made here: one under a *_PASSWORD name, one under a name no rule knows, given as the vault's (secretEnv)
  const fake = () => `fake-${randomBytes(12).toString('base64url')}`;
  const A = fake();
  const B = fake();
  const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-claude-'));
  const { tmp, store, sessions, mm, daemon, said, cleanup, logs } = await setup({
    env: { FAKE_PASSWORD: A, FAKE_STEAM_LOGIN: B },
    secretEnv: ['FAKE_PASSWORD', 'FAKE_STEAM_LOGIN'],
    daemonEnv: { CLAUDE_CONFIG_DIR: claudeDir, FF_CLI_SCRUB: 'on' },
  });
  t.after(async () => {
    await cleanup();
    fs.rmSync(claudeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const forms = (v: string) => [v, encodeURIComponent(v), Buffer.from(v).toString('base64').replace(/=+$/, '')];
  const leaks = (text: string) => [A, B].flatMap(forms).filter((f) => text.includes(f)).length;
  const filesIn = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []);
  // Windows lets nobody else open the lock a running daemon holds; it has no text of a worker's in it.
  const held = (f: string) => process.platform === 'win32' && path.basename(path.dirname(f)) === 'daemon-lock';
  const readAll = (dir: string) => filesIn(dir).filter((f) => !held(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');

  daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  const id = s.info.id;
  sessions.send(id, '#printenv FAKE_PASSWORD FAKE_STEAM_LOGIN');
  await until('answered', () => said(id, 'assistant').some((x) => x.startsWith('It printed')), 60_000, logs);

  // the portal's transcript, as agent_transcript and search_transcripts read it: the tool result and the reply, masked
  const events = store.readTranscript(id);
  const result = events.find((e) => e.kind === 'tool_result');
  assert.ok(result && result.kind === 'tool_result', 'the Bash call came back');
  assert.equal(leaks(JSON.stringify(events)), 0, 'no form of either value in the transcript');
  assert.equal(result.text.split('\n').length, 2);
  for (const line of result.text.split('\n')) {
    assert.match(line, /^FAKE_(?:PASSWORD|STEAM_LOGIN)=\[redacted vault secret ….{4}\] url=\[redacted vault secret ….{4}\] b64=\[redacted vault secret, base64 ….{4}\]=*$/, 'each form masked, by name and by the spec alone');
  }
  // on disk: the portal's data and the daemon's hosts, every file
  store.flush();
  await store.saved();
  assert.equal(leaks(readAll(tmp)), 0, "nothing of the portal's or the daemon's on disk holds them");
  // Claude Code's own transcript (written by the fake agent as the CLI does): masked in place by the daemon's scrubber
  await until('the CLI transcript masked', () => filesIn(claudeDir).length > 0 && leaks(readAll(claudeDir)) === 0, 30_000, () => `${logs()}\nleaks: ${leaks(readAll(claudeDir))}`);
  const cli = readAll(claudeDir);
  assert.match(cli, /\[redacted\*+\]/, 'the same-length mask');
  for (const line of cli.split('\n').filter((l) => l.trim())) JSON.parse(line);
  await until('the daemon logged it', () => /masked \d+ secret value\(s\) in place/.test(logs()), 10_000, logs);
});

test('w4067: a brief sent to a worker mid-turn, whose Claude Code then crashes, is sent again through its daemon and host and answered', { timeout: 180_000 }, async (t) => {
  const { sessions, mm, daemon, cleanup, logs, said } = await setup();
  t.after(cleanup);
  const ends: string[] = [];
  sessions.events.on('turnEnd', (_s: SessionHandle, text: string) => ends.push(text));
  daemon();
  await until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined, 60_000, logs);
  const s = mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' });
  // w4048: the worker is mid-turn on w4036 when the dispatcher sends the next brief; then its Claude Code exits 0xC0000409.
  sessions.send(s.info.id, '#crashlater 1500 the w4036 work');
  await until('mid-turn', () => s.info.status === 'running', 60_000, logs);
  sessions.send(s.info.id, 'w4048: the brief', 'orchestrator');
  await until('the brief answered', () => ends.some((e) => /w4048: the brief/.test(e)) && s.info.status === 'idle', 60_000, logs);
  const users = said(s.info.id, 'user');
  assert.equal(users.filter((u) => /w4048: the brief/.test(u) && /sent again \(w4067\)/.test(u)).length, 1, users.join('\n---\n'));
});
