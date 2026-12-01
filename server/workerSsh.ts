import { statements, words } from './rootFence.ts';
import { payloads, program } from './privacyGuard.ts';

/**
 * w7344: only the ops worker uses ssh (lothsahn: "Only the ops worker uses ssh; workers' ssh to other machines is refused").
 * Report r411 (the w6599 read log on LothDesktop) measured 484 reads of the person's ~/.ssh by ssh.exe in two days, private
 * keys included: OpenSSH opens ~/.ssh/config and tries every default identity on each connection, whatever host it goes to
 * and whether or not it is git that started it. They came from worker sessions that ssh'd to other machines and from git
 * and test runs over ssh remotes. A worker runs as the machine person's own account, so its ssh is that person's ssh.
 *
 * Two parts, both behind one per-machine switch, daemon.json `workerSsh` (the daemon puts WORKER_SSH_VAR in each run's
 * spec env, machine/daemon.ts runSpec, which server/launch.ts buildOptions reads at each session's start):
 *   - the guard rule (checkWorkerSsh, from sandboxGuard): a Bash or PowerShell command of a worker session that runs ssh,
 *     scp, sftp or another ssh client, rsync over ssh, `tailscale ssh`, PowerShell remoting over ssh, git or another tool
 *     over an ssh URL, or that sets git's ssh program, is refused with the route: a step on another machine goes up to the
 *     orchestrator for the ops worker (or a scoped portal operation), and git goes over https with the gh shim.
 *   - the environment (workerSshGitEnv): git's ssh program is one that refuses (GIT_SSH_COMMAND, which outranks
 *     core.sshCommand and GIT_SSH), and GitHub's ssh URLs are rewritten to https (command-scope url.<base>.insteadOf), so a
 *     clone left with an ssh remote fetches and pushes over https, and nothing a script runs through git opens ~/.ssh.
 *     SSH_AUTH_SOCK is dropped, so no ssh a script starts reaches the person's agent on macOS and Linux.
 *
 * The ops worker never comes here: it runs on the portal host from opsOptions (server/agents.ts) with its own opsGuard
 * and its sanctioned ssh (machines.sshTargetProblem), not through buildOptions. Every other session a machine daemon
 * starts through buildOptions (sandbox and light-folder workers, reviewers, standing agents, and the forks and subagents
 * inside them, whose tool calls go through the same hooks) is covered.
 *
 * Like the rest of server/guard.ts the rule is a seatbelt over the commands an agent writes, not a boundary; the
 * environment covers git wherever it is started from (a script, a test, a build).
 */

/** "refuse": the rule and the environment are on; "off" (unset, unknown): neither, the way back. */
export type WorkerSshMode = 'off' | 'refuse';

/** The spec env var that carries daemon.json workerSsh from the daemon to buildOptions (and so to its agent hosts). */
export const WORKER_SSH_VAR = 'FF_WORKER_SSH';

/** daemon.json workerSsh: "refuse" turns it on; anything else (unset, unknown) is off. */
export const workerSshMode = (v: unknown): WorkerSshMode => (v === 'refuse' ? 'refuse' : 'off');

/** What a daemon adds to each run's spec env (machine/daemon.ts runSpec): WORKER_SSH_VAR under refuse, else nothing. */
export function workerSshSpecEnv(configured: unknown): Record<string, string> {
  return workerSshMode(configured) === 'refuse' ? { [WORKER_SSH_VAR]: 'refuse' } : {};
}

/** The daemon's start-up line for daemon.json workerSsh, so a person sees the switch took. */
export function workerSshLine(configured: unknown): string {
  const odd = configured !== undefined && configured !== 'off' && configured !== 'refuse' ? ` (daemon.json workerSsh ${JSON.stringify(configured)} is neither "off" nor "refuse")` : '';
  return workerSshMode(configured) === 'refuse'
    ? `worker ssh: refuse (daemon.json workerSsh, w7344): workers' ssh, scp, sftp and git over ssh are refused, and their git's ssh program refuses; the way back is ops_worker machine_update worker_ssh off`
    : `worker ssh: off (w7344${odd}): workers' ssh is not refused here; ops_worker machine_update worker_ssh refuse turns it on`;
}

const REFUSED = 'Refused (w7344, only the ops worker uses ssh):';

/** The route, in every refusal and in the refusing ssh program's message. */
export const WORKER_SSH_ROUTE =
  'A worker never runs ssh, scp or sftp, and its git never goes over ssh, because ssh reads the person\'s own keys. A step on another machine: hand it up to your orchestrator for the ops worker (say it in your report, or hand_up_requests), or use the portal\'s scoped operations (request_pair, timed_run, publish_attachment, fetch_attachment, ops tools). Git: use an https remote (`git remote set-url origin https://github.com/<owner>/<repo>.git`); the gh shim\'s credential pushes over https.';

function refusal(what: string): string {
  return `${REFUSED} ${what}. ${WORKER_SSH_ROUTE} (daemon.json workerSsh on this machine; docs/worker-fence.md, "Workers do not use ssh")`;
}

/** Programs that are ssh clients, or that hand the person's keys to one. */
const SSH_CLIENTS = new Set(['ssh', 'scp', 'sftp', 'slogin', 'sshpass', 'mosh', 'autossh', 'ssh-add', 'ssh-copy-id', 'plink', 'pscp', 'psftp', 'putty', 'kitty']);

/** An ssh URL in any tool's argument (git, npm, pip, cargo): ssh://, git+ssh://, ssh+git://, also after `=` or a quote. */
const SSH_SCHEME = /(?:^|[=\s"'(])(?:git\+ssh|ssh\+git|ssh):\/\//i;
/** git's scp-like form, user@host:path (git@github.com:owner/repo), anywhere in a git or gh argument. */
const SCP_LIKE = /(?:^|[=\s"'.])[\w.-]+@[\w-][\w.-]*:(?!\/\/)\S/;

/** Setting or clearing git's ssh program or its insteadOf, in any shell's spelling. */
const SSH_ENV_SET = [
  /(?:^|[\s;&|(])(?:export\s+|declare\s+(?:-x\s+)?|set\s+|setx\s+)?GIT_SSH(?:_COMMAND|_VARIANT)?\s*=/i,
  /\$env:GIT_SSH(?:_COMMAND|_VARIANT)?\s*=/i,
  /\benv:[\\/]?GIT_SSH/i,
  /\bsetx\s+(?:\/m\s+)?GIT_SSH/i,
  /\bunset\s+(?:-v\s+)?[^;&|]*\bGIT_SSH/i,
  /\benv\s+(?:-\S+\s+)*-u\s*GIT_SSH/i,
  /\bsetenvironmentvariable\(\s*['"]GIT_SSH/i,
  /(?:^|[\s;&|(])SSH_AUTH_SOCK\s*=/i,
  /\$env:SSH_AUTH_SOCK\s*=/i,
];

const has = (args: string[], re: RegExp) => args.some((a) => re.test(a));

function checkStatement(verb: string, args: string[]): string | undefined {
  if (SSH_CLIENTS.has(verb)) {
    if (verb === 'ssh' && args.length === 1 && args[0] === '-V') return undefined;
    const host = verb === 'ssh' ? args.find((a, k) => !a.startsWith('-') && !(k > 0 && /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k - 1]))) : undefined;
    return refusal(`\`${verb}${host ? ` ${host}` : ''}\` opens an ssh connection (it reads ~/.ssh: the config and every private key)`);
  }
  if (verb === 'tailscale' && args[0] === 'ssh') return refusal('`tailscale ssh` opens a shell on another machine');
  if (verb === 'rsync' && (has(args, /^-e$|^--rsh|^-[a-z]*e[a-z]*$/i) || args.some((a) => /^(?:[\w.-]+@)?[\w.-]+:(?!\/\/)/.test(a) && !/^[a-zA-Z]:[\\/]?/.test(a))))
    return refusal('`rsync` to another host goes over ssh');
  if ((verb === 'enter-pssession' || verb === 'etsn' || verb === 'new-pssession' || verb === 'nsn' || verb === 'invoke-command' || verb === 'icm') && has(args, /^-(?:hostname|sshtransport|keyfilepath|sshconnectionoptions)$/i))
    return refusal(`\`${verb} -HostName\` is PowerShell remoting over ssh`);
  if (verb === 'git' || verb === 'git-lfs' || verb === 'gh') {
    if (has(args, /core\.sshcommand|core\.gitproxy/i)) return refusal(`\`${verb}\` with core.sshCommand sets git's ssh program`);
    const url = args.find((a) => SSH_SCHEME.test(a) || SCP_LIKE.test(a));
    if (url) return refusal(`\`${verb} … ${url}\` goes over ssh`);
    if (verb === 'gh' && args[0] === 'config' && args[1] === 'set' && /^git_protocol$/i.test(args[2] ?? '') && /^ssh$/i.test(args[3] ?? '')) return refusal('`gh config set git_protocol ssh` makes gh clone over ssh');
    if (verb === 'gh' && args[0] === 'auth' && has(args, /^(?:-p|--git-protocol)(?:=ssh)?$/) && has(args, /^ssh$|=ssh$/)) return refusal('`gh auth … --git-protocol ssh` makes gh use ssh');
    if (verb === 'gh' && args[0] === 'ssh-key') return refusal('`gh ssh-key` reads or adds the person\'s ssh keys');
    return undefined;
  }
  const url = args.find((a) => SSH_SCHEME.test(a));
  if (url) return refusal(`\`${verb} … ${url}\` goes over ssh`);
  return undefined;
}

/**
 * The verdict on a Bash or PowerShell command of a worker session (w7344): a refusal naming the route, or undefined.
 * `cmd` should already have commit messages and PR bodies taken out (withoutTextArgs), so text that only mentions ssh is
 * not judged. Shell payloads (`bash -c "…"`, `powershell -Command …`) are judged too, two levels deep.
 */
export function checkWorkerSsh(cmd: string, depth = 0): string | undefined {
  for (const re of SSH_ENV_SET) if (re.test(cmd)) return refusal("setting or clearing git's ssh program (GIT_SSH_COMMAND, GIT_SSH) or SSH_AUTH_SOCK takes a worker's git back to ssh");
  for (const st of statements(cmd)) {
    const ws = st.flatMap(words);
    const prog = program(ws);
    if (!prog) continue;
    const why = checkStatement(prog.verb, prog.args);
    if (why) return why;
    if (depth < 2)
      for (const inner of payloads(ws)) {
        const deeper = checkWorkerSsh(inner, depth + 1);
        if (deeper) return deeper;
      }
  }
  // A variable naming the program (`$SSH host`, `& $ssh`) is not followed; a literal ssh.exe path is (verbOf drops the folder).
  return undefined;
}

/**
 * git's ssh program for a worker (GIT_SSH_COMMAND): it prints the route on stderr and fails, so git stops with the reason
 * before any ssh opens ~/.ssh. git runs it through sh (Git for Windows' sh on Windows) with the host and command appended,
 * which `false` ignores.
 */
export const REFUSING_SSH_COMMAND = `echo "FF Factory (w7344): this worker's git does not use ssh. Use an https remote: git remote set-url origin https://github.com/<owner>/<repo>.git" >&2; false`;

/** GitHub's ssh spellings that command-scope insteadOf turns into https for a worker's git. */
export const GITHUB_SSH_PREFIXES = ['git@github.com:', 'ssh://git@github.com/', 'git+ssh://git@github.com/', 'ssh://github.com/'];

/**
 * A worker's git environment under workerSsh refuse (w7344), appended after `prior`'s GIT_CONFIG_* entries (as
 * server/launch.ts githubCredentialEnv does): GitHub's ssh URLs rewritten to https, git's ssh program the refusing one
 * (GIT_SSH_VARIANT ssh, so git never probes it with -G; with `simple` a URL with a port failed with git's own "does not
 * support setting port" instead of the route, measured on Git for Windows). The caller also removes
 * WORKER_SSH_DROPPED (GIT_SSH, SSH_AUTH_SOCK) from the worker's environment.
 */
export const WORKER_SSH_DROPPED = ['GIT_SSH', 'SSH_AUTH_SOCK'] as const;
export function workerSshGitEnv(prior: Record<string, string | undefined>): Record<string, string> {
  const n = Number(prior.GIT_CONFIG_COUNT ?? 0) || 0;
  const env: Record<string, string> = {};
  GITHUB_SSH_PREFIXES.forEach((p, i) => {
    env[`GIT_CONFIG_KEY_${n + i}`] = 'url.https://github.com/.insteadOf';
    env[`GIT_CONFIG_VALUE_${n + i}`] = p;
  });
  env.GIT_CONFIG_COUNT = String(n + GITHUB_SSH_PREFIXES.length);
  env.GIT_SSH_COMMAND = REFUSING_SSH_COMMAND;
  env.GIT_SSH_VARIANT = 'ssh';
  return env;
}
