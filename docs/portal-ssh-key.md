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
- sshd's logins of the last 65 minutes: macOS `log show` (sshd processes), Linux `journalctl _COMM=sshd`, Windows the
  `OpenSSH/Operational` event log;
- whether the account is an administrator (Windows: the installer's own token probe; macOS `admin`, Linux
  `sudo`/`wheel`/`admin` groups) and whether `sudo -n` answers without a password (the key would then be root).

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
cannot read is reported as unread, never as fine (Windows' `administrators_authorized_keys` needs elevation to read).
The line never carries the key or its fingerprint.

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
| `machine_daemon` start, stop, restart | server/machineDeploy.ts | no |
| Offline backstop, legacy redeploy, remove_machine unload, ssh registration checks | server/machines.ts, machineDeploy.ts | no |
| The ops worker's `fff-ops-ssh` (and scp, sftp) | deploy/vm/guest | per job |
| `fff-machine-ssh --check` | deploy/vm/guest/fff-machine-ssh | no |
| fff-migrate (one time) | deploy/vm | no |

No route uses agent, port or X11 forwarding, so all three are off in the strict line. Backups use their own key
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
  unless a NOPASSWD rule exists; the audit reports that rule if it finds one. **These machines can move now**: the
  strict line only, same account.
- **Windows** (BEAST as rydin, LothDesktop as Lothsahn): both administrators, and their key line lives in
  `C:\ProgramData\ssh\administrators_authorized_keys`, which sshd reads for every administrator account. Jobs that need
  an elevated token: scheduled task and runner restarts, the firewall rule rerun, the elevated update step. lothsahn
  approved this route for BEAST. The narrow replacement is the w7248/w7327 SYSTEM baseline runner (`FFFactoryBaseline`,
  hourly, docs/worker-install.md): the daemon asks it, over the link, for the named admin jobs, and the ssh account
  can then be a standard user. That is stage 3; until it lands, Windows keeps the administrator account with the
  strict line.

## The way back without this key

If an enforced entry refuses the portal:

1. **The daemon's link** keeps working: it does not use ssh. `machine_update` over the link reruns the installer, which
   writes the key line again (with `helper_heal` where needed); local workers in that machine's sandboxes run
   commands as the account.
2. **The checkout pin's switch** `set_app_config checkoutPin {"machines":{"lothdesktop":"warn"}}` (lothsahn's rule)
   and the enforce stage's own per-machine mode (`portalSsh`), set back to `warn`, rewrite the line on the next update.
3. **Windows' administrators' file** needs elevation: the SYSTEM baseline runner, or a person at the desk accepting the
   installer's UAC prompt.

Stage 2 tests route 1 on LothDesktop before it enforces anything.

## Stages still to come (each its own pull request, review and go)

2. **Enforce, LothDesktop first** (lothsahn's go): the installer and updater write the strict line with every tailnet
   address the portal reports (IPv4 and IPv6), keep the last good address so a failed `tailscale ip` never drops
   `from=`, remove duplicate lines and the key where the portal lists the machine unused, per-machine `portalSsh` mode
   `warn`/`enforce`. Then every machine.
3. **Non-admin on Windows**: the admin jobs through the baseline runner, then the ssh account a standard user.
