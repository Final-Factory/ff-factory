/**
 * w11267: this computer takes no new heavy work of a project (its portal's machine_settings noNewHeavyWork, docs/machines.md):
 * the workers its portal named take no NEW ffu or Unity build slot here. Kept in one file per project under the worker root,
 * so another project's workers on the computer go on, every ffu-slot run reads it, and a restarted daemon keeps it until its
 * portal answers. A slot a worker holds stays its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HeavyBar } from '../shared/workSettings.ts';

const PREFIX = 'no-new-heavy-work.';
const fileOf = (root: string, project: string) => path.join(root, `${PREFIX}${project.replace(/[^\w.-]/g, '_')}.json`);

/** Keep the portal's last word for `project` (none: the setting is off). Whether it changed; throws when it cannot. */
export function writeHeavyBar(root: string, project: string, bar: HeavyBar | undefined): boolean {
  const file = fileOf(root, project);
  let was: string | undefined;
  try {
    was = fs.readFileSync(file, 'utf8');
  } catch {
    // none yet
  }
  if (!bar) {
    if (was !== undefined) fs.rmSync(file, { force: true });
    return was !== undefined;
  }
  const text = `${JSON.stringify({ why: String(bar.why), ...(bar.until ? { until: bar.until } : {}), sessions: bar.sessions.map(String) })}\n`;
  if (text === was) return false;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return true;
}

/** Why `session` takes no new build slot here, from one read of the files; undefined for a session no portal named. */
export function heavyBarReader(root: string | undefined, now = Date.now()): (session?: string) => string | undefined {
  const by = new Map<string, string>();
  let names: string[] = [];
  try {
    names = root ? fs.readdirSync(root).filter((n) => n.startsWith(PREFIX) && n.endsWith('.json')) : [];
  } catch {
    // no root: nothing is barred
  }
  for (const n of names) {
    try {
      const b = JSON.parse(fs.readFileSync(path.join(root!, n), 'utf8')) as Partial<HeavyBar>;
      if (typeof b.why !== 'string' || !Array.isArray(b.sessions) || (b.until && Date.parse(b.until) <= now)) continue;
      for (const s of b.sessions) by.set(String(s), b.why);
    } catch {
      // unreadable: it bars nobody, and the portal still places no heavy work here
    }
  }
  return (session) => (session ? by.get(session) : undefined);
}
