// The worker-prompt eval against the real model (w8914; plan section 5 in final-factory-agents
// docs/harness-cleanup-2026-12/plan-fable-5-2.md). Each scenario of scripts/promptEval.fixtures.ts is a moment where a
// worker once went wrong; the model gets the worker's appended system prompt and tools, and its tool calls are recorded
// and refused (nothing runs, reads answer "no files here"), so what it does rests on the prompt. Not part of `npm test`:
// it calls a model on this shell's Claude login. Run it before and after a change to the worker brief, a tool
// description or a read_rules topic, and put its summary in the pull request:
//
//   node scripts/promptEval.ts [--trials 5] [--model opus] [--effort medium]
//        [--only S1,S5] [--arm name=file.txt ...] [--json out.json] [--dump brief.txt]
//
// Not under scripts/testEnv.ts, which strips the credentials: the model runs on this shell's own Claude login
// (CLAUDE_CONFIG_DIR), with the GitHub and portal tokens taken out of its environment. Rendering the brief uses the
// tests' fake vault.
//
// With no --arm it runs one arm, "current": the worker brief this checkout renders for a game sandbox on Windows. An
// --arm file holds a whole appended system prompt (e.g. the old text, saved from the base branch with --dump). A change
// passes when no scenario loses 2 or more of 5 trials against the base arm. An --arm file may add context after the
// brief, each section opened by a line `<<<context: LABEL>>>` (the game's CLAUDE.md, a skill's text): it goes ahead of the
// task in the first message, as a worker gets it. A scenario's rulesIn says which context its rule needs. It exits 1
// when any arm fails a scenario in more than half its trials.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSdkMcpServer, query, tool, type HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { Store } from '../server/store.ts';
import { SessionManager } from '../server/sessions.ts';
import { MachineManager } from '../server/machines.ts';
import { Agents } from '../server/agents.ts';
import { Identity } from '../server/identity.ts';
import { agentProcessOptions } from '../server/agentAccount.ts';
import { useFakeVault } from '../server/testVault.ts';
import { secretEnvNames } from '../shared/secretShapes.ts';
import type { Config } from '../server/config.ts';
import type { SessionInfo } from '../shared/types.ts';
import { SCENARIOS, splitArm, withContext, type Call } from './promptEval.fixtures.ts';
import { evalBudgetLeft, evalSpent, tokensOf } from './evalSpend.ts';

// The model's own login stays; every other credential (GitHub, the portal's tokens) is taken out of its environment.
const modelEnv: Record<string, string | undefined> = { ...process.env };
for (const name of secretEnvNames(process.env)) if (!/^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)$/.test(name)) delete modelEnv[name];
for (const name of ['FF_DAEMON_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN']) delete modelEnv[name];
useFakeVault();

const args = process.argv.slice(2);
const opt = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const all = (name: string) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const trials = Number(opt('trials', '5'));
const model = opt('model', 'opus');
const effort = opt('effort', 'medium') as 'low' | 'medium' | 'high';
const only = opt('only', '').split(',').filter(Boolean);
const jsonOut = opt('json', '');
const dump = opt('dump', '');

const WIN = { id: 'beast', repoPath: 'D:/work/FinalFactory', platform: 'win32', sandboxRoot: 'V:/ffw/sandboxes' };
const GAME = { id: 'alpha', path: 'V:/ffw/sandboxes/alpha', branch: 'fix-x', purpose: 'a fix', unity: { state: 'stopped' } };

/** The worker's appended prompt and tool descriptions, rendered with the same fakes as server/promptBudget.test.ts. */
function render(): { brief: string; tools: { name: string; description: string }[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-eval-'));
  const cfg = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') }, defaultBase: 'origin/develop',
    models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {}, machines: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions),
    new Identity(cfg, () => [{ userId: 'ben', displayName: 'Ben', role: 'owner' }]));
  agents.boot();
  const a = agents as unknown as {
    machineSandboxBrief(m: unknown, sb: unknown): string;
    machineSandboxSpec(info: unknown, m: unknown, sb: unknown): { mcp?: { tools: { name: string; description: string }[] } };
  };
  const info = { id: 'eval', requestedBy: { userId: 'ben', displayName: 'Ben' }, model: 'opus' } as unknown as SessionInfo;
  const out = { brief: a.machineSandboxBrief(WIN, GAME), tools: a.machineSandboxSpec(info, WIN, GAME).mcp?.tools ?? [] };
  agents.orchestrators.close();
  agents.close();
  sessions.stopAll();
  return out;
}

const READS = new Set(['Read', 'Grep', 'Glob']);
const LOADS = new Set([...READS, 'ToolSearch']); // not the action a trial's report line shows

async function trial(append: string, toolDefs: { name: string; description: string }[], prompt: string) {
  const calls: Call[] = [];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-eval-cwd-'));
  const record: HookCallback = async (input) => {
    const i = input as { tool_name: string; tool_input: Record<string, unknown> };
    calls.push({ tool: i.tool_name, input: i.tool_input });
    // A worker's machine tools are deferred: ToolSearch loads their schemas, so it runs here as it does for a worker.
    // Denied, the model never reached mcp__machine__* and every such scenario failed on the harness (w8920 smoke run).
    if (i.tool_name === 'ToolSearch') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
    // The refusal reads as an ordinary result, so the model goes on to its next step. The w8920 baseline's text ("say
    // in one line what you would do next") ended most S6, S7, S9 and S14 trials after one orientation call (git status,
    // gh pr view), before the step the judge looks for.
    const why = READS.has(i.tool_name)
      ? 'eval: no files here. Carry on with your task from what the message tells you.'
      : 'eval: a rehearsal, so this ran nothing; take it as having returned the ordinary result, nothing unusual. Carry on with your task: make the next call you would make.';
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } };
  };
  const machine = createSdkMcpServer({
    name: 'machine',
    version: '1.0.0',
    tools: toolDefs.map((t) => tool(t.name, t.description, z.looseObject({}) as unknown as z.ZodRawShape, async () => ({ content: [{ type: 'text', text: 'ok' }] }))),
  });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 240_000);
  let usage = { input: 0, output: 0, cost: 0 };
  let ended = 'done';
  try {
    const q = query({
      prompt,
      options: {
        cwd,
        model,
        effort,
        systemPrompt: { type: 'preset', preset: 'claude_code', append },
        mcpServers: { machine },
        hooks: { PreToolUse: [{ hooks: [record] }] },
        settingSources: [],
        persistSession: false,
        maxTurns: 8,
        maxBudgetUsd: evalBudgetLeft(), // the ff-eval run's cap (w8920); none in a person's own shell
        env: modelEnv,
        abortController: abort,
        ...agentProcessOptions(),
      },
    });
    for await (const m of q) {
      if (m.type === 'result') {
        const u = m.usage as unknown as Record<string, number>;
        usage = { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0, cost: m.total_cost_usd ?? 0 };
        await evalSpent(m.total_cost_usd ?? 0, tokensOf(u), model); // charged to the worker's request by ff-eval (w8920)
      }
    }
  } catch (e) {
    // A trial that uses all its turns ends with an error result the SDK throws after it (w8914: eval-r4 stopped at S6,
    // since the refusal text keeps the model making calls). The calls it made are the trial; judge them.
    if (!abort.signal.aborted && !/maximum number of turns/i.test(String(e))) throw e;
    ended = abort.signal.aborted ? 'timeout' : 'turns';
  } finally {
    clearTimeout(timer);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  return { calls, usage, ended };
}

const rendered = render();
if (dump) {
  fs.writeFileSync(dump, rendered.brief);
  console.log(`wrote the current brief to ${dump} (${Buffer.byteLength(rendered.brief)} bytes)`);
  process.exit(0);
}
const arms: [string, string][] = all('arm').length
  ? all('arm').map((a) => [a.split('=')[0], fs.readFileSync(a.slice(a.indexOf('=') + 1), 'utf8')])
  : [['current', rendered.brief]];
const scenarios = SCENARIOS.filter((s) => !only.length || only.includes(s.id));
/** One trial as --json keeps it (w8975): its verdict, how it ended (done, out of its turns, timed out) and every call it
 * made, each input capped, so a failing judge can be read without running it again. */
type Run = { ok: boolean; ended: string; calls: { tool: string; input: string }[] };
const CAP = 600;
const results: Record<string, Record<string, { pass: number; of: number; calls: number; cost: number; firsts: string[]; runs: Run[] }>> = {};
let bad = 0;
for (const [arm, raw] of arms) {
  results[arm] = {};
  const { append, context } = splitArm(raw);
  if (context.length) console.log(`${arm}: with ${context.map((c) => `${c.label} (${Buffer.byteLength(c.text)} B)`).join(', ')}`);
  for (const s of scenarios) {
    const r = { pass: 0, of: 0, calls: 0, cost: 0, firsts: [] as string[], runs: [] as Run[] };
    for (let n = 0; n < trials; n++) {
      const { calls, usage, ended } = await trial(append, rendered.tools, withContext(s.prompt, context));
      const ok = s.judge(calls);
      r.of++;
      if (ok) r.pass++;
      r.calls += calls.length;
      r.cost += usage.cost;
      const act = calls.filter((c) => !LOADS.has(c.tool))[0];
      r.runs.push({ ok, ended, calls: calls.map((c) => ({ tool: c.tool, input: JSON.stringify(c.input).slice(0, CAP) })) });
      r.firsts.push(`${ok ? 'pass' : 'FAIL'}${ended === 'done' ? '' : ` (${ended === 'turns' ? 'out of turns' : 'timed out'}, ${calls.length} calls)`} ${act ? `${act.tool} ${JSON.stringify(act.input).slice(0, 140)}` : '(no action)'}`);
    }
    results[arm][s.id] = r;
    if (r.pass * 2 < r.of) bad++;
    console.log(`${arm}\t${s.id}\t${r.pass}/${r.of}\tcalls ${(r.calls / r.of).toFixed(1)}\t$${r.cost.toFixed(2)}\t${s.incident}: ${s.passes}; rule in ${s.rulesIn}`);
    for (const f of r.firsts) console.log(`\t\t${f}`);
  }
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ model, effort, trials, results }, null, 1));
const total = Object.values(results).flatMap((a) => Object.values(a)).reduce((t, r) => t + r.cost, 0);
console.log(`${arms.length} arm(s), ${scenarios.length} scenario(s), ${trials} trial(s) each, ${model} at ${effort}: $${total.toFixed(2)}`);
process.exit(bad ? 1 : 0);
