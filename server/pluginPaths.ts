import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MARKETPLACE, readableToolsCheckout, toolsCheckout } from './agentTools.ts';

/**
 * Where a worker finds the ff-agents plugin's scripts without searching the disk (w2012, lothsahn: "Stop messing with my
 * c:"). Workers hunting for unity-ui's ui_look.py or evidence-gate's pr_evidence.py ran `find / -name ui_look.py`, which
 * walked all of C: on LothDesktop at about 0.95 cores for minutes (w1894's measurement, 2026-10-24 08:05Z), and the same on
 * m5. Every worker now starts with:
 *
 * - FF_AGENTS_PLUGIN: the ff-agents plugin folder Claude Code loaded for this session, the user-scope `installPath` of
 *   `ff-agents@final-factory-agents` in `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json` (the same folder a
 *   skill's "Base directory for this skill" line names; read at launch, so it is the version the session runs). Without that
 *   file, FF Factory's own checkout `<root>/tools/final-factory-agents/plugins/ff-agents`, when it is there.
 * - FF_SKILLS: its `skills` folder, so a script is `python "$FF_SKILLS/unity-ui/ui_look.py"` (PowerShell
 *   `$env:FF_SKILLS`) on every OS.
 *
 * A machine with neither gets no variable; the skills' text falls back to the skill's own base directory.
 */
export interface PluginPathDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  /** The worker install folder, for the fallback checkout. */
  root?: string;
  /**
   * w5870: the agent runs outside the worker fences (not in a sandbox; Medium on Windows): its fallback is only FF Factory's
   * checkout in <root>/tools-medium, never the old <root>/tools one, which workers write (it would run their scripts).
   */
  medium?: boolean;
  readFile?: (p: string) => string;
  exists?: (p: string) => boolean;
  /** A folder's children (default fs.readdirSync). */
  list?: (dir: string) => string[];
}

/** The variables above, or none. Never throws. */
export function pluginEnv(d: PluginPathDeps): Record<string, string> {
  const read = d.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));
  const exists = d.exists ?? ((p: string) => fs.existsSync(p));
  const claudeDir = d.env.CLAUDE_CONFIG_DIR || path.join(d.home, '.claude');
  let plugin: string | undefined;
  try {
    const json = JSON.parse(read(path.join(claudeDir, 'plugins', 'installed_plugins.json'))) as { plugins?: Record<string, { scope?: string; installPath?: unknown }[]> };
    const list = json.plugins?.[`ff-agents@${MARKETPLACE}`];
    const entry = Array.isArray(list) ? (list.find((e) => e?.scope === 'user') ?? list[0]) : undefined;
    if (typeof entry?.installPath === 'string' && entry.installPath) plugin = entry.installPath;
  } catch {
    // No file, or not JSON: the fallback below.
  }
  // w9921: the version installed_plugins.json names may be gone (a seed swapped the slot's plugins, 1.37.202 -> 1.37.204 on
  // 2026-12-19): the newest version beside it that has its skills, before FF Factory's checkout.
  if (plugin && !exists(path.join(plugin, 'skills'))) plugin = newestBeside(plugin, exists, d.list);
  if (!plugin && d.root) {
    // w5597: FF Factory's checkout in <root>/tools-medium, else the old one in <root>/tools until a publish has made it.
    const rel = path.join('plugins', 'ff-agents', 'skills');
    const co = d.medium ? (exists(path.join(toolsCheckout(d.root), rel)) ? toolsCheckout(d.root) : undefined) : readableToolsCheckout(d.root, rel, exists);
    if (co) plugin = path.join(co, 'plugins', 'ff-agents');
  }
  return plugin ? { FF_AGENTS_PLUGIN: plugin, FF_SKILLS: path.join(plugin, 'skills') } : {};
}

/** Dotted numbers compared part by part (1.37.204 after 1.37.99); a part that is no number counts 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** The newest version folder beside `plugin` (its parent's children) that has a `skills` folder, or undefined. */
function newestBeside(plugin: string, exists: (p: string) => boolean, list?: (dir: string) => string[]): string | undefined {
  const dir = path.dirname(plugin);
  let names: string[];
  try {
    names = (list ?? ((d: string) => fs.readdirSync(d)))(dir);
  } catch {
    return undefined;
  }
  const found = names.filter((n) => /^\d/.test(n) && exists(path.join(dir, n, 'skills'))).sort(compareVersions);
  return found.length ? path.join(dir, found[found.length - 1]) : undefined;
}

/** pluginEnv on this machine. */
export const localPluginEnv = (env: NodeJS.ProcessEnv, root?: string, medium = false) => pluginEnv({ env, home: os.homedir(), medium, ...(root ? { root } : {}) });
