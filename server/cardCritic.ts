// Cheap reader-critic pass before a decision card is shown to a person (w9238).
// One tool-less turn on the person's own runtime (server/helperRun.ts; `haiku` on Claude, ~$0.0005/card; 15 s timeout), fail-open on
// model/timeout errors, skipped for probe logins, and capped at 2 refusals per question stem so an author never loops.
import type { Ask } from '../shared/ask.ts';
import { CARD_CRITIC_MODEL, CARD_CRITIC_SYSTEM, cardCriticPrompt, parseCardCritic, type CardCriticVerdict } from '../shared/cardCritic.ts';
import type { Config } from './config.ts';
import { helperTurn, type HelperDeps, type HelperSpend } from './helperRun.ts';
import { isProbeLogin } from './probeChat.ts';

export type CardCriticModel = (prompt: string, login: string) => Promise<string>;

const CRITIC_TIMEOUT_MS = 15_000;
const MAX_REFUSALS_PER_QUESTION = 2;

export function sdkCardCritic(cfg: Pick<Config, 'dataDir' | 'claudeExecutable'>, deps: HelperDeps, onSpend?: HelperSpend, claudeModel = CARD_CRITIC_MODEL): CardCriticModel {
  return (prompt, login) => helperTurn(cfg, deps, { role: 'card-critic', login, claudeModel, system: CARD_CRITIC_SYSTEM, prompt, timeoutMs: CRITIC_TIMEOUT_MS, onSpend });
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
