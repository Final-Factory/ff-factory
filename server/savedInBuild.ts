import fs from 'node:fs';
import path from 'node:path';

/**
 * w11706: the one answer to "did somebody save a file in this build folder?", asked by every rule that takes such a folder: with a
 * closed worker's clone (machine/closedCloneRescue.ts), in no repository (machine/lightFolders.ts), or by itself, as an idle, a
 * finished or a too-large cache (server/installLeftovers.ts). A worker saves its results where it builds (target/bench.csv,
 * target/results/plot.png), git ignores them there, and until w11704's review only the top of a few folders was looked at.
 *
 * It names files of a type people save that the tool the folder belongs to does not write. What it does not see is listed in
 * docs/self-recovery.md ("What is still not kept").
 */

/** Notes, tables, patches, secrets, saves and archives: hardly any build writes one, so these count in every build folder. */
const NOTE = /^\.env|\.(?:md|txt|rtf|csv|tsv|xlsx?|docx?|zip|7z|rar|sav|save|patch|diff|pem|key)$/i;
/** Results and scripts, which some tools write too. */
const RESULT = /\.(?:json|jsonl|ndjson|ya?ml|log|html?|pdf|png|jpe?g|gif|webp|svg|bmp|tiff?|mp4|mkv|webm|mov|avi|wav|mp3|ogg|flac|db|sqlite3?|parquet|npy|npz|py|sh|ps1|bat|cmd|sql|ipynb|rs|cs|gz|tgz|tar|xz|zst)$/i;
/** A package's own texts, copied beside what it builds. */
const PACKAGE_TEXT = /^(?:readme|changelog|licen[cs]e|notice|copying|authors|third[-_]?party)/i;

/** Files that a tool keeps at the top of its folder: cargo's and ffu's test runner's, CMake's, NuGet's, Unity's, pip's. */
const TOOL_FILE =
  /^(?:ffu-test-(?:mem|times)\.json|cmakecache\.txt|cmake_install\.cmake|compile_commands\.json|cmakelists\.txt|install_manifest.*\.txt|ctest.*|lasttest.*\.log|project\.assets\.json|.*\.nuget\..*|.*\.csproj\..*|.*\.filelistabsolute\.txt|.*\.(?:assemblyinfo|assemblyattributes|globalusings\.g)\.cs|.*\.sourcelink\.json|staticwebassets.*|rjsmcshtml.*|rjsmrazor.*|lastscenemanagersetup\.txt|pip-selfcheck\.json|package(?:-lock)?\.json|tsconfig.*\.json|(?:asset-)?manifest\.json|robots\.txt|steam_appid\.txt|top_level\.txt|.*\.licen[cs]e\.txt)$/i;
export const toolFile = (name: string): boolean => TOOL_FILE.test(name) || PACKAGE_TEXT.test(name);

const note = (n: string) => NOTE.test(n) && !toolFile(n);
const result = (n: string) => note(n) || (!n.startsWith('.') && RESULT.test(n) && !toolFile(n));

/** What cargo, its plugins and ffu's own scripts make in a target folder. */
const CARGO_DIR = /^(?:debug|release|doc|package|tmp|criterion|nextest|flycheck\d*|llvm-cov.*|coverage|rust-analyzer|sccache|wasm-bindgen|wix|bundle|dxc|play|steamos|classes|generated.*|surefire-reports|maven-.*)$/i;
/** What marks a folder as one that cargo builds a profile in, whatever its name. */
const CARGO_PROFILE = new Set(['.fingerprint', '.cargo-lock', 'deps', 'incremental']);
/** Folders in a build's output that hold copies of packages or a program's own parts. */
const PRODUCT_DIR = /^(?:node_modules|site-packages|__pycache__|cmakefiles|_deps|lib|bdist\..*|temp\..*|lib\..*|.*_data|.*\.dsym|.*\.egg-info|.*\.dist-info|monobleedingedge|d3d12|.*_donotship|.*_backupthisfolder.*|\..*)$/i;
/** How a package cache names its parts ("archive-v0", "wheels-v5", "3.12"). */
const CACHE_PART = /(?:^|[-_.])v?\d+$/i;

/**
 * A game player build (installLeftovers.ts isPlayerBuild finds them), whatever its folder is called. What the build itself puts beside
 * its program was read from real builds (w11712): `AgentKit/`, the kit of notes and skills AgentKitPostBuild.cs copies into every Windows
 * build, and `Localization/*.csv`, which a release gets. Counted, they would keep every such build for good.
 */
const isPlayer = (name: string, names: string[]) => /\.app$/i.test(name) || names.includes('UnityPlayer.dll') || names.includes('UnityPlayer.so');
/** At the top of a player build: the folders its build fills (`Contents` is a Mac bundle's whole program). */
const PLAYER_DIR = /^(?:contents|agentkit)$/i;

type Kind = 'player' | 'cargo' | 'output' | 'cache' | 'editor' | 'top' | 'tool';
/** Which kind of build folder `name` with `names` in it is, or undefined when it is none. */
function kindOf(name: string, names: string[]): Kind | undefined {
  if (isPlayer(name, names)) return 'player';
  if (/^target$/i.test(name) || names.includes('.rustc_info.json')) return 'cargo';
  if (/^(?:build|builds|dist)$/i.test(name)) return 'output';
  if (/^library$/i.test(name)) return 'editor';
  if (/^(?:obj|node_modules|\.venv|venv)$/i.test(name)) return 'top';
  if (/^(?:__pycache__|\.(?:vs|gradle|turbo|vite|next|parcel-cache|pytest_cache|mypy_cache|ruff_cache))$/i.test(name)) return 'tool';
  if (names.includes('CACHEDIR.TAG')) return names.includes('debug') || names.includes('release') ? 'cargo' : 'cache';
  return undefined;
}

/** More entries than any build folder a person saves in: past it nothing is known of the folder. */
const MAX_ENTRIES = 200_000;

/**
 * The files somebody saved in the build folder `dir`, relative to it with '/', at most `max` of them; [] for a folder that is no build
 * folder. `name`: what it is called, for one that was renamed for its delete. A repository in it is not entered: every caller judges
 * those by themselves. Throws when a folder it must look in cannot be read, so that the caller keeps it.
 */
export async function savedInBuildFolder(dir: string, o: { name?: string; max?: number } = {}): Promise<string[]> {
  const max = o.max ?? 50;
  const found: string[] = [];
  let entries = 0;
  const list = async (d: string) => {
    const es = await fs.promises.readdir(d, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
      throw e;
    });
    if ((entries += es.length) > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES.toLocaleString('en-US')} entries in a build folder`);
    return es;
  };
  const walk = async (d: string, rel: string, kind: Kind, es: fs.Dirent[], inBundle = false, top = true, texts = false): Promise<void> => {
    const has = (n: string) => es.some((e) => e.name === n);
    if (rel && (has('.git') || (has('HEAD') && has('objects') && has('refs')))) return;
    // A web page's own pictures and data lie beside it, so in such a bundle only notes and tables say that somebody saved them.
    const bundle = inBundle || (kind === 'output' && has('index.html') && es.some((e) => (e.isDirectory() && /^(?:assets|js|css|static|_next)$/i.test(e.name)) || (e.isFile() && /\.(?:m?js|css)$/i.test(e.name))));
    const counts = kind === 'tool' || bundle ? note : kind === 'editor' ? (n: string) => note(n) || (result(n) && !/\.(?:json|db|log|ya?ml)$/i.test(n)) : result;
    // A Mac release's Localization/ lies beside its .app, not in it.
    const besideProgram = (kind === 'player' && top) || es.some((e) => e.isDirectory() && /\.app$/i.test(e.name));
    for (const e of es) {
      if (found.length >= max) return;
      if (e.isFile() && counts(e.name) && !(texts && /\.csv$/i.test(e.name))) found.push(`${rel}${e.name}`);
      if (!e.isDirectory() || kind === 'top' || kind === 'tool' || kind === 'editor') continue;
      if (PRODUCT_DIR.test(e.name)) continue;
      if (kind === 'player' && top && PLAYER_DIR.test(e.name)) continue;
      if (kind === 'cargo' && CARGO_DIR.test(e.name)) continue;
      if (kind === 'cache' && CACHE_PART.test(e.name)) continue;
      const p = path.join(d, e.name);
      const inside = await list(p);
      if (kind === 'cargo' && inside.some((x) => CARGO_PROFILE.has(x.name))) continue;
      // A player build inside a build folder (build/win/) is read as one too.
      const player = isPlayer(e.name, inside.map((x) => x.name));
      await walk(p, `${rel}${e.name}/`, player ? 'player' : kind, inside, bundle, player, besideProgram && /^localization$/i.test(e.name));
    }
  };
  const es = await list(dir);
  const kind = kindOf(o.name ?? path.basename(dir), es.map((e) => e.name));
  if (kind) await walk(dir, '', kind, es);
  return found;
}

const some = (names: string[]) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

/** Why the build folder `dir` must not go whole, or undefined: a file somebody saved in it, or a folder in it that cannot be read. */
export const savedInBuildWhy = (dir: string, name?: string): Promise<string | undefined> => whyOf(() => savedInBuildFolder(dir, { name }));

async function whyOf(look: () => Promise<string[]>): Promise<string | undefined> {
  try {
    const saved = await look();
    return saved.length ? `it holds files somebody saved in it (${some(saved)})` : undefined;
  } catch (e) {
    return `it could not be told whether somebody saved a file in it (${(e as Error).message.split('\n')[0]})`;
  }
}

/** The rules that take whole folders of game player builds from a sandbox, the nightly lab or the shared player cache (w11741). */
export const PLAYER_BUILD_RULES = new Set(['stale-build', 'commit-build', 'old-unattributed-build', 'nightly-build', 'build-cache', 'bench-build', 'sandbox-cicd-builds', 'sandbox-builds', 'player-cache-old']);
/** What the game's scripts/nightly/build_player.sh puts beside each player it builds; a log there is a run's output. */
const BUILD_RECORD = /^(?:build-manifest\.json|restored\.patch|.*\.log)$/i;
/** Folders of a run's output, which go by age or with their request by design, and a Mac release's own tables. */
const RUN_DIR = /^(?:runs?|logs?|te?mp|localization|agentkit)$/i;

/**
 * w11741: the files somebody saved in the player builds that `dir` is or holds at any depth, and beside them in `dir`; [] when it holds
 * no player build, so a run's own output still goes by its rule. `name` and the throws: as savedInBuildFolder.
 */
export async function savedWithPlayers(dir: string, name = path.basename(dir)): Promise<string[]> {
  const inPlayers: string[] = [];
  const beside: string[] = [];
  let players = 0;
  let entries = 0;
  const walk = async (d: string, called: string, rel: string, counts: boolean): Promise<void> => {
    const es = await fs.promises.readdir(d, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
      throw e;
    });
    if ((entries += es.length) > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES.toLocaleString('en-US')} entries in a build folder`);
    const names = es.map((e) => e.name);
    if (isPlayer(called, names)) {
      players++;
      inPlayers.push(...(await savedInBuildFolder(d, { name: called })).map((n) => `${rel}${n}`));
      return;
    }
    if (rel && names.includes('.git')) return;
    for (const e of es) {
      if (e.isFile() && counts && result(e.name) && !BUILD_RECORD.test(e.name)) beside.push(`${rel}${e.name}`);
      if (e.isDirectory() && !PRODUCT_DIR.test(e.name)) await walk(path.join(d, e.name), e.name, `${rel}${e.name}/`, counts && !RUN_DIR.test(e.name));
    }
  };
  await walk(dir, name, '', true);
  return players ? [...inPlayers, ...beside] : [];
}

/** Why the folder `dir`, which one of PLAYER_BUILD_RULES would take, must not go, or undefined. */
export const savedWithPlayersWhy = (dir: string, name?: string): Promise<string | undefined> => whyOf(() => savedWithPlayers(dir, name));

/**
 * w11741: why the leftover temp folder `dir` must not go, or undefined: the notes, tables and archives in it (server/smallLeavings.ts).
 * Scripts, logs and pictures do not count there, and a repository is not entered: the caller judges those by themselves.
 */
export const notesWhy = (dir: string): Promise<string | undefined> =>
  whyOf(async () => {
    const found: string[] = [];
    let entries = 0;
    const walk = async (d: string, rel: string): Promise<void> => {
      const es = await fs.promises.readdir(d, { withFileTypes: true });
      if ((entries += es.length) > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES.toLocaleString('en-US')} entries in it`);
      const names = es.map((e) => e.name);
      if (names.includes('.git') || (names.includes('HEAD') && names.includes('objects') && names.includes('refs'))) return;
      const player = isPlayer(path.basename(d), names);
      for (const e of es) {
        if (e.isFile() && note(e.name)) found.push(`${rel}${e.name}`);
        if (e.isDirectory() && !PRODUCT_DIR.test(e.name) && !(player && /^(?:contents|agentkit|localization)$/i.test(e.name))) await walk(path.join(d, e.name), `${rel}${e.name}/`);
      }
    };
    await walk(dir, '');
    return found;
  });

/** Of the cargo target `dir`, which does not go whole: the folders in it that only cargo writes in. */
export async function cargoParts(dir: string): Promise<string[]> {
  const parts: string[] = [];
  for (const p of [path.join(dir, 'debug'), path.join(dir, 'release')]) if ((await fs.promises.lstat(p).catch(() => undefined))?.isDirectory()) parts.push(p);
  return parts;
}
