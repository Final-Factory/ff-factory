// A usage gate's account (w643, w1109, w1126; docs/orchestrators.md "Waiting, Queued, Blocked"): which vault pool a usage
// blocker's ref names, whether that pool can serve a worker now, and when its hold lifts on its own.
//
// w1126: on 2026-10-12 the dispatcher blocked w1116, w1117, w1118 and w1124 on ref "vault-lothsahn-1" (the vault name, as the
// pool's own banner words it), while the gate matched only the full label "vault-lothsahn-1 …EAAA". The check answered
// "unknown" for two hours after the pool had room again, and would have for its 8-day stuck limit. So a ref is matched by the
// token's label, its bare name, its person or "<person>'s pool", and the ledger keeps the label it resolved to.
import { firstFree, type PoolView } from './tokenPool.ts';

/** A pooled token as the gate reads it: its vault name and last four, whether a new worker would get it now, its state. */
export interface GatePoolToken {
  name: string;
  last4: string;
  priority: boolean;
  view: Pick<PoolView, 'state' | 'until'>;
}

/** What a usage gate's ref names: its pool's person, the ref as the ledger keeps it, whether the pool serves, when it frees. */
export interface UsagePool {
  person: string;
  /** The token's label ("vault-lothsahn-1 …EAAA"): the matched token's, or for a person their pool's first. */
  ref: string;
  serves: boolean;
  /** When the first of its tokens' limits lifts on its own (ISO), while it does not serve. */
  until?: string;
}

/** A ref compared loosely: any case, spaces collapsed, "..." as the label's "…". */
const loose = (s: string) => s.trim().toLowerCase().replace(/\.\.\./g, '…').replace(/\s+/g, ' ');

/** "lothsahn's pool", "lothsahn's Claude pool", "lothsahn's Claude token pool" → "lothsahn". */
const POOL_OF = /^(.+?)['’]s (?:claude )?(?:token )?pool$/;

/**
 * The pool a usage gate's ref names (w1126): a vault token's label ("vault-lothsahn-1 …EAAA"), its bare name
 * ("vault-lothsahn-1"), its person ("lothsahn") or "<person>'s pool"; undefined when none does.
 */
export function poolForRef(ref: string, pools: Iterable<[string, readonly GatePoolToken[]]>): UsagePool | undefined {
  const n = loose(ref);
  if (!n) return undefined;
  const person = POOL_OF.exec(n)?.[1] ?? n;
  const all = [...pools].filter(([, list]) => list.length);
  const answer = (who: string, list: readonly GatePoolToken[], t: GatePoolToken): UsagePool => {
    const serves = list.some((x) => x.priority);
    const until = serves ? undefined : firstFree(list.map((x) => x.view as PoolView));
    return { person: who, ref: `${t.name} …${t.last4}`, serves, ...(until ? { until } : {}) };
  };
  for (const [who, list] of all) {
    const t = list.find((x) => loose(`${x.name} …${x.last4}`) === n || loose(x.name) === n);
    if (t) return answer(who, list, t);
  }
  for (const [who, list] of all) if (who.toLowerCase() === person) return answer(who, list, list[0]);
  return undefined;
}

/** What the gate asks besides the pools by owner (w11701): the accounts one person's work may run on, and the other providers. */
export interface GateFacts {
  /** Every owner's pool, which a ref is looked up in. */
  pools: () => Iterable<[string, readonly GatePoolToken[]]>;
  /** The Claude accounts a worker of `person`'s may run on now, on `machineId` when it is known: their pool setting's, as granted (index.ts personPool). */
  personPool: (person: string, machineId?: string) => readonly GatePoolToken[];
  /** The Claude accounts `person`'s pool setting offers, whatever role or machine each is granted to. */
  offered: (person: string) => readonly GatePoolToken[];
  /** w9590: whether another provider has room for a person's work; `ownPool`: from their own sign-ins, whatever their setting. */
  otherProvider: (person: string, o: { ownPool?: boolean }) => boolean;
}

/** Whose work a usage gate holds: its person, and the machine of the worker its end resumes (Orchestrators.gateWho). */
export interface GateWho {
  person: string;
  machineId?: string;
}

/** A vault token's label as a gate keeps it, "vault-ben-1 …nQAA": the name in it. */
const LABEL = /^(\S+) …\S{4}$/;

/**
 * The pool a gate's ref names, answered for the person whose work waits (w11701): `serves` and `until` are those of the
 * accounts THEIR pool setting offers, not of the named account's owner, so a worker of ann's that stopped on bo's shared
 * account waits for an account ann's work may use.  A token rotated since (its last
 * four changed) is found by its name. With no person it is poolForRef's answer, the owner's pool.
 */
export function gatePool(ref: string, who: GateWho | undefined, d: Pick<GateFacts, 'pools' | 'personPool'>): UsagePool | undefined {
  const pools = [...d.pools()];
  const p = poolForRef(ref, pools);
  if (!who) return p;
  const name = LABEL.exec(loose(ref))?.[1];
  const named = p ?? (name ? poolForRef(name, pools) : undefined);
  if (!named) return undefined;
  const list = d.personPool(who.person, who.machineId);
  const serves = list.some((t) => t.priority);
  const until = serves ? undefined : firstFree(list.map((t) => t.view as PoolView));
  return { person: named.person, ref: named.ref, serves, ...(until ? { until } : {}) };
}

/**
 * gatePool for a change of pool setting (Orchestrators.poolChanged), with `theirs`: whether the named account is one the
 * person's setting offers. Its grants are not read: an account narrowed to another computer is no change of their setting.
 */
export function usagePoolOf(ref: string, who: GateWho | undefined, d: Pick<GateFacts, 'pools' | 'personPool' | 'offered'>): (UsagePool & { theirs?: boolean }) | undefined {
  const p = gatePool(ref, who, d);
  return p && who ? { ...p, theirs: d.offered(who.person).some((t) => `${t.name} …${t.last4}` === p.ref) } : p;
}

/** Whether work blocked on the usage gate `ref` may go on now, for `who` (gatePool); undefined when the ref names no vault pool. */
export function gateServes(ref: string, who: GateWho | undefined, d: GateFacts): boolean | undefined {
  const p = gatePool(ref, who, d);
  // A token disabled or removed since is in no pool: what the person's work may use still decides, else the gate waits out its 8 days.
  if (!p && who && LABEL.test(loose(ref))) return d.personPool(who.person, who.machineId).some((t) => t.priority) || d.otherProvider(who.person, {});
  if (!p) return undefined;
  // w9590: a request blocked on a Claude pool's usage limit can go on with any other configured provider with room.
  return p.serves || (who ? d.otherProvider(who.person, {}) : d.otherProvider(p.person, { ownPool: true }));
}
