# Installing the portal VM on the FFBox host: the runbook

One command on the FFBox host (Ubuntu 24.04), run by Lothsahn as root, installs the host side and then the portal
inside the VM, and sets the portal up: Tailscale and Funnel, GitHub and the base clone,
config.json and the backups. It asks for everything it needs first, before it changes anything, and stores the answers
in `/etc/fff-vm`, so running it again (or rebuilding the VM) asks nothing it already knows. The design and the reasons
are in [docs/portal-on-ffbox-host.md](../../docs/portal-on-ffbox-host.md). Every step is idempotent: a run that stops
can be run again after its cause is fixed, and it does only what is missing.

**What it does not do:** move the portal. BEAST keeps running the real one. The VM gets an empty portal that nobody can
sign in to, because logins exist only once someone runs `node server/user.ts` inside the VM. The data moves later, with
one command in the VM, `fffctl migrate`: first a dry run (section 4 below), then the cut-over (section 5).

**Do not install Tailscale on the FFBox host.** Tailscale runs inside the VM only. A tailnet on the host would put BEAST
and the Macs within reach of FFBox's `ffdev` containers (design 1.4, rule 1).

## 1. Ben, in the Tailscale admin console

1. **The policy** (Access controls): the tag, the portal's grants, and Funnel for the tag only.

   ```jsonc
   "tagOwners": { "tag:fff-portal": ["autogroup:admin"] },
   "hosts": { "beast": "100.x.x.x", "lothdesktop": "100.x.x.x", "m3": "100.x.x.x", "m5": "100.x.x.x", "biscuit": "100.x.x.x" },
   "grants": [
     // every device on the tailnet's own logins reaches every other (people's ssh into the machines included)
     { "src": ["autogroup:member"], "dst": ["autogroup:member"], "ip": ["*"] },
     // people's devices and the machines reach the portal's HTTPS (Funnel serves the public side by itself)
     { "src": ["autogroup:member"], "dst": ["tag:fff-portal"], "ip": ["tcp:443"] },
     // the portal deploys and backs up to the machines over ssh, and nothing else
     { "src": ["tag:fff-portal"], "dst": ["beast", "lothdesktop", "m3", "m5", "biscuit"], "ip": ["tcp:22"] }
   ],
   "nodeAttrs": [ { "target": ["tag:fff-portal"], "attr": ["funnel"] } ]
   ```

   **Done (Ben, 2026-10-05):** the tailnet runs these rules in place of the default allow-all, checked by Ben. The
   policy before the change is kept as [`tailnet-policy-before-2026-10-05.hujson`](tailnet-policy-before-2026-10-05.hujson):
   paste it back into the JSON editor and Save to roll back.

   **Funnel needs no grant of its own (w1420, 2026-10-17; this said the opposite from 2026-10-07).** Funnel's servers
   (peers named `funnel-ingress-node`, tag `tag:ingress`) deliver to the node's Tailscale peer API port (59343 on the
   VM's IPv6 address), and the VM's tailscaled logs every such SYN as `Drop: TCP{<funnel-ingress-node address>:... >
   [fd7a:...:ac62]:59343} 80 no rules matched`. That line is not a drop: tailscaled's packet filter logs its verdict and the
   tun layer then lets the SYN through, because peerapi checks the Funnel server's `cap/ingress` itself (tailscale source,
   `net/tstun/wrap.go`, "Let peerapi through the filter; its ACLs are handled at L7"; Tailscale's engineer on
   [tailscale/tailscale#21796](https://github.com/tailscale/tailscale/issues/21796), 2026-10-15: "The "Drop ... no rules
   matched" line turns is misleading rather than a real drop ... this line is logged for every ingress connection,
   including the ones that succeed"). Tailscale's Funnel requirements are MagicDNS, HTTPS certificates and the `funnel`
   node attribute, nothing in `grants` ([kb/1223/funnel](https://tailscale.com/kb/1223/funnel)), and the portal answered
   from outside from 2026-10-07 to 10-17 with no such grant while those lines were logged all along *(measured: the
   portal's journal, `path health` lines)*. Do not add `tag:ingress` → `tag:fff-portal`. `fff-vm watch` layer 7 counts
   those lines as Funnel hand-offs since w1420; the Funnel outages they were blamed for are in
   [docs/portal-on-ffbox-host.md](../../docs/portal-on-ffbox-host.md), "Funnel outages (w1420)".

   **Adding a machine** (biscuit, an Ubuntu PC, 2026-10-07): its name and tailnet address in `hosts`, its name in the
   portal's `tcp:22` grant, and a line in the policy's `tests` (`"tag:fff-portal"` accepts `"biscuit:22"` and denies
   `"biscuit:443"`), which refuses a save that breaks them. People need no rule of their own: every device is on Ben's
   login, so the member-to-member grant already lets Lothsahn's PC (`lothdesktop`, Loth2800 by its tailnet name) and
   Ben's devices in. Then, in Machines, **Disable key expiry** on the new machine (an untagged node's key otherwise
   expires after 180 days and the machine drops off the tailnet). Its host key goes in
   [`guest/machines.ssh`](guest/machines.ssh), pinned by the next `fffctl update`. **Or by tag** (w1592): with the
   `tag:fff-worker` block of [docs/worker-install.md](../../docs/worker-install.md#the-tailnet-w1592) in the policy once,
   a PC that joins with a join code takes the tag and needs no edit here, no key-expiry click and no host-key line.
2. **An auth key** (Settings, Keys, Generate auth key): **not** reusable, **not** ephemeral, **pre-approved**, tag
   `tag:fff-portal`, expiry 1 day. It only has to work once: after the join the node keeps its own identity. Ben sends
   it to Lothsahn privately, not in a chat the agents read. A rebuilt VM needs a fresh one.

## 2. Lothsahn, on the FFBox host

What to have at hand (the installer asks for each, and stores it):

| It asks for | Default | Stored in |
|---|---|---|
| the VM's ZFS dataset (it lists the pools) and where it is mounted | `<first pool>/fff-vm`, `/<dataset>` | `/etc/fff-vm/fff-vm.conf` |
| the VM's time zone | America/Denver (BEAST's) | `fff-vm.conf` |
| your ssh public key for the VM's admin account | your `~/.ssh/id_ed25519.pub` | `/etc/fff-vm/admin_authorized_keys` |
| the alerts' ntfy URL | FF Factory's outside-watch topic | `/etc/fff-vm/ntfy-url` (0600) |
| the portal's owner name (config `ownerName`) | | `fff-vm.conf` |
| Ben's Tailscale auth key (`tskey-auth-...`) | | `/etc/fff-vm/secrets/tailscale-authkey`, deleted once the node has joined |
| the portal's GitHub token (D7, `github_pat_...`); skipping it needs an explicit yes. A new VM has no vault yet; once the vault has a GitHub token the scripts use that one and keep this as a logged fallback (docs/vault.md 13.10) | | `/etc/fff-vm/secrets/gh-token` |
| the backups: the sftp target (`fff-backup@beast`) and the age public keys; both may be left empty | | `fff-vm.conf`, `/etc/fff-vm/backup-recipients.txt` |

Secrets are typed without echo, checked for their format (and the Tailscale key for its age: older than a day, it has
expired), stored root-only (`/etc/fff-vm/secrets`, 0700, files 0600), and go into the VM only over ssh's stdin, into
the guest's `/run` (memory), handed to `fffctl` as a file and removed. Never on a command line, in a log or in the
cloud-init seed.

```bash
# 2.1 What the host has (nothing here changes anything)
lsb_release -ds; nproc; free -g; zpool list; sudo nft list tables; ip -4 route
grep -Ec 'vmx|svm' /proc/cpuinfo        # above 0, or turn on VT-x/AMD-V in the firmware

# 2.2 The scripts (already cloned: drop any local edit first, then pull)
sudo apt-get install -y git
sudo git clone https://github.com/Final-Factory/ff-factory.git /opt/ff-factory    # or: sudo git -C /opt/ff-factory checkout -- . && sudo git -C /opt/ff-factory pull
cd /opt/ff-factory

# 2.3 Optional: what it would do, changing nothing (it says which answers a real run would still need)
sudo deploy/vm/host/install.sh --dry-run

# 2.4 The install: questions first, then the host, the VM's first boot, the portal inside it and its settings
sudo deploy/vm/host/install.sh
```

It ends with `fffctl status` from inside the VM (the portal active, its release, Tailscale and the Funnel URL), and a
short list of what it could not do itself, each with why. The portal's `publicUrl` is set from the VM's tailnet address
(`https://<node>.<tailnet>.ts.net`) by the guest install, `fffctl tailscale-join` and every `fffctl update`, whenever
it is empty or a different ts.net address; a URL off ts.net is left alone. Typically:

- **the portal's deploy key**, to add on each machine it deploys to (BEAST, LothDesktop, M3, M5): the installer prints
  the whole `from="<the VM's tailnet IP>",no-agent-forwarding,... ssh-ed25519 ...` line (design 4.3). Add it to
  `~/.ssh/authorized_keys`, or on a Windows admin account `C:\ProgramData\ssh\administrators_authorized_keys`.
- **the backup key**, when the first backup could not reach the target yet: it prints the `restrict ssh-ed25519 ...`
  line for the backup account's `~/.ssh/authorized_keys`. Then pin the target's host key (read it on the target, e.g.
  `C:\ProgramData\ssh\ssh_host_ed25519_key.pub` on BEAST, and check its fingerprint there): `sudo fff-vm ssh`,
  `sudo fffctl backup-config --host-key ed25519.pub`, `sudo fffctl backup`. Without a pin the backup does not run (w5529).

Then check:

```bash
sudo fff-vm status                        # running, agent answers, firewall table loaded, timers set
sudo fff-vm notify-test                   # a test alert arrives on the phone
```

From your own device: `https://fff.<tailnet>.ts.net/api/health` answers `{"ok":true,...}`.

If it says **REFUSED**, something of the same name exists and is not this installer's: it names the thing and changes
nothing. The usual one is another libvirt network on 10.213.41.0/24. Pick other `NET_HOST_IP` and `NET_VM_IP` values in
`/etc/fff-vm/fff-vm.conf` and run it again.

### On a host where the VM already runs

Run the same command. It recognises what is there: the host steps find everything in place and change nothing (the VM
keeps running), it asks only for the answers not stored yet (on tonight's host, set up by the earlier runbook: the
mountpoint, the owner name and the tokens), and inside the VM it does only what `fffctl state` says is missing.

### Without questions

`--yes` (or no terminal) takes the stored answers and stops, before any change, with the list of what is missing and
where to put it: exit code 2. `GUEST_TAILSCALE=skip` and `GUEST_GITHUB=skip` in `fff-vm.conf` leave those out on
purpose (CI does). Parts on their own: `--host-only`, `--guest-only`.

### Optional LAN-only HTTPS access (w9237)

To also reach the portal from computers on the FFBox host's home LAN without touching Tailscale Funnel or the VM's
existing ports, set `LAN_PROXY_BIND` (the host's LAN IPv4, e.g. `192.168.51.10`) and an unused high `LAN_PROXY_PORT`
(default `18790`) in `/etc/fff-vm/fff-vm.conf`, then re-run `sudo deploy/vm/host/install.sh --host-only --yes`.
`install.sh` installs `haproxy` (without touching `/etc/haproxy`), mints a self-signed TLS certificate with SAN
`IP:<LAN_PROXY_BIND>` in `/etc/fff-vm/lan-tls/`, runs `fff-vm-lan-proxy.service` as an unprivileged `fff-lan-proxy`
user, and adds `table inet fff_vm` rules allowing only the host's connected LAN subnet on that interface (dropping
non-LAN, IPv6, VM, and non-root host/container connections). The portal's existing login, `Secure` cookies, HSTS, CSP
and WebSocket origin checks all apply unchanged.

`install.sh` intentionally never edits `ufw` or other host firewall tables. If the host runs `ufw` (or another
default-deny `input` firewall), allow `LAN_PROXY_PORT/tcp` from the LAN subnet only (`install.sh` prints the exact
command as a warning when `ufw` is active without an `ALLOW` rule for that port):

```bash
sudo ufw allow from <LAN_PROXY_ALLOW> to <LAN_PROXY_BIND> port <LAN_PROXY_PORT> proto tcp comment 'FF Factory portal LAN proxy (w9237)'
```

### The backups' age keys (Ben and Lothsahn, each on their own computer)

The backups are encrypted to age public keys, one per person. As of 2026-11-25 nobody is known to have made one
(lothsahn, w5529: "I also don't know that Ben and I have the key. This is the first I've heard of it."), so the
list below stays empty until each person adds theirs. Each person, once, on their own computer (not the FFBox host,
not the VM):

```bash
age-keygen -o fff-backup-<name>.agekey     # prints "Public key: age1..."; install age from your package manager
```

- Keep `fff-backup-<name>.agekey` offline: a password manager, an encrypted USB stick, or paper. It is the only way
  to read a backup; it never goes on the FFBox host, the VM, BEAST or into a chat.
- Hand over only the `age1...` public line. Lothsahn puts each one on its own line in
  `/etc/fff-vm/backup-recipients.txt` on the host and reruns the install (or `sudo fffctl backup-config
  --recipients-file FILE` in the VM).
- Restoring needs one of these private files: `age -d -i fff-backup-<name>.agekey <archive>.tar.age | tar -x`.

Recipients (public keys, to be filled in):

| Person | age public key |
|---|---|
| Ben | (none yet) |
| Lothsahn | (none yet) |

## 3. Rebuilding the VM

```bash
sudo deploy/vm/host/install.sh --rebuild-vm
```

It deletes the VM and its disk, **with all the portal's data in it and its snapshots** (it asks you to type the VM's
name), and makes it again from the stored answers. Only a fresh Tailscale auth key is asked for: the stored one was
used at the first join and deleted then. Back up first (`sudo fff-vm ssh`, `sudo fffctl backup`) if the data matters.

## 4. Dry run: BEAST's portal copied into the VM, defused

One command inside the VM pulls BEAST's portal (its `config.json`, `data\` and the conversations the orchestrators,
the dispatcher and BEAST's standing agents resume) straight from BEAST over ssh. It rewrites the copy for Linux, starts
it as a **dry run** and checks it. On BEAST it only reads: it lists files and runs `tar` there, nothing else. BEAST's
portal keeps running for everyone. The design is section 7.2 of
[docs/portal-on-ffbox-host.md](../../docs/portal-on-ffbox-host.md); the code is `scripts/fff-migrate.ts`.

**Before:**

- The VM is installed (section 2). The base clone is there (`fffctl status`), and each person's Claude tokens are in the vault (`sudo fffctl vault list`):
  since w1078 the installer no longer asks for a Claude subscription token; every Claude process runs on a vault token, added
  with `sudo fffctl vault add-claude <person>` or the host's `people/<id>/claude-tokens` files (`fff-vm vault-sync`).
- The portal's key is authorized on BEAST. Print the line with:

  ```bash
  sudo fff-vm ssh
  sudo fffctl migrate --key       # the line, and whether BEAST answers yet
  ```

  Someone with administrator rights on BEAST (Ben) adds that line to `C:\ProgramData\ssh\administrators_authorized_keys`.
  `rydin`, the account the migration logs in as, is an administrator. Edit the existing file without changing its
  permissions. The line's `from="<the VM's tailnet IP>"` lets only the VM use the key. `--key` reports `BEAST answers:
  BEAST|<time>` once it works.

**Run it** (inside the VM: `sudo fff-vm ssh` first):

```bash
sudo fffctl migrate --dry-run-copy
```

Before it reads anything it takes **one point-in-time snapshot on BEAST**, and every file comes from it (the listing,
every stream, every retry), so the copy is one consistent view of the live portal, and the live files are never held
open (reading them in place made the portal's own saves fail, and Windows tar stop at any file that grew):

- a **VSS shadow copy** of C: (the portal's data and the conversations are both on it), reached through a link in
  BEAST's temp folder. It needs the ssh session's administrator rights, which `rydin` has;
- otherwise a **staged copy** in BEAST's temp folder (robocopy, after checking the disk has room for it), with any
  file it could not copy listed.

It says which, and BEAST's free space. The snapshot is removed when the copy ends, when it fails, and on Ctrl+C; one a
run could not remove (a crash) is removed by the next. `--snapshot copy` takes the staged copy without trying VSS.

While it copies it says what it does:

- "listing BEAST's files under C:/ff-sandboxes..." and then how many files and how much there is, and how much of it
  is to copy;
- which compression it uses: zstd level 3 through BEAST's own tar, else gzip, else bzip2, else none (it never stops
  over compression, and says why it took a lesser one). On real JSONL transcripts zstd 3 sent about a third of the
  bytes (3.3x) and cost BEAST about 2 s of CPU for 700 MB; gzip only 1.8x and about 13 s;
- a progress line every 5 seconds: files and megabytes done out of the total, the rate, and about how long is left. In a
  terminal (PuTTY too) it is one line rewritten in place; in a log, a line every 30 seconds;
- the time each part took (BEAST's config.json and data, then the conversations), and how many bytes of files came in
  how many bytes over the wire.

The copy goes in streams of at most 2,000 files and 256 MB. Each stream is checked, and tried again up to 3 times if it
breaks off. If BEAST's tar stops at a file (it prints `tar: (null)` for one it could not read to the end), that file is
taken out of its stream and sent on its own, and the stream goes on. A file it cannot read or that is gone is named at
the end and left out; the next run tries it again. If a stream keeps breaking, it stops and says so with BEAST's own message. Running the same
command again goes on from where it stopped. On BEAST it keeps its file lists in its temp folder
(`%TEMP%\fff-migrate-*`, removed at the end) and changes nothing else.

It prints and keeps in `/srv/fff/migrate/report-dry-run-*.txt`:

- the copy's size and time;
- every rewrite it made: BEAST from the portal's own host to a machine over ssh; every machine's portal URL; the paths;
  the portal-only mode; the orchestrators on `claudeAccounts.orchestrator "vault"` (until w1078: the orchestrators and the
  dispatcher on the subscription token, and `machines.useHostClaudeEnv` for BEAST); BEAST's retired Claude account keys left out;
- then four checks, each **PASS** or **FAIL**:
  - it starts as a dry run (`/api/health` says `dryRun`);
  - no data was restored on load;
  - the session, work-item, machine and transcript counts equal BEAST's;
  - the dispatcher's conversation resumes here (one short message, through `claude --resume --fork-session`, so the copied
    conversation itself is not changed). Until w1078 it ran on the token file; w1078 retired that file, so the check
    (`resumeCheck`, `scripts/fff-migrate.ts`) now reports that it cannot run when the VM's config names none.

While it is in place:

- **FFSB_DRY_RUN=1** (a systemd drop-in) keeps everything that acts outside off: no wakes, timers, standing runs, intake,
  push, FFBox link, Discord, daemon links, deploys or workers. Every page shows a red DRY RUN bar.
- **The Funnel is off.** The portal answers only on the tailnet, at `https://fff.<tailnet>.ts.net` (`tailscale serve`).
  The logins are BEAST's.
- **The VM's backups are paused.**

Do the checks that need a person (design 7.2, checks 2 and 4 to 13): sign in from a phone and a desktop, open
transcripts, download an attachment, and the rest. Running the same command again copies only what changed on BEAST
since, and checks again.

**End it:**

```bash
sudo fffctl migrate --rollback-dry-run
```

It puts the VM's own config and data back from the snapshot the first run took (`/srv/fff/migrate/before`). It removes
the copied conversations and FFSB_DRY_RUN, turns the Funnel and backups back on, and wipes the pulled copy with its
secrets. `--keep-stage` keeps the pulled copy (root-only, `/srv/fff/migrate/stage`), so the cut-over's first copy only
fetches what changed.

## 5. Cut-over

At a quiet moment Ben and Lothsahn pick (design 7.3). Workers on the machines keep running. Nobody should be
mid-conversation with an orchestrator.

**Before:**

- The dry run has been rolled back.
- BEAST's portal runs a release with the cut-over's relocate (w499, 2/3). Check its version on its page.
- The Funnel is on in the VM (`fffctl status`).
- The key line from section 4 is on BEAST.

```bash
sudo fff-vm ssh
sudo fffctl migrate --cut-over
```

1. **A first copy while BEAST still runs**, rewritten once to check it. Nothing on BEAST changes yet.
   If daemons could not reach the new portal over the tailnet (`machineLinkTailnet` unset or `enforce` and a public URL
   that is neither a Tailscale address nor a `*.ts.net` name, w5716), it stops here with exit code 4 and says to set
   `"warn"` first
   (docs/machines.md, "The daemon link is tailnet-only").
2. **It asks you to type `CUT OVER`.** Anything else stops there, with nothing touched.
3. **The VM's own portal stops**, so a daemon sent to it meets a closed door and retries rather than being refused.
4. **BEAST's portal drains**, up to `--drain-minutes` (5 by default). It sends every connected daemon to the VM's
   public URL (relocate), writes the outcome, and holds. Each machine is listed as relocated or not.
5. **BEAST's portal is stopped**, by its own `scripts\stop-server.ps1`, and its `ffsb-server` task is disabled, so
   nothing starts it again. Its folder and data stay as they are.
6. **The rest of the copy** (what changed since step 1), the rewrite, and the VM's portal starts for real.
7. **The checks:** the portal answers within 3 minutes, and each relocated daemon says hello within 3 minutes.

**If the portal in the VM does not come up**, the command rolls back by itself:

- the VM's own data back;
- BEAST's task enabled and started again, on BEAST's data as it was;
- the relocated daemons return to BEAST by themselves within about 10 minutes (their fallback).

**A machine that was not relocated** (an old daemon) or does not say hello is named. Redeploy it from the new portal
(`machine_daemon redeploy`).

**By hand afterwards**, as the command's last lines say:

1. **FFBox's link**: Lothsahn, on the FFBox host as FFBox's owner account. The connector's address is `fff.url` in
   FFBox's config, rendered into its unit by root, so the migration cannot move it; until this is done FFBox shows
   offline and its board checks, dev requests and intake hand-offs wait (2026-10-06: missed, BEAST's old URL answered
   502). The cut-over prints these with both URLs filled in:

   ```bash
   sed -i 's|"url": "<BEAST URL>"|"url": "<new URL>"|' ~/.config/ffbox/config.json
   grep -n '"url"' ~/.config/ffbox/config.json                  # "url": "<new URL>"
   cd "$(cat ~/.config/ffbox/checkout)" && sh scripts/06-services.sh --check
                                                                # units differ ...: fffconnector.service, and no other
   sudo sh scripts/06-services.sh --install                     # restarted fffconnector.service
   journalctl -u fffconnector -n 5 --no-pager                   # connected
   ```

   `--install` restarts only the units whose file changed and that were running, so `--check` must name
   `fffconnector.service` alone: another unit there (drift from an earlier template change) would be restarted too,
   which can cut a build or run in flight; wait for a quiet moment then. The token stays as it is. Max's escalations
   post to the same `fff.url`.
2. Everyone opens the new URL, signs in, adds the phone app again, turns notifications on, and points `/mcp` at it.

Then the checks of design 7.4. A rollback after real use is design 7.5. BEAST's old portal is left exactly as it was
for two weeks (its task disabled, not removed).

## 6. Updating the portal

*Since w1634 the portal updates itself: a commit merged into `main` with green CI is deployed once `main` has had no new
merge for 15 minutes (60 at most), through the same `fff-update` path as below, only while no coordinator turn, release
build or other update is under way ([docs/ops-worker.md](../../docs/ops-worker.md#automatic-deploys-w1634); `portal_logs`
source `auto_deploy` says what it waits for). Off: `set_app_config autoDeploy.enabled false`. The command below is the
deploy by hand, and works either way.*

*The orchestration worker (w597, [docs/ops-worker.md](../../docs/ops-worker.md)) comes with an update: its account,
its 2 GiB scratch, its sudo wrappers and `fff-ops.socket` are written by the guest `install.sh` that each update runs.
After `fffctl update`: `systemctl is-active fff-ops.socket fff-ops-scratch.service` says `active` twice.*

```bash
sudo fff-vm ssh
sudo fffctl update
```

It waits, and shows each stage on one line rewritten in place: building the new release beside the running one (or
"already up to date"), the drain with how many agents are still finishing and the time left, the restart, the new code
answering, and fff-health's verification. It exits 0 once the new release is verified (or nothing needed doing), 1 when
the build failed or the update was rolled back (with the reason), 2 when it timed out (`--timeout-minutes`, 60 by
default), and prints the `journalctl` command for the details. Ctrl+C stops the waiting, not the update. `--no-wait`
only asks for it, as `request_app_update` does. `fffctl restart` and `fffctl rollback` wait the same way until the portal
answers again.

Each update also runs the new release's own guest `install.sh` (with `--no-start`), after the build and before the
restart: the VM's firewall, systemd units, sshd settings, packages, folders, `fffctl` and its helper scripts all come
with it, so a change to any of them reaches the VM by `fffctl update` alone. It changes only what differs (apt only for a
missing package). If it fails, nothing restarts and the running version stays, as with a failed build. "Already up to
date" runs it too, for the running release. A rollback goes back to the older code and its scripts but keeps the newer
system setup, except `fff-portal.service`: the older release's own unit goes back with a daemon-reload, because it says
how that code gets its vault key (`OpenFile=` since w5506, `LoadCredential=` before; [docs/vault.md](../../docs/vault.md)).

### What the cut-over leaves

The copy of BEAST's data it pulled stays in `/srv/fff/migrate/stage` (2.3 GB in December 2026), with BEAST's logins and
tokens of that day. Only another `fffctl migrate` would use it: no backup, and nothing of Final Factory's split
(`fffctl migrate-h4`) or its rollback, reads it. Compare it with the portals, then remove it (w11650):

```bash
sudo fffctl migrate --leftovers          # read only; --all lists every file that is nowhere else
sudo fffctl migrate --remove-leftovers --by <login> --seen <ID it printed> [--archive <N files only there> | --lose <N>] [--unused <M>]
```

A file counts as held only when that is shown: a lasting file of a portal is the same, or has all its lines (a line may differ
by a masked secret; a note must be whole and in its order), or the portal's own record says it deleted that old picture.
Anything else counts as only there: a chat the portals deleted, an attachment no portal has, an older `state.json` or
`work.json` whose records are all in a newer one (their text is not compared). A copy that a portal overwrites or deletes by
itself shows nothing: older generations (`work.json.3`), rotated logs, `orchestrator-memory.backup`, `review`, Claude Code's own
folder, hidden and unfinished folders, a cell set aside (`projects/final-factory.failed-<time>`), the split's copies
(`data/backups`, `data/h4-recovered`) and `data/archive`. Nor does a portal's chat while its data guard may delete old chats
(`dataGuard.deleteChats` is `true` in that portal's `config.json`; a move's pause ends by itself and is not enough): those
chats are archived too, so set it to `false` in both portals first, or the archive holds most of the 2.3 GB.

The removal compares again first, and removes nothing when anything differs from what was seen, when it finds a link, a mount
or another disk in the folder, or while a dry run or a split is pending. It touches nothing else in `/srv/fff/migrate`.

`--archive N` first copies the N files that are only there to `/srv/fff/data/archive/beast-move-<ID>/files/<path>.gz` (the
portal account's, folders 0700, files 0600; `archive.json` lists them with their SHA-256), then reads every copy back, unpacked,
and compares it with its original. When a copy differs or the disk is short, nothing is removed. The portals go on meanwhile:
each of their files the comparison rests on that changed is compared again just before the removal, and when one no longer has
what it had, nothing is removed (compare again then). A run that stopped after the copies can be started again with the same
words. The portal's backups take the archive in, and its secret scrub masks tokens in it, so a chat's SHA-256 may differ later.
`--lose N` removes the N files for good.

A picture (`uploads`) or an attachment that no portal has is `unused`, and `--unused M` lets those M go for good instead of
into the archive, when the retention rule ([docs/retention.md](../../docs/retention.md)) would let it go: its date and its
last sending are more than `retention.days` ago (the longest of the portals'), and no lasting text of any portal names its id:
no chat, request, report, note, review page or list of attachments. Anything in doubt is archived: one text that cannot be
read to its end keeps them all. Chats, records, notes and conversations are never `unused`. The comparison names, under "To
know", each such text and each portal with a longer time of its own for the pictures or attachments it has. It also measures
what the archive would take, says about how much the removal would free, and prints the command; `--archive` with both counts
and no `--unused` keeps the unused files too. Just before the removal every text that changed is read again: one that names
such a file by then stops it.

An old login file counts as superseded, and is not kept, when the main portal's own is newer and the portals' files have an
entry for everything it names (settings that are not empty, logins, keys, machines), or all its sessions expired; the check
never prints a value.

### Rollback

`sudo fffctl rollback` (or an update that fails its health check) goes back to the previous release as above. Across
w5506 that also puts back the older unit, and with it `LoadCredential=`: the key is then again a file the `fff` account
may read, until the next update brings the newer unit. `fffctl fence-check` says so (`OPENED: systemd's credentials
folder`).
Across w5598 nothing more is needed: an older release's unit has no `FFF_AGENT_SOCKET`, so its agents start as `fff`
and it ignores config `agentAccount`; the account, its socket and its views stay, unused, until the next update.

**The agents' account (w5598).** If orchestrators or the dispatcher fail as `fff-agent` (the alert "Agents run as the
portal's account" or "Agents switched back to the portal's account" says why), they already run as `fff`. To keep them
there: `sudo fffctl agents off` (the ops worker may run it too: it writes `/etc/fff/agent-account`, which wins over the
setting, and stops `fff-agent.socket`), or config `agentAccount` `"off"` (set_app_config, read live). Unset is `"warn"`:
agents start as `fff`, and a background check logs `agent account (warn): the check passed` or alerts "The agent account
check failed". `sudo fffctl agents on` turns it on; `sudo fffctl agents default` hands it back to the setting.
`sudo fffctl agents status` (the switch, the socket, the views, the running instances, the portal's "agent account"
lines), `sudo /usr/local/lib/fff/fff-agent-views check` and `journalctl -t fff-agent` show what failed.

Once the new release is verified, the portal itself updates every worker-root machine's daemon (w887) and then publishes
the latest agent tools, final-factory-agents' plugins, on each of them (w1476), and sends one `[machine updates]` report
with each machine's daemon commit and plugin versions before and after ([docs/ops-worker.md](../../docs/ops-worker.md#after-a-verified-deploy-w887)).
Nothing to run for it; a rolled-back update does neither.

## 7. Changing the VM's size

The size is `VM_VCPUS` and `VM_MEMORY_MB` in `/etc/fff-vm/fff-vm.conf` (4096 since 2026-10-06). Edit it; the nightly
cold restart (`NIGHTLY_TIME`, 12:00 UTC) applies it, or now:

```bash
sudo sed -i 's/^VM_MEMORY_MB=.*/VM_MEMORY_MB=4096/' /etc/fff-vm/fff-vm.conf
sudo fff-vm status            # definition: fff-vm.conf asks for memory 8192 -> 4096 MiB: the next nightly applies it
sudo fff-vm nightly --now     # optional, instead of waiting: drain, shut down, snapshot, apply, start, wait for the portal
sudo fff-vm status            # VM fff-portal: running (2 vCPUs, 4096 MiB, ...); definition: matches fff-vm.conf
sudo fff-vm ssh 'free -m'     # Mem: total about 3,910 MiB (CI's 4 GiB guest)
```

With the VM off, the nightly defines the new size (`journalctl -u fff-vm-nightly` shows what changed) and keeps libvirt's
previous definition in `/etc/fff-vm/domain.libvirt-prev.xml`. If libvirt refuses the new one, the VM does not start
with it, or the portal does not answer within 15 minutes of the start, it defines the previous one again, starts the VM,
and alerts; `fff-vm status` then says so, and that size is not tried again until `fff-vm.conf` changes. `--now` drains
the portal like the nightly: run it when no update or migration is under way (`sudo fff-vm ssh 'systemctl is-active
fff-update.service; pgrep -af "[f]ff-migrate" || echo "no migrate running"'` says `inactive` and `no migrate running`).
A change to the disk, seed, network or MAC address in `fff-vm.conf` is not the nightly's: stop the VM and run
`install.sh --host-only`, which defines whatever changed while the VM is off. `install.sh` never redefines a running VM;
it says what the nightly will apply.

A host installed before 2026-10-06 (w537) has the older `fff-vm`, which restarts the VM without applying anything:
update the host's scripts once, `sudo git -C /opt/ff-factory pull && sudo /opt/ff-factory/deploy/vm/host/install.sh --host-only
--yes` (it leaves the running VM alone).

### Growing the VM's disk (w11624)

`vm-grow-disk.sh` grows the ZFS volume, the running VM's view of it, the guest's partition and its file system, online: no
restart, and the portal keeps answering. `VM_DISK_GB` in `fff-vm.conf` alone does nothing to a disk that exists.

```bash
sudo git -C /opt/ff-factory pull --ff-only
cd /opt/ff-factory
sudo deploy/vm/host/vm-grow-disk.sh --check              # read only: sizes, the pool's free space, the largest --to
sudo deploy/vm/host/vm-grow-disk.sh --dry-run --to 220   # every check, and what it would run; 220 is the new total
sudo deploy/vm/host/vm-grow-disk.sh --yes --to 220       # last line: "done: ... the portal answers, nothing was restarted"
```

- It refuses to shrink, and refuses a size the pool has no room for: twice the added size (the reservation, then the
  snapshots of it once it is full), what the snapshot it takes first needs, and 20 GiB kept free.
- Stopped half way, the same command goes on from there.
- **There is no way back to a smaller disk that keeps the data.** Snapshots from before the grow stay, and each keeps the
  size the disk had then: `vm-rollback.sh` to one brings back the smaller disk with that day's data. Run the grow again after
  it. As after any rollback, the volume then has no reservation (`--check` warns).
  The disk the rollback set aside (`disk0-before-rollback-<time>`) keeps its own full reservation until it is destroyed, so
  the pool may have no room for the second grow before that.
- It takes `fff-before-grow-<time>` first, while the VM runs (as after a power cut). It counts as one of the nightly's
  `SNAPSHOTS_KEEP` and is pruned with them.

## 8. /tmp on the VM's disk (a VM installed before 2026-10-06)

Ubuntu 26.04 keeps `/tmp` in RAM, half of it: 1.9 GiB in the 4 GiB VM. The portal's clean-up counts that as its free
disk space and reports it as low. The guest install now masks `tmp.mount`; for a VM installed before (w537):

```bash
sudo fff-vm ssh 'df -h / /tmp; findmnt -n -o FSTYPE,OPTIONS /tmp'
                              # before: / about 118G; /tmp "tmpfs 1.9G"; "tmpfs rw,nosuid,nodev,size=...,usrquota"
sudo fff-vm ssh 'sudo systemctl mask tmp.mount'
                              # Created symlink '/etc/systemd/system/tmp.mount' -> '/dev/null'.
                              # nothing changes until the VM's next boot: the nightly, or sudo fff-vm nightly --now
sudo fff-vm ssh 'findmnt /tmp || echo "/tmp is on the root disk"; df -h /tmp'
                              # after that boot: "/tmp is on the root disk", and /dev/vda1 about 118G
```

## 9. The portal's ssh to the machines

A machine installed with the worker installer from w568 on sets this up itself. It puts the portal's key into its
`authorized_keys`, and sends its host keys to the portal, which pins them in its data and its `~/.ssh/known_hosts2`
([docs/worker-install.md](../../docs/worker-install.md), "The portal's ssh"). Nothing is done on this host or in the VM.

For the machines from before that (`m3`, `m5`, `Loth2800`, `beast`, until each runs the new installer), the portal
uses the aliases and pinned keys in [`guest/machines.ssh`](guest/machines.ssh). A VM installed or updated
(`fffctl update`) after w537 writes them by itself. To repair or check them from the host, which writes into the VM
over `fff-vm ssh` and keeps nothing here:

```bash
sudo git -C /opt/ff-factory pull --ff-only
sudo /opt/ff-factory/deploy/vm/host/machine-ssh.sh --check   # read only: one line per machine
sudo /opt/ff-factory/deploy/vm/host/machine-ssh.sh --fix     # write the aliases and pinned keys, then the same lines
```

After `--fix`, each line should read `<alias>: alias ok; known_hosts: pinned; tailnet: SHA256:... = pinned; ssh: ok`.
`tailnet: ... DIFFERS` (and `REFUSED` from `--fix`): the machine shows another key than the pinned one; nothing is
written for it: check the key on the machine itself (`ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub`, on Windows
`C:\ProgramData\ssh\ssh_host_ed25519_key.pub`) and change `machines.ssh`. `ssh: ... Permission denied (publickey)`:
that machine does not have the portal's key yet; the output ends with the `from="..."` line to add to that ssh user's
`~/.ssh/authorized_keys` (a Windows admin account: `C:\ProgramData\ssh\administrators_authorized_keys`). Then
redeploy one machine's daemon from the portal (an orchestrator: `machine_daemon` redeploy, the m3 first) and check it
connects.

## 10. A portal that runs but does not answer (w1377)

On 2026-10-15 fff-health restarted the portal 16 times in 72 minutes, and it took an hour to find out why. These are the
lines to read first, in the order they help (`portal_logs` for a worker, `fffctl logs` on the VM):

- `event loop: blocked for N s` (the portal, since w1377): its one thread was held; the lines just before it name what ran.
  `/api/health` carries the last minute's worst lag as `loopLagMs`.
- `before the restart: load …, … available, the portal's own memory (anon) … MB and file cache … MB; its processes, busiest first: …` (fff-health): which
  process was busy, node or a Claude, when it gave up on the portal.
- `fff-portal.service: Consumed X CPU time over Y wall clock time`: X above Y means more than a core the whole run (the
  cgroup's total, its Claude processes included); on 10-15 every run of the loop was about 5 min in 4.
- Many machines "connected" and "disconnected" in the same second, and `machine …: no answer for 45-59 s` for all of them at
  once: the portal's loop was blocked, not their network. A single machine dropping alone is that machine's link.
- `/api/health did not answer (n of m)` with the count going back to 1: a slow portal that answers between misses. m grows
  with each restart within the hour (4, 8, 16, 32): fff-health backs off instead of restarting every 4 minutes.

## 11. Project cells (w8913)

A project other than Final Factory runs as a cell: its own portal, account (`fff-<id>`), folder
(`/srv/fff/projects/<id>`, 0700) and vault key (`/etc/fff/cells/<id>/vault.key`), behind the hub at `/p/<id>`
(docs/multi-project.md 4.7). The hub makes and archives cells through request files; these are the same steps by hand:

```bash
sudo fffctl cell list                                   # id, port, recorded state, the unit's state, name
sudo fffctl cell status ID                              # the record, unit, folder and key owners and modes, health; own memory apart from file cache
sudo fffctl cell logs ID --since 2026-12-25T22:40Z -n 500  # its journal, redacted, then the kernel's OOM kills in it (--oom: those alone)
sudo fffctl cell files ID  # what it keeps, and the chats its guard deleted (--deleted: each one; --find review/TOPIC/FILE: one file)
sudo fffctl cell create ID --port 7411 --name 'Light Tree' --public-url https://fff.tailedfcad.ts.net/p/ID
sudo fffctl cell start ID [--memory-max 2G] [--check]   # start a stopped or failed cell as recorded; --check changes nothing
sudo fffctl cell archive ID                             # stop and disable; the folder, account, key and port stay
sudo fffctl cell apply                                  # act on data/cell-requests now (fff-cell-apply.path does it)
journalctl -u fff-cell@ID -u fff-cell-apply --no-pager -n 100
```

- `create` needs the hub's secret for the cell first (`/srv/fff/secrets/cells/ID`, 64 hex characters, which the hub
  writes). It is safe to run again: it repairs the account, folder, key and config and never wipes data. It refuses a
  port another cell or service uses, and a different port for an existing cell.
- A cell that crashed 5 times in 10 minutes stays down: read its journal, fix the cause, then `fffctl cell start ID`
  (it resets the failure and starts it; an owner can ask their orchestrator for it instead, w11544). `fffctl cell create ID
  --port N` also repairs its account, folders and key.
- After a deploy the running cells restart one at a time (`journalctl -u fff-cell-rollout`). One that does not come back
  is reported to the dispatcher; the hub is not touched. A cell has no rollback of its own: it runs the hub's release.
- A cell runs no agents yet. Its unit cannot execute anything under `/srv` or `/tmp`, so an agent it tries to start fails.
- Restoring a cell from a backup: see the comment at the top of `fff-backup`. The cell's folder goes back to `fff-ID`,
  never `fff`.

## If it must come off again

```bash
sudo /opt/ff-factory/deploy/vm/host/uninstall.sh --dry-run
sudo /opt/ff-factory/deploy/vm/host/uninstall.sh --delete-disk    # the VM, its disk, network, firewall table and units
```

Without `--delete-disk` the disk and its snapshots stay. Packages stay unless `--purge-packages`, which removes only
what the install added. `/etc/fff-vm`, the answers and secrets included, is kept as a root-only tarball in
`/var/backups`, or left in place with `--keep-config`.

## Choices made for this install, and why

| Choice | Value | Reason |
|---|---|---|
| Node name | `fff` | D3: neutral, will not need to change; the Funnel URL is `https://fff.<tailnet>.ts.net` |
| VM time zone | America/Denver, BEAST's own (Ben confirmed, 2026-10-05) | Cron triggers and daily budgets are read in the portal's local time, so the move keeps their times. The guest's update, backup and nightly restart times are set in UTC either way |
| Private network | 10.213.41.0/24 (host .1, VM .10) | Unlikely to collide with a home LAN or Docker's ranges; the installer refuses if it does |
| Guest resolvers | 1.1.1.1, 9.9.9.9 | The VM uses no DNS service on the host (design 1.3) |
| Funnel on the first join | on | Logins exist only once `node server/user.ts` runs in the VM, so an empty portal behind Funnel cannot be signed in to |
| The orchestrators and the dispatcher | on vault tokens (w1078; until then the subscription token, `claudeAccounts` `tokenfile`) | D4 and design 5.2 are superseded: every Claude process runs on a vault token, no secret in config.json |
| A copy of the secrets on the host | `/etc/fff-vm/secrets`, root-only | So a rebuilt VM needs no one to find them again. Root on this host can read the VM's memory and disk anyway (D2), so this moves no boundary |
