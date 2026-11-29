// The daemon's read of its machine config (w6949, warn stage; shared/machineConfig.ts, docs/machine-config.md): the file
// at the OS's config place against daemon.json as written (not the daemon's derived defaults). Read only: nothing here
// writes the config or acts on a difference.

import fs from 'node:fs';
import { machineConfigPath, machineConfigReport, type MachineConfigReport } from '../shared/machineConfig.ts';

/** daemon.json as written, else {} (a daemon always has one; a test may not). */
function rawDaemonJson(file: string | undefined): Record<string, unknown> {
  if (!file) return {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The machine config report for the daemon at `configFile` (daemon.json), or for `daemon` given as an object. Never
 * throws: a file it cannot read is reported unreadable, with the error's message (never the file's contents).
 */
export function readMachineConfigReport(o: {
  configFile?: string;
  daemon?: Record<string, unknown>;
  root?: string;
  home: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  file?: string;
}): MachineConfigReport {
  const file = o.file ?? machineConfigPath(o.platform ?? process.platform, o.env ?? process.env, o.home);
  const daemon = o.daemon ?? rawDaemonJson(o.configFile);
  let text: string | undefined;
  let readError: string | undefined;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') readError = (e as Error).message;
  }
  return machineConfigReport(file, text, daemon, { root: o.root, home: o.home, readError });
}
