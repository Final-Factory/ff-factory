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
/** The portal says it again each minute. A file not refreshed for this long is of a portal or project that is gone, and bars nobody. */
export const HEAVY_BAR_KEPT_MS = 24 * 3_600_000;
const fileOf = (root: string, project: string) => path.join(root, `${PREFIX}${project.replace(/[^\w.-]/g, '_')}.json`);

/** Keep the portal's last word for `project` (none: the setting is off). Whether it changed; throws when it cannot. */
export function writeHeavyBar(root: string, project: string, bar: HeavyBar | undefined, now = Date.now()): boolean {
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
  const text = `${JSON.stringify({ why: String(bar.why), ...(bar.until ? { until: bar.until } : {}), sessions: bar.sessions.map(String), ...(bar.keeps ? { keeps: String(bar.keeps) } : {}) })}\n`;
  if (text === was) {
    fs.utimesSync(file, now / 1000, now / 1000);
    return false;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.utimesSync(tmp, now / 1000, now / 1000);
  fs.renameSync(tmp, file);
  return true;
}

/** Why `session` takes no new build slot here; undefined for a session no portal named. */
export function heavyBarReader(root: string | undefined, now = Date.now()): (session?: string) => string | undefined {
  const by = heavyBars(root, now);
  return (session) => (session ? by.get(session)?.why : undefined);
}

/** The sessions that take no new build slot here, from one read of the files: why, and (w11596) until when their places in the slot line are kept. */
export function heavyBars(root: string | undefined, now = Date.now()): Map<string, { why: string; keeps?: string }> {
  const by = new Map<string, { why: string; keeps?: string }>();
  let names: string[] = [];
  try {
    names = root ? fs.readdirSync(root).filter((n) => n.startsWith(PREFIX) && n.endsWith('.json')) : [];
  } catch {
    // no root: nothing is barred
  }
  for (const n of names) {
    try {
      const file = path.join(root!, n);
      if (now - fs.statSync(file).mtimeMs > HEAVY_BAR_KEPT_MS) continue;
      const b = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HeavyBar>;
      if (typeof b.why !== 'string' || !Array.isArray(b.sessions) || (b.until && Date.parse(b.until) <= now)) continue;
      for (const s of b.sessions) by.set(String(s), { why: b.why, ...(typeof b.keeps === 'string' ? { keeps: b.keeps } : {}) });
    } catch {
      // unreadable: it bars nobody, and the portal still places no heavy work here
    }
  }
  return by;
}
