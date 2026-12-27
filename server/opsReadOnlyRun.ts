/**
 * Runs one ssh, scp or sftp of the ops worker's read-only diagnosis job (w11622, docs/ops-worker.md "Read-only diagnosis
 * jobs"). deploy/vm/guest/fff-ops-ssh starts it in place of ssh while such a job is open:
 *
 *   node opsReadOnlyRun.ts STATE SFTP(0|1) TARGET COMMAND -- SSH [ssh options...]
 *
 * First server/opsReadOnly.ts judges the command and the script on its stdin. Then the command runs on the machine inside
 * a limit of the machine's own system, which needs no setting changed there:
 *   Windows  the PowerShell that runs it lowers itself to Low integrity, where Windows refuses deletes and writes, and
 *            shadows the cmdlets that change something (an alias such as rd resolves to the shadow);
 *   macOS    sandbox-exec, which refuses every file write;
 *   Linux    bubblewrap with the whole disk read-only, where the machine has it.
 * It imports only the checker: it runs in the VM on every call, as the portal's account.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { type Finding, type Invocation, type Lang, type RemoteOs, UNSEEN, checkRemote, guessOs, refusalText, stdinLang, wholeInvocation } from './opsReadOnly.ts';

export interface ReadOnlyState {
  readOnly: boolean;
  machines: { id: string; target?: string; platform?: string }[];
}

/** The exit code of a refusal: nothing ran. */
export const REFUSED_CODE = 3;
const MAX_SCRIPT = 4 * 1024 * 1024;

/** The machine's system, by the portal's list (an id, user@host, or a host's first label), else by the command. */
export function osOf(state: ReadOnlyState, target: string, command: string): RemoteOs | undefined {
  const host = (t: string) => t.toLowerCase().replace(/^.*@/, '');
  const label = (t: string) => host(t).replace(/\..*$/, '');
  const m =
    state.machines.find((x) => x.target && host(x.target) === host(target)) ??
    state.machines.find((x) => x.id.toLowerCase() === label(target)) ??
    state.machines.find((x) => x.target && !/^[\d.]+$/.test(host(x.target)) && label(x.target) === label(target));
  const p = m?.platform;
  return p === 'win32' || p === 'darwin' || p === 'linux' ? p : guessOs(command);
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const psq = (s: string) => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;

/**
 * macOS: every file write is refused. The exceptions are the temp files zsh and bash make for a heredoc, and the programs
 * Seatbelt breaks: ps and top are setuid, launchctl and log talk to services it hides (the checker refuses their changing forms).
 */
export const MAC_PROFILE = [
  '(version 1)(allow default)(deny file-write*)',
  '(allow file-write* (regex #"^/private/tmp/(sh-thd|zsh)") (regex #"^/private/var/(tmp|folders/.*/T)/(sh-thd|zsh)") (regex #"^/dev/"))',
  // bash asks whether it may write the folder itself before it makes a here-document's file there.
  '(allow file-write-data (literal "/private/tmp") (literal "/private/var/tmp") (regex #"^/private/var/folders/[^/]+/[^/]+/T$"))',
  '(allow process-exec* (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/top") (literal "/bin/launchctl") (literal "/usr/bin/log"))',
].join('');

const NO_BWRAP = 'read-only job: this machine has no working bubblewrap, so only the check of the text applied';
const POSIX_LIMIT = `s=\${SHELL:-/bin/sh}
p=$2
if [ -n "$1" ]; then set -- "$s" -c "$1"; else set -- "$s"; fi
if [ -x /usr/bin/sandbox-exec ]; then exec /usr/bin/sandbox-exec -p "$p" "$@"; fi
b='--ro-bind / / --dev /dev --proc /proc --setenv TMPDIR /dev/shm --die-with-parent'
if bwrap $b true </dev/null >/dev/null 2>&1; then exec bwrap $b "$@"; fi
echo ${shq(NO_BWRAP)} >&2
exec "$@"`;

const SFTP_POSIX =
  'for f in /usr/libexec/sftp-server /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/lib/ssh/sftp-server; do [ -x "$f" ] && exec "$f" -R; done; echo "read-only job: no sftp-server on this machine; use ssh and cat" >&2; exit 1';
const SFTP_WINDOWS = '%SystemRoot%\\System32\\OpenSSH\\sftp-server.exe -R';

/** What a POSIX machine's login shell is given. */
export const posixRemote = (command: string): string => `exec /bin/sh -c ${shq(POSIX_LIMIT)} sh ${shq(command)} ${shq(MAC_PROFILE)}`;

/** Reads the two parts (the limit, then the script) from the front of stdin byte for byte, so the rest is the script's own stdin. */
const BOOT = `$ProgressPreference='SilentlyContinue';$i=[Console]::OpenStandardInput();$h='';while(($c=$i.ReadByte()) -ne 10){if($c -lt 0){exit 1};$h+=[char]$c}
$n=[int[]]$h.Split(' ');$t=@();foreach($l in $n){$b=New-Object byte[] $l;$o=0;while($o -lt $l){$r=$i.Read($b,$o,$l-$o);if($r -le 0){exit 1};$o+=$r};$t+=[Text.Encoding]::UTF8.GetString($b)}
. ([scriptblock]::Create($t[0])) $t[1]`;
export const windowsRemote = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -InputFormat None -OutputFormat Text -EncodedCommand ${Buffer.from(BOOT, 'utf16le').toString('base64')}`;

/** Lowers this PowerShell's own token to Low integrity (S-1-16-4096), which its children inherit. In memory: Add-Type would write a file. */
const LOWER = `
try {
  $ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'ffReadOnly'), 'Run')
  $tb = $ab.DefineDynamicModule('m').DefineType('ffReadOnlyApi', 'Public,Class')
  foreach ($d in @(@('GetCurrentProcess', 'kernel32', [IntPtr], @()), @('OpenProcessToken', 'advapi32', [bool], @([IntPtr], [uint32], [IntPtr].MakeByRefType())), @('SetTokenInformation', 'advapi32', [bool], @([IntPtr], [int], [IntPtr], [int])))) {
    $m = $tb.DefinePInvokeMethod($d[0], $d[1], 'Public,Static,PinvokeImpl', 'Standard', $d[2], [type[]]$d[3], 'Winapi', 'Unicode')
    $m.SetImplementationFlags('PreserveSig')
  }
  $api = $tb.CreateType(); $mem = [Runtime.InteropServices.Marshal]
  $token = [IntPtr]::Zero
  if (!$api::OpenProcessToken($api::GetCurrentProcess(), 0x88, [ref]$token)) { throw 'OpenProcessToken failed' }
  $sid = New-Object Security.Principal.SecurityIdentifier 'S-1-16-4096'
  $bytes = New-Object byte[] $sid.BinaryLength; $sid.GetBinaryForm($bytes, 0)
  $label = $mem::AllocHGlobal(16 + $bytes.Length)
  $mem::Copy($bytes, 0, [IntPtr]($label.ToInt64() + 16), $bytes.Length)
  $mem::WriteIntPtr($label, [IntPtr]($label.ToInt64() + 16)); $mem::WriteInt64($label, 8, 0x20)
  if (!$api::SetTokenInformation($token, 25, $label, 16 + $bytes.Length)) { throw 'SetTokenInformation failed' }
} catch { [Console]::Error.WriteLine('read-only job: Windows did not take the low integrity level (' + $_ + '), so only the check of the text and the shadowed cmdlets applied') }`;

/** The cmdlets a read-only script never needs. A command name resolves alias, then function, then cmdlet: these win over the cmdlet, and every alias of it. */
const SHADOWED =
  'Clear-Content Add-Content Set-Content Out-File Export-Csv Export-Clixml Move-Item Copy-Item Rename-Item Invoke-Item mkdir Set-ItemProperty New-ItemProperty Remove-ItemProperty Clear-ItemProperty Rename-ItemProperty ' +
  'Copy-ItemProperty Move-ItemProperty Set-Acl Expand-Archive Compress-Archive New-TemporaryFile Stop-Process Stop-Service Start-Service Restart-Service Suspend-Service Resume-Service Set-Service New-Service Restart-Computer ' +
  'Stop-Computer Rename-Computer Clear-EventLog Remove-EventLog Limit-EventLog New-EventLog Write-EventLog Clear-RecycleBin Set-ScheduledTask Register-ScheduledTask Unregister-ScheduledTask Start-ScheduledTask ' +
  'Stop-ScheduledTask Enable-ScheduledTask Disable-ScheduledTask Set-MpPreference Add-MpPreference Remove-MpPreference New-NetFirewallRule Set-NetFirewallRule Remove-NetFirewallRule Enable-NetFirewallRule ' +
  'Disable-NetFirewallRule Format-Volume Clear-Disk Set-Date Set-TimeZone Remove-CimInstance Set-CimInstance New-CimInstance Remove-WmiObject Set-WmiInstance';
/** These also work on this PowerShell's own alias:, env:, variable: and function: drives, which stay open (from a function: a built-in alias stays for the caller). */
const SHADOWED_ITEMS = 'Remove-Item Set-Item New-Item Clear-Item';

const SHADOW = `
foreach ($n in '${SHADOWED}'.Split(' ')) {
  Set-Item "function:global:$n" ([scriptblock]::Create("throw 'REFUSED: $n changes the machine, and this is a read-only diagnosis job: print or read instead.'"))
}
foreach ($n in '${SHADOWED_ITEMS}'.Split(' ')) {
  Set-Item "function:global:$n" ([scriptblock]::Create("if ((@(\`$args) -join ' ') -match '^(-(Literal)?Path )?(alias|env|variable|function):') { & (Get-Command $n -CommandType Cmdlet) @args } else { throw 'REFUSED: $n changes the machine, and this is a read-only diagnosis job: print or read instead.' }"))
}`;

const RUN_SCRIPT = `
$ErrorActionPreference = 'Continue'
. ([scriptblock]::Create($args[0]))
if ($?) { exit 0 } else { exit 1 }`;

/** A command line for the machine's own shell: cmd, or PowerShell where its sshd is set to that. */
const RUN_LINE = `
$shell = (Get-ItemProperty 'HKLM:\\SOFTWARE\\OpenSSH' -ErrorAction SilentlyContinue).DefaultShell
if ($shell -match 'powershell|pwsh' -and $args[0] -and !$ffCmdOnly) {${RUN_SCRIPT}
}
$cmd = "$env:SystemRoot\\System32\\cmd.exe"
$start = if ($args[0]) { New-Object Diagnostics.ProcessStartInfo $cmd, ('/d /s /c "' + $args[0] + '"') } elseif ($shell) { New-Object Diagnostics.ProcessStartInfo $shell } else { New-Object Diagnostics.ProcessStartInfo $cmd, '/d /q' }
$start.UseShellExecute = $false
$child = [Diagnostics.Process]::Start($start)
$child.WaitForExit()
exit $child.ExitCode`;

/** Reads Low integrity breaks without an error: other accounts' processes are missing from a list (measured: 2 of 152). */
const NEEDS_FULL_VIEW = /\b(Get-Process|gps|tasklist|qprocess|Win32_Process|wmic|Get-NetFirewall\w*|psutil)\b|(^|[\s;|({"'])ps(?=\s*($|[\s|;)}"']))|\bAdd-Type\b(?!\s+-Assembly)/im;

const FULL_VIEW = 'read-only job: it lists processes, firewall rules or compiles a type, which Windows breaks at low integrity: only the check of the text and the shadowed cmdlets applied';
const HIDDEN = "read-only job: it runs at low integrity, so a process list in that script file misses other accounts' processes; list processes in the command itself";

export interface Plan {
  remote: string;
  /** Goes to the machine before (`rest`), or in place of, this process's own stdin. */
  first?: Buffer;
  rest: boolean;
  note?: string;
}

/** The command that runs `command` on a machine inside its limit. `script` is what came on stdin, when stdinLang named a language. */
export function plan(command: string, os: RemoteOs | undefined, script?: string, sftp = false): Plan {
  if (os !== 'win32') return { remote: posixRemote(sftp ? SFTP_POSIX : command), first: script === undefined ? undefined : Buffer.from(script), rest: script === undefined };
  const whole = sftp || /%\w+%/.test(command) ? undefined : wholeInvocation(command, os);
  const inside = whole?.lang === 'powershell' && !/^\s*"?(\S*[\\/])?pwsh/i.test(command) ? powershellText(whole, script) : undefined;
  const text = inside ?? (sftp ? SFTP_WINDOWS : command);
  const full = NEEDS_FULL_VIEW.test(`${text}\n${script ?? ''}`);
  const limit = `${full ? '' : LOWER}\n${SHADOW}\n${sftp ? '$ffCmdOnly = $true' : ''}\n${inside === undefined ? RUN_LINE : RUN_SCRIPT}`;
  const parts = [limit, text].map((t) => Buffer.from(t));
  const used = inside !== undefined && whole?.text === undefined && whole?.file === undefined;
  return {
    remote: windowsRemote,
    first: Buffer.concat([Buffer.from(`${parts.map((p) => p.length).join(' ')}\n`), ...parts, ...(script !== undefined && !used ? [Buffer.from(script)] : [])]),
    rest: script === undefined,
    note: full ? FULL_VIEW : !sftp && checkRemote(command, os).some((f) => f.why === UNSEEN) ? HIDDEN : undefined,
  };
}

function powershellText(p: Invocation, script: string | undefined): string | undefined {
  if (p.text !== undefined) return p.text;
  if (p.file !== undefined) return `& ${psq(p.file)} ${(p.args ?? []).map((a) => (/^-[A-Za-z]\w*:?$/.test(a) ? a : psq(a))).join(' ')}`;
  return script?.replace(/^\uFEFF/, '');
}

/** A legacy `scp -t` writes on the machine; `scp -f` reads. */
export function judge(command: string, os: RemoteOs | undefined, script?: string): Finding[] {
  if (/^\s*scp\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*t/.test(command)) return [{ level: 'refuse', line: 1, code: command.slice(0, 160), why: 'it copies a file to the machine: copy from it, or read the file with ssh' }];
  return checkRemote(command, os, script);
}

async function readAll(stream: NodeJS.ReadStream): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    parts.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size > MAX_SCRIPT) throw new Error('the script on stdin is larger than 4 MB');
  }
  const all = Buffer.concat(parts);
  return all[0] === 0xff && all[1] === 0xfe ? all.toString('utf16le', 2) : all.toString('utf8');
}

function journal(text: string): void {
  try {
    execFileSync('logger', ['-t', 'fff-ops-ssh', '--', text.slice(0, 900)], { stdio: 'ignore' });
  } catch {
    // no journal here (a test, another system)
  }
}

async function main(argv: string[]): Promise<void> {
  const [stateFile, sftpFlag, target, command, dashes, ssh, ...options] = argv;
  if (dashes !== '--' || !ssh) throw new Error('usage: opsReadOnlyRun.ts STATE SFTP TARGET COMMAND -- SSH [options]');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as ReadOnlyState;
  const sftp = sftpFlag === '1';
  const os = osOf(state, target, command);
  const lang: Lang | undefined = sftp ? undefined : stdinLang(command, os);
  const script = lang ? await readAll(process.stdin) : undefined;
  const found = sftp ? [] : judge(command, os, script);
  for (const f of found.slice(0, 20)) journal(`read-only ${f.level === 'refuse' ? 'REFUSED' : 'not judged'} (${target}): line ${f.line}: ${f.code}: ${f.why}`);
  if (found.some((f) => f.level === 'refuse')) {
    process.stderr.write(`${refusalText(found)}\n`);
    process.exit(REFUSED_CODE);
  }
  const p = plan(command, os, script, sftp);
  if (p.note) process.stderr.write(`${p.note}\n`);
  const child = spawn(ssh, [...options, '--', target, p.remote], { stdio: [p.first ? 'pipe' : 'inherit', 'inherit', 'inherit'], windowsHide: true });
  child.on('error', (e) => {
    process.stderr.write(`fff-ops-ssh: ${e.message}\n`);
    process.exit(1);
  });
  // 'close' would wait for stdin, which may stay open.
  child.on('exit', (code) => process.exit(code ?? 1));
  if (child.stdin) {
    child.stdin.on('error', () => {}); // the machine closed it first
    if (p.rest) {
      child.stdin.write(p.first);
      process.stdin.pipe(child.stdin);
    } else child.stdin.end(p.first);
  }
}

// The release folder is a link, so both sides are resolved.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename)) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    process.stderr.write(`REFUSED: the read-only check of this diagnosis job could not run, so nothing was run: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(REFUSED_CODE);
  });
}
