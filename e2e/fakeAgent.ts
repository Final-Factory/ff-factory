/**
 * A scripted stand-in for the Agent SDK's query(), for the E2E server and unit tests: no Claude, no
 * CLI process. It reads the same streaming input AgentSession writes and answers each user message
 * with the SDK messages a real session would send (init, state changes, text deltas, assistant
 * blocks, tool calls, a result), chosen by a tag in the message:
 *
 *   "#perm"        asks canUseTool for a Bash call, then reports whether it was allowed
 *                  (w5914: FF Factory's nudge toward another route is answered as a worker would: the same call again, its
 *                  description "No other route: ..." ("#noreason": with no reason), or "#comply": "Took another route.")
 *   "#permidle"    a background subagent asks for a Bash call (nudged, then insisting) and the turn ends while it waits (w5914)
 *   "#permcmd [why: <reason>] <command>"  the same for that Bash command (to the end of the line, ⏎ for a newline), with Claude Code's decisionReason when given: "Allowed: ran it." or "Denied: it asked." (w913, w1097)
 *   "#long"        a reply of 60 paragraphs (for scrolling and jump-to-latest)
 *   "#screenshot"  a tool result carrying a PNG (an inline image)
 *   "#slow"        streams for a few seconds (for the running state and interrupts)
 *   "#fail"        ends the turn with an error result
 *   "#die"         the agent process ends mid-turn (as when the server's process tree is stopped)
 *   "#crashlater <ms>"  stays mid-turn that long, then the process ends (w4067: a message sent meanwhile is never read)
 *   "#tools"       says the worker tools its in-process MCP servers serve: "Tools: <name>, <name>" (w2625)
 *   "#wait <s>"    stays mid-turn that many seconds, then says "Waited <s> s." (w605: a turn across a daemon restart)
 *   "#bg"          starts a background task (a background command, a watcher) and ends the turn
 *   "#printenv <NAME>..."  a Bash call that prints those variables with their values, URL-encoded and base64 (w1688), also
 *                  written to Claude Code's own transcript under CLAUDE_CONFIG_DIR when it is set
 *   "#whoami"      says the sender line the message came with: "Sender: [from …]", or "Sender: none" (w389), and
 *                  " [voice]" after it when the voice line (shared/replies.ts VOICE_LINE, w8923) came next
 *   "/compact [focus]"  Claude Code's /compact, as the CLI answers it when the message is the command itself (w518):
 *                  "compacting", a compact_boundary with the context before and the summary's size, a result of no
 *                  turns; getContextUsage() then says the smaller context. With "#fail" in the focus the compaction
 *                  fails (a status with compact_result "failed").
 *   "#ctx <tokens>"  sets the context to that many tokens before it answers; "#spend <usd>" makes the turn cost that
 *                  much more (w535: the automatic compaction's triggers). Every assistant message reports the context in
 *                  its usage, as the SDK does (cache reads).
 *   "[FF Factory] PAUSE:"  the notice a worker on a paused machine gets (w1532, server/machinePause.ts): it commits what is
 *                  in its folder, pushes its branch and ends with "<id>: handed back: branch <branch> pushed; …" for each
 *                  request the notice names, as a real worker does
 *   "#steps <n> [+<tokens>]"  (at a line's start) one long turn of n tool calls (a Read each), every call adding that many tokens (default
 *                  10,000) to the context its usage reports, as a coordinator's long turn on agy does (w9038); an
 *                  interrupt stops it after the call in flight, else it says "Did <n> steps."
 *   "#tool <name> <json>"  (one per line) calls that tool of the session's in-process MCP server (an orchestrator's
 *                  belt) with those arguments, and says what it answered: "Called <name>: <answer>". Only in a
 *                  person's own message (the "[from <name>]" line), so a notice quoting the tag never sets it off.
 *                  With it, "#say <text>" lines (⏎ for a newline) are said first, as messages of their own, and the
 *                  turn ends on the last call with no "Called" line (w1632: an answer, then ask_person).
 *   anything else  "Echo: <text>" (and how many images came with it)
 */
import type { McpServerConfig, Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NUDGE_MARK } from '../server/bashNudge.ts';

/** w5914: FF Factory's first answer to a shell command, a deny that asks for another route. */
const isNudge = (d: PermissionResult): d is { behavior: 'deny'; message: string } => d.behavior === 'deny' && d.message.startsWith(NUDGE_MARK);
/** The description a worker gives the same command asked again: a reason, or ("#noreason") none. */
const noRouteWords = (w: string) => (/#noreason\b/i.test(w) ? 'A command' : 'No other route: the fake agent needs this exact command');

/** A 16x16 red PNG. */
export const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4o6FBEmIY1TCqYfhqAAAyBCwQhvh37QAAAABJRU5ErkJggg==';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let counter = 0;

export interface FakeOptions {
  /** Pause between streamed pieces, ms (default 40). */
  stepMs?: number;
  /** Pause between the 40 pieces of a "#slow" reply, ms (default 100: about 4 s). */
  slowStepMs?: number;
  /** The full id each alias runs on, read at each start, as Claude Code reports it at init and on each reply (w11694). */
  versions?: Record<string, string>;
}

export function fakeQuery(fake: FakeOptions = {}) {
  const step = fake.stepMs ?? 40;
  const slowStep = fake.slowStepMs ?? 100;
  return ({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
    const sessionId = options?.resume ?? `fake-${process.pid}-${++counter}`;
    const abort = options?.abortController ?? new AbortController();
    let interrupted = false;
    let msgId = 0;
    // The context in use, as getContextUsage() reports it: every message adds to it, a /compact shrinks it.
    let context = 20_000;
    // What "#spend" added to the session's spend, on top of the scripted cost.
    let extra = 0;
    // The model that answers, as the SDK puts it on each assistant message (w1358); `#model <id>` in a message switches it.
    const resolved = options?.model ? fake.versions?.[options.model] : undefined;
    let answering = resolved ?? 'claude-opus-5-5';
    const usage = () => ({ input_tokens: 0, cache_read_input_tokens: context, cache_creation_input_tokens: 0, output_tokens: 0 });

    const text = (t: string): SDKMessage =>
      ({ type: 'assistant', parent_tool_use_id: null, uuid: `a${++msgId}`, session_id: sessionId, message: { id: `m${msgId}`, role: 'assistant', model: answering, content: [{ type: 'text', text: t }], usage: usage() } }) as never;
    const delta = (t: string): SDKMessage =>
      ({ type: 'stream_event', parent_tool_use_id: null, uuid: `d${++msgId}`, session_id: sessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } }) as never;
    const state = (s: 'running' | 'idle' | 'requires_action'): SDKMessage => ({ type: 'system', subtype: 'session_state_changed', state: s, session_id: sessionId, uuid: `s${++msgId}` }) as never;
    const toolUse = (id: string, name: string, input: unknown): SDKMessage =>
      ({ type: 'assistant', parent_tool_use_id: null, uuid: `t${++msgId}`, session_id: sessionId, message: { id: `m${msgId}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }) as never;
    const toolResult = (id: string, content: unknown, isError = false): SDKMessage =>
      ({ type: 'user', parent_tool_use_id: null, uuid: `r${++msgId}`, session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } }) as never;
    const result = (uuid: string, ok: boolean, t: string): SDKMessage =>
      ({
        type: 'result',
        subtype: ok ? 'success' : 'error_during_execution',
        is_error: !ok,
        result: t,
        total_cost_usd: 0.01 * msgId + extra,
        // What the SDK reports for the query so far, per model, cumulative (w859: the portal's spend record takes differences of it).
        modelUsage: { 'claude-opus-5-5': { inputTokens: 0, outputTokens: 10 * msgId, cacheReadInputTokens: context * msgId, cacheCreationInputTokens: 1000 * msgId, costUSD: 0.01 * msgId + extra } },
        usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: context, cache_creation_input_tokens: 1000 },
        num_turns: 1,
        duration_ms: 1234,
        user_message_uuids: [uuid],
        session_id: sessionId,
        uuid: `x${++msgId}`,
      }) as never;

    // The session's in-process MCP servers (createSdkMcpServer), reached through an in-memory MCP client, once.
    const clients = new Map<string, Promise<Client>>();
    const client = (name: string, server: McpServerConfig & { instance: { connect(t: unknown): Promise<void> } }) => {
      let c = clients.get(name);
      if (!c) {
        c = (async () => {
          const [mine, theirs] = InMemoryTransport.createLinkedPair();
          await server.instance.connect(theirs);
          const cl = new Client({ name: 'fake-agent', version: '1.0.0' });
          await cl.connect(mine);
          return cl;
        })();
        clients.set(name, c);
      }
      return c;
    };
    async function callTool(name: string, args: Record<string, unknown>): Promise<{ server: string; text: string; isError: boolean }> {
      for (const [serverName, cfg] of Object.entries(options?.mcpServers ?? {})) {
        if (cfg.type !== 'sdk' || !('instance' in cfg)) continue;
        const c = await client(serverName, cfg as never);
        const { tools } = await c.listTools();
        if (!tools.some((t) => t.name === name)) continue;
        const r = (await c.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
        return { server: serverName, text: (r.content ?? []).map((b) => b.text ?? '').join('\n'), isError: !!r.isError };
      }
      return { server: 'none', text: `no tool "${name}" in this session`, isError: true };
    }

    async function* stream(): AsyncGenerator<SDKMessage, void> {
      yield { type: 'system', subtype: 'init', session_id: sessionId, model: resolved ?? options?.model ?? 'fake-model', uuid: 'init' } as never;
      if (typeof prompt === 'string') return;
      for await (const m of prompt) {
        if (abort.signal.aborted) return;
        const content = m.message.content;
        const said = (typeof content === 'string' ? content : content.map((b) => (b.type === 'text' ? b.text : '')).join(' ')).trimStart();
        const images = typeof content === 'string' ? 0 : content.filter((b) => b.type === 'image').length;
        const uuid = m.uuid ?? '';
        yield state('running');
        if (/^\/compact\b/.test(said)) {
          yield { type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId, uuid: `c${++msgId}` } as never;
          await sleep(step);
          if (/#fail\b/.test(said)) {
            yield { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'the summary request failed', session_id: sessionId, uuid: `c${++msgId}` } as never;
          } else {
            const pre = context;
            context = 18_000;
            yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: pre, post_tokens: 2_000, duration_ms: 1_500 }, session_id: sessionId, uuid: `c${++msgId}` } as never;
          }
          yield { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0.01 * msgId + extra, num_turns: 0, duration_ms: 1500, user_message_uuids: [uuid], session_id: sessionId, uuid: `x${++msgId}` } as never;
          yield state('idle');
          continue;
        }
        context += 5_000;
        const switchTo = /#model\s+(claude-[\w.-]+)/.exec(said);
        if (switchTo) answering = switchTo[1];
        const setCtx = /#ctx\s+(\d+)/.exec(said);
        if (setCtx) context = Number(setCtx[1]);
        const spend = /#spend\s+([\d.]+)/.exec(said);
        if (spend) extra += Number(spend[1]);
        // The harness's "[from the orchestrator]" / "[from <person>]" line (server/sessions.ts, promptText) is not the message.
        // So is the voice line of a dictated message (w8923): #whoami says it came, the echo leaves it out.
        const afterFrom = said.replace(/^\[from [^\]\n]*\]\n/, '');
        const voiced = afterFrom.startsWith('[voice: ');
        const words = voiced ? afterFrom.slice(afterFrom.indexOf('\n') + 1) : afterFrom;
        const byPerson = /^\[from (?!the orchestrator)[^\]\n]*\]\n/.test(said);
        const calls = byPerson ? [...words.matchAll(/^#tool\s+([\w-]+)\s+(\{.*\})\s*$/gm)] : [];
        if (calls.length) {
          // "#say <text>" lines: what the orchestrator writes before its calls (w1632: an answer, then ask_person). The turn
          // then ends on the last call, as a real one that asks with buttons does, with no "Called" line after it.
          const says = [...words.matchAll(/^#say\s+(.+)$/gm)];
          for (const [, said] of says) yield text(said.replaceAll('⏎', '\n'));
          const answers: string[] = [];
          for (const [, name, json] of calls) {
            const toolId = `tool-${++msgId}`;
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(json);
            } catch {
              answers.push(`${name}: bad JSON`);
              continue;
            }
            const r = await callTool(name, args);
            yield toolUse(toolId, `mcp__${r.server}__${name}`, args);
            yield toolResult(toolId, r.text, r.isError);
            answers.push(`Called ${name}: ${r.text}`);
          }
          if (!says.length) yield text(answers.join('\n\n'));
          yield result(uuid, true, says.length ? '' : answers.join('\n\n'));
        } else if (/#permcmd\b/i.test(words)) {
          const toolId = `tool-${++msgId}`;
          // `#permcmd [why: <Claude Code's reason>] <command>`, a ⏎ in the command standing for a newline (w1097).
          const m = /#permcmd[ \t]+(?:\[why: ([^\]]*)\][ \t]*)?([^\n]*)/i.exec(words);
          const input = { command: (m?.[2] ?? '').replaceAll('⏎', '\n'), description: 'A command' };
          yield toolUse(toolId, 'Bash', input);
          const ctx = { signal: abort.signal, toolUseID: toolId, ...(m?.[1] ? { decisionReason: m[1] } : {}) };
          let decision: PermissionResult = (options?.canUseTool ? await options.canUseTool('Bash', input, ctx as never) : { behavior: 'allow', updatedInput: input }) ?? { behavior: 'deny', message: 'no answer' };
          if (isNudge(decision)) {
            yield toolResult(toolId, decision.message, true);
            if (/#comply\b/i.test(words)) {
              yield text('Took another route.');
              yield result(uuid, true, 'another route');
              yield state('idle');
              continue;
            }
            const again = { ...input, description: noRouteWords(words) };
            yield toolUse(`${toolId}b`, 'Bash', again);
            decision = (await options!.canUseTool!('Bash', again, { ...ctx, toolUseID: `${toolId}b` } as never)) ?? { behavior: 'deny', message: 'no answer' };
          }
          yield toolResult(toolId, decision.behavior === 'allow' ? 'done' : 'denied', decision.behavior !== 'allow');
          yield text(decision.behavior === 'allow' ? 'Allowed: ran it.' : 'Denied: it asked.');
          yield result(uuid, true, decision.behavior);
        } else if (/#permidle\b/i.test(words) && options?.canUseTool) {
          // w5914 (w5869's stuck card): a background subagent's shell command still waits for a person when the turn ends.
          const ask = options.canUseTool;
          const input = { command: 'rm -rf build', description: 'No other route: a subagent needs this exact command' };
          const sub = { signal: abort.signal, agentID: 'sub-1' };
          void ask('Bash', input, { ...sub, toolUseID: `tool-${++msgId}` } as never).then((d) =>
            d?.behavior === 'deny' && isNudge(d) ? ask('Bash', input, { ...sub, toolUseID: `tool-${++msgId}` } as never) : d,
          );
          await sleep(step * 20);
          yield text('Left a subagent working.');
          yield result(uuid, true, 'left a subagent working');
        } else if (/#perm\b/i.test(words)) {
          const toolId = `tool-${++msgId}`;
          const input = { command: 'rm -rf build', description: 'Clean the build folder' };
          yield toolUse(toolId, 'Bash', input);
          let decision: PermissionResult = (options?.canUseTool
            ? await options.canUseTool('Bash', input, { signal: abort.signal, toolUseID: toolId } as never)
            : { behavior: 'allow', updatedInput: input }) ?? { behavior: 'deny', message: 'no answer' };
          if (isNudge(decision)) {
            yield toolResult(toolId, decision.message, true);
            if (/#comply\b/i.test(words)) {
              yield text('Took another route.');
              yield result(uuid, true, 'another route');
              yield state('idle');
              continue;
            }
            yield toolUse(`${toolId}b`, 'Bash', { ...input, description: noRouteWords(words) });
            yield state('requires_action');
            decision = (await options!.canUseTool!('Bash', { ...input, description: noRouteWords(words) }, { signal: abort.signal, toolUseID: `${toolId}b` } as never)) ?? { behavior: 'deny', message: 'no answer' };
          } else yield state('requires_action');
          yield state('running');
          if (decision.behavior === 'allow') {
            yield toolResult(toolId, 'removed build/');
            yield text('Allowed: I cleaned the build folder.');
          } else {
            yield toolResult(toolId, `Permission denied: ${decision.message}`, true);
            yield text('Denied: I left the build folder alone.');
          }
          yield result(uuid, true, decision.behavior === 'allow' ? 'allowed' : 'denied');
        } else if (/#long\b/i.test(words)) {
          for (let i = 1; i <= 60; i++) yield text(`Paragraph ${i} of a long answer. ${'Lorem ipsum dolor sit amet. '.repeat(3)}`);
          yield text('The end of the long answer.');
          yield result(uuid, true, 'long answer done');
        } else if (/#screenshot\b/i.test(words)) {
          const toolId = `tool-${++msgId}`;
          yield toolUse(toolId, 'Read', { file_path: 'Screenshots/proof.png' });
          yield toolResult(toolId, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: RED_PNG } }]);
          yield text('Here is the screenshot.');
          yield result(uuid, true, 'screenshot shown');
        } else if (/#crashlater\s+\d+/i.test(words)) {
          // w4067: mid-turn for that many ms (a message sent meanwhile waits behind it), then the process ends
          yield text('Working on it...');
          await sleep(Number(/#crashlater\s+(\d+)/i.exec(words)![1]));
          throw new Error('Claude Code process exited with code 3221226505');
        } else if (/#die\b/i.test(words)) {
          yield text('Working on it...');
          throw new Error('Claude Code process exited with code 1');
        } else if (/#printenv\s+[A-Z_]/.test(words)) {
          // w1688: an agent that prints its environment, values and all (and their URL and base64 forms), as Claude Code
          // would: the Bash call and its result in the stream, and in the CLI's own transcript when CLAUDE_CONFIG_DIR is set
          const names = /#printenv\s+([A-Z0-9_ ]+)/.exec(words)![1].trim().split(/\s+/);
          const env = { ...process.env, ...options?.env };
          const out = names.map((n) => `${n}=${env[n] ?? ''} url=${encodeURIComponent(env[n] ?? '')} b64=${Buffer.from(env[n] ?? '').toString('base64')}`).join('\n');
          const toolId = `tool-${++msgId}`;
          const input = { command: `env | grep -v TOKEN`, description: 'Print the environment' };
          const dir = process.env.CLAUDE_CONFIG_DIR;
          if (dir) {
            const cwd = options?.cwd ?? process.cwd();
            const file = path.join(dir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const line = (d: object) => fs.appendFileSync(file, JSON.stringify({ sessionId, timestamp: new Date().toISOString(), ...d }) + '\n');
            line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input }] } });
            line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: out }] }, toolUseResult: { stdout: out, stderr: '' } });
          }
          yield toolUse(toolId, 'Bash', input);
          yield toolResult(toolId, out);
          yield text(`It printed:\n${out}`);
          yield result(uuid, true, `It printed:\n${out}`);
        } else if (/#whoami\b/i.test(words)) {
          const line = (/^\[from [^\]\n]*\]/.exec(said)?.[0] ?? 'none') + (voiced ? ' [voice]' : '');
          yield text(`Sender: ${line}`);
          yield result(uuid, true, `Sender: ${line}`);
        } else if (/#bg\b/i.test(words)) {
          yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: `bg-${++msgId}`, ambient: false }], session_id: sessionId, uuid: `b${msgId}` } as never;
          yield text('Started the build in the background; it will wake me.');
          yield result(uuid, true, 'waiting on the background build');
        } else if (/^\[FF Factory\] PAUSE:/m.test(words)) {
          // A worker's hand-back (w1532): commit, push, then the hand-back line for each request.
          const cwd = options?.cwd ?? process.cwd();
          const git = (...a: string[]) => {
            try {
              return execFileSync('git', ['-C', cwd, '-c', 'user.name=Fake Worker', '-c', 'user.email=fake@example.invalid', ...a], { stdio: 'pipe', windowsHide: true }).toString().trim();
            } catch (e) {
              return `failed: ${String((e as { stderr?: Buffer }).stderr ?? (e as Error).message).trim().slice(0, 200)}`;
            }
          };
          const ids = (/one line per request \(([^)]+)\)/.exec(words)?.[1] ?? 'wNNN').split(/,\s*/);
          for (const [cmd, args] of [['git add -A', ['add', '-A']], ['git commit', ['commit', '-q', '-m', `WIP: ${ids.join(', ')} handed back at a machine pause`]], ['git push', ['push', '-q', '-u', 'origin', 'HEAD']]] as const) {
            const toolId = `tool-${++msgId}`;
            yield toolUse(toolId, 'Bash', { command: cmd, description: cmd });
            yield toolResult(toolId, git(...args) || 'done');
          }
          const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
          const reply = `Committed and pushed my unfinished work.\n\n${ids.map((id) => `${id}: handed back: branch ${branch} pushed; stopped after the first step, the rest is left`).join('\n')}`;
          yield text(reply);
          yield result(uuid, true, reply);
        } else if (/^#tools\s*$/i.test(words.trim())) {
          // w2625: the worker tools its in-process MCP servers serve, as a turn that lists them sees them.
          const names: string[] = [];
          for (const [serverName, cfg] of Object.entries(options?.mcpServers ?? {})) {
            if (cfg.type !== 'sdk' || !('instance' in cfg)) continue;
            names.push(...(await (await client(serverName, cfg as never)).listTools()).tools.map((t) => t.name));
          }
          const reply = `Tools: ${names.sort().join(', ') || 'none'}`;
          yield text(reply);
          yield result(uuid, true, reply);
        } else if (/#wait\s+\d+/i.test(words)) {
          const secs = Number(/#wait\s+(\d+)/i.exec(words)![1]);
          yield text(`Working for ${secs} s...`);
          const until = Date.now() + secs * 1000;
          while (Date.now() < until && !interrupted) await sleep(50);
          if (interrupted) {
            interrupted = false;
            continue;
          }
          yield text(`Waited ${secs} s.`);
          yield result(uuid, true, `Waited ${secs} s.`);
        } else if (/^#steps\s+\d+/im.test(words)) {
          const [, n, per] = /^#steps\s+(\d+)(?:\s+\+(\d+))?/im.exec(words)!;
          let did = 0;
          while (did < Number(n) && !interrupted) {
            context += Number(per ?? 10_000);
            const toolId = `tool-${++msgId}`;
            yield { ...toolUse(toolId, 'Read', { file_path: `/fake/${did}` }), message: { id: `m${msgId}`, role: 'assistant', model: answering, content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: `/fake/${did}` } }], usage: usage() } } as never;
            await sleep(step);
            yield toolResult(toolId, `step ${++did}`);
            await sleep(step);
          }
          if (interrupted) {
            interrupted = false;
            continue;
          }
          yield text(`Did ${did} steps.`);
          yield result(uuid, true, `Did ${did} steps.`);
        } else if (/#fail\b/i.test(words)) {
          yield text('Something went wrong.');
          // "#fail agy": as agy's session ends a turn its nudges could not carry on (server/agyQuery.ts _agyStop, w11728)
          yield { ...result(uuid, false, 'failed'), ...(/#fail agy\b/i.test(words) ? { _agyStop: '(agy ended the turn;\nDONE: w1)' } : {}) } as SDKMessage;
        } else {
          const reply = `Echo: ${words.trim()}${images ? ` (${images} image${images > 1 ? 's' : ''})` : ''}`;
          const pieces = /#slow\b/i.test(words) ? 40 : 3;
          const size = Math.ceil(reply.length / pieces);
          for (let i = 0; i < reply.length && !interrupted; i += size) {
            yield delta(reply.slice(i, i + size));
            await sleep(/#slow\b/i.test(words) ? slowStep : step);
          }
          if (interrupted) {
            // The interrupt ends this turn (an interrupt that came before it started ends it too).
            interrupted = false;
            continue;
          }
          yield text(reply);
          yield result(uuid, true, reply);
        }
        interrupted = false;
        yield state('idle');
      }
    }

    const gen = stream();
    const q = Object.assign(gen, {
      async interrupt() {
        interrupted = true;
      },
      async setPermissionMode() {},
      async getContextUsage() {
        return { categories: [], totalTokens: context, maxTokens: 200_000, settings: {} };
      },
      async setModel() {},
      close() {
        abort.abort();
      },
    });
    return q as unknown as Query;
  };
}
