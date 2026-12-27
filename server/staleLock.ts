// w10337: a Temp/UnityLockfile a crashed or killed editor left behind. The clean-up read the file alone, so biscuit's slot1
// counted as open for days after its editor was gone and kept about 3.3 GB of stale build caches through every pass.
import fs from 'node:fs';
import path from 'node:path';
import { newestTopWrite } from './installLeftovers.ts';
import { mentions } from './ownLeftovers.ts';

/** How long the project's Temp lies unwritten before its lock can be a dead editor's. */
export const STALE_LOCK_HOURS = 24;

const UNITY = /(?:^["']?|[\\/])(?:unity|bee_backend|unityshadercompiler|unity\.ilpp\.runner|bcl)(?:\.exe|\.dll)?(?:["'\s]|$)|\s-(?:projectpath|batchmode)(?:\s|$)/i;
const NAMES_A_PROJECT = /\s-(?:projectpath|createproject)(?:[\s=]|$)/i;
const EDITOR = /(?:^["']?|[\\/])unity(?:\.exe)?(?:["'\s]|$)/i;

/** Why a project with no lock file is still in use: a Unity process that names it, or processes that could not be read. */
export function openWithoutLock(project: string, cmds: string[] | undefined): string | undefined {
  if (!cmds?.length) return 'the running processes could not be read';
  return cmds.some((c) => UNITY.test(c) && mentions(c, project)) ? 'a Unity process names the project' : undefined;
}

/** A Unity editor that names no project, or whose command line cannot be read, so it may have any project open; or that nothing says what runs. */
export function editorOfNoProject(procs: { pid: number; cmd: string }[], places: { pid: number; exe?: string }[] = []): string | undefined {
  if (!procs.length) return 'the running processes could not be read';
  const cmd = new Map(procs.map((p) => [p.pid, p.cmd]));
  const editors = [...procs.filter((p) => EDITOR.test(p.cmd)), ...places.filter((p) => p.exe && EDITOR.test(p.exe))];
  const e = editors.find((p) => !NAMES_A_PROJECT.test(cmd.get(p.pid) ?? ''));
  return e && `a Unity editor runs that names no project (pid ${e.pid})`;
}

/**
 * Whether the lock of `project` holds nothing: undefined when there is no lock, else `stale` with why. Every doubt keeps it
 * held: processes that could not be read (or read as none: a computer always runs some), a Unity process that names the
 * project, an editor that names no project at all, and a Temp written in the last STALE_LOCK_HOURS.
 */
export async function lockVerdict(project: string, cmds: string[] | undefined, now = Date.now()): Promise<{ stale: boolean; why: string } | undefined> {
  const temp = path.join(project, 'Temp');
  if (!fs.existsSync(path.join(temp, 'UnityLockfile'))) return undefined;
  if (!cmds?.length) return { stale: false, why: 'the running processes could not be read' };
  const unity = cmds.filter((c) => UNITY.test(c));
  if (unity.some((c) => mentions(c, project))) return { stale: false, why: 'a Unity process names the project' };
  if (unity.some((c) => EDITOR.test(c) && !NAMES_A_PROJECT.test(c))) return { stale: false, why: 'a Unity editor runs that names no project' };
  const h = (now - (await newestTopWrite(temp))) / 3_600_000;
  if (h < STALE_LOCK_HOURS) return { stale: false, why: `its Temp was written ${h.toFixed(1)} h ago` };
  return { stale: true, why: `no Unity process names the project and its Temp was not written for ${Math.floor(h)} h` };
}
