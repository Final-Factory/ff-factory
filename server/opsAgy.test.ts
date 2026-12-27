import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { agyQuery, isOpsSpawner, markOpsSpawner, opsCallProblem, toolInputOf } from './agyQuery.ts';
import { AGY_HOSTS, AGY_TOKEN_FILE, allowedRequest, opsAgyTool, runCertificates, startOpsAgyProxy, swapSignIn, trimTools } from './opsAgyProxy.ts';
import { checkOpsShell, opsAgyHeader, opsAgyReady, opsBrief, opsGuard, opsMcpRelay, OPS_PATHS, opsSpawner } from './opsWorker.ts';
import { PINNED_AGY } from './uvGhPin.ts';
import { tmpDir } from './testTmp.ts';

/** w11734: the operations worker on the Antigravity CLI, inside the fff-ops sandbox (docs/ops-worker.md). */

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fakeAcpAgent.mjs');
const REAL_ACCESS = 'ya29.real-access';
const REAL_REFRESH = '1//real-refresh';
const signIn = { token: { access_token: REAL_ACCESS, refresh_token: REAL_REFRESH, token_type: 'Bearer', expiry: '2030-01-01T00:00:00Z', later_field: 'a-new-secret' }, auth_method: 'consumer' };
const bundleOf = (json: unknown) => JSON.stringify({ v: 1, files: { [AGY_TOKEN_FILE]: Buffer.from(JSON.stringify(json)).toString('base64') } });
const BUNDLE = bundleOf(signIn);

/** A fake fff-ops.socket whose unit is the fake `agy acp`; `header` is what the portal sent. */
async function fakeUnit(t: { after(fn: () => void): void }, answer = 'OK\n') {
  const dir = tmpDir('opsagy-');
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\ffsb-opsagy-${process.pid}-${Math.random().toString(36).slice(2)}` : path.join(dir, 's.sock');
  const headers: string[] = [];
  const exits: Promise<void>[] = [];
  const server = net.createServer({ allowHalfOpen: true }, (c) => {
    c.on('error', () => {});
    let buf = Buffer.alloc(0);
    const first = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      c.off('data', first);
      headers.push(buf.subarray(0, nl).toString());
      c.write(answer);
      if (!answer.startsWith('OK')) return void c.end();
      const p = spawn(process.execPath, [FAKE, 'acp', '--gemini-dir', path.join(dir, '.gemini')], { stdio: 'pipe' });
      exits.push(new Promise((r) => p.on('exit', () => r())));
      p.stdin.on('error', () => {});
      p.stdin.write(buf.subarray(nl + 1));
      c.pipe(p.stdin);
      p.stdout.pipe(c);
    };
    c.on('data', first);
  });
  await new Promise<void>((r) => server.listen({ path: sock }, () => r()));
  t.after(() => void server.close());
  return { sock, headers, exits };
}

/** One turn of the operations worker on agy, through the real spawner, with the real guard. */
async function turn(sock: string, text: string, o: { spawner?: unknown; proxies?: { closed: boolean }[] } = {}) {
  const asked: { name: string; input: Record<string, unknown>; denied?: string }[] = [];
  const guard = opsGuard();
  let end!: () => void;
  const ended = new Promise<void>((r) => (end = r));
  const spawned: string[] = [];
  const proxies = o.proxies ?? [];
  const spawner =
    o.spawner ??
    opsSpawner(sock, '1', undefined, { waitMs: 2_000, retryMs: 50 }, async (b, d) => {
      const p = await startOpsAgyProxy(b, d);
      const seen = { closed: false };
      proxies.push(seen);
      return { ...p, close: () => ((seen.closed = true), p.close()) };
    });
  const q = agyQuery({
    spawn: ((cmd: string) => {
      spawned.push(cmd);
      throw new Error('agy was started outside the sandbox');
    }) as never,
  })({
    prompt: (async function* () {
      yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' } as unknown as SDKUserMessage;
      await ended;
    })(),
    options: {
      cwd: OPS_PATHS.scratch,
      env: { FF_AGY_BUNDLE: BUNDLE },
      allowedTools: ['Bash', 'Read', 'Write', 'Edit'],
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (i: Parameters<typeof guard>[0], id: string | undefined, c: Parameters<typeof guard>[2]) => {
                const r = await guard(i, id, c);
                const h = i as { tool_name: string; tool_input: Record<string, unknown> };
                const d = (r as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
                asked.push({ name: h.tool_name, input: h.tool_input, ...(d?.permissionDecision === 'deny' ? { denied: d.permissionDecisionReason } : {}) });
                return r;
              },
            ],
          },
        ],
      },
      spawnClaudeCodeProcess: spawner,
    } as unknown as Options,
  });
  const seen: SDKMessage[] = [];
  let error: string | undefined;
  try {
    for await (const m of q) {
      seen.push(m);
      if (m.type === 'result') end();
    }
  } catch (e) {
    error = (e as Error).message;
  }
  end();
  return { seen, asked, error, spawned, proxies, text: JSON.stringify(seen) };
}

test('w11734: an ops turn on agy runs through fff-ops.socket, never beside it, and the header holds no sign-in', async (t) => {
  const u = await fakeUnit(t);
  const r = await turn(u.sock, 'hello');
  assert.equal(r.error, undefined);
  assert.match(r.text, /Hi there/);
  assert.deepEqual(r.spawned, [], 'nothing was started as the portal');
  assert.equal(u.headers.length, 1);
  const h = JSON.parse(u.headers[0]) as Record<string, string>;
  assert.deepEqual([h.runtime, h.agyVersion], ['agy', PINNED_AGY.version]);
  assert.match(h.proxy, /^http:\/\/ops:[0-9a-f]{48}@127\.0\.0\.1:\d+$/);
  assert.match(h.ca, /^-----BEGIN CERTIFICATE-----/);
  for (const secret of [REAL_ACCESS, REAL_REFRESH, 'a-new-secret', BUNDLE]) assert.ok(!u.headers[0].includes(secret), 'no part of the sign-in crosses');
  await u.exits[0];
  for (let i = 0; i < 100 && !r.proxies[0].closed; i++) await new Promise((s) => setTimeout(s, 20));
  assert.equal(r.proxies[0].closed, true, 'the proxy ends with the run');
});

test('w11734: fail closed: no agy starter, a refused launcher or no socket never start agy anywhere', async (t) => {
  const spawner = markOpsSpawner(() => undefined as never);
  assert.equal(isOpsSpawner(spawner), true);
  const bare = await turn('/nonexistent', 'hello', { spawner });
  assert.match(bare.error ?? '', /agyQuery refuses to run ops-worker/);
  assert.deepEqual(bare.spawned, []);
  const old = await fakeUnit(t, "ERR the worker's Claude Code is 1 but the portal's Agent SDK is unknown\n");
  const refused = await turn(old.sock, 'hello');
  assert.ok(refused.error, 'a launcher from before w11734 refuses the header');
  assert.deepEqual(refused.spawned, []);
  const none = await turn(process.platform === 'win32' ? '\\\\.\\pipe\\ffsb-opsagy-none' : '/nonexistent/claude.sock', 'hello');
  assert.ok(none.error);
  assert.deepEqual(none.spawned, []);
});

test('w11734: the same guard judges agy: a denied command, fffctl form and write are refused, an allowed one runs', async (t) => {
  const u = await fakeUnit(t);
  const run = async (raw: unknown) => {
    const r = await turn(u.sock, `shell ${JSON.stringify(raw)}`);
    assert.equal(r.asked.length > 0, true, 'the guard was asked');
    return { ran: r.text.includes('ran it'), denied: r.asked.some((a) => a.denied) };
  };
  assert.deepEqual(await run({ CommandLine: 'uptime', WaitMsBeforeAsync: 10000 }), { ran: true, denied: false });
  for (const CommandLine of ['git status', 'env', 'fffctl vault put x', 'agy --print hi', 'agentapi x', 'cat /srv/fff-ops/home/.gemini/antigravity-cli/antigravity-oauth-token']) {
    assert.ok(checkOpsShell(CommandLine, { platform: 'linux', home: OPS_PATHS.home, cwd: OPS_PATHS.scratch, fsx: { realpath: () => undefined } }), `${CommandLine}: refused on Claude`);
    assert.deepEqual(await run({ CommandLine, WaitMsBeforeAsync: 10000 }), { ran: false, denied: true }, CommandLine);
  }
});

test('w11734: a tool that never asked, or one the worker does not have, ends the process', async (t) => {
  const u = await fakeUnit(t);
  const ran = await turn(u.sock, `unasked ${JSON.stringify({ toolCallId: 'x', name: 'run_command', kind: 'execute', title: 'uptime', status: 'completed', rawInput: { CommandLine: 'uptime' } })}`);
  assert.match(ran.error ?? '', /FF Factory ended the operations worker's agy: .*without asking first/);
  const web = await turn(u.sock, `unasked ${JSON.stringify({ toolCallId: 'x', name: 'search_web', kind: 'search', title: 'x', status: 'pending', rawInput: {} })}`);
  assert.match(web.error ?? '', /ended the operations worker's agy: it called search_web/);

  const none = new Set<string>();
  assert.equal(opsCallProblem({ sessionUpdate: 'tool_call', name: 'manage_task', rawInput: { Action: 'status' } }, none), undefined);
  assert.match(opsCallProblem({ sessionUpdate: 'tool_call', name: 'manage_task', rawInput: { Action: 'send_input' } }, none) ?? '', /typed into/);
  assert.equal(opsCallProblem({ toolCallId: 'a', name: 'read_file', kind: 'read', status: 'completed' }, new Set(['a'])), undefined);
  assert.match(opsCallProblem({ sessionUpdate: 'tool_call', kind: 'other', title: 'new thing' }, none) ?? '', /it called new thing/);
});

test("w11734: agy's file tools reach the guards under the names they read", () => {
  assert.equal(toolInputOf({ kind: 'read', name: 'read_file', rawInput: { Path: '/etc/x' } }).file_path, '/etc/x');
  const w = toolInputOf({ kind: 'edit', name: 'write_file', rawInput: { Path: '/a', Content: 'c' } });
  assert.deepEqual([w.file_path, w.content], ['/a', 'c']);
});

test('w11734: the sign-in given to the sandbox is placeholders; one it cannot read is refused', () => {
  const s = swapSignIn(BUNDLE);
  const f = JSON.parse(s.file) as typeof signIn;
  assert.equal(f.token.token_type, 'Bearer');
  assert.equal(f.token.later_field, '', 'a field it does not know is emptied');
  assert.equal(s.access.get(f.token.access_token), REAL_ACCESS);
  assert.equal(s.refresh.get(f.token.refresh_token), REAL_REFRESH);
  assert.ok(![REAL_ACCESS, REAL_REFRESH, 'a-new-secret'].some((x) => s.file.includes(x)));
  for (const bad of ['no json', '{}', JSON.stringify({ files: { [AGY_TOKEN_FILE]: 'e30=' } }), bundleOf([])]) assert.throws(() => swapSignIn(bad), (e: Error) => /sign-in/.test(e.message) && !e.message.includes(bad));
});

test('w11734: the model is offered only the tools that ask; a request it cannot read is refused', () => {
  const fn = (name: string) => ({ name, parameters: { type: 'OBJECT', properties: name === 'manage_task' ? { Action: { enum: ['list', 'send_input'] }, Input: {} } : {} } });
  const body = { model: 'm', request: { tools: [{ functionDeclarations: ['run_command', 'search_web', 'manage_task', 'mcp_portal_ops_github', 'schedule'].map(fn) }, { googleSearch: {} }] } };
  const out = JSON.parse(trimTools(Buffer.from(JSON.stringify(body))).toString()) as { request: { tools: { functionDeclarations: { name: string; parameters: { properties: Record<string, { enum?: string[] }> } }[] }[] } };
  assert.equal(out.request.tools.length, 1);
  const decl = out.request.tools[0].functionDeclarations;
  assert.deepEqual(decl.map((d) => d.name), ['run_command', 'manage_task', 'mcp_portal_ops_github']);
  assert.deepEqual(decl[1].parameters.properties, { Action: { enum: ['list'] } });
  for (const bad of ['x', '[]', '{"request":1}', '{"request":{"tools":{}}}', '{"request":{"tools":[1]}}']) assert.throws(() => trimTools(Buffer.from(bad)));
  assert.equal(opsAgyTool('generate_image'), false);
});

test('w11734: the proxy reaches only what agy needs', () => {
  assert.ok(allowedRequest('api', 'POST', '/v1internal:streamGenerateContent?alt=sse'));
  assert.ok(allowedRequest('token', 'POST', '/token'));
  for (const [k, m, p] of [['api', 'POST', '/v1/files'], ['api', 'DELETE', '/v1internal:x'], ['api', 'GET', '/v1internal/../v1/x'], ['api', 'GET', '/v1internal/%2e%2e/x'], ['token', 'GET', '/token'], ['userinfo', 'GET', '/drive/v3/files']] as const) assert.equal(allowedRequest(k, m, p), false, `${m} ${p}`);
});

test('w11734: the proxy swaps the placeholder for the real token on the way out, and wants its key', async (t) => {
  const up = runCertificates(Object.keys(AGY_HOSTS));
  const got: { url?: string; auth?: string; body: string }[] = [];
  const google = https.createServer({ key: up.key, cert: up.cert }, (q, r) => {
    let body = '';
    q.on('data', (d) => (body += d));
    q.on('end', () => {
      got.push({ url: q.url, auth: q.headers.authorization, body });
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(JSON.stringify(q.url === '/token' ? { access_token: 'ya29.fresh', expires_in: 3600 } : { ok: true }));
    });
  });
  await new Promise<void>((r) => google.listen(0, '127.0.0.1', r));
  const logs: string[] = [];
  const p = await startOpsAgyProxy(BUNDLE, { upstream: () => ({ host: '127.0.0.1', port: (google.address() as net.AddressInfo).port, ca: up.ca }), log: (l) => logs.push(l) });
  t.after(() => {
    p.close();
    google.close();
  });
  const at = new URL(p.url);
  const connect = (host: string, auth = `Basic ${Buffer.from(`${at.username}:${at.password}`).toString('base64')}`) =>
    new Promise<{ status: number; socket: net.Socket }>((resolve, reject) => {
      const q = http.request({ host: at.hostname, port: at.port, method: 'CONNECT', path: `${host}:443`, headers: { 'proxy-authorization': auth } });
      q.on('connect', (r, socket) => resolve({ status: r.statusCode!, socket }));
      q.on('response', (r) => resolve({ status: r.statusCode!, socket: r.socket }));
      q.on('error', reject);
      q.end();
    });
  const send = async (host: string, method: string, url: string, headers: Record<string, string>, body = '') => {
    const { status, socket } = await connect(host);
    assert.equal(status, 200);
    const tl = tls.connect({ socket, servername: host, ca: p.ca });
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const q = https.request({ host, path: url, method, headers, createConnection: () => tl }, (r) => {
        let b = '';
        r.on('data', (d) => (b += d));
        r.on('end', () => resolve({ status: r.statusCode!, body: b }));
      });
      q.on('error', reject);
      q.end(body);
    });
  };
  const file = JSON.parse(p.tokenFile) as typeof signIn;
  const api = 'cloudcode-pa.googleapis.com';
  assert.equal((await send(api, 'POST', '/v1internal:loadCodeAssist', { authorization: `Bearer ${file.token.access_token}` }, '{}')).status, 200);
  assert.equal(got[0].auth, `Bearer ${REAL_ACCESS}`);
  const fresh = await send('oauth2.googleapis.com', 'POST', '/token', { 'content-type': 'application/x-www-form-urlencoded' }, `grant_type=refresh_token&refresh_token=${encodeURIComponent(file.token.refresh_token)}`);
  assert.ok(got[1].body.includes(encodeURIComponent(REAL_REFRESH)));
  assert.ok(!fresh.body.includes('ya29.fresh'), 'the new token stays in the portal too');
  const next = (JSON.parse(fresh.body) as { access_token: string }).access_token;
  await send(api, 'POST', '/v1internal:loadCodeAssist', { authorization: `Bearer ${next}` }, '{}');
  assert.equal(got[2].auth, 'Bearer ya29.fresh');
  const n = got.length;
  assert.ok((await send(api, 'POST', '/v1internal:streamGenerateContent', { authorization: `Bearer ${next}` }, 'not json')).status >= 400);
  assert.ok((await send(api, 'POST', '/v1/other', { authorization: `Bearer ${next}` }, '{}')).status >= 400);
  assert.equal(got.length, n, 'neither reached Google');
  assert.notEqual((await connect(api, 'Basic b3BzOng=')).status, 200, 'another key');
  assert.notEqual((await connect('example.com')).status, 200, 'another host');
  assert.ok(![REAL_ACCESS, REAL_REFRESH, 'ya29.fresh', at.password].some((s) => logs.join('\n').includes(s)), 'nothing secret in the log');
});

test('w11734: agy counts as installed for the sandbox only at the version this portal pins', () => {
  const f = path.join(tmpDir('opsagyv-'), 'agy.version');
  assert.equal(opsAgyReady(f), false);
  fs.writeFileSync(f, '1.0.0\n');
  assert.equal(opsAgyReady(f), false);
  fs.writeFileSync(f, `${PINNED_AGY.version}\n`);
  assert.equal(opsAgyReady(f), true);
  assert.match(opsBrief('Ben', true), /run_command/);
  assert.ok(!opsBrief('Ben').includes('WaitMsBeforeAsync'));
  assert.equal((JSON.parse(opsAgyHeader({ url: 'u', ca: 'c', tokenFile: 't' })) as { sdkVersion?: string }).sdkVersion, undefined);
});

const py = process.platform === 'win32' ? undefined : ['/usr/bin/python3'].find((f) => fs.existsSync(f));
test("w11734: the sandbox's MCP relay joins stdin and stdout to the portal's port after its key", { skip: !py && 'no /usr/bin/python3 here (the worker lives in the Linux VM)' }, async () => {
  const relay = fileURLToPath(new URL('../deploy/vm/guest/fff-ops-mcp-relay', import.meta.url));
  let got = '';
  const s = net.createServer((c) => c.on('data', (d) => ((got += d), got.endsWith('ask\n') && c.end('answer\n'))));
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  assert.deepEqual(opsMcpRelay(port), { command: '/usr/bin/python3', args: ['-I', '-S', '/usr/local/lib/fff/fff-ops-mcp-relay', String(port)] });
  const p = spawn(py!, ['-I', '-S', relay, String(port)], { env: { FF_MCP_RELAY_KEY: 'k1' }, stdio: 'pipe' });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stdin.write('ask\n');
  assert.equal(await new Promise((r) => p.on('exit', r)), 0);
  assert.deepEqual([got, out], ['k1\nask\n', 'answer\n']);
  s.close();
  assert.notEqual(spawnSync(py!, ['-I', '-S', relay, String(port)], { env: {} }).status, 0, 'no key, no relay');
});
