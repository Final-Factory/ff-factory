// The host's load beside a sandbox editor's start (w8716). The game repo's scripts/host_load.py samples how busy the
// machine is (CPU busy %, threads waiting for a core, how many Unity editors and batch runs there are) and its editor
// hook reads `Logs/host-load-<unity pid>.jsonl` into the start's record (Documentation/Editor-Start-Phases.md there).
// That hook first runs after the script compile whenever the editor assembly is rebuilt, so the launcher starts the
// sampler: from the editor's first seconds, compile included. The sampler ends by itself: when the editor's parser has
// read and removed the file, when the editor ends, or after 30 minutes. A project without the script gets none.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const HOST_LOAD_SCRIPT = 'scripts/host_load.py';
export const HOST_LOAD = { INTERVAL_S: 5, MAX_S: 1800 };

export type HostLoadPlatform = 'darwin' | 'win32' | 'linux';

/** The sampler's command for the editor `pid` of `project`, `editorT` seconds after its launch; nothing without the script. */
export function hostLoadCommand(
  project: string,
  pid: number,
  editorT: number,
  platform: HostLoadPlatform,
  exists: (p: string) => boolean = fs.existsSync,
): { bin: string; args: string[]; out: string } | undefined {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const script = p.join(project, ...HOST_LOAD_SCRIPT.split('/'));
  if (!Number.isInteger(pid) || pid <= 0 || !exists(script)) return undefined;
  const out = p.join(project, 'Logs', `host-load-${pid}.jsonl`);
  const t = Math.max(0, Number.isFinite(editorT) ? editorT : 0).toFixed(1);
  return {
    bin: platform === 'win32' ? 'python' : 'python3',
    args: [script, '--watch', '--interval', String(HOST_LOAD.INTERVAL_S), '--max-seconds', String(HOST_LOAD.MAX_S), '--out', out, '--parent-pid', String(pid), '--editor-t', t],
    out,
  };
}

/**
 * Start the sampler, detached and unwaited; a line for the daemon log. It never throws: a machine without Python, or a
 * project without the script, starts its editor exactly as before. The script is the project's own, which workers
 * write: `viaFence` (the launcher of the fence the editor started in) starts it inside that fence, at the editor's
 * rights; without one the editor itself runs unfenced, and the sampler starts as it did.
 */
export async function startHostLoadSampler(
  project: string,
  pid: number,
  editorT: number,
  platform: HostLoadPlatform,
  viaFence?: (bin: string, args: string[]) => Promise<number>,
): Promise<string | undefined> {
  try {
    const cmd = hostLoadCommand(project, pid, editorT, platform);
    if (!cmd) return undefined;
    if (viaFence) {
      await viaFence(cmd.bin, cmd.args);
      return `host-load sampler started inside the editor's fence, beside its start (pid ${pid}), into ${cmd.out} (w8716)`;
    }
    const child = spawn(cmd.bin, cmd.args, { cwd: project, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => undefined); // no Python here: nothing is sampled
    child.unref();
    return `host-load sampler started beside the editor's start (pid ${pid}) into ${cmd.out} (w8716)`;
  } catch (e) {
    return `host load not sampled: ${(e as Error).message.slice(0, 200)} (w8716)`;
  }
}
