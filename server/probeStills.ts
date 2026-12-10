// w8927: the stills of a live browser check (`fffctl user probe --browser`, server/liveBrowser.ts) become attachments, so
// the agent that asked for the check reads them (fetch_attachment) without anything leaving the VM by another road. The
// command runs outside the portal, which holds the attachment store in memory, so it hands the portal a request, as
// `fffctl user delete` does (server/loginDelete.ts): data/probe-stills/<id>/ holds the PNGs, <id>.json names them, and the
// portal's poll adds each to the store and answers <id>.result.json with their attachment ids. The folder goes after.
import fs from 'node:fs';
import path from 'node:path';
import { REQUEST_ID } from './loginDelete.ts';

export const PROBE_STILLS_DIR = 'probe-stills';
/** A still's name: letters, digits, dot, dash, underscore, ending .png. */
export const STILL_NAME = /^[a-zA-Z0-9._-]{1,80}\.png$/;
export const MAX_STILLS = 20;

export interface ProbeStillsRequest {
  /** The stills' names in data/probe-stills/<id>/. */
  files: string[];
  /** The login the check was for (--by). */
  by: string;
}

export type ProbeStillsAnswer = { ok: true; stills: { name: string; id: string }[] } | { ok: false; error: string };

/** Answer every request waiting in `dataDir`/probe-stills. A request is read once, then removed with its folder. */
export async function serveProbeStills(dataDir: string, add: (file: string, by: string) => Promise<{ id: string }>): Promise<number> {
  const dir = path.join(dataDir, PROBE_STILLS_DIR);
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
    let req: Partial<ProbeStillsRequest>;
    try {
      req = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // being written; next tick
    }
    fs.rmSync(file, { force: true });
    const folder = path.join(dir, m[1]);
    let answer: ProbeStillsAnswer;
    try {
      const files = Array.isArray(req?.files) ? req.files : [];
      const by = typeof req?.by === 'string' ? req.by : '';
      if (!files.length || files.length > MAX_STILLS) throw new Error(`1 to ${MAX_STILLS} stills, not ${files.length}`);
      const stills: { name: string; id: string }[] = [];
      for (const f of files) {
        // Only a plain still in the request's own folder: never a path elsewhere, never a link.
        if (typeof f !== 'string' || !STILL_NAME.test(f)) throw new Error(`not a still's name: "${String(f).slice(0, 80)}"`);
        const p = path.join(folder, f);
        if (!fs.lstatSync(p).isFile()) throw new Error(`${f} is not a file`);
        stills.push({ name: f, id: (await add(p, by)).id });
      }
      answer = { ok: true, stills };
    } catch (e) {
      answer = { ok: false, error: (e as Error).message };
    }
    fs.rmSync(folder, { recursive: true, force: true });
    const out = path.join(dir, `${m[1]}.result.json`);
    fs.writeFileSync(`${out}.tmp`, JSON.stringify(answer, null, 2), { mode: 0o600 });
    fs.renameSync(`${out}.tmp`, out);
    served++;
  }
  return served;
}
