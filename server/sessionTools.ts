// w11747 (lothsahn: "make sure our Claude and Gemini sessions are not using unnecessary mcp servers or plugins"): which plugins
// and MCP servers a session FF Factory starts loads. The one rule for sandbox workers and standing agents, on Claude Code and on
// agy: the portal decides here from the words of the work, the launch spec carries it as Claude Code settings (enabledPlugins)
// and `mcpAllow`, and agy reads the same settings (server/agyQuery.ts). docs/worker-base.md, "Plugins and MCP servers by task".
//
// Nothing here is a guard: FF Factory's guards are hooks of its own launch (server/launch.ts), in no plugin.
import fs from 'node:fs';
import path from 'node:path';
import { isGameRepo } from '../shared/capacity.ts';
import { connectorEnv, type Config } from './config.ts';

/** config sessionTools: "task" (unset) loads by the work; "all" is the way back, everything the home has enabled, as before w11747. */
export type SessionToolsMode = 'task' | 'all';

/** The marketing plugin, which only marketing work uses (its 17 skills: footage, trailers, ads, the Steam page, outreach). */
export const MARKETING_PLUGIN = 'ff-marketing@ff-marketing';
export const DISCORD_PLUGIN = 'ff-discord@final-factory-agents';
export const SPECKIT_PLUGIN = 'ff-speckit@final-factory-agents';

/** Words of a request that may need the marketing plugin: its title or brief naming them keeps it in the worker's listing. */
export const MARKETING_WORK = /\b(marketing|ff-marketing|trailers?|thumbnails?|ads?|ad[- ](cuts?|copy|campaigns?)|steam page|creator outreach|outreach|social clips?|announcements?|captions?)\b/i;

/**
 * Work that may need ff-discord: Discord itself, posting as Max, and a release, whose skill (ff-agents:ci-release) posts the patch
 * notes with ffdiscord in the max-voice skill's words. Loading it for nothing costs a listing; missing it stops the work.
 */
export const DISCORD_WORK =
  /\b(ffdiscord|discord|max[- ]voice|post_as_max|ask-(assistant|claude|dev)|bug[-_ ]reports|patch[- ]notes?|release notes|ci-release|(cut|ship|push|make|do|quick|urgent|new|a) (a |an |the |new |quick |urgent )*release|release (branch|build|candidate)|(new|dev|beta|test|testers'?|steam) builds?|builds? for (the )?testers)\b/i;
/** "Max" the assistant, by its capital: "max 10 lines" is not. */
const MAX_NAMED = /\bMax\b/;

/** Work on a feature spec: the speckit skills' own names, a `specs/NNN-...` folder, or its words. */
export const SPEC_WORK = /\b(speckit|spec[- ]kit|specs?|specify|specification|constitution|tasks\.md|plan\.md)\b/i;

/** Work that needs a person's claude.ai connectors (Gmail, Drive, Calendar): creator outreach used Gmail (w106, w121). */
export const CONNECTOR_WORK = /\b(gmail|google (drive|docs?|calendar|sheets?)|calendar invites?|(send|read|check|draft|answer) (an? |the |my |our )?e-?mails?|claude\.ai connectors?|outreach)\b/i;

/** Each plugin that loads only for work naming it. A plugin not here loads as the home has it (ff-agents, for everyone). */
export const TASK_PLUGINS: readonly { plugin: string; needed: (text: string) => boolean }[] = [
  { plugin: MARKETING_PLUGIN, needed: (t) => MARKETING_WORK.test(t) },
  { plugin: DISCORD_PLUGIN, needed: (t) => DISCORD_WORK.test(t) || MAX_NAMED.test(t) },
  { plugin: SPECKIT_PLUGIN, needed: (t) => SPEC_WORK.test(t) },
];

/** The task plugins this work starts without. "all" keeps what held before w11747: only the marketing plugin goes by its work. */
export function pluginsOff(texts: readonly (string | undefined)[], mode: SessionToolsMode = 'task'): string[] {
  const text = texts.filter(Boolean).join('\n');
  return TASK_PLUGINS.filter((p) => (mode === 'task' || p.plugin === MARKETING_PLUGIN) && !p.needed(text)).map((p) => p.plugin);
}

/**
 * Whether this session gets the claude.ai connectors its role may have (config claudeAiConnectors): when its work names one, when
 * the config turns them on for the role in so many words, and always under "all" (then the role's setting alone decides, as before).
 */
export function wantsConnectors(cfg: Partial<Pick<Config, 'claudeAiConnectors' | 'sessionTools'>>, role: 'workers' | 'standing', texts: readonly (string | undefined)[]): boolean {
  return cfg.sessionTools === 'all' || cfg.claudeAiConnectors?.[role] === true || CONNECTOR_WORK.test(texts.filter(Boolean).join('\n'));
}

/** The environment that keeps the connectors out of a session that does not want them, else what the role's setting says. */
export const taskConnectorEnv = (cfg: Pick<Config, 'claudeAiConnectors'>, role: 'workers' | 'standing', wanted: boolean): Record<string, string> =>
  wanted ? connectorEnv(cfg, role) : { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };

const EDITOR_WORK = /\b(unity|editor|play ?mode|editmode|final factory|FF1)\b/i;
/** ff-agents roles that do nothing without the Unity bridge. */
export const EDITOR_AGENTS = ['ff-agents:build-verifier', 'ff-agents:game-driver'] as const;

/**
 * Whether a worker in a game sandbox gets the Unity bridge: always, but when every request it holds is on another repository
 * and none names the game or its editor. In doubt (no request yet, a request with no repo) it gets it.
 */
export function needsUnityBridge(works: readonly { repo?: string; title?: string; brief?: string }[], gameRepo: string | undefined, mode: SessionToolsMode = 'task'): boolean {
  if (mode === 'all' || !works.length) return true;
  return works.some((w) => !w.repo?.trim() || isGameRepo(w.repo, gameRepo) || EDITOR_WORK.test(`${w.title ?? ''}\n${w.brief ?? ''}`));
}

/** The names in an `mcpServers` object of a JSON file; [] when there is none to read. */
function serverNames(file: string, at: (j: Record<string, unknown>) => unknown): string[] {
  try {
    // sync-ok: small files, read once as a session starts, inside buildOptions (synchronous); that runs in the agent host,
    // and on the daemon's loop only for the sessions it still runs in its own process
    const s = at(JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>);
    return s && typeof s === 'object' && !Array.isArray(s) ? Object.keys(s) : [];
  } catch {
    return [];
  }
}

/**
 * The MCP servers a session may load: FF Factory's own (`own`) and those its repository ships (`<cwd>/.mcp.json`). `leftOut` is
 * every other one this home names for it (user and per-project entries of .claude.json), for the one warning.
 */
export function mcpAllowlist(own: readonly string[], cwd: string, env: Record<string, string | undefined>): { allow: string[]; leftOut: string[] } {
  const repo = serverNames(path.join(cwd, '.mcp.json'), (j) => j.mcpServers);
  const allow = [...new Set([...own, ...repo])];
  const home = env.HOME || env.USERPROFILE;
  const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : home ? path.join(home, '.claude.json') : undefined;
  const slash = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const named = !file
    ? []
    : [
        ...serverNames(file, (j) => j.mcpServers),
        ...serverNames(file, (j) => {
          const projects = (j.projects ?? {}) as Record<string, { mcpServers?: unknown }>;
          return Object.entries(projects).find(([p]) => slash(p) === slash(cwd))?.[1]?.mcpServers;
        }),
      ];
  return { allow, leftOut: [...new Set(named)].filter((n) => !allow.includes(n)) };
}

/** The servers of `servers` that a session's settings allow (allowedMcpServers); all of them when the settings name no list. */
export function allowedServers<T>(servers: Record<string, T> | undefined, settings: unknown): { servers: Record<string, T> | undefined; leftOut: string[] } {
  const list = settings && typeof settings === 'object' ? (settings as { allowedMcpServers?: unknown }).allowedMcpServers : undefined;
  if (!servers || !Array.isArray(list)) return { servers, leftOut: [] };
  const ok = new Set(list.map((x) => (x as { serverName?: string } | null)?.serverName));
  const all = Object.entries(servers);
  return { servers: Object.fromEntries(all.filter(([n]) => ok.has(n))), leftOut: all.map(([n]) => n).filter((n) => !ok.has(n)) };
}

/** The plugins a session's settings turn off, by marketplace: { "final-factory-agents": ["ff-discord"] }. */
export function pluginsOffByMarketplace(settings: unknown): Record<string, string[]> {
  const enabled = settings && typeof settings === 'object' ? (settings as { enabledPlugins?: unknown }).enabledPlugins : undefined;
  const out: Record<string, string[]> = {};
  for (const [id, on] of Object.entries((enabled ?? {}) as Record<string, unknown>)) {
    const i = id.lastIndexOf('@');
    if (on === false && i > 0) (out[id.slice(i + 1)] ??= []).push(id.slice(0, i));
  }
  return out;
}
