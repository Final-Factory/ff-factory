// The master view's router at the hub (w8925, docs/master-view.md §3): `POST /api/master/route`. The projects come from the
// caller's own grants (projects.tabsFor), never from the body, so it can name only projects they hold; the body gives only
// the message and the recent titles the page read from each project's /api/for-me. A name in the message decides without
// the model; otherwise one tool-less Agent SDK turn on the caller's own vault pool, as bugThreads.ts sdkJudge.
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Config } from './config.ts';
import { poolRunEnv } from './secrets.ts';
import { agentProcessOptions } from './agentAccount.ts';
import { isProbeLogin } from './probeChat.ts';
import { parseRoute, quickRoute, routePrompt, ROUTE_SYSTEM, type RouteAnswer, type RouteProject } from '../shared/masterRoute.ts';
import type { ModelTok } from '../shared/spend.ts';

/** The model's call: the prompt to its text. `login` pays for it. */
export type RouteModel = (prompt: string, login: string) => Promise<string>;
/** w9226: optional hook to record each router turn's real Claude usage in SpendStore. */
export type RouteSpendHook = (usd: number, models: ModelTok, login: string, account?: string) => void;

/** The model the router runs on (a small fast one: it answers one JSON line). */
export const ROUTER_MODEL = 'haiku';
/** w8939: the router's answer to a probe login past the rules: no model asked, so the panel asks (and leans to the portal). */
export const PROBE_WHY = 'A probe login asks no model (it never takes a vault token): pick the portal or a project.';
/** A person's router calls a minute; past it the view asks with buttons instead. */
export const ROUTES_PER_MINUTE = 20;

export function sdkRouteModel(cfg: Pick<Config, 'dataDir' | 'claudeExecutable'>, model = ROUTER_MODEL, onSpend?: RouteSpendHook): RouteModel {
  return async (prompt, login) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 60_000);
    timer.unref();
    try {
      const run = poolRunEnv({ role: 'orchestrator', personId: login });
      const q = query({
        prompt,
        options: {
          cwd: cfg.dataDir,
          model,
          systemPrompt: ROUTE_SYSTEM,
          tools: [],
          allowedTools: [],
          settingSources: [],
          persistSession: false,
          maxTurns: 1,
          env: run.env,
          abortController: abort,
          ...agentProcessOptions(),
          ...(cfg.claudeExecutable ? { pathToClaudeCodeExecutable: cfg.claudeExecutable } : {}),
        },
      });
      for await (const m of q) {
        if (m.type !== 'result') continue;
        if (onSpend) {
          const models: ModelTok = {};
          for (const [k, u] of Object.entries(m.modelUsage ?? {})) {
            if (!u) continue;
            models[k] = { in: u.inputTokens ?? 0, out: u.outputTokens ?? 0, cr: u.cacheReadInputTokens ?? 0, cw: u.cacheCreationInputTokens ?? 0, usd: u.costUSD ?? 0 };
          }
          onSpend(m.total_cost_usd ?? 0, models, login, run.account);
        }
        if (m.subtype !== 'success') throw new Error(`the router's turn ended ${m.subtype}`);
        return m.result;
      }
      throw new Error('the router gave no result');
    } finally {
      clearTimeout(timer);
    }
  };
}

export class MasterRouter {
  private calls = new Map<string, number[]>();
  private model: RouteModel;
  private log: (line: string) => void;
  private now: () => number;
  constructor(model: RouteModel, log: (line: string) => void = (l) => console.warn(l), now: () => number = Date.now) {
    this.model = model;
    this.log = log;
    this.now = now;
  }

  /**
   * Route `text` for `login` among `held` (their grants: id and name), with `recent` titles per project from the body
   * (only ids they hold are read; the rest is ignored). Never throws for the model: a failure is "not sure".
   */
  async route(login: string, text: string, held: readonly { id: string; name: string; portal?: boolean }[], recent: unknown): Promise<RouteAnswer> {
    const r = recent && typeof recent === 'object' ? (recent as Record<string, unknown>) : {};
    const projects: RouteProject[] = held.map((p) => {
      const list = Object.hasOwn(r, p.id) ? r[p.id] : undefined;
      return { id: p.id, name: p.name, ...(p.portal ? { portal: true } : {}), recent: Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(0, 5).map((s) => s.slice(0, 140)) : [] };
    });
    // w8936: the panel offers the portal as a choice of its own, for whoever holds it.
    const hub = projects.find((p) => p.portal)?.id;
    const withPortal = (a: RouteAnswer): RouteAnswer => (hub ? { ...a, portal: hub } : a);
    const quick = quickRoute(text, projects);
    if (quick) return withPortal(quick);
    // w8939: a probe login (fffctl user probe) never runs the model: that would take a token from the vault for it.
    if (isProbeLogin(login)) return withPortal({ projects: [], sure: false, why: PROBE_WHY, by: 'none' });
    if (!this.allow(login)) return withPortal({ projects: [], sure: false, why: 'Too many messages to route this minute: pick the project.', by: 'none' });
    try {
      return withPortal(parseRoute(await this.model(routePrompt(text, projects), login), projects));
    } catch (e) {
      this.log(`master router for ${login}: ${(e as Error).message}`);
      return withPortal({ projects: [], sure: false, why: 'The router could not tell: pick the project.', by: 'none' });
    }
  }

  private allow(login: string): boolean {
    const t = this.now();
    const recent = (this.calls.get(login) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= ROUTES_PER_MINUTE) return false;
    recent.push(t);
    this.calls.set(login, recent);
    return true;
  }
}
