// Cheap reader-critic prompt and JSON parser for decision cards (w9238).
// Reads ONLY what the person sees on the card (question, about, still captions, options) and checks whether they can
// decide from the card alone without opening anything else. Pure module (no server/UI imports) so `node --test` loads it.
import { splitMedia, type Ask } from './ask.ts';

/** Small, fast model for the card reader-critic (same tier as server/masterRouter.ts ROUTER_MODEL). */
export const CARD_CRITIC_MODEL = 'haiku';

export const CARD_CRITIC_SYSTEM = `You are a strict reader-critic checking a decision card before a busy game developer sees it.
You see ONLY the card — no chat history, no pull request, no report.
Decide whether the person can answer the card with one click from the card alone.

Fail the card (ok: false) ONLY for concrete, actionable gaps:
1. Bundled decisions: asks about two separate changes/settings/features in one card (should be split into two cards).
2. Visual card missing cues: has stills/clips, but never tells the person what visual detail to look at or which side is which in a comparison.
3. Missing option cost/impact: a visual, graphics, performance, or trade-off card where an option does not say what it changes and what it costs/saves (or "not measured" / "no change").
4. Unclear or bloated: missing essential context to decide, or carries internal jargon/history/clutter that doesn't help decide.

Pass the card (ok: true) if a person who has read nothing else can understand the one decision and pick an option confidently. Do not nitpick phrasing on clear, short cards.

Reply with ONE JSON line only, no markdown fences:
{"ok":true}
or
{"ok":false,"reason":"<one plain sentence saying what is missing or extra>"}`;

export interface CardCriticVerdict {
  ok: boolean;
  reason?: string;
}

/** Render only what the person sees on the card into the critic's prompt. */
export function cardCriticPrompt(ask: Pick<Ask, 'question' | 'about' | 'options'>): string {
  const q = splitMedia(ask.question);
  const lines: string[] = [`Question: ${q.text}`];
  if (ask.about) lines.push(`About: ${ask.about}`);
  if (q.media.length) {
    lines.push('Stills/clips on question:');
    for (const m of q.media) lines.push(`- caption: "${m.alt || '(none)'}" (${m.url.split(/[\\/]/).pop() ?? m.url})`);
  }
  lines.push('Options:');
  for (const [i, o] of ask.options.entries()) {
    const d = splitMedia(o.description ?? '');
    lines.push(`${i + 1}. ${o.label}${o.recommended ? ' [Recommended]' : ''} — ${d.text || '(no description)'}`);
    for (const m of d.media) lines.push(`   still caption: "${m.alt || '(none)'}" (${m.url.split(/[\\/]/).pop() ?? m.url})`);
  }
  lines.push('\nCan the person decide from this card alone? Reply with one JSON line.');
  return lines.join('\n');
}

/** Parse the critic model's JSON answer; fails open ({ ok: true }) on unparseable output so a flaky model never blocks a card. */
export function parseCardCritic(raw: string): CardCriticVerdict {
  const trimmed = (raw ?? '').trim();
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (!match) return { ok: true };
  try {
    const parsed = JSON.parse(match[0]) as { ok?: unknown; reason?: unknown };
    if (parsed.ok === false) {
      const reason = typeof parsed.reason === 'string' ? parsed.reason.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      return reason ? { ok: false, reason } : { ok: true };
    }
    return { ok: true };
  } catch {
    return { ok: true };
  }
}
