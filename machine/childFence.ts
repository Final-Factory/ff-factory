import fs from 'node:fs';
import path from 'node:path';

// w11595: apart from childDaemons.ts, whose imports reach npm packages: evidenceGate.ts is loaded by scripts that run before `npm ci`.

/**
 * What a child's runs are fenced from besides its own secrets (review of S3, item 1), written by the parent into
 * `<child appDir>/fence.json` at every start and every change of its children: the parent's secrets folders and every
 * other child's, and the parent's daemon folder, whose code the child runs (Linux holds the read rules until its `app`
 * is the code link, readFenceOnHeld). The child's `read-fence` mode file is the parent's, copied beside it.
 */
export interface ChildFence {
  secrets: string[];
  codeAppDir: string;
}

export const childFenceFile = (appDir: string) => path.join(appDir, 'fence.json');

/** A child's fence.json, checked: absolute paths only, and only folders named `secrets` (as secretsDirs); undefined when none. */
export function readChildFence(appDir: string): ChildFence | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(childFenceFile(appDir), 'utf8')) as Partial<ChildFence>;
    if (typeof v.codeAppDir !== 'string' || !path.isAbsolute(v.codeAppDir) || !Array.isArray(v.secrets)) return undefined;
    const secrets = v.secrets.filter((s): s is string => typeof s === 'string' && path.isAbsolute(s) && path.basename(s).toLowerCase() === 'secrets');
    return { secrets, codeAppDir: v.codeAppDir };
  } catch {
    return undefined;
  }
}
