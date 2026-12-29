import { hasKillWord, killsOnlyItsOwn } from './killWords.ts';
import { gitOffThread } from './safeGit.ts';
import type { RunResult } from './proc.ts';
import { runOffThread } from './hostProbe.ts';
import { ghOffThread } from './guardGh.ts';
import { STALE_EVIDENCE, TRUSTED_GIT, checkoutScript, evidenceGated, evidenceRefusal, evidenceVerdict, noScriptRefusal, refreshTrustedCheckout, trustedAgentsCheckout, trustedAppDir, trustedEvidenceRun, trustedGit } from '../machine/evidenceGate.ts';
import { repoIsPublic } from './publicGit.ts';
import { checkStrayWrite } from './strayWrite.ts';
import { checkGitBashPathInPowerShell } from './gitBashPath.ts';
import { daemonShell, daemonToolProblem, type DaemonReads } from './daemonReads.ts';
import { readTargets } from './secretGuard.ts';
import { checkOffDriveScan, checkOutsideRootDelete } from './rootFence.ts';
import { OWN_TEMP_VAR, checkOtherTempWrite, checkSystemTempWrite, gitBashTmpSync, inOtherTemp, otherTempMessage } from './tmpWriteFence.ts';
import { ownTempDelete } from './ownTempDelete.ts';
import { junctionRmLogLine, junctionRmMessage, junctionRmRefusal, junctionRmScan, junctionRmUnfinishedNote } from './junctionRmWarn.ts';
import { headBranch, isUrgentBranch } from './releaseHandBack.ts';
import fs from 'node:fs';
import { checkMainCloneShell, flatten, normPath, pathSpellings, spellingsRegex, type MainCloneGrant } from './mainCloneGuard.ts';
import { checkTiming } from './timingGuard.ts';
import { checkWorkBarsLaunch, shellCommandOf } from './workBarsGuard.ts';
import type { BenchRefusalMark } from '../machine/benchLock.ts';
import type { ShellBars } from '../shared/workSettings.ts';
import { checkGameRepoClone } from './cloneGuard.ts';
import { checkPrivateFfuTarget } from './ffuTargetGuard.ts';
import { checkFfuBuildOutsideSlot } from './ffuSlotBuildGuard.ts';
import { checkFfuSlotGitWrite, fullPath, ownRescueBranch } from './ffuSlotGitGuard.ts';
import { heldSlots, readSlotState, slotCheckout, slotDir, slotWriteRefusal } from '../machine/ffuSlots.ts';
import { ffuSlotReadings, withoutRequired } from './ffuSlotLine.ts';
import { checkTimedAsk, type TimedAskState } from './timedAsk.ts';
import { checkDetachedBench } from './benchDetachGuard.ts';
import { checkWinDetachedConsole } from './winDetachedConsoleGuard.ts';
import { checkChecksRead, checkTimedSleep } from './waitGuard.ts';
import { checkFlakyRerun, type MachineDropReader, type RerunReader } from './rerunGuard.ts';
import { checkSearchTool, checkWholeDiskSearch, type WholeDiskContext } from './wholeDiskSearch.ts';
import { checkPrivacyRead, checkPrivacyShell, type PrivacyContext } from './privacyGuard.ts';
import { checkWorkerSsh } from './workerSsh.ts';
import { isSafetyCopy, judgeBranchDelete } from './protectedBranches.ts';
import { withLiteralVars } from './shellLiterals.ts';
import os from 'node:os';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import type { CrashHoldMark } from '../shared/types.ts';
import { gameReviewRefusal } from '../machine/gameReviewGate.ts';
import { ownerOnlyWhy } from './githubAuthority.ts';
import { FolderTrail, FROM_INPUT, goesBack, shellSteps, startedSteps, type ShellStep } from './shellSteps.ts';
import { TEXT_FLAG, powershellDir, powershellEnv, powershellReadable, powershellWithoutText, type ShellEnv } from './powershellPaths.ts';

/**
 * A PreToolUse hook that runs even in bypassPermissions mode (canUseTool does not).
 *
 * This is a SEATBELT, not a security boundary: it catches the mistakes a well-meaning agent makes
 * (pushing to master, killing the wrong Unity, editing the live checkout) by pattern-matching tool
 * input. A determined or prompt-injected agent can get around it (a script file, execute_code in
 * its own editor, a junction). The real protection is the OS write fences (Windows Low integrity, macOS
 * Seatbelt, Linux Landlock), the read blocks and the daemon-side checks, and GitHub branch rules; what each covers and
 * what is still open: docs/worker-fence.md, "What protects a machine, and what does not". Keep the rules simple and legible.
 *
 * Rules:
 *   - git, every repo: no force pushes (--force-with-lease is allowed), no --mirror/--all, no `gh` calls that rewrite
 *     refs/branches. A remote FEATURE branch may be deleted (w6815; lothsahn: "It should block deleting master or a release
 *     branch, but not feature branches"): `git push <remote> --delete <branch>`, `git push <remote> :<branch>` and
 *     `gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<branch>`; master, main and the release branches in
 *     server/protectedBranches.ts (the one list), tags and unclear names are refused. Each delete let through is logged
 *     with who, repo, branch and sha ("w6815 remote branch delete allowed: ...", read before it runs).
 *   - git, the game repo only (config repo.url / repo.basePath): master is its one trunk (w1137, 2026-10-12; develop is
 *     retired) and takes changes only through a pull request: no pushes to master/main, no pushes to develop and no PRs
 *     into develop, opened, retargeted or merged (w1166: `gh pr merge` and `gh api .../pulls/<n>/merge` read the PR's
 *     base, `prBase`; `gh api .../pulls -f base=develop` is refused). A PR into master (`gh pr create --base master`, then `gh pr merge`) is the normal flow; the game
 *     repo has no main, so a PR's `--base main` is not judged. The target is read from the push's remote (`git remote -v` in the command's
 *     directory, following `cd` and `git -C`, through the variables the worker's shell has: $TMPDIR, $HOME, ~) or
 *     gh's -R/--repo/GH_REPO; when it cannot be determined, it counts as the game repo, and the refusal says why
 *     and what it saw. The repos in PR_ONLY_REPOS (the ff-agents plugin, FF Factory) take no push to master/main either
 *     (w3111), and `git push origin HEAD` or a bare `git push` is judged by the branch it pushes. Other repos' master/main
 *     are fair game: Final-Factory/ffbox is pushed straight to master by
 *     design (docs/ffbox.md; w1132), the repo read from the remote's URL, never from a folder's name. Pushing your own branch and
 *     merging your PR into master is the normal, encouraged flow. (GitHub itself also refuses force pushes, deletion
 *     and direct pushes to master: branch protection requires a PR and green CI, the game repo's `Test in editmode` check since w1180.)
 *   - repository settings: `gh repo delete` never. `gh repo rename|create|edit|archive|unarchive` and
 *     writes to `.../private-vulnerability-reporting` only for repos other than the game repo (so an
 *     agent can publish or retire the app's own repos when the user asks); the target comes from
 *     -R/--repo/GH_REPO, the repository argument, or the directory's remotes, and when it cannot be
 *     determined it counts as the game repo.
 *   - processes: no killing Unity, node, claude or PowerShell by hand, no shutdown/restart.
 *   - files: no writes to, or shell commands naming, a protected path (the live co-op checkout, this
 *     server's own directory).
 *   - the machine's main clone (a person's own project folder) is a protected path like the others, except for a worker whose
 *     request was granted work there (opts.mainClone, WorkItem.mainCloneAccess, w936): its shell commands that name the
 *     clone must be one of a short list (quit its editor through the bridge, back up with stash/branch/patch, git fetch,
 *     checkout/switch, ff-only merge, reopen Unity), see server/mainCloneGuard.ts. Write and Edit stay refused.
 *   - disk: on a machine with a worker install (opts.workerRoot), no rm / rmdir / del / rd / Remove-Item / find -delete that
 *     names a path outside the install folder (server/rootFence.ts; w896, lothsahn: "in general we should only be clearing
 *     data in the install folder for the worker"). Inside it, the worker's own temp and its own save copy in the game's saves
 *     folder (`<TMPDIR's name>-<name>`, w1505) stay allowed. On a Windows machine, no du / find / tree / ff-leftovers check /
 *     Get-ChildItem -Recurse / dir /s either that scans a path off the install folder's drive, C: above all (checkOffDriveScan;
 *     w1755, lothsahn: "You need to only look at v:.  Stop messing with my c:").
 *   - Unity MCP: refused until the session pins its own editor ("<id>@<hash>"), and never another.
 *   - timing (w1923): an editor snippet that reads a clock (MCP execute_code, unity-bridge.py eval/eval_file), a run of a
 *     Performance test, or a profiler capture, while the session holds no exclusive bench ticket (server/timingGuard.ts).
 *   - batch Unity (w1628): `Unity -batchmode` started straight from the shell is refused; under `unity-slot run`,
 *     `ff_unity_slot` or `build_player.sh` it takes a Unity slot and a bench ticket (checkRawUnityBatch).
 *   - public repos (config publicGitIdentity, default this app's own repo, and any other GitHub repo that
 *     GitHub reports as public, server/publicGit.ts): a push is refused when a commit it would publish has
 *     an author or committer email that is neither a GitHub noreply address nor the configured public
 *     email, so nobody's private address ends up in public history.
 *   - release branches (w1856): no commit, merge, cherry-pick, revert, am, pull or rebase in a sandbox on urgent/<v>, the
 *     urgent release lane's pointer at the commit it builds (checkReleaseBranchCommit, server/releaseHandBack.ts).
 *   - waits that never work (w2015): `gh pr checks` and `--json statusCheckRollup` (a vault token cannot read checks), and a
 *     command that only sleeps on the clock for over 180 s (checkChecksRead, checkTimedSleep: server/waitGuard.ts).
 *   - flaky reruns (w3784): `gh run rerun` (and the API's rerun) of a CI job that failed in a step; only a runner that died
 *     (zero steps, the lost-communication annotation, or with no failed step: a step that never finished, a missing log, or
 *     its machine's disconnect from the portal at the job's end, w4136) may be rerun (checkFlakyRerun, server/rerunGuard.ts).
 *   - whole-disk searches (w2012), on every machine: find / fd / rg / grep -r / du / Get-ChildItem -Recurse / dir /s and the
 *     Grep and Glob tools over `/`, a drive, every user's folder or a home folder (checkWholeDiskSearch, checkSearchTool); the
 *     refusal names FF_SKILLS, where the ff-agents scripts a worker was hunting for are.
 *   - branch switches: while the sandbox's editor runs, no `git switch` / `git checkout <branch>` in the
 *     sandbox (Unity would stop on "The open scene(s) have been modified externally"); the worker's
 *     switch_branch tool does it safely. `git checkout -- <paths>` and `git restore` stay allowed.
 */
export function sandboxGuard(opts: {
  sandboxId: string;
  sandboxPath: string;
  protectedPaths: string[];
  /** URLs or paths that name the game repo, whose master/main takes no direct push and whose develop is retired. Empty: every repo counts. */
  gameRepos?: string[];
  remotes?: RemoteResolver;
  /** w3111: the branch checked out in a folder, for `git push origin HEAD` and a bare `git push`. Default: repoBranch. */
  branch?: (dir: string) => string | undefined;
  /** A PR's base, for a merge into the retired develop (w1166). Default: gh. */
  prBase?: PrBaseResolver;
  /** w3088: a raw merge of a game repo PR passes pr_evidence.py first, as ff-pr merge does. Default: gh and the script. */
  evidence?: EvidenceResolver;
  /** w3784: reads the CI jobs a `gh run rerun` would start again, so a job that failed in a step is not rerun. Default: gh api. */
  rerunJobs?: RerunReader;
  /** w4136: the portal's records of a runner's machine disconnecting at a job's end (portalDropReader over portal_logs). */
  machineDrops?: MachineDropReader;
  /** The environment of the worker's shell: `cd $TMPDIR/ffbox` and `git -C ~/x` are followed through it (w1132). Absent: variables are not followed. */
  env?: Record<string, string | undefined>;
  /** Tool name prefixes to refuse, e.g. "mcp__ffsb__" (the portal's own MCP, which would let an agent launch agents). */
  denyToolPrefixes?: string[];
  /** Whether the sandbox's Unity editor is up right now: raw branch switches are refused then (checkEditorSwitch). */
  editorRunning?: () => boolean;
  /** Public repos whose pushes must carry only public commit identities (checkShell's identity rule). */
  publicIdentity?: PublicIdentity;
  /** The machine's worker install folder (root.json's root): deleting outside it is refused (checkOutsideRootDelete). Absent: not checked. */
  workerRoot?: string;
  /**
   * w6050: refuse a shell write into /tmp, /var/tmp, /private/tmp, /var/folders or a Windows system temp folder outside the
   * worker's own folders (server/tmpWriteFence.ts checkSystemTempWrite). False or absent: not refused here (the PostToolUse
   * hook in server/sessions.ts still warns). Set from the tmpWriteFence config key, whose "warn" is the recovery switch.
   */
  tmpWriteEnforce?: boolean;
  /**
   * w5920: a worker that holds no ffu slot is refused a cargo build of ffu outside `<root>/ffu-sandboxes`, whatever its
   * target (server/ffuSlotBuildGuard.ts). False or absent: not refused (the PostToolUse note of w5885 still warns).
   * Set from the ffuSlotFence config key, whose "warn" is the recovery switch.
   */
  ffuSlotEnforce?: boolean;
  /** w7771: where Git Bash's /tmp is mounted (tmpWriteFence.ts bashTmp). Default: gitBashTmpSync (cygpath -w /tmp, Windows only). */
  gitBashTmp?: () => string | undefined;
  /**
   * w6266: on Windows, a Bash `rm -r` whose target folder holds a link (a junction Git Bash's rm deletes through) is logged
   * and the agent warned; the command still runs (server/junctionRmWarn.ts). Absent: the platform decides (on for win32).
   */
  junctionRmWarn?: boolean;
  /**
   * w8067: such a command is REFUSED, naming the `rd` command (config junctionRmFence "on"); false or absent (an older portal,
   * or "warn", the recovery switch) only warns. A walk that runs out of budget warns either way.
   */
  junctionRmEnforce?: boolean;
  /** w11653: whether a rescue branch's commits are on another pushed branch. Default: rescueKept. */
  rescueProof?: (dir: string, url: string, branch: string) => Promise<RescueProof>;
  /** w6815: reads the sha a remote branch points at for the delete's audit line. Default: branchSha (git ls-remote). */
  branchSha?: (url: string, branch: string, env?: Record<string, string | undefined>) => Promise<string | undefined>;
  /** w6815: reads which of some refs a remote has (a plain-name push delete must be a branch, not a tag). Default: lsRemoteRefs. */
  remoteRefs?: (url: string, refs: string[], env?: Record<string, string | undefined>) => Promise<Map<string, string> | undefined>;
  /** Where the guard's warn lines go. Default: console.log with a timestamp (the daemon's log). */
  log?: (line: string) => void;
  /**
   * w3670: the machine daemon's folder (a protected path) and its install root: the worker READS the daemon's diagnostic files
   * there (server/daemonReads.ts DAEMON_READ_ALLOW), every other read there and of the install's secrets folder is refused, and
   * writes stay refused. Absent: the folder is only a protected path.
   */
  daemonReads?: Pick<DaemonReads, 'dir' | 'root'>;
  /**
   * w11186: the deny rules of the Claude settings this worker runs with (server/ownTempDelete.ts denyRules), read at each
   * delete. A delete such a rule blocks runs when it is proven inside the worker's own temp folder, and is refused with a
   * reason otherwise. Absent: Claude Code's own bare refusal.
   */
  denyRules?: () => string[];
  /**
   * w2012: the machine's OS and the user's home for the whole-disk search fence (server/wholeDiskSearch.ts), checked on every
   * machine. Default: this process's (process.platform, os.homedir()); the skills folder named in its refusal is env's FF_SKILLS.
   */
  platform?: NodeJS.Platform;
  home?: string;
  /**
   * w936: a machine's main clone this worker's request explicitly asked for work in (server/mainCloneGuard.ts). Shell
   * commands naming it are then judged one by one against a short allowed list (quit its editor, back up, git fetch and
   * checkout, reopen Unity) instead of refused whole; Write and Edit there, and every other protected path, stay refused.
   */
  mainClone?: MainCloneGrant;
  /**
   * w8934: the repos this worker may not change, set when not every person it acts for is an owner of Final Factory
   * (server/githubAuthority.ts): checkShell refuses a push, a PR or repo write, an API write and ff-pr push/merge there.
   */
  ownerOnlyRepos?: string[];
  /**
   * w1750: while another worker's timed run holds this machine's bench lock, its "bench lock held by ..." line, else
   * undefined (machine/benchLock.ts foreignTimedHold). A player started by its slot path or an ffmpeg screen grab is
   * refused then (checkBenchBusyLaunch). Absent: not checked.
   */
  benchBusy?: () => string | undefined;
  /**
   * w1894: while a person plays the game on this machine, why new work waits (machine/personPlay.ts personHoldReason), else
   * undefined. A game player started by any route (its binary, player_slots.py launch) or an ffmpeg screen grab is refused
   * then (checkPersonPlayLaunch). Absent: not checked.
   */
  personBusy?: () => string | undefined;
  /**
   * w17: the privacy guards (server/privacyGuard.ts): no whole-desktop capture, camera, microphone or clipboard, no read of a
   * person's own files, another user's or another factory's folder, no ssh or remote desktop to another computer, no server
   * on every network interface. Absent: not checked (config privacyGuards off).
   */
  privacy?: Omit<PrivacyContext, 'cwd'>;
  /**
   * w7344: only the ops worker uses ssh (server/workerSsh.ts): ssh, scp, sftp, git over ssh and setting git's ssh program are
   * refused, with the route. Set from daemon.json workerSsh "refuse" (server/launch.ts). Absent or false: not checked.
   */
  workerSsh?: boolean;
  /**
   * w3740: while this worker's request is held off game players here after the machine dropped under its player or timed
   * leg, the hold (machine/benchLock.ts readCrashHold), else undefined. A game player started by any route is refused then
   * (checkCrashHoldLaunch). Absent: not checked.
   */
  crashHeld?: () => CrashHoldMark | undefined;
  /**
   * w9771: this machine's active work settings (noBuildWork, noLoadTests, noGpuWork; machine/benchLock.ts readWorkBars),
   * else undefined. On a noGpuWork machine, game players, FFU clients and screen captures are refused; on a noLoadTests
   * machine, uncapped/frame-rate/timing/load/bench runs are refused (server/workBarsGuard.ts). w11617: under its no-players hold
   * (noPlayers), game players and FFU clients are refused. Absent: not checked.
   */
  workBars?: () => ShellBars | undefined;
  /**
   * w9771: this worker session's recent refused exclusive bench-lock attempt on this machine (machine/benchLock.ts
   * readBenchRefusal), else undefined. Once refused, game/FFU/uncapped/load runs cannot run unticketed here. Absent: not checked.
   */
  benchRefusal?: () => BenchRefusalMark | undefined;
  /**
   * w1829: while another worker's timed run keeps this sandbox's editor closed, the refusal for a Unity MCP call into it
   * (machine/benchTurn.ts closedRefusalFor), else undefined. Absent: not checked.
   */
  benchClosed?: () => string | undefined;
  /**
   * w1923: the exclusive bench ticket this worker's session holds on this machine (machine/benchLock.ts ownTimedHold), else
   * undefined. A timing measurement without one is refused (server/timingGuard.ts checkTiming). Absent: not checked.
   */
  timingHold?: () => string | undefined;
  /**
   * w1969: this machine's timed_place mark and the session's verdict (machine/benchLock.ts readTimedAsk). On a big computer
   * a command that takes an exclusive timing ticket is refused until the worker asked where the leg runs and heard "here"
   * (server/timedAsk.ts checkTimedAsk). Absent: not checked.
   */
  timedAsk?: () => TimedAskState | undefined;
  /** w1923: who the timing log names (the worker's session, this machine). */
  session?: string;
  host?: string;
}): HookCallback {
  // Drive-letter paths are normalised textually so the guard behaves the same on any host OS.
  const norm = (p: string) => (/^[a-zA-Z]:[\\/]/.test(p) ? p : path.resolve(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const own = norm(opts.sandboxPath);
  const protectedPaths = opts.protectedPaths.map(norm).filter((p) => !own.startsWith(p + '/') && own !== p);
  const home = norm(os.homedir());
  // Every way a shell command might spell a protected path.
  const spellings = protectedPaths.flatMap((p) => pathSpellings(p, home));
  // w936: the granted main clone's spellings, matched as whole paths (`/repo` is not `/repo-live`).
  const cloneGrant = opts.mainClone && !own.startsWith(normPath(opts.mainClone.path) + '/') ? opts.mainClone : undefined;
  const cloneSpellings = cloneGrant ? pathSpellings(normPath(cloneGrant.path), home) : [];
  const cloneNames = cloneGrant ? spellingsRegex(cloneSpellings) : undefined;
  const unityPrefix = `${opts.sandboxId.toLowerCase()}@`;
  // w5799: the second editor of a peer run, on a ParrelSync clone of the sandbox (`<sandbox>_clone_<n>`), is the sandbox's too.
  const clonePrefix = `${opts.sandboxId.toLowerCase()}_clone_`;
  const isUnityClone = (t: string) => t.startsWith(clonePrefix) && /^\d+@/.test(t.slice(clonePrefix.length));
  // w1505: the session's save copies are named after its own temp folder (`ffa-<session>`, TMPDIR of its shell).
  const tmpName = path.basename((opts.env?.TMPDIR ?? '').replace(/\\/g, '/').replace(/\/+$/, ''));
  const saveTag = /^ffa-./i.test(tmpName) ? tmpName : undefined;
  let pinned = false;
  const daemon = opts.daemonReads ? { ...opts.daemonReads, ...(opts.home ? { home: opts.home } : {}), ...(opts.platform ? { platform: opts.platform } : {}) } : undefined;

  const deny = (reason: string) => {
    // w11653: one line per refusal of these kinds, so they can be counted from the log. Never the command: it may hold a secret.
    const kind = refusalKind(reason);
    if (kind) log(`w11653 guard refusal [${kind}] session ${opts.session ?? '-'}`);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } };
  };
  const timing = (tool: string, args: Record<string, unknown>, cwd: string) =>
    opts.timingHold
      ? checkTiming(tool, args, { project: opts.sandboxPath, cwd, env: opts.env, root: opts.workerRoot, session: opts.session, sandbox: opts.sandboxId, host: opts.host, ownHold: opts.timingHold })
      : undefined;

  const junctionWarn = opts.junctionRmWarn ?? (opts.platform ?? process.platform) === 'win32';
  const log = opts.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  // w6266: the warning rides on a command every other check let through, never on a refusal of theirs; w8067: with
  // junctionRmEnforce it refuses a command whose rm -r target holds a link.
  // w6815: the remote branch deletes each allowed shell command makes, keyed by the tool use, for the audit line.
  const pendingDeletes = new Map<string, BranchDelete[]>();
  // w11186: last, on a command every other check let through as it was typed; a warning of theirs stays on it.
  const ownTemp = (input: Parameters<HookCallback>[0], r: Awaited<ReturnType<HookCallback>>): Awaited<ReturnType<HookCallback>> => {
    if (!opts.denyRules || input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return r;
    const said = (r as { hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string } }).hookSpecificOutput;
    const args = (input.tool_input ?? {}) as Record<string, unknown>;
    const command = String(args.command ?? '');
    if (said?.permissionDecision || !/\brm\b/.test(command)) return r;
    const judged = ownTempDelete(command, { env: opts.env ?? {}, rules: opts.denyRules(), platform: opts.platform });
    if (judged.kind === 'none') return r;
    if (judged.kind === 'refuse') return deny(judged.reason);
    log(`w11186 own temp delete let past the owner's rule: session=${opts.session ?? opts.env?.FF_SESSION_ID ?? 'unknown'} sandbox=${opts.sandboxId}`);
    return { ...r, hookSpecificOutput: { hookEventName: 'PreToolUse' as const, ...(said?.additionalContext ? { additionalContext: said.additionalContext } : {}), updatedInput: { ...args, command: judged.command } } };
  };
  const audit: HookCallback = async (input, toolUseID, o) => {
    const key = toolUseID ?? (input as { tool_use_id?: string }).tool_use_id ?? '';
    try {
      const r = ownTemp(input, await warned(input, toolUseID, o));
      const deletes = pendingDeletes.get(key);
      if (deletes?.length && !(r as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision) {
        await logBranchDeletes(deletes, input.cwd || opts.sandboxPath);
      }
      return r;
    } finally {
      pendingDeletes.delete(key);
    }
  };
  /** One line per delete: who (session, sandbox), repo, branch and the sha it pointed at, read before the delete runs. */
  const logBranchDeletes = async (deletes: BranchDelete[], cwd: string) => {
    const who = `session=${opts.session ?? opts.env?.FF_SESSION_ID ?? 'unknown'} sandbox=${opts.sandboxId}`;
    // Read in parallel (each read is capped at 10 s), logged in the command's order.
    const lines = await Promise.all(deletes.map(async (d) => {
      try {
        let url: string | undefined;
        if (d.repo) url = /^[\w.-]+\/[\w.-]+$/.test(d.repo) ? `https://github.com/${d.repo}.git` : d.repo;
        else {
          const remotes = await (opts.remotes ?? gitRemotes)(d.dir ?? cwd);
          const name = d.route === 'git push' ? (d.remote ?? 'origin') : 'origin';
          url = remotes?.get(name) ?? (/[:/]/.test(name) ? name : undefined);
        }
        let sha = d.sha ?? (url ? await (opts.branchSha ?? branchSha)(url, d.branch, opts.env) : undefined);
        // No answer from the remote: the clone's tracking ref, which a push of the branch left (it may be older than the remote).
        if (!sha && d.route === 'git push') {
          const tracked = (await trustedGitOut(['-C', d.dir ?? cwd, 'rev-parse', '--verify', '-q', `refs/remotes/${d.remote ?? 'origin'}/${d.branch}`], 5000))?.trim();
          if (tracked && /^[0-9a-f]{40}$/.test(tracked)) sha = `${tracked} (tracking ref)`;
        }
        return `w6815 remote branch delete allowed: ${who} route=${d.route} repo=${url ? repoKey(url) : 'unknown'} branch=${d.branch} sha=${sha ?? 'unknown'}`;
      } catch (e) {
        return `w6815 remote branch delete allowed: ${who} route=${d.route} branch=${d.branch} sha=unknown (audit read failed: ${(e as Error).message})`;
      }
    }));
    for (const l of lines) log(l);
  };
  const deletesFor = (toolUseID: string | undefined) => {
    const list: BranchDelete[] = [];
    pendingDeletes.set(toolUseID ?? '', list);
    return list;
  };
  const warned: HookCallback = async (input, toolUseID, o) => {
    const r = await check(input, toolUseID, o);
    if (!junctionWarn || input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash' || Object.keys(r).length) return r;
    const args = (input.tool_input ?? {}) as Record<string, unknown>;
    const scan = junctionRmScan(String(args.command ?? ''), { cwd: input.cwd || opts.sandboxPath, env: opts.env });
    const refuse = !!opts.junctionRmEnforce && scan.found.length > 0;
    const line = junctionRmLogLine(opts.session ?? opts.env?.FF_SESSION_ID, scan, refuse);
    if (line) log(line);
    // w8067: refused with the rd route when the fence is on; else warned. An unfinished walk only adds a note.
    if (refuse) return deny(junctionRmRefusal(scan.found));
    const note = scan.found.length ? junctionRmMessage(scan.found) : scan.unfinished.length ? junctionRmUnfinishedNote(scan.unfinished) : undefined;
    return note ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, additionalContext: note } } : r;
  };

  // w11676: agy names every shell call Bash, and on Windows its shell is PowerShell; agyQuery says so beside the tool's name.
  const shellOf = (input: { tool_name?: string; shell?: unknown }): 'Bash' | 'PowerShell' => (input.tool_name === 'PowerShell' || input.shell === 'PowerShell' ? 'PowerShell' : 'Bash');

  const check: HookCallback = async (input, toolUseID) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const tool = input.tool_name;
    const args = (input.tool_input ?? {}) as Record<string, unknown>;

    const banned = opts.denyToolPrefixes?.find((p) => tool.toLowerCase().startsWith(p.toLowerCase()));
    if (banned) return deny(`${tool} is not available to this agent (${banned}* is the portal's own control channel).`);

    const disk = (cwd: string): WholeDiskContext => ({ win: (opts.platform ?? process.platform) === 'win32', home: opts.home ?? os.homedir(), cwd, allow: [opts.workerRoot, opts.sandboxPath, opts.env?.TMPDIR, opts.env?.TEMP].filter((x): x is string => !!x), ...(opts.env?.FF_SKILLS ? { skills: opts.env.FF_SKILLS } : {}) });
    const wholeDisk = checkSearchTool(tool, args, disk(input.cwd || opts.sandboxPath));
    if (wholeDisk) return deny(wholeDisk);
    if (daemon) {
      const closedRead = daemonToolProblem(readTargets(tool, args), { ...daemon, cwd: input.cwd || opts.sandboxPath });
      if (closedRead) return deny(closedRead);
    }
    if (opts.privacy) {
      const personal = checkPrivacyRead(tool, args, { ...opts.privacy, cwd: input.cwd || opts.sandboxPath });
      if (personal) return deny(personal);
    }

    // w7344 (review of w7363): the Monitor tool's command runs in a shell too, so a worker's ssh is judged there as well.
    if (tool === 'Monitor' && opts.workerSsh) {
      const sshMonitor = checkWorkerSsh(withoutTextArgs(String(args.command ?? '')), 0, String(args.command ?? ''));
      if (sshMonitor) return deny(sshMonitor);
    }
    // w8934 (second review): a worker refused FF Factory's own repository has the Monitor tool's command judged as a shell
    // command too, since it runs in one.
    // w8934: nor write git's or gh's config or hooks with the file tools (where a push goes, what a command runs).
    if (opts.ownerOnlyRepos?.length && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
      const target = String(args.file_path ?? args.notebook_path ?? '').replace(/\\/g, '/');
      if (OWNER_ONLY_FILES.test(target)) return deny(`Writing ${target} is refused for this worker (w8934): git's and gh's config and hooks decide where a push goes and what a command runs, and only a worker every one of whose people is an owner of Final Factory may change FF Factory's own repository. Use git and gh's own commands.`);
    }
    if (tool === 'Monitor' && opts.ownerOnlyRepos?.length) {
      const cmd = String(args.command ?? '');
      const monitorReason = await checkShellAsync(cmd, { deletes: deletesFor(toolUseID ?? input.tool_use_id), remoteRefs: (url, refs) => (opts.remoteRefs ?? lsRemoteRefs)(url, refs, opts.env), cwd: input.cwd || opts.sandboxPath, gameRepos: opts.gameRepos ?? [], ...(opts.remotes ? { remotes: opts.remotes } : remoteLookup()), branch: opts.branch ?? ((d) => (fs.existsSync(d) ? repoBranch(d) : undefined)), prBase: opts.prBase ?? ghPrBase, evidence: opts.evidence ?? ghEvidence, publicIdentity: opts.publicIdentity, env: opts.env, ownerOnly: opts.ownerOnlyRepos, ...sessionFfuSlots(opts.workerRoot, opts.session), noRepo: inNoRepository, session: opts.session, rescueProof: opts.rescueProof ?? ((dir, url, branch) => rescueKept(dir, url, branch, opts.env)) });
      if (monitorReason) return deny(monitorReason);
    }
    // w10789: every tool that runs a shell command meets the machine's work bars, whichever provider's it is (the Monitor
    // tool, Codex's shell). Bash and PowerShell meet them below, after the other shell rules.
    const otherShell = tool === 'Bash' || tool === 'PowerShell' ? undefined : shellCommandOf(tool, args);
    if (otherShell && (opts.workBars || opts.benchRefusal)) {
      const barred = checkWorkBarsLaunch(otherShell, { cwd: input.cwd || opts.sandboxPath, env: opts.env, workBars: opts.workBars, benchRefusal: opts.benchRefusal, ownHold: opts.timingHold });
      if (barred) return deny(barred);
    }
    if (tool === 'Bash' || tool === 'PowerShell') {
      const cmd = String(args.command ?? '');
      // w3784: no rerun of a CI job that failed in a step (a flaky test gets its cause fixed; server/rerunGuard.ts). Read
      // first: it may ask the portal whether the runner's machine went down (w4136), which is async.
      const flakyRerun = await checkFlakyRerun(cmd, { cwd: input.cwd || opts.sandboxPath, env: opts.env, reader: opts.rerunJobs, drops: opts.machineDrops });
      const reason =
        (await checkShellAsync(cmd, { deletes: deletesFor(toolUseID ?? input.tool_use_id), remoteRefs: (url, refs) => (opts.remoteRefs ?? lsRemoteRefs)(url, refs, opts.env), cwd: input.cwd || opts.sandboxPath, gameRepos: opts.gameRepos ?? [], ...(opts.remotes ? { remotes: opts.remotes } : remoteLookup()), branch: opts.branch ?? ((d) => (fs.existsSync(d) ? repoBranch(d) : undefined)), prBase: opts.prBase ?? ghPrBase, evidence: opts.evidence ?? ghEvidence, publicIdentity: opts.publicIdentity, env: opts.env, ...(opts.ownerOnlyRepos?.length ? { ownerOnly: opts.ownerOnlyRepos, ...sessionFfuSlots(opts.workerRoot, opts.session), noRepo: inNoRepository } : {}), session: opts.session, rescueProof: opts.rescueProof ?? ((dir, url, branch) => rescueKept(dir, url, branch, opts.env)), shell: shellOf(input) })) ??
        (opts.privacy ? checkPrivacyShell(withoutTextArgs(cmd), { ...opts.privacy, cwd: input.cwd || opts.sandboxPath }) : undefined) ??
        (opts.workerSsh ? checkWorkerSsh(withoutTextArgs(cmd), 0, cmd) : undefined) ??
        (opts.editorRunning?.() ? checkEditorSwitch(cmd, input.cwd || opts.sandboxPath, opts.sandboxPath, opts.env) : undefined) ??
        checkReleaseBranchCommit(cmd, input.cwd || opts.sandboxPath, opts.sandboxPath, repoBranch, opts.env) ??
        checkPlayerLaunch(cmd, opts.sandboxId) ??
        checkScriptPlayerLaunch(cmd, input.cwd || opts.sandboxPath, opts.env) ??
        // w2015: no CI check read the vault token cannot make, no wait that only sleeps (server/waitGuard.ts).
        checkChecksRead(cmd) ??
        flakyRerun ??
        checkTimedSleep(cmd, { timeoutMs: typeof args.timeout === 'number' ? args.timeout : undefined, background: args.run_in_background === true }) ??
        (opts.benchBusy ? checkBenchBusyLaunch(cmd, opts.benchBusy) : undefined) ??
        (opts.personBusy ? checkPersonPlayLaunch(cmd, opts.personBusy) : undefined) ??
        (opts.crashHeld ? checkCrashHoldLaunch(cmd, opts.crashHeld) : undefined) ??
        // w9771: enforce noGpuWork, noLoadTests, and refused exclusive bench-lock guards on direct commands and invoked scripts.
        (opts.workBars || opts.benchRefusal ? checkWorkBarsLaunch(cmd, { cwd: input.cwd || opts.sandboxPath, env: opts.env, workBars: opts.workBars, benchRefusal: opts.benchRefusal, ownHold: opts.timingHold }) : undefined) ??
        checkRawUnityBatch(cmd, cloneSpellings) ??
        // w3703: no full clone of the game repo (its LFS files and Library copies filled V: and F:); players build in the sandbox.
        checkGameRepoClone(cmd, { cwd: input.cwd || opts.sandboxPath, env: opts.env, gameRepos: opts.gameRepos ?? [], sandboxPath: opts.sandboxPath }) ??
        // w4258: a worker holding an ffu slot builds in its warm target, not a private one in $TMPDIR (server/ffuTargetGuard.ts).
        checkPrivateFfuTarget(withoutTextArgs(cmd), { env: opts.env, root: opts.workerRoot, session: opts.session }) ??
        // w5920: and a worker holding none waits for one instead of building ffu elsewhere (server/ffuSlotBuildGuard.ts).
        (opts.ffuSlotEnforce ? checkFfuBuildOutsideSlot(withoutTextArgs(cmd), input.cwd || opts.sandboxPath, { env: opts.env, root: opts.workerRoot, session: opts.session }) : undefined) ??
        // w9993: and a session that does not hold an ffu slot runs no git write there: a checkout rewrote the holder's files and index
        // before the slot's reference-transaction hook refused its HEAD move (server/ffuSlotGitGuard.ts).
        (opts.ffuSlotEnforce ? checkFfuSlotGitWrite(withoutTextArgs(cmd), input.cwd || opts.sandboxPath, { env: opts.env, root: opts.workerRoot, session: opts.session }) : undefined) ??
        timing(tool, args, input.cwd || opts.sandboxPath) ??
        (opts.timedAsk ? checkTimedAsk(cmd, opts.timedAsk()) : undefined) ??
        // w3731: no bench ticket under nohup, setsid, disown or & (server/benchDetachGuard.ts): run_in_background instead.
        checkDetachedBench(cmd) ??
        // w11317: no DETACHED_PROCESS (0x8) without CREATE_NO_WINDOW (0x08000000) on Windows (leaks OpenConsole.exe -Embedding).
        checkWinDetachedConsole(cmd) ??
        checkWholeDiskSearch(cmd, disk(input.cwd || opts.sandboxPath)) ??
        (opts.workerRoot ? checkOutsideRootDelete(cmd, { root: opts.workerRoot, cwd: input.cwd || opts.sandboxPath, allow: [opts.sandboxPath], saveTag }) : undefined) ??
        (shellOf(input) === 'PowerShell' && opts.workerRoot ? checkGitBashPathInPowerShell(cmd, opts.workerRoot) : undefined) ??
        (opts.workerRoot ? checkOffDriveScan(cmd, { root: opts.workerRoot, cwd: input.cwd || opts.sandboxPath, allow: [opts.sandboxPath, ...(daemon ? [daemon.dir] : [])] }) : undefined);
      if (reason) return deny(reason);
      if (opts.tmpWriteEnforce) {
        // w6050 (w6008, lothsahn: "under no circumstances should workers write outside of ffw"). A parse that throws lets the
        // command run: a bug in the fence must not lock a worker out of its shell.
        let tmp: string | undefined;
        try {
          tmp = checkSystemTempWrite(cmd, { root: opts.workerRoot, temp: opts.env?.TMPDIR, sandbox: opts.sandboxPath, cwd: input.cwd || opts.sandboxPath, home: opts.home, env: opts.env, shell: shellOf(input), bashTmp: opts.gitBashTmp ?? (() => gitBashTmpSync(opts.env ?? process.env)) });
        } catch {
          tmp = undefined;
        }
        if (tmp) return deny(tmp);
      }
      // w11505: under ownTemp "on", no write into another folder of the workers' temp root. The OS fences refuse it too; this
      // answers first, with the right folder named. A bug in it lets the command run, as above.
      if (opts.env?.[OWN_TEMP_VAR] === 'on') {
        let other: string | undefined;
        try {
          other = checkOtherTempWrite(cmd, { root: opts.workerRoot, temp: opts.env.TMPDIR, sandbox: opts.sandboxPath, cwd: input.cwd || opts.sandboxPath, home: opts.home, env: opts.env, shell: shellOf(input), bashTmp: opts.gitBashTmp ?? (() => gitBashTmpSync(opts.env ?? process.env)) });
        } catch {
          other = undefined;
        }
        if (other) return deny(other);
      }
      let flat = flatten(cmd);
      if (cloneGrant && cloneNames) {
        // The granted clone: each command naming it must be an allowed form. What is left, with the clone's own name taken
        // out, is still checked against every protected path (a path that merely starts with the clone's is not the clone).
        cloneNames.lastIndex = 0;
        if (cloneNames.test(flat)) {
          const why = checkMainCloneShell(cmd, { ...cloneGrant, sandbox: opts.sandboxPath }, cloneSpellings);
          if (why) return deny(why);
          cloneNames.lastIndex = 0;
          flat = flat.replace(cloneNames, ' ');
        }
        cloneNames.lastIndex = 0;
      }
      // w3670: a plain read of the daemon's diagnostic files passes; anything else naming its folder is refused here or below.
      if (daemon) {
        const d = daemonShell(cmd, { ...daemon, cwd: input.cwd || opts.sandboxPath });
        if (d.why) return deny(d.why);
        if (d.named) flat = d.strip(flat);
      }
      for (const s of spellings) {
        if (flat.includes(s)) return deny(`${s} is a protected path (the live co-op checkout or this server). Work only inside ${opts.sandboxPath}.`);
      }
    }

    if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
      const target = String(args.file_path ?? args.notebook_path ?? '');
      if (target) {
        const t = norm(target);
        for (const p of protectedPaths) {
          if (t === p || t.startsWith(p + '/')) return deny(`${target} is inside protected path ${p}.`);
        }
        // w8597 (sixth review): a holder the daemon freed while others waited is not told until its next take; an edit it makes in
        // that checkout, now another worker's or released, is refused like a git write there
        // seventh review: only with the slot fence on (ffuSlotFence "on"), as for cargo, so "warn" stays the escape
        if (opts.session && opts.ffuSlotEnforce) {
          const other = slotWriteRefusal(path.dirname(target), opts.session, tool);
          if (other && !/\bon branch \S+ in ffu slot\b/.test(other)) return deny(other);
        }
        // w11505: an edit or a write in another folder of the workers' temp root.
        if (opts.env?.[OWN_TEMP_VAR] === 'on' && inOtherTemp(target, { temp: opts.env.TMPDIR, sandbox: opts.sandboxPath })) return deny(otherTempMessage([target], opts.env.TMPDIR, 'refuse'));
        // w3257: no new file outside the sandbox and the worker's own temp folder (a probe at a guessed path stays behind).
        if (tool === 'Write' && opts.workerRoot && opts.env?.TMPDIR) {
          const root = opts.workerRoot;
          const heldFfuSlot = () => {
            if (!opts.session) return undefined;
            return heldSlots(readSlotState(root), opts.session).map((s) => slotDir(root, s.id));
          };
          const stray = checkStrayWrite(target, { sandbox: opts.sandboxPath, temp: opts.env.TMPDIR, home: opts.home ?? os.homedir(), heldFfuSlot });
          if (stray) return deny(stray);
        }
      }
    }

    if (tool.toLowerCase().startsWith('mcp__unitymcp__')) {
      const closed = opts.benchClosed?.();
      if (closed) return deny(closed);
      const explain =
        `This sandbox's Unity editor is the instance named "${opts.sandboxId}@<hash>" (project path ${opts.sandboxPath}). ` +
        `Other editors on this machine belong to other sandboxes or to the live co-op game — never target them. ` +
        `Read mcpforunity://instances, then call set_active_instance with the full "Name@hash" whose name starts with "${opts.sandboxId}@" ` +
        `(a peer run's second editor, on the ParrelSync clone ${opts.sandboxId}_clone_<n>: "${opts.sandboxId}_clone_<n>@").`;
      const isPin = tool.endsWith('__set_active_instance');
      const target = isPin ? args.instance : args.unity_instance;
      if (typeof target === 'string' && target) {
        // Name@hash only: a bare hash prefix or port number cannot be checked against the sandbox.
        if (!target.toLowerCase().startsWith(unityPrefix) && !isUnityClone(target.toLowerCase())) return deny(explain);
        if (isPin) pinned = true;
      } else if (!pinned) {
        // Unpinned, the bridge routes to whichever editor happens to be the only one connected —
        // possibly the co-op game's. Refuse until this session has pinned its own editor.
        return deny(`Pin your editor first. ${explain}`);
      }
      const timed = timing(tool, args, input.cwd || opts.sandboxPath);
      if (timed) return deny(timed);
    }
    return {};
  };
  return audit;
}

const PROTECTED_BRANCH = /^(?:refs\/heads\/)?(?:master|main)$/i;
/** w1137: the game repo's develop branch is retired; master is the one trunk. */
const RETIRED_BRANCH = /^(?:refs\/heads\/)?develop$/i;
const DEVELOP_RETIRED = 'develop is retired (w1137, 2026-10-12): master is the one trunk; push your own branch and open a PR into master (`gh pr create --base master`), then merge it when CI is green (the required `Test in editmode` check; the whole suite runs after the merge).';
/**
 * w3111: repos besides the game repo whose master/main takes changes only through a pull request, whatever clone pushes:
 * the ff-agents plugin (a worker's $TMPDIR clone pushed ec77f376 and 46605709 straight to its master during w3099) and FF
 * Factory itself. Final-Factory/ffbox is not here: its master is pushed straight by design (docs/ffbox.md).
 */
export const PR_ONLY_REPOS = ['github.com/final-factory/final-factory-agents', 'github.com/final-factory/ff-factory'];
const prOnlyFix = (key: string) =>
  `${key}'s default branch takes changes only through a pull request (w3111), from any clone, a $TMPDIR one too: push your work under its own branch name (\`git push origin HEAD:refs/heads/<branch>\`), open a PR (\`gh pr create --head <branch>\`), and merge it when its checks are green.`;
const MASTER_BY_PR = 'master takes changes only through a pull request: push your own branch, open a PR into master (`gh pr create --base master`), and merge it when CI is green (the game repo\'s required `Test in editmode` check; the whole suite runs after the merge).';

/** A built Final Factory player (or server) binary: finalfactory.exe, a finalfactory .app bundle or the binary inside one, a Linux build's finalfactory.x86_64. */
const PLAYER_BINARY = /(?:^|[\\/])finalfactory(?:\.exe|\.x86_64|\.app(?:[\\/]contents[\\/]macos[\\/]finalfactory)?)$/i;
/**
 * A player slot (scripts/nightly/player_slots.py): <slot root>/slotK/player/finalfactory.exe or .app on a lab machine's
 * pool, <slot root>/slotK-P/player/... on a worker root install, where sandbox slotK owns slotK-0 and slotK-1 (w576).
 * The nightly lab's slotnightly-0 and -1 are gone (w1099: the nightly run plays from its sandbox's pair).
 */
const SLOT_PLAYER = /[\\/]slot(\d+)(?:-([01]))?[\\/]player[\\/]finalfactory(?:\.exe|\.x86_64|\.app)?(?:[\\/]|$)/i;
/** Words that start the next word as a program: a call operator, a launcher, or an environment prefix. */
const LAUNCHERS = new Set(['&', '.', 'exec', 'nohup', 'time', 'env', 'start', 'start-process', 'saps', 'open', 'invoke-item', 'ii', 'cmd', 'cmd.exe', '/c', '/k', '//c', '//k', 'nice', 'setsid', 'stdbuf']);
/** w4169: Git Bash runs finalfactory.exe as `<dir>/finalfactory`, with no extension. */
const PLAYER_NO_EXT = /[\\/]finalfactory$/i;
/** w4169: `timeout` options that take their value as the next word (`timeout -s TERM 600 <player>`). */
const TIMEOUT_VALUE_FLAG = /^(?:-s|-k|--signal|--kill-after)$/;
/** A shell variable as a whole word: $P, ${P}, PowerShell's $env:P. */
const VAR_WORD = /^\$(?:env:)?\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;
/** A segment that only sets a variable: P=x, export P=x, PowerShell $P = "x". */
const ASSIGNMENT = /^(?:export\s+)?\$?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|\S+)$/;
/** Code an interpreter runs from the command line itself: python -c, node -e, a heredoc, powershell -Command. */
const INLINE_CODE = /\b(?:python[0-9.]*|py|node)(?:\.exe)?\s+(?:-\S+\s+)*-[ce]\b|\b(?:python[0-9.]*|py|node|bash|sh|pwsh|powershell)(?:\.exe)?\b[^\n]*<<-?\s*['"]?\w+|\b(?:pwsh|powershell)(?:\.exe)?\b[^\n]*\s-(?:Command|EncodedCommand)\b/i;
/** A call in such code that starts a program. */
const INLINE_START = /Popen|subprocess|os\.(?:system|startfile|spawn|exec)|Start-Process|child_process|execFile|spawn\(/i;

/**
 * w7175 (lothsahn, lothdesktop/slot1, 2026-11-30): on a branch cut from an old master, scripts/nightly/player_slots.py
 * predates the players broker (w6699) and ignores FF_PLAYER_BROKER=1, so a fenced (Low integrity) worker's `launch`
 * fails with "the slot pool failed: PermissionError(13, ...)" and nothing said why (w7162, w6875, w6535, w6645, w6690).
 * Both player refusals below carry the route that worked, and the '[CrashReport]' trap a wait loop fell into.
 */
export const OLD_BRANCH_SLOTS_NOTE =
  " On a branch cut before the players broker (w6699), its player_slots.py ignores FF_PLAYER_BROKER and a fenced worker's " +
  '`launch` fails with "the slot pool failed: PermissionError(13, ...)": run origin/master\'s copy from your temp folder instead ' +
  '(`mkdir -p $TMPDIR/ps/nightly $TMPDIR/ps/bench; git show origin/master:scripts/nightly/player_slots.py > $TMPDIR/ps/nightly/player_slots.py; ' +
  'git show origin/master:scripts/bench/daemon_rpc.py > $TMPDIR/ps/bench/daemon_rpc.py`, that layout because it imports ../bench/daemon_rpc, then ' +
  '`python $TMPDIR/ps/nightly/player_slots.py launch --detach --sha <label> <build folder> -- <args>`). A wait loop that greps ' +
  "player.log for 'Crash' also matches the normal '[CrashReport]' line every player writes at startup: match the crash itself, not that word.";

const playerRefusal = (w: string) =>
  `Refused: ${w} would start a built player outside a player slot. Players run only from the fixed slot paths ` +
  '(<slot root>/slotK/player/), which Windows Firewall allows once per machine; any other path raises the firewall ' +
  'prompt and stalls the run. Start it with `python scripts/nightly/player_slots.py launch <exe or build folder> -- <args>` ' +
  '(`--detach` returns at once), `"${FF_LAUNCH[@]}" <exe> -- <args>` in bash after sourcing scripts/nightly/player_launch.sh, ' +
  'or slot_path() in Python.' +
  OLD_BRANCH_SLOTS_NOTE;

/**
 * w513 (lothsahn): a built player runs only from a player slot, never from a build, sandbox, branch, session or temp
 * folder: Windows Firewall keys its rules on the exe's path, so every new path prompts and stalls an unattended run,
 * and BEAST had collected rules for 163 such paths (docs/worker-root.md 2.5). A shell command that starts
 * finalfactory.exe (or a finalfactory .app) by a path outside a slot is refused, with the slot launcher to use
 * instead. Only the program position of a simple command counts (after a call operator, `start`, `Start-Process`,
 * `open`, `nohup`, `env` and VAR=value prefixes): copying, listing or hashing a build is fine. Exported for tests.
 *
 * w4169 (lothsahn, LothDesktop, 2026-11-14): LothDesktop's firewall log shows the prompts of 2026-11-13 came from two
 * players run from a worker's $TMPDIR/builds/<sha>-win/player/ while this guard was live, so the launch took a shape it
 * did not see. The program position now also sees through `timeout [-s SIG] [-k T] <n>` (the wrapper the harness tells
 * workers to put around every player), a `(` subshell or `{` group, Git Bash's `cmd //c`, `<dir>/finalfactory` with no
 * extension, a variable set earlier in the same command (`P=<player>; "$P"`), and inline code (`python -c`, a heredoc,
 * `powershell -Command`) that starts a player path outside a slot.
 */
/**
 * w4286: a backslash at a line's end continues the command on the next line, so `ffnightly.py run ... \` newline
 * `--player "$TMPDIR/.../finalfactory.app" \` is one command whose program is python, not the player. Split on raw
 * newlines, the continuation line read as a command of its own whose first non-flag word, the player, was its program
 * (w4214's host leg was refused writing such a run.sh). Joined first, a player that really is the program after a
 * continuation (`timeout 600 \` newline `<player>`) is still refused.
 */
const joinContinuations = (cmd: string) => cmd.replace(/\\\r?\n/g, ' ');

/**
 * w4290: a command's simple commands, split on &&, ||, ;, |, & and newlines outside single and double quotes. Split
 * without regard to quotes, a read-only `grep -n 'x\|<player name>" \\' notes.md` gave the text after the quoted `|` as
 * a command whose program was the player, and was refused (m5/slot2, w4286). A newline always splits (after
 * continuations are joined), so a heredoc's text stays line by line; a line that ends inside an unbalanced quote (an
 * apostrophe in `echo don't; ./finalfactory`) is split as before, quotes ignored, so it hides no launch.
 */
const RAW_SEPARATORS = /&&|\|\||[;|]|&(?=\s|$)/;
export function splitCommands(cmd: string, pipeMark = ''): string[] {
  const out: string[] = [];
  for (const line of joinContinuations(cmd).split('\n')) {
    const segs: string[] = [];
    let cur = '';
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        // Inside double quotes a backslash escapes the next character (\" does not close them); single quotes have no escapes.
        if (c === '\\' && quote === '"' && i + 1 < line.length) {
          cur += c + line[++i];
          continue;
        }
        if (c === quote) quote = '';
        cur += c;
        continue;
      }
      if (c === '\\' && i + 1 < line.length) {
        cur += c + line[++i];
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        cur += c;
        continue;
      }
      const two = line.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        segs.push(cur);
        cur = '';
        i++;
        continue;
      }
      if (c === ';' || c === '|' || (c === '&' && (i + 1 === line.length || /\s/.test(line[i + 1])))) {
        segs.push(cur);
        cur = c === '|' ? pipeMark : '';
        continue;
      }
      cur += c;
    }
    segs.push(cur);
    out.push(...(quote ? line.split(RAW_SEPARATORS) : segs));
  }
  return out;
}

export function checkPlayerLaunch(cmd: string, sandbox?: string): string | undefined {
  const own = /^slot(\d+)$/i.exec(sandbox ?? '')?.[1];
  const vars = new Map<string, string>();
  let cdDir: string | undefined;
  for (const seg of splitCommands(cmd)) {
    const assign = ASSIGNMENT.exec(seg.trim().replace(/^[({]\s*/, ''));
    if (assign) {
      vars.set(assign[1].toLowerCase(), assign[2].replace(/^["']|["']$/g, ''));
      continue;
    }
    const words = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    let timeout = false;
    for (let i = 0; i < words.length; i++) {
      let w = words[i].replace(/^[({]+/, '').replace(/[)}]+$/, '').replace(/^["']|["']$/g, '');
      const v = VAR_WORD.exec(w);
      if (v && vars.has(v[1].toLowerCase())) w = vars.get(v[1].toLowerCase())!;
      const lower = w.toLowerCase();
      if (lower === 'timeout' || lower === 'timeout.exe') {
        timeout = true;
        continue;
      }
      if (timeout) {
        if (TIMEOUT_VALUE_FLAG.test(w)) {
          i++;
          continue;
        }
        if (/^-/.test(w)) continue;
        timeout = false;
        if (/^\d+(?:\.\d+)?[smhd]?$/i.test(w)) continue;
      }
      if (LAUNCHERS.has(lower) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^-/.test(w) || w === '""' || w === '') continue;
      // `cd <dir>` earlier in the command: a later ./finalfactory runs from <dir>.
      if (/^(?:cd|pushd|set-location|sl)$/.test(lower)) {
        const to = words[i + 1]?.replace(/[)}]+$/, '').replace(/^["']|["']$/g, '');
        if (to && !/^-/.test(to)) cdDir = to.replace(/[\\/]+$/, '');
        break;
      }
      if (cdDir && /^\.[\\/]/.test(w)) w = `${cdDir}/${w.slice(2)}`;
      // The program word: a player outside a slot is refused; anything else ends this simple command.
      const bare = w.replace(/[\\/]+$/, '');
      const isPlayer = PLAYER_BINARY.test(bare) || PLAYER_NO_EXT.test(bare);
      const slot = SLOT_PLAYER.exec(w + '/');
      // A sandbox's pair is its own (w576): sandbox slotK starts players only from slotK-0 and slotK-1.
      if (isPlayer && slot?.[2] !== undefined && own !== undefined && slot[1] !== own) {
        return (
          `Refused: ${w} is sandbox slot${slot[1]}'s player folder; this is sandbox slot${own}, whose players run only from ` +
          `slot${own}-0 and slot${own}-1. Start it with \`python scripts/nightly/player_slots.py launch <exe or build folder> -- <args>\`, ` +
          "which picks this sandbox's pair (`--peer 1` for the second peer)."
        );
      }
      if (isPlayer && !slot) return playerRefusal(w);
      break;
    }
  }
  // Inline code that starts a player path outside a slot: python -c "subprocess.Popen([...])", a heredoc.
  if (INLINE_CODE.test(cmd) && INLINE_START.test(cmd) && !SLOT_ROUTE.test(cmd)) {
    for (const tok of cmd.match(/[^\s"'`()[\],;=]+/g) ?? []) {
      if (PLAYER_BINARY.test(tok.replace(/[\\/]+$/, '')) && !SLOT_PLAYER.test(tok + '/')) return playerRefusal(tok);
    }
  }
  return undefined;
}

/** Interpreters whose first non-flag word is the script they run. */
const SCRIPT_RUNNERS = /^(?:bash|sh|zsh|python[0-9.]*|py|pwsh|powershell)(?:\.exe)?$/i;
/** A build_player.sh cache entry, or its player/ folder: <...>/builds/<sha>-win|mac|linux[/player]. */
const BUILD_CACHE_PLAYER = /[\\/]builds[\\/][^\\/]+-(?:win|mac|linux)(?:[\\/]player)?$/i;
/** A script that starts players through the slot pool, or says it does: player_slots.py, FF_LAUNCH from player_launch.sh, slot_path(), lab.py (its Peer refuses a path outside a slot), run_fleet_motion.launch, a docstring naming the player slots or the slot pool. */
const SLOT_ROUTE = /player[ _-]?slots?\b|slot pool|FF_LAUNCH|player_launch\.sh|slot_path\s*\(|run_fleet_motion|\blab\.py\b|import lab\b/i;

/**
 * w4167 (lothsahn, 2026-11-14: "Why are workers on LothDesktop trying to start FinalFactory.exe from within the tmp
 * directory?"): checkPlayerLaunch sees only a player named as a command's program, so a worker's tour script
 * (specs/<w>/run_legs.sh, a leg.sh in $TMPDIR) handed $TMPDIR/builds/<sha>-win/player/finalfactory.exe could start it
 * from there unseen. A script run with a built player outside a slot among its arguments is refused unless its text
 * starts players through the slot pool (SLOT_ROUTE: it copies the build into a leased slot first). A script that cannot
 * be read here (a path the shell builds at run time) passes: this guard never blocks what it cannot see. Exported for tests.
 */
export function checkScriptPlayerLaunch(cmd: string, cwd: string | undefined, env: ShellEnv | undefined, read: (p: string) => string | undefined = readText): string | undefined {
  for (const seg of splitCommands(cmd)) {
    const words = (seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));
    let i = 0;
    for (;;) {
      while (i < words.length && (LAUNCHERS.has(words[i].toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++;
      // timeout [-s SIG] [-k T] <duration> <program>: the program comes after the duration.
      if (words[i]?.toLowerCase() !== 'timeout') break;
      i++;
      while (i < words.length && /^-/.test(words[i])) i += /^-[sk]$/.test(words[i]) ? 2 : 1;
      i++;
    }
    if (i >= words.length) continue;
    let script: string | undefined;
    if (SCRIPT_RUNNERS.test(words[i].replace(/^.*[\\/]/, ''))) {
      let j = i + 1;
      while (j < words.length && /^-/.test(words[j])) {
        // python -c / -m, bash -c, powershell -Command: no script file to read; -File names it.
        if (/^-(?:c|m|command|encodedcommand)$/i.test(words[j])) { j = words.length; break; }
        if (/^-file$/i.test(words[j])) { j++; break; }
        // PowerShell switches that take a value (-ExecutionPolicy Bypass, -WindowStyle Hidden).
        j += /^-(?:executionpolicy|ep|windowstyle|w)$/i.test(words[j]) ? 2 : 1;
      }
      script = words[j];
    } else if (/\.(?:sh|py|ps1)$/i.test(words[i])) {
      script = words[i];
    }
    if (!script || !/\.(?:sh|py|ps1)$/i.test(script)) continue;
    const player = words.slice(i + 1).find((w) => {
      const p = w.replace(/^--?[A-Za-z][\w-]*=/, '').replace(/[\\/]+$/, '');
      return (PLAYER_BINARY.test(p) || BUILD_CACHE_PLAYER.test(p)) && !SLOT_PLAYER.test(p + '/');
    });
    if (!player) continue;
    const expanded = expandVars(script, env);
    if (!expanded) continue;
    const route = routesThroughSlots(path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded) || !cwd ? expanded : path.join(cwd, expanded), read);
    if (route !== false) continue;
    return (
      `Refused: ${script} is handed ${player}, a built player outside a player slot, and never starts players through the ` +
      'slot pool, so it would run that exe from its build or temp folder, and Windows Firewall prompts for every new exe path ' +
      '(w4167). Have the script start each player with `python scripts/nightly/player_slots.py launch <exe or build folder> -- <args>` ' +
      '(`--detach` returns at once; `--peer 1` for a second build), or `"${FF_LAUNCH[@]}"` after sourcing scripts/nightly/player_launch.sh: ' +
      'it copies the build into this sandbox\'s slot folder, which the firewall already allows.' +
      OLD_BRANCH_SLOTS_NOTE
    );
  }
  return undefined;
}

/**
 * Whether the script at `file`, or a file it pulls in beside it (a Python `import x`/`from x import` of x.py in its
 * folder, a shell `source`/`.` of a path relative to it, three levels deep), starts players through the slot pool:
 * true, false, or undefined when the script itself cannot be read.
 */
function routesThroughSlots(file: string, read: (p: string) => string | undefined): boolean | undefined {
  const seen = new Set<string>();
  const visit = (f: string, depth: number): boolean | undefined => {
    const key = f.replace(/\\/g, '/').toLowerCase();
    // At most 300 files looked at per command: a guard never stalls a shell call.
    if (seen.has(key) || seen.size >= 300) return false;
    seen.add(key);
    const text = read(f);
    if (text === undefined) return undefined;
    if (SLOT_ROUTE.test(text)) return true;
    if (depth >= 3) return false;
    const dir = path.dirname(f);
    const pulled: string[] = [];
    if (/\.py$/i.test(f)) {
      for (const m of text.matchAll(/^\s*(?:from\s+([A-Za-z_]\w*)\s+import|import\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*))/gm)) {
        for (const name of (m[1] ?? m[2]).split(/\s*,\s*/)) pulled.push(path.join(dir, `${name}.py`));
      }
    }
    // Any script it names (source, bash, python ...): "$REPO/scripts/x.sh", "$HERE/y.py", z.sh, against its folder and
    // the folders above it (a repo-relative path from a script four levels down).
    for (const m of text.matchAll(/(?:\$\{?\w+\}?[\\/])?((?:[\w.-]+[\\/])*[\w.-]+\.(?:sh|py|ps1))\b/g)) {
      if (/^\.\.?$/.test(m[1])) continue;
      for (let d = dir, up = 0; up < 5; up++, d = path.dirname(d)) pulled.push(path.join(d, m[1]));
    }
    return pulled.some((p) => visit(p, depth + 1) === true);
  };
  return visit(file, 0);
}

function readText(p: string): string | undefined {
  try {
    return fs.statSync(p).size <= 2_000_000 ? fs.readFileSync(p, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** ffmpeg's screen and window grabbers (Windows gdigrab, ddagrab, gfxcapture; Linux x11grab; macOS avfoundation). */
const SCREEN_GRAB = /(?:^|[\s=,;'"])(?:gdigrab|ddagrab|gfxcapture|x11grab|avfoundation)(?:[\s=,;:'"]|$)/i;
const FFMPEG_BINARY = /(?:^|[\\/])ffmpeg(?:\.exe)?$/i;

/**
 * w1750 (lothsahn, 2026-10-22: "Why is the game player running if the worker has an exclusive lock on beast?"): while
 * another worker's timed run holds this machine's bench lock, a shell command that starts a built player by its slot
 * path or grabs the screen with ffmpeg is refused, with who holds it and until when (`busy`, machine/benchLock.ts
 * foreignTimedHold), so the work moves to another machine or waits. The game repo's player_slots.py launch and the
 * ff-agents record_clip check the same lock themselves (and can wait, --bench-wait), so they pass here. `busy` is read
 * only for a command that would start one. Exported for tests.
 */
export function checkBenchBusyLaunch(cmd: string, busy: () => string | undefined): string | undefined {
  for (const seg of cmd.split(/&&|\|\||[;|\n]|&(?=\s|$)/)) {
    const words = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    let underTimeout = false; // `timeout [-s TERM] 30 <program>`: the program is past its signal and duration
    for (const word of words) {
      const w = word.replace(/^["']|["']$/g, '');
      const lower = w.toLowerCase();
      if (LAUNCHERS.has(lower) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^-/.test(w) || w === '""' || w === '') continue;
      if (lower === 'timeout' || lower === 'gtimeout') {
        underTimeout = true;
        continue;
      }
      if (underTimeout && (/^\d+(?:\.\d+)?[smhd]?$/.test(w) || /^(?:SIG)?[A-Z]+$/.test(w))) continue;
      const bare = w.replace(/[\\/]+$/, '');
      const what = PLAYER_BINARY.test(bare) ? 'a game player' : FFMPEG_BINARY.test(bare) && SCREEN_GRAB.test(seg) ? 'a screen capture' : undefined;
      if (what) {
        const held = busy();
        if (held) {
          return (
            `Refused (w1750): ${held}. ${what[0].toUpperCase()}${what.slice(1)} does not start on this machine while another ` +
            "worker's timed run holds its bench lock: it would spoil the run's numbers. Move the work to another machine, or " +
            'wait for the lock: `python scripts/nightly/player_slots.py launch --bench-wait <seconds> <exe> -- <args>` (and ' +
            '`record_clip`, which checks it too) waits up to that long and starts when it ends. ' +
            '`python scripts/bench/bench_queue.py status` shows the queue.'
          );
        }
      }
      break;
    }
  }
  return undefined;
}

/**
 * w1894: while a person plays the game on this machine (`busy`, machine/personPlay.ts personHoldReason), a command that starts
 * a game player, by its binary or through the game repo's `player_slots.py launch` (which checks only the bench queue), or
 * grabs the screen with ffmpeg is refused: the exclusive turn would ask the player to quit within a minute anyway, and both
 * take the person's frames. `busy` is read only for such a command. Exported for tests.
 */
export function checkPersonPlayLaunch(cmd: string, busy: () => string | undefined): string | undefined {
  const viaSlots = /player_slots\.py["']?\s+(?:\S+\s+)*?launch\b/i.test(cmd);
  if (!viaSlots && !checkBenchBusyLaunch(cmd, () => 'x')) return undefined;
  const held = busy();
  if (!held) return undefined;
  return (
    `Refused (w1894): ${held}. No game player or screen capture starts on this machine while a person plays the game ` +
    'here: it would take their frames. Hand the work back to your orchestrator for another machine, or do what needs no ' +
    'player meanwhile; the hold ends by itself (list_machines says when).'
  );
}

/**
 * w3740 (ben: "m3 crashed again. you really need to stop crashin git"): after this machine went offline mid-turn under
 * this worker's game player or timed leg, a command that starts a game player here, by its binary or through
 * `player_slots.py launch`, is refused until a person clears the hold (clear_crash_hold, server/crashHolds.ts). `held` is
 * read only for such a command. Exported for tests.
 */
export function checkCrashHoldLaunch(cmd: string, held: () => CrashHoldMark | undefined): string | undefined {
  if (!checkPersonPlayLaunch(cmd, () => 'x')) return undefined;
  const h = held();
  if (!h) return undefined;
  return (
    `Refused (w3740): crash hold. This machine went offline at ${h.at.slice(11, 16)}Z while ${h.requests.join(', ')}'s worker ran ${h.why}, so ` +
    `FF Factory counts it as a crash of a person's machine: no game player starts here for ${h.requests.join(', ')} until a person says yes. ` +
    "Collect and publish what the crash left (panic, gpuEvent and WindowServer reports, hang reports, Player.log, each leg's times), " +
    "then ask the machine's person with waiting_on_person whether to run here again; their orchestrator clears the hold with their words " +
    '(clear_crash_hold). Work that needs no player goes on meanwhile (evidence-gate checklists/crash-repro.md).'
  );
}

/** A Unity editor binary named in the program position: Unity.exe, a path ending in /Unity, the binary inside Unity.app. */
const UNITY_BINARY = /(?:^|[\\/])unity(?:\.exe)?$|unity\.app[\\/]contents[\\/]macos[\\/]unity$/i;
/** A variable holding one ("$UNITY", "${UNITY_EXE}", "$UNITY_PATH"): its value cannot be read, its name says it. */
const UNITY_VARIABLE = /^\$\{?[A-Za-z0-9_]*unity[A-Za-z0-9_]*\}?$/i;

/**
 * w1628 (lothsahn: "Won't builds use a ton of cpu and invalidate runs?"): a batch Unity (`-batchmode`) started straight
 * from the shell takes no Unity slot and no bench ticket, so it can compile beside another sandbox's timed leg. Under
 * `unity-slot run`, the game repo's `ff_unity_slot`, `unity_slot.py run` or `build_player.sh` it takes both: their word
 * is the program, so they pass. Only the program position of a simple command counts. Exported for tests.
 */
export function checkRawUnityBatch(cmd: string, personProjects: string[] = []): string | undefined {
  for (const seg of cmd.split(/&&|\|\||[;|\n]|&(?=\s|$)/)) {
    const batch = /(?:^|\s)-batchmode(?:\s|$)/i.test(seg);
    // w1860 (lothsahn: "builds or any compute intensive job needs a lock"): an editor opened on a project straight from the
    // shell takes no ticket either, and runs beside a timed leg until the turn closes it. Not a person's own editor
    // reopened on the main clone a request was granted (w936; personProjects holds its spellings): the worker gives back
    // what it closed there, and the daemon runs no ticket for a person's editor.
    if (!batch && !/(?:^|\s)-projectpath(?:\s|$)/i.test(seg)) continue;
    const project = /(?:^|\s)-projectpath\s+("[^"]*"|'[^']*'|\S+)/i.exec(seg)?.[1].replace(/^["']|["']$/g, '');
    if (!batch && project && personProjects.includes(project.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())) continue;
    const words = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    for (const word of words) {
      const w = word.replace(/^["']|["']$/g, '');
      const lower = w.toLowerCase();
      if (LAUNCHERS.has(lower) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^-/.test(w) || w === '""' || w === '') continue;
      if (UNITY_BINARY.test(w.replace(/[\\/]+$/, '')) || UNITY_VARIABLE.test(w)) {
        if (!batch)
          return (
            `Refused (w1860): ${w} -projectPath started straight from the shell opens an editor with no Unity slot and no ` +
            "bench ticket, beside other sandboxes' timed legs. Start your sandbox's editor with mcp__machine__unity " +
            '(action start: it takes a slot and a shared ticket, held while the editor runs), or for a second editor of ' +
            'a peer run, `unity-slot run --count 2 --label "<what>" -- <the same command>`.'
          );
        return (
          `Refused (w1628): ${w} -batchmode started straight from the shell takes no Unity slot and no bench ticket, so it ` +
          "can compile beside another sandbox's timed bench leg and spoil its numbers. Run it as " +
          '`unity-slot run --label "<what>" -- <the same command>` (or the game repo\'s `ff_unity_slot`, ' +
          '`python scripts/unity_slot.py run` or `scripts/nightly/build_player.sh`): it waits for a slot, then for its ' +
          'turn in the bench queue, and never runs beside a timed leg.'
        );
      }
      break;
    }
  }
  return undefined;
}

/**
 * Why a shell command is refused while the sandbox's editor runs, or undefined. Exported for tests. A branch
 * switch under a running editor rewrites open scene files and Unity stops on its "modified externally"
 * question; mcp__sandbox__switch_branch parks the scenes first. Only commands aimed at the tree the editor has
 * open, the sandbox, count (or at a directory that cannot be told): the git command's own tree, from the cwd, a
 * `cd`, `-C`, `--git-dir` / `--work-tree` or GIT_DIR / GIT_WORK_TREE, with the worker's shell variables filled in
 * (w2971: `cd "$TMPDIR/ffu" && git checkout x` in a scratch clone was refused because $TMPDIR was not expanded).
 */
export function checkEditorSwitch(cmd: string, cwd: string | undefined, sandboxPath: string, env?: ShellEnv): string | undefined {
  const inside = (d: string | undefined) => {
    if (!d) return true;
    const n = (p: string) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase();
    return n(d) === n(sandboxPath) || n(d).startsWith(n(sandboxPath) + '/');
  };
  let dir = cwd;
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    const raw = seg
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.replace(/^["']|["']$/g, ''));
    const lower = raw.map((w) => w.toLowerCase());
    if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(lower[0] ?? '')) dir = resolveDir(dir, raw[1], env);
    const g = lower.findIndex((w) => w === 'git' || w.endsWith('/git') || w.endsWith('git.exe'));
    if (g < 0) continue;
    let gitDir = dir;
    // Where the repository and its working tree are, when the command names them; unset: the directory's own.
    let repo: { given: boolean; at?: string } = { given: false };
    let tree: { given: boolean; at?: string } = { given: false };
    for (const w of raw.slice(0, g)) {
      const a = /^(GIT_DIR|GIT_WORK_TREE)=(.*)$/i.exec(w);
      if (a && a[1].toUpperCase() === 'GIT_DIR') repo = { given: true, at: resolveDir(dir, a[2], env) };
      else if (a) tree = { given: true, at: resolveDir(dir, a[2], env) };
    }
    let i = g + 1;
    while (i < raw.length && raw[i].startsWith('-')) {
      const opt = /^(--git-dir|--work-tree)(?:=(.*))?$/i.exec(raw[i]);
      if (opt) {
        const value = opt[2] ?? raw[i + 1];
        const at = { given: true, at: resolveDir(gitDir, value, env) };
        if (opt[1].toLowerCase() === '--git-dir') repo = at;
        else tree = at;
        i += opt[2] === undefined ? 2 : 1;
        continue;
      }
      if (raw[i] === '-C') gitDir = resolveDir(gitDir, raw[i + 1], env);
      i += raw[i] === '-C' || raw[i] === '-c' ? 2 : 1;
    }
    const sub = lower[i];
    const rest = lower.slice(i + 1);
    if (sub !== 'switch' && sub !== 'checkout') continue;
    if (rest.some((w) => w === '-h' || w === '--help')) continue;
    if (sub === 'checkout' && rest.some((w) => w === '--' || w === '-p' || w === '--patch')) continue; // paths, not a branch
    // The files a switch rewrites are the work tree's (git takes the directory itself when only the repository is named);
    // the branch it moves is the repository's. Either one in the sandbox counts.
    const files = tree.given ? tree.at : gitDir;
    const head = repo.given ? repo.at : gitDir;
    if (!inside(files) && !inside(head)) continue;
    return `git ${sub} to another branch is blocked while this sandbox's Unity editor is running: Unity would stop on "The open scene(s) have been modified externally". Use mcp__machine__switch_branch instead (it checks the editor and switches safely). To restore files, use git restore <path> or git checkout -- <path>. In another clone (your temp folder), name it plainly (\`git -C <its full path> checkout ...\`) when the guard could not tell where the command runs.`;
  }
  return undefined;
}

/** The git commands that put a commit on the branch checked out (w1856). */
const COMMITTING = new Set(['commit', 'merge', 'cherry-pick', 'revert', 'am', 'pull', 'rebase']);

/**
 * Why a shell command is refused because it would commit on urgent/<v> in the sandbox, or undefined (w1856). urgent/<v> is
 * the urgent release lane's pointer at the commit it builds (the ci-release skill's urgent-release.md): nobody commits on
 * it, and after 1.0.0.12 a worker that found BEAST's slot1 left on urgent/1.0.0.12 committed its work there. `branchOf`
 * reads the branch checked out in a folder (releaseHandBack.headBranch). Exported for tests.
 */
export function checkReleaseBranchCommit(
  command: string,
  cwd: string | undefined,
  sandboxPath: string,
  branchOf: (dir: string) => string | undefined = repoBranch,
  env?: ShellEnv,
): string | undefined {
  const cmd = withoutTextArgs(command);
  const n = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const inside = (d: string | undefined) => !d || n(d) === n(sandboxPath) || n(d).startsWith(n(sandboxPath) + '/');
  let dir = cwd;
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    const raw = seg
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.replace(/^["']|["']$/g, ''));
    const lower = raw.map((w) => w.toLowerCase());
    if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(lower[0] ?? '')) dir = resolveDir(dir, raw[1], env);
    const g = lower.findIndex((w) => w === 'git' || w.endsWith('/git') || w.endsWith('git.exe'));
    if (g < 0) continue;
    let gitDir = dir;
    let i = g + 1;
    while (i < raw.length && raw[i].startsWith('-')) {
      if (raw[i] === '-C') gitDir = resolveDir(gitDir, raw[i + 1], env);
      i += raw[i] === '-C' || raw[i] === '-c' ? 2 : 1;
    }
    const sub = lower[i];
    if (!sub || !COMMITTING.has(sub)) continue;
    if (lower.slice(i + 1).some((w) => w === '-h' || w === '--help' || w === '--abort')) continue;
    if (!inside(gitDir)) continue;
    // w2503: the branch of the repository the commit runs in (a clone of its own inside the sandbox has its own branch),
    // not the sandbox's. A folder the text does not reveal is judged as the sandbox, and the refusal says so.
    const branch = branchOf(gitDir ?? sandboxPath);
    if (!isUrgentBranch(branch)) continue;
    if (!gitDir) return `git ${sub} is blocked here: the folder it runs in could not be followed from the command's text (a \`cd\` or \`git -C\` through a variable this shell does not have, or a command substitution), so it counts as this sandbox, which is on ${branch}, the urgent release lane's pointer, which nobody commits on (w1856). If you commit in a clone of your own, name its path plainly: \`git -C <path> ${sub} ...\` or \`cd <path> && git ${sub} ...\` ($TMPDIR, $HOME and ~ are followed).`;
    return `git ${sub} is blocked here: this sandbox is on ${branch}, the urgent release lane's pointer at the commit it builds, which nobody commits on (w1856). A release build left the sandbox on it. Put your work on your own branch first: mcp__machine__switch_branch with your branch (create_from origin/master for new work; it refuses uncommitted changes, so with the editor stopped \`git switch -c <your-branch>\` takes them along instead).`;
  }
  return undefined;
}

/**
 * The branch checked out in the git repository that holds `dir` (the nearest folder up from it with a .git, a worktree's
 * .git file included), or undefined: a detached HEAD, or no repository (w2503).
 */
export function repoBranch(dir: string): string | undefined {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return headBranch(d);
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

/** A value now, or one a lookup answers later (w6237: the guard's own lookups spawn off the event loop, so they are async). */
export type Maybe<T> = T | Promise<T>;

/** A repo's remotes (name -> push URL), or undefined when `dir` is not a readable git repo. */
export type RemoteResolver = (dir: string) => Maybe<Map<string, string> | undefined>;

/**
 * w6237: the trusted git (w5542) behind the fence (server/safeGit.ts, w5541), both spawns on the probe thread: the guard
 * runs in the portal, and a git started on its loop held every page and API call while it started (w6234). The output,
 * or undefined on any failure.
 */
async function trustedGitOut(args: string[], timeoutMs: number): Promise<string | undefined> {
  try {
    const r = await gitOffThread(args, { bin: trustedGit(), pre: TRUSTED_GIT, timeoutMs });
    return r.code === 0 ? r.stdout : undefined;
  } catch {
    return undefined;
  }
}

/** w11676: why git could not say what a folder's remotes are, when that is not "no repository here". */
export interface RemotesUnread {
  /** Git gave no answer in time (a busy computer): the same command may pass a minute later. */
  busy: boolean;
  why: string;
}

/** The first call's limit, and the second's when the first ran out of time (w11676: a loaded computer). */
const REMOTES_TIMEOUT_MS = [5_000, 20_000];

/**
 * A folder's remotes, and why they are unknown when git failed for any reason but "not a repository". Every failure used
 * to read as "not a git repo", so a worker whose computer was slow for a moment met a dead end (w11676). Unknown stays
 * unknown here: the caller refuses either way, and only its words differ.
 */
export async function readRemotes(dir: string, git: (args: string[], timeoutMs: number) => Promise<RunResult> = (args, timeoutMs) => gitOffThread(args, { bin: trustedGit(), pre: TRUSTED_GIT, timeoutMs })): Promise<{ remotes?: Map<string, string>; unread?: RemotesUnread }> {
  let unread: RemotesUnread | undefined;
  for (const limit of REMOTES_TIMEOUT_MS) {
    let r: RunResult;
    try {
      r = await git(['-C', dir, 'remote', '-v'], limit);
    } catch (e) {
      r = { code: -1, stdout: '', stderr: (e as Error).message };
    }
    if (r.code === 0) {
      const m = new Map<string, string>();
      for (const line of r.stdout.split('\n')) {
        const [name, url, kind] = line.trim().split(/\s+/);
        if (name && url && kind === '(push)') m.set(name, url);
      }
      return { remotes: m };
    }
    if (/not a git repository|cannot change to .*no such file or directory/i.test(r.stderr)) return {};
    // No exit (-1) with no time-out is git that never started or a probe thread that ended: also the computer, not the folder.
    unread = { busy: !!r.timedOut || (r.code < 0 && !/ENOENT/.test(r.stderr)) || /\btimed out\b/i.test(r.stderr), why: r.stderr.trim().split('\n')[0].slice(0, 300) || `git ended with ${r.code}` };
    if (!unread.busy) break;
  }
  return { unread };
}

export const gitRemotes: RemoteResolver = async (dir) => (await readRemotes(dir)).remotes;

/** One check's lookup of remotes, which keeps why a folder's could not be read for the refusal's words (w11676). */
function remoteLookup(): Pick<ShellContext, 'remotes' | 'unread'> {
  const failed = new Map<string, RemotesUnread>();
  return {
    remotes: async (dir) => {
      const r = await readRemotes(dir);
      if (r.unread) failed.set(dir, r.unread);
      return r.remotes;
    },
    unread: (dir) => failed.get(dir),
  };
}

/** Why `dir`'s remotes are unknown, as a refusal says it. */
function unreadWhy(ctx: ShellContext, dir: string, plain: string): string {
  const u = ctx.unread?.(dir);
  if (!u) return plain;
  return u.busy
    ? `git gave no answer about ${dir} in time (${u.why}): this computer is busy or restarting something, and the command itself may be fine. Wait a minute and run the same command again`
    : `git could not read ${dir}: ${u.why}`;
}

/** One spelling per repo: "github.com/owner/name" for every GitHub URL form and gh's OWNER/REPO, else the normalised URL or path. */
export function repoKey(url: string): string {
  const u = url.trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/, '');
  // w8934: also a port, `www.` or `ssh.` (git's SSH over 443) and doubled slashes, which reach the same repo.
  // Also `github.com.` (the root's trailing dot) and `/./` segments.
  const gh = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?(?:www\.|ssh\.)?github\.com\.?(?::\d+)?[:/]+(.+)$/.exec(u.replace(/([^:/])\/{2,}/g, '$1/').replace(/\/\.(?=\/)/g, ''));
  if (gh) return `github.com/${gh[1]}`;
  if (/^[\w.-]+\/[\w.-]+$/.test(u)) return `github.com/${u}`;
  return u;
}

/**
 * The base branch of a pull request (`pr`: its number, URL or branch; absent: the current branch's), in `repo` (gh's -R)
 * or the repo of `dir`, or undefined when it cannot be read.
 */
export type PrBaseResolver = (pr: string | undefined, repo: string | undefined, dir: string | undefined) => Maybe<string | undefined>;

/** The trusted gh's trimmed output, run on the probe thread (w6237), or undefined when it failed or said nothing. */
async function trustedGhOut(args: string[], dir: string | undefined): Promise<string | undefined> {
  const r = await ghOffThread(args, 15_000, dir ? { cwd: dir } : {});
  return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/** PrBaseResolver through gh (`gh pr view --json baseRefName`); a failure (offline, no such PR) reads as unknown. */
export const ghPrBase: PrBaseResolver = (pr, repo, dir) =>
  trustedGhOut(['pr', 'view', ...(pr ? [pr] : []), ...(repo ? ['-R', repo] : []), '--json', 'baseRefName', '-q', '.baseRefName'], dir);

export type EvidenceResolver = (pr: string | undefined, repo: string | undefined, dir: string | undefined, env?: Record<string, string | undefined>) => Maybe<string | undefined>;

/** What ghEvidence runs with; tests replace each. */
export interface GhEvidenceDeps {
  /** The PR's URL (`gh pr view --json url`), or undefined when gh cannot read it. */
  prUrl?: (pr: string | undefined, repo: string | undefined, dir: string | undefined) => Maybe<string | undefined>;
  /** The daemon's folder, where the trusted checkout lives (evidenceGate.ts trustedAppDir). */
  appDir?: string;
  /** Brings the trusted checkout up to date (evidenceGate.ts refreshTrustedCheckout): what failed, or undefined. */
  refresh?: (co: string, force: boolean) => Maybe<string | undefined>;
  run?: (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => Maybe<{ status: number | null; stdout: string; stderr: string; error?: Error }>;
  exists?: (p: string) => boolean;
  log?: (line: string) => void;
  /** w11793: why the game review refuses the merge (machine/gameReviewGate.ts), or undefined. */
  gameReview?: (repo: string, pr: number, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
}

/** w6237: the python check (up to 2 minutes) on the probe thread, never on the portal's loop. */
async function evidenceRunOffThread(cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) {
  const r = await runOffThread(cmd, args, 120_000, o);
  return { status: r.code < 0 ? null : r.code, stdout: r.stdout, stderr: r.stderr, ...(r.code < 0 ? { error: new Error(r.stderr || `${cmd} did not run`) } : {}) };
}

/** gh, run by the guard from a trusted PATH and never from the worker's folder (w5542: Windows looks there first). */
/**
 * w3088: a raw `gh pr merge` (or the API's merge) of a Final-Factory/FinalFactory pull request runs the same Evidence check
 * as `ff-pr merge` (machine/evidenceGate.ts), so no merge path skips it: #3180 merged on green with its section failing.
 * The PR's own repository is read from GitHub; one outside the gated set, or one gh cannot read (the merge would fail
 * there too), is let through. The check took 1.5 s on #3180 (measured, BEAST, 2026-11-04).
 *
 * w5542: this runs in the agent host, above the worker fence, so it runs only the pr_evidence.py of its own checkout of
 * final-factory-agents' master in the daemon's folder (refreshed from GitHub when older than 10 minutes, or when the copy
 * says a newer one is released), never the newest copy in the plugin cache, FF_SKILLS or `<root>/tools`, which workers
 * can write: a planted "999" copy there would have run at the host's level. Its python and gh come from a PATH with no
 * worker-writable folder, with no PYTHON* settings, no user site (-s) and the checkout as working directory.
 */
export function makeGhEvidence(d: GhEvidenceDeps = {}): (...a: Parameters<EvidenceResolver>) => Promise<string | undefined> {
  return async (pr, repo, dir, env) => {
    const url = await (d.prUrl ?? ((p, r, w) => trustedGhOut(['pr', 'view', ...(p ? [p] : []), ...(r ? ['-R', r] : []), '--json', 'url', '-q', '.url'], w)))(pr, repo, dir);
    const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url ?? '');
    if (!m || !evidenceGated(m[1])) return undefined;
    const workerEnv = { ...process.env, ...env } as NodeJS.ProcessEnv;
    const appDir = d.appDir ?? trustedAppDir();
    const co = trustedAgentsCheckout(appDir);
    const script = checkoutScript(co);
    const exists = d.exists ?? ((p: string) => fs.existsSync(p));
    const refresh = d.refresh ?? ((c: string, force: boolean) => refreshTrustedCheckout(c, {}, { force }));
    const log = d.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
    const why = (s: string) => `Not merged: ${s}. Fix the evidence or the claim (gh pr edit ${m[2]} --body-file <f>), then merge with ff-pr merge.`;
    const fetched = await refresh(co, false);
    if (!exists(script)) return why(`${noScriptRefusal(m[1], m[2])}${fetched ? ` (the guard's trusted copy: ${fetched})` : ''}`);
    const check = async () => {
      const t = trustedEvidenceRun({ script, repo: m[1], pr: m[2], workerEnv, appDir, ...(dir ? { sandboxDir: dir } : {}), exists });
      if ('error' in t) return { code: 127, text: t.error, v: { ok: false, lines: [t.error] } };
      const r = await (d.run ?? evidenceRunOffThread)(t.python, t.args, { cwd: t.cwd, env: t.env });
      const code = r.status ?? (r.error ? 127 : 1);
      log(`w5542 evidence check ${m[1]}#${m[2]}: ${t.python} ${t.args.slice(0, 2).join(' ')}: exit ${code}`);
      return { code, text: `${r.stdout ?? ''}\n${r.stderr ?? ''}`, v: evidenceVerdict(code, r.stdout ?? '', r.stderr ?? (r.error ? r.error.message : '')) };
    };
    let c = await check();
    // w4926: a copy behind the released one refuses for a reason no PR edit fixes: fetch the checkout and check once more.
    if (!c.v.ok && STALE_EVIDENCE.test(c.text) && !(await refresh(co, true))) c = await check();
    if (!c.v.ok) return why(evidenceRefusal(m[1], m[2], c.code, c.v));
    // w11793: then the game review, as ff-pr merge asks it.
    return (d.gameReview ?? gameReviewRefusal)(m[1], Number(m[2]), workerEnv);
  };
}

export const ghEvidence: EvidenceResolver = makeGhEvidence();

export interface ShellContext {
  cwd?: string;
  /** w6815: the remote branch deletes a command this check lets through, for the audit line (sandboxGuard logs them). */
  deletes?: BranchDelete[];
  /** w6815: the refs among `refs` a remote URL has, with their shas (lsRemoteRefs). Absent: a plain-name push delete is refused. */
  remoteRefs?: (url: string, refs: string[]) => Maybe<Map<string, string> | undefined>;
  gameRepos: string[];
  remotes: RemoteResolver;
  /** w11676: why `remotes` answered undefined for a folder, when git failed rather than found no repository. Read after it. */
  unread?: (dir: string) => RemotesUnread | undefined;
  /** w3111: the branch checked out in a folder (`git push origin HEAD` pushes it under its own name). Absent: HEAD is not resolved. */
  branch?: (dir: string) => string | undefined;
  /** w1166: reads a PR's base for `gh pr merge` and `gh api .../pulls/<n>/merge`, so a merge into the retired develop is refused. Absent: not checked. */
  prBase?: PrBaseResolver;
  /** w3088: why a merge of this PR is refused by its Evidence check, or undefined to let it through. Absent: not checked. */
  evidence?: EvidenceResolver;
  publicIdentity?: PublicIdentity;
  /** The worker shell's environment, for `cd $TMPDIR/x`. */
  env?: Record<string, string | undefined>;
  /** w8934: repos this worker may not change (sandboxGuard ownerOnlyRepos, server/githubAuthority.ts). Absent: none. */
  ownerOnly?: string[];
  /** w11588: the tool that runs the command. For `ownerOnly`, PowerShell's is read by its own rules (server/powershellPaths.ts). Absent: Bash. */
  shell?: 'Bash' | 'PowerShell';
  /** w11653: the worker's session id, for its own rescue branches. */
  session?: string;
  /** w11653: the command as the tool was given it, set by checkShell. */
  whole?: string;
  /** w11653: the OS whose paths a rescue branch's delete may name. Default: this process's. */
  platform?: NodeJS.Platform;
  /** w11653: whether a rescue branch's commits are on another pushed branch (rescueKept). Absent: its delete is refused. */
  rescueProof?: (dir: string, url: string, branch: string) => Maybe<RescueProof>;
  /** w11653: whether a folder is in no git repository (inNoRepository). Absent: not known. */
  noRepo?: (dir: string) => Maybe<boolean>;
  /** w11598: the checkouts `ffu-slot where` or `take` may enter for this session, for `ownerOnly` (server/ffuSlotLine.ts). Absent: the line is not read. */
  ffuSlots?: (verb: 'where' | 'take') => string[];
}

/**
 * w11598: ShellContext.ffuSlots from the machine's slot state. `where` names a slot the session holds. `take` may hand over
 * any slot on the machine (one it makes new is a clone of ffu, and a slot that changes hands has its git config reset).
 */
export function sessionFfuSlots(root: string | undefined, session: string | undefined): Pick<ShellContext, 'ffuSlots'> {
  if (!root || !session) return {};
  return {
    ffuSlots: (verb) => {
      const st = readSlotState(root);
      const dirs = (verb === 'where' ? heldSlots(st, session) : st.slots).map((s) => slotCheckout(root, s.id));
      return verb === 'where' ? dirs : dirs.filter((d) => fs.existsSync(d));
    },
  };
}

/** w11653: whether `dir` is a folder with no repository in it or above it, so git, gh and ff-pr find none from there. */
export async function inNoRepository(dir: string): Promise<boolean> {
  // Only "no such file" says it is not there: a folder that cannot be read may hold a repository.
  const there = (p: string) =>
    fs.promises.stat(p).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
        throw e;
      },
    );
  try {
    const p = /^\/[a-zA-Z]\//.test(dir) && process.platform === 'win32' ? `${dir[1]}:${dir.slice(2)}` : dir;
    if (!path.isAbsolute(p)) return false;
    const starts = [path.resolve(p), await fs.promises.realpath(p)];
    for (const start of starts)
      for (let d = start; ; d = path.dirname(d)) {
        // `.git` is a clone's or a worktree's; HEAD beside objects is a bare repository.
        if ((await there(path.join(d, '.git'))) || ((await there(path.join(d, 'HEAD'))) && (await there(path.join(d, 'objects'))))) return false;
        if (path.dirname(d) === d) break;
      }
    return true;
  } catch {
    return false;
  }
}

/** w11653: the branch that keeps a rescue branch's commits, or why none is known to. */
export type RescueProof = { sha: string; on: string } | { why: string };

/**
 * w11653: whether the commit a rescue branch points at on the remote is also on another branch there that is not a safety copy
 * itself. The remote's branches are read now (git ls-remote, no GitHub API call); containment is read from this clone's
 * tracking refs, and only a ref that still stands where the remote's branch does counts. Anything unread is no proof.
 */
export async function rescueKept(dir: string, url: string, branch: string, env?: Record<string, string | undefined>, bin = trustedGit()): Promise<RescueProof> {
  const run = (args: string[]) => gitOffThread(['-c', 'core.commitGraph=false', ...args], { cwd: dir, bin, pre: TRUSTED_GIT, timeoutMs: 20_000, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_GRAFT_FILE: os.devNull, GIT_NO_REPLACE_OBJECTS: '1' } });
  try {
    // A second push address, or one that is not where the branches are read from, would delete where nothing was proved.
    const [push, fetch] = [await run(['remote', 'get-url', '--push', '--all', 'origin']), await run(['remote', 'get-url', '--all', 'origin'])].map((r) => (r.code === 0 ? (r.stdout ?? '').split(/\r?\n/).filter(Boolean) : []));
    if (push.length !== 1 || fetch.length !== 1 || push[0] !== fetch[0] || push[0] !== url) return { why: 'origin does not read from and push to one and the same address here' };
    // By its name, as the push will: git may read a written-out address as another remote's name, or rewrite it once more.
    const heads = await run(['ls-remote', 'origin', 'refs/heads/*']);
    if (heads.code !== 0) return { why: 'the remote could not be read' };
    const live = new Map([...(heads.stdout ?? '').matchAll(/^([0-9a-f]{40})\s+refs\/heads\/(\S+)$/gm)].map((m) => [m[2], m[1]] as const));
    const sha = live.get(branch);
    if (!sha) return { why: 'the remote has no branch of that name' };
    const refs = await run(['for-each-ref', `--contains=${sha}`, '--format=%(objectname) %(refname)', 'refs/remotes/origin/']);
    if (refs.code !== 0) return { why: `this clone does not have its commit ${sha.slice(0, 8)}` };
    for (const m of (refs.stdout ?? '').matchAll(/^([0-9a-f]{40}) refs\/remotes\/[^/\s]+\/(\S+)$/gm)) {
      if (m[2] !== branch && live.get(m[2]) === m[1] && !isSafetyCopy(m[2]) && !/^(?:rescue|backup|ff-backup|ff-saved)/i.test(m[2])) return { sha, on: m[2] };
    }
    return { why: `no other pushed branch this clone knows as it stands on the remote contains its commit ${sha.slice(0, 8)} (a squash, a rebase or a cherry-pick makes new commits, which do not count)` };
  } catch {
    return { why: 'git could not be run' };
  }
}

/**
 * The whole of a command that deletes one rescue branch. Nothing may stand beside it: another command could move the branch
 * the proof rests on, or change where the push goes, between the proof (read before the command runs) and the delete.
 */
const rescueDelete = (platform?: NodeJS.Platform) => new RegExp(String.raw`^\s*(?:cd[ \t]+${fullPath(platform)}[ \t]*&&[ \t]*)?git[ \t]+(?:-C[ \t]+${fullPath(platform)}[ \t]+)?push[ \t]+origin[ \t]+--delete[ \t]+(?:refs/heads/)?(rescue/[\w./-]+)\s*$`);

/** w11653: a delete of the session's own rescue branch: what the proof says, or undefined for any other delete. */
function ownRescueDelete(ctx: ShellContext | undefined, deleted: string, dir: string | undefined): { sha: string } | { refused: string } | undefined {
  const branch = deleted.replace(/^refs\/heads\//, '');
  if (!isSafetyCopy(branch)) return undefined;
  const form = `A worker may delete its own rescue branch once its commits are on another pushed branch, and only so: \`git fetch origin\` as a command of its own first (the proof is read before a command runs), then \`git push origin --delete refs/heads/rescue/<name with your session id${ctx?.session ? ` ${ctx.session}` : ''}>\` as the whole command, with at most \`cd <full path> &&\` before it or \`git -C <full path>\` (forward slashes, no space and no \`..\`, on Windows from the drive: \`F:/...\`) (w11653). Otherwise leave it: it costs nothing.`;
  if (!ownRescueBranch(branch, ctx?.session)) return { refused: form };
  const pointed = Object.entries({ ...process.env, ...ctx?.env }).some(([k, v]) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR)$/i.test(k) && v);
  if (pointed || rescueDelete(ctx?.platform).exec(ctx?.whole ?? '')?.[1] !== branch) return { refused: form };
  const url = dir && ctx ? now(ctx.remotes(dir))?.get('origin') : undefined;
  if (!dir || !url || !ctx?.rescueProof) return { refused: `The remote could not be read from here. ${form}` };
  const proof = now(ctx.rescueProof(dir, url, branch));
  if (!proof) return { refused: `Not deleted: there is no proof. ${form}` };
  return 'why' in proof ? { refused: `Not deleted: ${proof.why}. ${form}` } : { sha: proof.sha };
}

/** w6815: one remote branch delete a shell command makes: by `git push` (its remote, in dir) or the GitHub API (its repo). */
export interface BranchDelete {
  route: 'git push' | 'gh api';
  dir?: string;
  remote?: string;
  repo?: string;
  branch: string;
  /** The commit the branch pointed at, when the check already read it from the remote. */
  sha?: string;
}

/**
 * w6815: git push's options as git reads them. git takes any unique prefix of a long option (`--dele` is --delete, `--mirr`
 * --mirror); a prefix several options share is refused by git itself, so refusing it here costs nothing. In a short cluster
 * `-o` takes the rest of the word as its value (`-od` is `-o d`, not -d), or the next word. `values` are the indexes of the
 * words that are an option's value, not a refspec.
 */
export function readPushArgs(words: readonly string[]): { deleting: boolean; force: boolean; blocked?: string; values: Set<number> } {
  const out: { deleting: boolean; force: boolean; blocked?: string; values: Set<number> } = { deleting: false, force: false, values: new Set() };
  const prefix = (w: string, full: string, min: number) => w.length >= min && full.startsWith(w);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (out.values.has(i)) continue;
    if (w === '--') break;
    if (w.startsWith('--')) {
      const name = w.split('=')[0];
      if (prefix(name, '--delete', 4)) out.deleting = true;
      if (prefix(name, '--force', 3)) out.force = true;
      if (['--mirror', '--all', '--branches', '--prune'].some((o) => prefix(name, o, 3))) out.blocked ??= w;
      if (!w.includes('=') && ['--push-option', '--repo', '--receive-pack', '--exec', '--recurse-submodules'].some((o) => prefix(name, o, 4))) out.values.add(i + 1);
    } else if (/^-[^-]/.test(w)) {
      for (let j = 1; j < w.length; j++) {
        if (w[j] === 'o') {
          if (j === w.length - 1) out.values.add(i + 1);
          break;
        }
        if (w[j] === 'd') out.deleting = true;
        if (w[j] === 'f') out.force = true;
      }
    }
  }
  return out;
}

/**
 * w6815: what a `git push` delete of `name` removes on the remote. A full refs/heads/<branch> names that branch. A plain
 * name is resolved by git on the remote, where it deletes a TAG of that name when no branch has it: so the remote's refs are
 * read (git ls-remote), and the delete passes only when the name is a branch there and nothing else (no tag, no other ref).
 * A string is the refusal; otherwise the branch's sha, when read.
 */
function remoteBranchOf(ctx: ShellContext | undefined, name: string, remote: string, dir: string | undefined): string | { sha?: string } {
  if (/^refs\/heads\//i.test(name)) return {};
  const fix = `Write the full name instead: git push ${remote} --delete refs/heads/${name}.`;
  const url = (dir && ctx ? now(ctx.remotes(dir))?.get(remote) : undefined) ?? (/[/:\\]/.test(remote) ? remote : undefined);
  if (!url || !ctx?.remoteRefs) return `Deleting "${name}" is refused: the remote could not be read to check that it is a branch and not a tag. ${fix}`;
  const want = [`refs/heads/${name}`, `refs/tags/${name}`, `refs/${name}`, `refs/remotes/${name}`];
  const refs = now(ctx.remoteRefs(url, want));
  if (!refs) return `Deleting "${name}" is refused: the remote could not be read to check that it is a branch and not a tag. ${fix}`;
  if (refs.has(want[1])) return `Deleting "${name}" is refused: the remote has a tag of that name, and a push delete would remove the tag. Tags are never deleted from a sandbox.`;
  if (refs.has(want[2]) || refs.has(want[3])) return `Deleting "${name}" is refused: the name matches another ref on the remote, not only a branch. ${fix}`;
  const sha = refs.get(want[0]);
  if (!sha) return `Deleting "${name}" is refused: the remote has no branch of that name (a delete would fail, or match something else). ${fix}`;
  return { sha };
}

/**
 * w6815: the refs among `refs` a remote has, with their shas (`git ls-remote <url> <refs>`, 10 s at most), or undefined when
 * the remote cannot be read.
 */
export async function lsRemoteRefs(url: string, refs: string[], env?: Record<string, string | undefined>): Promise<Map<string, string> | undefined> {
  try {
    const r = await gitOffThread(['ls-remote', url, ...refs], { bin: trustedGit(), pre: TRUSTED_GIT, timeoutMs: 20_000, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
    if (r.code !== 0) return undefined;
    const out = new Map<string, string>();
    for (const m of (r.stdout ?? '').matchAll(/^([0-9a-f]{40})\s+(\S+)$/gm)) if (refs.includes(m[2])) out.set(m[2], m[1]);
    return out;
  } catch {
    return undefined;
  }
}

/**
 * w6815: the repo and branch of `gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<branch>` with no body, or undefined
 * (another endpoint, or a field or --input that makes it more than a delete). The repo is undefined for {owner}/{repo},
 * which gh fills from the directory's repo. Exported for tests.
 */
export function ghApiBranchDelete(raw: readonly string[], lower: readonly string[]): { repo?: string; branch: string } | undefined {
  if (lower.some((w) => ['-f', '-F', '--field', '--raw-field', '--input'].includes(w) || w.startsWith('--field=') || w.startsWith('--raw-field=') || w.startsWith('--input=')) || raw.includes('-F')) return undefined;
  const refs = raw.map((w) => /^(?:https:\/\/api\.github\.com)?\/?repos\/([^/\s]+)\/([^/\s]+)\/git\/refs\/heads\/([^?#\s]+)$/i.exec(w)).filter((m) => !!m);
  if (refs.length !== 1) return undefined;
  const [, owner, name, b] = refs[0];
  let branch: string;
  try {
    branch = decodeURIComponent(b);
  } catch {
    branch = b;
  }
  return { repo: owner.includes('{') || name.includes('{') ? undefined : `${owner}/${name}`, branch };
}

/**
 * w6815: the commit a remote branch points at before it is deleted, for the audit line: `git ls-remote <url>
 * refs/heads/<branch>`, 10 s at most. The URL is the remote's (git remote -v in dir) or https://github.com/<owner>/<repo>.git.
 * Undefined when it cannot be read; the delete still runs (the audit never refuses).
 */
export async function branchSha(url: string, branch: string, env?: Record<string, string | undefined>): Promise<string | undefined> {
  try {
    const r = await gitOffThread(['ls-remote', url, `refs/heads/${branch}`], { bin: trustedGit(), pre: TRUSTED_GIT, timeoutMs: 20_000, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
    return /^([0-9a-f]{40})\s/m.exec(r.stdout ?? '')?.[1];
  } catch {
    return undefined;
  }
}

/** Repos whose history is public, and the identity commits to them should carry (config publicGitIdentity). */
export interface PublicIdentity {
  repos: string[];
  name?: string;
  email?: string;
  /** Author and committer emails of the commits a push from `dir` to `remote` would publish. Default: git log. */
  pushedEmails?: (dir: string, remote: string, srcs: string[]) => Maybe<string[] | undefined>;
  /** Whether GitHub reports a repo ("github.com/owner/name") as public. Default: repoIsPublic (gh, cached). */
  isPublic?: (key: string) => Maybe<boolean | undefined>;
}

export const isNoreplyEmail = (email: string) => /@users\.noreply\.github\.com$/i.test(email.trim());

/** The emails on commits reachable from `srcs` that `remote` does not have yet (by its tracking refs). */
export const gitPushedEmails = async (dir: string, remote: string, srcs: string[]): Promise<string[] | undefined> => {
  const not = /[/:\\]/.test(remote) ? '--remotes' : `--remotes=${remote}`;
  const out = await trustedGitOut(['-C', dir, 'log', '--no-show-signature', '--format=%ae%n%ce', ...srcs, '--not', not, '--'], 15_000);
  return out === undefined ? undefined : [...new Set(out.split('\n').map((l) => l.trim()).filter(Boolean))];
};

/** What checkShell throws when a lookup has not answered yet; checkShellAsync waits for it and checks again. */
class Pending {
  readonly wait: Promise<unknown>;
  constructor(wait: Promise<unknown>) {
    this.wait = wait;
  }
}

const isThenable = (v: unknown): v is Promise<unknown> => !!v && typeof (v as { then?: unknown }).then === 'function';

/** A lookup's value, or (still running) a Pending for checkShellAsync. checkShell itself stays synchronous. */
function now<T>(v: Maybe<T>): T {
  if (isThenable(v)) throw new Pending(v);
  return v as T;
}

/** A lookup that answers each set of arguments once per check: a pending answer, then the value itself once it is in. */
function settled<A extends unknown[], R>(f: (...a: A) => Maybe<R>, seen: Map<string, unknown>, tag: string): (...a: A) => Maybe<R> {
  return (...a) => {
    const k = `${tag}\0${JSON.stringify(a)}`;
    if (!seen.has(k)) {
      const r = f(...a);
      seen.set(k, isThenable(r) ? r.then((v) => (seen.set(k, v), v), () => (seen.set(k, undefined), undefined)) : r);
    }
    return seen.get(k) as Maybe<R>;
  };
}

/** The same context, each of its lookups answering a question once: the readings of one command (w11665) ask it again. */
function askingOnce(ctx: ShellContext): ShellContext {
  const seen = new Map<string, unknown>();
  const pub = ctx.publicIdentity;
  return {
    ...ctx,
    remotes: settled(ctx.remotes, seen, 'remotes'),
    ...(ctx.remoteRefs ? { remoteRefs: settled(ctx.remoteRefs, seen, 'remoteRefs') } : {}),
    ...(ctx.rescueProof ? { rescueProof: settled(ctx.rescueProof, seen, 'rescueProof') } : {}),
    ...(ctx.noRepo ? { noRepo: settled(ctx.noRepo, seen, 'noRepo') } : {}),
    ...(ctx.prBase ? { prBase: settled(ctx.prBase, seen, 'prBase') } : {}),
    ...(ctx.evidence ? { evidence: settled(ctx.evidence, seen, 'evidence') } : {}),
    ...(pub ? { publicIdentity: { ...pub, pushedEmails: settled(pub.pushedEmails ?? gitPushedEmails, seen, 'emails'), isPublic: settled(pub.isPublic ?? ((k: string) => repoIsPublic(k)), seen, 'public') } } : {}),
  };
}

/** The folders, remotes and pull requests one command may make the check look up, one after another. */
const MAX_LOOKUPS = 100;
const TOO_MANY_LOOKUPS = `This command names more than ${MAX_LOOKUPS} folders, remotes or pull requests to look up, more than the check reads for one command (w11665), so it is refused unread. Split it into several commands of at most ${MAX_LOOKUPS / 2} each; every part is then judged as usual.`;

/**
 * w6237: checkShell with lookups that answer later (the guard's own git, gh and python, all on the probe thread). A lookup
 * not in yet stops the check with a Pending; it is awaited and the check runs again, with every answer so far kept, until
 * it ends. The portal's loop is never held: the guard runs on every shell command of every agent.
 */
export async function checkShellAsync(command: string, ctx?: ShellContext): Promise<string | undefined> {
  if (!ctx) return checkShell(command);
  const c = askingOnce(ctx);
  for (let round = 0; ; round++) {
    try {
      if (c.deletes) c.deletes.length = 0;
      return checkShell(command, c);
    } catch (e) {
      if (!(e instanceof Pending)) throw e;
      if (round >= MAX_LOOKUPS) return TOO_MANY_LOOKUPS;
      await e.wait;
    }
  }
}

/** Why a push to a public repo is refused (a commit with a private email), or undefined. */
function checkPublicIdentity(ctx: ShellContext | undefined, remote: string, srcs: string[], dir: string | undefined): string | undefined {
  const pub = ctx?.publicIdentity;
  if (!pub || !dir) return undefined;
  const url = now(ctx!.remotes(dir))?.get(remote) ?? (/[/:\\]/.test(remote) ? remote : undefined);
  if (!url) return undefined;
  const target = repoKey(url);
  const listed = pub.repos.some((r) => repoKey(r) === target);
  if (!listed && !/^github\.com\/[\w.-]+\/[\w.-]+$/i.test(target)) return undefined;
  const emails = now((pub.pushedEmails ?? gitPushedEmails)(dir, remote, srcs));
  const bad = (emails ?? []).filter((e) => !isNoreplyEmail(e) && e.toLowerCase() !== pub.email?.trim().toLowerCase());
  if (!bad.length) return undefined;
  // Only now ask GitHub (cached): most pushes carry no private email at all.
  if (!listed && now((pub.isPublic ?? repoIsPublic)(target)) !== true) return undefined;
  const name = pub.name ?? '<your name>';
  const email = pub.email ?? '<id>+<login>@users.noreply.github.com';
  return `This push publishes commits with the email(s) ${bad.join(', ')} to ${target}, whose history is public. Commit as the public identity instead: in this clone run git config user.name "${name}" and git config user.email "${email}", then rewrite your unpushed commits with git rebase -r @{u} --exec "git commit --amend --no-edit --reset-author" and push again.`;
}

/**
 * `p` with the variables the worker's shell has filled in ($VAR, ${VAR}, $env:VAR, %VAR%, a leading ~), or undefined when one is
 * unset or the text runs a command ($(...), backticks). Names match without regard to case (Windows). Exported for tests.
 */
export function expandVars(p: string, env: ShellEnv | undefined): string | undefined {
  if (!/[$~%`]/.test(p)) return p;
  if (!env || /`|\$\(/.test(p)) return undefined;
  const get = (name: string) => env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? ''] || undefined;
  let bad = false;
  const val = (name: string) => get(name) ?? ((bad = true), '');
  let q = p.replace(/^~(?=[\\/]|$)/, () => get('HOME') ?? get('USERPROFILE') ?? ((bad = true), ''));
  q = q.replace(/\$\{(\w+)\}|\$env:(\w+)|\$(\w+)|%(\w+)%/gi, (_m, a, b, c, d) => val(a ?? b ?? c ?? d));
  return bad || /[$`]|^~/.test(q) ? undefined : q;
}

/** Stands for a space in a quoted folder, so the text reading keeps the folder in one word (withDirSpaces, resolveDir). */
const DIR_SPACE = '\uE020';
const DIR_ARG = /((?:^|[\s;&|({])(?:cd|pushd|chdir|set-location|sl|push-location)\s+|\sgit\s+-C\s+|^git\s+-C\s+)(["'])((?:[/~.\w]|[a-zA-Z]:[\\/])(?:[^"'`$;&|<>()\n\\]|\\(?=[\w. ]))*)\2(?=[\s;&|)]|$)/gi;
/** w11665: a command that parses, with the spaces in a quoted `cd` or `git -C` folder kept in its word. */
const withDirSpaces = (command: string, ps: boolean): string =>
  command.replace(DIR_ARG, (m, lead: string, q: string, dir: string) => (/ -/.test(dir) || !dir.includes(' ') ? m : `${lead}${q}${(ps ? dir.replace(/\\/g, '/') : dir).replace(/ /g, DIR_SPACE)}${q}`));

/** Where a `cd` / `git -C` argument lands, or undefined when that cannot be known from the text. */
function resolveDir(base: string | undefined, p: string | undefined, env?: ShellEnv, ps = false): string | undefined {
  p = p?.replaceAll(DIR_SPACE, ' ');
  if (ps) return powershellDir(base, p, env);
  if (!p || p.startsWith('-')) return undefined;
  const e = expandVars(p, env);
  if (e === undefined) return undefined;
  const q = /^\/[a-zA-Z]\//.test(e) ? `${e[1]}:${e.slice(2)}` : e; // Git Bash /c/x -> c:/x
  if (/^[a-zA-Z]:[\\/]/.test(q) || q.startsWith('/')) return q;
  if (q === '.') return base;
  return base ? path.join(base, q) : undefined;
}

/** A URL without its credentials, for a message ("https://user:token@host/x" -> "https://host/x"). */
const plainUrl = (u: string) => u.replace(/^([a-z+]+:\/\/)[^@/]*@/i, '$1');

/**
 * Where a push to `remote` (a remote name in `dir`, or a URL) goes, for the master/main rule: whether it is the game repo, and what
 * the guard saw. Unknown counts as the game repo (`known: false`), and `saw` then says why it could not tell. `lost` is the text of a
 * `cd` / `git -C` target that could not be followed.
 */
function pushTarget(ctx: ShellContext | undefined, remote: string | undefined, dir: string | undefined, lost?: string): { game: boolean; known: boolean; saw: string; key?: string } {
  const unknown = (saw: string) => ({ game: true, known: false, saw });
  if (!ctx?.gameRepos.length) return unknown('no game repo is configured here, so every master/main push counts as the game repo\'s');
  if (!remote) return unknown('the push names no remote before the branch (write `git push <remote> <branch>`)');
  const game = new Set(ctx.gameRepos.map(repoKey));
  if (/[/:\\]/.test(remote)) {
    const key = repoKey(plainUrl(remote));
    return { game: game.has(key), known: true, saw: `it pushes to ${key}`, key };
  }
  if (!dir) return unknown(`remote ${remote} could not be read: the directory it runs in could not be followed${lost ? ` (\`${lost}\` has a variable the shell does not have, or runs a command)` : ' (no directory is known for it)'}`);
  const remotes = now(ctx.remotes(dir));
  if (!remotes) return unknown(`remote ${remote} could not be read: ${unreadWhy(ctx, dir, `${dir} is not a git repo`)}`);
  const url = remotes.get(remote);
  if (!url) return unknown(`remote ${remote} could not be read: ${dir} has remotes ${[...remotes].map(([n, u]) => `${n}=${plainUrl(u)}`).join(', ') || '(none)'}`);
  const key = repoKey(plainUrl(url));
  return { game: game.has(key), known: true, saw: `remote ${remote} of ${dir} is ${key}`, key };
}

/** Git's global options that take their value as the next word, lowercased like the words they are matched against (`git -C <dir> push`, `git -c k=v push`). */
const GIT_GLOBAL_WITH_VALUE = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

/**
 * w4533: the index of `push` when the git subcommand is push (`git push`, `git -C x -c k=v push`), else -1. Only git's own
 * global options may stand between `git` and `push`: `git stash push -m w4528` is a stash, not a push, and its message
 * was once read as the push's remote.
 */
export function gitPushAt(lower: readonly string[]): number {
  const g = lower.findIndex((x) => x === 'git' || x.endsWith('/git') || x.endsWith('git.exe') || x.endsWith('\\git'));
  if (g < 0) return -1;
  let i = g + 1;
  while (i < lower.length && lower[i].startsWith('-')) i += GIT_GLOBAL_WITH_VALUE.has(lower[i]) ? 2 : 1;
  return lower[i] === 'push' ? i : -1;
}

/** w11665: why a push whose branches or remote xargs or parallel fills in is refused: they are in no text the check can read. */
const pushFromInput = (args: readonly string[]): string | undefined =>
  args.some((w) => w.includes(FROM_INPUT))
    ? 'git push with a branch or remote that xargs or parallel fills in is refused (w11665): the check cannot read which branch it pushes or deletes. Write the names out: `git push origin --delete <branch> <branch>`.'
    : undefined;

const PUSH_AIM = 'The shell returns to your sandbox after every command: to push another repo (Final-Factory/ffbox master is pushed straight, docs/ffbox.md), name its clone in the same command, `cd <clone> && git push origin HEAD:master` (a path, or one under $TMPDIR), or push to its URL.';

/** w11588: the form the repo guard reads in every shell, for its refusals of a target it could not read. */
const PLAIN_FORM =
  'The form this check reads: `cd <full path of the clone>; ff-pr merge <N>`, with the path written out as the first command (git and gh the same way). For a repository this worker may change, a retry in this form is the intended route, not a way around this check.';
/** w11598: the same, for a refused command that names an ffu slot. */
const FFU_FORM =
  'The form this check reads for your own ffu slot: `eval "$(ffu-slot where)"; cd "${FFU_DIR:?no ffu slot}" || exit 1; git push origin HEAD` (ff-pr and gh the same way), as the first lines of the command, exactly as written, with nothing else that sets FFU_DIR, and only while you hold a slot (`ffu-slot where` shows it). Or write the path out: `cd <the FFU_DIR it prints>; git push origin HEAD`. For a repository this worker may change, a retry in this form is the intended route, not a way around this check.';
/** The same, for a `gh api` endpoint. */
const API_FORM =
  'The form this check reads: `gh api "repos/<owner>/<repo>/<path>"` with the owner and repository written out, or in Bash set by a plain assignment before it in the same command: `R=<owner>/<repo>; gh api "repos/$R/<path>"`, with only plain assignments and simple commands (cd, echo, cat, git, gh) before the call; a read may stand alone in brackets, `(gh api "repos/$R/<path>") &` (w11666). Any other variable may stand only later in the path of a read (in double quotes in Bash) and nowhere else in the call; otherwise write out the whole path of a write. A header goes in as text, `gh api -H "Accept: <type>" "repos/<owner>/<repo>/<path>"`, or in Bash from a plain assignment of its own just before: `H=\'Accept: <type>\'; gh api -H "$H" "repos/<owner>/<repo>/<path>"` (w11653). For a repository this worker may change, a retry in this form is the intended route, not a way around this check.';

/**
 * w8934: why this worker may not run `what` against an owner-only repo (ShellContext.ownerOnly), else undefined. `named` is
 * what the command names: a git remote's name, a URL or path, or (gh) owner/name; a remote name is read in `dir`. With
 * nothing named, every push remote of `dir` counts: git may push to the branch's upstream or pushDefault, and gh picks
 * among them. A target that cannot be read counts as owner-only, for a worker that may not change one.
 */
function ownerOnlyRefusal(ctx: ShellContext | undefined, what: string, named: string | undefined, dir: string | undefined, lost: string | undefined, gh = false): string | undefined {
  const only = new Set((ctx?.ownerOnly ?? []).map(repoKey));
  if (!ctx || !only.size) return undefined;
  if (named?.includes('$') || named?.includes('%')) return `${what} \`${named}\` (a variable the check cannot read) is refused for this worker (w8934): it might be FF Factory's own repository, which only an owner's worker changes. Name the remote or repository as written${/\bgh pr edit\b/.test(what) ? ': `gh pr edit <number> -R <owner>/<repo> --body-file <file>`' : ''}. ${PLAIN_FORM}`;
  if (named && (gh || /[/:\\]/.test(named))) {
    const key = repoKey(gh ? named : plainUrl(named));
    // Also by its owner and name on any host (an IP address of github.com, a proxy).
    const tail = (k: string) => k.replace(/\/+$/, '').split(/[/:]/).slice(-2).join('/');
    const hit = only.has(key) ? key : [...only].find((k) => tail(k) === tail(key));
    return hit ? ownerOnlyWhy(hit, what) : undefined;
  }
  const remotes = dir ? now(ctx.remotes(dir)) : undefined;
  if (!remotes) {
    if (dir && ctx.unread?.(dir)?.busy) return `${what} is refused for now (w8934): ${unreadWhy(ctx, dir, '')}. Until git answers, this check cannot tell which repository it would change. If it still fails after a few tries, end your turn with this message as what blocks you.`;
    const why = dir ? unreadWhy(ctx, dir, `${dir} is not a git repo it could read`) : lost ? `\`${lost}\` ${/[$%`~(]/.test(lost) ? 'has a variable the shell does not have, or runs a command' : 'is not a path it could follow'}` : 'no directory is known for it';
    return `${what} a repository this check could not read (${why}) is refused for this worker (w8934): it might be FF Factory's own, which only an owner's worker changes. Run it in the clone itself, or name the repository (a URL, or gh -R <owner>/<repo>). ${PLAIN_FORM}`;
  }
  // A remote name the folder does not have (one this same command adds, say) is refused: its URL cannot be read.
  if (named && !remotes.has(named)) return `${what} \`${named}\`, a remote ${dir} does not have, is refused for this worker (w8934): its URL cannot be read, and it might be FF Factory's own repository, which only an owner's worker changes.`;
  const urls = named ? [remotes.get(named)].filter((u): u is string => !!u) : [...remotes.values()];
  const hit = urls.map((u) => repoKey(plainUrl(u))).find((k) => only.has(k));
  return hit ? ownerOnlyWhy(hit, what) : undefined;
}

/** w8934: gh's commands that change a repository, a PR or its CI, refused on an owner-only repo for a worker that may not change one. */
const GH_REPO_WRITES = new Set([
  'pr create', 'pr merge', 'pr edit', 'pr close', 'pr reopen', 'pr ready', 'pr review',
  'repo edit', 'repo rename', 'repo archive', 'repo unarchive', 'repo delete', 'repo sync',
  'release create', 'release edit', 'release delete', 'release upload',
  'workflow run', 'workflow enable', 'workflow disable', 'run rerun', 'run cancel', 'run delete',
  'secret set', 'secret delete', 'variable set', 'variable delete', 'cache delete',
]);

/**
 * w8934: gh's commands outside GH_REPO_WRITES that still change a repository or what runs in it: a deploy key (a push
 * credential), an issue or a label, a branch update, a comment. Judged against the owner-only repos like GH_REPO_WRITES.
 */
const GH_MORE_WRITES = new Set([
  'repo create', 'repo fork',
  'pr update-branch', 'pr comment', 'pr lock', 'pr unlock', 'pr new', 'pr revert',
  'issue create', 'issue new', 'issue edit', 'issue close', 'issue reopen', 'issue delete', 'issue transfer', 'issue lock', 'issue unlock', 'issue pin', 'issue unpin', 'issue comment', 'issue develop',
  'label create', 'label edit', 'label delete', 'label clone',
  'release new', 'release delete-asset', 'secret remove', 'variable remove',
]);
// 'repo deploy-key', 'repo autolink' and 'repo set-default' are judged by their next word (ghWrites): their list and view read.
/** w8934: gh commands that make a new command name the guard cannot read (an alias, an extension): refused outright. */
const GH_NEW_COMMANDS = ['alias set', 'alias import', 'extension install', 'extension create', 'extension upgrade'];
/** `cd "$(git rev-parse --show-toplevel)"`: the top of the same clone, so the same remotes. */
const TOPLEVEL_CD = /\b(cd|pushd)\s+["']?\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)["']?/i;
/** Wrapper words a member-driven worker's command may start with; the strict pass reads past them. */
const STRICT_WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'command', 'exec', 'nice', 'xargs', 'then', 'do', 'else', '!', 'builtin', 'if', 'while', 'until', 'elif', '&', 'call', 'start', 'start-process', 'invoke-expression', 'iex']);
/** gh's flags that take a value, so the command's words are read past them. */
const GH_VALUE_FLAGS = new Set(['-r', '--repo', '--hostname']);
/** gh api's flags that take a value. */
const GH_API_VALUE_FLAGS = new Set(['-x', '--method', '-h', '--header', '-f', '--raw-field', '--field', '--input', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);

/**
 * w8934: the text a member-driven worker's command runs as, with quotes, backslashes and grouping taken out, so `g""h`,
 * `\gh`, `(gh ...)`, `$(gh ...)`, `{ gh ...; }` and `sh -c "gh ..."` read as plain commands. Text arguments (a PR body,
 * a commit message) are blanked first, so words in them stay data.
 */
function strictText(command: string, blank: (cmd: string) => string): string {
  return blank(command)
    .replace(TOPLEVEL_CD, '$1 .')
    .replace(/\$\(|`|[()]|(?<=^|\s)[{}](?=\s|;|$)/g, ' ; ')
    .replace(/['"\\]/g, '')
    .replace(/\r/g, '');
}

/** The folder `env -C <dir>` or `env --chdir=<dir>` runs a command in, if a piece of a command has one. */
function envFolder(seg: string | readonly string[]): string | undefined {
  if (typeof seg === 'string') return /(?:^|\s)env\s+(?:\S+\s+)*?(?:-C\s*|--chdir[=\s]+)(\S+)/.exec(seg)?.[1];
  const at = seg.findIndex((w) => baseWord(w) === 'env');
  if (at < 0) return undefined;
  for (let i = at + 1; i < seg.length && (seg[i].startsWith('-') || /^\w+=/.test(seg[i])); i++) {
    if (seg[i] === '-C' || seg[i] === '--chdir') return seg[i + 1];
    const m = /^(?:-C|--chdir=)([\s\S]+)$/.exec(seg[i]);
    if (m) return m[1];
    if (seg[i] === '-u' || seg[i] === '--unset') i++;
  }
  return undefined;
}

/** The words of a simple command with its leading wrappers, shell `-c` and environment assignments read past. */
function strictWords(seg: string | readonly string[], env: ShellEnv): string[] {
  const words = typeof seg === 'string' ? seg.trim().split(/\s+/).filter(Boolean) : [...seg];
  for (;;) {
    const w = (words[0] ?? '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    const assign = /^(\w+)=(.*)$/.exec(words[0] ?? '');
    if (assign) {
      env[assign[1]] = assign[2];
      words.shift();
    } else if (w === 'export' || w === 'set' || w === '$env:gh_repo') words.shift();
    else if (STRICT_WRAPPERS.has(w) || SHELL_WRAPPERS.has(w)) {
      words.shift();
      // cmd's `/c` is an option, `/usr/bin/git` the program.
      while (words[0]?.startsWith('-') || /^\/+[^/\\]*$/.test(words[0] ?? '')) {
        const opt = words.shift()!.toLowerCase();
        // `xargs -r git push`: -r takes no value there. `sudo -u git git push`: it does.
        const program = COMMAND_WORDS.test(baseWord((words[0] ?? '').toLowerCase())) && !COMMAND_WORDS.test(baseWord((words[1] ?? '').toLowerCase()));
        if (PREFIX_OPTION_VALUES.has(opt) && !/^-c$|^-command$|^\/c$/.test(opt) && words.length > 1 && !program) words.shift();
      }
    } else break;
  }
  // PowerShell's `$env:GH_REPO = 'x'`.
  if (/^\$env:gh_repo$/i.test(words[0] ?? '') && words[1] === '=') env.GH_REPO = words[2] ?? '';
  return words;
}

/** gh's command words (`pr merge`) and its -R/--repo value, wherever the flag stands. */
function ghCommand(words: string[]): { sub: string; group: string; repo?: string; rest: string[] } {
  const rest: string[] = [];
  let repo: string | undefined;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    const lw = w.toLowerCase();
    if (lw === '-r' || lw === '--repo') repo = words[++i];
    else if (/^-r.+/i.test(w) && !w.startsWith('--')) repo = w.slice(2).replace(/^=/, '');
    else if (lw.startsWith('--repo=')) repo = w.slice('--repo='.length);
    else if (GH_VALUE_FLAGS.has(lw)) i++;
    else rest.push(w);
  }
  const pos = rest.filter((w) => !w.startsWith('-')).map((w) => w.toLowerCase());
  return { group: pos[0] ?? '', sub: pos.slice(0, 2).join(' '), repo, rest };
}

/** A `gh api` call taken apart: its endpoint (the one word that is no flag's), what it sends, and the words no flag takes. */
interface GhApiCall {
  /** The method it asks for, with a method-override header's over the flag's. */
  method?: string;
  writes: boolean;
  fields: string[];
  graphqlFile: boolean;
  pos: string[];
  /** The endpoint without its host, percent-decoded, `.` and `..` resolved as the server would. */
  endpoint: string;
}

/** `args`: the words after `gh api`. */
function ghApiCall(args: string[]): GhApiCall {
  let method: string | undefined;
  let override: string | undefined;
  let body = false;
  let graphqlFile = false;
  const fields: string[] = [];
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (!w.startsWith('-') || w === '-') {
      pos.push(w);
      continue;
    }
    const lw = w.toLowerCase();
    const eq = lw.indexOf('=');
    let flag = lw;
    let value: string | undefined;
    if (lw.startsWith('--') && eq > 0) [flag, value] = [lw.slice(0, eq), w.slice(eq + 1)];
    else if (!lw.startsWith('--')) {
      // A cluster of short flags (`-iX PUT`, `-iXPUT`): the first that takes a value takes the rest, or the next word.
      let j = 1;
      while (j < lw.length && !'xhfqtp'.includes(lw[j])) j++;
      flag = `-${lw[j] ?? lw[1] ?? ''}`;
      if (j < lw.length) value = w.slice(j + 1).replace(/^=/, '') || (args[++i] ?? '');
    } else if (GH_API_VALUE_FLAGS.has(flag)) value = args[++i] ?? '';
    if (flag === '-x' || flag === '--method') method = (value ?? '').toUpperCase();
    else if (flag === '-h' || flag === '--header') {
      const m = /^\s*x-(?:http-)?method(?:-override)?\s*:\s*(\S*)/i.exec(value ?? '');
      if (m) override = m[1].toUpperCase() || 'OVERRIDE';
    } else if (['-f', '--raw-field', '--field'].includes(flag)) {
      body = true;
      fields.push(value ?? '');
      if (/^query=@/i.test(value ?? '')) graphqlFile = true;
    } else if (flag === '--input') {
      body = true;
      graphqlFile = true;
    }
  }
  const reads = (m: string) => m === 'GET' || m === 'HEAD';
  const asked = method ?? (body ? 'POST' : 'GET');
  let ep = (pos[0] ?? '').replace(/^https?:\/\/(?:[^@/]*@)?api\.github\.com\.?(?::\d+)?/i, '').replace(/[?#].*$/, '');
  try {
    ep = decodeURIComponent(ep);
  } catch {
    // as written
  }
  // `.` and `..` segments resolved as the server would (`repos/x/../Final-Factory/...`).
  const parts: string[] = [];
  for (const part of ep.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part.replace(/[?#].*$/, ''));
  }
  return { method: override && !reads(override) ? override : method, writes: !reads(asked) || (!!override && !reads(override)), fields, graphqlFile, pos, endpoint: parts.join('/') };
}

/** gh's flags that take no value, on the commands that write. */
const GH_SWITCHES = /^--(?:squash|merge|rebase|auto|admin|delete-branch|disable-auto|draft|fill(?:-first|-verbose)?|web|undo|approve|request-changes|comment|edit-last|delete-last|yes|remove-milestone|no-maintainer-edit|dry-run|editor|failed|debug|force|private|public|internal|prerelease|latest|generate-notes|cleanup-tag|clobber|verify-tag)$/;

/** gh writes that take several names (files, issues): a variable in double quotes among them is one of those. */
const GH_MANY = /^(?:release (?:upload|create|new|delete-asset)|issue edit)$/;
/** gh writes that take no name: a variable there is a flag. */
const GH_NONE = /^(?:pr|issue) (?:create|new)$/;
let shownFor: { command: string; shown: boolean } | undefined;
/** Whether a value the command shows holds -R or --repo. Asked for each write of a command: worked out once. */
function showsRepoFlag(command: string): boolean {
  if (shownFor?.command !== command)
    shownFor = { command, shown: /(?:(?:^|[\s;(])[$\w:]*\w\s*\+?=|\bset\s+--)(?:[^;\n]*?[\s'"=(])?(?:(?:-[a-zA-Z]*R|--repo)(?![\w-])|-R[\w.-]+\/)/m.test(shownValues(command)) };
  return shownFor.shown;
}

/**
 * w11665: the word of a gh write that could be, or hold, a second -R (the last one counts), or undefined. The first word
 * after the command (the PR's number) and a flag's value may be a variable, unless a value the command shows has the flag.
 */
function hiddenRepoFlag(g: { sub: string; rest: string[] }, bare: ReadonlySet<string>, command: string): string | undefined {
  const shown = showsRepoFlag(command);
  // Two words are the command's own (`pr merge`), the third its number or name.
  const own = GH_NONE.test(g.sub) ? 2 : 3;
  let positional = 0;
  for (const [i, w] of g.rest.entries()) {
    const before = g.rest[i - 1] ?? '';
    const value = before.startsWith('-') && !before.includes('=') && !GH_SWITCHES.test(before) && !(g.sub === 'pr merge' && /^-[smd]+$/.test(before));
    if (w.startsWith('-')) continue;
    if (!value) positional++;
    if (!/\$|^@\w/.test(w)) continue;
    if (!value && positional > own && (bare.has(w) || /^@\w/.test(w) || !GH_MANY.test(g.sub))) return w;
    if (bare.has(w) && (shown || w === FROM_INPUT)) return w;
    if (!value && shown) return w;
  }
  return undefined;
}

/** A ghApiCall as words again, and in lower case: its endpoint, and a field when it sends a body. */
function plainCall(call: GhApiCall): [string[], string[]] {
  const words = ['gh', 'api', ...(call.fields.length || call.graphqlFile ? ['-f', 'x=y'] : []), call.endpoint];
  return [words, words.map((w) => w.toLowerCase())];
}

/** Whether a URL or path in `w` is the REST API's (any case, port or doubled slash), and its path. */
function githubApiPath(w: string): string | undefined {
  // Past a flag's name (`--url=`, PowerShell's `-Uri:`), a scheme, user info, and the host's trailing dot.
  const m = /^(?:-{1,2}[\w-]+[=:])?(?:[a-z]+:\/\/)?(?:[^@/\s]*@)?(?:api|uploads)\.github\.com\.?(?::\d+)?(\/.*)?$/i.exec(w.replace(/^[<'"]+|[>'"]+$/g, ''));
  if (!m) return undefined;
  let p = (m[1] ?? '/').toLowerCase().replace(/[?#].*$/, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep it as written
  }
  // Without its query, and with `.` and `..` segments resolved as the server would.
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part.replace(/[?#].*$/, ''));
  }
  return `/${out.join('/')}`;
}

/**
 * w8934: the strict pass for a worker that may not change an owner-only repo (ShellContext.ownerOnly). checkShell's own
 * rules read the command as written; this one reads it with quotes, wrappers and grouping taken out, and adds what such
 * a worker may not do anywhere: rewrite where a push goes (a remote, a URL rewrite, an alias), make a command the guard
 * cannot read (gh alias, gh extension), push by plumbing (send-pack, http-push) or with a hook of its own, write through
 * the API to a repo it cannot name (`repositories/<id>`, GraphQL by node id), and call the REST API's writes by hand.
 * Reads stay open. Still a seatbelt: docs/github-authority.md, "What this does not stop".
 * With `steps` (w11665, server/shellSteps.ts) it judges those instead of the text's pieces; the rules on the whole text
 * have run by then. `follow` (w11721): and goes back to the folders the shell was in before.
 */
function ownerOnlyStrict(command: string, ctx: ShellContext, steps?: readonly ShellStep[], follow = false): string | undefined {
  const only = ctx.ownerOnly!.map(repoKey);
  const ps = ctx.shell === 'PowerShell';
  const blank = ps ? powershellWithoutText : withoutTextArgs;
  const plain = blank(command);
  const text = strictText(command, blank);
  let env: ShellEnv = ps ? powershellEnv(command, ctx.env) : { ...ctx.env };
  let dir = ctx.cwd;
  let lost: string | undefined;
  const scopes: { dir?: string; lost?: string; env: ShellEnv; trail?: FolderTrail }[] = [];
  let trail = follow ? new FolderTrail(ctx?.shell === 'PowerShell') : undefined;
  const refuse = (what: string) =>
    `${what} is refused for this worker (w8934): it could change where a push or a write goes, or reach FF Factory's own repository, which only a worker every one of whose people is an owner of Final Factory changes. Say so in your report: an owner of Final Factory files it, or takes the request over.`;
  // GraphQL is judged on the command as written (its query is quoted text the strict pass takes apart): a mutation, or a
  // query this check cannot read (from a file, a variable or a command), names its target by node id.
  if (!steps && /\bgraphql\b/i.test(plain) && (/\bmutation\b/i.test(plain) || /query=["']?(?:\$|@)|--input\b/i.test(plain)))
    return refuse('A GraphQL mutation, or a GraphQL query this check cannot read (it can name any repository by node id)');
  // Files that decide where a push goes or what a command runs, written by a redirect or a shell writer.
  const written = /(?:>>?|\btee\b(?:\s+-a)?|\b(?:out-file|set-content|add-content)\b(?:\s+-\w+)*)\s*["']?([^\s"';|&>]+)/gi;
  if (!steps) for (const m of plain.matchAll(written)) if (OWNER_ONLY_FILES.test(m[1].replace(/\\/g, '/'))) return refuse(`Writing ${m[1]}`);
  for (const piece of steps ?? text.split(/&&|\|\||[;|&\n]/)) {
    const step = typeof piece === 'string' ? undefined : piece;
    if (step?.data) continue;
    if (step?.scope === 'open') {
      scopes.push({ dir, lost, env, trail });
      env = { ...env };
      trail = trail?.copy();
      continue;
    }
    if (step?.scope === 'close') {
      ({ dir, lost, env, trail } = scopes.pop()!);
      continue;
    }
    const seg = step?.words ?? (piece as string);
    // `env -C dir` / `env --chdir=dir` run what follows in another folder.
    const envDir = envFolder(seg);
    if (envDir !== undefined) {
      dir = resolveDir(dir, envDir, env, ps);
      lost = dir === undefined ? envDir : undefined;
    }
    // PowerShell's argument lists (`Start-Process gh -ArgumentList 'pr','merge','5'`) are comma-separated.
    const lists = typeof seg === 'string' ? /-(?:argumentlist|args)\b/i.test(seg) : seg.some((w) => /^-(?:argumentlist|args)\b/i.test(w));
    const words = strictWords(!lists ? seg : typeof seg === 'string' ? seg.replace(/,/g, ' ') : seg.flatMap((w) => w.split(/[,\s]+/).filter(Boolean)), env);
    const lower = words.map((w) => w.toLowerCase());
    const head = baseWord(lower[0] ?? '');
    if (trail) {
      const at = trail.move(words, { dir, lost }, (p) => {
        const d = resolveDir(dir, p, env, ps);
        return { dir: d, lost: d === undefined ? p : undefined };
      });
      if (at) {
        ({ dir, lost } = at);
        continue;
      }
    } else if (['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location'].includes(head)) {
      // Past -P/-L and PowerShell's -Path/-LiteralPath.
      const to = words.slice(1).find((w) => !/^-(?:[pl]|path|literalpath)$/i.test(w));
      if (to !== undefined && to !== '.') {
        dir = resolveDir(dir, to, env, ps);
        lost = dir === undefined ? to : undefined;
      }
      continue;
    }
    // A command whose program word is a variable, a splat or a command's output (`$g pr merge`, `$(which gh) pr merge`,
    // `& $gh @a`): the check cannot read it, so with a write's words after it, it is refused.
    const firstCmd = lower.findIndex((w) => COMMAND_WORDS.test(baseWord(w)));
    const firstVerb = lower.findIndex((w) => STRICT_VERBS.has(w));
    const hidden = lower.findIndex((w) => /\$|^@\w/.test(w));
    if (firstVerb >= 0 && hidden >= 0 && hidden < firstVerb && (firstCmd < 0 || hidden < firstCmd)) return refuse(`A command named by \`${words[hidden]}\` (a variable or splat the check cannot read)`);
    // gh's own command words standing first, its program word gone (`$(which gh) pr merge` reads as `pr merge`).
    if (GH_GROUPS.has(head) && firstCmd < 0) {
      const g = ghCommand(['gh', ...words]);
      if (g.group === 'api' || ghWrites(g)) return refuse(`\`${words.slice(0, 2).join(' ')}\` with a program word the check cannot read`);
    }
    // Text-only commands (echo, grep...) take git or gh as data.
    if (TEXT_HEADS.has(head)) continue;
    // Every git, gh, ff-pr and HTTP tool word in the segment, so `timeout 9 gh ...`, `find -exec git push ...`,
    // `git rebase -x git push ...` and `Start-Process gh ...` are read too.
    for (let k = 0; k < words.length; k++) {
      const name = baseWord(lower[k]);
      if (!COMMAND_WORDS.test(name)) continue;
      const r = judgeStrictCommand(ctx, name, words.slice(k), env, dir, lost, only, refuse, command, step?.bare);
      if (r) return r;
    }
  }
  return undefined;
}

/** A program word without its folder or extension: `/usr/bin/gh.exe` reads as `gh`. */
const baseWord = (w: string) => w.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1|sh|js|mjs|ts)$/, '');
/** The program words the strict pass judges. */
const COMMAND_WORDS = /^(?:git|gh|ff-pr|curl|curlie|wget2?|xh|xhs|https?|httpie|invoke-restmethod|invoke-webrequest|irm|iwr|aria2c)$/;
/** Commands whose arguments are text, never run: `grep git push` stays a search. */
const TEXT_HEADS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'head', 'tail', 'less', 'jq', 'select-string', 'write-host', 'write-output', 'wc', 'sort', 'uniq', 'cut', 'diff', 'ls', 'dir', 'test', '[', 'true', 'false', 'read', 'type', 'which', 'where', 'get-command']);
/** Words that make a hidden command word worth refusing: a push, a merge or a gh write group. */
const STRICT_VERBS = new Set(['push', 'merge', 'pr', 'repo', 'api', 'release', 'issue', 'workflow', 'secret', 'variable', 'label', 'ruleset', 'send-pack', 'http-push', 'subtree', 'alias', 'extension', 'codespace', 'agent-task']);
/** gh's command groups. */
const GH_GROUPS = new Set(['pr', 'repo', 'api', 'release', 'issue', 'workflow', 'run', 'secret', 'variable', 'label', 'ruleset', 'cache', 'codespace', 'agent-task', 'alias', 'extension']);
/** git, gh and shell config and hook files that change where a push goes or what runs. */
const OWNER_ONLY_FILES = /(?:^|\/)\.git\/(?:config|hooks\/)|(?:^|\/)\.gitconfig$|(?:^|\/)git\/config$|(?:^|\/)gh\/(?:config|hosts)\.yml$|(?:^|\/)\.git-credentials$/i;
/** git config keys that change where a push goes, what it runs or what a command means. */
const PUSH_CONFIG_KEY = /^(?:alias|url|remote|include|includeif|credential|branch|push)(?:\.|$)|^core\.(?:hookspath|sshcommand|gitproxy|askpass)$/;
/** remote.* keys that only fetch. */
const FETCH_ONLY_KEY = /^remote\.[^.]+\.(?:fetch|tagopt|prune|prunetags|skipdefaultupdate|skipfetchall|promisor|partialclonefilter)$/;
/** Environment variables that change where a git push goes or what it runs. */
const PUSH_ENV = /^GIT_(?:DIR|WORK_TREE|CONFIG\w*|SSH\w*|PROXY_COMMAND|EXEC_PATH|NAMESPACE|ASKPASS)$/;
/** git config's operations that only read. */
const CONFIG_READ_OPS = new Set(['get', 'list', 'get-urlmatch', 'get-color', 'get-colorbool']);
/** git config's flags that take a value. */
const CONFIG_VALUE_FLAGS = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url']);

/** Whether a gh command (ghCommand) changes something, by its two (or three) command words. */
function ghWrites(g: { sub: string; group: string; rest: string[] }): boolean {
  if (GH_REPO_WRITES.has(g.sub) || GH_MORE_WRITES.has(g.sub)) return true;
  const third = g.rest.filter((w) => !w.startsWith('-'))[2]?.toLowerCase() ?? '';
  if (g.sub === 'repo deploy-key' || g.sub === 'repo autolink') return ['add', 'create', 'delete', 'remove'].includes(third);
  if (g.sub === 'repo set-default') return !g.rest.some((w) => /^(?:-v|--view)$/i.test(w));
  return false;
}

/**
 * w11653: which of the seven refusals (docs/github-authority.md, "Safe forms") a reason is, for the log line that counts them.
 * Undefined for every other refusal.
 */
export function refusalKind(reason: string): string | undefined {
  if (/A worker may delete its own rescue branch/.test(reason)) return 'rescue-delete';
  if (/which no session holds/.test(reason)) return 'released-slot';
  if (reason.includes(FFU_FORM)) return 'ffu-dir';
  if (reason.includes(API_FORM)) return 'gh-api-variable';
  if (/\bgh pr edit\b/.test(reason) && reason.includes(PLAIN_FORM)) return 'pr-edit-variable';
  if (/`ff-leftovers end <pid>`/.test(reason)) return 'process-end';
  if (/daemon's folder/.test(reason) && /read/i.test(reason)) return 'daemon-read';
  return undefined;
}

/** w8934: one git, gh, ff-pr or HTTP command in the strict pass, its program word first. */
function judgeStrictCommand(ctx: ShellContext, name: string, words: string[], env: ShellEnv, dir: string | undefined, lost: string | undefined, only: string[], refuse: (what: string) => string, command: string, bare?: ReadonlySet<string>): string | undefined {
  const ps = ctx.shell === 'PowerShell';
  const lower = words.map((w) => w.toLowerCase());
  const pushes = lower.some((w) => /push/.test(w));
  if (name === 'git') {
    if (pushes) {
      const set = Object.keys(env).find((k) => PUSH_ENV.test(k) && env[k] !== undefined && (!(k in (ctx.env ?? {})) || (ps && env[k] !== ctx.env?.[k])));
      if (set) return refuse(`git push with ${set} set`);
    }
    // Read past git's own options to its command.
    let i = 1;
    let gitDir = dir;
    let gitLost = lost;
    for (; i < lower.length && lower[i].startsWith('-'); i++) {
      if (words[i] === '-c' || lower[i].startsWith('--config-env')) {
        const key = (words[i] === '-c' ? lower[i + 1] ?? '' : lower[i].replace(/^--config-env=?/, '') || lower[i + 1] || '').replace(/=.*$/, '');
        if (/^alias\./.test(key) || (pushes && PUSH_CONFIG_KEY.test(key))) return refuse(`git ${words[i]} ${words[i + 1] ?? ''}`.trim());
        if (words[i] === '-c' || lower[i] === '--config-env') i++;
      } else if (words[i] === '-C') {
        gitDir = resolveDir(gitDir, words[i + 1], env, ps);
        gitLost = gitDir === undefined ? words[i + 1] : undefined;
        i++;
      } else if (/^--(?:git-dir|work-tree|exec-path|namespace)/.test(lower[i])) {
        if (pushes) return refuse(`git ${words[i]} with a push`);
        gitDir = undefined;
        gitLost = words[i];
      }
    }
    const sub = lower[i] ?? '';
    const args = lower.slice(i + 1);
    if (/\$|^@/.test(sub)) return refuse(`git ${words[i]} (a command the check cannot read)`);
    if (sub === 'remote' && ['add', 'set-url'].includes(args[0] ?? '')) {
      const url = words.slice(i + 2).filter((w) => !w.startsWith('-')).pop() ?? '';
      if (/[$%`]/.test(url) || only.includes(repoKey(plainUrl(url)))) return refuse(`git remote ${args[0]} to ${url || 'a URL the check cannot read'}`);
    }
    if (sub === 'config') {
      const cw = words.slice(i + 1);
      const pos: string[] = [];
      const flags: string[] = [];
      for (let j = 0; j < cw.length; j++) {
        const w = cw[j].toLowerCase();
        if (w.startsWith('-')) {
          flags.push(w);
          if (CONFIG_VALUE_FLAGS.has(w)) j++;
        } else pos.push(w);
      }
      const op = ['get', 'set', 'unset', 'list', 'rename-section', 'remove-section', 'edit', 'get-urlmatch', 'get-color', 'get-colorbool'].includes(pos[0] ?? '') ? pos.shift() : undefined;
      const flagRead = flags.some((f) => ['--get', '--get-all', '--get-regexp', '--list', '-l', '--get-urlmatch', '--get-color', '--get-colorbool', '--show-origin', '--show-scope', '--name-only'].includes(f));
      const flagWrite = flags.some((f) => ['--add', '--replace-all', '--unset', '--unset-all', '--rename-section', '--remove-section', '--edit', '-e'].includes(f));
      const write = flagWrite || (op ? !CONFIG_READ_OPS.has(op) : !flagRead && pos.length >= 2);
      if (write && (op === 'edit' || flags.includes('--edit') || flags.includes('-e'))) return refuse('git config --edit');
      const key = pos[0] ?? '';
      if (write && PUSH_CONFIG_KEY.test(key) && !FETCH_ONLY_KEY.test(key)) return refuse(`git config of ${key}`);
    }
    if (['send-pack', 'http-push'].includes(sub)) return refuse(`git ${sub}`);
    if (sub === 'subtree' && args[0] === 'push') {
      const r = ownerOnlyRefusal(ctx, 'Pushing a subtree to', words[i + 2], gitDir, gitLost);
      if (r) return r;
    }
    if (sub === 'push') {
      if (args.some((a) => /^--(?:receive-pack|exec|recurse-submodules|mirror|all|tags|repo)/.test(a))) return refuse(`git push ${args.find((a) => /^--(?:receive-pack|exec|recurse-submodules|mirror|all|tags|repo)/.test(a))}`);
      const input = pushFromInput(words.slice(i + 1));
      if (input) return input;
      const pa = readPushArgs(args);
      const named = words.slice(i + 1).find((w, k) => !w.startsWith('-') && !pa.values.has(k));
      const r = ownerOnlyRefusal(ctx, 'Pushing to', named, gitDir, gitLost);
      if (r) return r;
    }
    return undefined;
  }
  if (name === 'ff-pr') {
    // w11588: ff-pr's own git and gh would follow these to another repository (PowerShell only: Bash is read as before).
    const aimed = ps && ['push', 'merge'].includes(lower[1] ?? '') ? Object.keys(env).find((k) => (k === 'GH_REPO' || PUSH_ENV.test(k)) && env[k] !== ctx.env?.[k]) : undefined;
    if (aimed) return refuse(`ff-pr ${lower[1]} with ${aimed} set`);
    if (['push', 'merge'].includes(lower[1] ?? '')) return ownerOnlyRefusal(ctx, `ff-pr ${lower[1]} to`, undefined, dir, lost);
    if (/\$|^@/.test(lower[1] ?? '')) return refuse(`ff-pr ${words[1]} (a command the check cannot read)`);
    return undefined;
  }
  if (name === 'gh') {
    const g = ghCommand(words);
    const pos = g.rest.filter((w) => !w.startsWith('-'));
    if (pos.slice(0, 2).some((w) => /\$|^@/.test(w))) {
      const refused = refuse(`gh ${pos.slice(0, 2).join(' ')} (a command the check cannot read)`);
      if (pos[0]?.toLowerCase() !== 'api') return refused;
      return readsLiteralRepo(words, pos[1], command, ps) ? undefined : `${refused} ${API_FORM}`;
    }
    if (GH_NEW_COMMANDS.some((c) => g.sub === c)) return refuse(`gh ${g.sub}`);
    if (g.sub === 'codespace create' || g.sub === 'agent-task create') {
      return ownerOnlyRefusal(ctx, `gh ${g.sub} on`, g.repo ?? env.GH_REPO, dir, lost, true);
    }
    let repo = g.repo ?? env.GH_REPO ?? g.rest.map((w) => /github\.com\/([^/\s]+\/[^/\s]+)\/(?:pull|issues)\//i.exec(w)?.[1]).find(Boolean);
    // `gh repo edit|sync|archive|delete|rename OWNER/REPO` names its repo as a word, not by -R.
    if (g.group === 'repo' && !repo && pos[2] && /\//.test(pos[2])) repo = pos[2];
    if (g.sub === 'repo sync' && !repo) return undefined; // syncs the local clone from its remote
    if (g.sub === 'issue transfer' && pos[3]) {
      const r = ownerOnlyRefusal(ctx, 'gh issue transfer to', pos[3], dir, lost, true);
      if (r) return r;
    }
    if (ghWrites(g)) {
      if (g.sub === 'repo create' || g.sub === 'repo fork') return undefined;
      const hidden = bare && hiddenRepoFlag(g, bare, command);
      if (hidden) return `${refuse(`gh ${g.sub} with \`${hidden}\` (a variable that could name another repository)`)} Write that word out, or give it as a flag's value in double quotes: \`gh ${g.sub} <number> -R <owner>/<repo> --title "$T"\`.`;
      const r = ownerOnlyRefusal(ctx, `gh ${g.sub} on`, repo, dir, lost, true);
      if (r) return r;
    }
    // `p=../../ff-factory/x; gh api -X PUT repos/Final-Factory/ffu/$p`: a value the command shows climbs out of the repository.
    if (g.group === 'api' && words.some((w) => /repos\/\S*\$/i.test(w)) && CLIMBS.test(shownValues(command))) return `${refuse('A GitHub API path with a variable, beside a value with `..`,')} ${API_FORM}`;
    if (g.group === 'api') return ownerOnlyApi(ctx, g.rest.slice(1), repo, dir, lost, refuse, bare !== undefined);
    return undefined;
  }
  // The REST API by hand: a write to the owner-only repos, to a repo by id, or to GraphQL. Reads (GET) pass.
  const write = httpWrite(words, name);
  if (!write) return undefined;
  if (write === 'CONFIG') return refuse(`${words[0]} with a config file (its URL and method cannot be read)`);
  const paths = words.map(githubApiPath).filter((p): p is string => p !== undefined);
  if (!paths.length) {
    const hidden = words.find((w, k) => k > 0 && w.includes('$') && !words[k - 1].startsWith('-'));
    if (hidden) return refuse(`A ${write} by ${words[0]} to \`${hidden}\` (a URL the check cannot read)`);
    return undefined;
  }
  for (const p of paths) {
    if (/^\/graphql|\/repositories\//.test(`${p}/`.replace(/^\/repositories\//, '/x/repositories/'))) return refuse(`A ${write} to the GitHub API's ${p} (a repository named by id, or GraphQL)`);
    const hit = only.find((k) => p.startsWith(`/repos/${k.replace(/^github\.com\//, '')}/`) || p === `/repos/${k.replace(/^github\.com\//, '')}`);
    if (hit) return ownerOnlyWhy(hit, 'A call to the GitHub API on');
    if (/^\/repos\/(?:[^/]*[{$:%]|[^/]+\/[^/]*[{$:%])/.test(p)) return refuse(`A ${write} to the GitHub API's ${p} (a repository the check cannot read)`);
  }
  return undefined;
}

/** curl's short flags that take a value (a cluster ends at one). */
const CURL_VALUE_SHORT = new Set([...'AbcCdDeEFHKmoPQrtTuUwxXyYz']);

/**
 * The HTTP method a curl/wget/httpie/PowerShell call writes with ('CONFIG' for a curl config file, whose URL and method
 * cannot be read), else undefined for a read. curl's short flags are case-sensitive and may be clustered (`-sXPUT`).
 */
function httpWrite(words: string[], name: string): string | undefined {
  const methodOf = (v: string | undefined) => {
    const m = (v ?? '').toUpperCase();
    return m && m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS' ? m : undefined;
  };
  const ps = ['invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr'].includes(name);
  const httpie = ['http', 'https', 'httpie', 'xh', 'xhs', 'curlie'].includes(name);
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    const lw = w.toLowerCase();
    // A method override header turns a GET into a write.
    const override = /^x-http-method(?:-override)?:(.*)$/.exec(lw);
    if (override) return methodOf(override[1] || words[i + 1]) ?? 'OVERRIDE';
    if (ps && lw.startsWith('-')) {
      // PowerShell takes any unambiguous prefix of a parameter, and `-Name:value`.
      const [p, v] = lw.includes(':') ? [lw.slice(0, lw.indexOf(':')), w.slice(w.indexOf(':') + 1)] : [lw, undefined];
      const is = (full: string, min: number) => p.length >= min && full.startsWith(p);
      if (is('-method', 3) || is('-custommethod', 3)) {
        const m = methodOf(v ?? words[i + 1]);
        if (m) return m;
      }
      if (is('-body', 3) || is('-infile', 3) || is('-form', 3)) return 'POST';
      continue;
    }
    if (lw.startsWith('--')) {
      const [f, v] = lw.includes('=') ? [lw.slice(0, lw.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [lw, undefined];
      if (f === '--request' || f === '--method') {
        const m = methodOf(v ?? words[i + 1]);
        if (m) return m;
      }
      if (f === '--config' && !httpie) return 'CONFIG';
      if (/^--(?:data(?:-\w+)?|json|form(?:-string)?|upload-file|post-data|post-file|body-data|body-file|raw|multipart)$/.test(f)) return 'POST';
      continue;
    }
    if (/^-[a-zA-Z]/.test(w) && !httpie) {
      // A cluster of curl's (or wget's) short flags: -sX PUT, -sXPUT, -sd @f.
      for (let j = 1; j < w.length; j++) {
        const c = w[j];
        if (c === 'X') {
          const m = methodOf(w.slice(j + 1) || words[i + 1]);
          if (m) return m;
          break;
        }
        if (c === 'd' || c === 'F' || c === 'T') return 'POST';
        if (c === 'K') return 'CONFIG';
        if (CURL_VALUE_SHORT.has(c)) break;
      }
      continue;
    }
    if (httpie) {
      if (/^-[a-z]*f/.test(w)) return 'POST';
      const m = /^(?:get|head|options|post|put|patch|delete)$/i.test(w) ? methodOf(w) : undefined;
      if (m) return m;
      if (/^[^\s=:/@-][^\s=:/@]*(?::=|=|@|:=@|=@)/.test(w) && !/^https?:/i.test(w)) return 'POST';
    }
  }
  return undefined;
}

/**
 * w11588: whether this `gh api` call, whose endpoint has a variable, only reads a repository written out in full:
 * `repos/<owner>/<repo>/contents/$f`. The variable may stand only after the repository, and nothing else in the call may be
 * one. In Bash the endpoint must be in double quotes: an unquoted variable splits into words, and one could be `-X PUT`.
 */
function readsLiteralRepo(words: string[], endpoint: string, command: string, ps: boolean): boolean {
  const m = /^\/?(?:https:\/\/api\.github\.com\/)?repos\/([\w.-]+)\/([\w.-]+)\/[\w.\-/?=&,+:~]*(?:\$(?:\w+|\{\w+\}|env:\w+|\{env:\w+\})[\w.\-/?=&,+:~]*)+$/i.exec(endpoint);
  if (!m || /^\.+$/.test(m[1]) || /^\.+$/.test(m[2]) || endpoint.includes('..')) return false;
  // Where its output goes is not part of the call.
  const args = words.filter((w, i) => !/^\d?>/.test(w) && !/^\d?>>?$/.test(words[i - 1] ?? ''));
  if (args.some((w) => (w !== endpoint && /\$|^@/.test(w)) || /^-[^-]*[xf]|^--(?:method|field|raw-field|input)\b|method-override/i.test(w))) return false;
  // A value the command shows that climbs out of the repository, or carries a write's flag.
  const values = shownValues(command);
  if (CLIMBS.test(values) || /(?:^|[\s'"=])(?:-X|-f|--method|--field|--raw-field|--input)/im.test(values)) return false;
  return ps || alwaysDoubleQuoted(command, endpoint);
}

/** `..` in a path, as written or percent-encoded. */
const CLIMBS = /\.\.[\\/]|%2e/i;

/** The parts of a command its variables take their values from: all but a `cd` and what git, gh and ff-pr are given. */
const shownValues = (command: string): string =>
  command
    .split(/[;\n]/)
    .filter((s) => !/^\s*(?:cd|chdir|sl|set-location|push-location|pushd)\s/i.test(s))
    .map((s) => s.replace(/\b(?:gh|git|ff-pr)\s[\s\S]*$/, ''))
    .join('\n');

/** Whether every `text` in a Bash command is a double-quoted word of its own, the quotes paired as Bash pairs them. */
function alwaysDoubleQuoted(command: string, text: string): boolean {
  // Another shell takes the quotes apart again; $'...', a heredoc and a comment pair quotes in ways not read here.
  if (/(?<![\w.-])(?:bash|sh|zsh|dash|ksh|eval|xargs|powershell|pwsh|cmd)(?:\.exe)?(?![\w.-])|\$'|<<|#/i.test(command)) return false;
  let found = false;
  const rest = command.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g, (q) => {
    if (q === `"${text}"`) found = true;
    else if (q.includes(text)) return text;
    return ' ';
  });
  return found && !rest.includes(text) && !/['"]/.test(rest);
}

/** w8934: `gh api` for a worker that may not change an owner-only repo: its writes, by endpoint, flag or GraphQL. */
function ownerOnlyApi(ctx: ShellContext, args: string[], repo: string | undefined, dir: string | undefined, lost: string | undefined, refuse: (what: string) => string, stepped: boolean): string | undefined {
  const call = ghApiCall(args);
  const ep = call.endpoint.toLowerCase();
  if (ep === 'graphql') {
    const query = call.fields.find((f) => /^query=/i.test(f)) ?? '';
    if (call.graphqlFile || /(?:^query=|[\s{])\s*mutation\b/i.test(query)) return refuse('A GraphQL mutation (it can name any repository by node id)');
    return undefined;
  }
  // A word no flag takes, past the endpoint, that a variable or an input fills: it can be `-XPATCH`. Only among the shell's
  // own words: the text reading counts a redirect's file and the words of a quoted jq program too.
  const hidden = stepped ? call.pos.slice(1).find((w) => /\$|^@\w/.test(w)) : undefined;
  if (!call.writes && hidden === undefined) return undefined;
  if (/(?:^|\/)repositories\//.test(ep)) return refuse('An API write to a repository named by id');
  const m = /^repos\/([^/]+)\/([^/]+)/.exec(ep);
  // `repos/$(...)/x` reads as `repos/`: a write whose owner or repository a command prints (w11588).
  if (!m && (/^repos(?:\/[^/]*)?$/.test(ep) || (call.writes && ep === '' && call.pos.length > 0))) return `${refuse('An API write to a repository this check cannot read')} ${API_FORM}`;
  if (!m) return undefined;
  // gh fills exactly these from the folder's repository; any other brace or colon is not a name GitHub has.
  const filled = [/^(?:\{owner\}|:owner)$/.test(m[1]), /^(?:\{repo\}|:repo)$/.test(m[2])];
  if ((!filled[0] && /[{}:*?[\]]/.test(m[1])) || (!filled[1] && /[{}:*?[\]]/.test(m[2]))) return `${refuse('An API write to a repository this check cannot read')} ${API_FORM}`;
  // `{owner}/ff-factory`: the folder's owner, and the name as written.
  if (filled[0] && !filled[1] && ctx.ownerOnly!.some((r) => repoKey(r).endsWith(`/${m[2]}`))) return refuse('An API write to a repository this check cannot read');
  return ownerOnlyRefusal(ctx, 'An API write to', filled[0] || filled[1] ? repo : `${m[1]}/${m[2]}`, dir, lost, true);
}

/** Why a push of branch `dst` to `remote` is refused: the game repo's master/main or develop, or a PR-only repo's master/main (w3111). */
function judgePushDst(ctx: ShellContext | undefined, dst: string, remote: string | undefined, dir: string | undefined, lost: string | undefined): string | undefined {
  const retired = RETIRED_BRANCH.test(dst);
  if (!PROTECTED_BRANCH.test(dst) && !retired) return undefined;
  const target = pushTarget(ctx, remote, dir, lost);
  if (target.game) {
    const fix = retired ? DEVELOP_RETIRED : MASTER_BY_PR;
    return target.known
      ? `Pushing to the Final Factory game repo's ${retired ? 'develop' : 'master/main'} is blocked: ${target.saw}. ${fix} ${PUSH_AIM}`
      : `This push's target repo could not be determined (${target.saw}), so it counts as the Final Factory game repo's, where pushing to ${retired ? 'develop' : 'master/main'} is blocked. ${fix} ${PUSH_AIM}`;
  }
  if (!retired && target.key && PR_ONLY_REPOS.includes(target.key)) return `Pushing to ${dst} of ${target.key} is blocked: ${target.saw}. ${prOnlyFix(target.key)}`;
  return undefined;
}

/** Whether a gh command run in `dir` (or aimed at `repo` by -R/GH_REPO) is about the game repo. Unknown counts as yes. */
function ghIsGameRepo(ctx: ShellContext | undefined, repo: string | undefined, dir: string | undefined): boolean {
  if (!ctx?.gameRepos.length) return true;
  const game = new Set(ctx.gameRepos.map(repoKey));
  if (repo) return game.has(repoKey(repo));
  const remotes = dir ? now(ctx.remotes(dir)) : undefined;
  if (!remotes?.size) return true;
  return [...remotes.values()].some((u) => game.has(repoKey(u)));
}

/** w3098: a repository whose merges run the Evidence check (evidenceGate.ts EVIDENCE_GATED): the game repo's or a gated one's. */
function ghIsEvidenceRepo(ctx: ShellContext | undefined, repo: string | undefined, dir: string | undefined): boolean {
  if (ghIsGameRepo(ctx, repo, dir)) return true;
  const gated = (r: string) => evidenceGated(repoKey(r).replace(/^github\.com\//, ''));
  if (repo) return gated(repo);
  const remotes = dir ? now(ctx?.remotes(dir)) : undefined;
  return [...(remotes?.values() ?? [])].some(gated);
}

const retiredMerge = (pr: string | undefined) =>
  `This PR${pr ? ` (${pr})` : ''} targets the Final Factory game repo's develop, which is retired (w1137, 2026-10-12), so merging it is blocked (w1166). Retarget it to master first (\`gh pr edit ${pr ?? '<n>'} --base master\`), merge origin/master into its branch and push, let CI run, then merge it.`;

/** gh pr merge flags that take a value, so the word after them is not the PR. Case matters: -r is --rebase, -R the repo. */
const GH_PR_MERGE_VALUE_FLAGS = new Set(['-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '-A', '--author-email', '--match-head-commit']);

/**
 * The PR argument of `gh pr merge [<number> | <url> | <branch>] ...` in one simple command, if any (none: the current
 * branch's PR). Quoted values are one word here (`--subject "w1147: labels" 1579`).
 */
function ghPrMergeArgument(seg: string | readonly string[]): string | undefined {
  const words = typeof seg !== 'string' ? seg : (seg.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((w) => w.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
  const at = words.findIndex((w, i) => w.toLowerCase() === 'merge' && words[i - 1]?.toLowerCase() === 'pr');
  if (at < 0) return undefined;
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('-')) {
      if (!w.includes('=') && GH_PR_MERGE_VALUE_FLAGS.has(w)) i++;
      continue;
    }
    return w;
  }
  return undefined;
}

/** gh repo flags that take a value, so the word after them is not the repository argument. */
const GH_REPO_VALUE_FLAGS = new Set(['-r', '--repo', '-d', '--description', '-h', '--homepage', '--visibility', '--default-branch', '--add-topic', '--remove-topic', '-t', '--team', '-p', '--template', '-g', '--gitignore', '-l', '--license', '-s', '--source', '--remote']);

/** The repository argument of `gh repo <sub> [<repository>] ...` (words after the subcommand), if any. */
function ghRepoArgument(raw: string[]): string | undefined {
  for (let i = 3; i < raw.length; i++) {
    const w = raw[i];
    if (w.startsWith('-')) {
      if (!w.includes('=') && GH_REPO_VALUE_FLAGS.has(w.toLowerCase())) i++;
      continue;
    }
    return w;
  }
  return undefined;
}

/** The value of a text flag: a quoted string, or a PowerShell literal here-string (@'...'@). */
const TEXT_ARG = new RegExp(String.raw`(^|\s)(${TEXT_FLAG})(=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|@'\r?\n[\s\S]*?\r?\n'@)`, 'g');
/** A heredoc whose delimiter is quoted (its body is not expanded), and the text before it on its line. */
const QUOTED_HEREDOC = /(^|\n)([^\n]*?)<<-?\s*(['"])(\w+)\3([^\n]*)\n([\s\S]*?)\n[ \t]*\4[ \t]*(?=\n|$)/g;
/** Commands that only store a heredoc's text (a commit message, a PR body, a file), never run it. */
const TEXT_SINKS = new Set(['git', 'gh', 'ff-pr', 'cat', 'tee']);

/**
 * `cmd` with the text a person reads taken out: the quoted values of title, body and message flags (`--title "..."`,
 * `-m '...'`), and the body of a quoted heredoc fed to git, gh, ff-pr, cat or tee. The rules judge the command that runs,
 * not the words of a PR title: w2474's `ff-pr push --title "... OOM kill ..."` was refused as a process kill (w2503).
 * A double-quoted value that runs a command ($(...), backticks) stays, since the shell runs it. Exported for tests.
 */
export function withoutTextArgs(cmd: string): string {
  const out = cmd.replace(TEXT_ARG, (m, lead: string, flag: string, sep: string, val: string) =>
    val.startsWith('"') && /\$\(|`/.test(val) ? m : `${lead}${flag}${sep}""`,
  );
  return out.replace(QUOTED_HEREDOC, (m, lead: string, before: string, _q: string, delim: string, after: string) => {
    const seg = before.split(/&&|\|\||[;|]/).pop()?.trim() ?? '';
    const first = (seg.split(/\s+/)[0] ?? '').replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
    return TEXT_SINKS.has(first) ? `${lead}${before}<<'${delim}'${after}\n${delim}` : m;
  });
}

const POWER_OFF_COMMANDS = new Set(['shutdown', 'reboot', 'poweroff', 'halt', 'restart-computer', 'stop-computer']);
const POWER_OFF_VERBS = new Set(['poweroff', 'reboot', 'halt', 'kexec']);
// Words that run the next command: `sudo -u root shutdown`. Their own options (and the value of those that take one) are skipped.
const COMMAND_PREFIXES = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'command', 'exec', 'nice', 'xargs', 'then', 'do', 'else', '!']);
const PREFIX_OPTION_VALUES = new Set(['-u', '-g', '-h', '-p', '-c', '-d', '-r', '-t', '-n']);
const SHELL_WRAPPERS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'eval']);

/**
 * w5272: whether the command runs a machine shutdown or reboot, as a command in any command position: after `sudo`, `;`, `&&`,
 * `|`, `$(...)`, or inside `powershell -c` / `cmd /c` / `bash -c`. The word as data (a grep pattern, a quoted string, a
 * file name or a log path) is not a command: `grep "received a shutdown signal" log.txt` passes.
 */
export function runsPowerOff(cmd: string, depth = 0): boolean {
  if (depth > 4) return false;
  // Split into simple commands of words. A quote keeps its text inside one word; a double-quoted `$(...)` or backtick is
  // judged as a command of its own.
  const commands: string[][] = [[]];
  const nested: string[] = [];
  let word = '';
  let has = false;
  let quote = '';
  let quoted = '';
  const endWord = () => {
    if (has) commands[commands.length - 1].push(word);
    word = '';
    has = false;
  };
  const endCommand = () => {
    endWord();
    if (commands[commands.length - 1].length) commands.push([]);
  };
  const endQuote = () => {
    if (quote === '"' && /\$\(|`/.test(quoted)) nested.push(quoted);
    quote = '';
    quoted = '';
  };
  for (const c of cmd) {
    if (quote) {
      if (c === quote) endQuote();
      else {
        word += c;
        quoted += c;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if (';&|\n()`{}'.includes(c)) endCommand();
    else {
      word += c;
      has = true;
    }
  }
  endQuote();
  endWord();
  if (nested.some((n) => runsPowerOff(n, depth + 1))) return true;
  for (const words of commands) {
    let i = 0;
    while (i < words.length) {
      const w = words[i].toLowerCase();
      if (/^\w+=/.test(w)) i++;
      else if (COMMAND_PREFIXES.has(w)) {
        i++;
        // An option that takes a value (`sudo -u root`) skips the value too.
        while (i < words.length && words[i].startsWith('-')) i += PREFIX_OPTION_VALUES.has(words[i].toLowerCase()) && w !== 'xargs' && w !== 'env' && w !== 'nice' ? 2 : 1;
      } else break;
    }
    if (i >= words.length) continue;
    const head = words[i].toLowerCase().replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/, '');
    if (POWER_OFF_COMMANDS.has(head)) return true;
    if (head === 'systemctl' && words.slice(i + 1).some((a) => POWER_OFF_VERBS.has(a.toLowerCase()))) return true;
    if (SHELL_WRAPPERS.has(head)) {
      const flag = words.findIndex((a, j) => j > i && /^(-c|-lc|-command|\/c|\/k)$/i.test(a));
      if (flag >= 0 && runsPowerOff(words.slice(flag + 1).join(' '), depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Why a shell command is refused, or undefined. Exported for tests. Without a context, or with no
 * game repo configured, every master/main push or PR counts as the game repo's.
 */
/**
 * w5285: an XDG_RUNTIME_DIR set to a temp folder. On biscuit (2026-10-11) worker bd1baf7b ran a private GNOME Shell with
 * its runtime folder at `<its temp>/w994/gs`; its session's gvfsd-fuse and document portal mounted FUSE file systems at
 * `gs/gvfs` and `gs/doc`, the daemons died, and the dead mounts stopped clean-up from deleting the folder for six weeks
 * (w5276). The value as written: `$TMPDIR`/`$TMP`/`$TEMP`, a worker's `ffa-<session>` folder, `/tmp`, `/var/tmp`, mktemp.
 */
export function runtimeDirInTemp(cmd: string): string | undefined {
  for (const m of cmd.matchAll(/(?:^|[\s;&|(`"'])XDG_RUNTIME_DIR=("[^"]*"|'[^']*'|[^\s;&|`]*)/g)) {
    const v = m[1].replace(/^["']|["']$/g, '');
    if (/\$\{?(TMPDIR|TMP|TEMP|TEMPDIR)\b|\$env:(TMP|TEMP)\b|(^|[/\\])ffa-[\w.-]+([/\\]|$)|^\/(var\/)?tmp(\/|$)|\bmktemp\b/i.test(v)) return v;
  }
  return undefined;
}

export const RUNTIME_DIR_IN_TEMP = (v: string) =>
  `Pointing XDG_RUNTIME_DIR at a temp folder (${v}) is blocked (w5285): a desktop session started there (dbus-run-session, gnome-shell, a GTK app) has gvfsd-fuse and the document portal mount FUSE file systems inside it (<dir>/gvfs, <dir>/doc), which outlive their daemons and stop clean-up from deleting the folder. Keep XDG_RUNTIME_DIR at /run/user/$(id -u). For a private headless desktop run the ff-agents editor-ops scripts/private_desktop.sh, which keeps the real runtime folder and turns those mounts off; \`ff-leftovers end\` ends it and unmounts what is left.`;

/**
 * w11665: the ways one command is read, each judged on its own: as written, and with the lines a trailing backslash (in
 * PowerShell a backtick) joins put on one line, as the shell runs them.
 */
function lineReadings(command: string, ps: boolean): string[] {
  const joined = ps ? command.replace(/`\r?\n/g, ' ') : command.replace(/\\\r?\n/g, '');
  return joined === command ? [command] : [command, joined];
}

export function checkShell(command: string, ctx?: ShellContext): string | undefined {
  if (ctx) ctx = { ...askingOnce(ctx), whole: ctx.whole ?? command };
  const ps = ctx?.shell === 'PowerShell';
  for (const written of lineReadings(command, ps)) {
    const refused = checkReading(written, ctx, ps);
    if (refused) return refused;
  }
  return undefined;
}

/**
 * w11665: `ff-leftovers end` ends what the session in FF_SESSION_ID started, so a command that sets it to another session's
 * id would end that session's processes. Its own id, written out or as `$FF_SESSION_ID`, passes; so does `list`, which ends nothing.
 */
function endsAsAnother(text: string, steps: readonly ShellStep[] | undefined, session: string | undefined): string | undefined {
  if (!/FF_SESSION_ID/i.test(text) || !/leftovers/i.test(text)) return undefined;
  const ends = steps ? steps.some((s) => s.words.some((w, i) => /^(?:ff-)?leftovers$/.test(baseWord(w.toLowerCase())) && s.words.slice(i + 1).some((a) => !/^(?:list|launch|folders|check|remove|remove-slot|help)$/i.test(a)))) : true;
  if (!ends) return undefined;
  const own = (v: string) => /^\$(?:\{FF_SESSION_ID\}|FF_SESSION_ID|env:FF_SESSION_ID|\{env:FF_SESSION_ID\})$/i.test(v) || (!!session && v === session);
  const set: string[] = [];
  for (const { words: w } of steps ?? []) {
    if (TEXT_HEADS.has(baseWord((w[0] ?? '').toLowerCase())) && !/^read$/i.test(w[0])) continue;
    for (const [i, x] of w.entries()) {
      const eq = /^(?:\$env:|\$\{env:)?FF_SESSION_ID\}?\+?=([\s\S]*)$/i.exec(x);
      if (eq) set.push(eq[1] || (x.startsWith('$') ? w[i + 1] ?? '' : ''));
      else if (/^\$(?:env:FF_SESSION_ID|\{env:FF_SESSION_ID\})$/i.test(x) && /^\+?=$/.test(w[i + 1] ?? '')) set.push(w[i + 2] ?? '');
      else if (/^(?:Microsoft\.PowerShell\.Core\\)?env(?:ironment)?:[\\/]*FF_SESSION_ID$/i.test(x) && /^(?:set-item|si|new-item|ni|set-content|sc|copy-item|cp|copy)$/i.test(w[0])) set.push(w.slice(1).filter((v, k) => k !== i - 1 && !v.startsWith('-')).pop() ?? '');
      else if (/^FF_SESSION_ID$/i.test(x) && w.slice(0, i).some((v) => /^(?:read|printf|unset|for)$/i.test(v))) set.push('');
    }
  }
  if (/SetEnvironmentVariable\(\s*['"]FF_SESSION_ID/i.test(text) || (!steps && /FF_SESSION_ID\}?\s*=/i.test(text))) set.push('');
  if (set.every(own)) return undefined;
  return 'Running `ff-leftovers end` with FF_SESSION_ID set to anything but your own session is refused (w11665): it would end what another worker started. Run `ff-leftovers end` as it is: your shell already has your session\'s id. If another session left something running, say so in your report; FF Factory ends it by itself.';
}

const sameSteps = (a: readonly ShellStep[], b: readonly ShellStep[]) =>
  a.length === b.length && a.every((s, i) => s.scope === b[i].scope && s.words.length === b[i].words.length && s.words.every((w, k) => w === b[i].words[k]));

/** One reading of a command (lineReadings), judged by its text and then word by word (server/shellSteps.ts): either refuses. */
function checkReading(command: string, ctx: ShellContext | undefined, ps: boolean): string | undefined {
  const judge = (text: string): string | undefined => {
    if (ctx?.deletes) ctx.deletes.length = 0; // one audit line for a delete, not one per reading
    const steps = shellSteps(text, ctx?.shell);
    const other = endsAsAnother(text, steps, ctx?.session);
    if (other) return other;
    const refused = checkShellText(steps ? withDirSpaces(text, ctx?.shell === 'PowerShell') : text, ctx, undefined, false, !!steps);
    if (refused || !steps) return refused;
    const again = (read: ShellStep[], follow = false): string | undefined => {
      const before = ctx?.deletes?.splice(0) ?? [];
      const answer = checkShellText(text, ctx, read, follow);
      if (ctx?.deletes && !ctx.deletes.length) ctx.deletes.push(...before);
      return answer;
    };
    const stepped = again(steps);
    if (stepped) return stepped;
    // w11681: and with what it starts, in the folder it starts it in.
    // First as it was read before w11721, so that text which only may reach a shell takes back no refusal.
    const before = startedSteps(text, ctx?.shell, true);
    const refusedBefore = Array.isArray(before) && !sameSteps(before, steps) ? again(before) : undefined;
    if (refusedBefore) return refusedBefore;
    const started = startedSteps(text, ctx?.shell);
    if (started === 'too deep' || before === 'too deep') return 'A command that starts commands more than 12 deep is refused (w11681): the check does not follow it that far. Run the inner command on its own.';
    if (started === 'too much') return 'A command that builds or pipes more than a million characters of text in itself is refused (w11721): the check does not read that much. Put the text in a file and run that.';
    // w11721: and back in the folders it returns to. A second look, since a return may not run (a branch, a failed command).
    return started && (!sameSteps(started, steps) || goesBack(started)) ? again(started) ?? again(started, true) : undefined;
  };
  if (ps) return judge(command);
  // w11653: `H='Accept: ...'; gh api -H "$H" ...` is judged with the value in the variable's place, for the repo guard.
  if (ctx?.ownerOnly?.length) command = withLiteralVars(command);
  // w11598: `eval "$(ffu-slot where)"; cd "${FFU_DIR:?}"` is read once for each way it can end, and any refusal refuses.
  const readings = (ctx?.ownerOnly?.length ? ffuSlotReadings(command, ctx.ffuSlots, ctx.env, () => !!ctx.cwd && !!(ctx.noRepo && now(ctx.noRepo(ctx.cwd)))) : undefined) ?? [command];
  let refused: string | undefined;
  for (const text of readings) {
    refused = judge(withoutRequired(text));
    if (refused) break;
  }
  return refused && /\bFFU_DIR\b|\bffu-slot\b/.test(command) ? refused.replace(PLAIN_FORM, () => FFU_FORM) : refused;
}

/**
 * w11786: the indexes of the words from `from` on that are an output redirect (`2>&1`, `>/dev/null`, `*>&1`) or the file of
 * one written apart (`> out.txt`). A quoted word is an argument, and `>(...)` is one too: neither counts.
 */
function redirectWords(words: readonly string[], from: number): number[] {
  const out: number[] = [];
  for (let i = from; i < words.length; i++) {
    if (!/^(?:\d+|[*&])?>(?!\()/.test(words[i])) continue;
    out.push(i);
    if (/^(?:\d+|[*&])?>[>&|]?$/.test(words[i]) && i + 1 < words.length) out.push(++i);
  }
  return out;
}

/**
 * `steps`: the same command word by word (w11665, server/shellSteps.ts), judged instead of its text's pieces.
 * `stepsFollow`: this is the text's reading and the steps are judged after it, so a push's redirects may be left out here.
 */
function checkShellText(command: string, ctx?: ShellContext, steps?: readonly ShellStep[], follow = false, stepsFollow = false): string | undefined {
  const written = command;
  // w8934: a worker that may not change an owner-only repo is read strictly first (ownerOnlyStrict).
  if (steps) {
    const strict = ctx?.ownerOnly?.length ? ownerOnlyStrict(command, ctx, steps, follow) : undefined;
    if (strict) return strict;
  } else if (ctx?.ownerOnly?.length && ctx.shell === 'PowerShell') {
    // w11588: PowerShell's by its own rules, twice, and either reading refuses: with backslashes dropped and backticks as
    // breaks, as Bash is read; then with backslashes as path separators, backtick line ends joined and escapes taken out.
    command = powershellReadable(command, powershellEnv(command, ctx.env)).replace(/\r\n?/g, '\n');
    const slashed = powershellWithoutText(command).replace(/`\n/g, ' ').replace(/`/g, '').replace(/\\/g, '/');
    const strict = ownerOnlyStrict(command, ctx) ?? ownerOnlyStrict(slashed, ctx);
    if (strict) return strict;
  } else if (ctx?.ownerOnly?.length) {
    const strict = ownerOnlyStrict(command, ctx);
    if (strict) return strict;
  }
  // Judge the command that runs, not the words in its PR title, body or commit message (w2503).
  const cmd = withoutTextArgs(command);
  let dir = ctx?.cwd;
  // The text of the last `cd` / `git -C` target that could not be followed, for the refusal's reason.
  let lost: string | undefined;
  // The worker's shell variables, plus the plain `NAME=value` assignments seen earlier in this command.
  let env: ShellEnv = { ...ctx?.env };
  const scopes: { dir?: string; lost?: string; env: ShellEnv; trail?: FolderTrail }[] = [];
  let trail = follow ? new FolderTrail(ctx?.shell === 'PowerShell') : undefined;
  const move = (base: string | undefined, p: string | undefined) => {
    const d = resolveDir(base, p, env, !!steps && ctx?.shell === 'PowerShell');
    lost = d === undefined ? p : undefined;
    return d;
  };
  // Judge each simple command separately: `cd x && git push -f` must not hide behind the `cd`.
  for (const piece of steps ?? cmd.split(/&&|\|\||[;|\n]/)) {
    const step = typeof piece === 'string' ? undefined : piece;
    if (step?.data) continue;
    if (step?.scope === 'open') {
      scopes.push({ dir, lost, env, trail });
      env = { ...env };
      trail = trail?.copy();
      continue;
    }
    if (step?.scope === 'close') {
      ({ dir, lost, env, trail } = scopes.pop()!);
      continue;
    }
    const seg = step?.words ?? (piece as string);
    // The assignments before a step's command (`GH_REPO=x gh ...`), past `if`, `sudo`, `env` and the like.
    const before: ShellEnv = {};
    const words = typeof seg === 'string' ? seg.trim().split(/\s+/).filter(Boolean) : strictWords(seg, before);
    const raw = step ? words : words.map((w) => w.replace(/^["']|["']$/g, ''));
    const lower = raw.map((w) => w.toLowerCase());
    // `cd "$(git rev-parse --show-toplevel)"` stays in the same repo (w8934: its remotes are the folder's).
    if (trail) {
      const at = trail.move(raw, { dir, lost }, (p) => {
        const d = resolveDir(dir, p, env, ctx?.shell === 'PowerShell');
        return { dir: d, lost: d === undefined ? p : undefined };
      });
      if (at) ({ dir, lost } = at);
    } else if (['cd', 'pushd', 'chdir', 'set-location', 'sl'].includes(lower[0] ?? '') && !(typeof seg === 'string' && TOPLEVEL_CD.test(seg))) dir = move(dir, step ? raw.slice(1).find((w) => !/^-(?:[pl]|path|literalpath)$/i.test(w)) : raw[1]);
    if (step && !words.length) {
      for (const [k, v] of Object.entries(before)) env[k] = expandVars(v ?? '', env);
    }
    const assign = !step && words.length === 1 ? /^(?:export\s+)?(\w+)=(.*)$/.exec(words[0]) : null;
    if (assign) {
      const v = expandVars(assign[2].replace(/^["']|["']$/g, ''), env);
      if (v === undefined) delete env[assign[1]];
      else env[assign[1]] = v;
    }

    const pushAt = gitPushAt(lower);
    if (pushAt >= 0) {
      // w11786: `git push origin --delete w1-x 2>&1 | tail -2` was refused for a branch named "2>&1". The steps have no
      // redirects in them already, and read quotes as the shell does: without them (text that does not parse) nothing is left out.
      if (stepsFollow) {
        for (const i of redirectWords(words, pushAt + 1).reverse()) {
          raw.splice(i, 1);
          lower.splice(i, 1);
        }
      }
      // The repo this push goes to: `git -C <dir>` or the tracked cwd, and the remote when a refspec follows it.
      let pushDir = dir;
      let pushLost = dir === undefined ? lost : undefined;
      for (let i = 0; i < pushAt; i++) {
        if (raw[i] === '-C') {
          pushDir = move(pushDir, raw[i + 1]);
          pushLost = lost;
        }
        if (lower[i].startsWith('--git-dir') || lower[i].startsWith('--work-tree')) {
          pushDir = undefined;
          pushLost = raw[i];
        }
      }
      // w6815: a refspec set in config pushes (or deletes) what the command line does not show.
      for (let i = 0; i < pushAt; i++) {
        if (lower[i] === '-c' && /^(?:remote\.[^=]*\.(?:push|mirror)|push\.default|remote\.pushdefault)=/.test(lower[i + 1] ?? '')) {
          return `git -c ${raw[i + 1]} push is blocked in sandboxes: a push refspec or mode set in config pushes or deletes branches the command does not name. Name the refspecs on the command line.`;
        }
      }
      const input = pushFromInput(raw.slice(pushAt + 1));
      if (input) return input;
      const args = readPushArgs(lower.slice(pushAt + 1));
      const positionals = raw.slice(pushAt + 1).filter((w, k) => !w.startsWith('-') && !args.values.has(k));
      const remote = positionals.length >= 2 ? positionals[0] : undefined;
      const srcs = positionals.slice(1).map((r) => (r.includes(':') ? r.slice(0, r.indexOf(':')) : r).replace(/^\+/, '')).filter(Boolean);
      const identity = checkPublicIdentity(ctx, positionals[0] ?? 'origin', srcs.length ? srcs : ['HEAD'], pushDir);
      if (identity) return identity;
      if (args.force) return 'Force pushes are blocked in sandboxes. Use --force-with-lease on your own branch if you must rewrite it.';
      // w8934: a worker that may not change an owner-only repo pushes nothing there, no branch and no delete. A config
      // given on the command line (`-c url.<x>.pushInsteadOf`, GIT_CONFIG_*) or --repo moves a push where `git remote -v`
      // does not show, so such a worker gets neither.
      if (ctx?.ownerOnly?.length) {
        const pre = lower.slice(0, pushAt);
        if (pre.some((w) => w.startsWith('git_config') || w.startsWith('--config-env')) || pre.some((w, i) => pre[i - 1] === '-c' && /^(?:url|remote)\./.test(w)) || lower.slice(pushAt + 1).some((w) => w.startsWith('--rep')))
          return 'git push with a remote or URL set on the command line (-c url.*/remote.*, GIT_CONFIG_*, --config-env or --repo) is refused for this worker (w8934): it could reach FF Factory\'s own repository, which only an owner\'s worker changes. Push to a remote of the clone by name.';
        const refused = ownerOnlyRefusal(ctx, 'Pushing to', positionals[0], pushDir, pushLost);
        if (refused) return refused;
      }
      if (args.blocked) return `git push ${args.blocked} is blocked in sandboxes; push your own branch.`;
      // w6815: a delete (`--delete`/`-d` names branches; a `:<branch>` refspec deletes one) passes for a feature branch and is
      // refused for master, main and the release branches (server/protectedBranches.ts), on every repo.
      const deleting = args.deleting;
      let positional = 0;
      for (const [k, w] of lower.slice(pushAt + 1).entries()) {
        const rw = raw[pushAt + 1 + k];
        if (args.values.has(k)) continue;
        if (w.startsWith('+')) return 'Force pushes (+refspec) are blocked in sandboxes.';
        if (!w.startsWith('-')) positional++;
        const deleted = w.startsWith(':') ? rw.slice(1) : deleting && !w.startsWith('-') && positional >= 2 ? rw : undefined;
        if (deleted !== undefined) {
          const refused = judgeBranchDelete(deleted);
          if (refused) {
            const own = ownRescueDelete(ctx, deleted, pushDir);
            if (!own || 'refused' in own) return own ? `${refused} ${own.refused}` : refused;
            ctx?.deletes?.push({ route: 'git push', dir: pushDir, remote: 'origin', branch: deleted.replace(/^refs\/heads\//i, ''), sha: own.sha });
            continue;
          }
          const target = remoteBranchOf(ctx, deleted, positionals[0] ?? 'origin', pushDir);
          if (typeof target === 'string') return target;
          ctx?.deletes?.push({ route: 'git push', dir: pushDir, remote: positionals[0] ?? 'origin', branch: deleted.replace(/^refs\/heads\//i, ''), sha: target.sha });
          continue;
        }
        if (deleting && !w.startsWith('-')) continue;
        if (!w.startsWith('-')) {
          const dst = w.includes(':') ? w.slice(w.indexOf(':') + 1) : w;
          // w3111: `git push origin HEAD` pushes the checked-out branch under its own name, so judge that name.
          const named = dst === 'head' || dst === '@' ? (pushDir ? ctx?.branch?.(pushDir) : undefined) : dst;
          const refused = named ? judgePushDst(ctx, named, remote, pushDir, pushLost) : undefined;
          if (refused) return refused;
        }
      }
      // w3111: a push with no refspec (`git push`, `git push origin`) pushes the checked-out branch to the same name.
      if (positionals.length <= 1 && pushDir) {
        const b = ctx?.branch?.(pushDir);
        const refused = b ? judgePushDst(ctx, b, positionals[0] ?? 'origin', pushDir, pushLost) : undefined;
        if (refused) return refused;
      }
    }

    // `GH_REPO=x gh ...`: look past leading environment assignments.
    const envEnd = lower.findIndex((w) => !/^\w+=/.test(w));
    const ghRepoEnv = raw.slice(0, Math.max(envEnd, 0)).find((w) => /^gh_repo=/i.test(w))?.slice('GH_REPO='.length) ?? before.GH_REPO;
    if (envEnd > 0) {
      raw.splice(0, envEnd);
      lower.splice(0, envEnd);
    }
    // w8934: ff-pr pushes and merges in the folder's repo through child processes the guard does not see.
    if (/(?:^|[/\\])ff-pr(?:\.(?:cmd|ps1|exe|sh|js|ts))?$/.test(lower[0] ?? '') && ['push', 'merge'].includes(lower[1] ?? '')) {
      const refused = ownerOnlyRefusal(ctx, `ff-pr ${lower[1]} to`, undefined, dir, lost);
      if (refused) return refused;
    }
    if (lower[0] === 'gh' || lower[0]?.endsWith('/gh') || lower[0] === 'gh.exe') {
      const sub = lower.slice(1, 3).join(' ');
      const rAt = lower.findIndex((w) => w === '-r' || w === '--repo');
      const repoFlag = rAt >= 0 ? raw[rAt + 1] : (raw.find((w) => w.toLowerCase().startsWith('--repo='))?.slice('--repo='.length) ?? ghRepoEnv);
      if (sub === 'repo delete') return "gh repo delete is blocked: deleting a repository is the user's call, done by hand.";
      // w8934: a PR, repo, release or CI write on an owner-only repo, named by -R, GH_REPO, a PR's URL or the folder's remotes.
      // `gh repo sync` with no repository named syncs the local clone from its remote: no write there.
      const localSync = sub === 'repo sync' && !repoFlag && !raw.slice(3).some((w) => !w.startsWith('-'));
      if (GH_REPO_WRITES.has(sub) && !localSync) {
        const urlRepo = raw.map((w) => /github\.com\/([^/\s]+\/[^/\s]+)\/(?:pull|issues)\//i.exec(w)?.[1]).find(Boolean);
        const refused = ownerOnlyRefusal(ctx, `gh ${sub} on`, repoFlag ?? urlRepo, dir, lost, true);
        if (refused) return refused;
      }
      // w6815: the other ways gh deletes or moves a ref: a release's tag, and the GraphQL ref mutations.
      if (sub === 'release delete' && lower.includes('--cleanup-tag')) return 'gh release delete --cleanup-tag is blocked in sandboxes: it deletes the tag. Tags are never deleted from a sandbox.';
      if (lower[1] === 'api' && lower.includes('graphql') && /\b(?:deleteref|updateref|updaterefs|createref)\b/.test(command.toLowerCase())) return 'Changing refs through the GitHub GraphQL API is blocked in sandboxes. Deleting a feature branch is allowed: gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<branch>, or git push origin --delete <branch>.';
      if (['repo rename', 'repo create', 'repo edit', 'repo archive', 'repo unarchive'].includes(sub)) {
        // rename's argument is the NEW name: its target is -R or the directory's repo. create's is the repo it makes.
        const arg = sub === 'repo rename' ? undefined : ghRepoArgument(raw);
        if (sub === 'repo create' && !arg) return 'gh repo create without a repository name is blocked: name the repo (owner/name) so it is clearly not the game repo.';
        if (ghIsGameRepo(ctx, repoFlag ?? arg, dir)) return `gh ${sub} on the Final Factory game repo (or a repo that could not be determined) is the user's call, not an agent's.`;
      }
      // w1137: a PR into the game repo's master is the normal flow (it has no main, so --base main is not judged);
      // develop is retired, so a PR into it is refused.
      if ((sub === 'pr create' || sub === 'pr edit') && lower.some((w, i) => w === '--base=develop' || w === '--base=refs/heads/develop' || ((w === '--base' || w === '-b') && RETIRED_BRANCH.test(lower[i + 1] ?? '')))) {
        // Unknown counts as the game repo; say so, and how to name the repo (w1112: a clone reached through a variable was refused as the game's).
        if (ghIsGameRepo(ctx, repoFlag, dir)) return `PRs into the Final Factory game repo's develop are blocked (or this PR's repo could not be determined: a cd to a path with a variable is not followed). ${DEVELOP_RETIRED} For another repo, name it: gh pr create -R <owner>/<repo> ...`;
      }
      // w1166: a PR opened into develop before it was retired (or by a session on older code) is not merged there: #1579
      // merged into develop at 23:20 UTC on 2026-10-12, after the last sweep into master, and had to be carried over again.
      if (sub === 'pr merge' && ctx?.prBase && ghIsGameRepo(ctx, repoFlag, dir)) {
        const base = now(ctx.prBase(ghPrMergeArgument(seg), repoFlag, dir));
        if (base && RETIRED_BRANCH.test(base)) return retiredMerge(ghPrMergeArgument(seg));
      }
      // w3088: then its Evidence check, as ff-pr merge runs it, on the game repo and ffu (w3098).
      if (sub === 'pr merge' && ctx?.evidence && ghIsEvidenceRepo(ctx, repoFlag, dir)) {
        const refused = now(ctx.evidence(ghPrMergeArgument(seg), repoFlag, dir, ctx.env));
        if (refused) return refused;
      }
      if (lower[1] === 'api') {
        // `-X DELETE`, `--method DELETE`, `--method=DELETE` and `-XDELETE` (w6815: the last two were read as no method).
        const call = step ? ghApiCall(raw.slice(2)) : undefined;
        // A step's API path is its endpoint's alone, with `..` resolved: never one a header, a field or a title holds.
        const paths = call ? [call.endpoint] : raw;
        const method = call ? call.method : lower
          .map((w, i) => (lower[i - 1] === '-x' || lower[i - 1] === '--method' ? w : w.startsWith('--method=') ? w.slice(9) : /^-x[a-z]+$/.test(w) ? w.slice(2) : undefined))
          .find((w) => !!w)
          ?.toUpperCase();
        const writes = call ? call.writes : (method && method !== 'GET') || lower.some((w) => w === '-f' || w === '--field' || w === '--raw-field' || w === '--input');
        // w8934: an API write under repos/<owner-only repo>/ (gh fills {owner}/{repo} from the folder), or a GraphQL mutation
        // run in such a clone or naming one. A mutation by node id alone is not read here (docs/github-authority.md).
        if (ctx?.ownerOnly?.length) {
          const apiRepo = paths.map((w) => /(?:^|\/)repos\/([^/\s]+\/[^/\s]+?)(?:\/|$)/i.exec(w)?.[1]).find(Boolean);
          const lc = command.toLowerCase();
          const mutation = lower.includes('graphql') && /\bmutation\b/.test(lc);
          if ((writes && apiRepo) || mutation) {
            const named = apiRepo && !apiRepo.includes('{') ? apiRepo : mutation && ctx.ownerOnly.some((k) => lc.includes(repoKey(k).replace(/^github\.com\//, ''))) ? ctx.ownerOnly[0] : undefined;
            const refused = ownerOnlyRefusal(ctx, mutation ? 'A GraphQL mutation on' : 'An API write to', named ?? repoFlag, dir, lost, true);
            if (refused) return refused;
          }
        }
        // w6815: DELETE of one branch's ref (repos/<owner>/<repo>/git/refs/heads/<branch>, no body) passes for a feature
        // branch and is refused for master, main and the release branches (server/protectedBranches.ts).
        const refDelete = method === 'DELETE' ? ghApiBranchDelete(...(call ? plainCall(call) : ([raw, lower] as const))) : undefined;
        if (refDelete) {
          const refused = judgeBranchDelete(refDelete.branch);
          if (refused) return refused;
          ctx?.deletes?.push({ route: 'gh api', dir, repo: refDelete.repo ?? repoFlag, branch: refDelete.branch });
        } else if (writes && (call ? [call.endpoint.toLowerCase()] : lower).some((w) => /\/git\/refs|\/branches|\/protection|\/merges|\/rulesets/.test(w))) {
          return 'Rewriting branches or refs through the GitHub API is blocked in sandboxes. Deleting a feature branch is allowed: gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<branch>, or git push origin --delete <branch>.';
        }
        // w1166: the API's ways to open, retarget or merge a PR into the retired develop, as gh pr create/edit/merge are.
        const pulls = paths.map((w) => /(?:^|\/)repos\/([^/\s]+\/[^/\s]+)\/pulls(?:\/(\d+)(\/merge)?)?\/?$/i.exec(w)).find(Boolean);
        // gh fills {owner}/{repo} from the directory's repo.
        const apiRepo = pulls?.[1].includes('{') ? undefined : pulls?.[1];
        if (writes && pulls && ghIsGameRepo(ctx, apiRepo, dir)) {
          const intoDevelop = call ? call.fields.some((f) => /^base=(?:refs\/heads\/)?develop$/i.test(f)) : lower.some((w, i) => ['-f', '--field', '--raw-field'].includes(lower[i - 1] ?? '') && /^base=(?:refs\/heads\/)?develop$/.test(w));
          if (intoDevelop && !pulls[3]) return `PRs into the Final Factory game repo's develop are blocked. ${DEVELOP_RETIRED}`;
          if (pulls[3] && ctx?.prBase) {
            const base = now(ctx.prBase(pulls[2], apiRepo, dir));
            if (base && RETIRED_BRANCH.test(base)) return retiredMerge(pulls[2]);
          }
        }
        const refused = writes && pulls?.[3] && ghIsEvidenceRepo(ctx, apiRepo, dir) ? now(ctx?.evidence?.(pulls[2], apiRepo, dir, ctx.env)) : undefined;
        if (refused) return refused;
        const pvr = (call ? [call.endpoint.toLowerCase()] : lower).map((w) => /(?:^|\/)repos\/([^/\s]+\/[^/\s]+)\/private-vulnerability-reporting/.exec(w)?.[1]).find(Boolean);
        if (pvr && method && method !== 'GET' && ghIsGameRepo(ctx, pvr, dir)) return "Changing the game repo's security settings is the user's call, not an agent's.";
      }
    }
  }
  if (steps) return undefined; // what follows reads the whole text, already judged
  if (runsPowerOff(cmd)) return 'Shutting down or restarting the machine is blocked.';
  const runtimeDir = runtimeDirInTemp(cmd);
  if (runtimeDir) return RUNTIME_DIR_IN_TEMP(runtimeDir);
  // Process kills are judged on the whole command: `Get-Process Unity | Stop-Process` splits the
  // target and the kill across a pipe. Quotes, brackets and backticks split words too, so `"$(pkill -f node)"` is seen (w2503).
  const all = cmd.toLowerCase().split(/[\s|;&()`"']+/);
  // w11784: a search for the word, `kill -0` and a job this command started itself end nobody else's process (server/killWords.ts).
  const killer = hasKillWord(cmd) && !killsOnlyItsOwn(withoutTextArgs(written), ctx?.shell === 'PowerShell');
  // The FF Factory daemon's LaunchAgent and scheduled task, for every agent: on a machine, and in the sandboxes of the
  // portal's own host, whose daemon runs beside the portal (docs/beast-machine.md).
  const lc = cmd.toLowerCase();
  if (/launchctl\s+(bootout|unload|remove|kill|disable)\b[^;&|]*com\.fffactory/.test(lc)) return "Unloading the FF Factory daemon's LaunchAgent is blocked.";
  // A Linux PC's systemd user service (server/machineDeployLinux.ts); `status` and `show` stay allowed.
  if (/systemctl\s+[^;&|]*\b(stop|disable|kill|mask|restart|edit|revert|reload|try-restart|reload-or-restart|isolate)\b[^;&|]*fffactory/.test(lc)) return "Stopping, disabling or changing the FF Factory daemon's systemd service is blocked.";
  if (/loginctl\s+[^;&|]*(disable-linger|terminate-user|kill-user)\b/.test(lc)) return "Ending this user's systemd manager (which runs the FF Factory daemon) is blocked.";
  if (/\brm\b[^;&|]*systemd\/user\/[^;&|\s]*fffactory/.test(lc)) return "Removing the FF Factory daemon's systemd service is blocked.";
  if (/schtasks(\.exe)?\s+[^;&|]*\/(end|delete|change)\b[^;&|]*fffactory|schtasks(\.exe)?\s+[^;&|]*fffactory[^;&|]*\/(end|delete|change)\b/.test(lc)) return "Ending, changing or deleting the FF Factory daemon's scheduled task is blocked.";
  if (/(stop|disable|unregister|set)-scheduledtask\b[^;&]*fffactory|fffactory[^;&]*\|\s*(stop|disable|unregister|set)-scheduledtask\b/.test(lc)) return "Ending, changing or deleting the FF Factory daemon's scheduled task is blocked.";
  if (killer && all.some((w) => /unity|node|claude|powershell|pwsh|tailscale|supervise/.test(w))) {
    return 'Killing Unity, node, claude or PowerShell processes by hand is blocked: other sandboxes and the live co-op game share this machine. Use mcp__machine__unity (action restart; force: true for a frozen editor) to stop or restart your own editor. Processes you started yourself: `ff-leftovers list` names them (it works where `ps` is not permitted), `ff-leftovers end <pid>` ends just that one, and `ff-leftovers end` ends them all. A job inside this one command: `timeout -s TERM <seconds> <command>`, or `<command> & P=$!; <checks>; kill $P` in Bash, with no `( )` around the kill, no `wait` before it and no `&` after it. To ask whether a process runs: `kill -0 <pid>` or `kill -0 "$P"`. To search for the word: plain `grep` or `rg`, piped only into `head`, `cut`, `sort` and the like.';
  }
  return undefined;
}
