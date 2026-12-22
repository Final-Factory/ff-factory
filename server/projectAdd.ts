// w8913 S5a: `fffctl project add-remote` (server/projectCli.ts) adds a portal already running on an enrolled machine as a
// project's remote cell, the same add as Settings > Projects & People's "It is a portal already running on another
// computer" (POST /api/admin/projects), for the ops worker, so that no setup step is a person's click (Ben, 2026-12-09:
// "Can't you just do this? I don't want to have to open the fucking settings and add the stuff.").
//
// The running portal holds the machines' links (the cell secret goes to the machine's daemon over its link) and the
// cell proxy, so the CLI hands it a request: data/project-add/<id>.json in, <id>.result.json out, as `fffctl user delete`
// does (server/loginDelete.ts). The portal then asks the cell's /api/health over the tailnet, signed as the hub, which
// proves the hub reaches it: the ops worker's own shell may not curl on the VM.
//
// Run again with the same id, address and machine, it adds nothing: it sends the secret again and checks the reach again.
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectRecord } from './projects.ts';
import { REQUEST_ID } from './loginDelete.ts';

export const PROJECT_ADD_DIR = 'project-add';

export interface ProjectAddRequest {
  id: string;
  name: string;
  url: string;
  machine: string;
  /** The admin login this is run for; recorded as the project's createdBy. */
  by: string;
}

export interface ProjectAddDeps {
  list(): ProjectRecord[];
  add(p: { id: string; name: string; by: string; url: string; machine: string }): ProjectRecord;
  isAdmin(login: string): boolean;
  hasMachine(id: string): boolean;
  /** Sends the cell secret of `id` to `machine`'s daemon; why it waits, or undefined when it went. */
  sendSecret(machine: string, id: string): string | undefined;
  /** GET /api/health at the cell of `id`, signed as the hub; status 0 with the reason when nothing answered. */
  health(id: string): Promise<{ status: number; body: string }>;
  /** Bring its logins in soon (the hub's import, every minute anyway). */
  importSoon(): void;
  log(line: string): void;
}

export type ProjectAddAnswer = { ok: true; reached: boolean; lines: string[] } | { ok: false; error: string };

export class ProjectAddRefused extends Error {}

/** Why the request is refused before anything is touched, or undefined. */
export function projectAddProblem(r: Partial<ProjectAddRequest>, d: Pick<ProjectAddDeps, 'isAdmin' | 'hasMachine'>): string | undefined {
  for (const k of ['id', 'name', 'url', 'machine', 'by'] as const) if (typeof r[k] !== 'string' || !r[k]!.trim()) return k === 'id' ? 'the project id is missing' : `--${k} is missing`;
  if (!d.isAdmin(r.by!)) return `--by ${r.by!.slice(0, 40)}: not the portal's admin (only an admin adds a project)`;
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/.test(r.url!)) return `--url is http(s)://HOST[:PORT], nothing more (not '${r.url!.slice(0, 80)}')`;
  if (!d.hasMachine(r.machine!.toLowerCase())) return `no machine "${r.machine!.slice(0, 40)}" is enrolled`;
  return undefined;
}

/** Add the remote project (or find it, added before), send its secret and check the hub reaches it. */
export async function addRemoteProject(d: ProjectAddDeps, r: ProjectAddRequest): Promise<{ reached: boolean; lines: string[] }> {
  const why = projectAddProblem(r, d);
  if (why) throw new ProjectAddRefused(why);
  const url = r.url.trim().replace(/\/+$/, '');
  const machine = r.machine.trim().toLowerCase();
  const lines: string[] = [];
  const before = d.list().find((p) => p.id === r.id);
  let p: ProjectRecord;
  if (before) {
    const same = !before.archived && before.cell?.url?.replace(/\/+$/, '') === url && before.cell?.machine === machine;
    if (!same) throw new ProjectAddRefused(`the project "${r.id}" exists already${before.cell?.url ? ` as the portal at ${before.cell.url} on ${before.cell.machine}` : ''}${before.archived ? ' (archived)' : ''}: nothing changed`);
    p = before;
    lines.push(`${p.id} ("${p.name}") was added before: the portal at ${url} on ${machine}`);
  } else {
    try {
      p = d.add({ id: r.id, name: r.name, by: r.by, url, machine });
    } catch (e) {
      throw new ProjectAddRefused((e as Error).message);
    }
    lines.push(`added ${p.id} ("${p.name}"): the portal at ${url} on ${machine} is its cell`);
  }
  const waits = d.sendSecret(machine, p.id);
  lines.push(waits ? `its secret is NOT on ${machine} yet: ${waits} (the hub sends it at the machine's next welcome)` : `its secret was sent to ${machine}'s daemon`);
  d.log(`w8913: ${r.by} added the project "${p.id}" (${p.name}) from fffctl: the portal at ${url} on ${machine}; its secret ${waits ? `waits: ${waits}` : 'was sent to that machine'}`);
  const h = await d.health(p.id);
  const reached = h.status === 200;
  lines.push(reached ? `the hub reaches it: GET ${url}/api/health answered 200` : `the hub does NOT reach it: GET ${url}/api/health ${h.status ? `answered ${h.status}` : `failed: ${h.body.slice(0, 200)}`}`);
  if (p.importLogins) lines.push('its logins come in once it answers as a cell (fffctl logs: "the logins of ' + p.id + '")');
  d.importSoon();
  return { reached, lines };
}

/** Answer every request waiting in `dataDir`/project-add (the portal's 1 s poll). A request is read once, then removed. */
export async function serveProjectAdds(dataDir: string, run: (r: ProjectAddRequest) => Promise<{ reached: boolean; lines: string[] }>): Promise<number> {
  const dir = path.join(dataDir, PROJECT_ADD_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let served = 0;
  for (const name of names.sort()) {
    const m = /^(.+)\.json$/.exec(name);
    if (!m || name.endsWith('.result.json') || !REQUEST_ID.test(m[1])) continue;
    const file = path.join(dir, name);
    let req: Partial<ProjectAddRequest>;
    try {
      req = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // being written (the CLI renames it in whole); next tick
    }
    fs.rmSync(file, { force: true });
    let answer: ProjectAddAnswer;
    try {
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      const done = await run({ id: str(req?.id), name: str(req?.name), url: str(req?.url), machine: str(req?.machine), by: str(req?.by) });
      answer = { ok: true, ...done };
    } catch (e) {
      answer = { ok: false, error: e instanceof ProjectAddRefused ? e.message : `failed: ${(e as Error).message}` };
    }
    const out = path.join(dir, `${m[1]}.result.json`);
    fs.writeFileSync(`${out}.tmp`, JSON.stringify(answer, null, 2), { mode: 0o600 });
    fs.renameSync(`${out}.tmp`, out);
    served++;
  }
  return served;
}
