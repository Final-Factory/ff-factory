import fs from 'node:fs';
import path from 'node:path';
import { workerHomeDir } from '../server/workerIsolation.ts';
import { ensureOwnDir } from './ownDir.ts';

/**
 * w5616: each fenced sandbox editor's own home, `<root>/home/editors/<sandbox>`, instead of the one `<root>/home` every
 * sandbox's editor shared (Unity's prefs and window layouts, its logs and upm.log, the bridge's `.unity-mcp` status
 * folder; Windows APPDATA and LOCALAPPDATA under it). With the shared home, one slot's worker could write another slot's
 * editor prefs, and every fenced editor wrote the same prefs files. `workers/` (worker isolation's agent homes,
 * workerIsolation.ts) is a sibling child of `<root>/home`, and stays where it is.
 */
export const EDITOR_HOMES_CHILD = 'editors';

/**
 * A sandbox's editor home, or undefined for an id that cannot name a folder (the same check as workerHomeDir): the caller
 * then keeps the shared `<root>/home`, as before this change.
 */
export function editorHomeDir(root: string, sandbox: string | undefined): string | undefined {
  if (!sandbox || !workerHomeDir(root, sandbox)) return undefined;
  return path.join(root, 'home', EDITOR_HOMES_CHILD, sandbox);
}

/** The bridge status folder (UNITY_MCP_STATUS_DIR) of an editor with home `home`. */
export const editorStatusDir = (home: string) => path.join(home, '.unity-mcp');

/**
 * Makes the sandbox's editor home (ensureOwnDir, on `<root>/home/editors` and then on the home: a link or file a worker
 * planted at either is replaced, since workers write `<root>/home`) and returns it. Undefined when the id has none or the folder cannot be made, with the reason in `log`: the
 * editor then starts in the shared home, as before (the lockout rule: an editor must still start).
 */
export function ensureEditorHome(root: string, sandbox: string | undefined, log: (line: string) => void = () => undefined, ensure: (p: string) => void = ensureOwnDir): string | undefined {
  const home = editorHomeDir(root, sandbox);
  if (!home) return undefined;
  try {
    // Review of #1816 (P2): the parent first. ensureOwnDir checks only the last name, and a worker can write <root>/home, so a
    // link planted at <root>/home/editors would carry every later slot's home to where it points.
    ensure(path.dirname(home));
    ensure(home);
    return home;
  } catch (e) {
    log(`editor home: could not make ${home} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); sandbox ${sandbox}'s editor starts in the shared ${path.join(root, 'home')} (w5616)`);
    return undefined;
  }
}

/**
 * The status folders of the editor homes already there (`<root>/home/editors/<sandbox>/.unity-mcp`), so the daemon reads an editor
 * that kept running through its own restart. A name that is no valid sandbox id is left out.
 */
export function existingEditorStatusDirs(root: string, readdir: (p: string) => string[] = (p) => fs.readdirSync(p)): string[] {
  let names: string[] = [];
  try {
    names = readdir(path.join(root, 'home', EDITOR_HOMES_CHILD));
  } catch {
    return [];
  }
  return names.sort().flatMap((n) => {
    const home = editorHomeDir(root, n);
    return home ? [editorStatusDir(home)] : [];
  });
}
