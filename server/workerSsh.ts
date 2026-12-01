import { statements, unquote, verbOf, words } from './rootFence.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS_MEDIUM_CHILD } from './claudeHome.ts';
import { isLink, removeLink } from './fsLink.ts';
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
const SSH_CLIENTS = new Set(['ssh', 'scp', 'sftp', 'slogin', 'sshpass', 'mosh', 'autossh', 'ssh-add', 'ssh-copy-id', 'ssh-keygen', 'plink', 'pscp', 'psftp', 'putty', 'kitty', 'sshfs']);

/** An ssh URL: ssh://, git+ssh://, ssh+git://, sftp://, scp://, also after `=` or a quote. */
const SSH_SCHEME = /(?:^|[=\s"'(])(?:git\+ssh|ssh\+git|ssh|sftp|scp):\/\//i;
/** git's scp-like form, user@host:path (git@github.com:owner/repo). */
const SCP_LIKE = /(?:^|[=\s"'.])[\w.-]+@[\w-][\w.-]*:(?!\/\/)\S/;
const sshUrl = (a: string) => SSH_SCHEME.test(a) || SCP_LIKE.test(a);

/**
 * Tools other than git and gh that fetch from a URL they are given: an ssh URL there goes over ssh. Search and print verbs
 * (grep, rg, echo, Select-String) are not here, so text that only names an ssh URL is allowed (review of w7363).
 */
const FETCHERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'uv', 'pipx', 'poetry', 'cargo', 'go', 'curl', 'wget', 'gem', 'bundle', 'composer', 'hg', 'svn', 'rclone', 'lftp', 'docker', 'podman']);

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
  // Remove-Item Env:GIT_*, Env:GIT_S*: a wildcard that takes GIT_SSH_COMMAND with it (review of w7365).
  /\benv:[\\/]?GIT_\w*\*/i,
  // Docker's remote engine over ssh: DOCKER_HOST=ssh://m5 docker ps, $env:DOCKER_HOST = "ssh://…".
  /DOCKER_HOST\s*=\s*['"]?ssh:/i,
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
  // url.<base>.insteadOf <value>: only the base is where git goes, so `url.https://github.com/.insteadOf git@github.com:`
  // (ssh to https, the worker's own rewrite) is fine and `url.ssh://git@github.com/.insteadOf https://github.com/` is not;
  // in `git config` and in `-c url.<base>.insteadOf=<value>` alike (review of w7365).
  for (const c of configs) {
    const m = /^url\.(.+)\.(?:push)?insteadof(?:=|$)/i.exec(c.replace(/^--config=/, ''));
    if (m && sshUrl(` ${m[1]}x`)) return refusal(`\`${verb} … url.${m[1]}.insteadOf\` sends https remotes over ssh`);
  }
  if (sub === 'config' && rest.some((a) => /^url\..*\.(?:push)?insteadof$/i.test(a))) return undefined;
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
  let double = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    // A ' inside "…" is a plain character, so `echo "it's $(ssh m5)"` still runs the substitution (review of w7365).
    if (c === '"' && !single) double = !double;
    if (c === "'" && !single && !double) {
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

/**
 * Programs whose words are data, not a program they run: search, print, list, read and process verbs. An ssh-client word
 * in their arguments (`grep ssh`, `which ssh`, `Get-Process ssh`, `ls /etc/ssh`) is allowed; PowerShell code in their
 * arguments (`Write-Output (ssh m5)`, `echo @(ssh m5)`) is still judged. find with -exec is not one (it runs a program).
 */
const READERS = new Set([
  'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'select-string', 'sls',
  'echo', 'printf', 'print', 'write-output', 'write-host', 'write-verbose', 'write-error', 'out-file', 'out-host',
  'find', 'which', 'where', 'whereis', 'type', 'get-command', 'gcm', 'man', 'help', 'get-help', 'apropos',
  'ls', 'dir', 'get-childitem', 'gci', 'cat', 'get-content', 'gc', 'head', 'tail', 'less', 'more', 'wc', 'stat', 'file',
  'test-path', 'get-item', 'gi', 'du', 'sha256sum', 'get-filehash', 'sed', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff',
  'ps', 'pgrep', 'pkill', 'killall', 'kill', 'get-process', 'gps', 'stop-process', 'spps', 'taskkill', 'tasklist',
  'get-service', 'gsv', 'stop-service', 'cd', 'set-location', 'sl', 'pushd',
]);

/** A quoted argument that a runner or shell takes as a command: the value of these flags, or a word after no flag. */
const CODE_VALUE_FLAGS = /^(?:-c|-e|-command|--command|\/c|\/k|-scriptblock|-argumentlist|-filepath)$/i;

/** The ssh client an unquoted word runs, if it is one: grouping and a PowerShell assignment taken off (`@(ssh`, `$r=ssh`). */
function clientWord(w: string): string | undefined {
  const t = unquote(w).replace(/^\$[\w:]+=/, '').replace(/^[@$]?[({]+/, '').replace(/[)};,]+$/, '');
  const v = verbOf(t);
  return t && SSH_CLIENTS.has(v) ? v : undefined;
}

/** The ssh client a quoted string runs at a command position of its own: first, or after ; & | ( { do then else. */
function clientRun(text: string): string | undefined {
  for (const piece of text.split(/[;&|\n(){}]|\b(?:do|then|else|elif)\b/)) {
    const ws = words(piece.trim()).filter((w) => !LEADING.has(w.toLowerCase()));
    const v = ws[0] && clientWord(ws[0]);
    if (v) return v;
  }
  return undefined;
}

/**
 * The inverted rule (review of w7365, after two rounds of shapes that slipped past a list): an ssh-client word anywhere in a
 * stage is taken as run, wherever it stands (`$r = ssh m5`, `timeout -s TERM 30 ssh m5`, `sudo -u x ssh`, `% { ssh $_ }`,
 * `Invoke-Command -ScriptBlock { ssh m5 }`, `flock /tmp/l ssh m5`), and so is one at the head of a quoted string a runner or
 * shell takes (`watch "ssh m5"`, `bash -c "ssh m5"`, `parallel "ssh {}"`). Allowed: the words of READERS (search, print,
 * list), and a quoted value of an ordinary flag (`--title "ssh to m5"`). git and gh are judged by checkGit.
 */
function bareSsh(ws: string[], verb: string, args: string[]): string | undefined {
  const reader = READERS.has(verb) && !(verb === 'find' && has(args, /^-(?:exec|execdir|ok|okdir)$/));
  const gitLike = verb === 'git' || verb === 'gh' || verb === 'git-lfs';
  for (let k = 0; k < ws.length; k++) {
    const w = ws[k];
    if (/^['"]/.test(w)) {
      if (reader) continue;
      const prev = ws[k - 1] ?? '';
      if (gitLike ? !/^foreach$/i.test(prev) : prev.startsWith('-') && !CODE_VALUE_FLAGS.test(prev)) continue;
      const v = clientRun(unquote(w));
      if (v) return v;
      continue;
    }
    if (gitLike || (reader && !/^[@$]?[({]/.test(w))) continue;
    const v = clientWord(w);
    if (v) return v;
  }
  return undefined;
}

/** Shells and string runners that read a command from stdin when given no -c and no script (`… | bash`, `bash <<EOF`). */
const STDIN_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'iex', 'invoke-expression']);

/** Whether a statement of `raw` feeds text to a shell's stdin: a shell after a pipe, or one with a heredoc or `<` file. */
function feedsShell(raw: string): boolean {
  for (const st of statements(raw))
    for (let s = 0; s < st.length; s++) {
      const ws = stageWords(st[s]);
      const prog = program(ws);
      if (!prog || !STDIN_SHELLS.has(prog.verb)) continue;
      const runsGiven = prog.args.some((a) => /^(?:-c|-e|-command|-encodedcommand|-file|\/c|\/k)$/i.test(a) || !a.startsWith('-'));
      if (s > 0 && !runsGiven) return true;
      if (/<</.test(st[s]) || /(?:^|\s)<\s*\S/.test(st[s])) return true;
    }
  return false;
}

function checkStage(ws: string[], depth: number): string | undefined {
  // `command -v ssh` and `command -V ssh` only say where ssh is.
  if (verbOf(ws[0] ?? '') === 'command' && /^-[vV]$/.test(ws[1] ?? '')) return undefined;
  const prog = program(ws);
  if (!prog) return undefined;
  const why = checkStatement(prog.verb, prog.args);
  if (why) return why;
  if (SSH_CLIENTS.has(prog.verb)) return undefined; // `ssh -V`: checkStatement already let it through
  const run = runnerSsh(ws) ?? bareSsh(ws, prog.verb, prog.args);
  if (run) return refusal(`\`${run}\` in \`${verbOf(ws[0])} …\` opens an ssh connection (it reads ~/.ssh: the config and every private key)`);
  if (depth >= 3) return undefined;
  // A shell after a wrapper (`timeout 30 bash -c "…"`, `nohup sh -c "…"`) has its payload judged too.
  const shellAt = ws.findIndex((w) => /^(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd|wsl)$/.test(verbOf(w)));
  for (const inner of [...payloads(shellAt > 0 ? ws.slice(shellAt) : ws), ...evaluated(prog.verb, prog.args)]) {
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
 * PowerShell, and command substitutions (`$(…)`, backticks, `<(…)`), three levels deep (review of w7363). An ssh-client
 * word anywhere outside a read or print verb counts as run (bareSsh, review of w7365). `raw` is the command before
 * withoutTextArgs: when it feeds text to a shell's stdin (`echo "ssh m5" | bash`, a heredoc into `sh`), every ssh-client
 * word in it counts, the heredoc body included.
 */
export function checkWorkerSsh(cmd: string, depth = 0, raw?: string): string | undefined {
  if (raw !== undefined && feedsShell(raw)) {
    const fed = raw.split(/[^\w.\\/:-]+/).map(verbOf).find((v) => SSH_CLIENTS.has(v));
    if (fed) return refusal(`text fed to a shell's stdin runs \`${fed}\`, which opens an ssh connection (it reads ~/.ssh)`);
  }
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

/**
 * The PATH barrier (w7344 round 4, w7366's proposal; the orchestrator for lothsahn: "Make the PATH barrier part of #1787").
 * Matching command text cannot see every way a shell names a program (three review rounds found new shapes each time),
 * so under workerSsh refuse a worker's PATH starts with a folder of refusing `ssh`, `scp` and `sftp`: any ssh a worker's
 * command starts by name, however it is spelled (`bash -xc "ssh m5"`, `& (Get-Command ssh)`, rsync's or a script's own
 * ssh), runs the refusal instead. The guard rule above stays as the early message.
 *
 * Where the folder goes first:
 *   - the agent's PATH (every spelling of the key): PowerShell, cmd and CreateProcess look it up in PATH order; on Windows
 *     an `ssh.cmd` found first wins in PowerShell and cmd (measured on LothDesktop: Get-Command ssh names the shim, exit
 *     255), and the refusing `ssh.exe` beside it wins for programs started without a shell (ensureRefusingExes);
 *   - CLAUDE_ENV_FILE, a script Claude Code runs before each Bash command, after its shell snapshot: a login shell's own
 *     profile puts /usr/bin first (Git Bash's /etc/profile, macOS path_helper), ahead of anything in the inherited PATH
 *     (measured: Git Bash's snapshot PATH has /usr/bin before the Windows PATH), so the Bash tool's PATH gets the folder
 *     again from it (docs: code.claude.com/docs/en/env-vars, CLAUDE_ENV_FILE).
 *
 * The folder is <root>/tools-medium/ssh-refuse, beside the daemon's shims: both worker fences keep tools-medium read-only
 * (machine/pathFence.ts), so a worker cannot replace a shim. The agent host writes it before the agent starts.
 *
 * What it does not cover: a program named by its full path (C:\Windows\System32\OpenSSH\ssh.exe, /usr/bin/ssh) or a
 * PATH a command rebuilds itself. The guard rule names those words where it sees them; it is a seatbelt, not a boundary
 * (docs/worker-fence.md, "Workers do not use ssh").
 */
export const SSH_REFUSE_CHILD = 'ssh-refuse';
export const SSH_REFUSED_PROGRAMS = ['ssh', 'scp', 'sftp'] as const;
export const SSH_REFUSE_MESSAGE =
  'FF Factory (w7344): only the ops worker uses ssh on this machine (daemon.json workerSsh refuse). Hand a step on another machine up to your orchestrator for the ops worker (mcp__machine__hand_up_requests), and use git over https (git remote set-url origin https://github.com/OWNER/REPO.git; gh and the credential helper sign in).';

/** <root>/tools-medium/ssh-refuse. */
export const sshRefuseDir = (root: string, platform: NodeJS.Platform = process.platform) =>
  (platform === 'win32' ? path.win32 : path.posix).join(root, TOOLS_MEDIUM_CHILD, SSH_REFUSE_CHILD);

/** A Windows path as Git Bash writes it (V:\ffw\x -> /v/ffw/x); a POSIX path unchanged. */
export function bashPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return p;
  const m = /^([A-Za-z]):[\\/]*(.*)$/.exec(p);
  return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p.replace(/\\/g, '/');
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** cmd's echo prints the rest of its line as written; ^ escapes its specials and % doubles. */
const cmdEcho = (s: string) => s.replace(/[\^&|<>()%]/g, (c) => (c === '%' ? '%%' : `^${c}`));

/** The folder's files, by name: a POSIX sh script per program (Git Bash runs it too), and on Windows a .cmd beside it. */
export function sshRefuseFiles(platform: NodeJS.Platform = process.platform): Record<string, string> {
  const files: Record<string, string> = {};
  for (const p of SSH_REFUSED_PROGRAMS) {
    files[p] = `#!/bin/sh\n# ${p} refused for this worker (FF Factory w7344; server/workerSsh.ts).\necho ${shQuote(SSH_REFUSE_MESSAGE)} >&2\nexit 255\n`;
    if (platform === 'win32') files[`${p}.cmd`] = `@echo ${cmdEcho(SSH_REFUSE_MESSAGE)} 1>&2\r\n@exit /b 255\r\n`;
  }
  return files;
}

/** CLAUDE_ENV_FILE's script: a CLAUDE_ENV_FILE the agent already had runs first, then the folder goes first on PATH. */
export function sshRefuseEnvScript(dir: string, platform: NodeJS.Platform = process.platform, prior?: string): string {
  const lines = ['# FF Factory w7344 (server/workerSsh.ts): the refusing ssh first on PATH, after the shell profile put /usr/bin first.'];
  if (prior) lines.push(`[ -f ${shQuote(bashPath(prior, platform))} ] && . ${shQuote(bashPath(prior, platform))}`);
  lines.push(`export PATH=${shQuote(bashPath(dir, platform))}:"$PATH"`);
  return lines.join('\n') + '\n';
}

/** Writes `text` to `file` unless it holds it already; a link standing there is removed first. */
function writeKept(file: string, text: string, mode?: number): void {
  if (isLink(file)) removeLink(file);
  let had: string | undefined;
  try {
    had = fs.readFileSync(file, 'utf8');
  } catch {
    had = undefined;
  }
  if (had !== text) fs.writeFileSync(file, text);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

/**
 * On Windows a program that starts `ssh` without a shell (python's subprocess, node's spawn and execFile, .NET
 * Process.Start, or `ssh.exe` typed by name) goes through CreateProcess, which searches PATH for `ssh.exe` and never tries
 * `.cmd` (w7375's review, measured on BEAST). So the folder holds refusing `ssh.exe`, `scp.exe` and `sftp.exe` too, built
 * from REFUSE_CS by the C# compiler of .NET Framework 4, which every Windows 10 and 11 carries (a 3.5 KB program, built
 * in 0.3 s on LothDesktop, measured). Built again only when REFUSE_CS changes (`refuse.cs` beside them is the marker).
 */
export const REFUSE_CS = `// FF Factory w7344 (server/workerSsh.ts): the refusing ssh, scp and sftp of a worker's PATH.\nclass Refuse { static int Main() { System.Console.Error.WriteLine(${JSON.stringify(SSH_REFUSE_MESSAGE)}); return 255; } }\n`;

/** csc.exe of .NET Framework 4 (64-bit first). */
export function windowsCsc(windir = process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows'): string | undefined {
  for (const fw of ['Framework64', 'Framework']) {
    const p = path.win32.join(windir, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/** Puts `from` at `to` by a rename; a program in use there (Windows) keeps the old one, which refuses too. */
function replaceFile(from: string, to: string): void {
  try {
    if (isLink(to)) removeLink(to);
    fs.renameSync(from, to);
  } catch (e) {
    fs.rmSync(from, { force: true });
    if (!fs.existsSync(to)) throw e;
  }
}

function ensureRefusingExes(dir: string): void {
  const marker = path.join(dir, 'refuse.cs');
  const exes = SSH_REFUSED_PROGRAMS.map((p) => path.join(dir, `${p}.exe`));
  let had: string | undefined;
  try {
    had = fs.readFileSync(marker, 'utf8');
  } catch {
    had = undefined;
  }
  if (had === REFUSE_CS && exes.every((e) => fs.existsSync(e) && !isLink(e))) return;
  const csc = windowsCsc();
  if (!csc) throw new Error('no csc.exe of .NET Framework 4 to build the refusing ssh.exe');
  const tag = `${process.pid}-${Date.now()}`;
  const src = path.join(dir, `refuse-${tag}.cs`);
  const built = path.join(dir, `ssh-${tag}.exe`);
  fs.writeFileSync(src, REFUSE_CS);
  try {
    const r = spawnSync(csc, ['-nologo', '-optimize', `-out:${built}`, src], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (r.status !== 0 || !fs.existsSync(built)) throw new Error(`csc failed (${r.status}): ${(r.stdout || r.stderr || String(r.error ?? '')).trim().slice(0, 300)}`);
    for (const exe of exes.slice(1)) {
      const copy = `${exe}-${tag}`;
      fs.copyFileSync(built, copy);
      replaceFile(copy, exe);
    }
    replaceFile(built, exes[0]);
    writeKept(marker, REFUSE_CS);
  } finally {
    fs.rmSync(src, { force: true });
    fs.rmSync(built, { force: true });
  }
}

/**
 * Makes <root>/tools-medium/ssh-refuse with its shims (and on Windows its refusing .exe programs), and the env script for
 * this agent (one per CLAUDE_ENV_FILE the agent already had, named by its hash). Safe at every launch. On macOS and Linux
 * the modes are mended first (w7375's review: Landlock has no right for a file's mode, so a fenced worker could
 * `chmod 000` the folder or `chmod -x` a shim; machine/pathFence.ts readyShimDir does the same for the daemon's shims),
 * and the daemon puts them back while it runs (guardShimModes, machine/daemon.ts). Throws when the folder cannot be
 * made: the caller then starts no worker (fails closed).
 */
export function ensureSshRefuse(root: string, priorEnvFile?: string, platform: NodeJS.Platform = process.platform): { dir: string; envFile: string } {
  const dir = sshRefuseDir(root, platform);
  if (isLink(dir)) removeLink(dir);
  if (platform !== 'win32') {
    for (const d of [path.dirname(dir), dir]) if (fs.existsSync(d) && !isLink(d)) fs.chmodSync(d, 0o755);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(sshRefuseFiles(platform))) writeKept(path.join(dir, name), text, name.endsWith('.cmd') ? undefined : 0o755);
  if (platform === 'win32') ensureRefusingExes(dir);
  const tag = priorEnvFile ? `-${createHash('sha256').update(priorEnvFile).digest('hex').slice(0, 12)}` : '';
  const envFile = path.join(dir, `env${tag}.sh`);
  writeKept(envFile, sshRefuseEnvScript(dir, platform, priorEnvFile), platform === 'win32' ? undefined : 0o644);
  return { dir, envFile };
}

/**
 * The agent's environment additions under workerSsh refuse: the folder first on every spelling of PATH (once), and
 * CLAUDE_ENV_FILE the env script. Pure: the caller made the folder (ensureSshRefuse).
 */
export function sshRefusePathEnv(env: Record<string, string | undefined>, dir: string, envFile: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const sep = platform === 'win32' ? ';' : ':';
  const out: Record<string, string> = { CLAUDE_ENV_FILE: envFile };
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH' && env[k] !== undefined);
  for (const k of keys.length ? keys : ['PATH']) {
    const rest = (env[k] ?? '').split(sep).filter((e) => e && e !== dir);
    out[k] = [dir, ...rest].join(sep);
  }
  return out;
}
