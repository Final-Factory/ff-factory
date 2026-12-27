/**
 * w11177: a rescue push GitHub refuses for good is settled once, not sent again on every pass. BEAST's ffu slots held two
 * rescues whose commits carried a 324 MB program (GH001, "exceeds GitHub's file size limit"), and every half hour a sweep
 * uploaded it again to be refused again. What the rescues do now (machine/ffuSlots.ts pushRescue, machine/closedCloneRescue.ts):
 *   - an ffu slot's rescue leaves out each file GitHub cannot take, pushes the rest, and records the file's name, size and hash;
 *     the file itself stays on the rescue's local branch, and nothing is deleted;
 *   - a refusal no later try can change is said once and not tried again. Anything that can pass (network, GitHub down, a login)
 *     is tried again as before.
 * The way back, for every computer at once: the portal's machines.cleanup.staleOutput.rescueRefusals "off".
 *
 * Nothing here imports machine/ffuSlots.ts (which imports this).
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFresh } from '../server/fsLink.ts';

/** GitHub takes a file of up to 100 MiB (docs.github.com, "About large files on GitHub"; its refusal is GH001). */
export const GITHUB_FILE_LIMIT = 100 * 1024 * 1024;

/**
 * Whether GitHub's answer to a push can never change for the same commits: its numbered rules (GH001 file size, GH007 private
 * email, GH013 repository rules) and the pack size limit. Not a login, a missing permission, the network or a server error:
 * those pass, or a person mends them, with the commits as they are; nor GH008, files missing in LFS, which a later upload mends.
 * GitHub also prints GH001 as a warning on a push it takes (a file over 50 MB): a warning line is no refusal.
 */
export function permanentRefusal(err: string): boolean {
  return err.split(/\r?\n/).some((l) => !/^\s*(?:remote:\s*)?warning:/i.test(l) && /\bGH(?!008)\d{3}:|exceeds GitHub's file size limit|pack exceeds maximum allowed size/i.test(l));
}

/**
 * Whether a file is certainly build output, by its path alone: in a cargo `target/` folder (`target/debug/`,
 * `target/<triple>/release/`), or a program built from the
 * engine (`ffu`, `ffu-server-w8772.exe`, `ffu.pdb`). Unclear is no: such a file is named to a person as somebody's work.
 */
export function isBuildOutput(file: string, mode?: string): boolean {
  const name = file.split('/').pop() ?? '';
  if (/(?:^|\/)target\/(?:[\w.-]+\/)?(?:debug|release)\//.test(file)) return true;
  if (/^ffu(?:[-_][\w.-]*)?\.(?:exe|pdb|dll)$/i.test(name)) return true;
  return mode === '100755' && /^ffu(?:[-_][\w-]*)?$/i.test(name);
}

/** A file a rescue push left out. `hash` is git's id of its content (`git hash-object <file>`). */
export interface LeftOutFile {
  path: string;
  bytes: number;
  hash: string;
  /** Certainly build output; absent: it may be somebody's work, so a person is told where it is. */
  build?: true;
}

export const leftOutText = (files: readonly LeftOutFile[]): string => files.map((f) => `${/[\x00-\x1f\x7f]/.test(f.path) ? JSON.stringify(f.path) : f.path} (${f.bytes} bytes, git hash ${f.hash}, ${f.build ? 'build output' : 'not known to be build output'})`).join(', ');

export type RescueRefusals = 'on' | 'off';
/** The setting reaches every `ffu-slot` run through this file, which the daemon writes: an agent's environment outlives a change. */
export const rescueRefusalsFile = (root: string) => path.join(root, 'ffu-rescue-refusals.json');
export function writeRescueRefusals(root: string, mode: RescueRefusals): void {
  writeFresh(rescueRefusalsFile(root), `${JSON.stringify({ mode })}\n`, true);
}
/** "on" unless the file says "off". */
export function liveRescueRefusals(root: string): RescueRefusals {
  try {
    return (JSON.parse(fs.readFileSync(rescueRefusalsFile(root), 'utf8')) as { mode?: unknown }).mode === 'off' ? 'off' : 'on';
  } catch {
    return 'on';
  }
}
