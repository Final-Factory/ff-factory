// Cheap reader-critic pass before a decision card is shown to a person (w9238).
// Mirrors server/masterRouter.ts: one tool-less Agent SDK turn on `haiku` (~$0.0005/card, 15 s timeout), fail-open on
// model/timeout errors, skipped for probe logins, and capped at 2 refusals per question stem so an author never loops.
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Ask } from '../shared/ask.ts';
import { CARD_CRITIC_MODEL, CARD_CRITIC_SYSTEM, cardCriticPrompt, parseCardCritic, type CardCriticVerdict } from '../shared/cardCritic.ts';
import type { ModelTok } from '../shared/spend.ts';
import { agentProcessOptions } from './agentAccount.ts';
import type { Config } from './config.ts';
import { isProbeLogin } from './probeChat.ts';
import { poolRunEnv } from './secrets.ts';

export type CardCriticModel = (prompt: string, login: string) => Promise<string>;
export type CardCriticSpendHook = (usd: number, models: ModelTok, login: string, account?: string) => void;

const CRITIC_TIMEOUT_MS = 15_000;
const MAX_REFUSALS_PER_QUESTION = 2;

export function sdkCardCritic(
  cfg: Pick<Config, 'dataDir' | 'claudeExecutable'>,
  model = CARD_CRITIC_MODEL,
  onSpend?: CardCriticSpendHook,
): CardCriticModel {
  return async (prompt, login) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), CRITIC_TIMEOUT_MS);
    timer.unref();
    try {
      const run = poolRunEnv({ role: 'orchestrator', personId: login });
      const q = query({
        prompt,
        options: {
          cwd: cfg.dataDir,
          model,
          systemPrompt: CARD_CRITIC_SYSTEM,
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
        if (m.subtype !== 'success') throw new Error(`card critic turn ended ${m.subtype}`);
        return m.result;
      }
      throw new Error('card critic gave no result');
    } finally {
      clearTimeout(timer);
    }
  };
}

export class CardCritic {
  private readonly model: CardCriticModel;
  private readonly log: (line: string) => void;
  private readonly refusals = new Map<string, number>();

  constructor(model: CardCriticModel, log: (line: string) => void = (l) => console.warn(l)) {
    this.model = model;
    this.log = log;
  }

  /**
   * Review `ask` as the person would before showing it. Returns `{ ok: true }` or `{ ok: false, reason }`.
   * Fails open on model errors/timeouts and skips probe logins; caps refusals at 2 per session+question key.
   */
  async review(sessionId: string, login: string, ask: Pick<Ask, 'question' | 'about' | 'options'>): Promise<CardCriticVerdict> {
    if (isProbeLogin(login)) return { ok: true };
    const key = `${sessionId}\n${ask.question.slice(0, 80).toLowerCase()}`;
    const prev = this.refusals.get(key) ?? 0;
    if (prev >= MAX_REFUSALS_PER_QUESTION) return { ok: true };
    try {
      const raw = await this.model(cardCriticPrompt(ask), login);
      const verdict = parseCardCritic(raw);
      if (!verdict.ok) {
        this.refusals.set(key, prev + 1);
        if (this.refusals.size > 400) this.refusals.delete(this.refusals.keys().next().value!);
      }
      return verdict;
    } catch (e) {
      this.log(`card critic for ${login}: ${(e as Error).message}`);
      return { ok: true };
    }
  }
}
