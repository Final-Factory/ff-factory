# The portal's ssh key: how it is authorized, and tightening it (w7722)

The portal VM (account `fff`) holds one ssh key, `/srv/fff/home/.ssh/id_ed25519` (comment `fff-portal@fff-portal`). Every
machine that joined with ssh authorizes it, and the portal and the ops worker use it to reach those machines when the
daemon's link cannot do the job. w7722 (lothsahn, from security review w5450, finding 7) tightens it: a `from=` of the
portal's tailnet addresses on every entry, the forwarding options off, a non-administrator account where the jobs allow,
and the key removed where its ssh is unused, installed that way by the one installer and updater on every OS.

lothsahn's lockout rule binds every stage: **warn first** (log what would be refused, refuse nothing), a **tested way
back in that does not need this key**, an **independent review** before anything enforces, warn and enforce in
**separate pull requests**, and enforce **on LothDesktop first, then every machine, only with lothsahn's go**.

## Stage 1 (this change): the warn-only audit

Nothing is refused, removed or rewritten. Each daemon reads, as its own account and unelevated:

- the authorized_keys files root.json records the key in (`outside`, kind `authorized-key`) and `~/.ssh/authorized_keys`;
- sshd's logins of the last 65 minutes: macOS `log show --info` (sshd logs "Accepted publickey" at info level), Linux
  `journalctl _COMM=sshd _COMM=sshd-session _COMM=sshd-auth` (only when the account is root or in `systemd-journal`,
  `adm` or `wheel`: anyone else sees only their own journal, so it is reported unread), Windows the
  `OpenSSH/Operational` event log through `Get-WinEvent -LogName ... -FilterXPath` (the `-FilterHashtable` form answers
  "no events" for a log it may not read: measured on LothDesktop by review w7729);
- whether the account is an administrator (Windows: the installer's own token probe; macOS `admin`, Linux
  `sudo`/`wheel`/`admin` groups) and, for an administrator only, whether `sudo -n -l` answers without a password (a sudo
  rule that needs none; `-l` lists and runs nothing).

It judges them against what the portal says at connect (`portal_ssh`: the key's public base64, `tailscale ip`'s IPv4 and
IPv6 addresses, and whether the portal uses this machine's ssh at all) and writes one line, every hour, to its
`daemon.log` and to the portal, which logs it to its journal when it changes and once a day:

```
machine m5: portal ssh key (w7722, warn only, nothing refused): 1 key line(s); logins in 65 min: 3 from the portal, 0 from elsewhere; account: administrator. WARNING (nothing refused): would add no-port-forwarding to /Users/x/.ssh/authorized_keys:4
```

What a warning means: what enforce would change there. `would add from=` (a hand-pasted line from before w568 that any
address may use), `would rewrite from=` / `would narrow from=`, `would add <options>`, `would keep one line` (duplicates),
`would remove` (the portal does not use this machine's ssh), and above all **`would refuse N login(s) ... from <addr>`**:
a real login by the portal's key from an address that is not one the portal reports. That line is the lockout warning
(for example the portal reaching a machine over IPv6 while the entry names only its IPv4). A file or log the account
cannot read is a `cannot tell:` warning, never fine (Windows' `administrators_authorized_keys` needs elevation to
read); so is a key found in none of the files read on a machine whose ssh the portal uses, and portal addresses that
are unknown. The line counts the sshd records its reader returned: a clean read of none ends `no logins seen to check`,
never `ok`, so a reader that sees nothing shows as such. The line never carries the key or its fingerprint.

The evidence for every machine: `portal_logs` grep `portal ssh key (w7722` on the portal's journal, or a machine's own
`daemon.log`.

`set_app_config portalSsh {"unused":["ffbox", ...]}` lists the machines whose ssh the portal never uses (default
`["ffbox"]`); a machine that joined without ssh (`noSsh`, w4674) is counted unused too. `null` puts the default back.

## What uses the key (sourced)

From the code (2026-12-02, main 94cbb3fd):

| Route | Where | Needs admin |
| --- | --- | --- |
| Rollout fallback update, rollback, tools runs when a daemon cannot take them over its link | server/machineRollout.ts | Windows elevated update only |
| The w1742 firewall rule rerun | server/machineRollout.ts | yes (Windows; the only route that needs it everywhere it runs) |
| Windows install and update over ssh | server/machineDeployWin.ts | yes: the elevated step |
| `machine_daemon` start, stop, restart | server/machineDeploy.ts | no |
| Offline backstop, legacy redeploy, remove_machine unload, ssh registration checks | server/machines.ts, machineDeploy.ts | no |
| The ops worker's `fff-ops-ssh` (and scp, sftp) | deploy/vm/guest | per job |
| `fff-machine-ssh --check` | deploy/vm/guest/fff-machine-ssh | no |
| fff-migrate (one time) | deploy/vm | no |

No route uses agent, port or X11 forwarding, so all three are off in the strict line (`deploy/vm/guest/fff-ops-ssh`
passes `ForwardAgent=no ForwardX11=no ClearAllForwardings=yes`; no `-A`, `-L`, `-R` or `-D` in the portal's routes). Backups use their own key
(`/etc/fff/backup_ed25519`), not this one.

Measured use (portal journal, 2026-11-25 to 12-02, read through `portal_logs`):

- **BEAST** (account rydin, an administrator): heavy. The w7573 runner idle and restart check every 5 minutes (scheduled
  tasks, runner processes, `whoami /groups`), and w7327's scripts.
- **LothDesktop** (Lothsahn, an administrator): logs, process control, killing a job, pausing.
- **M5, Biscuit**: reading daemon logs; **M3, Biscuit**: the `gh api` route.
- **LothLaptop**: tried, but it joined without ssh (noSsh), so nothing reaches it.
- **FFBox**: never reached: the VM's firewall drops traffic from the VM to its own host (docs/portal-on-ffbox-host.md,
  "the VM cannot reach its host"), and it is not in machines.ssh. Its key is unused: the audit says `would remove`.
- The fff-update check at 15:39Z on 2026-12-02: Biscuit, BEAST, Loth2800 (LothDesktop) and M5 answered; M3 timed out on
  port 22.

## Administrator or not

- **macOS and Linux**: the ssh account is the daemon's own account (benryding on M3 and M5, ben-ryding on Biscuit).
  The daemon's `launchctl gui/<uid>` and `systemctl --user` control needs that account, so a separate non-admin account
  would break restarts. On the Macs it is in the `admin` group, but sudo needs a password, so the key does not give root
  unless a NOPASSWD rule exists; the audit reports such a rule if `sudo -n -l` finds one (it may cover only some
  commands, so this can warn when the key is not root). **These machines can move now**: the
  strict line only, same account.
- **Windows** (BEAST as rydin, LothDesktop as Lothsahn): both administrators, and their key line lives in
  `C:\ProgramData\ssh\administrators_authorized_keys`, which sshd reads for every administrator account. Jobs that need
  an elevated token: scheduled task and runner restarts, the firewall rule rerun, the elevated update step. lothsahn
  approved this route for BEAST. The narrow replacement is the w7248/w7327 SYSTEM baseline runner (`FFFactoryBaseline`,
  hourly, docs/worker-install.md): the daemon asks it, over the link, for the named admin jobs, and the ssh account
  can then be a standard user. That is stage 3; until it lands, Windows keeps the administrator account with the
  strict line.

## Stage 2: enforce, one machine at a time (w7957)

`set_app_config portalSsh {"machines":{"lothdesktop":"enforce"}}` puts one machine in enforce; every machine not named
is `warn`, and `"warn"` (or removing the entry) is the switch back. The setting applies to the running portal at once,
with no restart (w8245: before that fix it reached config.json only, and the portal kept the old value until it
restarted); a daemon gets the new mode in its `portal_ssh` message when it next connects. The mode reaches the installer through the answer
it already fetches (`GET /machine/ssh`, with the machine's own credential), so it needs no new flag. On the next
install or update the machine's installer:

- writes the one strict line, `from="<every tailnet address the portal has, IPv4 and IPv6>",no-agent-forwarding,
  no-port-forwarding,no-X11-forwarding ssh-ed25519 ...`, replacing the key's first line in place and removing every
  later line for the same key (duplicates); comments and other keys stay (`scripts/worker/portalSsh.ts withStrictKey`);
- never loosens: the portal keeps its last good addresses in `<dataDir>/portal-ssh-addrs.json`, and a line the portal
  sends without `from=` (it never read its own address) leaves the machine's existing `from=` in place;
- on a Windows administrator, writes the admin file through the install's administrator step (`strict` on its
  `authorize-key` step, checked by `elevatedCheck.ts`) and removes the key from the account's own
  `~/.ssh/authorized_keys`, which sshd ignores for an administrator while `sshd_config` keeps Windows' default
  `Match Group administrators` block (check that block on the machine before enforcing it);
- where the portal lists the machine in `portalSsh.unused`, removes the key instead of writing it (the admin file
  through the administrator step). An install or update run without ssh (`--no-ssh`, a machine that joined so) or on a
  computer where no sshd answers skips the key step altogether, so it removes nothing there; the audit still names a
  key it finds.

A rerun writes the same line and changes nothing. The audit line then says `(w7722, enforce (w7957))`.

Warn (the default) is the line as before w7957: the portal's IPv4 now, written as before.

### Who can write the Windows admin file

`C:\ProgramData\ssh\administrators_authorized_keys` takes elevation. Traced on main 34057d9a (w7957):

- **An update over the daemon's link** runs as the daemon, never elevated (`server/machineRollout.ts`, the logon task
  is `LeastPrivilege`). Its administrator step runs only with a UAC prompt accepted at the PC, and only when
  `helper_heal` is on and a helper reads off the baseline (`scripts/worker/helperAsks.ts helperHealDecision`); the key
  alone never raises it (it is judged by root.json, the file being unreadable unelevated). So **on a Windows
  administrator the link alone cannot rewrite the admin file.** On macOS, Linux and a Windows standard account it can:
  the file is the account's own, written in the installer's own process.
- **An update over the portal's ssh** into an administrator is elevated: the step runs with no prompt. This is the
  route that writes enforce on LothDesktop and BEAST.
- **A person at the PC** running `install.ps1 -Update` from an administrator PowerShell. A link update raises no
  administrator prompt for the key alone (the key is not part of the helper baseline it heals), so accepting a prompt
  is no route for it.
- The SYSTEM baseline runner has no key job (`scripts/worker/baselineEnforce.ts`: "No firewall, key, dev-drive or
  removal step").

## The way back without this key

If an enforced entry refuses the portal:

1. **The daemon's link keeps working**: it does not use ssh, so everything the portal does over the link goes on.
2. **Switch the machine back**: `set_app_config portalSsh {"machines":{"<id>":"warn"}}`. The portal's answer changes
   at once, with no portal restart (w8245; the read-back shows the whole new value); the machine's key line changes
   at its next install or update (step 3). The value replaces the whole setting: machines not named go back to warn,
   and `unused` back to its default unless given too. lothsahn's rule also names
   `set_app_config checkoutPin {"machines":{"lothdesktop":"warn"}}`, but that is the checkout pin's switch (w7100), a
   different feature: it does not change this key's line.
3. **Rewrite the line without ssh**:
   - macOS, Linux and a Windows standard account: `machine_update` over the link; the installer writes the warn line
     unattended.
   - A Windows administrator (LothDesktop, BEAST): a person at the PC running `install.ps1 -Update` from an
     administrator PowerShell, or an update over the portal's ssh while it still gets in. Stage 3 (a standard account)
     moves the line into the account's own file and makes this an unattended link update too.

Stage 2 tests step 3 on LothDesktop before it enforces anything.

## Stages still to come (each its own pull request, review and go)

3. **Non-admin on Windows** (w7958): the admin jobs through the baseline runner, then the ssh account a standard user.
   It also makes the way back on Windows an unattended link update.

## Not yet measured

- Whether macOS `log show --info` keeps an hour of sshd's info messages (they are held in memory by default): the first
  lines from M3 and M5 after the deploy show it, by their `sshd record(s) read` count in an hour the ops worker used
  their ssh. An agent's sandbox cannot run `log` (it answers "Cannot run while sandboxed"), so the daemon measures it.
- The matcher here is for warnings only. The enforce stage writes the portal's literal addresses and does not decide
  what to keep from this matcher's verdict.
