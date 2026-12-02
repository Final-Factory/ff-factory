# The least-access tailnet policy (w7721)

A draft for lothsahn to apply himself in the Tailscale admin console. It answers findings 6, 9 and 10 of the w5450
network audit: every device on the tailnet could reach every other device on every port. Today the tailnet runs
the policy from [deploy/vm/RUNBOOK.md](../vm/RUNBOOK.md) section 1. Its first grant lets every member device reach
every other member device on every port, `autogroup:member` → `autogroup:member` `*`. All the workers are member
devices, as are people's laptops and Cassidy's PC.

w7727 (an independent review by a fresh agent) failed the first draft on nine points. Each is fixed here, and its
section says how: the way back after tagging, ping and port 7863 between workers, Cassidy's PC as a Lens worker, the
desks' reach, people's device names and addresses, Ben's desk, the guard lines, and ssh to the VM in stage A.

Two files:

- [`stage-a-tags.hujson`](stage-a-tags.hujson) is the policy in place plus five tags. Each tagged device keeps exactly
  what it had. It lets an admin put the tags on, and adds one thing: the portal's ssh (22) to LothLaptop and
  DESKTOP-COOSEGO, which the policy in place gives only to Beast, Loth2800, m3, m5 and biscuit (`deploy/vm/RUNBOOK.md:30`).
  Stage B keeps that (F3). Nobody loses anything.
- [`policy.hujson`](policy.hujson) is the least-access policy, with 25 `tests` lines and 5 `sshTests` lines. The
  console runs them on every save and refuses a policy that fails one.

`scripts/tailnetPolicy.test.ts` runs in CI. It parses both files and runs their own `tests` and `sshTests` against
their grants, using the tag assignment below. It catches a test line the grants as written would fail, and a tag or
host that is used but never defined. The model is ours, not Tailscale's engine, so the console's own run on save is
still the gate.

Nothing here has been applied. No tailnet API was called, and no machine's firewall or network was touched.

## The roles

| Tag or group | Devices (tailnet name) | Why |
|---|---|---|
| `tag:fff-portal` (already on) | `fff`, the portal VM | the portal and the ops worker inside it |
| `tag:fff-worker` | `Beast`, `Loth2800` (lothdesktop), `m3`, `m5`, `biscuit`, `LothLaptop`, `DESKTOP-COOSEGO` | FF Factory's worker machines |
| `tag:fff-desk` | `Loth2800`, `LothLaptop`, `DESKTOP-COOSEGO` | workers a person also sits at; they keep that person's reach |
| `tag:fff-instances` | `Beast` | runs the instance portals (Light Tree 8891, Lens 8892) and `https://beast.<tailnet>.ts.net`, the portal's rollback host (`machine/portalPin.ts:24-27`) |
| `tag:fff-instance-worker` | cassidy-pc | a machine whose daemon works for an instance portal only: cassidy-pc runs a Lens Scout worker (`shared/attachments.ts:107`, `changelog.d/w58-join-portal-repo.md`, `changelog.d/w61-fetching-attachments-status.md`) |
| `group:fff-admins` | Ben's and Lothsahn's logins: their untagged devices (Ben's laptop and the others on his login) | the owners |
| `group:fff-guests` | Cassidy's login | uses Lens, and keeps her own PC from her other devices |

The device list comes from `tailscale status --json` on m5 on 2026-12-02 (measured, read-only). It showed 12
devices plus Funnel's servers, and only `fff` was tagged. **Check the worker list against the portal's Computers
page before stage A.** Two devices are on that list from evidence, not a direct record:

- `DESKTOP-COOSEGO` is named as a joined worker in w1603.
- `LothLaptop` is named in w6903 and among the machines with gh.

Three devices on Ben's login are not FF Factory machines: his laptop and two others. Because they carry Ben's login,
they keep Ben's reach (see open question 1). People's devices are not named here and their addresses are `REPLACE`
in `hosts`, because this repository is public: fill them in from Machines.

## The flows

Each flow names where it comes from. "Worker" means a `tag:fff-worker` machine.

| # | From → to | Port | What uses it | Source |
|---|---|---|---|---|
| F1 | worker → portal | tcp:443 | The daemon dials `wss://fff.<tailnet>.ts.net/machine` (the link, live view, attachments, update over the link) and nothing listens on a daemon. Also used by a new PC's `/join` page, and by the instance updater on beast, which reads the lead portal's `/api/health`. | `machine/daemon.ts:3320`; `docs/machines.md:243`; `docs/live-view.md:20`; `docs/worker-install.md:296,446`; `docs/instances.md` "How" step 1. Measured: m5's `daemon.log` shows `wss://fff.tailedfcad.ts.net/machine` |
| F2 | admins, desks → portal | tcp:443, tcp:22 | The dashboard and `/mcp`, which are tailnet-only. ssh into the VM; the VM's own nftables takes 22 from `tailscale0` only. | `deploy/vm/RUNBOOK.md:28`; `changelog.d/w1865-mcp-tailnet-only.md`; `docs/portal-on-ffbox-host.md:246,271`; `deploy/vm/guest/install.sh:198` |
| F3 | portal → worker | tcp:22 | ssh from the portal and its ops worker: deploys to daemons from before w1596, diagnosis, installer reruns, and the w6948 heal. Backups go to beast over sftp. | `deploy/vm/RUNBOOK.md:30`; `docs/worker-install.md:574`; `docs/ops-worker.md:3`; `deploy/vm/guest/fff.conf.example:53`; `deploy/vm/guest/fff-backup:11` |
| F4a | worker ↔ worker | tcp:22, ICMP | ssh: cross-machine audits and the nightly's remote peers started over ssh. Ping: the nightly's remote Windows peer pings the host with no TCP fallback (w7727) | `docs/worker-root.md:422`; game repo `scripts/nightly/ffnightly.py:1062-1065,1370`, `scripts/nightly/reach.py:165-183` |
| F4b | worker ↔ worker | tcp+udp 7777-8099 | Game players and editors on Unity Transport (default 7777); the cross-machine railgun audit (m3 host, BEAST client, default 7863, w7727); ffu-server's shared worlds on biscuit (7777 test world, 7778 FF1 world) | game repo `scripts/audit/run_belt_audit.sh:94`, `scripts/audit/run_railgun_xmachine.sh:38,40`; ffu `docs/play.md:7-15`; `docs/ffu-sandboxes.md:593` |
| F4c | worker ↔ worker | (inside F4b) | Nightly pair labs: `lab*.json` ports 7890-7995, plus `LANE_PORT_STRIDE` (10) per lane plus the attempt. `pair_relay.py` serves HTTP on its port (7995). | game repo `scripts/nightly/ffnightly.py:247,935`; `scripts/nightly/lab.pair-biscuit-relay-win.json`; `scripts/nightly/pair_relay.py:408` |
| F4d | worker ↔ worker | tcp:47100-47199 | ffu-server peers (`--peer-listen` 47100+k). ffu has no UDP socket. | `docs/ffu-sandboxes.md:593-594`; `scripts/worker/firewall.ps1:36-39` |
| F5 | worker → beast | tcp:443, tcp:8890-8899 | The instance portals: Light Tree 8891 and Lens 8892, with each new instance taking the next port, plus beast's 443 (the portal's rollback host). Their daemons and people reach them. | `docs/worker-install.md:1395-1400`; `scripts/worker/firewall.ps1:20-30`; `changelog.d/w4218-instance-task-control.md` |
| F6 | admins → worker, cassidy-pc; desks → worker | `*` | The owners keep everything they use on the machines: ssh, Remote Desktop, Screen Sharing, play, ffu worlds, instance portals, ping | the request: "keep the owners' own devices' access to their machines"; `deploy/vm/RUNBOOK.md:26,57` |
| F7 | each person's untagged devices → their own | `*` | As before, between one login's devices | `deploy/vm/RUNBOOK.md:26` |
| F8 | guests, cassidy-pc → beast | tcp:8892 | Lens only (not beast's 443, the main portal's rollback host, `machine/portalPin.ts:25-27`): cassidy-pc's daemon dials Lens's portal (`--portal-url http://<portal>:8892 --instance lens`), and Cassidy opens its page. Light Tree (8891) is closed to them. | `docs/worker-install.md:1395-1400,1868-1871`; `changelog.d/w58-join-portal-repo.md` |
| F9 | guests → cassidy-pc; beast → cassidy-pc | `*`; tcp:22 | Tagging cassidy-pc takes it off Cassidy's login, so her other devices get it back here. beast's ssh into it mirrors F3 for the Lens portal; whether Lens uses it is a guess (open question 3) | the request; `deploy/vm/RUNBOOK.md:26` |
| — | Funnel → portal | none | Funnel needs no grant: do not add `tag:ingress` | `deploy/vm/RUNBOOK.md` section 1 (w1420) |

**Not on the tailnet** (sourced; no grant needed):

- **FFBox's connector** dials out to the public `/provider` URL over Funnel. FFBox opens no port and does not join the
  tailnet (`docs/ffbox-connector-contract.md:30-31`, `docs/portal-on-ffbox-host.md:219-223`).
- **ffweb and FFBox's builds** run on the FFBox host, which has no Tailscale ("Do not install Tailscale on the FFBox
  host", RUNBOOK).
- **Max** talks only to discord.com (`docs/max.md:3-4,102-103`).
- **CI runners** (GitHub Actions, self-hosted) dial out to GitHub. biscuit's world server listens on biscuit's own
  tailnet address, which F4b and F6 cover (r172).
- **The Unity MCP bridge, the editors' control ports and every daemon listener** are on 127.0.0.1
  (`machine/daemonRpc.ts:133`, `server/unityHang.ts:317`, `server/listenLoopback.test.ts`).
- **The game's release builds** use the Steam relay, which goes over the internet, not the tailnet (game repo
  `docs/Lessons-Index.md:61`).

**What it closes.** The policy no longer lets these through:

- workers to people's devices;
- workers to the portal on anything but 443;
- workers to each other on Remote Desktop, Screen Sharing, SMB or any port outside F4;
- the portal to the workers on anything but 22, and to people's devices at all;
- Cassidy's PC and login to anything on the tailnet but Lens (8892 on beast).

The deny lines in `tests` pin each of these.

**What it does not close: the desks.** Loth2800, LothLaptop and DESKTOP-COOSEGO are workers a person sits at, so they
carry `tag:fff-desk` and keep a person's reach: everything on every worker (F6) and ssh to the VM (F2), but not
Cassidy's PC, which only the owners' own untagged devices reach (no flow needs a desk there). Agents run on
them too, so "workers no longer reach each other's Remote Desktop" holds for the other four workers only. Open
question 4 asks whether a person's reach should come only from untagged devices instead.

**ffu's `failover_pair`** listens on a port the OS picks (ffu `failover_pair.rs:868`, per the review). Run it across
machines with `--listen` set inside F4 (7777-8099 or 47100-47199).

**The rule kept from lothsahn.** The player-slot and Unity-editor firewall rules on each worker stay "Tailscale plus
the home network". Source: w6948, lothsahn: "Close the player and editor rules to Tailscale plus the home network".
It is in `changelog.d/w6948-slot-rules-enforce.md`, `scripts/worker/firewall.ps1:15-16,65-67` and
`docs/worker-install.md:85`. The tailnet policy narrows the Tailscale half of that rule to F4 and F6. The home-network
half is the machine's firewall, which this request does not change.

## Applying it (lothsahn, in the admin console)

Do it at a time when you can reach Remote Desktop on each worker from your own device.

**The way back depends on how far you got.** Before any device is tagged (steps 0 and 1), `before-w7721.hujson` is the
way back. Once a device is tagged (step 2 onward), only `stage-a-tags.hujson` is. A tagged device stops being a member
device ("Applying a tag to a device previously authenticated with a user account removes the user account", Tailscale
KB 1068), and the old policy grants only to member devices and the portal, so pasting it back would cut every tagged
worker off the portal and from you. Tags cannot simply be taken off again either ("You cannot remove all tags from a
device", KB 1068): undoing a tag means signing that device in again.

0. **Before you start, settle open question 2.** If Ben works at m5, m3 or Beast, that machine gets `tag:fff-desk` in
   step 2 too; otherwise stage B cuts his Remote Desktop from it to the other workers, and its ssh to the VM.
   **Keep the way back.** Open Access controls, then the JSON editor. Select all of it, copy it, and save it on your
   own machine as `before-w7721.hujson`. That is the policy to paste back. Its 2026-10-05 predecessor is
   [`deploy/vm/tailnet-policy-before-2026-10-05.hujson`](../vm/tailnet-policy-before-2026-10-05.hujson). Fill in the
   `REPLACE` values in `policy.hujson` (stage A has none): the three logins are Ben's, yours and Cassidy's, as the
   Users page shows them, and the two `hosts` addresses are Ben's laptop and cassidy-pc, as Machines shows them. They
   are left out here because this repository is public. Then search the file for `REPLACE`: none may be left. A login
   left as `REPLACE` matters most: `group:fff-admins` would then name nobody real, and your own devices would lose
   the portal and the workers (F2, F6) in stage B.
1. **Stage A: the tags, with nothing taken away.** Compare `stage-a-tags.hujson` with `before-w7721.hujson`. Add any rule
   the live one has and ours lacks, then paste and Save. ssh to the VM is the one to look for: the RUNBOOK's policy
   has no grant for it, so stage A leaves it commented out. If your live policy has one, uncomment that line as its
   comment says, so the desks keep it once tagged.
2. **Tag the machines** (Machines, the device, ⋯, Edit ACL tags), one at a time. After each one, check from your own
   device that you still reach it (Remote Desktop or ssh), and that the portal's Computers page still shows it
   connected.
   - `tag:fff-worker` on Beast, Loth2800, m3, m5, biscuit, LothLaptop and DESKTOP-COOSEGO;
   - also `tag:fff-desk` on Loth2800, LothLaptop and DESKTOP-COOSEGO;
   - also `tag:fff-instances` on Beast;
   - `tag:fff-instance-worker` on cassidy-pc (open question 3: Cassidy's PC, so ask her first);
   - `tag:fff-desk` on Ben's machine, if open question 2 named one.

   A tagged device stops being owned by a login and its key no longer expires (Tailscale KB 1068). Tailscale SSH's
   `autogroup:self` rule then no longer covers it, which does not matter here: the machines use OpenSSH.
3. **Stage B: the least-access policy.** Paste `policy.hujson` and Save.
   - **Check every tag by eye in Machines first.** The console runs the 25 `tests` and 5 `sshTests` lines and refuses
     the save if one fails. The "Stage A guard" lines start from a named machine and are meant to fail while that
     machine is untagged, but Tailscale's docs (KB 1337) do not say whether such a line is checked against the
     machine's tags, so they may pass either way. Do not rely on them.
   - If a save is refused, nothing has changed. Read the failing line, fix the tag or the file, and save again.
4. **Check each flow right after** (within a few minutes):
   - F1: the portal's Computers page shows every machine connected; a link that dropped reconnects within a minute.
   - F2: the dashboard loads from your laptop, and `ssh <admin>@fff` works.
   - F3: ask the ops worker for a read-only `machine_status` over ssh on two machines, or run `ssh beast hostname` from
     the VM.
   - F4: from one worker, `ping` another worker's tailnet address (the nightly needs ICMP), and `Test-NetConnection
     100.104.235.48 -Port 7863` (m3) reaches or is refused by m3 itself, not timed out. A `request_pair` check between
     two workers (host on one, client on the other) joins. Connect to biscuit's FF1 world from a worker with
     `ffu --connect 100.98.100.42:7778 --still x.png --seconds 3`.
   - F5: `https://beast.<tailnet>.ts.net` and `http://100.86.157.116:8891` load from your laptop and from a worker.
   - F8: Lens Scout's Computers page shows cassidy-pc connected, and Cassidy can open `http://100.86.157.116:8892`.
   - F6: Remote Desktop or Screen Sharing from your own device to each worker.
   - Closed: from a worker, `Test-NetConnection <Ben's laptop address> -Port 22` now fails.
5. **The way back.** Paste `stage-a-tags.hujson` (with any rule step 1 added) and Save. That
   is one save, and it restores every device's old reach within seconds while the tags stay on. Do not paste
   `before-w7721.hujson` once any device is tagged (see above).

## Open questions for lothsahn

1. Two devices on Ben's login besides his laptop are not FF Factory machines, yet get Ben's reach to the workers.
   Should they get a tag with no grants instead?
2. Does Ben sit at any worker (m5, m3, Beast)? If so, add `tag:fff-desk` to it. Today only your three machines are
   desks. Settle it before step 3.
3. cassidy-pc is Cassidy's own PC: may it be tagged (it leaves her login; F9 gives her other devices their reach
   back)? Does Lens's portal on beast need ssh into it (F9 grants 22 as a guess), and does Cassidy need anything
   besides Lens?
4. The desks keep a person's full reach to the workers while agents run on them (not to Cassidy's PC). Should a
   person's reach come only from untagged devices, with the desks treated like the other workers?

## Adding a machine later

Tag it `tag:fff-worker` (and `tag:fff-desk` if a person sits at it; `tag:fff-instance-worker` instead if it works only
for an instance portal). No grant changes. For a test line that names it,
add its address to `hosts`, then add a line to `tests` and to `DEVICES` in `scripts/tailnetPolicy.ts`.
