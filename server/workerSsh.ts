import { statements, unquote, verbOf, words } from './rootFence.ts';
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

/** Programs that are ssh clients, or that read or hand the person's keys to one. */
const SSH_CLIENTS = new Set(['ssh', 'scp', 'sftp', 'slogin', 'sshpass', 'mosh', 'autossh', 'ssh-add', 'ssh-copy-id', 'ssh-keygen', 'plink', 'pscp', 'psftp', 'putty', 'kitty']);

/** An ssh URL: ssh://, git+ssh://, ssh+git://, sftp://, scp://, also after `=` or a quote. */
const SSH_SCHEME = /(?:^|[=\s"'(])(?:git\+ssh|ssh\+git|ssh|sftp|scp):\/\//i;
/** git's scp-like form, user@host:path (git@github.com:owner/repo). */
const SCP_LIKE = /(?:^|[=\s"'.])[\w.-]+@[\w-][\w.-]*:(?!\/\/)\S/;
const sshUrl = (a: string) => SSH_SCHEME.test(a) || SCP_LIKE.test(a);

/**
 * Tools other than git and gh that fetch from a URL they are given: an ssh URL there goes over ssh. Search and print verbs
 * (grep, rg, echo, Select-String) are not here, so text that only names an ssh URL is allowed (review of w7363).
 */
const FETCHERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'uv', 'pipx', 'poetry', 'cargo', 'go', 'curl', 'wget', 'gem', 'bundle', 'composer', 'hg', 'svn', 'rclone', 'lftp']);

/** git subcommands that take a remote or a URL; `git log --grep "ssh://x"` is a search and is not judged. */
const GIT_REMOTE_SUBS = new Set(['clone', 'fetch', 'pull', 'push', 'remote', 'ls-remote', 'submodule', 'archive', 'config', 'lfs', 'request-pull', 'subtree']);

/** Setting or clearing git's ssh program, the agent socket, or the whole environment, in any shell's spelling. */
const SSH_ENV_SET = [
  /(?:^|[\s;&|(`])(?:export\s+|declare\s+(?:-x\s+)?|set\s+|setx\s+)?GIT_SSH(?:_COMMAND|_VARIANT)?\s*=/i,
  /\$env:GIT_SSH(?:_COMMAND|_VARIANT)?\s*=/i,
  /\benv:[\\/]?GIT_SSH/i,
  /\bsetx\s+(?:\/m\s+)?GIT_SSH/i,
  /\bunset\s+(?:-v\s+)?[^;&|]*\bGIT_SSH/i,
  /\benv\s+(?:-\S+\s+)*-u\s*GIT_SSH/i,
  /\benv\s+(?:\S+\s+)*?--unset[=\s]GIT_SSH/i,
  /\bexport\s+-n\s+[^;&|]*\bGIT_SSH/i,
  /\b(?:declare|typeset|local)\s+(?:-\w+\s+)*\+\w*x\w*\s+[^;&|]*\bGIT_SSH/i,
  // `env -i git fetch` starts git with none of the worker's git settings, so the refusing ssh program is gone too.
  /(?:^|[\s;&|(`])env\s+(?:(?:-\S+|\w+=\S*)\s+)*?(?:-i|--ignore-environment|-)(?=\s|$)/i,
  /\bsetenvironmentvariable\(\s*['"]GIT_SSH/i,
  /(?:^|[\s;&|(`])SSH_AUTH_SOCK\s*=/i,
  /\$env:SSH_AUTH_SOCK\s*=/i,
];

const has = (args: string[], re: RegExp) => args.some((a) => re.test(a));

/** git's subcommand and the words around it, past global options (`-C dir`, `-c k=v`, `--git-dir=x`). */
function gitSub(args: string[]): { globals: string[]; sub: string; rest: string[] } {
  let k = 0;
  while (k < args.length && args[k].startsWith('-')) k += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(args[k]) ? 2 : 1;
  return { globals: args.slice(0, k), sub: (args[k] ?? '').toLowerCase(), rest: args.slice(k + 1) };
}

function checkGit(verb: string, args: string[]): string | undefined {
  if (verb === 'gh') {
    const url = args.find(sshUrl);
    if (url) return refusal(`\`gh … ${url}\` goes over ssh`);
    if (args[0] === 'config' && args[1] === 'set' && /^git_protocol$/i.test(args[2] ?? '') && /^ssh$/i.test(args[3] ?? '')) return refusal('`gh config set git_protocol ssh` makes gh clone over ssh');
    if (args[0] === 'auth' && has(args, /^(?:-p|--git-protocol)(?:=ssh)?$/) && has(args, /^ssh$|=ssh$/)) return refusal('`gh auth … --git-protocol ssh` makes gh use ssh');
    if (args[0] === 'ssh-key') return refusal('`gh ssh-key` reads or adds the person\'s ssh keys');
    return undefined;
  }
  const { globals, sub, rest } = verb === 'git-lfs' ? { globals: [], sub: 'lfs', rest: args } : gitSub(args);
  const configs = [...globals, ...rest.filter((a, k) => k > 0 && /^(?:-c|--config)$/.test(rest[k - 1])), ...rest.filter((a) => /^--config=/.test(a)), ...(sub === 'config' ? rest : [])];
  if (has(configs, /core\.sshcommand|core\.gitproxy/i)) return refusal(`\`${verb}\` with core.sshCommand sets git's ssh program`);
  if (sub === 'config') {
    // url.<base>.insteadOf <value>: only the base is where git goes, so `url.https://github.com/.insteadOf git@github.com:`
    // (ssh to https, the worker's own rewrite) is fine and `url.ssh://git@github.com/.insteadOf https://github.com/` is not.
    const key = rest.find((a) => /^url\..*\.(?:push)?insteadof$/i.test(a));
    if (key) return sshUrl(`${key.replace(/^url\./i, ' ').replace(/\.(?:push)?insteadof$/i, '')}x`) ? refusal(`\`git config ${key}\` sends https remotes over ssh`) : undefined;
  }
  if (!GIT_REMOTE_SUBS.has(sub)) return undefined;
  const url = rest.find(sshUrl);
  return url ? refusal(`\`${verb} ${sub} … ${url}\` goes over ssh`) : undefined;
}

/** Interpreters whose -c/-e code is looked at for a spawned ssh (python -c "subprocess.run(['ssh', …])"). */
const INTERPRETERS = new Set(['python', 'python3', 'py', 'node', 'deno', 'perl', 'ruby', 'php', 'osascript']);
const CODE_FLAGS = /^(?:-c|-e|-E|-p|--eval|--print)$/;
const SPAWNS_SSH = /(?:^|[^\w.-])(?:ssh|scp|sftp|plink)(?:\.exe)?(?=['"\s,\]])/i;
const SPAWNS = /subprocess|popen|spawn|exec|system|child_process|Command|`|do shell script/i;

function checkStatement(verb: string, args: string[]): string | undefined {
  if (SSH_CLIENTS.has(verb)) {
    if (verb === 'ssh' && args.length === 1 && args[0] === '-V') return undefined;
    if (verb === 'ssh-keygen') return refusal('`ssh-keygen` reads or writes the person\'s ssh keys');
    const host = verb === 'ssh' ? args.find((a, k) => !a.startsWith('-') && !(k > 0 && /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k - 1]))) : undefined;
    return refusal(`\`${verb}${host ? ` ${host}` : ''}\` opens an ssh connection (it reads ~/.ssh: the config and every private key)`);
  }
  if (verb === 'tailscale' && args[0] === 'ssh') return refusal('`tailscale ssh` opens a shell on another machine');
  if (verb === 'rsync' && (has(args, /^-e$|^--rsh|^-[a-z]*e[a-z]*$/i) || args.some((a) => /^(?:[\w.-]+@)?[\w.-]+:(?!\/\/)/.test(a) && !/^[a-zA-Z]:[\\/]?/.test(a))))
    return refusal('`rsync` to another host goes over ssh');
  if ((verb === 'enter-pssession' || verb === 'etsn' || verb === 'new-pssession' || verb === 'nsn' || verb === 'invoke-command' || verb === 'icm') && has(args, /^-(?:hostname|sshtransport|keyfilepath|sshconnectionoptions)$/i))
    return refusal(`\`${verb} -HostName\` is PowerShell remoting over ssh`);
  if (verb === 'git' || verb === 'git-lfs' || verb === 'gh') return checkGit(verb, args);
  if (FETCHERS.has(verb)) {
    const url = args.find((a) => SSH_SCHEME.test(a));
    if (url) return refusal(`\`${verb} … ${url}\` goes over ssh`);
  }
  if (INTERPRETERS.has(verb)) {
    const code = args.find((a, k) => k > 0 && CODE_FLAGS.test(args[k - 1]));
    if (code && SPAWNS_SSH.test(code) && SPAWNS.test(code)) return refusal(`\`${verb}\` code that starts ssh`);
  }
  return undefined;
}

/** Words that start a stage without being its program: shell keywords and grouping (`do ssh`, `(ssh m5)`, `{ ssh m5; }`). */
const LEADING = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', 'time', '{', '(', 'coproc', '&']);

/** A pipeline stage's words with the keywords, grouping and function heads before its program taken off. */
function stageWords(stage: string): string[] {
  let ws = words(stage);
  for (;;) {
    const w = ws[0];
    if (w === undefined) return ws;
    if (LEADING.has(w.toLowerCase())) ws = ws.slice(1);
    else if (w === 'function') ws = ws.slice(2);
    else if (/^[\w.:-]+\(\)\{?$/.test(w)) ws = ws.slice(1); // f() or f(){
    else if (/^[({]/.test(w)) ws = [w.replace(/^[({]+/, ''), ...ws.slice(1)].filter(Boolean);
    else break;
  }
  return ws.map((w) => (/^['"]/.test(w) ? w : w.replace(/[)}]+$/, ''))).filter(Boolean);
}

/** Programs that run another program named later in their words (`xargs -I {} ssh {}`, `watch -n 5 ssh m5`). */
const RUNNERS = new Set(['xargs', 'parallel', 'watch', 'flock', 'setsid', 'strace', 'script', 'stdbuf', 'unbuffer', 'ionice', 'chrt', 'taskset', 'entr', 'doas', 'runas', 'su', 'start-process', 'saps', 'start']);

/** An ssh client run by a runner or by find's -exec, past the runner's flags and their short values. */
function runnerSsh(ws: string[]): string | undefined {
  for (let r = 0; r < ws.length; r++) {
    const v = verbOf(ws[r]);
    if (v === 'find') {
      for (let k = r + 1; k < ws.length - 1; k++) if (/^-(?:exec|execdir|ok|okdir)$/.test(ws[k]) && SSH_CLIENTS.has(verbOf(ws[k + 1]))) return verbOf(ws[k + 1]);
      return undefined;
    }
    if (!RUNNERS.has(v)) continue;
    for (let k = r + 1; k < ws.length; k++) {
      const w = unquote(ws[k]);
      if (SSH_CLIENTS.has(verbOf(w))) return verbOf(w);
      if (w.startsWith('-') || /^[\d{}%]+$/.test(w) || /^-\w$/.test(ws[k - 1] ?? '')) continue;
      break;
    }
    return undefined;
  }
  return undefined;
}

/** Commands a stage runs as a string: `eval …`, `iex "…"` / `Invoke-Expression`, `wsl … <cmd>`, `pwsh -EncodedCommand`. */
function evaluated(verb: string, args: string[]): string[] {
  if (verb === 'eval') return [args.join(' ')];
  if (verb === 'iex' || verb === 'invoke-expression') return [args.filter((a) => !/^-command$/i.test(a)).join(' ')];
  if (verb === 'wsl') {
    let k = 0;
    while (k < args.length && args[k].startsWith('-')) k += /^(?:-d|--distribution|-u|--user|--cd|--shell-type)$/i.test(args[k]) ? 2 : 1;
    return k < args.length ? [args.slice(k).join(' ')] : [];
  }
  if (verb === 'pwsh' || verb === 'powershell') {
    const k = args.findIndex((a) => /^-e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?$/i.test(a));
    if (k >= 0 && args[k + 1]) return [Buffer.from(args[k + 1], 'base64').toString('utf16le')];
  }
  return [];
}

/** The insides of `$(…)`, backticks, `<(…)` and `>(…)`, outside single quotes (they run inside double quotes too). */
export function substitutions(cmd: string): string[] {
  const out: string[] = [];
  let single = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'" && !single) {
      single = true;
      continue;
    }
    if (single) {
      if (c === "'") single = false;
      continue;
    }
    if (c === '`') {
      const end = cmd.indexOf('`', i + 1);
      if (end < 0) break;
      out.push(cmd.slice(i + 1, end));
      i = end;
    } else if ((c === '$' || c === '<' || c === '>') && cmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < cmd.length && depth; j++) depth += cmd[j] === '(' ? 1 : cmd[j] === ')' ? -1 : 0;
      out.push(cmd.slice(i + 2, j - 1));
      i = j - 1;
    }
  }
  return out;
}

function checkStage(ws: string[], depth: number): string | undefined {
  const prog = program(ws);
  if (!prog) return undefined;
  const why = checkStatement(prog.verb, prog.args);
  if (why) return why;
  const run = runnerSsh(ws);
  if (run) return refusal(`\`${run}\`, run by \`${verbOf(ws[0])}\`, opens an ssh connection (it reads ~/.ssh)`);
  if (depth >= 3) return undefined;
  for (const inner of [...payloads(ws), ...evaluated(prog.verb, prog.args)]) {
    const deeper = checkWorkerSsh(inner, depth + 1);
    if (deeper) return deeper;
  }
  return undefined;
}

/**
 * The verdict on a Bash, PowerShell or Monitor command of a worker session (w7344): a refusal naming the route, or
 * undefined. `cmd` should already have commit messages and PR bodies taken out (withoutTextArgs), so text that only
 * mentions ssh is not judged. Every stage of every pipeline is judged, past shell keywords and grouping, and so are shell
 * payloads (`bash -c "…"`, `powershell -Command …`), `eval` and `Invoke-Expression` strings, `wsl <cmd>`, encoded
 * PowerShell, and command substitutions (`$(…)`, backticks, `<(…)`), three levels deep (review of w7363).
 */
export function checkWorkerSsh(cmd: string, depth = 0): string | undefined {
  for (const re of SSH_ENV_SET)
    if (re.test(cmd)) return refusal("setting or clearing git's ssh program (GIT_SSH_COMMAND, GIT_SSH) or SSH_AUTH_SOCK, or starting a program with an emptied environment (`env -i`), takes a worker's git back to ssh");
  for (const st of statements(cmd))
    for (const stage of st) {
      const why = checkStage(stageWords(stage), depth);
      if (why) return why;
    }
  if (depth < 3)
    for (const inner of substitutions(cmd)) {
      const deeper = checkWorkerSsh(inner, depth + 1);
      if (deeper) return deeper;
    }
  // A variable naming the program (`$SSH host`, `& $ssh`) and a script file (`bash x.sh`) are not followed; a literal
  // ssh.exe path is (verbOf drops the folder). git is covered wherever it starts by the environment below.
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
