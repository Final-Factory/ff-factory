// w11737: the portal's small helper roles (the card critic, the master router, the bug-thread judge): one tool-less turn, on
// Claude Code or on the Antigravity CLI (agy), whichever the person's Chat list and Account pool give
// (Agents.helperStart, the pick operations jobs use too). A role says only its prompt, its Claude model and its time limit.
//
// What keeps a turn small on each runtime (docs/agy-runtime.md, "Helper roles"):
// - Claude Code: no tools, one turn, the time limit.
// - agy: it has no switch for "no tools" or "one turn". Every tool it asks for is refused, and its first tool call, asked or
//   not, ends the run as a failure: the prompts hold text other people wrote. It works in an empty folder of its own, with a
//   sign-in folder of its own, and never sees the portal's data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ModelTok } from '../shared/spend.ts';
import { agentProcessOptions } from './agentAccount.ts';
import { agyQuery, isAgyEnv } from './agyQuery.ts';
import type { Config } from './config.ts';

/** What a turn runs on: agy when `env` holds a Google sign-in, else Claude Code. */
export interface HelperStart {
  env: Record<string, string | undefined>;
  model: string;
  account?: string;
}
/** The runtime, model and account of one turn for `login`; `claudeModel` is the role's own model when that is Claude. Throws when nothing can run. */
export type HelperPick = (login: string, claudeModel: string) => HelperStart;
export type HelperSpend = (usd: number, models: ModelTok, login: string, account?: string) => void;

export interface HelperDeps {
  pick: HelperPick;
  /** agy failed for this login: the next turns try Claude first for a while (Agents.helperFailed). */
  agyFailed?: (login: string, why: string) => void;
  log?: (line: string) => void;
  /** Tests: the two runtimes. */
  claude?: typeof query;
  agy?: typeof query;
}

export interface HelperTurn {
  /** Its name in the log: "card-critic". */
  role: string;
  login: string;
  claudeModel: string;
  system: string;
  prompt: string;
  timeoutMs: number;
  onSpend?: HelperSpend;
}

/** agy called a tool: the text it read may have asked for it, so it is no sign that agy is broken. */
class ToolCalled extends Error {}

const runtimeOf = (agy: boolean) => (agy ? 'Gemini' : 'Claude');

/** agy takes its prompt as a stream of messages only: a string starts a session and asks nothing. */
async function* oneMessage(text: string): AsyncGenerator<SDKUserMessage> {
  yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage;
}

/** Whether a message shows a tool call: one announced, or the answer to one (a refusal comes only as that). */
function toolIn(m: { type: string; message?: unknown }): string | undefined {
  if (m.type !== 'assistant' && m.type !== 'user') return undefined;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const block = (content as { type?: string; name?: string }[]).find((b) => b?.type === 'tool_use' || b?.type === 'tool_result');
  return block && (block.name || 'a tool');
}

/** One turn of a helper role: its answer's text. Throws when nothing can run it, it fails, or its time is up. */
export async function helperTurn(cfg: Pick<Config, 'dataDir' | 'claudeExecutable'>, d: HelperDeps, t: HelperTurn): Promise<string> {
  const log = d.log ?? ((l: string) => console.log(l));
  const start = d.pick(t.login, t.claudeModel);
  const agy = isAgyEnv(start.env);
  const t0 = Date.now();
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, t.timeoutMs);
  timer.unref();
  const said = (how: string) => log(`helper ${t.role} for ${t.login}: ${how} on ${runtimeOf(agy)} (${start.model}, ${start.account ?? 'its caller’s own login'}) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  let cwd = cfg.dataDir;
  let own: string | undefined;
  try {
    if (agy) cwd = own = fs.mkdtempSync(path.join(os.tmpdir(), 'ffhelper-'));
    const common = { cwd, model: start.model, systemPrompt: t.system, tools: [], allowedTools: [], settingSources: [], persistSession: false, maxTurns: 1, abortController: abort };
    const q = agy
      ? // CLAUDE_CONFIG_DIR: agy takes the plugins of the Claude marketplaces found there; a helper gets none.
        (d.agy ?? (agyQuery() as unknown as typeof query))({ prompt: oneMessage(t.prompt), options: { ...common, effort: 'low', env: { ...start.env, CLAUDE_CONFIG_DIR: own } } })
      : (d.claude ?? query)({
          prompt: t.prompt,
          options: { ...common, env: start.env, ...agentProcessOptions(), ...(cfg.claudeExecutable ? { pathToClaudeCodeExecutable: cfg.claudeExecutable } : {}) },
        });
    for await (const m of q) {
      const tool = agy ? toolIn(m as { type: string; message?: unknown }) : undefined;
      if (tool) throw new ToolCalled(`Gemini called ${tool}, and this role has no tools: its answer is not used`);
      if (m.type !== 'result') continue;
      if (t.onSpend) {
        const models: ModelTok = {};
        for (const [k, u] of Object.entries(m.modelUsage ?? {})) {
          if (!u) continue;
          models[k] = { in: u.inputTokens ?? 0, out: u.outputTokens ?? 0, cr: u.cacheReadInputTokens ?? 0, cw: u.cacheCreationInputTokens ?? 0, usd: u.costUSD ?? 0 };
        }
        t.onSpend(m.total_cost_usd ?? 0, models, t.login, start.account);
      }
      if (m.subtype !== 'success') throw new Error(`the turn ended ${m.subtype}`);
      said('answered');
      return m.result;
    }
    throw new Error('the turn gave no result');
  } catch (e) {
    const why = timedOut ? `no answer within ${t.timeoutMs / 1000} s` : (e as Error).message;
    said(`FAILED (${why.replace(/\s+/g, ' ').slice(0, 240)})`);
    if (agy && !(e instanceof ToolCalled)) d.agyFailed?.(t.login, why);
    throw timedOut ? new Error(why) : e;
  } finally {
    clearTimeout(timer);
    // A file still busy on Windows is left to the temp sweep.
    if (own) await fs.promises.rm(own, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
