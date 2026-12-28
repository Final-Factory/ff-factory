// The account pool setting's choices (AppSettings.pool; docs/vault.md section 4, "Whose accounts your work runs on"): one
// list for the Settings page, set_pool, account_settings, the log and the docs, so a value never means one thing in a tool
// and another on the page (w11462). No imports beyond types: the browser bundle and `node --test` both load it.

export const PORTAL_POOL = 'pool';
export const OWN_FIRST = 'own-first';
export const PIN_PREFIX = 'vault:';

export interface PoolChoice {
  /** What the page sends and set_pool takes. */
  value: string;
  /** What the page shows. */
  label: string;
  /** What it does, in a sentence. */
  meaning: string;
}

type Named = { userId: string; displayName: string };
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The choice a stored value is, as the page shows it. No value, "self" (what the setting was before w10804) and the
 * person's own login are all the portal pool.
 */
export function poolValue(stored: string | null | undefined, person: string): string {
  const v = stored?.trim();
  if (!v || same(v, PORTAL_POOL) || same(v, 'self') || same(v, person)) return PORTAL_POOL;
  if (same(v, OWN_FIRST)) return OWN_FIRST;
  if (v.toLowerCase().startsWith(PIN_PREFIX)) return v.slice(PIN_PREFIX.length).trim() ? `${PIN_PREFIX}${v.slice(PIN_PREFIX.length).trim()}` : PORTAL_POOL;
  return v;
}

/** `person`'s stored choice in AppSettings.pool (keys compare without case). */
export function poolValueOf(pools: Readonly<Record<string, string>> | undefined, person: string): string {
  return poolValue(Object.entries(pools ?? {}).find(([k]) => same(k, person))?.[1], person);
}

/** A person's pool setting in one project that is not the main portal's (w11685): both values in poolValue's form. */
export interface KeptPool {
  person: string;
  here: string;
  main: string;
}

/** One project as the main portal's Settings page lists it: the two values, or why it could not say. */
export type ProjectPool = { id: string; name: string } & ({ here: string; main: string; error?: undefined } | { error: string });

/** Each person whose setting in this project is another than the main portal's (`main`: what it last sent). */
export function keptPools(here: Readonly<Record<string, string>> | undefined, main: Readonly<Record<string, string>>): KeptPool[] {
  const people = new Map([...Object.keys(main), ...Object.keys(here ?? {})].map((k) => [k.toLowerCase(), k] as const));
  return [...people.values()].map((person) => ({ person, here: poolValueOf(here, person), main: poolValueOf(main, person) })).filter((k) => !same(k.here, k.main));
}

/** One value (poolValue's form) with its label and meaning. `kind`: a pinned account's, for the company in its label. */
export function poolChoice(value: string, people: readonly Named[] = [], accounts: readonly { name: string; kind: string }[] = []): PoolChoice {
  if (value === PORTAL_POOL) return { value, label: 'Portal pool (shared accounts)', meaning: 'every account that serves them, their own and the shared ones, whichever has the most room' };
  if (value === OWN_FIRST) return { value, label: 'Use my own accounts first', meaning: 'every account of their own, whatever model it runs, until none has room; only then the shared ones' };
  if (value.startsWith(PIN_PREFIX)) {
    const name = value.slice(PIN_PREFIX.length);
    const kind = accounts.find((a) => same(a.name, name))?.kind;
    return { value, label: `Pin: ${name}${kind ? ` (${kind === 'antigravity' ? 'Google' : 'Claude'})` : ''}`, meaning: 'that one account' };
  }
  const who = people.find((p) => same(p.userId, value))?.displayName ?? value;
  return { value, label: `${who}’s pool`, meaning: `${who}'s accounts, with ${who}'s limits` };
}

/**
 * The choices `person`'s Settings page offers, in its order: own-first when they have an account of their own, each other
 * person with one, each account they may pin, and what is set now even when it would not be offered.
 */
export function poolChoices(person: string, o: { people?: readonly (Named & { hasPool: boolean })[]; accounts?: readonly { name: string; kind: string }[]; now?: string }): PoolChoice[] {
  const people = o.people ?? [];
  const accounts = o.accounts ?? [];
  const now = o.now ?? PORTAL_POOL;
  const values = [
    PORTAL_POOL,
    ...(now === OWN_FIRST || people.some((p) => same(p.userId, person) && p.hasPool) ? [OWN_FIRST] : []),
    ...people.filter((p) => !same(p.userId, person) && (p.hasPool || same(p.userId, now))).map((p) => p.userId),
    ...accounts.map((a) => `${PIN_PREFIX}${a.name}`),
  ];
  if (!values.some((v) => same(v, now))) values.push(now);
  return values.map((v) => poolChoice(v, people, accounts));
}

/** A choice in a log line or an answer: `"Portal pool (shared accounts)" (pool)`. */
export const poolText = (c: PoolChoice): string => `"${c.label}" (${c.value})`;

/**
 * Whose accounts a pool preference names, inside a sentence ("runs on …", "… is used up"): `pool` as Agents.poolOf gives it
 * (the person's own login for the portal pool). `named`: the sentence has named the person already. Never "own-first's pool", as if the choice were a person.
 */
export function poolWords(pool: string | undefined, person: string | undefined, named = false): string {
  if (!pool) return "nobody's pool";
  const v = poolValue(pool, person ?? '');
  const whose = person && !named ? `${person}'s` : 'their';
  if (v === PORTAL_POOL) return person && !named ? `the portal pool for ${person}` : 'the portal pool';
  if (v === OWN_FIRST) return `${whose} own accounts first`;
  if (v.startsWith(PIN_PREFIX)) return `the account ${whose} setting pins, ${v.slice(PIN_PREFIX.length)}`;
  return `${v}'s Claude pool`;
}

/** The main portal, as the Account pool setting's "where" names it (PrefChange.where, w11736). */
export const MAIN_PORTAL = 'the main portal';

/** "Lothsahn on the Settings page", "Lothsahn's orchestrator (set_pool), in Lens Scout": who made a change, by what and where. */
export function sourceText(s: { name: string; via: string; where?: string }): string {
  if (s.via === 'hub') return 'the hub (their setting on the main portal)';
  return `${s.via === 'page' ? `${s.name} on the Settings page` : `${s.name}'s orchestrator (${s.via})`}${s.where ? `, in ${s.where}` : ''}`;
}
