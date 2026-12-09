// Projects from the command line (w8913): what `fffctl project ...` runs in the VM, as the portal's account.
//
//   node server/projectCli.ts list
//       every project: id, name, where its cell is, and whether it is archived (no secret)
//   node server/projectCli.ts add-remote ID --name NAME --url http://HOST:PORT --machine MACHINE --by LOGIN
//       add a portal already running on an enrolled machine as a project's remote cell (docs/multi-project.md §9.1), the
//       same add as Settings > Projects & People; the running hub does it (server/projectAdd.ts), sends the machine its
//       cell secret and checks it reaches the cell's /api/health. Run again with the same values, it adds nothing and
//       checks again. LOGIN is the admin this is done for (ben).
//
// Exit 0: added (or there already) and reached; 1: the hub did not answer, or does not reach the cell; 2: refused.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { Projects } from './projects.ts';
import { PROJECT_ADD_DIR, type ProjectAddAnswer } from './projectAdd.ts';

const USAGE = 'project list | add-remote ID --name NAME --url http://HOST:PORT --machine MACHINE --by LOGIN';
const die = (msg: string, code = 2): never => {
  console.error(`project: ${msg}`);
  process.exit(code);
};

let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, strict: true, options: { name: { type: 'string' }, url: { type: 'string' }, machine: { type: 'string' }, by: { type: 'string' } } });
} catch (e) {
  die(`${(e as Error).message} (${USAGE})`);
}
const { values: o, positionals: args } = parsed!;
const cfg = loadConfig();
const waitSeconds = Number(process.env.FFF_PROJECT_ADD_WAIT_SEC) || 45;

if (args[0] === 'list') {
  if (args.length !== 1 || Object.keys(o).length) die('list takes nothing more');
  const all = new Projects(cfg.dataDir, () => 'hub').list();
  const where = (p: (typeof all)[number]) => (p.builtIn ? 'this portal' : p.cell?.url ? `${p.cell.url} on ${p.cell.machine}` : p.cell?.port ? `cell on port ${p.cell.port}` : '-');
  console.log(all.map((p) => `${p.id.padEnd(24)} ${p.name.padEnd(24)} ${where(p)}${p.archived ? ' [archived]' : ''}${p.importLogins ? ' [logins not in yet]' : ''}`).join('\n'));
} else if (args[0] === 'add-remote') {
  if (args.length !== 2) die('add-remote ID --name NAME --url http://HOST:PORT --machine MACHINE --by LOGIN');
  const need = (k: 'name' | 'url' | 'machine' | 'by') => o[k] ?? die(`--${k} is missing (${USAGE})`);
  const request = { id: args[1], name: need('name'), url: need('url'), machine: need('machine'), by: need('by') };
  const answer = await ask(request);
  if (!answer.ok) die(answer.error, 'noAnswer' in answer ? 1 : 2);
  else {
    console.log(answer.lines.join('\n'));
    if (!answer.reached) process.exitCode = 1;
  }
} else die(USAGE);

/** Hands the running hub the add (server/projectAdd.ts) and waits for its answer. */
async function ask(request: Record<string, string>): Promise<ProjectAddAnswer | { ok: false; error: string; noAnswer: true }> {
  const dir = path.join(cfg.dataDir, PROJECT_ADD_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(request), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  const result = path.join(dir, `${id}.result.json`);
  const until = Date.now() + waitSeconds * 1000;
  while (!fs.existsSync(result) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  if (!fs.existsSync(result)) {
    // Not taken: take the request back so a portal that starts later does not run it unasked.
    const taken = !fs.existsSync(file);
    fs.rmSync(file, { force: true });
    return { ok: false, noAnswer: true, error: taken ? `the portal took the request but gave no answer in ${waitSeconds} s: read fffctl logs ("added the project" or "project add:")` : `the portal did not answer in ${waitSeconds} s: it must be running (fffctl status), and be the hub, not a cell; nothing was added` };
  }
  const answer = JSON.parse(fs.readFileSync(result, 'utf8')) as ProjectAddAnswer;
  fs.rmSync(result, { force: true });
  return answer;
}
