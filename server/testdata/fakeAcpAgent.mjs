// w8912: a fake `agy acp` for server/agyQuery.test.ts: ACP over stdio, scripted by the prompt's text.
//   "hello"      → two message chunks, a usage update, end_turn
//   "tool"       → a tool call that asks permission; on allow it completes, on reject it fails
//   "shell {…}" → the same with that raw input (w11681)
//   "unasked {…}" → that tool call, reported without asking, then waits as "slow" does (w11734)
//   "always {…}" → "shell {…}" whose only allow answer is "allow always" (w11751)
//   "cost <n>"   → a usage update of n US dollars, then waits as "slow" does (w11751)
//   "slow"       → a chunk, then waits for session/cancel and answers stopReason cancelled
//   "mcp"        → starts the session's first stdio MCP server, lists its tools, and says their names
//   compaction (w8996): the portal's summary ask → a summary (none when its focus is "nothing"); the seed of the new
//                session → OK; "home" → writes a conversation file into its --gemini-dir and says so
//   FAKE_ACP_NO_MODEL=<n> (w9497) → the first n prompts answer agy's "plan model not specified" warning with end_turn;
//   FAKE_ACP_SET_MODEL=refuse → session/set_model is refused (Method not found)
//   "env"        → says whether FF_AGY_BUNDLE or CLAUDE_CODE_OAUTH_TOKEN reached it, and its --gemini-dir's sign-in file
// Every request it gets is appended as a JSON line to $FAKE_ACP_LOG.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const log = (o) => process.env.FAKE_ACP_LOG && fs.appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(o) + '\n');
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const gdir = process.argv[process.argv.indexOf('--gemini-dir') + 1];
// agy 1.5.23 (w8946): --app-data-dir is a folder name inside --gemini-dir; an absolute one fails the start.
const appData = process.argv.indexOf('--app-data-dir');
if (appData >= 0 && path.isAbsolute(process.argv[appData + 1] ?? '')) {
  process.stderr.write(`Failed to start Antigravity: language server failed to start: must not be absolute: ${process.argv[appData + 1]}\n`);
  process.exit(1);
}
let next = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((r) => { const id = next++; waiting.set(id, r); send({ id, method, params }); });
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
let cancel;
let mcpServers = [];
let sessions = 0;
let script = [];
let scripted = 0;

// w9497: FAKE_ACP_NO_MODEL=<n> → the first n prompts get agy's "no model" warning as their text and end_turn, as agy did on beast
let noModelLeft = Number(process.env.FAKE_ACP_NO_MODEL ?? 0);
async function prompt(id, p) {
  const sid = p.sessionId;
  const text = p.prompt.map((b) => b.text ?? '').join('');
  if (noModelLeft > 0) {
    noModelLeft--;
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ failed to construct executor: plan model not specified; you must specify a valid model' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'hello') {
    update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi ' } });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'there' } });
    update(sid, { sessionUpdate: 'usage_update', used: 1234, size: 1000000, cost: { amount: 0, currency: 'USD' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.startsWith('cost ')) {
    update(sid, { sessionUpdate: 'usage_update', used: 10, size: 1000000, cost: { amount: Number(text.slice(5)), currency: 'USD' } });
    await new Promise((r) => (cancel = r));
    return send({ id, result: { stopReason: 'cancelled' } });
  }
  const always = text.startsWith('always ');
  const editAlways = text.startsWith('editalways ');
  if (text.startsWith('edit ') || editAlways) {
    const rawInput = JSON.parse(text.slice(text.indexOf(' ')));
    const call = { toolCallId: 'e1', title: 'Edit file', kind: 'edit', status: 'pending', rawInput };
    update(sid, { sessionUpdate: 'tool_call', ...call });
    const opts = editAlways
      ? [{ optionId: 'aa', name: 'Allow always', kind: 'allow_always' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }]
      : [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'aa', name: 'Allow always', kind: 'allow_always' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }];
    const r = await ask('session/request_permission', { sessionId: sid, toolCall: call, options: opts });
    const ok = r.outcome?.optionId === 'a' || r.outcome?.optionId === 'aa';
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? `edited:${r.outcome.optionId}` : 'rejected' } }] });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ok ? `edited:${r.outcome.optionId}` : 'not allowed' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'tool' || text === 'mcptool' || text.startsWith('shell ') || always) {
    // agy 1.5.23 titles an MCP tool call "Run mcp_<server>_<tool>" and adds a toolSummary to its input (w8946).
    const call = text.startsWith('shell ') || always
      ? { toolCallId: 't1', title: 'Run it', kind: 'execute', status: 'pending', rawInput: JSON.parse(text.slice(text.indexOf(' '))) }
      : text === 'tool'
      ? { toolCallId: 't1', title: 'git status', kind: 'execute', status: 'pending', rawInput: { command: 'git status' } }
      : { toolCallId: 't1', title: 'Run mcp_machine_read_work', kind: 'other', status: 'pending', rawInput: { id: 'w8946', toolSummary: 'Read w8946 request details' } };
    update(sid, { sessionUpdate: 'tool_call', ...call });
    const r = await ask('session/request_permission', { sessionId: sid, toolCall: call, options: [{ optionId: 'a', name: 'Allow', kind: always ? 'allow_always' : 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] });
    const ok = r.outcome?.optionId === 'a';
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? 'clean' : 'rejected' } }] });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ok ? 'ran it' : 'not allowed' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'sandboxes3') {
    // w8998: a coordinator's turn of several portal-tool calls in a row, each asked as agy 1.5.23 asked it live on the portal
    // (2026-12-10): a shell-like call whose raw input names the server, the tool and its arguments.
    let ran = 0;
    for (const [i, tool] of ['list_work', 'read_work', 'message_agent'].entries()) {
      const call = { toolCallId: `s${i}`, title: `MCP Tool ${tool}`, kind: 'execute', status: 'pending', rawInput: { Arguments: { id: `w${i}` }, ServerName: 'sandboxes', ToolName: tool, command: `MCP Tool ${tool}` } };
      update(sid, { sessionUpdate: 'tool_call', ...call });
      const r = await ask('session/request_permission', { sessionId: sid, toolCall: call, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] });
      const ok = r.outcome?.optionId === 'a';
      if (ok) ran++;
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? 'done' : 'rejected' } }] });
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ran ${ran}` } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.startsWith('unasked ')) {
    update(sid, { sessionUpdate: 'tool_call', ...JSON.parse(text.slice(8)) });
    await new Promise((r) => (cancel = r));
    return send({ id, result: { stopReason: 'cancelled' } });
  }
  if (text === 'slow') {
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
    await new Promise((r) => (cancel = r));
    return send({ id, result: { stopReason: 'cancelled' } });
  }
  if (text === 'mcp') {
    const s = mcpServers[0];
    const env = { ...process.env };
    for (const e of s.env ?? []) env[e.name] = e.value;
    const child = spawn(s.command, s.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    const answers = new Map();
    child.stdout.on('data', (b) => {
      buf += b;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        answers.get(m.id)?.(m);
      }
    });
    const call = (cid, method, params) => new Promise((r) => { answers.set(cid, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: cid, method, params }) + '\n'); });
    await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const tools = await call(2, 'tools/list', {});
    child.kill();
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${s.name}: ${tools.result.tools.map((t) => t.name).join(',')}` } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.startsWith('The portal is compacting this conversation.')) {
    if (!text.endsWith('Focus the summary on: nothing')) update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `SUMMARY of ${sid}` } });
    update(sid, { sessionUpdate: 'usage_update', used: 5000, size: 1000000 });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.startsWith('This conversation continues an earlier one')) {
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } });
    update(sid, { sessionUpdate: 'usage_update', used: 300, size: 1000000 });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'home') {
    fs.mkdirSync(path.join(gdir, 'antigravity-cli', 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(gdir, 'antigravity-cli', 'conversations', `${sid}.pb`), 'kept');
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'saved' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'env') {
    const signedIn = fs.existsSync(path.join(gdir, 'antigravity-cli', 'oauth_token.json'));
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `bundle=${!!process.env.FF_AGY_BUNDLE} claude=${!!process.env.CLAUDE_CODE_OAUTH_TOKEN} signedIn=${signedIn}` } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.startsWith('write:')) {
    const target = text.slice('write:'.length);
    let reply = 'ok';
    try {
      fs.writeFileSync(target, 'probe');
    } catch (e) {
      reply = `err:${e?.code ?? e?.message ?? String(e)}`;
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'nnp') {
    let reply = 'unknown';
    try {
      const m = /^NoNewPrivs:\s*(\d+)/m.exec(fs.readFileSync('/proc/self/status', 'utf8'));
      if (m) reply = `NoNewPrivs:${m[1]}`;
    } catch (e) {
      reply = `err:${e?.code ?? String(e)}`;
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  // w9509: reproduce cff1b819 (permission refusal aborts sibling Read calls with empty tool_call_update and ends turn ok with no text).
  if (text === 'refuse-batch' || text === 'narrate-then-refuse') {
    if (text === 'narrate-then-refuse') {
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking slot2...' } });
    }
    const bash = { toolCallId: 'b1', title: 'cat env', kind: 'execute', status: 'pending', rawInput: { command: 'cat > "$TMPDIR/env.sh"' } };
    update(sid, { sessionUpdate: 'tool_call', ...bash });
    const r = await ask('session/request_permission', { sessionId: sid, toolCall: bash, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] });
    const ok = r.outcome?.optionId === 'a';
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'b1', status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? 'ok' : 'permission check failed for unsandboxed "cat > $TMPDIR/env.sh": user denied permission' } }] });
    if (!ok) {
      const read = { toolCallId: 'r1', title: 'Read', kind: 'read', status: 'pending', rawInput: { Path: '/Users/benryding/ffw/ffu-sandboxes/slot2/ffu/CLAUDE.md' } };
      update(sid, { sessionUpdate: 'tool_call', ...read });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'failed' });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all ok' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text === 'silent-empty') {
    const read = { toolCallId: 'r2', title: 'Read', kind: 'read', status: 'pending', rawInput: { Path: '/Users/benryding/ffw/ffu-sandboxes/slot2/ffu/CLAUDE.md' } };
    update(sid, { sessionUpdate: 'tool_call', ...read });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'r2', status: 'failed' });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  // w11728: "script <steps>" plays one letter per prompt, the nudges included: R a refused call, F a refused call of new
  // words each time, G a call that succeeds and then a refused one, T text and then a refused call, N text and then one of new words, E nothing at all,
  // S text and then a wait for session/cancel, D the final report. The last letter repeats.
  if (text.startsWith('script ')) script = [...text.slice(7)];
  if (script.length) {
    const step = script.length > 1 ? script.shift() : script[0];
    const n = ++scripted;
    const call = async (name, command) => {
      const c = { toolCallId: `${name}${n}`, title: command, kind: 'execute', status: 'pending', rawInput: { command } };
      update(sid, { sessionUpdate: 'tool_call', ...c });
      const r = await ask('session/request_permission', { sessionId: sid, toolCall: c, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] });
      const ok = r.outcome?.optionId === 'a';
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c.toolCallId, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? 'fine' : 'user denied permission' } }] });
    };
    const say = (t) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
    if (step === 'D') { script = []; say('final report'); return send({ id, result: { stopReason: 'end_turn' } }); }
    if (step === 'S') {
      script = [];
      say('working');
      return void (cancel = () => send({ id, result: { stopReason: 'cancelled' } }));
    }
    if (step === 'T' || step === 'N') say('Let me try that. ');
    if (step === 'G') await call('g', 'git status');
    if (step !== 'E') await call('x', step === 'F' || step === 'N' ? `forbidden ${n}` : 'forbidden');
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.startsWith('Your previous turn ended with no final reply')) {
    if (process.env.FAKE_ACP_STAY_EMPTY === '1') {
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `recovered: ${text}` } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  send({ id, result: { stopReason: 'refusal' } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (s) => {
  buf += s;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method) log({ method: m.method, params: m.params });
    if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m.result); continue; }
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    else if (m.method === 'session/new') {
      mcpServers = m.params.mcpServers;
      // w8946: a thought level as an ACP session config option, the shape agy offers (category thought_level)
      const configOptions = [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
        { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'MEDIUM', options: [{ value: 'LOW', name: 'Low' }, { value: 'MEDIUM', name: 'Medium' }, { value: 'HIGH', name: 'High' }] },
      ];
      send({ id: m.id, result: { sessionId: `acp-${++sessions}`, configOptions } });
    }
    else if (m.method === 'session/resume') {
      mcpServers = m.params.mcpServers;
      if (m.params.sessionId === 'gone') send({ id: m.id, error: { code: -32002, message: 'no such session' } });
      else send({ id: m.id, result: {} });
    } else if (m.method === 'session/set_model' && process.env.FAKE_ACP_SET_MODEL === 'refuse') send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') send({ id: m.id, result: {} });
    else if (m.method === 'session/prompt') void prompt(m.id, m.params);
    else if (m.method === 'session/cancel') cancel?.();
    else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'nope' } });
  }
});
process.stdin.on('end', () => process.exit(0));
