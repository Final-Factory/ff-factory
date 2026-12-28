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

const writing = new Map<string, Promise<unknown>>();

/**
 * Keep the portal's last word for `project` (none: the setting is off). Whether it changed; rejects when it cannot. Off the
 * event loop (w11778: the portal says it each minute), one after the other, so the file ends with the last word given.
 */
export function writeHeavyBar(root: string, project: string, bar: HeavyBar | undefined, now = Date.now()): Promise<boolean> {
  const file = fileOf(root, project);
  const run = (writing.get(file) ?? Promise.resolve()).then(() => write(file, bar, now));
  const kept = run.catch(() => undefined).then(() => void (writing.get(file) === kept && writing.delete(file)));
  writing.set(file, kept);
  return run;
}

async function write(file: string, bar: HeavyBar | undefined, now: number): Promise<boolean> {
  const was = await fs.promises.readFile(file, 'utf8').catch(() => undefined); // none yet
  if (!bar) {
    if (was !== undefined) await fs.promises.rm(file, { force: true });
    return was !== undefined;
  }
  const text = `${JSON.stringify({ why: String(bar.why), ...(bar.until ? { until: bar.until } : {}), sessions: bar.sessions.map(String), ...(bar.keeps ? { keeps: String(bar.keeps) } : {}) })}\n`;
  if (text === was) {
    await fs.promises.utimes(file, now / 1000, now / 1000);
    return false;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, text);
  await fs.promises.utimes(tmp, now / 1000, now / 1000);
  await fs.promises.rename(tmp, file);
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
      addBar(by, fs.readFileSync(file, 'utf8'), now);
    } catch {
      // unreadable: it bars nobody, and the portal still places no heavy work here
    }
  }
  return by;
}

/** heavyBarReader's read off the event loop (w11778), for the daemon's Unity slots look. */
export async function heavyBarReaderLater(root: string | undefined, now = Date.now()): Promise<(session?: string) => string | undefined> {
  const by: Bars = new Map();
  const names = root ? await fs.promises.readdir(root).catch(() => [] as string[]) : [];
  for (const n of names) {
    if (!n.startsWith(PREFIX) || !n.endsWith('.json')) continue;
    try {
      const file = path.join(root!, n);
      if (now - (await fs.promises.stat(file)).mtimeMs > HEAVY_BAR_KEPT_MS) continue;
      addBar(by, await fs.promises.readFile(file, 'utf8'), now);
    } catch {
      // unreadable: as in heavyBars
    }
  }
  return (session) => (session ? by.get(session)?.why : undefined);
}

type Bars = Map<string, { why: string; keeps?: string }>;

/** Adds one file's sessions to `by`; throws on text that is no JSON. */
function addBar(by: Bars, text: string, now: number): void {
  const b = JSON.parse(text) as Partial<HeavyBar>;
  if (typeof b.why !== 'string' || !Array.isArray(b.sessions) || (b.until && Date.parse(b.until) <= now)) return;
  for (const s of b.sessions) by.set(String(s), { why: b.why, ...(typeof b.keeps === 'string' ? { keeps: b.keeps } : {}) });
}
