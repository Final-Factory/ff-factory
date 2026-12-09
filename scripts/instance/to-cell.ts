// w8913 S5a (docs/multi-project.md §4.6, §9.1): put one FF Factory instance on this computer under the hub, in place, as its
// project's remote cell, or take it back out (--undo). Its data, vault and runtime stay where they are.
//
// Before: the admin added the project at the hub as "a portal already running on another computer" (its address and this
// machine), so this machine's own daemon holds the hub's secret in <worker root>/secrets/cells/<project>/hub-secret; and
// Ben's tailnet grant lets the hub reach this instance's port.
//
// It changes only the instance's config.json (kept first as config.json.pre-cell) and its `expect` in instances.json:
//   - cellMode { project, hubPeer, secretFile }: the instance answers the hub's signed calls only (server/cellIdentity.ts);
//   - trustProxy false: no Funnel or serve in front of it any more (§4.6);
//   - host 0.0.0.0, unless it listens on every address already: the hub reaches it on the tailnet, and update-all.ts still
//     checks its /api/health on 127.0.0.1.
// It prints the steps left for the ops worker: the Funnel or serve entry off, the restart, the instance's daemons dialled
// to <hub>/p/<project>. The logins come in by themselves once the instance answers as a cell (server/cellLogins.ts).
//
// --undo puts config.json.pre-cell back and users.json and people.json from data/users.pre-cell.json (the logins as they
// were before the hub's people replaced them; a password changed at the hub since is lost there and set again), keeping
// what it replaces beside them as *.cell.json.
//
//   node scripts/instance/to-cell.ts --list <instances.json> --instance <name> --project <id> --hub-peer <hub tailnet IP> --secret-file <path> [--dry-run]
//   node scripts/instance/to-cell.ts --list <instances.json> --instance <name> --undo [--dry-run]

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readList, resolve } from './update-all.ts';

export interface CellSwitch {
  project: string;
  hubPeer: string;
  secretFile: string;
}

const PROJECT = /^[a-z0-9][a-z0-9-]{1,31}$/;

/** Why these cell settings are refused, or undefined (the same rules as server/config.ts checkCellMode, remote only). */
export function switchProblem(s: CellSwitch): string | undefined {
  if (!PROJECT.test(s.project) || s.project === 'final-factory') return '--project is the id of the project at the hub, not final-factory';
  if (!net.isIP(s.hubPeer) || /^(127\.|::1$|::ffff:127\.)/i.test(s.hubPeer)) return "--hub-peer is the hub's tailnet IP address";
  if (!path.isAbsolute(s.secretFile)) return '--secret-file is an absolute path';
  return undefined;
}

/** The instance's config as a remote cell: what changes, and every other key as it was. */
export function toCellConfig(config: Record<string, unknown>, s: CellSwitch): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config, cellMode: { project: s.project, hubPeer: s.hubPeer, secretFile: s.secretFile }, trustProxy: false };
  if (out.host !== '0.0.0.0' && out.host !== '::') out.host = '0.0.0.0';
  return out;
}

/** instances.json's `expect` for the instance after the switch (logged by update-all.ts when its config differs). */
export function cellExpect(expect: Record<string, unknown> | undefined, project: string | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(expect ?? {}) };
  if (project) {
    out.trustProxy = false;
    out['cellMode.project'] = project;
  } else {
    delete out['cellMode.project'];
    delete out.trustProxy;
  }
  return out;
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function readJson(file: string): Record<string, unknown> {
  const s = fs.readFileSync(file, 'utf8');
  return JSON.parse(s.charCodeAt(0) === 0xfeff ? s.slice(1) : s) as Record<string, unknown>;
}

function writeJson(file: string, v: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function main(argv = process.argv.slice(2), log = (s: string) => console.log(s)): number {
  const listFile = arg(argv, '--list');
  const name = arg(argv, '--instance');
  const dry = argv.includes('--dry-run');
  if (!listFile || !name) {
    log('usage: node scripts/instance/to-cell.ts --list <instances.json> --instance <name> (--project <id> --hub-peer <ip> --secret-file <path> | --undo) [--dry-run]');
    return 2;
  }
  const list = readList(listFile);
  const inst = list.instances.find((i) => i.name === name);
  if (!inst) {
    log(`no instance "${name}" in ${listFile}`);
    return 2;
  }
  const r = resolve(inst);
  const backup = `${r.config}.pre-cell`;
  const setExpect = (project: string | undefined) => {
    const raw = readJson(listFile) as { instances?: { name: string; expect?: Record<string, unknown> }[] };
    for (const i of raw.instances ?? []) if (i.name === name) i.expect = cellExpect(i.expect, project);
    if (!dry) writeJson(listFile, raw);
  };

  if (argv.includes('--undo')) {
    if (!fs.existsSync(backup)) {
      log(`${name}: no ${backup}: it was never switched by this script; nothing changed`);
      return 1;
    }
    const pre = path.join(r.dataDir, 'users.pre-cell.json');
    if (!dry) {
      fs.copyFileSync(r.config, `${r.config}.cell`);
      fs.copyFileSync(backup, r.config);
    }
    log(`${name}: config.json is as it was before the switch (the cell's is kept as config.json.cell)`);
    if (fs.existsSync(pre)) {
      const kept = readJson(pre) as { users?: unknown[]; people?: unknown[] };
      for (const [file, recs] of [
        ['users.json', kept.users],
        ['people.json', kept.people],
      ] as const) {
        const f = path.join(r.dataDir, file);
        if (!dry) {
          if (fs.existsSync(f)) fs.copyFileSync(f, f.replace(/\.json$/, '.cell.json'));
          writeJson(f, Array.isArray(recs) ? recs : []);
        }
      }
      log(`${name}: its logins are back from users.pre-cell.json; a password changed at the hub since is not, so set it again there with node server/user.ts`);
    } else log(`${name}: no users.pre-cell.json: its logins were never replaced by the hub's`);
    setExpect(undefined);
    log(
      [
        `${dry ? '(dry run: nothing written) ' : ''}Left for the ops worker:`,
        `  1. put its Funnel or serve entry back as it was;`,
        `  2. restart its portal task ${inst.portalTask};`,
        `  3. dial its daemons at its own address again (their daemon.json portalUrl), and restart them;`,
        `  4. at the hub, archive the project, and take its grants from the people who had them only from this import.`,
      ].join('\n'),
    );
    return 0;
  }

  const s: CellSwitch = { project: arg(argv, '--project') ?? '', hubPeer: arg(argv, '--hub-peer') ?? '', secretFile: arg(argv, '--secret-file') ?? '' };
  const why = switchProblem(s);
  if (why) {
    log(`${name}: ${why}`);
    return 2;
  }
  if (!fs.existsSync(s.secretFile)) {
    log(`${name}: no ${s.secretFile}: add the project at the hub (a portal on another computer, this machine) first; this machine's daemon keeps its secret there`);
    return 1;
  }
  const config = readJson(r.config);
  if (config.cellMode) {
    log(`${name}: it is a cell already (${JSON.stringify(config.cellMode)}); nothing changed`);
    return 0;
  }
  const next = toCellConfig(config, s);
  if (!dry) {
    if (!fs.existsSync(backup)) fs.copyFileSync(r.config, backup);
    writeJson(r.config, next);
  }
  setExpect(s.project);
  log(`${name}: config.json is now the cell of ${s.project} (hub ${s.hubPeer}; trustProxy false; host ${String(next.host)}); the old one is ${backup}`);
  log(
    [
      `${dry ? '(dry run: nothing written) ' : ''}Left for the ops worker:`,
      `  1. take its Funnel or serve entry off (tailscale funnel status / tailscale serve status show which);`,
      `  2. restart its portal task ${inst.portalTask}, and check http://127.0.0.1:${r.port}/api/health answers;`,
      `  3. dial each of its daemons (${(inst.machines ?? []).join(', ') || 'its machines'}) at <hub>/p/${s.project}: their daemon.json portalUrl, then restart them; their machine tokens stay good;`,
      `  4. from the hub, check http://<this machine's tailnet IP>:${r.port}/api/health answers (the tailnet grant and this computer's firewall);`,
      `  5. the hub brings its logins in within a minute (its log says "the logins of ${s.project}").`,
    ].join('\n'),
  );
  return 0;
}

if (import.meta.main) process.exit(main());
