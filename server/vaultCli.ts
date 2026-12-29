// The token vault from the command line (docs/vault.md, w512): what `sudo fffctl vault …` and `fffctl machine-credential …`
// run in the VM. A value is read from a file or stdin, never from the command line, and never printed: every answer is an
// entry's name, kind, grants, fingerprint and last four characters.
//
//   node server/vaultCli.ts list
//   node server/vaultCli.ts add --name NAME --kind claude|github|env|gemini|antigravity [--env VAR] [--owner USER] [--share owner|anyone]
//                               [--roles workers,standing] [--machines m3,m5|*] (--file FILE | --stdin)
//   node server/vaultCli.ts add --name NAME --kind github-app --app-id ID --app-owners Gherik1[,…] [--installations N,…]
//                               [--uninstall-others] [the grants above] --file KEY.pem    a GitHub App (w1519, docs/github-apps.md)
//   node server/vaultCli.ts put --name NAME --kind ... [the add options] (--file FILE | --stdin)
//                               add, or bring an entry to this value and these grants (the FFBox host's fff-vm vault-sync)
//   node server/vaultCli.ts list --names                  the entries' names only, one per line
//   node server/vaultCli.ts rotate NAME (--file FILE | --stdin)
//   node server/vaultCli.ts export --manifest             every entry's name, kind, owner, grants, fingerprint and last four characters,
//                                                         tab-separated, no value (the FFBox host's nightly copy, docs/vault.md section 12)
//   node server/vaultCli.ts export --deleted              deletion tombstones (name, kind, owner, fingerprint, deleted-at), tab-separated,
//                                                         no value (w9741: so host vault-pull / vault-sync honours portal deletes)
//   node server/vaultCli.ts export NAME                   ONE VALUE to stdout, root only, never to a terminal: the host's copy of an entry
//                                                         that exists only here. Not read-only; the ops worker is refused it
//   node server/vaultCli.ts grant NAME [--email ADDRESS | --email ''] [--owner USER] [--share owner|anyone] [--roles …] [--machines …] [--enable | --disable]
//                               a GitHub App also: [--app-id ID] [--app-owners A,B] [--installations N,… | --installations ''] [--uninstall-others | --keep-others]
//   node server/vaultCli.ts remove NAME
//   node server/vaultCli.ts new-key FILE [--force]        a new key file (0600); --force replaces one (entries then need rotating)
//   node server/vaultCli.ts machine-credential list
//   node server/vaultCli.ts machine-credential issue ID --out FILE    a fresh credential for a machine, written to FILE (0600)
//   node server/vaultCli.ts machine-credential revoke ID
//
// The key: $FFF_VAULT_KEY_FILE (fffctl sets /etc/fff/vault.key), else what the portal uses (keySource). Run as root, the
// files it writes are given to the data folder's owner, so the portal can read them.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ACCOUNT_STATE_FILE, checkHubAccountState, mainCapsByName, type HubAccountStatePayload } from './accountBroker.ts';
import { setAppConfig } from './appConfig.ts';
import { configPath, loadConfig } from './config.ts';
import { enrolledMachines, issueMachineToken, revokeMachineToken } from './machineTokens.ts';
import type { PlanUsage } from '../shared/types.ts';
import { liveOnAccount, reservedCredentials } from './secrets.ts';
import { capText, clock, poolLabel, poolLimits, withMainCaps } from './tokenPool.ts';
import { VAULT_FILE, Vault, fingerprintOf, keySource, newKeyText, type VaultEntryMeta, type VaultKind, type VaultRole, type VaultShare } from './vault.ts';

const { values: o, positionals: args } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    kind: { type: 'string' },
    env: { type: 'string' },
    owner: { type: 'string' },
    email: { type: 'string' },
    share: { type: 'string' },
    roles: { type: 'string' },
    machines: { type: 'string' },
    file: { type: 'string' },
    stdin: { type: 'boolean' },
    out: { type: 'string' },
    names: { type: 'boolean' },
    manifest: { type: 'boolean' },
    deleted: { type: 'boolean' },
    force: { type: 'boolean' },
    enable: { type: 'boolean' },
    disable: { type: 'boolean' },
    // A GitHub App (w1519).
    'app-id': { type: 'string' },
    'app-owners': { type: 'string' },
    installations: { type: 'string' },
    'uninstall-others': { type: 'boolean' },
    'keep-others': { type: 'boolean' },
  },
});

const die = (msg: string): never => {
  console.error(`vault: ${msg}`);
  process.exit(2);
};
const list = (v: string | undefined) => v?.split(',').map((x) => x.trim()).filter(Boolean);
const isRoot = () => process.getuid?.() === 0;
/** --installations "123,456" as numbers ("" clears them). */
const ids = (v: string | undefined) => list(v)?.map((x) => (/^\d+$/.test(x) ? Number(x) : die(`--installations takes installation ids (numbers), not ${x}`)));
/** A GitHub App's settings from the options (w1519); only the ones given. */
const appOptions = () => ({
  ...(o['app-id'] !== undefined ? { appId: o['app-id'] } : {}),
  ...(o['app-owners'] !== undefined ? { appOwners: list(o['app-owners']) ?? [] } : {}),
  ...(o.installations !== undefined ? { installations: ids(o.installations) ?? [] } : {}),
  ...(o['uninstall-others'] ? { uninstallOthers: true } : o['keep-others'] ? { uninstallOthers: false } : {}),
});

/** The value, from --file or stdin: one line, never echoed. */
function readValue(): string {
  if (o.file && o.stdin) die('give --file or --stdin, not both');
  let text: string;
  if (o.file) {
    try {
      text = fs.readFileSync(o.file, 'utf8');
    } catch (e) {
      return die(`cannot read ${o.file}: ${(e as NodeJS.ErrnoException).code ?? 'unreadable'}`);
    }
  } else if (o.stdin) text = fs.readFileSync(0, 'utf8');
  else return die('the value comes from --file FILE or --stdin, never the command line');
  const value = text.replace(/^﻿/, '').trim();
  // A GitHub App's private key is a PEM block of many lines (w1519): the vault keeps it whole.
  if (value.includes('\n') && !/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) die('the file holds more than one line; put the value alone in it');
  return value;
}

const show = (e: VaultEntryMeta) =>
  `${e.name.padEnd(20)} ${e.kind.padEnd(6)} ${(e.env ?? '').padEnd(20)} …${e.last4}  ${e.fingerprint}  ${e.email ? `${e.email}  ` : ''}${e.share === 'owner' ? `owner ${e.owner}` : `anyone${e.owner ? ` (owner ${e.owner})` : ''}`}; ${e.roles.join(',')} on ${e.machines.join(',')}${e.kind === 'github-app' ? `; App ID ${e.appId}, installations of ${(e.appOwners ?? []).join(',')}${e.installations?.length ? ` (only ${e.installations.join(',')})` : ''}${e.uninstallOthers ? ', uninstalls the others' : ''}` : ''}${e.disabled ? ' (DISABLED)' : ''}`;

const cfg = loadConfig();
const cmd = args[0];

/**
 * w9741: when an Antigravity sign-in is renamed (e.g. vault-ben-2 -> vault-ben-gemini-1), repoint config.json's
 * orchestrator.agySignIn in the same step if it named the old entry (preserving a "vault:" prefix when used).
 */
function repointAgyPin(from: string, to: string): string | undefined {
  const cur = cfg.orchestrator?.agySignIn;
  if (!cur) return undefined;
  const low = cur.toLowerCase();
  const bare = from.toLowerCase();
  let next: string | undefined;
  if (low === bare) next = to;
  else if (low === `vault:${bare}`) next = `vault:${to}`;
  if (!next) return undefined;
  const file = configPath();
  setAppConfig(file, cfg, 'orchestrator.agySignIn', next);
  if (isRoot()) {
    try {
      const st = fs.statSync(cfg.dataDir);
      fs.chownSync(file, st.uid, st.gid);
    } catch {
      // best-effort ownership match
    }
  }
  return next;
}

if (cmd === 'new-key') {
  const file = args[1] ?? die('new-key FILE');
  if (fs.existsSync(file) && !o.force) die(`${file} exists; --force replaces it (every entry then needs rotating)`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, newKeyText(), { mode: 0o600 });
  fs.chmodSync(`${file}.tmp`, 0o600);
  fs.renameSync(`${file}.tmp`, file);
  console.log(`a new vault key in ${file} (0600; its content is not shown)`);
  process.exit(0);
}

if (cmd === 'machine-credential') {
  const sub = args[1];
  if (sub === 'list') {
    const ids = enrolledMachines(cfg.dataDir);
    console.log(ids.length ? ids.join('\n') : 'no machine holds a credential');
  } else if (sub === 'issue') {
    const id = args[2] ?? die('machine-credential issue ID --out FILE');
    const out = o.out ?? die('--out FILE: where the credential goes (0600); it is never printed');
    if (fs.existsSync(out)) die(`${out} exists; pick a new file`);
    const token = issueMachineToken(cfg.dataDir, id, cfg.dataDir);
    fs.writeFileSync(out, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(out, 0o600);
    console.log(`a new credential for ${id} is in ${out} (0600), ending …${token.slice(-4)}; a daemon still on the one before is dropped within 20 s. Move it to the machine, then delete ${out}.`);
  } else if (sub === 'revoke') {
    const id = args[2] ?? die('machine-credential revoke ID');
    if (!revokeMachineToken(cfg.dataDir, id, cfg.dataDir)) die(`machine ${id} holds no credential`);
    console.log(`revoked ${id}'s credential: the portal drops its link within 20 s; its record and sandboxes stay. A new one: machine-credential issue ${id} --out FILE`);
  } else die('machine-credential list | issue ID --out FILE | revoke ID');
  process.exit(0);
}

/** What the main portal last sent this project (its weekly caps, w11814), read only; undefined on the main portal itself. */
function hubState(): HubAccountStatePayload | undefined {
  if (!cfg.cellMode) return undefined;
  try {
    const state = checkHubAccountState(JSON.parse(fs.readFileSync(path.join(cfg.dataDir, ACCOUNT_STATE_FILE), 'utf8')));
    return typeof state === 'string' ? undefined : state;
  } catch {
    return undefined;
  }
}

/**
 * Each person's Claude pool as the portal's rules read it (w739, docs/vault.md section 4): per token its last four
 * characters, the plan meters the portal last polled (data/usage.json) with their resets, the state (ok, held,
 * one-at-a-time, retired, exhausted) and how many agents ran on it when the portal last saved its state (state.json). Read
 * only, no token and no key needed. The portal's own system_status is the live view.
 */
function poolSection() {
  let usageFile: { entries?: Record<string, { usage?: PlanUsage }> } = {};
  try {
    usageFile = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'usage.json'), 'utf8')) as typeof usageFile;
  } catch {
    // the portal has not polled yet
  }
  let sessions: { id?: string; account?: string; status?: string; kind?: string; orchestratorRole?: string }[] = [];
  try {
    sessions = (JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'state.json'), 'utf8')) as { sessions?: typeof sessions }).sessions ?? [];
  } catch {
    // no state file
  }
  const live = (fp: string) => liveOnAccount(sessions, `token:${fp}`, undefined, vault.keyNow());
  const lim = withMainCaps(poolLimits(cfg), mainCapsByName(hubState(), vault.list()));
  const pools = vault.pools({ usageOf: (fp) => usageFile.entries?.[`token:${fp}`]?.usage, liveOn: (fp) => live(fp), limits: () => lim, reservedFor: (fp) => (reservedCredentials(cfg, { vault }).some((c) => c.key === `token:${fp}`) ? 'the dispatcher' : undefined) });
  // A Claude entry with no owner is in nobody's pool: the portal no longer hands out a shared Claude token (w739).
  const orphans = vault.list().filter((e) => e.kind === 'claude' && !e.disabled && !e.owner);
  if (orphans.length) console.log(`
not in any pool (a Claude token with no owner is used by nobody; grant it to a person with --owner): ${orphans.map((e) => `${e.name} …${e.last4}`).join(', ')}`);
  agyPoolSection();
  if (!pools.size) return;
  console.log(`
Claude token pools (5-hour >= ${lim.sessionHold}%: held; weekly >= ${lim.onePerWeekly}%: one at a time; >= ${lim.retireWeekly}%: retired; the one a new job gets is marked priority):`);
  for (const [person, list] of [...pools].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${person}`);
    for (const t of list) {
      const v = t.view;
      console.log(`    ${t.entry.name.padEnd(24)} …${t.entry.last4}  ${poolLabel(v, t.priority).padEnd(28)} 5-hour ${v.known ? Math.round(v.session) + '%' : '?'}${v.sessionResetsAt ? ` (resets ${clock(v.sessionResetsAt)})` : ''}, weekly ${v.known ? Math.round(v.weekly) + '%' : '?'}${capText(t.entry.name, lim)}${v.weeklyResetsAt ? ` (resets ${clock(v.weeklyResetsAt)})` : ''}; ${t.live} agent${t.live === 1 ? '' : 's'} running${v.state === 'ok' || v.state === 'one-at-a-time' ? '' : `
${' '.repeat(8)}${v.why}`}`);
    }
  }
}

/**
 * w9028: each person's Antigravity CLI sign-ins, listed under their pool as their Claude tokens are (one vault, one owner
 * field), and the one config orchestrator.agySignIn runs every coordinator on. Names and last four only, never a value.
 */
function agyPoolSection() {
  const agy = [...vault.subscriptions()].map(([person, list]) => [person, list.filter((e) => e.kind === 'antigravity')] as const).filter(([, list]) => list.length);
  const orphans = vault.list().filter((e) => e.kind === 'antigravity' && !e.disabled && !e.owner);
  if (!agy.length && !orphans.length) return;
  const pin = cfg.orchestrator?.agySignIn ?? undefined;
  const coordinators = pin ? vault.agyForPin(pin)?.entry.id : undefined;
  console.log(`
Antigravity CLI sign-ins, by pool${pin ? ` (config orchestrator.agySignIn "${pin}": every coordinator on Gemini runs on the one marked)` : ''}:`);
  for (const [person, list] of agy.sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${person}`);
    for (const e of list) console.log(`    ${e.name.padEnd(24)} …${e.last4}  type gemini  shared with ${e.share}${e.id === coordinators ? '  coordinators' : ''}`);
  }
  if (orphans.length) console.log(`  in no pool (no owner): ${orphans.map((e) => `${e.name} …${e.last4}`).join(', ')}`);
}

const keyFile = process.env.FFF_VAULT_KEY_FILE;
const vault = new Vault({
  file: path.join(cfg.dataDir, VAULT_FILE),
  key: () => (keyFile ? { file: keyFile } : keySource(cfg)),
  ...(isRoot() ? { chownLike: cfg.dataDir } : {}),
});

try {
  switch (cmd) {
    case undefined:
    case 'list': {
      if (o.names) {
        for (const e of vault.list()) console.log(e.name);
        break;
      }
      const s = vault.status();
      console.log(`key: ${s.key}${s.keyFile ? ` (${s.keyFile})` : ''}${s.why ? `: ${s.why}` : ''}`);
      const all = vault.list();
      console.log(all.length ? all.map(show).join('\n') : 'no entries');
      poolSection();
      break;
    }
    case 'add': {
      const e = vault.add({
        name: o.name ?? die('--name NAME'),
        kind: (o.kind ?? die('--kind claude|github|env|gemini|antigravity')) as VaultKind,
        value: readValue(),
        env: o.env,
        owner: o.owner,
        email: o.email,
        share: o.share as VaultShare | undefined,
        roles: list(o.roles) as VaultRole[] | undefined,
        machines: list(o.machines),
        ...appOptions(),
      });
      console.log(`added: ${show(e)}${o.file ? `\nDelete ${o.file} now (shred -u).` : ''}`);
      break;
    }
    case 'put': {
      // Idempotent: the same value and grants change nothing; a new value rotates; other grants are set.
      // w9741: leaves an existing entry's disabled flag alone unless --enable or --disable is explicitly given.
      if (o.enable && o.disable) die('--enable or --disable, not both');
      const name = o.name ?? die('--name NAME');
      const kind = (o.kind ?? die('--kind claude|github|env|gemini|antigravity')) as VaultKind;
      const value = readValue();
      const grants = {
        ...(o.owner !== undefined ? { owner: o.owner } : {}),
        share: (o.share ?? 'owner') as VaultShare,
        roles: (list(o.roles) ?? ['workers', 'standing']) as VaultRole[],
        machines: list(o.machines) ?? ['*'],
      };
      const wantDisabled = o.enable ? false : o.disable ? true : undefined;
      let was = vault.list().find((e) => e.name === name);
      // The host's sync names its entries vault-<person>[-<n>] since w748 (host-<person>-claude[-<n>] before): the entry
      // holding this very value under the old name is renamed, not added again (a value may be in the vault once), so the
      // pool, its meters and its sessions carry over and nobody enters a token again.
      let renamedFrom: string | undefined;
      let repointedPin: string | undefined;
      if (!was && /^vault-/.test(name)) {
        const fp = fingerprintOf(value);
        const old =
          vault.list().find((e) => e.kind === kind && /^host-/.test(e.name) && e.fingerprint === fp) ??
          (kind === 'antigravity' && /^vault-[a-z0-9._-]+-gemini-[a-z0-9][a-z0-9._-]{0,15}$/.test(name)
            ? vault.list().find((e) => e.kind === 'antigravity' && e.fingerprint === fp)
            : undefined);
        if (old) {
          vault.rename(old.name, name);
          renamedFrom = old.name;
          if (kind === 'antigravity') repointedPin = repointAgyPin(old.name, name);
          was = vault.list().find((e) => e.name === name);
        }
      }
      if (!was) {
        const e = vault.add({ name, kind, value, env: o.env, ...grants, email: o.email, ...(wantDisabled ? { disabled: true } : {}) });
        console.log(`added: ${show(e)}`);
        break;
      }
      if (was.kind !== kind || (was.env ?? undefined) !== (o.env ?? undefined)) die(`${name} is kind ${was.kind}${was.env ? ` (${was.env})` : ''}; remove it first to change its kind`);
      const rotated = was.fingerprint !== fingerprintOf(value);
      if (rotated) vault.rotate(name, value);
      const same = (a: string[], b: string[]) => a.join() === b.join();
      const disabledChange = wantDisabled !== undefined && wantDisabled !== Boolean(was.disabled);
      const regrant = (grants.owner ?? '') !== (was.owner ?? '') || grants.share !== was.share || !same(grants.roles, was.roles) || !same(grants.machines.map((m) => m.toLowerCase()), was.machines) || disabledChange;
      const emailChange = o.email !== undefined && o.email.trim() !== (was.email ?? '');
      const e = regrant || emailChange ? vault.update(name, { ...grants, owner: grants.owner ?? '', ...(wantDisabled !== undefined ? { disabled: wantDisabled } : {}), ...(o.email !== undefined ? { email: o.email } : {}) }) : vault.list().find((x) => x.name === name)!;
      console.log(`${renamedFrom ? 'renamed' : rotated ? 'rotated' : regrant || emailChange ? 'regranted' : 'unchanged'}: ${show(e)}${renamedFrom ? ` (was ${renamedFrom})` : ''}${repointedPin ? ` (orchestrator.agySignIn -> ${repointedPin})` : ''}`);
      break;
    }
    case 'export': {
      // The one command that prints a value (docs/vault.md, section 12). Root-to-root: fffctl runs it as root, and the host
      // asks over its ssh into the VM; stdout must be a pipe or a file, so a person cannot spill a value onto a screen.
      if (o.manifest) {
        const field = (x: string | undefined) => (x === undefined || x === '' ? '-' : x);
        // A GitHub App's key is not copied to the FFBox host (its nightly copy knows tokens only): GitHub makes a new key at any
        // time, so a lost one is replaced, not restored (docs/github-apps.md).
        for (const e of vault.list().filter((x) => x.kind !== 'github-app')) console.log([e.name, e.kind, field(e.env), field(e.owner), e.share, e.roles.join(','), e.machines.join(','), e.fingerprint, e.last4, e.disabled ? '1' : '0'].join('\t'));
        break;
      }
      if (o.deleted) {
        const field = (x: string | undefined) => (x === undefined || x === '' ? '-' : x);
        for (const [name, t] of Object.entries(vault.deleted())) {
          if (t.kind === 'github-app') continue;
          console.log([name, t.kind, field(t.owner), t.fingerprint, t.at].join('\t'));
        }
        break;
      }
      if (!isRoot() && process.env.FFF_TEST_NOROOT !== '1') die('export is root only (sudo fffctl vault export NAME)');
      if (process.stdout.isTTY) die('export writes a value: send it to a file or a pipe (the FFBox host does, over ssh), never to a screen');
      const name = args[1] ?? die('export NAME | export --manifest | export --deleted');
      process.stdout.write(`${vault.reveal(name)}\n`);
      break;
    }
    case 'rotate': {
      const e = vault.rotate(args[1] ?? die('rotate NAME'), readValue());
      console.log(`rotated: ${show(e)}; runs started from now get it${o.file ? `\nDelete ${o.file} now (shred -u).` : ''}`);
      break;
    }
    case 'grant': {
      if (o.enable && o.disable) die('--enable or --disable, not both');
      const e = vault.update(args[1] ?? die('grant NAME'), {
        ...(o.owner !== undefined ? { owner: o.owner } : {}),
        ...(o.share !== undefined ? { share: o.share as VaultShare } : {}),
        ...(o.email !== undefined ? { email: o.email } : {}),
        ...(o.roles !== undefined ? { roles: (list(o.roles) ?? []) as VaultRole[] } : {}),
        ...(o.machines !== undefined ? { machines: list(o.machines) ?? [] } : {}),
        ...(o.enable ? { disabled: false } : o.disable ? { disabled: true } : {}),
        ...appOptions(),
      });
      console.log(`changed: ${show(e)}`);
      break;
    }
    case 'rename': {
      const from = args[1] ?? die('rename OLD NEW');
      const to = args[2] ?? die('rename OLD NEW');
      const e = vault.rename(from, to);
      const repointed = e.kind === 'antigravity' ? repointAgyPin(from, to) : undefined;
      console.log(`renamed: ${show(e)}${repointed ? ` (orchestrator.agySignIn -> ${repointed})` : ''}`);
      break;
    }
    case 'remove': {
      const e = vault.remove(args[1] ?? die('remove NAME'));
      console.log(`removed ${e.name} (…${e.last4}). Revoke the token itself where it was made, too.`);
      break;
    }
    case 'verify': {
      // A restored copy of the vault (fff-backup-drill, w5529): does every entry open with this vault key? Counts only,
      // never a value or a name's secret.
      const file = o.file ?? die('verify --file VAULT_JSON');
      if (!fs.existsSync(file)) die(`${file}: no such file`);
      const copy = new Vault({ file, key: () => (keyFile ? { file: keyFile } : keySource(cfg)) });
      const all = copy.list();
      let bad = 0;
      for (const e of all) {
        try {
          copy.reveal(e.name);
        } catch {
          bad++;
        }
      }
      console.log(`vault copy: ${all.length} entr${all.length === 1 ? 'y' : 'ies'}, ${all.length - bad} open with the vault key${bad ? `, ${bad} do not` : ''}`);
      if (bad) process.exit(1);
      break;
    }
    default:
      die(`unknown command ${cmd} (list, add, rotate, grant, rename, remove, export, new-key, machine-credential, verify)`);
  }
} catch (e) {
  die((e as Error).message);
}
