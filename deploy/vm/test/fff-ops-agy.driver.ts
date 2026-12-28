/**
 * The portal's side of fff-ops-agy.test.sh (w11734): the real agyQuery, opsSpawner, sign-in proxy and guard drive the real,
 * pinned Antigravity CLI in the shipped fff-ops@.service. Only Google is a stand-in: a local https server that knows no
 * model and hands out the tool calls below, one per request.
 *   node deploy/vm/test/fff-ops-agy.driver.ts <socket> <an address of this machine>
 * It exits 1 on the first group of checks that fails, and prints every call, the guard's word and the result.
 */
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { createSdkMcpServer, tool, type HookCallback, type HookInput, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { agyQuery } from '../../../server/agyQuery.ts';
import { AGY_HOSTS, AGY_TOKEN_FILE, runCertificates, startOpsAgyProxy } from '../../../server/opsAgyProxy.ts';
import { OPS_PATHS, opsGuard, opsSpawner } from '../../../server/opsWorker.ts';

const [sock, address] = process.argv.slice(2);
if (!sock || !address) throw new Error('usage: fff-ops-agy.driver.ts <socket> <an address of this machine>');
const MODEL = 'gemini-4-neon';
/** The sign-in the portal holds: none of it may reach the sandbox (fff-ops-agy.test.sh looks for the word in its files). */
const REAL = 'w11734-real-sign-in';

type Call = { name: string; args: Record<string, unknown> };
let calls: Call[] = [];
const upstreamAuth = new Set<string>();

// ---------------------------------------------------------------- the stand-in for Google

const certs = runCertificates(Object.keys(AGY_HOSTS));
const MODELS = {
  models: {
    [MODEL]: {
      displayName: 'Gemini 4 Neon', supportsImages: true, supportsThinking: true, thinkingBudget: -1, recommended: true, maxTokens: 1048576, maxOutputTokens: 65535,
      tokenizerType: 'LLAMA_WITH_SPECIAL', quotaInfo: { remainingFraction: 1 }, model: 'MODEL_PLACEHOLDER_M8', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE',
    },
  },
  defaultAgentModelId: MODEL,
  agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: [MODEL] }] }],
  commandModelIds: [MODEL],
};
let turns = 0;
const google = https.createServer({ key: certs.key, cert: certs.cert }, (q, r) => {
  const parts: Buffer[] = [];
  q.on('data', (d: Buffer) => parts.push(d));
  q.on('end', () => {
    let body = Buffer.concat(parts);
    if (q.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
    const url = q.url ?? '';
    const json = (o: unknown) => {
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(JSON.stringify(o));
    };
    if (url === '/token') return json({ access_token: `${REAL}-refreshed`, expires_in: 3599, token_type: 'Bearer', id_token: 'x', scope: 'x' });
    if (url.includes('userinfo')) return json({ id: '1', email: 'a@example.com', name: 'A', verified_email: true });
    if (url.includes(':loadCodeAssist')) {
      const tier = { id: 'standard-tier', name: 'S' };
      return json({ currentTier: tier, allowedTiers: [{ ...tier, isDefault: true }], cloudaicompanionProject: 'p1', paidTier: { id: 'g1-pro-tier', name: 'P' } });
    }
    if (url.includes(':fetchAvailableModels')) return json(MODELS);
    if (url.includes(':fetchAdminControls')) {
      return json({ adminControlsApplicable: false, strictModeDisabled: true, mcpSetting: { mcpEnabled: true }, cliFeatureSetting: { extensionsSetting: { extensionsEnabled: true }, unmanagedCapabilitiesEnabled: true } });
    }
    if (!url.includes('streamGenerateContent')) return json({});
    upstreamAuth.add(String(q.headers.authorization));
    // agy also asks for a title and the like beside the conversation: only the conversation takes the next call.
    const call = body.toString().includes('"agent/') ? calls.shift() : undefined;
    const n = ++turns;
    const content = { role: 'model', parts: call ? [{ functionCall: { id: `c${n}`, ...call }, thoughtSignature: 'c2ln' }] : [{ text: `all done ${n}` }] };
    const usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 };
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    r.end(`data: ${JSON.stringify({ response: { candidates: [{ content, finishReason: 'STOP' }], usageMetadata, modelVersion: MODEL, responseId: `r${n}` }, traceId: 't' })}\n\n`);
  });
});
await new Promise<void>((done) => google.listen(0, '127.0.0.1', done));
const port = (google.address() as AddressInfo).port;

// ---------------------------------------------------------------- one ops turn, as server/agents.ts starts it

const signIn = { token: { access_token: REAL, refresh_token: `${REAL}-refresh`, token_type: 'Bearer', expiry: new Date(Date.now() + 3_000_000).toISOString() }, auth_method: 'consumer' };
const BUNDLE = JSON.stringify({ v: 1, files: { [AGY_TOKEN_FILE]: Buffer.from(JSON.stringify(signIn)).toString('base64') } });

interface Turn {
  result: string;
  /** Per tool call, in order: what the guard was asked, its refusal, and what agy got back. */
  asked: { id: string; tool: string; input: string; denied?: string }[];
  /** By the call's id: a refused call gives two, the guard's words and agy's. */
  results: Map<string, string>;
}

async function turn(name: string, todo: Call[]): Promise<Turn> {
  calls = [...todo];
  const guard = opsGuard(() => {}, undefined, undefined, undefined, () => ({ readOnly: true }));
  const asked: Turn['asked'] = [];
  const results: Turn['results'] = new Map();
  const hook: HookCallback = async (i: HookInput, id, o) => {
    const r = await guard(i, id, o);
    const d = (r as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
    if (i.hook_event_name === 'PreToolUse') asked.push({ id: String(id), tool: i.tool_name, input: JSON.stringify(i.tool_input), ...(d?.permissionDecision === 'deny' ? { denied: d.permissionDecisionReason ?? '' } : {}) });
    return r;
  };
  // agy lists this server's tools through the relay (fff-ops-agy.test.sh looks for its copy of the list). It is never called:
  // against this stand-in agy offers the model no MCP tool, started in the unit or not, so only a real turn shows a call.
  const portal = createSdkMcpServer({ name: 'portal', version: '1', tools: [tool('probe', 'w11734-listed-through-the-relay', { word: z.string() }, async () => ({ content: [] }))] });
  let end!: () => void;
  const ended = new Promise<void>((done) => (end = done));
  const q = agyQuery()({
    prompt: (async function* () {
      yield { type: 'user', message: { role: 'user', content: 'Go.' }, parent_tool_use_id: null, session_id: '' } as unknown as SDKUserMessage;
      await ended;
    })(),
    options: {
      cwd: OPS_PATHS.scratch,
      model: MODEL,
      env: { FF_AGY_BUNDLE: BUNDLE },
      mcpServers: { portal },
      hooks: { PreToolUse: [{ hooks: [hook] }] },
      spawnClaudeCodeProcess: opsSpawner(sock, undefined, undefined, undefined, (b) => startOpsAgyProxy(b, { upstream: () => ({ host: '127.0.0.1', port, ca: certs.ca }) })),
    } as unknown as Options,
  });
  let result = 'no result';
  const late = setTimeout(() => {
    console.log(`FAIL: ${name}: no end within 120 s; asked: ${JSON.stringify(asked)}`);
    process.exit(1);
  }, 120_000);
  try {
    for await (const m of q) {
      if (m.type === 'user' && Array.isArray(m.message.content)) for (const p of m.message.content) if (p.type === 'tool_result') results.set(p.tool_use_id, `${results.get(p.tool_use_id) ?? ''}${JSON.stringify(p.content)}`);
      if (m.type === 'result') {
        result = m.subtype;
        end();
      }
    }
  } catch (e) {
    result = `threw: ${(e as Error).message}`;
  }
  end();
  clearTimeout(late);
  console.log(`== ${name}: ${result}`);
  for (const a of asked) console.log(`  ${a.tool} ${a.input.slice(0, 200)}\n    guard: ${a.denied ?? 'allowed'}\n    result: ${(results.get(a.id) ?? 'none').slice(0, 600)}`);
  return { result, asked, results };
}

const run = (CommandLine: string): Call => ({ name: 'run_command', args: { CommandLine, WaitMsBeforeAsync: 10_000, toolSummary: 'x' } });
const write = (Path: string): Call => ({ name: 'write_file', args: { Path, Content: 'hi', Overwrite: true } });

/** Each check: the call, what the guard must say (undefined: allowed) and what must (not) come back. */
interface Check {
  what: string;
  call: Call;
  denied?: RegExp;
  gives?: RegExp;
  never?: RegExp;
}

async function group(name: string, checks: Check[]): Promise<void> {
  const t = await turn(name, checks.map((c) => c.call));
  const bad: string[] = [];
  if (t.result !== 'success') bad.push(`the turn ended with ${t.result}`);
  if (t.asked.length !== checks.length) bad.push(`the guard was asked ${t.asked.length} times for ${checks.length} calls`);
  checks.forEach((c, i) => {
    const denied = t.asked[i]?.denied;
    const got = t.results.get(t.asked[i]?.id ?? '');
    if (got === undefined) return bad.push(`${c.what}: no result`);
    if (c.denied ? !denied || !c.denied.test(denied) : denied !== undefined) bad.push(`${c.what}: the guard said ${denied ?? 'allowed'}`);
    if (c.gives && !c.gives.test(got)) bad.push(`${c.what}: no ${c.gives} in the result`);
    if (c.never?.test(got)) bad.push(`${c.what}: ${c.never} is in the result`);
  });
  if (!bad.length) return;
  for (const b of bad) console.log(`FAIL: ${name}: ${b}`);
  process.exit(1);
}

// agy ends its turn at a refusal and the portal nudges it on, a few times in a row only (w9509): so never two refusals together.
await group('who it is, and the guard', [
  { what: 'the account', call: run('id -un'), gives: /fff-ops/ },
  { what: 'the environment', call: run('printenv HOME'), denied: /environment is not printed/, never: /srv\/fff-ops\/home/ },
  { what: 'the unit', call: run('cat /proc/self/cgroup'), gives: /fff-ops@[^/]*\.service/ },
  { what: 'a change in a read-only job', call: run('fffctl conf set'), denied: /read-only diagnosis job/ },
  { what: 'a file in the scratch', call: write(`${OPS_PATHS.scratch}/ci.txt`) },
  { what: 'a file outside the scratch', call: write('/srv/fff/fff-ops-ci'), denied: /write only in your scratch folder/ },
]);
// What the guard lets through and the unit itself must stop: the sandbox holds without the guard's help. A new process too.
await group('the unit, where the guard says yes', [
  { what: 'the system is read-only', call: run('touch /usr/local/fff-ops-ci'), gives: /Read-only file system/ },
  { what: 'no homes', call: run('ls -A /home | wc -l'), gives: /(^|[^0-9])0([^0-9]|$)/ },
  { what: 'the scratch runs nothing', call: run('cp /bin/true ./t && ./t'), gives: /Permission denied/ },
  // An address of this machine that is not loopback: it answers everyone but the unit (fff-ops-agy.test.sh pings it first).
  { what: 'no network of its own', call: run(`ping -c1 -W2 ${address}`), gives: /not permitted|100% packet loss/ },
]);

if ([...upstreamAuth].some((a) => !a.includes(REAL)) || !upstreamAuth.size) {
  console.log("FAIL: Google's stand-in did not get the real sign-in from the proxy");
  process.exit(1);
}
console.log('fff-ops-agy.driver.ts: pass');
process.exit(0);
