/**
 * One project's own rules on one computer (w11556), as ops_worker machine_update `project_rules` names them:
 * `<project>:fence=on+github=warn`, one rule or more; `program` (w11567) is the program its daemon runs in. One word, with nothing a shell or PowerShell reads as its own, so it
 * goes unquoted through every route an update takes (the daemon's link, install.ps1 -Update, install.sh --update). It lands in
 * the computer's daemon.json `childRuleModes` (machine/childRuns.ts). No imports: the installer reads this before any package is there.
 */
export type ProjectRuleMode = 'off' | 'warn' | 'on';
export interface ProjectRules {
  childFenceMode?: ProjectRuleMode;
  childGithubMode?: ProjectRuleMode;
  childProgram?: 'own' | 'main';
}

export const PROJECT_RULES_FORM = '<project>:fence=<off|warn|on>+github=<off|warn|on>+program=<own|main>, one rule or more, such as demo:fence=on+github=warn';
const KEYS: Record<string, keyof ProjectRules> = { fence: 'childFenceMode', github: 'childGithubMode', program: 'childProgram' };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The project and its rules, or undefined for anything that is not exactly the form (a rule named twice too). */
export function parseProjectRules(text: unknown): { project: string; rules: ProjectRules } | undefined {
  const m = typeof text === 'string' ? /^([a-z0-9][a-z0-9-]{1,31}):([a-z=+]+)$/.exec(text) : null;
  if (!m) return undefined;
  const rules: Partial<Record<keyof ProjectRules, string>> = {};
  for (const part of m[2].split('+')) {
    const r = /^(?:(fence|github)=(off|warn|on)|(program)=(own|main))$/.exec(part);
    const key = r && KEYS[r[1] ?? r[3]];
    if (!key || rules[key]) return undefined;
    rules[key] = r[2] ?? r[4];
  }
  return { project: m[1], rules: rules as ProjectRules };
}

/** daemon.json with that project's rules merged into `childRuleModes`: its other rules, the other projects and the computer's own two keys stay. */
export function applyProjectRules(config: Record<string, unknown>, text: string | undefined): Record<string, unknown> {
  if (text === undefined) return config;
  const p = parseProjectRules(text);
  if (!p) throw new Error(`project rules: ${PROJECT_RULES_FORM}, not "${text}"`);
  const all = config.childRuleModes ?? {};
  if (!isObject(all)) throw new Error('daemon.json childRuleModes is not an object of projects: put it right by hand first');
  const mine = Object.hasOwn(all, p.project) ? all[p.project] : {};
  if (!isObject(mine)) throw new Error(`daemon.json childRuleModes.${p.project} is not an object of rules: put it right by hand first`);
  return { ...config, childRuleModes: { ...all, [p.project]: { ...mine, ...p.rules } } };
}

/**
 * The update report's lines, two as the portal clips a line at 240 characters, read back from daemon.json as it is on disk.
 * `connected`: the projects connected to this computer, undefined when that list could not be read.
 */
export function projectRulesReadBack(written: Record<string, unknown>, text: string, connected: readonly string[] | undefined): string[] {
  const project = parseProjectRules(text)?.project ?? text;
  const show = (v: unknown) => (v === undefined ? 'unset' : JSON.stringify(v));
  const all = written.childRuleModes;
  const mine = isObject(all) && Object.hasOwn(all, project) ? all[project] : undefined;
  const there = !connected
    ? 'which projects are connected here could not be read'
    : connected.includes(project)
      ? 'connected to this computer'
      : 'NOT connected to this computer, so nothing follows it yet';
  return [
    `Project rules (read back from daemon.json): ${project} ${show(mine)}, ${there}`,
    `Project rules of the computer itself: childFenceMode ${show(written.childFenceMode)}, childGithubMode ${show(written.childGithubMode)}`,
  ];
}
