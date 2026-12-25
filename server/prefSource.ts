// Who last changed a person's own setting, when, and by which route or tool (w11462). Settings the page and an orchestrator's
// tool both change keep a PrefChange beside the value (AppSettings.prefChanges), so a tool can answer what it replaced and
// never undoes a newer choice the person made on their page (prefGuard).
import type { AppSettings, PrefChange, PrefKind } from '../shared/types.ts';

/** Who makes a change: `via` is the page, a tool's name, or "hub" (a project cell taking the hub's value). */
export type PrefSource = Pick<PrefChange, 'by' | 'name' | 'via'>;

/** A change on the signed-in person's own page. */
export const onPage = (who: { userId: string; displayName: string }): PrefSource => ({ by: who.userId, name: who.displayName, via: 'page' });
/** A change by a person's orchestrator (or an /mcp client acting for them), through `tool`. */
export const byTool = (who: { userId: string; displayName: string }, tool: string): PrefSource => ({ by: who.userId, name: who.displayName, via: tool });

/** "Lothsahn on the Settings page", "Lothsahn's orchestrator (set_pool)". */
export function sourceText(s: PrefSource): string {
  if (s.via === 'page') return `${s.name} on the Settings page`;
  if (s.via === 'hub') return "the hub (their setting on the main portal)";
  return `${s.name}'s orchestrator (${s.via})`;
}

const keyOf = (kind: PrefKind, person: string) => (kind === 'dispatcher' ? 'dispatcher' : `${kind}:${person.toLowerCase()}`);

export const prefChangeOf = (s: Pick<AppSettings, 'prefChanges'>, kind: PrefKind, person: string): PrefChange | undefined => s.prefChanges?.[keyOf(kind, person)];

/** The records with this change added, for store.putSettings in the same patch as the value. */
export function withPrefChange(s: Pick<AppSettings, 'prefChanges'>, kind: PrefKind, person: string, src: PrefSource, was: string, at: string): NonNullable<AppSettings['prefChanges']> {
  return { ...s.prefChanges, [keyOf(kind, person)]: { at, by: src.by, name: src.name, via: src.via, was } };
}

/** The records without a deleted login's. */
export const withoutPerson = (r: NonNullable<AppSettings['prefChanges']>, person: string): NonNullable<AppSettings['prefChanges']> =>
  Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith(`:${person.toLowerCase()}`)));

const when = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/** "set by Lothsahn on the Settings page at 2026-12-24 15:43 UTC (before: …)". */
export function changeText(c: PrefChange | undefined): string {
  return c ? `set by ${sourceText(c)} at ${when(c.at)} (before that: ${c.was})` : 'who set it and when was not recorded (set before FF Factory kept that, or never changed)';
}

/** How long a page change stands against anything but typed words, even when a card was asked after it. */
export const PAGE_CHANGE_HOLDS_MS = 24 * 3_600_000;

/** The person's message a call acts on: when it was sent, and for a click on a card (or a reaction) when that was asked. */
export interface ActsOn {
  at: string;
  /** Typed by them: not a click on a card's option, nor a reaction. */
  typed: boolean;
  askedAt?: string;
}

/**
 * Why a tool may not change this setting now, else undefined. The person's own page change (or a value nobody recorded)
 * stands against a call that acts on something older, and against anything but their typed words for its first day.
 * `quoted`: their typed message holding the `words` the call quotes. `ownPerson`: the setting is the caller's person's own.
 */
export function prefGuard(o: { change: PrefChange | undefined; chosen: boolean; acts: ActsOn | undefined; quoted: ActsOn | undefined; ownPerson: boolean; now: number }): string | undefined {
  const c = o.change;
  if (c ? c.via !== 'page' && c.via !== 'hub' : !o.chosen) return undefined;
  const set = c ? Date.parse(c.at) : 0;
  const basis = o.acts && Date.parse(o.acts.askedAt ?? o.acts.at);
  if (c && basis !== undefined && basis > set && o.now - set > PAGE_CHANGE_HOLDS_MS) return undefined;
  if (o.ownPerson && o.quoted?.typed && Date.parse(o.quoted.at) > set) return undefined;
  if (!o.ownPerson) return 'it is their own choice: they change it on their Settings page or through their own orchestrator';
  return c
    ? `what passes is a message they typed after ${when(c.at)} that asks for this change, quoted verbatim in \`words\`; a click on a card, or a message from before their change, does not`
    : 'what passes is a message they typed that asks for this change, quoted verbatim in `words`; a click on a card does not';
}
