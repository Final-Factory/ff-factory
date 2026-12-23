import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, tool, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { NO_READ_UP, READ_BACK, noReadUpTargets } from '../machine/lowIntegrity.ts';
import { DAEMON_NODE_FOLDER, daemonNodeExe } from './agentNode.ts';
import { AGY_BUNDLE_ENV, agyQuery, relayNode, relayScript } from './agyQuery.ts';
import { FENCE_READ_ALLOW, fenceRootReadBack } from './daemonReads.ts';
import { tmpDir } from './testTmp.ts';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fakeAcpAgent.mjs');
const BUNDLE = JSON.stringify({
  v: 1,
  files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"t":"x"}').toString('base64') },
});

function inputQueue() {
  const items: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    push(text: string) {
      items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', uuid: `u-${text}` } as SDKUserMessage);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (ended) return;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
    },
  };
}

function makeMachineServer() {
  return createSdkMcpServer({
    name: 'machine',
    version: '1.0.0',
    tools: [
      tool('portal_logs', 'Read portal logs', { source: z.string().optional() }, async () => ({ content: [{ type: 'text', text: 'ok' }] })),
      tool('read_work', 'Read work ledger', { id: z.string().optional() }, async () => ({ content: [{ type: 'text', text: 'w9161' }] })),
    ],
  });
}

test('w9161: relayNode picks the Low-readable agent node on Windows and falls back to execPath elsewhere', () => {
  const root = 'V:\\ffw';
  const daemonNode = daemonNodeExe(root);
  const agentNode = path.win32.join(root, 'tools', 'node', 'node.exe');
  const exists = (p: string) => p.toLowerCase() === agentNode.toLowerCase();

  assert.equal(relayNode({ FF_WORKER_ROOT: root }, 'win32', exists, daemonNode), agentNode);
  assert.equal(relayNode({ FF_WORKER_ROOT: root }, 'win32', () => false, daemonNode), daemonNode);
  assert.equal(relayNode({}, 'win32', exists, daemonNode), daemonNode);
  assert.equal(relayNode({ FF_WORKER_ROOT: '/home/u/ffw' }, 'linux', () => true, '/home/u/ffw/daemon/node/bin/node'), '/home/u/ffw/daemon/node/bin/node');
  assert.equal(relayNode({ FF_WORKER_ROOT: '/Users/u/ffw' }, 'darwin', () => true, '/Users/u/ffw/daemon/node/bin/node'), '/Users/u/ffw/daemon/node/bin/node');
});

test('w9161: agyMcpRelay node and script stay readable to Low-integrity agy on split (LothDesktop) and colocated (BEAST) Windows layouts', () => {
  for (const [R, app] of [
    ['V:\\ffw', 'D:\\work\\ffw\\daemon'],
    ['F:\\ffw', 'F:\\ffw\\daemon'],
  ]) {
    const daemonNode = path.win32.join(R, 'daemon', DAEMON_NODE_FOLDER, 'node.exe');
    const agentNode = path.win32.join(R, 'tools', 'node', 'node.exe');
    const relayMjs = path.win32.join(app, 'app', 'server', 'agyMcpRelay.mjs');
    const there = new Set([
      app,
      path.win32.join(app, 'app'),
      path.win32.join(app, DAEMON_NODE_FOLDER),
      path.win32.join(R, 'daemon'),
      path.win32.join(R, 'daemon', DAEMON_NODE_FOLDER),
      path.win32.join(R, 'secrets'),
    ]);
    const targets = noReadUpTargets({
      root: R,
      appDir: app,
      allowBack: FENCE_READ_ALLOW,
      extraBack: fenceRootReadBack(R, path.win32.join),
      stat: (x) => (there.has(x) ? 'dir' : undefined),
      path: path.win32,
    });
    const labelOf = (p: string) =>
      targets
        .filter((x) => p.toLowerCase() === x.path.toLowerCase() || p.toLowerCase().startsWith(`${x.path.toLowerCase()}\\`))
        .sort((a, b) => b.path.length - a.path.length)[0]?.sddl;

    const picked = relayNode({ FF_WORKER_ROOT: R }, 'win32', (p) => p.toLowerCase() === agentNode.toLowerCase(), daemonNode);
    assert.equal(picked, agentNode, `${R}: agyMcpRelay must use tools\\node\\node.exe, not daemon node`);
    assert.notEqual(labelOf(picked), NO_READ_UP.dir, `${R}: ${picked} must be readable by Low-integrity agy`);
    assert.equal(labelOf(relayMjs), READ_BACK.dir, `${R}: ${relayMjs} must inherit READ_BACK from appDir\\app`);
    if (app !== path.win32.join(R, 'daemon')) {
      assert.equal(labelOf(daemonNode), NO_READ_UP.dir, `${R}: split-layout daemon node is NO_READ_UP (root cause of w9161)`);
    }
  }
});

test('w9161: agyQuery passes relayNode to bridgeMcp and exposes mcp__machine__* tools over agyMcpRelay', async () => {
  const dir = tmpDir('w9161-relay-');
  const logFile = path.join(dir, 'acp.jsonl');
  const input = inputQueue();
  const q = agyQuery({
    tmpDir: dir,
    relayNode: process.execPath,
    spawn: (_c, args, o) => spawn(process.execPath, [FAKE, ...args], { cwd: o.cwd, env: { ...o.env, FAKE_ACP_LOG: logFile }, stdio: 'pipe' }),
  })({
    prompt: input,
    options: {
      cwd: dir,
      env: { [AGY_BUNDLE_ENV]: BUNDLE, TMPDIR: dir, TEMP: dir, PATH: process.env.PATH ?? '' },
      mcpServers: { machine: makeMachineServer() },
    } as Options,
  });

  const seen: SDKMessage[] = [];
  input.push('mcp');
  for await (const m of q) {
    seen.push(m);
    if (m.type === 'result') input.end();
  }
  const result = seen.find((m) => m.type === 'result') as { result?: string } | undefined;
  assert.equal(result?.result, 'machine: portal_logs,read_work');

  const log = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { method: string; params?: { mcpServers?: { name: string; command: string; args: string[] }[] } });
  const newReq = log.find((e) => e.method === 'session/new');
  assert.equal(newReq?.params?.mcpServers?.[0]?.name, 'machine');
  assert.equal(newReq?.params?.mcpServers?.[0]?.command, process.execPath);
  assert.equal(newReq?.params?.mcpServers?.[0]?.args?.[0], relayScript());
});

test(
  'w9161 (Windows): a real Low-integrity agy session receives mcp__machine__* tools via relayNode (<root>\\tools\\node\\node.exe)',
  { skip: process.platform !== 'win32' ? 'Windows only' : false },
  async () => {
    const dir = tmpDir('w9161-winlow-');
    const root = path.join(dir, 'root');
    const lowDir = path.join(root, 'tools', 'low');
    const agentNodeDir = path.join(root, 'tools', 'node');
    fs.mkdirSync(lowDir, { recursive: true });
    fs.mkdirSync(agentNodeDir, { recursive: true });

    const lowAgyNode = path.join(lowDir, 'agy-low-test.exe');
    const agentNode = path.join(agentNodeDir, 'node.exe');
    fs.copyFileSync(process.execPath, lowAgyNode);
    fs.copyFileSync(process.execPath, agentNode);

    const setLow = spawnSync('icacls', [lowAgyNode, '/setintegritylevel', 'low'], { encoding: 'utf8', windowsHide: true });
    assert.equal(setLow.status, 0, setLow.stdout + setLow.stderr);

    // Confirm the fake Low agy binary actually executes at Low integrity (S-1-16-4096).
    const whoExe = path.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', 'whoami.exe');
    const who = spawnSync(lowAgyNode, ['-e', `process.stdout.write(require('child_process').execFileSync(${JSON.stringify(whoExe)}, ['/groups']).toString())`], { encoding: 'utf8', windowsHide: true });
    assert.match(who.stdout ?? '', /S-1-16-4096\b/, `expected Low integrity (S-1-16-4096): ${who.stdout} ${who.stderr}`);

    const logFile = path.join(dir, 'acp.jsonl');
    const input = inputQueue();
    const q = agyQuery({
      tmpDir: dir,
      spawn: (_c, args, o) => spawn(lowAgyNode, [FAKE, ...args], { cwd: o.cwd, env: { ...o.env, FAKE_ACP_LOG: logFile }, stdio: 'pipe', windowsHide: true }),
    })({
      prompt: input,
      options: {
        cwd: dir,
        env: { [AGY_BUNDLE_ENV]: BUNDLE, FF_WORKER_ROOT: root, TMPDIR: dir, TEMP: dir, PATH: process.env.PATH ?? '' },
        mcpServers: { machine: makeMachineServer() },
      } as Options,
    });

    const seen: SDKMessage[] = [];
    input.push('mcp');
    for await (const m of q) {
      seen.push(m);
      if (m.type === 'result') input.end();
    }
    const result = seen.find((m) => m.type === 'result') as { result?: string } | undefined;
    assert.equal(result?.result, 'machine: portal_logs,read_work');

    const log = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params?: { mcpServers?: { name: string; command: string; args: string[] }[] } });
    const newReq = log.find((e) => e.method === 'session/new');
    assert.equal(newReq?.params?.mcpServers?.[0]?.command, agentNode, 'Low-integrity agy session must use <root>\\tools\\node\\node.exe for agyMcpRelay');
    assert.equal(newReq?.params?.mcpServers?.[0]?.args?.[0], relayScript());
  },
);
