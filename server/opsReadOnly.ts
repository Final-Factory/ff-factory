/**
 * What a read-only diagnosis job of the ops worker (`diagnose: true`) may send to a machine over ssh (w11622,
 * docs/ops-worker.md "Read-only diagnosis jobs"). This file judges the text of a remote command and of the script fed to it
 * on stdin: a clear delete, write or change is refused with its line and the way to read instead; what cannot be judged
 * from the text (a command in a variable, eval) is only logged. server/opsReadOnlyRun.ts runs it and adds the machine's
 * own limit. It guards against a mistake, not against somebody who works to get around it.
 *
 * It imports only its lexer: the VM's ssh wrapper (deploy/vm/guest/fff-ops-ssh) starts it for every command of such a job.
 */
import { type Cmd, lexCmd, lexPosix, lexPowershell } from './opsReadOnlyLex.ts';

export type RemoteOs = 'win32' | 'darwin' | 'linux';
export interface Finding {
  level: 'refuse' | 'log';
  line: number;
  code: string;
  why: string;
}
export type Lang = 'posix' | 'powershell' | 'cmd' | 'python' | 'node';

/** Windows PowerShell 5.1's built-in aliases. An alias wins over a function of the same name. */
export const PS_ALIASES: ReadonlyMap<string, string> = new Map(
  (
    '%=ForEach-Object ?=Where-Object ac=Add-Content asnp=Add-PSSnapin cat=Get-Content cd=Set-Location cfs=ConvertFrom-String chdir=Set-Location clc=Clear-Content clear=Clear-Host clhy=Clear-History ' +
    'cli=Clear-Item clp=Clear-ItemProperty cls=Clear-Host clv=Clear-Variable cnsn=Connect-PSSession compare=Compare-Object copy=Copy-Item cp=Copy-Item cpi=Copy-Item cpp=Copy-ItemProperty curl=Invoke-WebRequest ' +
    'cvpa=Convert-Path dbp=Disable-PSBreakpoint del=Remove-Item diff=Compare-Object dir=Get-ChildItem dnsn=Disconnect-PSSession ebp=Enable-PSBreakpoint echo=Write-Output epal=Export-Alias epcsv=Export-Csv ' +
    'epsn=Export-PSSession erase=Remove-Item etsn=Enter-PSSession exsn=Exit-PSSession fc=Format-Custom fhx=Format-Hex fl=Format-List foreach=ForEach-Object ft=Format-Table fw=Format-Wide gal=Get-Alias ' +
    'gbp=Get-PSBreakpoint gc=Get-Content gcb=Get-Clipboard gci=Get-ChildItem gcm=Get-Command gcs=Get-PSCallStack gdr=Get-PSDrive ghy=Get-History gi=Get-Item gin=Get-ComputerInfo gjb=Get-Job gl=Get-Location ' +
    'gm=Get-Member gmo=Get-Module gp=Get-ItemProperty gps=Get-Process gpv=Get-ItemPropertyValue group=Group-Object gsn=Get-PSSession gsnp=Get-PSSnapin gsv=Get-Service gtz=Get-TimeZone gu=Get-Unique ' +
    'gv=Get-Variable gwmi=Get-WmiObject h=Get-History history=Get-History icm=Invoke-Command iex=Invoke-Expression ihy=Invoke-History ii=Invoke-Item ipal=Import-Alias ipcsv=Import-Csv ipmo=Import-Module ' +
    'ipsn=Import-PSSession irm=Invoke-RestMethod ise=powershell_ise.exe iwmi=Invoke-WmiMethod iwr=Invoke-WebRequest kill=Stop-Process lp=Out-Printer ls=Get-ChildItem man=help md=mkdir measure=Measure-Object ' +
    'mi=Move-Item mount=New-PSDrive move=Move-Item mp=Move-ItemProperty mv=Move-Item nal=New-Alias ndr=New-PSDrive ni=New-Item nmo=New-Module npssc=New-PSSessionConfigurationFile nsn=New-PSSession ' +
    'nv=New-Variable ogv=Out-GridView oh=Out-Host popd=Pop-Location ps=Get-Process pushd=Push-Location pwd=Get-Location r=Invoke-History rbp=Remove-PSBreakpoint rcjb=Receive-Job rcsn=Receive-PSSession ' +
    'rd=Remove-Item rdr=Remove-PSDrive ren=Rename-Item ri=Remove-Item rjb=Remove-Job rm=Remove-Item rmdir=Remove-Item rmo=Remove-Module rni=Rename-Item rnp=Rename-ItemProperty rp=Remove-ItemProperty ' +
    'rsn=Remove-PSSession rsnp=Remove-PSSnapin rujb=Resume-Job rv=Remove-Variable rvpa=Resolve-Path rwmi=Remove-WmiObject sajb=Start-Job sal=Set-Alias saps=Start-Process sasv=Start-Service sbp=Set-PSBreakpoint ' +
    'sc=Set-Content scb=Set-Clipboard select=Select-Object set=Set-Variable shcm=Show-Command si=Set-Item sl=Set-Location sleep=Start-Sleep sls=Select-String sort=Sort-Object sp=Set-ItemProperty spjb=Stop-Job ' +
    'spps=Stop-Process spsv=Stop-Service start=Start-Process stz=Set-TimeZone sujb=Suspend-Job sv=Set-Variable swmi=Set-WmiInstance tee=Tee-Object trcm=Trace-Command type=Get-Content wget=Invoke-WebRequest ' +
    'where=Where-Object wjb=Wait-Job write=Write-Output'
  )
    .split(' ')
    .map((p) => [p.slice(0, p.lastIndexOf('=')), p.slice(p.lastIndexOf('=') + 1)] as const),
);

const PRINT = 'print it instead: what the command prints comes back to you, and `> file` outside the quotes saves it in your scratch folder';
const LOOK = 'list or read it instead (Get-ChildItem, Get-Item, Get-Content; ls, stat, cat)';
const ASK = 'report the change that is needed: it waits for a job the person asks for';

const NOWHERE = /^(nul|\$null|\/dev\/(null|stdout|stderr|tty|fd\/\d+)|&\d)$/i;
/** Words that run the rest of their command. */
const PREFIX = new Set('sudo doas env nohup time command builtin exec nice ionice timeout gtimeout caffeinate setsid stdbuf xargs arch start'.split(' '));
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '}', 'time']);

const each = (names: string, why: string) => names.split(' ').map((n) => [n, why] as const);
/** Programs that change something whatever their options, by what to do instead. */
const ALWAYS = new Map<string, string>([
  ...each('rm rmdir unlink shred mv cp ln mkdir touch chmod chown chgrp chflags truncate install rsync ditto mkfs mkfifo mknod trash srm erase del rd move ren rename copy xcopy md mklink takeown patch', LOOK),
  ...each('pkill killall reboot halt poweroff taskkill tskill diskpart format useradd userdel usermod passwd visudo umount setx regedit regsvr32 msiexec logoff systemsetup osascript apt-get npx cargo rundll32', ASK),
  ['mktemp', PRINT],
]);

type Rule = (a: string[], s: string) => string | false;
/** Programs that read or change by their arguments: what to do instead when they would change. `s` is the arguments, joined. */
const SOMETIMES = new Map<string, Rule>(
  Object.entries({
    unzip: (_a, s) => !/(^| )-\w*[lptvZ]/.test(s) && 'list it with unzip -l',
    gunzip: (_a, s) => !/(^| )(-\w*[clt]|--stdout|--list|--test)/.test(s) && 'read it with gunzip -c or zcat',
    gzip: (_a, s) => !/(^| )(-\w*[clt]|--stdout|--list|--test)/.test(s) && 'read it with gzip -dc',
    wget: (_a, s) => !/(^| )(-\w*O ?-|--spider)/.test(s) && 'use curl, which prints',
    mount: (a) => a.length > 0 && !/^-[lv]$/.test(a[0]) && ASK,
    kill: (a) => !/^-(0|l)$/.test(a[0] ?? '') && ASK,
    shutdown: () => ASK,
    dd: (_a, s) => /(^| )of=(?!\/dev\/(null|stdout))/.test(s) && PRINT,
    tee: (a) => a.some((x) => !x.startsWith('-') && !NOWHERE.test(x)) && PRINT,
    sed: (a) => a.some((x) => /^(-[nErsuz]*i|--in-place)/.test(x)) && 'leave out -i: sed prints the changed text',
    perl: (a) => a.some((x) => /^-[a-hj-zA-Z0-9]*i/.test(x)) && 'leave out -i: it prints the changed text',
    sort: (_a, s) => /(^| )(-o|--output)/.test(s) && PRINT,
    find: (_a, s) => /(^| )-(delete|fprint\w*|fls)( |$)/.test(s) && 'use -print or -ls',
    tar: (_a, s) => /^-?\w*[xcru]|(^| )--(extract|create|append|delete)\b/.test(s) && !/^-?\w*x\w*O|--to-stdout|^-?\w*c\w*f ?- /.test(s) && 'list it with tar -t',
    curl: (_a, s) =>
      (/(^| )(-\w*[oO]|--output\b|--remote-name)(?! ?(\/dev\/null|nul|-)( |$))/i.test(s.replace(/--(?!output|remote-name)\S+/g, '')) && PRINT) ||
      (/(^| )(-X ?|--request[ =])(POST|PUT|PATCH|DELETE)\b|(^| )(-T|--upload-file)\b/i.test(s) && ASK),
    defaults: (a) => /^(write|delete|rename|import)$/.test(a.find((x) => !x.startsWith('-') && x !== 'currentHost') ?? '') && 'use defaults read',
    launchctl: (a) => !/^(list|print|print-disabled|print-cache|blame|dumpstate|help|version|getenv|managername|manageruid|managerpid|hostinfo|procinfo|error|variant|resolveport)$/.test(a[0] ?? 'help') && 'use launchctl print or list',
    systemctl: (a) =>
      /^(start|stop|restart|reload|try-restart|reload-or-restart|enable|disable|reenable|mask|unmask|kill|edit|set-[\w-]+|daemon-reload|daemon-reexec|isolate|reset-failed|reboot|poweroff|halt|suspend|hibernate|link|revert|preset|clean|freeze|thaw|import-environment)$/.test(
        a.find((x) => !x.startsWith('-')) ?? '',
      ) && 'use systemctl status, show or cat',
    journalctl: (_a, s) => /--(vacuum|rotate|flush|sync|relinquish|update-catalog)/.test(s) && 'read only, without that option',
    dmesg: (_a, s) => /(^| )(-[cC]|--clear|--read-clear)\b/.test(s) && 'leave out -c',
    log: (a) => /^(erase|config|collect)$/.test(a[0] ?? '') && 'use log show',
    crontab: (a) => a.length > 0 && !a.includes('-l') && 'use crontab -l',
    plutil: (_a, s) => /(^| )-(convert|insert|replace|remove|create)\b/.test(s) && !/ -o -( |$)/.test(s) && 'use plutil -p',
    plistbuddy: (_a, s) => /\b(Set|Add|Delete|Clear|Merge|Import|Copy|Save)\b/.test(s) && 'use its Print command',
    pmset: (a) => a.length > 0 && a[0] !== '-g' && 'use pmset -g',
    tmutil: (a) => /^(delete|thin|enable|disable|start|stop|set|add|remove|local|restore|snapshot)/.test(a[0] ?? '') && ASK,
    diskutil: (a) => !/^(list|info|activity|listfilesystems|cs|apfs|appleraid|verifyvolume|verifydisk)$/i.test(a[0] ?? 'list') && 'use diskutil list or info',
    sysctl: (_a, s) => /(^| )(-w|--write|-p|--system)\b|^[\w.]+=/.test(s) && 'leave out the new value',
    brew: (a) => /^(install|uninstall|remove|rm|upgrade|update|cleanup|link|unlink|reinstall|tap|untap|pin|unpin|services|autoremove)$/.test(a[0] ?? '') && ASK,
    apt: (a) => !/^(list|show|search|policy)$/.test(a[0] ?? 'list') && ASK,
    dpkg: (a) => !/^(-[lLsS]|--(list|status|listfiles|search))/.test(a[0] ?? '-l') && ASK,
    snap: (a) => /^(install|remove|refresh|revert|enable|disable|start|stop|restart|set)$/.test(a[0] ?? '') && ASK,
    npm: (a) => /^(i|ci|install|uninstall|update|run|exec|publish|link|prune|cache|rebuild|dedupe|init|start|test)$/.test(a[0] ?? '') && ASK,
    pip: (a) => /^(install|uninstall|download|cache)$/.test(a[0] ?? '') && ASK,
    uv: (a) => /^(add|remove|sync|lock|venv|pip|tool|cache)$/.test(a[0] ?? '') && ASK,
    docker: (a) =>
      /^(rm|rmi|run|start|stop|restart|kill|pause|unpause|exec|cp|create|build|pull|push|prune|system|volume|commit|rename|update|load|import|tag)$/.test(a[0] ?? '') && !/^(system df|volume (ls|inspect))/.test(a.join(' ')) && ASK,
    git: (a) => gitChanges(a),
    gh: (_a, s) =>
      (/(^| )(create|delete|edit|merge|close|reopen|comment|review|run|rerun|cancel|upload|set|clone|checkout|sync|enable|disable|login|logout|download)( |$)/.test(s) && !/^(run (list|view)|search)( |$)/.test(s) && ASK) ||
      (/(^| )(-X ?|--method[ =])(POST|PUT|PATCH|DELETE)\b/i.test(s) && ASK),
    sqlite3: (_a, s) => /\b(insert\s+into|update\s+\S+\s+set|delete\s+from|drop\s+|alter\s+|create\s+|replace\s+into|vacuum|reindex)|\.(output|save|backup|import|restore)\b/i.test(s) && 'use SELECT, with -readonly',
    reg: (a) => !/^(query|compare)$/i.test(a[0] ?? 'query') && 'use reg query',
    sc: (a) =>
      /^(config|start|stop|create|delete|failure|failureflag|sdset|pause|continue|control|description|privs|sidtype|triggerinfo|boot|lock)$/i.test(a.find((x) => !x.startsWith('\\\\')) ?? '') && 'use sc.exe query, qc or qfailure',
    net: (a, s) => {
      const verb = (a[0] ?? '').toLowerCase();
      const changes = /^(start|stop|pause|continue)$/.test(verb) ? a.length > 1 : /\/(add|delete|active|grant)\b/i.test(s) || (/^(use|share)$/.test(verb) && a.length > 1);
      return changes && 'use sc.exe query, Get-Service, or net without a change';
    },
    schtasks: (_a, s) => /(^| )\/(create|delete|change|run|end)\b/i.test(s) && 'use schtasks /query',
    powercfg: (_a, s) =>
      /(^| )[-/](change|x|s|setactive|setacvalueindex|setdcvalueindex|h|hibernate|import|export|delete|d|duplicatescheme|changename|restoredefaultschemes|deviceenablewake|devicedisablewake|requestsoverride \S|energy|batteryreport|sleepstudy|srumutil|systemsleepdiagnostics|systempowerreport)\b/i.test(
        s,
      ) && 'use powercfg /query, /list, /requests, /a, /lastwake or /waketimers',
    wevtutil: (a) => !/^(qe|query-events|gl|get-log|gli|get-loginfo|el|enum-logs|gp|get-publisher|ep|enum-publishers)$/i.test(a[0] ?? 'el') && 'use wevtutil qe or Get-WinEvent',
    fsutil: (_a, s) => /\b(set\w*|create\w*|delete\w*|extend|shrink|enable|disable|start|stop|resize|register)\b/i.test(s) && 'use its query forms',
    icacls: (_a, s) => /\/(grant|deny|remove|reset|inheritance|setowner|setintegritylevel|restore|save|substitute)\b/i.test(s) && 'use icacls <path> alone',
    cacls: (_a, s) => /\/[gerpds]\b/i.test(s) && 'use icacls <path> alone',
    attrib: (_a, s) => /(^| )[+-][a-z]\b/i.test(s) && 'leave out +/-',
    cipher: (_a, s) => /\/[edkrwu]\b/i.test(s) && ASK,
    compact: (_a, s) => /\/[cu]\b/i.test(s) && ASK,
    chkdsk: (_a, s) => /\/([frxb]|spotfix|offline\w*|markclean)\b/i.test(s) && 'leave out /f and /r',
    sfc: (_a, s) => /\/(scannow|scanfile|offboot)/i.test(s) && 'use sfc /verifyonly',
    dism: (_a, s) => !/\/(get-|checkhealth|scanhealth|\?)/i.test(s) && ASK,
    bcdedit: (a) => a.length > 0 && !/^\/(enum|v|\?)$/i.test(a[0]) && 'use bcdedit /enum',
    vssadmin: (a) => !/^list$/i.test(a[0] ?? 'list') && 'use vssadmin list',
    netsh: (_a, s) => /\b(add|set|delete|reset|import|export|start|stop|connect|disconnect)\b/i.test(s) && 'use netsh ... show',
    robocopy: (_a, s) => !/(^| )\/l( |$)/i.test(s) && 'use dir, or robocopy with /L, which only lists',
    winget: (a) => !/^(list|show|search|--version)$/i.test(a[0] ?? 'list') && ASK,
    choco: (a) => !/^(list|search|info|outdated)$/i.test(a[0] ?? 'list') && ASK,
    certutil: (_a, s) => /-(delete|add|import|urlcache|decode|encode|repairstore|setreg)/i.test(s) && ASK,
    wmic: (_a, s) => /\b(call|delete|create|set)\b|\/output:(?!stdout)/i.test(s) && 'use wmic ... get, or Get-CimInstance',
    wsl: (_a, s) => /--(shutdown|terminate|unregister|install|import|export|set-|update)/.test(s) && 'use wsl --list --verbose',
  } satisfies Record<string, Rule>),
);

/** A helper such as function g($d) { git -C $d @args }: only logged, and the machine's own limit still holds. */
const IN_VARIABLE = "git's command is in a variable";
function gitChanges(args: string[]): string | false {
  let i = 0;
  while (args[i]?.startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree)$/.test(args[i]) ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);
  const s = rest.join(' ');
  const names = rest.filter((x) => !x.startsWith('-')).length;
  if (!sub) return false;
  if (/^[$@]/.test(sub)) return IN_VARIABLE;
  if (
    /^(status|log|show|diff|rev-parse|rev-list|ls-files|ls-tree|ls-remote|cat-file|describe|blame|grep|shortlog|merge-base|for-each-ref|show-ref|name-rev|count-objects|check-ignore|check-attr|var|version|help|whatchanged|cherry|verify-commit|diff-tree|diff-index|diff-files|fsck|range-diff|merge-tree)$/.test(
      sub,
    )
  )
    return /(^| )--output\b/.test(s) && PRINT;
  if (sub === 'reflog') return /^(expire|delete)\b/.test(s) && 'use git reflog show';
  if (/^(stash|worktree|submodule|bundle|notes|sparse-checkout|lfs)$/.test(sub)) return !(/^(list|show|status|summary|verify|ls-files|env)\b/.test(s) || (sub === 'submodule' && !s)) && `use git ${sub} list, show or status`;
  if (sub === 'remote') return /^(-v )?(add|remove|rm|rename|set-\w+|prune|update)\b/.test(s) && 'use git remote -v';
  if (sub === 'branch' || sub === 'tag')
    return (/(^| )(-[dDmMcCfu]\b|--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description)\b)/.test(s) || (names > 0 && !rest[0].startsWith('-'))) && `use git ${sub} --list`;
  if (sub === 'config') return !/(^| )(--get\S*|-l|--list|get|list)\b/.test(s) && names > 1 && 'use git config --get';
  if (sub === 'symbolic-ref') return names > 1 && 'name one ref only';
  return `git ${sub} changes the repository: use git status, log, show, diff or ls-remote`;
}

/** PowerShell verbs that change something, and the nouns of the session itself, which do not. */
const PS_CHANGES =
  /^(Remove|Set|Clear|Move|Copy|Rename|Add|Export|Stop|Restart|Suspend|Resume|Enable|Disable|Register|Unregister|Install|Uninstall|Update|Expand|Compress|Mount|Dismount|Initialize|Repair|Optimize|Checkpoint|Restore|Save|Grant|Revoke|Block|Unblock|Publish|Reset|Resize|Undo|Complete|Push|Start)-\w+$/i;
const PS_SESSION =
  /^(\w+-(Variable|Location|StrictMode|PSDebug|Host|Job|ThreadJob|Module|PSSession|CimSession|Event|TypeData|History|Member|PSSnapin|PSBreakpoint|TraceSource|Sleep|Alias|FormatData|PSDrive|PSReadLineOption)|Update-List|Add-Type|Start-Process|Export-ModuleMember|Register-(ObjectEvent|EngineEvent|ArgumentCompleter))$/i;
const PS_NEW =
  /^(New-(Item|ItemProperty|Service|TemporaryFile|Local\w+|Net\w+|Smb\w+|Partition|Volume|VirtualDisk|VHD|VM|EventLog|ModuleManifest)|Out-File|Out-Printer|Tee-Object|Format-Volume|Invoke-Item|Write-(EventLog|VolumeCache)|Send-MailMessage|mkdir)$/i;

/** The cmdlet a PowerShell command stands for, when it changes something. */
function psChange(name: string, args: string[]): string | undefined {
  const cmdlet = PS_ALIASES.get(name.toLowerCase()) ?? name.replace(/^.*\\(?=\w+-\w+$)/, '');
  const s = args.join(' ');
  if (/(^| )-WhatIf\b(?!:\$false)/i.test(s)) return undefined;
  if (/^Invoke-(WebRequest|RestMethod)$/i.test(cmdlet)) return /(^| )-OutFile\b|-Method\s+(Post|Put|Patch|Delete)\b/i.test(s) ? cmdlet : undefined;
  if (/^Invoke-(CimMethod|WmiMethod)$/i.test(cmdlet))
    return /\b(Create|Terminate|Delete|Change\w*|Start\w*|Stop\w*|Set\w*|Reboot|Win32Shutdown|Shutdown|Rename|Install|Uninstall|Format|Chkdsk)\b/i.test(s.replace(/Win32_\w+/g, '')) ? cmdlet : undefined;
  if (/^(Set|New)-Alias$/i.test(cmdlet)) return args.some((a) => !a.startsWith('-') && psChange(a, [])) ? cmdlet : undefined;
  if (/^Tee-Object$/i.test(cmdlet) && /-Variable\b/i.test(s)) return undefined;
  if (/^Set-ExecutionPolicy$/i.test(cmdlet) && /\bProcess\b/i.test(s)) return undefined;
  // `Remove-Item alias:rd`, `Set-Item env:X`: this PowerShell's own memory.
  if (/^(Remove|Set|New|Clear)-Item$/i.test(cmdlet) && /^(alias|env|variable|function):/i.test(args.find((a) => !a.startsWith('-')) ?? '')) return undefined;
  return (PS_CHANGES.test(cmdlet) && !PS_SESSION.test(cmdlet)) || PS_NEW.test(cmdlet) ? cmdlet : undefined;
}

/** .NET and COM calls in PowerShell, on the text with its strings blanked. */
const PS_DOTNET: [RegExp, string][] = [
  [/\[(System\.)?IO\.(File|Directory|FileInfo|DirectoryInfo)\]::(Delete|Write\w*|Append\w*|Move|Copy|Create\w*|Replace|Set\w+|OpenWrite|Encrypt|Decrypt)\b/i, `the .NET call changes a file: ${LOOK}`],
  [/\[(System\.)?IO\.Path\]::GetTempFileName\b/i, `it makes a file: ${PRINT}`],
  [/\[(System\.)?IO\.Compression\.ZipFile\]::(CreateFrom|ExtractTo)\w+/i, 'it writes files: use [IO.Compression.ZipFile]::OpenRead'],
  [/\[(Microsoft\.)?Win32\.Registry\]::SetValue\b|\.(DeleteSubKey\w*|DeleteValue|CreateSubKey)\s*\(/i, 'it changes the registry: use Get-ItemProperty'],
  [/\[(System\.)?Environment\]::SetEnvironmentVariable\s*\([^,]*,[^,]*,/i, 'a lasting environment variable is a setting: set $env:X, for this script only'],
  [/\.(Delete|MoveTo|CopyTo|SetAccessControl|Kill|CloseMainWindow|Save|SaveAs|Put|Terminate)\s*\(/i, `the method changes something: ${LOOK}`],
  [/\bIO\.(StreamWriter|BinaryWriter)\b/i, `it writes a file: ${PRINT}`],
  [/\.(CreationTime|LastWriteTime|LastAccessTime|Attributes|IsReadOnly)(Utc)?\s*[-+]?=(?!=)/i, 'it changes the file: only read the property'],
];

const PYTHON: [RegExp, string][] = [
  [/\bos\.(remove|unlink|rmdir|removedirs|rename|renames|replace|mkdir|makedirs|chmod|chown|lchown|truncate|ftruncate|symlink|link|utime|mkfifo|kill|killpg|setxattr|removexattr)\s*\(/, LOOK],
  [/\bshutil\.(rmtree|move|copy\w*|chown|make_archive|unpack_archive)\s*\(/, LOOK],
  [/\bopen\s*\((?:[^()]|\([^()]*\))*,\s*(?:mode\s*=\s*)?[rbuf]*(['"])(?=[rbtU+]*[wax+])[rwaxbtU+]{1,4}\1/, PRINT],
  [/\.open\s*\(\s*(?:mode\s*=\s*)?(['"])(?=[rbtU+]*[wax+])[rwaxbtU+]{1,4}\1/, PRINT],
  [/\.(write_text|write_bytes|unlink|rmdir|touch|mkdir|symlink_to|hardlink_to|rmtree|extractall|terminate|kill)\s*\(/, LOOK],
  [/\btempfile\.(mkstemp|mkdtemp|NamedTemporaryFile|TemporaryDirectory)\s*\(/, PRINT],
  [/\bwinreg\.(SetValue\w*|DeleteKey\w*|DeleteValue|CreateKey\w*)\s*\(/, 'read it with winreg.QueryValueEx'],
];
const NODE: [RegExp, string][] = [
  [/\b(rm|unlink|rmdir|rename|writeFile|appendFile|mkdir|mkdtemp|copyFile|cp|truncate|ftruncate|chmod|chown|utimes|lutimes|symlink|link)Sync\s*\(/, LOOK],
  [/\b(fs|fsp|promises|fsPromises)(['"]\))?\.(rm|unlink|rmdir|rename|writeFile|appendFile|mkdir|mkdtemp|copyFile|cp|truncate|chmod|chown|utimes|symlink|link|createWriteStream)\s*\(/, LOOK],
  [/\b(createWriteStream|writeFile|appendFile|unlink)\s*\(/, PRINT],
  [/\bopen(Sync)?\s*\([^)]*,\s*(['"])(w|a|r\+)[xs+]*\2/, PRINT],
  [/\bprocess\.kill\s*\((?![^)]*,\s*0\s*\))/, ASK],
];
/** A command line a Python or Node script starts: its first literal and the rest of the source line. */
const SPAWNED = /\b(?:os\.system|os\.popen|subprocess\.\w+|execSync|exec|spawnSync|spawn|execFileSync|execFile)\s*\(\s*(?:\[\s*)?[rbf]*(['"`])((?:\\.|(?!\1).)*)\1(.*)/g;
const SPAWNS_UNREAD = /\b(os\.system|os\.popen|subprocess\.(run|call|check_\w+|Popen)|execSync|spawnSync|execFileSync)\s*\(\s*\[?\s*[^\s'"`[rbf]/;

const shown = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 160);
const PIPED = 'its script comes from another command, so it was not checked';
export const UNSEEN = 'the script is a file on the machine: its text was not checked';

class Judge {
  readonly found: Finding[] = [];
  readonly os: RemoteOs | undefined;
  constructor(os: RemoteOs | undefined) {
    this.os = os;
  }

  add(level: Finding['level'], line: number, code: string, why: string): void {
    if (!this.found.some((f) => f.line === line && f.why === why)) this.found.push({ level, line, code: shown(code), why });
  }

  script(lang: Lang, source: string, line: number, depth = 0): void {
    if (depth > 6) return this.add('log', line, source, 'nested too deep to judge');
    const text = source.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
    if (lang === 'python' || lang === 'node') return this.program(lang, text, line, depth);
    const lexed = lang === 'powershell' ? lexPowershell(text, line) : lang === 'cmd' ? lexCmd(text, line) : lexPosix(text, line);
    if (lang === 'powershell') this.powershellText(text, lexed.masked, lexed.functions, line);
    const own = new Set(lexed.functions.map((f) => f.name.toLowerCase()));
    lexed.cmds.forEach((c, n) => {
      const code = c.words.join(' ');
      for (const w of c.writes) if (!NOWHERE.test(w)) this.add('refuse', c.line, `${code} > ${w}`, `it writes the file ${shown(w)}: ${PRINT}`);
      this.command(lang, c, own, depth, lexed.cmds[n - 1]);
    });
  }

  private powershellText(text: string, masked: string, functions: { name: string; line: number }[], line: number): void {
    for (const f of functions) {
      const target = PS_ALIASES.get(f.name.toLowerCase());
      if (target)
        this.add(
          'refuse',
          f.line,
          `function ${f.name}`,
          `${f.name} is PowerShell's alias of ${target}, and an alias wins over a function: every call of ${f.name} would run ${target} (w11622: 32 files of a machine were deleted this way). Give the function a Verb-Noun name of its own, such as Read-Part`,
        );
    }
    const lines = text.split('\n');
    masked.split('\n').forEach((l, n) => {
      for (const [re, why] of PS_DOTNET) if (re.test(l)) this.add('refuse', line + n, lines[n], why);
      if (/\[scriptblock\]::Create|\.Invoke(Script|Verb)?\s*\(|-ComObject\b/i.test(l)) this.add('log', line + n, lines[n], 'it runs code this check cannot read');
    });
  }

  private command(lang: 'posix' | 'powershell' | 'cmd', c: Cmd, own: Set<string>, depth: number, before?: Cmd): void {
    let w = c.words;
    if (lang === 'posix') {
      if (w[0] === 'function') w = w.slice(2);
      while (w.length && (KEYWORDS.has(w[0]) || /^[A-Za-z_]\w*\+?=/.test(w[0]))) w = w.slice(1);
      if (/^(for|case|select)$/.test(w[0] ?? '')) return;
    }
    const code = w.join(' ');
    const through = w[0];
    w = afterPrefix(w, lang);
    if (!w.length) return;
    const [first, ...args] = w;
    const name = base(first);
    if (own.has(first.toLowerCase()) && !(lang === 'powershell' && PS_ALIASES.has(name))) return;
    if ((lang === 'cmd' ? /^[$%(]/ : /^[$(]/).test(first) || (/^[&.]$/.test(first) && /^[$(]/.test(args[0] ?? ''))) return this.add('log', c.line, code, 'the command is in a variable');
    if (lang === 'powershell') {
      const cmdlet = psChange(first, args);
      if (cmdlet) {
        const what = cmdlet.toLowerCase() === first.toLowerCase() ? first : `${first} is PowerShell's ${cmdlet}, which`;
        const instead = /Content|File|Export|Tee/i.test(cmdlet) ? PRINT : /Item|mkdir/i.test(cmdlet) ? LOOK : ASK;
        return this.add('refuse', c.line, code, `${what} changes the machine: ${instead}${name === 'sc' ? ' (for services, type sc.exe)' : ''}`);
      }
      const real = PS_ALIASES.get(first.toLowerCase());
      if (/^(Invoke-Expression|Start-Process|Invoke-Command)$/i.test(real ?? first)) {
        const target = args.find((a) => !a.startsWith('-'));
        if (/^Start-Process$/i.test(real ?? first) && target) {
          const rest = args.filter((a) => a !== target && !a.startsWith('-')).flatMap((a) => a.split(/[\s,]+/));
          this.command('cmd', { ...c, words: [target, ...rest] }, own, depth);
        }
        this.add('log', c.line, code, `${real ?? first} runs what this check cannot read`);
      }
      // gci | % Delete: ForEach-Object calls the method it is given by name.
      if (/^ForEach-Object$/i.test(real ?? first) && args.some((a) => /^['"]?(Delete|MoveTo|CopyTo|Kill|Create|CreateSubdirectory|Encrypt|Decrypt|SetAccessControl|Stop|Start|Terminate|Change)['"]?$/i.test(a)))
        return this.add('refuse', c.line, code, `it calls a method that changes something on every item: ${LOOK}`);
      if (real) return;
    }
    if (/^(eval|source|\.)$/.test(first)) {
      if (first === 'eval' && args.length) this.script('posix', args.join(' '), c.line, depth + 1);
      return this.add('log', c.line, code, `${first} runs what this check cannot read`);
    }
    if (this.interpreter(name, args, c, depth, before)) return;
    if (name === 'find' && lang !== 'cmd') {
      const e = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
      if (e >= 0) this.command(lang, { ...c, words: args.slice(e + 1) }, own, depth);
    }
    if (/^(--help|--version|\/\?)$/.test(args.join(' '))) return;
    const rule = SOMETIMES.get(name);
    const why = rule ? rule(args, args.join(' ')) : ALWAYS.get(name);
    if (why === IN_VARIABLE) this.add('log', c.line, code, why);
    else if (why) this.add('refuse', c.line, code, `${name}${through === 'xargs' ? ' (through xargs)' : ''} changes the machine: ${why}`);
  }

  /** A shell or interpreter: its script is judged too, wherever it comes from. True when it was one. */
  private interpreter(name: string, args: string[], c: Cmd, depth: number, before?: Cmd): boolean {
    const p = invocation(name, args);
    if (!p) return false;
    const code = `${name} ${args.join(' ')}`;
    if (p.text !== undefined) this.script(p.lang, p.text, c.line, depth + 1);
    else if (p.file !== undefined) this.add('log', c.line, code, UNSEEN);
    else {
      const fed = c.fed.length ? c.fed : (before?.fed ?? []);
      for (const f of fed) this.script(p.lang, f.text, f.line, depth + 1);
      if (!fed.length) this.add('log', c.line, code, PIPED);
    }
    return true;
  }

  private program(lang: 'python' | 'node', text: string, line: number, depth: number): void {
    text.split('\n').forEach((raw, n) => {
      const l = raw.replace(lang === 'python' ? /^\s*#.*$/ : /^\s*\/\/.*$/, '');
      for (const [re, why] of lang === 'python' ? PYTHON : NODE) if (re.test(l)) this.add('refuse', line + n, raw, `it changes a file or a process: ${why}`);
      for (const m of l.matchAll(SPAWNED)) {
        const list = /\(\s*\[|execFile|spawn/.test(m[0].slice(0, m[0].indexOf(m[1])));
        const rest = [...m[3].matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((x) => x[2]);
        const words = [m[2], ...rest].map((x) => x.replace(/\\(['"\\])/g, '$1'));
        if (list) this.command('posix', { words, line: line + n, writes: [], fed: [] }, new Set(), depth + 1);
        else this.script(this.os === 'win32' ? 'cmd' : 'posix', words[0], line + n, depth + 1);
      }
      if (SPAWNS_UNREAD.test(l)) this.add('log', line + n, raw, 'it starts a command that is in a variable');
    });
  }
}

/** A program's name without its folder and .exe, in lower case. */
function base(w: string): string {
  return w
    .replace(/^.*[\\/](?=[^\\/])/, '')
    .replace(/\.(exe|cmd|bat|com)$/i, '')
    .toLowerCase();
}

/** The command after `sudo`, `env X=1`, `timeout 5`, `xargs -n 1` and the like. */
function afterPrefix(words: string[], lang: Lang): string[] {
  let w = words;
  while (w.length && PREFIX.has(base(w[0])) && !(lang === 'powershell' && base(w[0]) === 'start')) {
    const p = base(w[0]);
    w = w.slice(1);
    if (p === 'command' && /^-[vV]$/.test(w[0] ?? '')) return [];
    while (w.length && (w[0].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[0]) || (p === 'start' && /^(\/\w+)?$/.test(w[0])))) {
      const takesValue = /^-([ugnsIPLdkc]|-user|-signal)$/.test(w[0]) && !(p === 'env' && w[0] === '-i');
      w = w.slice(takesValue ? 2 : 1);
    }
    if (/timeout$/.test(p) && /^[\d.]+[smhd]?$/.test(w[0] ?? '')) w = w.slice(1);
  }
  return w;
}

export interface Invocation {
  lang: Lang;
  /** The script itself, when the command line holds it. */
  text?: string;
  /** A script file on the machine, and its arguments. With neither this nor `text` the script comes on stdin. */
  file?: string;
  args?: string[];
}

/** How an interpreter gets its script, or undefined when `name` is none, or only prints its version. */
export function invocation(name: string, args: string[]): Invocation | undefined {
  if (args.length === 1 && /^(--version|-V|-v|--help|-h|\/\?)$/.test(args[0])) return undefined;
  if (name === 'powershell' || name === 'pwsh') return powershellInvocation(name, args);
  if (name === 'cmd') {
    const i = args.findIndex((a) => /^\/[ck]/i.test(a));
    if (i < 0) return { lang: 'cmd' };
    const rest = [args[i].slice(2), ...args.slice(i + 1)].filter(Boolean);
    return { lang: 'cmd', text: rest.length === 1 ? rest[0] : rest.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') };
  }
  if (/^(ba|z|da|k|a)?sh$/.test(name)) {
    for (let i = 0; i < args.length; i++) {
      if (/^[-+]o$/.test(args[i])) i++;
      else if (/^-[a-z]*c[a-z]*$/.test(args[i])) return { lang: 'posix', text: args.slice(i + 1).find((a) => !a.startsWith('-')) ?? '' };
      else if (/^-([a-z]*s[a-z]*)?$/.test(args[i])) return { lang: 'posix' };
      else if (!args[i].startsWith('-')) return { lang: 'posix', file: args[i], args: args.slice(i + 1) };
    }
    return { lang: 'posix' };
  }
  if (/^(python|pypy)[\d.]*$|^py$/.test(name)) {
    for (let i = 0; i < args.length; i++) {
      if (/^-[A-Za-z]*c$/.test(args[i])) return { lang: 'python', text: args[i + 1] ?? '' };
      if (args[i] === '-m') return { lang: 'python', file: args[i + 1] ?? '' };
      if (args[i] === '-') return { lang: 'python' };
      if (/^-[WX]$/.test(args[i])) i++;
      else if (!args[i].startsWith('-')) return { lang: 'python', file: args[i], args: args.slice(i + 1) };
    }
    return { lang: 'python' };
  }
  if (name === 'node' || name === 'nodejs') {
    for (let i = 0; i < args.length; i++) {
      if (/^(-e|-p|-pe|--eval|--print)$/.test(args[i])) return { lang: 'node', text: args[i + 1] ?? '' };
      if (args[i].startsWith('--eval=')) return { lang: 'node', text: args[i].slice(7) };
      if (args[i] === '-') return { lang: 'node' };
      if (/^(-r|--import|--require)$/.test(args[i])) i++;
      else if (!args[i].startsWith('-')) return { lang: 'node', file: args[i], args: args.slice(i + 1) };
    }
    return { lang: 'node' };
  }
  if (name === 'ssh') {
    let i = 0;
    while (args[i]?.startsWith('-')) i += /^-[BbcDEeFIiJLlmOopQRSWw]$/.test(args[i]) ? 2 : 1;
    const text = args.slice(i + 1).join(' ');
    return text ? { lang: guessOs(text) === 'win32' ? langOf(text, 'win32') : 'posix', text } : { lang: 'posix' };
  }
  return undefined;
}

function powershellInvocation(name: string, args: string[]): Invocation {
  const lang = 'powershell' as const;
  for (let i = 0; i < args.length; i++) {
    const o = args[i].toLowerCase().replace(/^\//, '-');
    const next = args[i + 1];
    if (o === '-') return { lang };
    if (!o.startsWith('-')) return name === 'pwsh' ? { lang, file: args[i], args: args.slice(i + 1) } : { lang, text: args.slice(i).join(' ') };
    if (/^-(e|ec|en|enc.*)$/.test(o)) return { lang, text: Buffer.from(next ?? '', 'base64').toString('utf16le') };
    if (/^-(c|com.*)$/.test(o)) return next === '-' || next === undefined ? { lang } : { lang, text: args.slice(i + 1).join(' ') };
    if (/^-f(i.*)?$/.test(o)) return next === '-' || next === undefined ? { lang } : { lang, file: next, args: args.slice(i + 2) };
    if (/^-(ex.*|ep|v|ver.*|in.*|ou.*|o|if|of|w|wi.*|ps.*|conf.*|wd|wo.*|settings.*)$/.test(o)) i++;
  }
  return { lang };
}

/** The machine's system when the portal does not know it: by what the command looks like. */
export const guessOs = (command: string): RemoteOs | undefined => (/\b(powershell|pwsh|cmd)(\.exe)?\s|(^|[\s"'])[A-Za-z]:[\\/]|(^|[\s(|;])[A-Z][a-z]+-[A-Z][a-z]+/.test(`${command} `) ? 'win32' : undefined);

/** Which language the machine's login shell reads the command in. Windows has two, by its sshd's DefaultShell. */
function langOf(command: string, os: RemoteOs | undefined): 'posix' | 'cmd' | 'powershell' {
  if (os !== 'win32') return 'posix';
  if (/^\s*(powershell|pwsh|cmd)(\.exe)?\b/i.test(command)) return 'cmd';
  return /\$\w|\$\(|(^|[\s(|;])[A-Za-z]+-[A-Z][A-Za-z]+/.test(command) ? 'powershell' : 'cmd';
}

function commandsOf(command: string, os: RemoteOs | undefined): { lang: 'posix' | 'cmd' | 'powershell'; cmds: Cmd[] } {
  const lang = langOf(command, os);
  return { lang, cmds: (lang === 'posix' ? lexPosix : lang === 'cmd' ? lexCmd : lexPowershell)(command).cmds };
}

/** The one interpreter a remote command is, or undefined. */
export function wholeInvocation(command: string, os: RemoteOs | undefined): Invocation | undefined {
  const { cmds } = commandsOf(command, os);
  const [c] = cmds;
  if (cmds.length !== 1 || c.writes.length || c.fed.length || !c.words.length) return undefined;
  return invocation(base(c.words[0]), c.words.slice(1));
}

/** The language of the script the remote command reads from stdin. Undefined: stdin is data, and is passed on unread. */
export function stdinLang(command: string, os: RemoteOs | undefined): Lang | undefined {
  const { lang, cmds } = commandsOf(command, os);
  if (!cmds.length) return os === 'win32' ? 'cmd' : 'posix';
  for (const c of cmds) {
    let w = c.words;
    if (w.includes('xargs')) continue;
    while (w.length && (KEYWORDS.has(w[0]) || /^[A-Za-z_]\w*=/.test(w[0]))) w = w.slice(1);
    w = afterPrefix(w, lang);
    const p = w.length ? invocation(base(w[0]), w.slice(1)) : undefined;
    if (p && p.text === undefined && p.file === undefined && !c.fed.length) return p.lang;
  }
  return undefined;
}

/** Judge a remote command and the script on its stdin (read stdin only when stdinLang names its language). */
export function checkRemote(command: string, os: RemoteOs | undefined, stdin?: string): Finding[] {
  const feeds = stdin === undefined ? undefined : stdinLang(command, os);
  const inline = new Judge(os);
  inline.script(langOf(command, os), command, 1);
  if (!feeds || stdin === undefined) return inline.found;
  const fed = new Judge(os);
  fed.script(feeds, stdin, 1);
  return [...inline.found.filter((f) => f.why !== PIPED), ...fed.found];
}

/** What a refused command prints. */
export function refusalText(findings: Finding[]): string {
  const no = findings.filter((f) => f.level === 'refuse');
  return [
    'REFUSED: this is a read-only diagnosis job, and nothing was run (docs/ops-worker.md, "Read-only diagnosis jobs").',
    ...no.slice(0, 8).map((f) => `  line ${f.line}: ${f.code}\n    ${f.why}`),
    ...(no.length > 8 ? [`  and ${no.length - 8} more`] : []),
  ].join('\n');
}
