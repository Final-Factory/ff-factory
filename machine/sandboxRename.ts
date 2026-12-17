// w9596: same-volume moves of per-sandbox sidecar folders and Claude project slug folders
// when a game sandbox is renamed in place (e.g. slot5 -> slot2). Never copies: every move
// uses fs.renameSync on the same volume so ReFS block clones, APFS clones and hard links
// stay intact.
import fs from 'node:fs';
import path from 'node:path';
import { projectSlug } from '../server/claudeHome.ts';
import { workerHomeDir } from '../server/workerIsolation.ts';
import { editorHomeDir } from './editorHome.ts';
import { sandboxGameDataDir, workerGameDataDir } from './gameData.ts';

export interface SidecarRenameOptions {
  fromId: string;
  toId: string;
  oldPath: string;
  newPath: string;
  workerRoot?: string;
  appDir?: string;
  homeDir?: string;
}

export interface SidecarRenameResult {
  moved: string[];
  warnings: string[];
}

function isPlainDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function hasAnyFiles(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Move `src` -> `dst` in place via fs.renameSync (same-volume metadata rename, zero copy).
 * Only touches plain directories (never follows symlinks/junctions). When `replaceStale` is
 * true and `dst` is a plain directory that passes `canReplace`, removes stale `dst` first
 * (for rebuildable dead caches/player folders left by a previously deleted sandbox).
 */
function movePlainDir(
  src: string,
  dst: string,
  label: string,
  out: SidecarRenameResult,
  opts?: { replaceStale?: boolean; canReplace?: (dst: string) => boolean },
): boolean {
  if (!isPlainDir(src)) return false;
  if (fs.existsSync(dst)) {
    if (opts?.replaceStale && isPlainDir(dst) && (!opts.canReplace || opts.canReplace(dst))) {
      try {
        fs.rmSync(dst, { recursive: true, force: true });
      } catch (e) {
        out.warnings.push(`${label}: could not clear stale ${dst} (${(e as Error).message}); left ${src} in place`);
        return false;
      }
    } else {
      out.warnings.push(`${label}: target ${dst} already exists; left ${src} in place`);
      return false;
    }
  }
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    out.moved.push(label);
    return true;
  } catch (e) {
    out.warnings.push(`${label}: rename failed (${(e as Error).message})`);
    return false;
  }
}

/**
 * Move a Claude Code project transcript folder (`<projectsDir>/<projectSlug(oldPath)>`) to
 * `<projectsDir>/<projectSlug(newPath)>`. If the destination already exists (e.g. an earlier
 * sandbox once had that name), moves each non-colliding entry from `src` into `dst` via
 * fs.renameSync so existing and renamed transcripts are both preserved.
 */
function moveClaudeProjectDir(srcProjectsDir: string, dstProjectsDir: string, oldPath: string, newPath: string, label: string, out: SidecarRenameResult): void {
  const src = path.join(srcProjectsDir, projectSlug(oldPath));
  const dst = path.join(dstProjectsDir, projectSlug(newPath));
  if (path.resolve(src) === path.resolve(dst)) return;
  if (!isPlainDir(src)) return;
  if (!fs.existsSync(dst)) {
    try {
      fs.mkdirSync(dstProjectsDir, { recursive: true });
      fs.renameSync(src, dst);
      out.moved.push(label);
    } catch (e) {
      out.warnings.push(`${label}: rename failed (${(e as Error).message})`);
    }
    return;
  }
  if (!isPlainDir(dst)) {
    out.warnings.push(`${label}: target ${dst} is not a directory; left ${src} in place`);
    return;
  }
  try {
    let entriesMoved = 0;
    for (const name of fs.readdirSync(src)) {
      const fromEntry = path.join(src, name);
      const toEntry = path.join(dst, name);
      if (fs.existsSync(toEntry)) continue;
      fs.renameSync(fromEntry, toEntry);
      entriesMoved++;
    }
    if (!hasAnyFiles(src)) fs.rmdirSync(src);
    if (entriesMoved > 0) out.moved.push(`${label} (merged ${entriesMoved})`);
  } catch (e) {
    out.warnings.push(`${label}: merge failed (${(e as Error).message})`);
  }
}

/**
 * Move per-sandbox sidecar directories and Claude project slug folders for a renamed game
 * sandbox (`fromId` -> `toId`). All moves are same-volume metadata renames (zero copy).
 */
export function moveSandboxSidecars(opts: SidecarRenameOptions): SidecarRenameResult {
  const out: SidecarRenameResult = { moved: [], warnings: [] };
  const { fromId, toId, oldPath, newPath, workerRoot, appDir, homeDir } = opts;

  if (workerRoot) {
    // 1. Slot cache: <root>/cache/slots/<fromId> -> <toId> (stale target from deleted slot is safe to replace)
    movePlainDir(path.join(workerRoot, 'cache', 'slots', fromId), path.join(workerRoot, 'cache', 'slots', toId), `cache/slots/${fromId} -> ${toId}`, out, { replaceStale: true });

    // 2. Player slots: <root>/players/<fromId>-<peer> -> <toId>-<peer> (replace stale target only when it holds no leases)
    const playersDir = path.join(workerRoot, 'players');
    if (isPlainDir(playersDir)) {
      const prefix = `${fromId}-`;
      for (const name of fs.readdirSync(playersDir)) {
        if (!name.startsWith(prefix)) continue;
        const suffix = name.slice(prefix.length);
        if (!suffix) continue;
        const targetName = `${toId}-${suffix}`;
        movePlainDir(path.join(playersDir, name), path.join(playersDir, targetName), `players/${name} -> ${targetName}`, out, {
          replaceStale: true,
          canReplace: (dst) => !hasAnyFiles(path.join(dst, 'leases')),
        });
      }
    }

    // 3. Per-sandbox game data: <root>/gamedata/sandboxes/<fromId> -> <toId>
    const gdBase = workerGameDataDir(workerRoot);
    movePlainDir(sandboxGameDataDir(gdBase, fromId), sandboxGameDataDir(gdBase, toId), `gamedata/sandboxes/${fromId} -> ${toId}`, out);

    // 4. Isolated worker home: <root>/home/workers/<fromId> -> <toId>
    const oldWorkerHome = workerHomeDir(workerRoot, fromId);
    const newWorkerHome = workerHomeDir(workerRoot, toId);
    if (oldWorkerHome && newWorkerHome) {
      const movedHome = movePlainDir(oldWorkerHome, newWorkerHome, `home/workers/${fromId} -> ${toId}`, out);
      if (movedHome) {
        const projDir = path.join(newWorkerHome, '.claude', 'projects');
        moveClaudeProjectDir(projDir, projDir, oldPath, newPath, `home/workers/${toId}/.claude/projects`, out);
      } else if (isPlainDir(oldWorkerHome) && isPlainDir(newWorkerHome)) {
        // Worker home target already existed; still carry Claude transcripts across.
        moveClaudeProjectDir(path.join(oldWorkerHome, '.claude', 'projects'), path.join(newWorkerHome, '.claude', 'projects'), oldPath, newPath, `home/workers/${toId}/.claude/projects`, out);
      }
    }

    // 5. Fenced editor home: <root>/home/editors/<fromId> -> <toId>
    const oldEditorHome = editorHomeDir(workerRoot, fromId);
    const newEditorHome = editorHomeDir(workerRoot, toId);
    if (oldEditorHome && newEditorHome) {
      movePlainDir(oldEditorHome, newEditorHome, `home/editors/${fromId} -> ${toId}`, out);
    }

    // 6. Per-slot Claude config dir: <root>/claude/ff-slots/<fromId> -> <toId>
    movePlainDir(path.join(workerRoot, 'claude', 'ff-slots', fromId), path.join(workerRoot, 'claude', 'ff-slots', toId), `claude/ff-slots/${fromId} -> ${toId}`, out);

    // 7. Test history spool: <root>/test-history/<fromId> -> <toId>
    movePlainDir(path.join(workerRoot, 'test-history', fromId), path.join(workerRoot, 'test-history', toId), `test-history/${fromId} -> ${toId}`, out);

    // 8. Shared Claude projects dir under worker root: <root>/claude/projects/<slug>
    const sharedClaudeProjects = path.join(workerRoot, 'claude', 'projects');
    moveClaudeProjectDir(sharedClaudeProjects, sharedClaudeProjects, oldPath, newPath, 'claude/projects', out);
  }

  // 9. Unity MCP per-sandbox dir: <appDir>/unity-mcp/<fromId> -> <toId>
  if (appDir) {
    movePlainDir(path.join(appDir, 'unity-mcp', fromId), path.join(appDir, 'unity-mcp', toId), `unity-mcp/${fromId} -> ${toId}`, out);
  }

  // 10. User home Claude projects dir: <homeDir>/.claude/projects/<slug>
  if (homeDir) {
    const homeClaudeProjects = path.join(homeDir, '.claude', 'projects');
    moveClaudeProjectDir(homeClaudeProjects, homeClaudeProjects, oldPath, newPath, '.claude/projects', out);
  }

  return out;
}
