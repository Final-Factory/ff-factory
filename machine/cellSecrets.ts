// w8913 S5a (docs/multi-project.md §4.6, §9.1): the hub's secret of a remote cell on this machine. An instance put under the
// hub in place (BEAST's Wingman, Lens Scout, ...) checks the hub's signed headers with it; the hub sends it over this
// machine's own daemon link (`cell_secret`), so no person or agent copies it. Kept in
// `<root>/secrets/cells/<project>/hub-secret`, the file the instance's config cellMode.secretFile names.
import fs from 'node:fs';
import path from 'node:path';

/** A project id, as the hub's registry has it (server/auth.ts PROJECT_ID), and a cell secret: 64 hex digits (§3.3). */
const PROJECT = /^[a-z0-9][a-z0-9-]{1,31}$/;
const SECRET = /^[0-9a-f]{64}$/;

/** Where a remote cell's secret is kept under a worker root. */
export function cellSecretFile(root: string, project: string): string {
  return path.join(root, 'secrets', 'cells', project, 'hub-secret');
}

/**
 * Keep the hub's secret of `project`: the folder mode 0700, the file 0600, written (through a temporary file and a rename)
 * only when it holds anything else, so the cell, which reads it again when it changes, sees one value or the other.
 */
export function saveCellSecret(root: string, project: string, secret: string): { file: string; changed: boolean } {
  if (!PROJECT.test(project) || project === 'final-factory') throw new Error('not a project of a remote cell');
  if (typeof secret !== 'string' || !SECRET.test(secret)) throw new Error('not a cell secret (64 hex digits)');
  if (!path.isAbsolute(root)) throw new Error('this daemon has no worker root');
  const file = cellSecretFile(root, project);
  let now: string | undefined;
  try {
    now = fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (now === secret) return { file, changed: false };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${secret}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { file, changed: true };
}
