import { createCipheriv, createDecipheriv, createHash, createPrivateKey, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkObject, readJsonDurable } from './durable.ts';
import { fileKey, forgetKey } from './fileStamps.ts';
import { saveJsonSoon } from './writeLane.ts';
import { withFileLock, writeJsonOwned } from './machineTokens.ts';
import type { AgyQuotaGroup, PlanUsage, VaultEntryMeta, VaultKind, VaultRole, VaultShare, VaultStatus, WorkItem } from '../shared/types.ts';
import { isCargoRepo } from '../shared/capacity.ts';
import { repoSlugOf } from '../shared/portalWork.ts';
import { POOL_DEFAULTS, pickAgyPool, pickPool, rankPoolTokens, reserveOf, usable, type AgyPoolAccount, type AgyPoolPick, type AgyPoolView, type PoolLimits, type PoolToken, type PoolView } from './tokenPool.ts';

/**
 * The token vault (docs/vault.md, w512): the secrets worker runs need, kept by the portal, encrypted value by value with a
 * key that lives outside the data folder, and handed to each run as environment variables in its launch spec. A value is
 * never shown back: everything that lists the vault shows a fingerprint and the last four characters.
 */

export type { VaultEntryMeta, VaultKind, VaultRole, VaultShare, VaultStatus } from '../shared/types.ts';
export const VAULT_KINDS: readonly VaultKind[] = ['claude', 'github', 'env', 'github-app', 'gemini', 'antigravity'];
export const VAULT_ROLES: readonly VaultRole[] = ['workers', 'standing', 'releases'];
/**
 * Variables no agent's environment gets, whatever their entry's roles (w5551): the Steam build account's credential. The
 * portal reads them only for the daemon's steam_upload job (releaseSecrets), which passes them to ffsteam.py alone. Their
 * entries belong to the `releases` role; one still granted to `workers` (w1639's) is read for the job too, and never given
 * to a run.
 */
// FFSTEAM_ACCOUNT (w5640): the build account's name, which steam_upload's install writes into config.json; a setting, never
// a name in code (lothsahn, w1639), and kept from runs like the password.
export const DAEMON_ONLY_ENV: readonly string[] = ['FFSTEAM_PASSWORD', 'FFSTEAM_GUARD_SECRET', 'FFSTEAM_GUARD_CODE', 'FFSTEAM_ACCOUNT'];
export const daemonOnly = (name: string | undefined) => !!name && DAEMON_ONLY_ENV.includes(name.toUpperCase());

interface Sealed {
  iv: string;
  tag: string;
  ct: string;
}

interface VaultEntry extends VaultEntryMeta {
  sealed: Sealed;
  /** Which key sealed it (a hash prefix of the key): after a new key, the entries sealed with the old one are named, and rotating one re-seals it. */
  keyId: string;
  /**
   * w11675: the fingerprints of this entry's earlier values, oldest first, so a process started before a rotation is still
   * known to run on this account (`currentKey`). An Antigravity sign-in gets a new value by itself whenever Google refreshes
   * it. Hash prefixes only, never a value, and left out of every listing (`meta`).
   */
  former?: string[];
}

/** A session's account key that names a vault entry (SessionInfo.account, usage.ts accountKeyOf). */
const ACCOUNT_KEY = /^(token|agy):([0-9a-f]{12})$/;

/** How many earlier fingerprints an entry keeps: over a week even with a new value at every quota check. */
const FORMER_MAX = 2000;

/** Give `e` the fingerprint of its new value and remember the one it had (w11675). */
function refingerprint(e: VaultEntry, fp: string) {
  if (e.fingerprint === fp) return;
  e.former = [...(e.former ?? []).filter((x) => x !== fp && x !== e.fingerprint), e.fingerprint].slice(-FORMER_MAX);
  e.fingerprint = fp;
}

/** Another email is another account: what ran on the earlier values does not run on this one (w11675). */
function forgetOtherAccount(e: VaultEntry, email: string | undefined, was = e.email) {
  if (was && email && !same(was, email)) delete e.former;
}

/**
 * w9741: a deletion record kept in vault.json when a local entry is removed (DELETE /api/vault/<name> or fffctl vault remove).
 * `fffctl vault export --deleted` lists these (metadata only, never values) so the FFBox host's vault-pull / vault-sync
 * removes its matching host copy instead of resurrecting the deleted entry. Cleared when the name is added again.
 */
export interface VaultTombstone {
  at: string;
  fingerprint: string;
  kind: VaultKind;
  owner?: string;
}

interface VaultFile {
  version: 1;
  entries: VaultEntry[];
  deleted?: Record<string, VaultTombstone>;
}

/** w10138: persisted per-session Claude account picks (vault-picks.json), kept outside vault.json so picks never rewrite secrets. */
interface VaultPicksFile {
  version: 1;
  picks: Record<string, string>;
}

/** The systemd credential the portal's unit loads (deploy/vm/guest/units/fff-portal.service, LoadCredential). */
export const VAULT_CREDENTIAL = 'fff-vault-key';
export const VAULT_FILE = 'vault.json';
export const VAULT_PICKS_FILE = 'vault-picks.json';
const MAX_LAST_PICKS = 5000;

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MACHINE = /^[a-z0-9][a-z0-9-]*$/;
const OAUTH = /^sk-ant-oat01-[A-Za-z0-9_-]{40,}$/;
/** A Google AI Studio API key (w8013): "AIza" and 35 more characters (measured on a live key, 39 in all). */
const GEMINI = /^AIza[0-9A-Za-z_-]{35}$/;

/**
 * An Antigravity CLI sign-in (w8013, kind antigravity): the files `agy` wrote under its HOME when a person signed in with
 * Google on the portal (server/agySignIn.ts), as one compact JSON value `{"v":1,"files":{"<path under HOME>":"<base64>"}}`.
 * Each path stays under .gemini/ or .config/antigravity/, with no `..`; at most 8 files and 48 KB in all.
 */
export const AGY_BUNDLE_MAX = 48 * 1024;
export const AGY_FILE_PATH = /^(\.gemini\/|\.config\/antigravity\/)[A-Za-z0-9._\/-]{1,160}$/;
export function agyBundleProblem(value: string): string | undefined {
  const bad = 'not an Antigravity CLI sign-in (it is made by the portal\'s "Sign in with Google" on the vault page)';
  if (value.length > AGY_BUNDLE_MAX || /\s/.test(value)) return bad;
  let b: unknown;
  try {
    b = JSON.parse(value);
  } catch {
    return bad;
  }
  const files = (b as { v?: unknown; files?: unknown })?.files;
  if ((b as { v?: unknown }).v !== 1 || !files || typeof files !== 'object' || Array.isArray(files)) return bad;
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length < 1 || entries.length > 8) return bad;
  for (const [rel, data] of entries) {
    if (!AGY_FILE_PATH.test(rel) || rel.split('/').some((p) => p === '..' || p === '.' || p === '')) return bad;
    if (typeof data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return bad;
  }
  return undefined;
}
/**
 * w9028 (lothsahn: "let's change the storage so all subscriptions are stored in the same way"): the kinds that are a
 * person's plan subscriptions. Both live in vault.json as ordinary entries, sealed with the one key, owned by a person and
 * listed in that person's pool (Vault.subscriptions); there is no second store for either.
 */
export const SUBSCRIPTION_KINDS = ['claude', 'antigravity'] as const;
export type SubscriptionKind = (typeof SUBSCRIPTION_KINDS)[number];

/**
 * w9028: config orchestrator.agySignIn as claudeAccounts writes a pin: "vault:<entry name>", "pool:<login>", or a bare entry
 * name (w8996's form, the same as "vault:<name>"). Undefined when it is none of them.
 */
export function parseAgyPin(pin: string): { name?: string; pool?: string } | undefined {
  const v = pin.trim();
  if (v.startsWith('pool:')) {
    const pool = v.slice(5);
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(pool) ? { pool } : undefined;
  }
  const name = v.startsWith('vault:') ? v.slice(6) : v;
  return NAME.test(name) ? { name } : undefined;
}
const GITHUB = /^(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const ENV_SUFFIX = /_(?:TOKEN|KEY|SECRET|PASSWORD)$/;
const ENV_RESERVED = /^(?:CLAUDE_|ANTHROPIC_|GH_|GITHUB_|GIT_)/;
/** How long a pick counts as live before the session's process shows in the live counts (a start in progress). */
const PENDING_MS = 20_000;

export const fingerprintOf = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12);
const keyIdOf = (key: Buffer) => createHash('sha256').update(key).digest('hex').slice(0, 8);

/** A GitHub App's App ID (digits) or Client ID ("Iv23li…"): the JWT's issuer (w1519). */
const APP_ID = /^(?:\d{1,12}|Iv[A-Za-z0-9.]{4,40})$/;
/** A GitHub account name. */
const GITHUB_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const PEM = /^-----BEGIN ((?:RSA )?PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----$/;

/**
 * A GitHub App's private key (w1519) as one canonical PEM: the header, the base64 in lines of 64, the footer. A key pasted
 * into a one-line field (its line breaks dropped or turned into spaces) comes out the same as the downloaded file, so its
 * fingerprint is the same. Undefined when it is not a PEM private key.
 */
export function canonicalPem(value: string): string | undefined {
  const m = PEM.exec(value.replace(/^﻿/, '').trim());
  if (!m) return undefined;
  const body = m[2].replace(/\s+/g, '');
  if (!body) return undefined;
  return `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END ${m[1]}-----\n`;
}

/** The value as the vault keeps it: a GitHub App key in its canonical PEM form, anything else as given. */
export const vaultValue = (kind: VaultKind, value: string) => (kind === 'github-app' ? (canonicalPem(value) ?? value) : value);

/** The last four characters shown for a value: of a GitHub App key, its base64 body's (its footer is the same for every key). */
export const lastFourOf = (kind: VaultKind, value: string) => (kind === 'antigravity' ? fingerprintOf(value).slice(-4) : kind === 'github-app' ? value.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '').slice(-4) : value.slice(-4));

/** Why `value` cannot be an entry of `kind` (never quoting it), or undefined. */
export function valueProblem(kind: VaultKind, value: string): string | undefined {
  if (!value) return 'the value is empty';
  if (kind === 'github-app') {
    if (!canonicalPem(value)) return "not a GitHub App private key (the .pem file GitHub's \"Generate a private key\" downloads)";
    try {
      if (createPrivateKey(value).asymmetricKeyType !== 'rsa') return 'not an RSA private key (GitHub App keys are RSA)';
    } catch {
      return 'the private key does not parse (a truncated or damaged .pem file)';
    }
    return undefined;
  }
  if (kind === 'antigravity') return agyBundleProblem(value);
  if (/\s/.test(value)) return 'the value holds whitespace (put it alone in the file, on one line)';
  if (kind === 'claude' && !OAUTH.test(value)) return 'not a Claude OAuth token (one sk-ant-oat01-… token from `claude setup-token`)';
  if (kind === 'github' && !GITHUB.test(value)) return 'not a GitHub token (ghp_, gho_, ghu_, ghs_, ghr_ or github_pat_…)';
  if (kind === 'gemini' && !GEMINI.test(value)) return 'not a Gemini API key (one AIza… key from aistudio.google.com/apikey)';
  if (kind === 'env' && (value.length < 8 || value.length > 4096)) return 'a secret is 8 to 4096 characters';
  return undefined;
}

/** Why `name` cannot be a kind-env variable (docs/vault.md, section 2), or undefined. */
/** Why `email` cannot be recorded for a Claude token, or undefined: one plain address, no spaces, at most 120 characters (w785). */
export function emailProblem(email: string): string | undefined {
  const e = email.trim();
  return e.length <= 120 && /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(e) ? undefined : 'email is one address like name@example.com (no spaces, at most 120 characters)';
}

export function envNameProblem(name: string | undefined): string | undefined {
  if (!name || !ENV_NAME.test(name)) return 'the variable name is upper-case letters, digits and underscores, e.g. FFDISCORD_APP_TOKEN';
  if (!ENV_SUFFIX.test(name)) return `${name}: a vault variable ends in _TOKEN, _KEY, _SECRET or _PASSWORD`;
  if (ENV_RESERVED.test(name)) return `${name}: CLAUDE_, ANTHROPIC_, GH_, GITHUB_ and GIT_ variables are not kind env (use kind claude or github)`;
  return undefined;
}

// ---------------------------------------------------------------- whose tokens (docs/vault.md, "Whose tokens")

/** Kinds of work nobody asked for by name (config vault.unattributed). */
export type UnattributedKind = 'intake' | 'ffbox' | 'nightly';
/**
 * lothsahn, 2026-10-06: "Intake should be my token. Nightly sentry Ben. Ffbox me unless it provides an operator... In that
 * case, use the token of the operator." (An FFBox request naming an operator is that person's own: not unattributed.)
 * w1031 (2026-10-11): "intake should use my Claude and GitHub tokens", and the brief lists the nightly lab's regressions
 * among the intake's requests: a request filed from a lab regression (source `nightly`) is the intake's, lothsahn's. Then
 * lothsahn: "Yes, move the nightly jobs to me": the nightly run and review jobs, the Sentry's own runs and its delegations
 * (`nightly`) default to lothsahn too. Config vault.unattributed.nightly still overrides it, and a config.json that still says
 * "ben" keeps the old behaviour: the deploy needs that key removed or set to "lothsahn" (docs/vault.md section 10).
 */
export const UNATTRIBUTED_DEFAULTS: Readonly<Record<UnattributedKind, string>> = { intake: 'lothsahn', ffbox: 'lothsahn', nightly: 'lothsahn' };
/** The nightly regression sentry's standing agent id (server/schedule.ts AUTO_BY_DEFAULT). */
export const NIGHTLY_SENTRY = 'nightly-regression-sentry';

/** Which kind of nobody's work a request is, or undefined when a person asked for it. */
export function unattributedKind(w: Pick<WorkItem, 'source' | 'delegation' | 'unattributed' | 'unattributedAs'>): UnattributedKind | undefined {
  if (w.delegation?.agentId === NIGHTLY_SENTRY) return 'nightly';
  const k = w.source?.kind;
  // w4306: the nightly schedule's run and review are nightly work even when config intake.nightly.run.person (or .review's)
  // names whom they are for: that person hears a missing night; the pool is the one vault.unattributed.nightly names.
  if (k === 'nightly-run' || k === 'nightly-review') return 'nightly';
  if (w.unattributed && w.unattributedAs) return w.unattributedAs;
  if (!w.unattributed || !k) return undefined;
  return k.startsWith('ffbox-') ? 'ffbox' : 'intake';
}

/**
 * Whose pool a request filed from `w` for its own worker (its pair run, its timed leg) runs on (w4306): w's. A person who
 * took w over carries over (runsFor); nobody's work keeps its kind, so vault.unattributed still names the pool. Before,
 * such a child copied only w's requestedBy, the system payer for nobody's work.
 */
export function inheritedPayer(w: Pick<WorkItem, 'source' | 'delegation' | 'unattributed' | 'unattributedAs' | 'runsFor'>): Pick<WorkItem, 'runsFor' | 'unattributed' | 'unattributedAs'> {
  if (w.runsFor) return { runsFor: { ...w.runsFor } };
  const kind = unattributedKind(w);
  return kind ? { unattributed: true, unattributedAs: kind } : {};
}

/** The user id whose vault tokens a kind of nobody's work runs on: config vault.unattributed, else the defaults. */
export const unattributedPerson = (cfg: { vault?: { unattributed?: Partial<Record<UnattributedKind, string>> } }, kind: UnattributedKind) =>
  cfg.vault?.unattributed?.[kind] ?? UNATTRIBUTED_DEFAULTS[kind];

/**
 * Whose tokens a worker serving `w` gets (w512, w1031): the person who last acted on it in FF Factory (`runsFor`: they
 * answered, approved, declined, noted, reopened or reprioritised it, or joined it), else the configured person for work
 * nobody asked for by name, else undefined (the run's own person: its requester, which for a request is whoever filed it).
 */
export function tokenPersonForWork(cfg: { vault?: { unattributed?: Partial<Record<UnattributedKind, string>> } }, w: Pick<WorkItem, 'source' | 'delegation' | 'unattributed' | 'unattributedAs' | 'runsFor'> | undefined): string | undefined {
  if (w?.runsFor) return w.runsFor.userId;
  const kind = w ? unattributedKind(w) : undefined;
  return kind ? unattributedPerson(cfg, kind) : undefined;
}

type UnattributedCfg = { vault?: { unattributed?: Partial<Record<UnattributedKind, string>> } };

/** The GitHub "owner/name" repository (lowercase) a request targets (w9511): `w.repo`, else the game repo URL. */
export function workRepoSlug(cfg: { repo?: { url?: string } }, w: Pick<WorkItem, 'repo'> | undefined): string | undefined {
  if (w?.repo?.trim()) return isCargoRepo(w.repo) ? 'final-factory/ffu' : repoSlugOf(w.repo);
  return repoSlugOf(cfg.repo?.url);
}

const basePersonForWork = (cfg: UnattributedCfg, w: Pick<WorkItem, 'source' | 'delegation' | 'unattributed' | 'unattributedAs' | 'requestedBy'>): string => {
  const kind = unattributedKind(w);
  return (kind ? unattributedPerson(cfg, kind) : undefined) ?? w.requestedBy.userId;
};

/**
 * Whose GitHub token and commit identity a worker or portal gh call for `w` gets (w9511, w10192):
 * - Person-created requests (`!unattributedKind(w)`): GitHub attribution stays with the request creator (`w.requestedBy.userId`)
 *   even when another owner answers or takes over Claude/AI billing (`runsFor`, w3606), unless `canReach` reports the creator's
 *   token cannot reach `w`'s repo and `runsFor.userId`'s can.
 * - Unattributed requests (intake/FFBox/nightly nobody asked for by name): `runsFor.githubUserId` when a take-over kept the
 *   previous reachable GitHub token because the acting person's lacked `w`'s repo, else `tokenPersonForWork` — unless
 *   `canReach` reports `runsFor.userId` cannot reach `w`'s repo and the request's base person can.
 */
export function githubPersonForWork(
  cfg: UnattributedCfg & { repo?: { url?: string } },
  w: Pick<WorkItem, 'source' | 'delegation' | 'unattributed' | 'unattributedAs' | 'runsFor' | 'repo' | 'requestedBy'> | undefined,
  canReach: ((person: string, repo: string) => boolean) | undefined = context?.githubCanReach,
): string | undefined {
  if (!w) return undefined;
  if (w.runsFor?.githubUserId) return w.runsFor.githubUserId;
  if (w.runsFor && !unattributedKind(w)) {
    const creator = w.requestedBy.userId;
    if (!isSamePerson(creator, w.runsFor.userId)) {
      const repo = workRepoSlug(cfg, w);
      if (repo && canReach && !canReach(creator, repo) && canReach(w.runsFor.userId, repo)) return w.runsFor.userId;
      return creator;
    }
  }
  const person = tokenPersonForWork(cfg, w);
  if (!w.runsFor || !canReach) return person;
  const repo = workRepoSlug(cfg, w);
  if (!repo || canReach(w.runsFor.userId, repo)) return person;
  const base = basePersonForWork(cfg, w);
  if (!isSamePerson(base, w.runsFor.userId) && canReach(base, repo)) return base;
  return person;
}

/** The person whose Claude pool every turn on `w` runs on (w1076): tokenPersonForWork, else its requester. */
export const personForWork = (cfg: UnattributedCfg, w: Pick<WorkItem, 'source' | 'delegation' | 'unattributed' | 'unattributedAs' | 'runsFor' | 'requestedBy'>): string =>
  tokenPersonForWork(cfg, w) ?? w.requestedBy.userId;

/**
 * Whose Claude pool a worker session's next process starts on (w1031, w1076): the person of the open requests it has in hand
 * (`held`: holdsOf's held and paused), never the person who happened to start the session (w1072 ran on Ben's pool because
 * a33e1437 had been started for Ben). One session serves one person's requests (Orchestrators.accountClash); when two people's
 * are in one session anyway (a person took over one request of a worker holding several, or a join from before w1076), the
 * person its process last ran for keeps it, so it does not flip between accounts, else the latest take-over among `served`
 * (w1031), else the first request it serves. Undefined when it holds none: the run's own requester then (machineRunEnv).
 */
export function sessionPerson(cfg: UnattributedCfg, held: readonly WorkItem[], served: readonly WorkItem[], ranFor?: string): string | undefined {
  const people = [...new Set(held.map((w) => personForWork(cfg, w).toLowerCase()))];
  if (people.length <= 1) return held.length ? personForWork(cfg, held[0]) : undefined;
  if (ranFor && people.includes(ranFor.toLowerCase())) return ranFor;
  const acted = served.filter((w) => !!w.runsFor).sort((a, b) => b.runsFor!.at.localeCompare(a.runsFor!.at))[0];
  return acted?.runsFor!.userId ?? (served[0] ? personForWork(cfg, served[0]) : personForWork(cfg, held[0]));
}

/**
 * Whose GitHub token a worker session's next process starts on (w9511): mirrors `sessionPerson`, using each request's
 * `githubPersonForWork` so a worker never gets a GitHub token that cannot reach its request's repository.
 */
export function sessionGithubPerson(
  cfg: UnattributedCfg & { repo?: { url?: string } },
  held: readonly WorkItem[],
  served: readonly WorkItem[],
  ranFor?: string,
  canReach?: (person: string, repo: string) => boolean,
): string | undefined {
  if (!held.length) return undefined;
  const ghOf = (w: WorkItem) => githubPersonForWork(cfg, w, canReach) ?? w.requestedBy.userId;
  const people = [...new Set(held.map((w) => ghOf(w).toLowerCase()))];
  if (people.length <= 1) return ghOf(held[0]);
  if (ranFor && people.includes(ranFor.toLowerCase())) return ranFor;
  const acted = served.filter((w) => !!w.runsFor).sort((a, b) => b.runsFor!.at.localeCompare(a.runsFor!.at))[0];
  return acted ? ghOf(acted) : (served[0] ? ghOf(served[0]) : ghOf(held[0]));
}

/**
 * Normalize a vault share value (w10804): 'pool' is an alias for 'anyone', 'personal' is an alias for 'owner'.
 * Stored values stay 'owner' | 'anyone' for full backward compatibility with existing vault.json files and cells.
 */
export function normalizeShare(share: string | undefined): VaultShare | undefined {
  if (share === undefined) return undefined;
  const s = share.trim().toLowerCase();
  if (s === 'pool' || s === 'anyone') return 'anyone';
  if (s === 'personal' || s === 'owner') return 'owner';
  return share as VaultShare;
}

/** w10804: parsed per-user account pool preference from AppSettings.pool. */
export type PoolPreference =
  | { mode: 'pool' }
  | { mode: 'own-first' }
  | { mode: 'owner'; owner: string }
  | { mode: 'pin'; pin: string };

/** Parse a user's stored AppSettings.pool entry into a structured PoolPreference (w10804). */
export function poolPreferenceOf(pools: Readonly<Record<string, string>> | undefined, person: string | undefined): PoolPreference {
  if (!person) return { mode: 'pool' };
  const key = Object.keys(pools ?? {}).find((k) => k.toLowerCase() === person.toLowerCase());
  const raw = key ? pools![key]?.trim() : undefined;
  if (!raw || raw.toLowerCase() === 'pool' || raw.toLowerCase() === 'self' || raw.toLowerCase() === person.toLowerCase()) {
    return { mode: 'pool' };
  }
  if (raw.toLowerCase() === 'own-first') return { mode: 'own-first' };
  if (raw.toLowerCase().startsWith('vault:')) {
    const pin = raw.slice(6).trim();
    return pin ? { mode: 'pin', pin } : { mode: 'pool' };
  }
  return { mode: 'owner', owner: raw };
}

/**
 * Whose Claude pool a person's work runs on (w1717, AppSettings.pool, set in the portal's Settings or with set_pool): the
 * person their setting names, "own-first" or "vault:<name>" as they stand, else the person themself for the portal pool ("pool", an old "self", no key). Keys compare without case.
 */
export function poolOwnerOf(pools: Readonly<Record<string, string>> | undefined, person: string): string {
  const key = Object.keys(pools ?? {}).find((k) => k.toLowerCase() === person.toLowerCase());
  const val = key ? pools![key] : undefined;
  if (!val || val.toLowerCase() === 'pool' || val.toLowerCase() === 'self') return person;
  return val;
}

/**
 * The pool settings with `person`'s set to `from` (w1717, w10803, w10804):
 * - null / "" / "pool" / "self" / person's own login: removes their key (default unified portal pool).
 * - "own-first": prefer their own accounts first, falling back to shared portal pool accounts.
 * - "vault:<name>": pin a specific subscription account (validated via `hasEntry` when provided).
 * - "<otherLogin>": bill to another person's pool (validated via `hasPool`).
 */
export function withPool(
  pools: Readonly<Record<string, string>> | undefined,
  person: string,
  from: string | null | undefined,
  people: readonly string[],
  hasPool: (userId: string) => boolean,
  hasEntry?: (name: string) => boolean,
): Record<string, string> {
  const login = (id: string) => people.find((u) => u.toLowerCase() === id.trim().toLowerCase());
  const who = login(person);
  if (!who) throw new Error(`${person} is not a login here (${people.join(', ')})`);
  const out = Object.fromEntries(Object.entries(pools ?? {}).filter(([k]) => k.toLowerCase() !== who.toLowerCase()));
  const raw = from?.trim();
  if (!raw || raw.toLowerCase() === 'self' || raw.toLowerCase() === 'pool' || raw.toLowerCase() === who.toLowerCase()) return out;
  if (raw.toLowerCase() === 'own-first') {
    out[who] = 'own-first';
    return out;
  }
  if (raw.toLowerCase().startsWith('vault:')) {
    const name = raw.slice(6).trim();
    if (!NAME.test(name)) throw new Error(`invalid vault account pin "${raw}"`);
    if (hasEntry && !hasEntry(name)) throw new Error(`no eligible subscription account named ${name} in the vault`);
    out[who] = `vault:${name}`;
    return out;
  }
  const to = login(raw);
  if (!to) throw new Error(`${raw} is not a login here (${people.join(', ')}); "pool" is the portal pool, "own-first" is ${who}'s own accounts first, "vault:<account>" pins one`);
  if (!hasPool(to)) throw new Error(`${to} has no Claude or Google pool: no enabled Claude token or Antigravity sign-in of theirs in the vault that its key opens, so ${who}'s work would not start`);
  out[who] = to;
  return out;
}

/**
 * The people the Settings pool menu lists (w1717, w10803), from vault entry metadata: includes owners of enabled Claude
 * tokens and Antigravity (Google) sign-ins (`SUBSCRIPTION_KINDS`), without opening any token.
 */
export function poolPeopleFrom(
  entries: readonly Pick<VaultEntryMeta, 'kind' | 'disabled' | 'owner'>[],
  people: readonly { userId: string; displayName: string }[],
): { userId: string; displayName: string; hasPool: boolean }[] {
  const owners = new Set(
    entries
      .filter((e) => (SUBSCRIPTION_KINDS as readonly string[]).includes(e.kind) && !e.disabled && e.owner)
      .map((e) => e.owner!.toLowerCase()),
  );
  return people.map((u) => ({ userId: u.userId, displayName: u.displayName, hasPool: owners.has(u.userId.toLowerCase()) }));
}

/** Whether two people are one (user ids compare without case). */
export const isSamePerson = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// ---------------------------------------------------------------- the key

export interface KeySource {
  /** Where the key is read from, or why there is none. */
  file?: string;
  why?: string;
  /** Set when `file` is the systemd credential: the credentials folder it is in (readKey's credential rule applies to it alone). */
  credentialsDir?: string;
  /** The key itself, already read and checked (takeOpenedKey: the descriptor systemd's OpenFile= hands over, w5506). */
  key?: Buffer;
}

/**
 * The vault key from the descriptor systemd opened for the portal (fff-portal.service `OpenFile=/etc/fff/vault.key:
 * fff-vault-key:read-only`, w5506), read once, checked like a key file (readKey) and closed, with LISTEN_FDS, LISTEN_PID and
 * LISTEN_FDNAMES taken out of the environment its agents inherit. systemd opens the root-only file as root, so the portal's
 * account never has a key file it could read, and nor does any process it starts: before w5506 the LoadCredential copy in
 * /run/credentials/fff-portal.service was readable by the fff account, so by every agent the portal started. undefined when
 * systemd handed no such descriptor (sd_listen_fds(3): the first one is fd 3, the names are LISTEN_FDNAMES in order).
 */
export function takeOpenedKey(env: NodeJS.ProcessEnv = process.env, o: { pid?: number; platform?: NodeJS.Platform; fsx?: Pick<typeof fs, 'fstatSync' | 'readFileSync' | 'closeSync'> } = {}): KeySource | undefined {
  const fsx = o.fsx ?? fs;
  const count = Number(env.LISTEN_FDS);
  const mine = env.LISTEN_PID === String(o.pid ?? process.pid);
  const names = (env.LISTEN_FDNAMES ?? '').split(':');
  delete env.LISTEN_FDS;
  delete env.LISTEN_PID;
  delete env.LISTEN_FDNAMES;
  delete env.LISTEN_PIDFDID;
  const at = names.indexOf(VAULT_CREDENTIAL);
  if (!mine || !Number.isInteger(count) || at < 0 || at >= count) return undefined;
  const fd = 3 + at;
  const label = `the descriptor systemd opened (${VAULT_CREDENTIAL})`;
  try {
    const st = fsx.fstatSync(fd);
    if ((o.platform ?? process.platform) !== 'win32' && st.mode & 0o077) return { why: `the vault key behind ${label} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it` };
    const key = Buffer.from(String(fsx.readFileSync(fd, 'utf8')).trim(), 'base64');
    if (key.length !== 32) return { why: `the vault key behind ${label} is not 32 bytes of base64 (fffctl vault init makes one); its content is not shown` };
    return { file: label, key };
  } catch (e) {
    return { why: `cannot read the vault key from ${label}: ${(e as NodeJS.ErrnoException).code ?? 'unreadable'}` };
  } finally {
    try {
      fsx.closeSync(fd);
    } catch {
      // already closed
    }
  }
}

/**
 * Where the vault key is: the systemd credential (in the VM, `$CREDENTIALS_DIRECTORY/fff-vault-key`), else config
 * vault.keyFile. A key file inside the data folder is refused: the point is that a copy of data/ holds no key.
 */
export function keySource(cfg: { dataDir: string; vault?: { keyFile?: string } }, env: NodeJS.ProcessEnv = process.env): KeySource {
  const cred = env.CREDENTIALS_DIRECTORY ? path.join(env.CREDENTIALS_DIRECTORY, VAULT_CREDENTIAL) : undefined;
  const fromCredential = !!cred && fs.existsSync(cred);
  const file = fromCredential ? cred : cfg.vault?.keyFile;
  if (!file) return { why: `no vault key: neither the systemd credential ${VAULT_CREDENTIAL} nor config vault.keyFile` };
  const rel = path.relative(path.resolve(cfg.dataDir), path.resolve(file));
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return { why: `the vault key ${file} is inside the data folder; keep it outside (docs/vault.md)` };
  return { file, ...(fromCredential ? { credentialsDir: env.CREDENTIALS_DIRECTORY } : {}) };
}

export interface ReadKeyOptions {
  platform?: NodeJS.Platform;
  /** The systemd credentials folder, when `file` is the credential in it (KeySource.credentialsDir). */
  credentialsDir?: string;
  /** The accounts that may own a credential: root and this process's own (tests set it). */
  owners?: number[];
}

/**
 * Why a systemd credential file is not private enough, or undefined when it is. systemd (exec-credential.c write_credential)
 * writes it 0400, root-owned, and gives the service user read access by a POSIX ACL entry; stat then reports the ACL's
 * mask in the group bits, so a file only the service user can read shows as 0440 (measured on Ubuntu with systemd 255:
 * `setfacl -m u:nobody:r` on a 0400 root file gives mode 440, owner 0:0, `group::---`). Where the file system has no ACLs
 * systemd chowns the file to the service user instead (0400). So in the credentials folder the group bits are not a
 * grant to a group; "other" must be empty, nobody but root or this account may own the file, and no write bit may be set.
 * The folder itself must be closed to others too. Anywhere else the strict rule applies (readKey).
 */
function credentialProblem(file: string, st: fs.Stats, dir: string, owners: number[]): string | undefined {
  let real: string;
  let realDir: string;
  try {
    real = fs.realpathSync(file);
    realDir = fs.realpathSync(dir);
  } catch {
    return 'it cannot be resolved';
  }
  if (path.dirname(real) !== realDir) return 'it is not directly in the credentials folder';
  if (!st.isFile()) return 'it is not a regular file';
  if (st.mode & 0o007) return `other users can access it (mode ${(st.mode & 0o777).toString(8)})`;
  if (st.mode & 0o022) return `it is writable by a group or others (mode ${(st.mode & 0o777).toString(8)})`;
  if (!owners.includes(st.uid)) return `it is owned by uid ${st.uid}`;
  const d = fs.statSync(realDir);
  if (d.mode & 0o007) return `its folder is open to other users (mode ${(d.mode & 0o777).toString(8)})`;
  if (!owners.includes(d.uid)) return `its folder is owned by uid ${d.uid}`;
  return undefined;
}

/**
 * The 32-byte key in `file` (base64), checked: never shown, and refused when other users may read it (POSIX): no group or
 * other bits at all, except for systemd's own credential file in its credentials folder (credentialProblem).
 */
export function readKey(file: string, o: ReadKeyOptions = {}): Buffer {
  const platform = o.platform ?? process.platform;
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (e) {
    throw new Error(`cannot read the vault key ${file}: ${(e as NodeJS.ErrnoException).code ?? 'unreadable'}`);
  }
  if (platform !== 'win32' && st.mode & 0o077) {
    const bad = o.credentialsDir ? credentialProblem(file, st, o.credentialsDir, o.owners ?? [0, process.getuid?.() ?? 0]) : undefined;
    if (o.credentialsDir && bad === undefined) {
      // systemd's credential: private to the unit (ACL mask in the group bits), nothing to fix.
    } else {
      throw new Error(`the vault key ${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)})${bad ? `: ${bad}` : ''}; chmod 600 it`);
    }
  }
  const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error(`the vault key ${file} is not 32 bytes of base64 (fffctl vault init makes one); its content is not shown`);
  return key;
}

/** A new key, as the text of a key file. */
export const newKeyText = () => `${randomBytes(32).toString('base64')}\n`;

const aad = (e: Pick<VaultEntryMeta, 'id' | 'kind'>) => Buffer.from(`ffvault1|${e.id}|${e.kind}`);

function seal(key: Buffer, e: Pick<VaultEntryMeta, 'id' | 'kind'>, value: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad(e));
  const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function unseal(key: Buffer, e: VaultEntry): string {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(e.sealed.iv, 'base64'));
  d.setAAD(aad(e));
  d.setAuthTag(Buffer.from(e.sealed.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(e.sealed.ct, 'base64')), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------- choosing a Claude token

/**
 * The kinds of run the vault serves: a worker or a standing agent on a machine, the ops worker for a person, and a
 * person's own orchestrator on the portal. The last two take no machine grant; the orchestrator takes no role grant.
 */
export type RunRole = VaultRole | 'orchestrator' | 'ops';

/** A run, as the vault needs it. */
export interface VaultRun {
  machineId: string;
  role: RunRole;
  /** The person the run is for (its requester, else the system payer). */
  userId?: string;
  /**
   * Whose Claude pool the run's token comes from, when it is not `userId`'s own (w1717: the person's pool setting names
   * another person's pool; w10804: 'pool', 'own-first', or 'vault:<name>'). Only the Claude token follows it; the GitHub token and the other secrets stay `userId`'s.
   */
  claudeOwner?: string;
  /** w10804: strict owner-only pool (e.g. dispatcher pinned to `pool:<login>` via w5891): never pulls in other owners' `share: 'anyone'` entries. */
  ownPoolOnly?: boolean;
  /**
   * Whose GitHub token the run gets, when it differs from `userId` (w9511: another owner took over the request for
   * Claude/AI billing, but their GitHub token cannot reach the request's repository, so the previous reachable GitHub
   * token stays). Only `kind === 'github'` follows it.
   */
  githubOwner?: string;
  sessionId?: string;
}

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * w10948 (docs/vault.md §2): what `patch` changes in whom and what `e` serves: its owner, share, roles or machines, or
 * switching it back on. Only an entry's owner or the admin may change these (the PATCH route). A field sent as it
 * already is (the vault page's Grant form sends them all) and switching an entry off are no such change.
 */
export function sharingChanges(e: VaultEntryMeta, patch: UpdateInput): string[] {
  const set = (l: readonly string[]) => [...new Set(l.map((x) => x.toLowerCase()))].sort().join();
  const out: string[] = [];
  if (patch.owner !== undefined && patch.owner.trim().toLowerCase() !== (e.owner ?? '').toLowerCase()) out.push('owner');
  if (patch.share !== undefined && normalizeShare(patch.share) !== e.share) out.push('share');
  if (patch.roles !== undefined && set(patch.roles) !== set(e.roles)) out.push('roles');
  if (patch.machines !== undefined && set(patch.machines) !== set(e.machines)) out.push('machines');
  if (patch.disabled === false && e.disabled) out.push('enabled');
  return out;
}

/**
 * Whether a Claude or Antigravity entry serves `person`'s work with no pool setting naming its owner: their own, one shared
 * with anyone, or (w10805) one the hub lent to this project, whatever its `share`: its owner chose the project (the lending
 * switch), so it serves the project's members, and leaves with the lending. No entry on the hub carries `fromHub`, so there
 * an `owner` entry still serves its owner alone.
 */
export function servesPerson(e: Pick<VaultEntryMeta, 'share' | 'owner' | 'fromHub'>, person: string | undefined): boolean {
  return e.share === 'anyone' || same(e.owner, person) || (!!e.fromHub && !!person);
}

const OWN_FIRST_POOL = 'own-first';
const isOwnFirst = (pool: string | undefined) => pool?.trim().toLowerCase() === OWN_FIRST_POOL;

/**
 * `servesPerson` under `person`'s pool setting (w11685): with "Use my own accounts first" the accounts after their own are
 * those shared with anyone. One of another person's kept for its owner's work never serves them, lent by the hub or not: on
 * 2026-12-27 lothsahn's orchestrator in a project ran on Ben's ended account that way, against lothsahn's setting.
 */
function servesUnder(e: Pick<VaultEntryMeta, 'share' | 'owner' | 'fromHub'>, person: string | undefined, pool: string | undefined): boolean {
  return isOwnFirst(pool) ? e.share === 'anyone' || same(e.owner, person) : servesPerson(e, person);
}

/**
 * Whether `e` may serve `run` at all (enabled and granted to the run's role and machine).
 * w10804: both `claude` and other entries with `share: 'anyone'` are eligible for any authenticated user in the unified
 * portal pool (zero per-user `settings.pool` setup). `share: 'owner'` entries stay restricted to their owner (or someone
 * explicitly billed to that owner's pool via `run.claudeOwner`), except one the hub lent to this project (`servesPerson`),
 * which own-first leaves out (`servesUnder`, w11685).
 * `run.ownPoolOnly` enforces a strict owner silo (w5891).
 */
export function eligible(e: VaultEntryMeta, run: VaultRun): boolean {
  if (e.disabled) return false;
  // w8013: a Gemini credential is held for a later Gemini runtime; no run, of any role, is given it yet.
  if (e.kind === 'gemini' || e.kind === 'antigravity') return false;
  if (run.role !== 'orchestrator') {
    if (!e.roles.includes(run.role === 'ops' ? 'workers' : run.role)) return false;
    if (run.role !== 'ops' && !e.machines.includes('*') && !e.machines.some((m) => same(m, run.machineId))) return false;
  }
  if (e.kind === 'claude') {
    if (run.ownPoolOnly) return same(e.owner, run.claudeOwner ?? run.userId);
    const co = run.claudeOwner?.trim();
    if (co && co.toLowerCase().startsWith('vault:')) {
      const pin = co.slice(6).trim();
      return same(e.name, pin) && servesPerson(e, run.userId);
    }
    if (co && co.toLowerCase() !== 'pool' && !isOwnFirst(co) && !same(co, run.userId)) {
      return same(e.owner, co);
    }
    return servesUnder(e, run.userId, co);
  }
  if (e.kind === 'github') return e.share === 'anyone' || same(e.owner, run.githubOwner ?? run.userId);
  return e.share === 'anyone' || same(e.owner, run.userId);
}

/** Whether a Google sign-in is one `person`'s setting `poolPref` offers: the one rule a pick and a running process go by (w11685). */
function agyOffered(e: VaultEntryMeta, person: string | undefined, poolPref: string | undefined): boolean {
  const pref = poolPref?.trim();
  if (pref?.toLowerCase().startsWith('vault:')) return same(e.name, pref.slice(6).trim()) && servesPerson(e, person);
  if (pref && pref.toLowerCase() !== 'pool' && !isOwnFirst(pref) && !same(pref, person)) return same(e.owner, pref);
  return servesUnder(e, person, pref);
}

/** A Claude account that holds a run (w11709): its label ("vault-ben-1 …nQAA"), whose it is, why it serves nothing now, and when that lifts (ISO). */
export interface HeldAccount {
  label: string;
  owner?: string;
  why: string;
  until?: string;
}

/** The account a held run waits for (tokenPool.ts firstHeld) and the person whose work it is, who need not own it. */
export interface PoolHold extends HeldAccount {
  person?: string;
}

/**
 * A run that may not start now because its person's Claude pool has no token that may serve it (every one over its caps or
 * used up): a worker waits (queued with this reason), an orchestrator or the ops worker stops (every token used up). `next` is when the first
 * token frees up (ISO). `waits` (w11685): the start can work later with nothing changed in the run itself (a reset, a renewed
 * plan, the person's setting), so its message is kept and tried again; false when no waiting cures it (no token at all).
 * Never holds a token's value.
 */
export class PoolHeldError extends Error {
  readonly next?: string;
  readonly waits: boolean;
  /** Whose run is held and on which account (w11709), for the row of its request; absent when there is no account to name. */
  readonly hold?: PoolHold;
  /** w11735: the person's Account pool setting itself leaves no account of the kind the run needs, whatever room others have. */
  readonly excluded: boolean;
  constructor(message: string, next?: string, waits = !!next, hold?: PoolHold, excluded = false) {
    super(message);
    this.name = 'PoolHeldError';
    this.next = next;
    this.waits = waits;
    this.hold = hold;
    this.excluded = excluded;
  }
}

/** The limits a pick applies, read when it is made; the defaults without a context (tests). */
export type PoolLimitsOf = () => PoolLimits;

// ---------------------------------------------------------------- the store

export interface AddInput {
  name: string;
  kind: VaultKind;
  value: string;
  env?: string;
  owner?: string;
  /** kind claude only: the account's email, as a person recorded it (w785). */
  email?: string;
  share?: VaultShare;
  roles?: VaultRole[];
  machines?: string[];
  /** kind github-app (w1519): its App ID or Client ID, and the accounts whose installations are used (the allowlist). */
  appId?: string;
  appOwners?: string[];
  installations?: number[];
  uninstallOthers?: boolean;
  /** Whether the entry starts disabled (w9741: `fffctl vault put --disable` when restoring a disabled entry). */
  disabled?: boolean;
}

export type UpdateInput = Partial<Pick<VaultEntryMeta, 'owner' | 'share' | 'roles' | 'machines' | 'disabled' | 'email' | 'appId' | 'appOwners' | 'installations' | 'uninstallOthers'>>;

/** Why a GitHub App's settings cannot be kept (w1519), or undefined; a kind other than github-app may set none of them. */
function appProblem(kind: VaultKind, i: UpdateInput, adding: boolean, name?: string): string | undefined {
  const any = i.appId !== undefined || i.appOwners !== undefined || i.installations !== undefined || i.uninstallOthers !== undefined;
  if (kind !== 'github-app') return any ? 'an App ID, owners, installations and uninstall-others are only for kind github-app' : undefined;
  if (adding && /^(?:vault|host)-/.test(name ?? ''))
    return "a GitHub App's name may not start with vault- or host-: the FFBox host's vault-sync removes such entries it has no file for (docs/vault.md section 12); call it app-<name>";
  if ((adding || i.appId !== undefined) && !APP_ID.test(i.appId ?? '')) return "a GitHub App needs its App ID (digits) or Client ID (Iv…), from the app's General settings";
  if ((adding || i.appOwners !== undefined) && (!i.appOwners?.length || i.appOwners.some((o) => !GITHUB_ACCOUNT.test(o))))
    return 'a GitHub App needs the GitHub accounts whose installations it uses (e.g. Gherik1): a public app can be installed by anyone, and only these are used';
  if (i.installations !== undefined && i.installations.some((n) => !Number.isSafeInteger(n) || n <= 0)) return 'installations are installation ids (positive numbers)';
  return undefined;
}

/** What a run gets from the vault: one Claude token (with its entry) and the other granted secrets, as environment. */
export interface RunSecrets {
  claude?: { entry: VaultEntryMeta; token: string; how: 'normal' | 'over-cap' | 'in-reserve'};
  /**
   * The run's person has Claude tokens in the vault and none may serve this run now (every one over its caps or used up):
   * the run is held (a worker) or stopped (an orchestrator or the ops worker: every token used up), with this reason and when the first frees up.
   */
  claudeHold?: { why: string; next?: string; /** Every one is refused by Claude (w11685). */ refused?: true; /** The one the run waits for (w11709). */ account?: HeldAccount };
  /** How many Claude tokens the run's person has (enabled, granted to the run): 0 is the transition, today's account. */
  poolSize?: number;
  /** With `github`: the GitHub entry given as GH_TOKEN (w868), never its value. */
  github?: VaultEntryMeta;
  env: Record<string, string>;
  /** Entries granted to the run that could not be opened (no key, a wrong key): named, never their values. */
  problems: string[];
}

export interface VaultOptions {
  /** data/vault.json */
  file: string;
  /** w10138: path to vault-picks.json (session id -> entry id); defaults to vault-picks.json beside `file`. */
  picksFile?: string;
  /** Where the key is, asked at each use (a key loaded or replaced later applies without a restart). */
  key: () => KeySource;
  /** Every value the vault holds, whenever they change: redaction learns them (server/secrets.ts registerSecretValues). */
  onValues?: (values: string[]) => void;
  /** Root writing for the portal's user (fffctl): the files are given to the data folder's owner. */
  chownLike?: string;
  now?: () => Date;
}

const HUB_ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Shape-check of vault-picks.json (w10138): version 1 and a string-to-string map of session id to vault entry id. */
function checkVaultPicks(v: unknown): string | undefined {
  const c = checkObject(v);
  if (c) return c;
  const f = v as Partial<VaultPicksFile>;
  if (f.version !== 1) return 'not a version 1 vault picks file';
  const pc = checkObject(f.picks);
  if (pc) return 'vault picks map is malformed';
  for (const val of Object.values(f.picks as Record<string, unknown>)) if (typeof val !== 'string') return 'a vault pick entry is malformed';
  return undefined;
}

/** Shape-check of a vault file: entries with the fields the code reads. */
export function checkVault(v: unknown): string | undefined {
  const c = checkObject(v);
  if (c) return c;
  const f = v as Partial<VaultFile>;
  if (f.version !== 1 || !Array.isArray(f.entries)) return 'not a version 1 vault';
  for (const e of f.entries) if (!e || typeof e.id !== 'string' || typeof e.name !== 'string' || !VAULT_KINDS.includes(e.kind) || !e.sealed || typeof e.keyId !== 'string') return 'an entry is malformed';
  for (const e of f.entries) if (e.fromHub !== undefined && (!e.fromHub || typeof e.fromHub.id !== 'string')) return 'an entry from the hub is malformed';
  if (f.deleted !== undefined) {
    const dc = checkObject(f.deleted);
    if (dc) return 'deleted tombstones are malformed';
    for (const [k, t] of Object.entries(f.deleted)) {
      if (!NAME.test(k) || !t || typeof t !== 'object' || typeof t.at !== 'string' || typeof t.fingerprint !== 'string' || !VAULT_KINDS.includes(t.kind)) return 'a deletion tombstone is malformed';
      if (t.owner !== undefined && typeof t.owner !== 'string') return 'a deletion tombstone is malformed';
    }
  }
  return undefined;
}

/**
 * w8926: one Claude entry the hub lends a cell (docs/vault.md §17). id is the hub entry's id; the value is the token
 * itself, so a LentClaude is never logged, listed or kept outside the cell's sealed vault.
 */
export interface LentClaude {
  id: string;
  name: string;
  /** w8912: an Antigravity CLI sign-in is lent the same way; absent means claude (a hub older than w8912 sends none). */
  kind?: LentKind;
  owner: string;
  email?: string;
  share: VaultShare;
  roles: VaultRole[];
  machines: string[];
  value: string;
}

/** The kinds the hub lends: a Claude token, and (w8912) an Antigravity CLI sign-in bundle. */
export type LentKind = 'claude' | 'antigravity';
export const LENT_KINDS: readonly LentKind[] = ['claude', 'antigravity'];

/** What syncFromHub did, by entry name (never a value). problems: what it could not take, and why. */
export interface HubSync {
  added: string[];
  adopted: string[];
  rotated: string[];
  updated: string[];
  removed: string[];
  problems: string[];
}

export class Vault {
  private readonly o: VaultOptions;
  private readonly picksFile: string;
  private data: VaultFile = { version: 1, entries: [] };
  /** The file's fileKey when it was read; '' to read it again. */
  private readOf = '';
  /** session id → the Claude entry it ran on last (pickClaude's sticky), persisted to vault-picks.json (w10138). */
  private readonly lastPick = new Map<string, string>();
  /** token fingerprint → session id → when it was picked: a process not yet in the live counts (PENDING_MS). */
  private readonly recent = new Map<string, Map<string, number>>();

  constructor(o: VaultOptions) {
    this.o = o;
    this.picksFile = o.picksFile ?? path.join(path.dirname(o.file), VAULT_PICKS_FILE);
    this.reload();
    this.loadPicks();
  }

  private now() {
    return (this.o.now?.() ?? new Date()).toISOString();
  }

  /** w10138: load persisted per-session Claude account picks from vault-picks.json on startup. */
  private loadPicks() {
    const f = readJsonDurable<VaultPicksFile>(this.picksFile, { check: checkVaultPicks, generations: 1, mode: 0o600 });
    if (!f?.picks) return;
    const entries = Object.entries(f.picks).slice(-MAX_LAST_PICKS);
    for (const [sid, id] of entries) {
      if (this.byId(id)) this.lastPick.set(sid, id);
    }
  }

  /** w10138: atomically persist per-session Claude account picks to vault-picks.json. */
  private savePicks() {
    const payload: VaultPicksFile = { version: 1, picks: Object.fromEntries(this.lastPick) };
    // fffctl as root gives the file to the portal's user, which only writeJsonOwned does; the portal saves off its event loop.
    if (this.o.chownLike && process.getuid?.() === 0) writeJsonOwned(this.picksFile, payload, this.o.chownLike, 1);
    else saveJsonSoon(this.picksFile, payload, { indent: 2, mode: 0o600, generations: 1 }, (e) => console.warn(`vault: could not save the account picks: ${e.message}`));
  }

  /** Read the file again if it changed on disk (fffctl edits it while the portal runs). */
  private reload() {
    const now = fileKey(this.o.file);
    if (now === this.readOf) return;
    this.readOf = now;
    this.data = (now !== 'missing' ? readJsonDurable<VaultFile>(this.o.file, { check: checkVault, generations: 0, mode: 0o600 }) : undefined) ?? { version: 1, entries: [] };
    if (this.lastPick.size) {
      let pruned = false;
      for (const [s, id] of this.lastPick) {
        if (!this.byId(id)) {
          this.lastPick.delete(s);
          pruned = true;
        }
      }
      if (pruned) this.savePicks();
    }
    this.publishValues();
  }

  private keyRead?: { file: string; of: string; key: Buffer };

  private key(): { key?: Buffer; status: Omit<VaultStatus, 'entries'> } {
    const src = this.o.key();
    if (!src.file) return { status: { key: 'missing', why: src.why } };
    let key: Buffer;
    try {
      if (src.key) key = src.key;
      else {
        // Read and checked again only when the file changed (w11167: a status ask read it each time, and that read held a portal 8 s).
        const of = fileKey(src.file);
        if (this.keyRead?.file !== src.file || this.keyRead.of !== of || of === 'missing') {
          this.keyRead = undefined;
          this.keyRead = { file: src.file, of, key: readKey(src.file, { credentialsDir: src.credentialsDir }) };
        }
        key = this.keyRead.key;
      }
    } catch (e) {
      return { status: { key: 'unreadable', why: (e as Error).message, keyFile: src.file } };
    }
    const id = keyIdOf(key);
    const stale = this.data.entries.filter((e) => e.keyId !== id).map((e) => e.name);
    if (stale.length && stale.length === this.data.entries.length) return { key, status: { key: 'wrong', why: `the vault key ${src.file} sealed none of the entries; rotate each one (${stale.join(', ')}) or put the old key back`, keyFile: src.file } };
    return { key, status: { key: 'loaded', keyFile: src.file, ...(stale.length ? { why: `sealed with another key, rotate: ${stale.join(', ')}` } : {}) } };
  }

  status(): VaultStatus {
    this.reload();
    return { ...this.key().status, entries: this.data.entries.length };
  }

  list(): VaultEntryMeta[] {
    this.reload();
    return this.data.entries.map((e) => this.meta(e));
  }

  /** w9741: deletion tombstones recorded when local entries were removed, keyed by entry name. */
  deleted(): Record<string, VaultTombstone> {
    this.reload();
    const out: Record<string, VaultTombstone> = {};
    for (const [k, t] of Object.entries(this.data.deleted ?? {})) out[k] = { ...t };
    return out;
  }

  private meta(e: VaultEntry): VaultEntryMeta {
    const { sealed: _s, keyId: _k, former: _f, ...meta } = e;
    return { ...meta, roles: [...meta.roles], machines: [...meta.machines], ...(meta.fromHub ? { fromHub: { ...meta.fromHub } } : {}) };
  }

  private find(name: string): VaultEntry {
    const e = this.data.entries.find((x) => x.name === name);
    if (!e) throw new Error(`no vault entry named ${name}`);
    return e;
  }

  private byId(id: string): VaultEntry | undefined {
    return this.data.entries.find((x) => x.id === id);
  }

  /** Lock, re-read, change, write: fffctl and the portal may both write. */
  private change<T>(fn: (key: Buffer | undefined) => T, needKey: boolean): T {
    return withFileLock(this.o.file, () => {
      forgetKey(this.o.file);
      this.readOf = '';
      this.reload();
      const k = this.key();
      if (needKey && !k.key) throw new Error(`the vault cannot seal values: ${k.status.why}`);
      const out = fn(k.key);
      // No old generations: a removed or rotated value leaves no copy behind.
      writeJsonOwned(this.o.file, this.data, this.o.chownLike, 0);
      this.readOf = fileKey(this.o.file);
      this.publishValues();
      return out;
    });
  }

  private checkGrant(i: UpdateInput & { kind: VaultKind }, adding = false, name?: string) {
    const app = appProblem(i.kind, i, adding, name);
    if (app) throw new Error(app);
    if (i.email !== undefined && i.email !== '') {
      if (i.kind !== 'claude' && i.kind !== 'gemini' && i.kind !== 'antigravity') throw new Error('an email is only for a Claude token or a Gemini credential (the account it belongs to)');
      const why = emailProblem(i.email);
      if (why) throw new Error(why);
    }
    if (i.share !== undefined && i.share !== 'owner' && i.share !== 'anyone') throw new Error('share is "owner" (the owner\'s own work only) or "anyone"');
    if (i.roles !== undefined && (!i.roles.length || i.roles.some((r) => !VAULT_ROLES.includes(r)))) throw new Error(`roles are one or more of ${VAULT_ROLES.join(', ')}`);
    if (i.machines !== undefined && (!i.machines.length || i.machines.some((m) => m !== '*' && !MACHINE.test(m)))) throw new Error('machines are machine ids (lower-case letters, digits, dashes) or "*" for every machine');
    if (i.owner !== undefined && i.owner !== '' && !/^[A-Za-z0-9._-]{1,64}$/.test(i.owner)) throw new Error('owner is a portal user id');
  }

  add(input: AddInput): VaultEntryMeta {
    if (!NAME.test(input.name)) throw new Error('a name is lower-case letters, digits, ".", "_" and "-", up to 40, e.g. ben-max');
    if (!VAULT_KINDS.includes(input.kind)) throw new Error(`kind is one of ${VAULT_KINDS.join(', ')}`);
    const i = { ...input, value: vaultValue(input.kind, input.value) };
    const bad = valueProblem(i.kind, i.value);
    if (bad) throw new Error(bad);
    if (i.kind === 'env') {
      const why = envNameProblem(i.env);
      if (why) throw new Error(why);
    } else if (i.env) throw new Error('env is only for kind env');
    const share = normalizeShare(i.share) ?? 'owner';
    const app = {
      ...(i.appId !== undefined ? { appId: i.appId.trim() } : {}),
      ...(i.appOwners !== undefined ? { appOwners: i.appOwners.map((o) => o.trim()) } : {}),
      ...(i.installations?.length ? { installations: i.installations } : {}),
      ...(i.uninstallOthers ? { uninstallOthers: true } : {}),
    };
    const grant = { kind: i.kind, share, owner: i.owner, ...(i.email ? { email: i.email.trim() } : {}), roles: i.roles ?? ['workers', 'standing'], machines: (i.machines ?? ['*']).map((m) => m.toLowerCase()), ...app };
    this.checkGrant(grant, true, i.name);
    if (share === 'owner' && !i.owner) throw new Error('an entry for its owner\'s own work needs --owner (a portal user id), or share it with "anyone"');
    return this.change((key) => {
      if (this.data.entries.some((e) => e.name === i.name)) throw new Error(`a vault entry named ${i.name} exists; rotate it instead`);
      const fp = fingerprintOf(i.value);
      const dup = this.data.entries.find((e) => e.fingerprint === fp);
      if (dup) throw new Error(`that value is already in the vault as ${dup.name}`);
      const at = this.now();
      const meta: VaultEntryMeta = { id: randomBytes(4).toString('hex'), name: i.name, kind: i.kind, ...(i.env ? { env: i.env } : {}), ...(i.owner ? { owner: i.owner } : {}), ...(grant.email ? { email: grant.email } : {}), share, roles: grant.roles, machines: grant.machines, ...app, ...(i.disabled ? { disabled: true } : {}), fingerprint: fp, last4: lastFourOf(i.kind, i.value), createdAt: at, updatedAt: at };
      this.data.entries.push({ ...meta, sealed: seal(key!, meta, i.value), keyId: keyIdOf(key!) });
      if (this.data.deleted?.[i.name]) {
        delete this.data.deleted[i.name];
        if (!Object.keys(this.data.deleted).length) delete this.data.deleted;
      }
      return meta;
    }, true);
  }

  rotate(name: string, raw: string): VaultEntryMeta {
    return this.change((key) => {
      const e = this.find(name);
      const value = vaultValue(e.kind, raw);
      const bad = valueProblem(e.kind, value);
      if (bad) throw new Error(bad);
      const fp = fingerprintOf(value);
      const dup = this.data.entries.find((x) => x.fingerprint === fp && x.id !== e.id);
      if (dup) throw new Error(`that value is already in the vault as ${dup.name}`);
      const at = this.now();
      refingerprint(e, fp);
      Object.assign(e, { last4: lastFourOf(e.kind, value), rotatedAt: at, updatedAt: at, sealed: seal(key!, e, value), keyId: keyIdOf(key!) });
      return this.meta(e);
    }, true);
  }

  update(name: string, patch: UpdateInput): VaultEntryMeta {
    return this.change(() => {
      const e = this.find(name);
      const p = {
        ...patch,
        ...(patch.share !== undefined ? { share: normalizeShare(patch.share) } : {}),
        ...(patch.machines ? { machines: patch.machines.map((m) => m.toLowerCase()) } : {}),
      };
      this.checkGrant({ ...p, kind: e.kind });
      const next = { ...e, ...p };
      if (next.owner === '') delete next.owner;
      if (typeof next.email === 'string') next.email = next.email.trim();
      if (!next.email) delete next.email;
      if (next.share === 'owner' && !next.owner) throw new Error('an entry for its owner\'s own work needs an owner');
      forgetOtherAccount(next, p.email?.trim(), e.email);
      Object.assign(e, next, { updatedAt: this.now() });
      if (!next.former) delete e.former;
      if (!next.owner) delete e.owner;
      if (!next.email) delete e.email;
      if (!next.disabled) delete e.disabled;
      if (!next.installations?.length) delete e.installations;
      if (!next.uninstallOthers) delete e.uninstallOthers;
      return this.meta(e);
    }, false);
  }

  /**
   * The same entry under another name (w748: host-ben-claude-1 became vault-ben-1). Its id, value, grants and fingerprint
   * stay, so the person's pool, the usage meters and the sessions' last pick carry over; only the name changes.
   */
  rename(from: string, to: string): VaultEntryMeta {
    if (!NAME.test(to)) throw new Error('a name is lower-case letters, digits, ".", "_" and "-", up to 40, e.g. vault-ben-1');
    return this.change(() => {
      const e = this.find(from);
      if (from !== to && this.data.entries.some((x) => x.name === to)) throw new Error(`a vault entry named ${to} exists`);
      Object.assign(e, { name: to, updatedAt: this.now() });
      if (this.data.deleted?.[to]) {
        delete this.data.deleted[to];
        if (!Object.keys(this.data.deleted).length) delete this.data.deleted;
      }
      return this.meta(e);
    }, false);
  }

  remove(name: string): VaultEntryMeta {
    return this.change(() => {
      const e = this.find(name);
      this.data.entries = this.data.entries.filter((x) => x.id !== e.id);
      let pickChanged = false;
      for (const [s, id] of this.lastPick) {
        if (id === e.id) {
          this.lastPick.delete(s);
          pickChanged = true;
        }
      }
      if (pickChanged) this.savePicks();
      if (!e.fromHub) {
        this.data.deleted ??= {};
        this.data.deleted[e.name] = { at: this.now(), fingerprint: e.fingerprint, kind: e.kind, ...(e.owner ? { owner: e.owner } : {}) };
      }
      return this.meta(e);
    }, false);
  }

  /**
   * One entry's value. Besides a run's own environment, `fffctl vault export` (root, in the VM) is the only way out of the
   * vault, for the FFBox host's nightly copy (docs/vault.md, section 12). No route, tool or listing calls it.
   */
  reveal(name: string): string {
    this.reload();
    const e = this.find(name);
    const { key } = this.key();
    const value = key ? this.open(key, e) : undefined;
    if (value === undefined) throw new Error(`${name} cannot be opened with the vault key (rotate it, or put the right key back)`);
    return value;
  }

  private open(key: Buffer, e: VaultEntry): string | undefined {
    try {
      return unseal(key, e);
    } catch {
      return undefined;
    }
  }

  /**
   * The Steam build account's credential for a daemon release job on `machineId` (w5551, steam_upload): the enabled env
   * entries of DAEMON_ONLY_ENV granted to `releases` (or still to `workers`) on that machine, by variable name. Never part
   * of a run's environment (forRun skips them).
   */
  releaseSecrets(machineId: string): { env: Record<string, string>; problems: string[] } {
    this.reload();
    const out = { env: {} as Record<string, string>, problems: [] as string[] };
    const mine = this.data.entries.filter((e) => e.kind === 'env' && !e.disabled && daemonOnly(e.env)
      && (e.roles.includes('releases') || e.roles.includes('workers'))
      && (e.machines.includes('*') || e.machines.some((m) => same(m, machineId))));
    if (!mine.length) return out;
    const { key, status } = this.key();
    if (!key) {
      out.problems.push(`the vault cannot open ${mine.map((e) => e.name).join(', ')}: ${status.why}`);
      return out;
    }
    for (const e of mine.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = e.env!.toUpperCase();
      if (name in out.env) continue;
      const v = this.open(key, e);
      if (v === undefined) out.problems.push(`vault entry ${e.name} does not open with this key (rotate it)`);
      else out.env[name] = v;
    }
    return out;
  }

  /** Tell redaction every value (on each load and change); a vault with no key teaches nothing. */
  private publishValues() {
    if (!this.o.onValues) return;
    const { key } = this.key();
    this.o.onValues(key ? [...this.data.entries.map((e) => this.open(key, e)).filter((v): v is string => !!v), key.toString('base64')] : []);
  }

  /** The Claude tokens the usage meters poll: every enabled claude entry the key opens, labelled by name. */
  claudeTokens(): { token: string; label: string; fingerprint: string; email?: string }[] {
    this.reload();
    const { key } = this.key();
    if (!key) return [];
    return this.data.entries
      .filter((e) => e.kind === 'claude' && !e.disabled)
      .map((e) => ({ e, token: this.open(key, e) }))
      .filter((x): x is { e: VaultEntry; token: string } => !!x.token)
      .map(({ e, token }) => ({ token, label: `${e.name} …${e.last4}`, fingerprint: e.fingerprint, ...(e.email ? { email: e.email } : {}) }));
  }

  /**
   * The enabled Claude entry called `name` and its token, when the key opens it: the one token the dispatcher is pinned to
   * (claudeAccounts.dispatcher "vault:<name>", w996). No grant or owner is checked: the setting is the consent, and the
   * dispatcher has no person whose pool it would be.
   */
  claudeByName(name: string): { entry: VaultEntryMeta; token: string } | undefined {
    this.reload();
    const e = this.data.entries.find((x) => x.name === name && x.kind === 'claude' && !x.disabled);
    const { key } = this.key();
    const token = e && key ? this.open(key, e) : undefined;
    return e && token ? { entry: this.meta(e), token } : undefined;
  }

  /**
   * w8926: `owner`'s own enabled Claude entries with their values, for the hub to lend a cell they allowed (server/
   * claudeLending.ts). Only entries they own, and none the hub itself was lent. Never listed or logged. Undefined when the
   * key is not loaded or one of them does not open: the hub then sends the cell nothing rather than a short list, which
   * would take back what it holds (a key problem here must not stop every project's runs).
   */
  lendable(owner: string): LentClaude[] | undefined {
    this.reload();
    const { key, status } = this.key();
    if (!key || status.key !== 'loaded') return undefined;
    const out: LentClaude[] = [];
    for (const e of this.data.entries) {
      if (!(LENT_KINDS as readonly string[]).includes(e.kind) || e.disabled || e.fromHub || !e.owner || !same(e.owner, owner)) continue;
      const value = this.open(key, e);
      if (!value) return undefined;
      out.push({ id: e.id, name: e.name, ...(e.kind === 'claude' ? {} : { kind: e.kind as LentKind }), owner: e.owner, ...(e.email ? { email: e.email } : {}), share: e.share, roles: [...e.roles], machines: [...e.machines], value });
    }
    return out;
  }

  /**
   * w8926, on a cell (docs/vault.md §17): make this vault's entries from the hub exactly `items`, in one locked write.
   * An entry from the hub is found by its hub id and rotated or regranted to match; a new one takes over a local, enabled
   * Claude entry of the same owner with the same value (it is adopted, its name kept), or with the same name when both
   * carry the same account email (a rotated copy of the same account), else it is added under the hub's name
   * (`<name>-hub` when a local entry holds that name, which is then left as it is). Entries from the hub that are not
   * in `items` are removed, adopted ones too: the owner withdrew them. `mayOwn` says whether a person may own one here (an
   * owner of this project); the items of anyone else are refused and theirs removed.
   */
  syncFromHub(items: LentClaude[], mayOwn?: (person: string) => boolean): HubSync {
    const out: HubSync = { added: [], adopted: [], rotated: [], updated: [], removed: [], problems: [] };
    const take: LentClaude[] = [];
    const ids = new Set<string>();
    const fps = new Set<string>();
    for (const i of items) {
      // w10805: portal-pool entries (`share === 'anyone'`) serve any project cell regardless of who owns the entry;
      // personal entries (`share === 'owner'`) still require `mayOwn(i.owner)` so they never land on a cell their owner is not in.
      const why = !HUB_ID.test(i.id)
        ? 'a malformed hub id'
        : !NAME.test(i.name)
          ? 'a malformed name'
          : ids.has(i.id)
            ? 'listed twice'
            : i.share === 'owner' && mayOwn && !mayOwn(i.owner)
              ? `its owner ${i.owner} is not a member of this project`
              : valueProblem(i.kind ?? 'claude', i.value);
      let grantWhy: string | undefined;
      if (!why) {
        try {
          this.checkGrant({ kind: i.kind ?? 'claude', owner: i.owner, share: i.share, roles: i.roles, machines: i.machines, ...(i.email ? { email: i.email } : {}) });
        } catch (e) {
          grantWhy = (e as Error).message;
        }
      }
      const fp = fingerprintOf(i.value);
      if (why || grantWhy || fps.has(fp)) {
        out.problems.push(`${NAME.test(i.name) ? i.name : 'an entry'}: ${why ?? grantWhy ?? 'the same value twice'}`);
        continue;
      }
      ids.add(i.id);
      fps.add(fp);
      take.push(i);
    }
    const canRename = (e: VaultEntry, i: LentClaude) => e.name !== i.name && !this.data.entries.some((x) => x.name === i.name && x.id !== e.id);
    const unchanged = (e: VaultEntry, i: LentClaude) =>
      !canRename(e, i) && e.kind === (i.kind ?? 'claude') && e.fingerprint === fingerprintOf(i.value) && same(e.owner, i.owner) && (e.email ?? '') === (i.email ?? '') && e.share === i.share && e.roles.join() === i.roles.join() && e.machines.join() === i.machines.map((m) => m.toLowerCase()).join() && !e.disabled;
    // Nothing to write when every entry is as the hub has it (the hub sends again every ten minutes).
    this.reload();
    const now = this.data.entries.filter((e) => e.fromHub);
    if (now.length === take.length && take.every((i) => now.some((e) => e.fromHub!.id === i.id && unchanged(e, i)))) return out;
    return this.change((key) => {
      const at = this.now();
      const grant = (e: VaultEntry, i: LentClaude) => {
        e.owner = i.owner;
        e.share = i.share;
        e.roles = [...i.roles];
        e.machines = i.machines.map((m) => m.toLowerCase());
        forgetOtherAccount(e, i.email);
        if (i.email) e.email = i.email;
        else delete e.email;
        delete e.disabled;
      };
      const reseal = (e: VaultEntry, i: LentClaude) => {
        refingerprint(e, fingerprintOf(i.value));
        Object.assign(e, { last4: lastFourOf(i.kind ?? 'claude', i.value), rotatedAt: at, sealed: seal(key!, e, i.value), keyId: keyIdOf(key!) });
      };
      const wanted = new Set(take.map((i) => i.id));
      let pickChanged = false;
      for (const e of [...this.data.entries]) {
        if (!e.fromHub || wanted.has(e.fromHub.id)) continue;
        this.data.entries = this.data.entries.filter((x) => x.id !== e.id);
        for (const [s, id] of this.lastPick) {
          if (id === e.id) {
            this.lastPick.delete(s);
            pickChanged = true;
          }
        }
        out.removed.push(e.name);
      }
      if (pickChanged) this.savePicks();
      for (const i of take) {
        const fp = fingerprintOf(i.value);
        const clash = (e: VaultEntry) => this.data.entries.find((x) => x.fingerprint === fp && x.id !== e.id);
        let e = this.data.entries.find((x) => x.fromHub?.id === i.id);
        if (e) {
          if (unchanged(e, i)) continue;
          if (canRename(e, i)) e.name = i.name;
          if (e.fingerprint !== fp) {
            const dup = clash(e);
            if (dup) {
              out.problems.push(`${e.name}: its new value is already here as ${dup.name}`);
              continue;
            }
            reseal(e, i);
            out.rotated.push(e.name);
          } else out.updated.push(e.name);
          grant(e, i);
          e.updatedAt = at;
          continue;
        }
        // The same value, already here: the same owner's enabled copy is taken over; anyone else's, a disabled one or one
        // the hub lent under another id (a value moving between hub entries: the next push settles it) is left alone.
        e = this.data.entries.find((x) => x.fingerprint === fp);
        if (e) {
          if (e.kind !== (i.kind ?? 'claude') || !same(e.owner, i.owner) || e.fromHub || e.disabled) {
            out.problems.push(`${i.name}: its value is already here as ${e.name}, ${e.fromHub ? 'lent under another entry' : e.disabled ? 'switched off here' : `not ${i.owner}'s ${i.kind === 'antigravity' ? 'Antigravity' : 'Claude'} entry`}`);
            continue;
          }
          grant(e, i);
          Object.assign(e, { fromHub: { id: i.id, adopted: true }, updatedAt: at });
          out.adopted.push(e.name);
          continue;
        }
        // The same name: the same owner's own enabled Claude entry of the same account (both name the same email), with an
        // older value, is taken over and given the hub's. Without that proof the pasted copy may be another account: it
        // stays, and the hub's entry is added beside it as <name>-hub.
        const named = this.data.entries.find((x) => x.name === i.name);
        if (named && !named.fromHub && !named.disabled && named.kind === (i.kind ?? 'claude') && same(named.owner, i.owner) && !!named.email && !!i.email && same(named.email, i.email)) {
          reseal(named, i);
          grant(named, i);
          Object.assign(named, { fromHub: { id: i.id, adopted: true }, updatedAt: at });
          out.adopted.push(named.name);
          continue;
        }
        const name = !named ? i.name : `${i.name.slice(0, 36)}-hub`;
        if (this.data.entries.some((x) => x.name === name)) {
          out.problems.push(`${i.name}: the names ${i.name} and ${name} are both taken here`);
          continue;
        }
        const meta: VaultEntryMeta = { id: randomBytes(4).toString('hex'), name, kind: i.kind ?? 'claude', owner: i.owner, ...(i.email ? { email: i.email } : {}), share: i.share, roles: [...i.roles], machines: i.machines.map((m) => m.toLowerCase()), fromHub: { id: i.id }, fingerprint: fp, last4: lastFourOf(i.kind ?? 'claude', i.value), createdAt: at, updatedAt: at };
        this.data.entries.push({ ...meta, sealed: seal(key!, meta, i.value), keyId: keyIdOf(key!) });
        out.added.push(name);
      }
      return out;
    }, take.length > 0);
  }

  /**
   * Whether `person` has a Claude pool: an enabled Claude entry they own that the key opens. What set_app_config checks before
   * it names them in vault.unattributed (w1289); their runs would otherwise not start (section 4, "No token, no run").
   */
  hasClaudeFor(person: string): boolean {
    this.reload();
    const { key } = this.key();
    if (!key) return false;
    return this.data.entries.some((e) => e.kind === 'claude' && !e.disabled && same(e.owner, person) && !!this.open(key, e));
  }

  /**
   * Whether `person` has an Antigravity (Google) pool: an enabled Antigravity sign-in they own that the key opens (w10803).
   */
  hasAgyFor(person: string): boolean {
    this.reload();
    const { key } = this.key();
    if (!key) return false;
    return this.data.entries.some((e) => e.kind === 'antigravity' && !e.disabled && same(e.owner, person) && !!this.open(key, e));
  }

  /** Every enabled Antigravity CLI sign-in the key opens, with its bundle: the daily check's list (server/agyAccounts.ts, w8013). */
  agySignIns(): { entry: VaultEntryMeta; token: string }[] {
    this.reload();
    const { key } = this.key();
    if (!key) return [];
    return this.data.entries
      .filter((e) => e.kind === 'antigravity' && !e.disabled)
      .map((e) => ({ entry: this.meta(e), token: this.open(key, e) }))
      .filter((x): x is { entry: VaultEntryMeta; token: string } => !!x.token);
  }

  /**
   * w10804: every enabled, openable Antigravity CLI sign-in eligible for `person` given their pool preference:
   * - `ownPoolOnly`: only `person`'s own sign-ins.
   * - `poolPref = "vault:<name>"`: that pinned sign-in, if it serves `person` (`servesPerson`).
   * - `poolPref = "<otherLogin>"`: that owner's sign-ins.
   * - default (`'pool'`): every sign-in that serves `person` (`servesPerson`): own, shared with anyone, lent by the hub;
   *   `'own-first'`: the same without another person's owner-only one (`servesUnder`).
   */
  agyCandidatesFor(
    person: string | undefined,
    opts?: { poolPref?: string; ownPoolOnly?: boolean },
  ): { entry: VaultEntryMeta; token: string }[] {
    const all = this.agySignIns();
    if (opts?.ownPoolOnly) return all.filter((x) => same(x.entry.owner, person));
    return all.filter((x) => agyOffered(x.entry, person, opts?.poolPref));
  }

  /**
   * w10804: multi-account Google (Antigravity) pool picker using `pickAgyPool()` (`rankQuotaCandidates`),
   * automatically rotating across multiple Google accounts and skipping capped (`agyCap`), exhausted, or unhealthy sign-ins.
   * Returns `undefined` when zero eligible sign-ins exist; returns `{ held, views }` when all eligible sign-ins are blocked;
   * returns `{ entry, token, view, pick }` when a usable sign-in is chosen.
   */
  pickAgy(
    person: string | undefined,
    opts?: {
      poolPref?: string;
      ownPoolOnly?: boolean;
      sticky?: string;
      agyInfo?: VaultContext['agyInfo'];
      agyHeld?: VaultContext['agyHeld'];
      liveOn?: (fp: string) => number;
      offsetHours?: number;
      now?: number;
    },
  ): { entry?: VaultEntryMeta; token?: string; view?: AgyPoolView; held?: { why: string; next?: string }; views: Map<string, AgyPoolView>; pick: AgyPoolPick } | undefined {
    const candidates = this.agyCandidatesFor(person, opts);
    if (!candidates.length) return undefined;
    const toPoolAccount = (c: { entry: VaultEntryMeta; token: string }): AgyPoolAccount => {
      const info = opts?.agyInfo?.(c.entry.name);
      const capHeld = opts?.agyHeld?.(c.entry.name);
      return {
        id: c.entry.id,
        name: c.entry.name,
        fingerprint: c.entry.fingerprint,
        owner: c.entry.owner,
        share: c.entry.share,
        ...(info?.quota ? { quota: info.quota } : {}),
        ...(info?.unhealthy ? { unhealthy: info.unhealthy } : {}),
        ...(capHeld ? { capHeld } : {}),
        ...(info?.capPercent !== undefined ? { capPercent: info.capPercent } : {}),
        ...(opts?.liveOn ? { others: opts.liveOn(c.entry.fingerprint) } : {}),
      };
    };
    const byId = new Map(candidates.map((c) => [c.entry.id, c] as const));
    const pickOpts = { sticky: opts?.sticky, preferOwner: person, offsetHours: opts?.offsetHours, now: opts?.now };
    if (opts?.poolPref?.toLowerCase() === 'own-first' && person) {
      const own = candidates.filter((c) => same(c.entry.owner, person));
      if (own.length) {
        const ownPick = pickAgyPool(own.map(toPoolAccount), pickOpts);
        if (ownPick.account) {
          const hit = byId.get(ownPick.account.id)!;
          return { entry: hit.entry, token: hit.token, view: ownPick.views.get(hit.entry.id), views: ownPick.views, pick: ownPick };
        }
      }
    }
    const pick = pickAgyPool(candidates.map(toPoolAccount), pickOpts);
    if (pick.account) {
      const hit = byId.get(pick.account.id)!;
      return { entry: hit.entry, token: hit.token, view: pick.views.get(hit.entry.id), views: pick.views, pick };
    }
    return { held: pick.held, views: pick.views, pick };
  }

  /**
   * The Antigravity CLI sign-in a person's agy session runs on (w8912, config agentProvider): their own (owner), else one
   * that serves them (`servesPerson`), oldest first. Undefined when there is none or none opens.
   * For ranked multi-account rotation with cap/quota/health filtering, use `pickAgy()`.
   */
  agyFor(person: string | undefined): { entry: VaultEntryMeta; token: string } | undefined {
    const all = this.agySignIns();
    return all.find((x) => same(x.entry.owner, person)) ?? all.find((x) => servesPerson(x.entry, person));
  }

  /** w8996: the enabled Antigravity sign-in of that entry name (config orchestrator.agySignIn), with its value, or undefined. */
  agyByName(name: string): { entry: VaultEntryMeta; token: string } | undefined {
    return this.agySignIns().find((x) => x.entry.name === name);
  }

  /**
   * w9028: the Antigravity sign-in config orchestrator.agySignIn names, read the way claudeAccounts reads a Claude pin:
   * "vault:<entry name>" (that one entry), "pool:<login>" (the oldest sign-in in that person's own pool: one they own, never
   * a shared one of someone else's), or a bare entry name (w8996's form, read as "vault:<name>" so the live "agy-ben" keeps
   * working with no config change). Undefined when it names none the key opens.
   */
  agyForPin(pin: string): { entry: VaultEntryMeta; token: string } | undefined {
    const p = parseAgyPin(pin);
    if (!p) return undefined;
    if (p.pool) return this.agySignIns().find((x) => same(x.entry.owner, p.pool));
    return this.agyByName(p.name!);
  }

  /**
   * w9028: every person's subscriptions, Claude tokens and Antigravity sign-ins alike: the enabled entries of a subscription
   * kind they own, keyed by owner (lower case), each kind oldest first. One store (vault.json), one shape (VaultEntry), one
   * owner field: what `fffctl vault list` and system_status show as a person's pool. Entries with no owner are left out (no
   * pool holds them). Values are never read here.
   */
  subscriptions(): Map<string, VaultEntryMeta[]> {
    this.reload();
    const out = new Map<string, VaultEntryMeta[]>();
    for (const e of this.data.entries) {
      if (!(SUBSCRIPTION_KINDS as readonly string[]).includes(e.kind) || e.disabled || !e.owner) continue;
      const list = out.get(e.owner.toLowerCase()) ?? [];
      list.push(this.meta(e));
      out.set(e.owner.toLowerCase(), list);
    }
    for (const list of out.values()) list.sort((a, b) => SUBSCRIPTION_KINDS.indexOf(a.kind as SubscriptionKind) - SUBSCRIPTION_KINDS.indexOf(b.kind as SubscriptionKind));
    return out;
  }

  /** Every enabled Gemini entry the key opens, with its value: the daily check's list (server/geminiAccounts.ts, w8013). */
  geminiKeys(): { entry: VaultEntryMeta; token: string }[] {
    this.reload();
    const { key } = this.key();
    if (!key) return [];
    return this.data.entries
      .filter((e) => e.kind === 'gemini' && !e.disabled)
      .map((e) => ({ entry: this.meta(e), token: this.open(key, e) }))
      .filter((x): x is { entry: VaultEntryMeta; token: string } => !!x.token);
  }

  /** Every enabled GitHub entry the key opens, with its value: the health probe's list (server/githubTokens.ts, w868). */
  githubTokens(): { entry: VaultEntryMeta; token: string }[] {
    this.reload();
    const { key } = this.key();
    if (!key) return [];
    return this.data.entries
      .filter((e) => e.kind === 'github' && !e.disabled)
      .map((e) => ({ entry: this.meta(e), token: this.open(key, e) }))
      .filter((x): x is { entry: VaultEntryMeta; token: string } => !!x.token);
  }

  /**
   * The GitHub token the portal's own reads use for a person's work (w868): their own entry first, then one shared with
   * anyone, by name; none known to be refused or expired. The portal is not a machine, so no role or machine grant applies:
   * machines.githubFromVault's "portal" is the consent.
   */
  githubFor(person: string | undefined, usable: (fingerprint: string) => boolean = () => true): { entry: VaultEntryMeta; token: string } | undefined {
    const run: VaultRun = { machineId: 'portal', role: 'orchestrator', userId: person };
    const order = (e: VaultEntryMeta) => `${same(e.owner, person) ? 0 : 1}${e.name}`;
    return this.githubTokens()
      .filter((x) => eligible(x.entry, run) && usable(x.entry.fingerprint))
      .sort((a, b) => order(a.entry).localeCompare(order(b.entry)))[0];
  }

  /** Every enabled GitHub App the key opens, with its private key: what server/githubApps.ts signs with (w1519). */
  githubApps(): { entry: VaultEntryMeta; key: string }[] {
    this.reload();
    const { key } = this.key();
    if (!key) return [];
    return this.data.entries
      .filter((e) => e.kind === 'github-app' && !e.disabled)
      .map((e) => ({ entry: this.meta(e), key: this.open(key, e) }))
      .filter((x): x is { entry: VaultEntryMeta; key: string } => !!x.key);
  }

  /**
   * The GitHub Apps a run may use (w1519): granted to its role and machine, and its owner's work or shared with anyone,
   * like any entry. Never a key: the run gets installation tokens, by name (FF_GH_APP_NAMES).
   */
  githubAppsFor(run: VaultRun): VaultEntryMeta[] {
    this.reload();
    return this.data.entries.filter((e) => e.kind === 'github-app' && eligible(e, run)).map((e) => this.meta(e));
  }

  /** The pick's view of one Claude entry: its meters, and the processes live on it other than `except`'s. */
  private poolToken(e: VaultEntry, usageOf: ((fp: string) => PlanUsage | undefined) | undefined, liveOn: ((fp: string, except?: string) => number) | undefined, except: string | undefined, now: number, reservedFor?: (fp: string) => string | undefined, limits: PoolLimits = POOL_DEFAULTS): PoolToken {
    const r = this.recent.get(e.fingerprint);
    let pending = 0;
    if (r) {
      for (const [sid, at] of r) {
        if (now - at > PENDING_MS) r.delete(sid);
        else if (sid !== except) pending++;
      }
    }
    // A start in progress is not in the live counts yet; whichever is more, never both (the same process).
    const usage = usageOf?.(e.fingerprint);
    // The dispatcher's credential or the host token (w971): its reserve is kept from everything but the dispatcher.
    const reserveFor = reservedFor?.(e.fingerprint);
    return { id: e.id, name: e.name, fingerprint: e.fingerprint, owner: e.owner, usage, others: Math.max(liveOn?.(e.fingerprint, except) ?? 0, pending), ...(reserveFor ? { reserve: reserveOf(usage, limits, now), reserveFor } : {}) };
  }

  /**
   * Every person's Claude pool as the rules read it now (system_status, `fffctl vault list`): each enabled token with its
   * state and how many processes run on it. The state is the worker's reading (the strictest).
   */
  pools(o: { usageOf?: (fp: string) => PlanUsage | undefined; liveOn?: (fp: string, except?: string) => number; limits?: PoolLimitsOf; now?: () => number; reservedFor?: (fp: string) => string | undefined }): Map<string, { entry: VaultEntryMeta; view: PoolView; live: number; priority: boolean }[]> {
    this.reload();
    const limits = o.limits?.() ?? POOL_DEFAULTS;
    const now = o.now?.() ?? Date.now();
    const tokens = new Map<string, { e: VaultEntry; t: PoolToken }[]>();
    for (const e of this.data.entries) {
      if (e.kind !== 'claude' || e.disabled || !e.owner) continue;
      const list = tokens.get(e.owner.toLowerCase()) ?? [];
      list.push({ e, t: this.poolToken(e, o.usageOf, o.liveOn, undefined, now, o.reservedFor, limits) });
      tokens.set(e.owner.toLowerCase(), list);
    }
    const out = new Map<string, { entry: VaultEntryMeta; view: PoolView; live: number; priority: boolean }[]>();
    for (const [person, list] of tokens) {
      // `priority`: the token a new worker would get now (w979), at most one per pool; none when nothing may serve a worker.
      const pick = pickPool(list.map((x) => x.t), { orchestrator: false, limits, now });
      const first = pick.token?.id;
      // Listed as the picker reads it (w1659, hybrid w9194): the tokens a worker may take first, each part ranked by
      // rankPoolTokens (weekly-only by soonest reset, 5-hour by weighted score, mixed by best 5-hour vs soonest weekly-only),
      // with the states it read (the near-reset caps need the whole pool, w1539).
      const byId = new Map(list.map((x) => [x.t.id, x] as const));
      const okTokens = rankPoolTokens(list.filter((x) => usable(pick.views.get(x.t.id)!)).map((x) => x.t), limits, now);
      const restTokens = rankPoolTokens(list.filter((x) => !usable(pick.views.get(x.t.id)!)).map((x) => x.t), limits, now);
      out.set(
        person,
        [...okTokens, ...restTokens].map((t) => {
          const e = byId.get(t.id)!.e;
          return { entry: this.meta(e), view: pick.views.get(t.id)!, live: t.others, priority: t.id === first };
        }),
      );
    }
    return out;
  }

  /**
   * w10804: a person's effective Claude pool (their own entries + shared `share: 'anyone'` portal pool entries,
   * respecting `poolPref` and `ownPoolOnly`), ranked and judged by `pickPool` / `rankPoolTokens`.
   * Unlike `pools()` (which groups by owner for display), this includes shared portal pool tokens for invited members
   * with zero personal vault entries. With `on` (w11701), only the tokens granted to that role and machine, as `forRun` starts
   * a run there (no machine: any the role has) and, as there, only those that open with this key (w11709); without it
   * neither is read.
   */
  claudePoolFor(
    person: string | undefined,
    o: {
      poolPref?: string;
      ownPoolOnly?: boolean;
      on?: { role: VaultRole | 'ops'; machineId?: string };
      usageOf?: (fp: string) => PlanUsage | undefined;
      liveOn?: (fp: string, except?: string) => number;
      limits?: PoolLimitsOf;
      now?: () => number;
      reservedFor?: (fp: string) => string | undefined;
    } = {},
  ): { entry: VaultEntryMeta; view: PoolView; live: number; priority: boolean }[] {
    this.reload();
    const limits = o.limits?.() ?? POOL_DEFAULTS;
    const now = o.now?.() ?? Date.now();
    const run: VaultRun = {
      machineId: '*',
      role: 'orchestrator',
      userId: person,
      ...(o.poolPref ? { claudeOwner: o.poolPref } : {}),
      ...(o.ownPoolOnly ? { ownPoolOnly: true } : {}),
    };
    const key = o.on ? this.key().key : undefined;
    const granted = (e: VaultEntry) => !o.on || (eligible(e, { ...run, role: o.on.role, machineId: o.on.machineId ?? e.machines[0] ?? '*' }) && (!key || this.open(key, e) !== undefined));
    const entries = this.data.entries.filter((e) => e.kind === 'claude' && eligible(e, run) && granted(e));
    if (!entries.length) return [];
    const list = entries.map((e) => ({ e, t: this.poolToken(e, o.usageOf, o.liveOn, undefined, now, o.reservedFor, limits) }));
    const pick = pickPool(list.map((x) => x.t), { orchestrator: false, limits, preferOwner: person, now });
    const first = pick.token?.id;
    const byId = new Map(list.map((x) => [x.t.id, x] as const));
    const okTokens = rankPoolTokens(list.filter((x) => usable(pick.views.get(x.t.id)!)).map((x) => x.t), limits, now, person);
    const restTokens = rankPoolTokens(list.filter((x) => !usable(pick.views.get(x.t.id)!)).map((x) => x.t), limits, now, person);
    return [...okTokens, ...restTokens].map((t) => {
      const e = byId.get(t.id)!.e;
      return { entry: this.meta(e), view: pick.views.get(t.id)!, live: t.others, priority: t.id === first };
    });
  }

  /** The entry a session's account key names (`token:<fingerprint>` Claude, `agy:<fingerprint>` Google), by its value now, else by an earlier one (w11675). */
  private entryOf(account: string): VaultEntry | undefined {
    const [, scheme, fp] = ACCOUNT_KEY.exec(account) ?? [];
    if (!fp) return undefined;
    const mine = this.data.entries.filter((e) => e.kind === (scheme === 'agy' ? 'antigravity' : 'claude'));
    return mine.find((e) => e.fingerprint === fp) ?? mine.find((e) => e.former?.includes(fp));
  }

  /** The entry a session's account key names, disabled ones too, whether or not it was rotated since the process started (w11675). */
  accountEntry(account: string): VaultEntryMeta | undefined {
    this.reload();
    const e = this.entryOf(account);
    return e && this.meta(e);
  }

  /**
   * w11675: `account` as the vault keys it now. A process keeps the key of the value it started with, and a rotated entry is
   * still the same account: compare keys through this, never a process's own key with an entry's fingerprint. A key of no
   * entry comes back as it is. `keyNow` is the same for many sessions, from one look at the file.
   */
  currentKey(account: string): string {
    return this.keyNow()(account);
  }

  keyNow(): (account: string) => string {
    this.reload();
    return (account) => {
      const e = this.entryOf(account);
      return e ? `${account.slice(0, account.indexOf(':'))}:${e.fingerprint}` : account;
    };
  }

  /** w10805: whether a session's account key names no enabled entry here any more. A rotated entry is not gone (w11675). */
  gone(account: string): boolean {
    if (!ACCOUNT_KEY.test(account)) return false;
    this.reload();
    const e = this.entryOf(account);
    return !e || !!e.disabled;
  }

  /**
   * w11675: whether the Google sign-in `account` may serve `person`'s worker under their pool setting: theirs, shared, lent
   * by the hub, or of the person whose pool they use (every sign-in `agyCandidatesFor` offers them). True for a key of no entry (`gone`).
   */
  agyServes(account: string, person: string, poolPref?: string): boolean {
    this.reload();
    const e = this.entryOf(account);
    return !e || agyOffered(e, person, poolPref);
  }

  /**
   * w10805: whether `account` ("token:<fingerprint>") may serve `person` under their pool setting, by the rule that picks a
   * run's token (`eligible`): a member on an account shared with anyone is where they belong, whoever owns it.
   */
  claudeServes(account: string, person: string, poolPref?: string): boolean {
    this.reload();
    const run: VaultRun = { machineId: '*', role: 'orchestrator', userId: person, ...(poolPref ? { claudeOwner: poolPref } : {}) };
    const e = this.entryOf(account);
    return e?.kind === 'claude' && eligible(e, run);
  }

  /**
   * w11685: the account of `run`'s person's own that a start under own-first would get now (as forRun picks it), or undefined
   * when none of theirs may serve the run or their setting is another. A process on a shared account goes back to it.
   */
  ownFirstPick(run: VaultRun, o: Omit<Parameters<Vault['forRun']>[1], 'claude'>): VaultEntryMeta | undefined {
    if (!isOwnFirst(run.claudeOwner) || !run.userId) return undefined;
    this.reload();
    const { key } = this.key();
    if (!key) return undefined;
    const own = this.data.entries.filter((e) => e.kind === 'claude' && same(e.owner, run.userId) && eligible(e, run) && !!this.open(key, e));
    if (!own.length) return undefined;
    const limits = o.limits?.() ?? POOL_DEFAULTS;
    const now = o.now?.() ?? Date.now();
    const tokens = own.map((e) => this.poolToken(e, o.usageOf, o.liveOn, run.sessionId, now, o.reservedFor, limits));
    const sticky = run.sessionId ? this.lastPick.get(run.sessionId) : undefined;
    const pick = pickPool(tokens, { orchestrator: run.role === 'orchestrator', ops: run.role === 'ops', limits, sticky, preferOwner: run.userId, now });
    const e = pick.token && this.byId(pick.token.id);
    return e ? this.meta(e) : undefined;
  }

  /** The fingerprint of the Claude entry a session ran on last (persisted across restarts, w10138), for attributing its stopped session. */
  lastPickOf(sessionId: string): string | undefined {
    const id = this.lastPick.get(sessionId);
    return id ? this.byId(id)?.fingerprint : undefined;
  }

  /**
   * What a run gets (docs/vault.md, section 3): with `claude`, one Claude token chosen by the pool rules (tokenPool.ts); and every other
   * entry granted to the run's role and machine, as environment. Nothing when the key is missing (the problems say so).
   */
  forRun(run: VaultRun, o: { claude: boolean; github?: boolean; githubUsable?: (fingerprint: string) => boolean; usageOf?: (fingerprint: string) => PlanUsage | undefined; liveOn?: (fingerprint: string, exceptSession?: string) => number; limits?: PoolLimitsOf; now?: () => number; reservedFor?: (fingerprint: string) => string | undefined }): RunSecrets {
    this.reload();
    const out: RunSecrets = { env: {}, problems: [] };
    // GitHub entries only where machines.githubFromVault is on (w868), and none known to be refused or expired.
    const granted = this.data.entries.filter((e) => eligible(e, run) && (e.kind !== 'github' || (!!o.github && (o.githubUsable?.(e.fingerprint) ?? true))));
    const wanted = granted.filter((e) => e.kind !== 'claude' || o.claude);
    if (o.claude) out.poolSize = granted.filter((e) => e.kind === 'claude').length;
    if (!wanted.length) return out;
    const { key, status } = this.key();
    if (!key) {
      out.problems.push(`the vault cannot open ${wanted.map((e) => e.name).join(', ')}: ${status.why}`);
      return out;
    }
    // One value per variable: the run's person's own entry first, then by name (two entries giving GH_TOKEN never race).
    const order = (e: VaultEntryMeta) => `${same(e.owner, e.kind === 'github' ? (run.githubOwner ?? run.userId) : run.userId) ? 0 : 1}${e.name}`;
    for (const e of [...granted].sort((a, b) => order(a).localeCompare(order(b)))) {
      if (e.kind === 'claude') continue;
      const name = e.kind === 'github' ? 'GH_TOKEN' : e.env;
      if (!name || name in out.env || daemonOnly(name)) continue;
      const v = this.open(key, e);
      if (!v) {
        out.problems.push(`vault entry ${e.name} does not open with this key (rotate it)`);
        continue;
      }
      out.env[name] = v;
      if (e.kind === 'github') out.github = this.meta(e);
    }
    if (o.claude) {
      const sticky = run.sessionId ? this.lastPick.get(run.sessionId) : undefined;
      const limits = o.limits?.() ?? POOL_DEFAULTS;
      const now = o.now?.() ?? Date.now();
      const tried = new Set<string>();
      const ownFirst = isOwnFirst(run.claudeOwner) && !!run.userId;
      // A token that does not open (sealed by another key) is skipped for the next best.
      const tryList = (subset: VaultEntry[]): boolean => {
        for (;;) {
          const tokens = subset.filter((e) => !tried.has(e.id)).map((e) => this.poolToken(e, o.usageOf, o.liveOn, run.sessionId, now, o.reservedFor, limits));
          if (!tokens.length) return false;
          const pick = pickPool(tokens, { orchestrator: run.role === 'orchestrator', ops: run.role === 'ops', limits, sticky, preferOwner: run.userId, now });
          if (!pick.token) {
            const { token: heldId, ...hold } = pick.held!;
            const on = heldId ? this.byId(heldId) : undefined;
            const view = heldId ? pick.views.get(heldId) : undefined;
            out.claudeHold = { ...hold, ...(on && view ? { account: { label: `${on.name} …${on.last4}`, ...(on.owner ? { owner: on.owner } : {}), why: view.why, ...(view.until ? { until: view.until } : {}) } } : {}) };
            return false;
          }
          const e = this.byId(pick.token.id)!;
          const v = this.open(key, e);
          if (v) {
            if (run.sessionId) {
              const prev = this.lastPick.get(run.sessionId);
              this.lastPick.delete(run.sessionId);
              this.lastPick.set(run.sessionId, e.id);
              // Oldest first: a portal that runs for months keeps the last few thousand sessions' picks only.
              let evicted = false;
              if (this.lastPick.size > MAX_LAST_PICKS) {
                this.lastPick.delete(this.lastPick.keys().next().value!);
                evicted = true;
              }
              if (prev !== e.id || evicted) this.savePicks();
              const r = this.recent.get(e.fingerprint) ?? new Map<string, number>();
              r.set(run.sessionId, now);
              this.recent.set(e.fingerprint, r);
            }
            out.claude = { entry: this.meta(e), token: v, how: pick.how ?? 'normal' };
            return true;
          }
          tried.add(pick.token.id);
          out.problems.push(`vault entry ${pick.token.name} does not open with this key (rotate it)`);
        }
      };
      const allClaude = granted.filter((e) => e.kind === 'claude');
      const ownClaude = ownFirst ? allClaude.filter((e) => same(e.owner, run.userId)) : [];
      if (!(ownClaude.length && tryList(ownClaude))) {
        out.claudeHold = undefined;
        tryList(allClaude);
      }
      if (!out.claude && run.sessionId && sticky && tried.has(sticky)) {
        this.lastPick.delete(run.sessionId);
        this.savePicks();
      }
    }
    return out;
  }
}

/**
 * The portal's vault and what choosing a token needs, set once by server/index.ts: the usage meters' numbers per token
 * (`usageOf`, by fingerprint), how many live sessions run on each (`liveOn`), and the system payer's user id for runs
 * nobody asked for (`payer`). Unset (tests, the daemon), machineRunEnv gives what it gave before the vault.
 */
export interface VaultContext {
  vault: Vault;
  usageOf?: (fingerprint: string) => PlanUsage | undefined;
  /** Live processes on a token, not counting `exceptSession`'s own. */
  liveOn?: (fingerprint: string, exceptSession?: string) => number;
  /** w6381: liveOn for one pick, counted in one pass (secrets.ts liveCounter); used before liveOn when set. */
  liveOnNow?: () => (fingerprint: string, exceptSession?: string) => number;
  /** The system-wide pool limits in effect (config vault.pool), read at each pick. */
  limits?: PoolLimitsOf;
  /** Whether a Claude entry (by fingerprint) is also the dispatcher's credential or the host token, and for whom its reserve is kept (w971). */
  reservedFor?: (fingerprint: string) => string | undefined;
  /** The clock the pool reads (tests); default the current time. */
  now?: () => number;
  payer?: () => string | undefined;
  /** Whose Claude pool a person's work runs on (w1717, poolOwnerOf over AppSettings.pool); unset, their own. */
  poolOf?: (person: string) => string;
  /**
   * The credential key ("token:<fingerprint>") the dispatcher's live process runs on (w5891): on a pool ("pool:<login>") its
   * reserve is kept on the token it is on now. Unset or not running: no reserve.
   */
  dispatcherOn?: () => string | undefined;
  /** w8912: the runtime a role's sessions run on (config agentProvider, config.ts agentProviderFor); unset, Claude. */
  providerOf?: (role: import('./config.ts').ProviderRole) => import('./config.ts').AgentProvider;
  /** w8912: the agy this host runs for a portal-side agy session (agyAccounts.ts AgyRunner), once it is in place. */
  agyPath?: () => string | undefined;
  /** w8912: the Gemini model a person picked for agy (Settings, modelPrefs.ts geminiModelIdOf); undefined: agy's default. */
  agyModelFor?: (person: string | undefined) => string | undefined;
  /** w9491: why the portal's weekly Gemini cap keeps it off this Antigravity sign-in now, and until when (server/agyCap.ts); undefined: free. */
  agyHeld?: (signInName: string) => { why: string; until?: string } | undefined;
  /** w11810: why this project's own limit on a Claude entry keeps it off that token now, and until when (server/projectLimits.ts); undefined: free. */
  limitHeld?: (entryName: string) => { why: string; until?: string } | undefined;
  /** w10804: quota, health-check failure, and effective cap percent for an Antigravity sign-in, used by `vault.pickAgy()`. */
  agyInfo?: (signInName: string) => { quota?: readonly AgyQuotaGroup[]; unhealthy?: { why: string }; capPercent?: number } | undefined;
  /** w10805: live session count on an Antigravity sign-in (local + cross-cell occupancy from hub broker). */
  agyLiveOn?: (fingerprint: string, exceptSession?: string) => number;
  /** A run that wanted a vault Claude token and fell back, or an entry that would not open: for the log and system_status. */
  onProblem?: (line: string) => void;
  /** Whether a GitHub token may be handed out (not refused by GitHub, not expired: server/githubTokens.ts, w868). */
  githubUsable?: (fingerprint: string) => boolean;
  /** Whether `person`'s usable vault GitHub token can reach `repo` ("owner/name", w9511). */
  githubCanReach?: (person: string, repo: string) => boolean;
  /** `person`'s GitHub noreply commit identity (`{ name: login, email: "<id>+<login>@users.noreply.github.com" }`, w10192). */
  githubIdentity?: (person: string | undefined) => { name: string; email: string } | undefined;
  /** A GitHub entry was given to a run: its last use on the vault page. */
  onGithubUse?: (entry: VaultEntryMeta, what: string) => void;
  /**
   * A run on a machine that takes GitHub tokens from the vault found none usable for its person (w1031): loud, once per
   * person and day (the host notice), because the run then pushes as whoever the machine's own gh login is.
   */
  onGithubMissing?: (person: string | undefined, machineId: string, what: string) => void;
}
let context: VaultContext | undefined;
export const setVaultContext = (c: VaultContext | undefined) => {
  context = c;
};
export const vaultContext = () => context;

/** One line for system_status: how many entries, whether the key is loaded. Never a value. */
export function vaultStatusLine(v: Vault | undefined, claudeMachines: string[]): string | undefined {
  if (!v) return undefined;
  const s = v.status();
  if (!s.entries && s.key === 'missing' && !claudeMachines.length) return undefined;
  const list = v.list();
  const kinds = VAULT_KINDS.map((k) => [k, list.filter((e) => e.kind === k).length] as const).filter(([, n]) => n);
  return `Token vault (docs/vault.md): ${s.entries} entr${s.entries === 1 ? 'y' : 'ies'}${kinds.length ? ` (${kinds.map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}; key ${s.key}${s.why ? ` (${s.why})` : ''}; every Claude process runs on its tokens (w1078): this portal's and ${claudeMachines.length ? `the machines' (${claudeMachines.join(', ')})` : 'no machine yet'}`;
}
