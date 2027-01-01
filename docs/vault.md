# The token vault (w512)

The portal keeps the secrets worker runs need: Claude subscription tokens, a GitHub token, the Discord bot token and any
other named secret. It hands each run only the ones that run may have, as environment variables, over the
authenticated daemon link it already uses. A worker machine keeps one credential of its own, its machine token, so a
new machine needs only its install plus that credential.

lothsahn asked for it (w512): "I would like the portal to store a list of claude tokens and any other tokens the workers
need so that it can pass it out securely to the workers in the cluster at runtime. This will break the tie of a token to
a box and make it faster and easier to install new workers."

- **Code:** `server/vault.ts` (the store, the choice of Claude token, what a run gets), `server/vaultCli.ts` (what
  fffctl runs), `server/machineTokens.ts` (machine credentials), `machineRunEnv` and redaction in `server/secrets.ts`,
  `githubCredentialEnv` in `server/launch.ts`, the `/api/vault` routes in `server/index.ts`, the vault section of the
  settings dialog (`web/src/components/Vault.tsx`), `fffctl vault` and `fffctl machine-credential`
  (`deploy/vm/guest/fffctl`), and `OpenFile=` in `deploy/vm/guest/units/fff-portal.service` (w5506; `LoadCredential=` before).
- **Every Claude process runs on a vault token (w1078).** There is no host token, token file, stored login or machine
  login to fall back to: lothsahn, 2026-10-12, "Delete claudeTokenFile and its associated config. Also delete claudeEnv, get
  rid of the fallback mode, everything runs off the vault". The other secrets are given only where an entry is granted.
  How the cut-over went (before w1078 it was a switch per machine): [Cut-over](#cut-over).
- **A model eval a worker runs goes through its daemon on the worker's own token (w8920).** The token stays out of the
  worker's shell, so `ff-eval` asks the daemon, which runs an allowed eval script from its deployed code with the token on
  the eval's stdin, never in its environment, argv or a file, and charges what it spent to the worker's request:
  [evals.md](evals.md).

## 1. Inventory: every secret a worker or its daemon uses

Paths and code come from w511's map (`docs/worker-root.md`, ff-factory #135, measured on BEAST) and from this repo.
**Moves** means it goes into the vault. **Stays** means it stays where it is, with the reason.

| Secret | Who uses it | Where today | Decision |
|---|---|---|---|
| Claude subscription OAuth tokens (`sk-ant-oat01-…`, `claude setup-token`) | every worker and standing run | before w1078: config `claudeEnv.CLAUDE_CODE_OAUTH_TOKEN` (the host token), `userClaudeEnv` (people's own), a machine's own `/login` (`~/.claude/.credentials.json` or the Keychain), BEAST's `~/.claude-worker-token`; all retired | **Moved**: kind `claude`, one chosen per run ([section 4](#4-which-claude-token-a-run-gets)) |
| The workers' GitHub token (push, PRs, `gh`) | every worker | gh's login in each machine's keyring (BEAST: Windows Credential Manager, git's helper `gh auth git-credential`; measured in w511) | **Moves**: kind `github`, given as `GH_TOKEN`, plus a git credential helper that reads it (`githubCredentialEnv`). One fine-grained token per person (lothsahn, 2026-10-06; section 10), used where `machines.githubFromVault` is on ([section 13](#13-github-tokens-per-person-w868)) |
| Max's Discord bot token (the ffdiscord CLI's reads and writes) | runs that use the `ffdiscord` CLI directly (LothDesktop's today); posting as Max no longer needs it: `post_as_max` has FFBox post (w901) | `~/.config/ffbox/secrets.env` and `config.json` on LothDesktop | **Moves**: kind `env`, `FFDISCORD_APP_TOKEN`, granted to the posting machine only. *Measured:* `ffdiscord.py:9,236-238` (ff-discord plugin) reads `FFDISCORD_APP_TOKEN` from the environment before any file. `FFDISCORD_SERVER_ID` is not a secret and stays in the machine's config |
| Any other API key a run needs later | as granted | — | kind `env`, any variable ending `_TOKEN`, `_KEY`, `_SECRET` or `_PASSWORD` |
| The machine token (`ffm_<id>_…`) | the daemon, to reach the portal | `daemon.json` (w511 moves it to `secrets/machine-token`) | **Stays**: it is the enrollment credential, the one thing a machine must hold to be given anything |
| The outside watch's ntfy topic | the M5's daemon | `outside-watch.json` in the daemon's folder | **Stays**: it must raise the alarm while the portal is down, so it cannot depend on the portal. The portal already sends it (`outside_watch`); the machine keeps the copy |
| ssh keys (`~/.ssh`: peer runs, the portal's deploy key) | lab and audit scripts, `add_machine` | each machine's `~/.ssh`; the VM's `/srv/fff/home/.ssh` | **Stays**: a key is tied to the peers' `authorized_keys`; the deploy key is the portal's own |
| Unity's licence activation | the editors | each machine | **Stays**: Unity binds it to the machine |
| The self-hosted GitHub runner's registration (BEAST, `finalfactory-mode2-windows`) | the game repo's CI | `C:\Users\rydin\actions-runner-finalfactory-mode2\` | **Stays**: GitHub's runner, outside FF Factory |
| steamcmd's login cache (M5, `~/.steamcmd-home`) | last-resort manual uploads (`mp-beta-deploy`) | the M5 | **Stays**: a person's own login, used by a person (w511 5.1); releases go through ffbox CI |
| The Steam build account `Lothsahn_FFBox`'s password (w1639), and its Steam Guard authenticator's `shared_secret` if it ever has one | the urgent release lane on BEAST, else LothDesktop: FFBox's `ffsteam.py` logs the account in by itself from the password when steamcmd's cached token is gone, making a Guard code (TOTP) from the secret only when there is one (ffbox 971cd6f, 74083e4) | nowhere before: a person typed the password at each computer's steamcmd once | **New**: an entry of kind `env`, `FFSTEAM_PASSWORD`, roles `workers`, machines `beast, lothdesktop`, shared with any run (an urgent release may be Ben's or lothsahn's); `FFSTEAM_GUARD_SECRET` the same way only if the account gets an authenticator (lothsahn: "Let's assume no authenticator for now"). The daemon masks their values because the launch spec lists them as the vault's (`secretEnv`, w1688), whatever they are called. FFBox keeps its own copy in its `secrets.env` ("nothing shared with FFBox"). Design: the game repo's `Documentation/Release-Lanes.md`, "Steam credentials". **Since w5551 no run gets it**: `DAEMON_ONLY_ENV` (`server/vault.ts`) keeps these variables out of every run whatever the roles, and the portal reads them (`releaseSecrets`) only for the daemon's `steam_upload` job; the role for such entries is `releases`, which no run has ([steam-upload.md](steam-upload.md)) |
| FFBox's config and secrets (`~/.config/ffbox`, its connector token) | FFBox | FFBox's host, LothDesktop | **Stays, never shared**: the "nothing shared with FFBox" rule (D8) |
| `AgentControl/session-*.json` bearer tokens | the game's agent automation | the game's data folder | **Stays**: the game makes one per session, for local use only |
| The portal's own: its GitHub token (D7; since w868 its reads for a request use that request's person's vault token where `machines.githubFromVault` has `portal` on, section 13), its Discord token copy, web-push keys, API keys | the portal | `/srv/fff/secrets`, `/srv/fff/home`, `data/` | **Stay as they are**: no worker uses them. (Lothsahn's subscription token for the orchestrators, D4, was `/srv/fff/secrets/claude-oauth-token`; w1078 moved every orchestrator onto vault tokens and the portal deletes that file, [section 4](#4-which-claude-token-a-run-gets).) |

## 2. The vault on the portal

**One file, `data/vault.json`, sealed value by value.** Each entry keeps its metadata in the clear (id, name, kind,
owner, grants, fingerprint, last four characters, dates, and which key sealed it). Its value is AES-256-GCM ciphertext with a fresh 96-bit IV,
and the entry's id and kind as additional data, so a value moved to another entry fails to open. Listing needs no key;
only handing a value out does. The file is written atomically (`writeJsonDurable`, mode 0600, no old generations kept,
so a removed value leaves no copy) under a lock file, and re-read when its modification time changes, so
`fffctl vault` can change it while the portal runs.

**The key lives outside the data folder.** It is 32 random bytes, base64, in one file:

- **In the VM:** `/etc/fff/vault.key`, `root:root 0600`, made by the guest installer (or `fffctl vault init`).
  `fff-portal.service` opens it as root and hands the server a read-only descriptor,
  `OpenFile=/etc/fff/vault.key:fff-vault-key:read-only` (w5506; systemd 253 and later). The server takes it before it
  starts anything (`server/index.ts`, `takeOpenedKey` in `server/vault.ts`): the descriptor named `fff-vault-key` in
  `LISTEN_FDNAMES`, numbered from 3. It reads the key, closes the descriptor and deletes `LISTEN_FDS`, `LISTEN_PID`,
  `LISTEN_FDNAMES` and `LISTEN_PIDFDID` from its environment. Its journal says `vault key: from the descriptor systemd
  opened (fff-vault-key)`, or why the key did not load. The man page puts it this way: OpenFile= is "useful to allow
  services to access files/sockets that they cannot access themselves" *(sourced: systemd.service(5), "OpenFile=")*.
  Without the key file the unit does not start, as before. There is no empty `SetCredential=fff-vault-key:` default: systemd rejects an
  empty value ("Invalid syntax, ignoring", w4500).
  **Why not LoadCredential= (w736 to w5506).** `LoadCredential=fff-vault-key:/etc/fff/vault.key` put a copy at
  `/run/credentials/fff-portal.service/fff-vault-key`, which systemd gives the service's account (an ACL `user:fff:r--`;
  sourced: systemd's `src/core/exec-credential.c`, `write_credential`). Every process the portal starts runs as `fff`
  (the orchestrators', the dispatcher's, and their git and gh), so all of them could open the key, and only the read
  guard (`server/secretGuard.ts`) stood between an orchestrator's Read tool and it. With OpenFile= no file the `fff`
  account may open holds the key. `readKey` still knows a credential folder (`keySource` marks it) for a unit from
  before w5506. A rollback past w5506 puts the older release's own `fff-portal.service` back with it (`portal_unit_back` in
  `deploy/vm/guest/fff-update`), since its code would find no key under the new unit; until the next update the key is
  then again a credential file the `fff` account may read (deploy/vm/RUNBOOK.md, "Rollback").
  **The portal's memory (w5506).** The key, and every value the vault opens, sit in the server's memory, and any process
  of its own account may read another's `/proc/<pid>/environ`, and `mem` with ptrace rights. So the unit runs an
  execute-only copy of node, `/usr/local/lib/fff/node-portal` (`root:root 0111`). Its ExecStartPre makes that copy from
  `/usr/bin/node` at every start, so it follows apt's node. A process that runs a binary it may not read is not dumpable:
  `/proc/<pid>/environ`, `mem` and `fd` become root's, 0400, and are refused to `fff` *(sourced: proc(5), "/proc/pid";
  measured on biscuit, systemd 259: a sibling of the same account got "Permission denied" on all three, and the process
  still ran, spawned children and read its own `/proc/self/mountinfo`)*. That holds where `fs.suid_dumpable` is 0 or 2,
  not 1; `ci-vm-e2e.sh` checks it. `--disable-sigusr1` keeps a SIGUSR1, which any `fff` process may send, from
  opening the inspector. Yama's `ptrace_scope` 1 already kept a descendant from tracing it.
  **The agents' Claude tokens (w5506).** Orchestrators, the dispatcher, the bug-thread judge and the usage probe (`fetchPlanUsage`) get their vault token on a
  pipe at descriptor 3 (`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`; `server/tokenPipe.ts`), the way the ops worker's
  launcher does. It is never in their environment, where another orchestrator's tools could read it in `/proc`.
  **The agents' own account (w5598).** The portal's own git and gh carry a GitHub token in their environment while they
  run, which any `fff` process could read in `/proc`. So the orchestrators, the dispatcher and the bug-thread judge run as
  a second account, `fff-agent` (`AGENT_USER` in `fff.conf`), which may open no `fff` process's `/proc` at all. The portal
  starts each one through `fff-agent.socket` (`/run/fff-agent/claude.sock`, `0600 fff`, named in `FFF_AGENT_SOCKET`;
  `agentSpawner` in `server/agentAccount.ts`): one connection per agent, a header like the ops worker's plus `cwd` and
  `configDir`, and `deploy/vm/guest/fff-agent-launch` answers `OK` and becomes Claude Code as `fff-agent`, its token on
  fd 3. Its unit, `fff-agent@.service`, empties `/srv/fff` (`TemporaryFileSystem=`) and puts back only the views
  `fff-agent-views` mounts: idmapped binds of the portal's `home/.claude` and `data/orchestrator-memory` (read-write),
  and `data`, `base`, `config` and `app` (read-only). Through a view `fff`'s files show as `fff-agent`'s, and what
  `fff-agent` writes is stored as `fff`'s, so the portal reads its agents' transcripts and memory as before *(sourced:
  mount(8), `X-mount.idmap`; needs util-linux 2.39 and kernel 5.12; noble and resolute have both)*. Never the secrets
  folder, the portal's home, `/etc/fff`, or another process: `ProtectProc=invisible`. Claude Code writes its transcripts
  `0600` whatever the umask (measured on biscuit), which is why a shared group or ACL could not do this.
  **Never a lockout** (lothsahn, w5598: "Put the new account behind a setting, ready to switch off live (set_app_config),
  with the old single-account path kept as the fallback"). Any failure before the launcher's `OK` (no socket, a refused
  connection, its `ERR <why>`, no answer in 30 s) starts that agent as `fff`, as before (`tokenPipeSpawner`), and alerts
  the owners once per reason per 6 h ("Agents run as the portal's account"). Two agents through the socket that end before
  any result within 30 minutes, none succeeding between, switch every later agent back to `fff` until the portal
  restarts ("Agents switched back to the portal's account"; `AGENT_BREAKER`). After `OK`, a Claude Code that writes
  nothing for 3 minutes after its input (`AGENT_FIRST_OUTPUT_MS`) counts as a failure too: the connection is dropped and
  that agent starts as `fff` with the same input (w5651). `install.sh`'s agent step never fails the install: on any error
  it warns and stops the socket, and the portal falls back. A rollback is unchanged: an older release has no
  `FFF_AGENT_SOCKET` in its unit (`portal_unit_back`) and ignores the setting; `ci-vm-e2e.sh` rolls back a broken update
  with `agentAccount` `"on"`. The agents end with the portal: `fff-portal.service` stops every `fff-agent@` instance when
  it stops (`ExecStopPost=`) and before it starts (`ExecStartPre=`), so a restarted portal never meets a turn of its old
  self (`ci-vm-e2e.sh` restarts it mid-turn). An instance also ends once the portal's side of its connection hangs up
  (the SDK's process ended, or a stall's fallback dropped it): `fff-agent-launch` runs Claude Code as a child beside a
  watcher that polls the socket for its hang-up only, and ends it then (w5841; before, 3 of 3 e2e runs measured an
  instance still running 120 s later). Each instance has its own pid namespace (`PrivatePIDs=`, systemd 257+), so one
  person's orchestrator cannot see another's processes, which `ProtectProc=invisible` alone did not hide.
  **Three modes, warn first** (w5651, the lockout review): `"off"` starts every agent as `fff`; `"warn"`, the default
  while `agentAccount` is unset, starts every agent as `fff` and, at most once per 30 minutes, checks in the background
  that the socket starts Claude Code as `fff-agent` (`--version`, a dummy token), logging `agent account (warn): the
  check passed` or alerting "The agent account check failed"; `"on"` starts them as `fff-agent`. An owner sets it with
  `set_app_config` (Lothsahn and Ben; read live at each start). On the VM, `fffctl agents off|warn|on|default` writes
  `/etc/fff/agent-account` (`FFF_AGENT_SWITCH`), which wins over the setting; off also stops `fff-agent.socket`. The ops
  worker may run `fffctl agents`, `off` and `warn` (`FFFCTL_FORMS`), so turning the account off needs no orchestrator
  and no person; `on` and `default` are a person's. `ci-vm-e2e.sh` runs one real agent turn through the socket (the
  portal's `agentAccount.ts` and the Agent SDK against a stand-in API: an in-process MCP call, a permission ask, a memory
  write, a resume and an interrupt; `deploy/vm/test/fff-agent-turn.driver.ts`), then the same turn after the ops worker's
  `off` and `warn`.
  **What is left.** The data folder is as readable to `fff-agent` as it was to `fff` (its sessions and logins files; the
  read guard keeps them closed to the Read tool); the vault there is sealed with the key the agents cannot open. A
  `.credentials.json` in the portal's `home/.claude` (if a person ever logged in there) and the push private key
  `data/vapid.json` are hidden inside `fff-agent@` (`InaccessiblePaths=`, w5841); `config/config.json` is in the
  read-only config view, as it was to `fff`. The usage probe (`fetchPlanUsage`, no tools) still runs as `fff`, its token on fd 3. While the agents fall back,
  the w5506 fences alone hold: the read guard's `/proc` rule and no shell for orchestrators.
  **Check it:** `fffctl fence-check` (the ops worker may run it) probes as `fff`, outside the portal's tree. For the key,
  the credentials folder and the portal's `environ`, `mem` and `fd`, it prints `refused` with the kernel's reason or
  `OPENED`. For each other `fff` process it prints which credential names its environment holds, by name and never by
  value. It exits 1 if the key, the portal's memory or a Claude token is open. Then, as `fff-agent` (w5598): the key,
  the portal's `environ`, `mem` and `fd`, a stand-in for the portal's git (a process of `fff` holding a dummy
  `GH_TOKEN`, which `fff` itself may open) and every `fff` process's environ must each be `refused`; it exits 1 on any
  `OPENED`. Without the account it says `absent:`. Then from inside an `fff-agent@` instance (w5841): one connection to
  `fff-agent.socket` with the header `{"v":1,"fence":true}`, on which `fff-agent-launch` opens fixed paths and answers
  per path, never a content: the key, a Claude login in the portal's home (`.credentials.json`) and the push private key
  (`vapid.json`) must be `refused` (absent is fine), and `its own pid namespace: yes`. With the socket stopped (`fffctl
  agents off`) it says `absent:`; no answer is `unchecked:` and exits 1.
- **Elsewhere** (a portal still on Windows, the e2e tests): config `vault.keyFile`. `loadConfig` refuses one inside
  `data/`; `readKey` refuses one that any group or other user can read (Linux, macOS).
- **No key, or the wrong one:** the vault still lists, but hands out nothing it cannot open. A Claude process then does not
  start, and says why (section 4; before w1078 it fell back to the host token or a login), and `system_status` names the
  entries sealed with another key. Rotating an entry re-seals it with the current key.
- **The key is never in a backup:** `fff-backup` packs `/srv/fff` only (`tar -C "$FFF_ROOT"`), and refuses to run if the
  key's path is inside it or a file named `vault.key*` is among what it packs (`deploy/vm/guest/fff-backup`, w5529). The
  vault itself (`data/vault.json`, sealed values) is in the backup since w5529.

**Adding, rotating and removing.** There are two ways in, and neither goes through chat:

- `sudo fffctl vault add|rotate|grant|remove|list` in the VM. A value is read from a file (`--file`) or stdin, never
  the command line, where any process could read it. Root's writes are handed to the `fff` user. For a person's Claude
  token there is a short form, `sudo fffctl vault add-claude <person> [<name>]` (hidden prompt or stdin; section 12.1), and
  what is added in the VM is copied to the FFBox host at night (section 12.2).
- The owner's settings dialog (Portal settings (Settings at the end of the project tab bar) → Token vault), backed by owner-only routes (`/api/vault`). A member gets 403.
  An API key cannot reach them: `/api` takes only a signed-in browser session.

**One value per variable.** When two entries granted to a run give the same variable (two GitHub tokens), the run's
person's own entry wins, then the first by name.

**A value is never shown back.** Everything that lists the vault shows its name, kind, owner, grants, fingerprint and
last four characters. The fingerprint is the first 12 hex characters of the value's SHA-256, the same key the usage
meters use for a Claude token (`tokenKey`, `server/usage.ts`). No route, tool or command returns a value. The
orchestrators get no vault tool; `system_status` gets one summary line.

**Kinds:**

| Kind | Value | Given to a run as |
|---|---|---|
| `claude` | one `sk-ant-oat01-…` token | `CLAUDE_CODE_OAUTH_TOKEN`, one per run, chosen by section 4 |
| `github` | a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`) | `GH_TOKEN`, and a git credential helper for `https://github.com` that reads it, on machines `machines.githubFromVault` names (section 13) |
| `env` | any value of 8 to 4096 characters, no whitespace | the entry's variable, which must end `_TOKEN`, `_KEY`, `_SECRET` or `_PASSWORD` and may not start `CLAUDE_`, `ANTHROPIC_`, `GH_`, `GITHUB_` or `GIT_` |
| `github-app` (w1519) | a GitHub App's private key (the `.pem` file), with its App ID and the accounts whose installations are used; added on the vault page with the `.pem` file chosen in the browser (or `--app-id`, `--app-owners`) | never to a run: the portal mints the app's installation tokens and a run's git and gh use them for the repositories it is installed on ([github-apps.md](github-apps.md)); the name may not start `vault-` or `host-` |

**Grants.** Each entry names the roles it serves (`workers`, `standing`), the machines (`*` or ids), an owner (a portal
user id) and who may use it: `share: owner` or `share: anyone` (everyone's work). A `claude` or `antigravity` entry added in
the portal is `anyone` unless its adder says otherwise (w10804); any other kind, and one added with `fffctl`, is `owner`.
An `owner` entry serves work its owner asked for; a `claude` or `github` one also serves the work of a person whose pool
setting names that owner (w1717, section 4: lothsahn's work runs on ben's pool this way), so naming a pool is not a second
permission its owner gives. In a project's cell, an entry the hub lent there serves every member on the portal pool (w10805, section 17); under `own-first` an `owner` one still serves only its owner (w11685). A pool setting of `vault:<name>` reaches an `owner` entry only for its own owner. One exception
is the portal's own setting: `orchestrator.agySignIn` (section 16) puts the dispatcher, and the
orchestrator of everyone on the portal pool, on the one Google sign-in it names.

**Who changes an entry's sharing (w10948).** Only the entry's owner or the admin changes its owner, `share`, roles or machines,
or switches it back on (`PATCH /api/vault/<name>`, `sharingChanges` in `server/vault.ts`): another portal owner gets a 403
that names the owner. Another portal owner may still correct its email, switch it off, rotate it and remove it. An entry with
no owner is any portal owner's to manage. Which projects a person's entries are lent to, and what a project may use of them,
is likewise the owner's or the admin's to change (w11813, sections 17 and 18). Before, only a Claude entry's owner field was guarded (w8926).

## 3. Distribution

**Enrollment is the machine token.** Each daemon already proves who it is with its own 256-bit token on the WebSocket
(`/machine`). The portal keeps only its SHA-256 and compares in constant time (`MachineManager.authenticate`). It is
per machine and revocable:

- `fffctl machine-credential issue <id> --out FILE` writes a fresh credential for a machine to a 0600 file and never
  prints it (for w513's installer). A daemon still connected with the one before is dropped within 20 s, so replacing
  a leaked credential cuts it off at once. `add_machine`'s deploy mints one too, but stages it beside the machine's
  current one (`next:<id>` in `machine-tokens.json`, w568): both work until the machine's daemon connects with one, and
  that one stays. A deploy that fails before its install step drops the staged one, so the machine keeps the token it
  has. Before w568 the new token replaced the old at once, and a redeploy whose ssh step failed left the machine with a
  token the portal no longer took at its next reconnect.
- The portal and fffctl both change `machine-tokens.json` (and `vault.json`) only under a lock file, so neither loses
  the other's change, and fffctl's files reach the `fff` user before they are renamed into place.
- `fffctl machine-credential revoke <id>`, or ✕ beside the machine in the vault dialog, deletes the hash. The portal
  drops that machine's open link at its next heartbeat, within 20 s (`MachineManager.dropRevoked`), and refuses its
  reconnects. The machine's record, sandboxes and sessions stay, so issuing a new credential brings it back.

**The secrets travel in the launch spec.** The portal already sends each new agent process its launch spec over that
link, with the Claude token in `spec.env` (docs/machines.md, "Claude account"). The vault fills the same field:
`machineRunEnv` (`server/secrets.ts`) works out a run's environment from its machine, its role and the person it is for,
and the spec builders (`machineWorkerSpec`, `machineSandboxSpec` in `server/agents.ts`; the machine branch of `place`
in `server/standing.ts`) put it in the spec. So:

- **Pushed per process start.** Every agent process on a machine starts from a portal `send`, which carries the spec.
  A daemon has nothing to ask for, and cannot ask for anything the portal did not decide to give that run.
- **Environment only, no files.** Every secret in the inventory is read from an environment variable by the tool that
  uses it (Claude Code, gh, git through the helper, ffdiscord). Nothing is written on the machine, so nothing needs
  wiping: the values live in the daemon's memory for that session and in the agent process's environment, and end
  with them. w511's `secrets/` folder keeps only the machine token.
- **Git without a stored credential.** For a run with `GH_TOKEN`, `buildOptions` adds command-scope git config
  (`GIT_CONFIG_*`) for `https://github.com` only: an empty `credential.helper` (which clears the helpers git would use
  otherwise) and one that answers `username=x-access-token`, `password=$GH_TOKEN` from the environment. *(Measured:
  `vault.test.ts` runs `git credential fill` with it on Windows and gets the token. Sourced: gitcredentials(7), "If
  `credential.helper` is configured to the empty string, this resets the helper list to empty".)*
- **Only what that run may have.** A run gets one Claude token and the other entries granted to its role and machine
  (a GitHub entry only where `machines.githubFromVault` is on, section 13). Another machine's grants never reach it.

**When the portal is down, nothing new starts.** That is how it already works: no portal, no `send`, no new process.
Running agents keep the environment they started with and carry on. There is no cache on the machine to steal or to
expire. When the portal is back, the next start gets current values, so a rotated token applies from then.

## 4. Which Claude token a run gets

A person's runs use **that person's own tokens, their pool, and nobody else's** (lothsahn, 2026-10-08: "each operator is
only going to use its own pool going forward--except for the dispatcher"), unless their **pool setting** names another
person's pool for their work (w1717, "Picking another person's pool" below). The pick is `pickPool` (`server/tokenPool.ts`,
pure functions), called from `Vault.forRun` (`server/vault.ts`) at every process start, resumes included.

**Whose pool.** The run's person: its requester, else the system payer (config `systemPayer`, else the owner) for work
nobody asked for by name; `vault.unattributed` (section 10) names whose pool intake, FFBox and nightly work use. A Claude
entry with no owner (`share: anyone`, added by hand before the pool) is in nobody's pool and is never handed out:
`fffctl vault list` names it as "not in any pool". A shared Claude token was **retired** from the pick; GitHub and env
entries are unchanged. A worker or standing agent also needs the entry granted to its role and machine (`roles`,
`machines`); the ops worker takes the workers' grants on no machine; a person's orchestrator takes no grant (the
account setting is its consent).

**Model lists (w9100).** lothsahn, 2026-12-13: "let me the user select between what I want for the chat model (which is
the orchestrators we interact with) separately from the worker model (which powers the implementation and review). Figure
out some way to deal with the dispatcher too", then "Use Primary + Fallback tiers with soonest-reset scheduling in Primary".
They replace the two selects of w8628 below (whose settings migrate, and whose API still works).
- **The lists.** Per person: **Chat** (their own orchestrator), **Workers** (the workers started for them), **Small tasks**
  (a `start_agent` whose `model_reason` starts "small:", or any start of a request marked small, w11877); and one **Dispatcher** list an owner sets. Kept in
  `AppSettings.modelLists` (`{ <user>: { chat, worker, small } }`) and `AppSettings.dispatcherModels`, each
  `{ primary: [...], fallback: [...] }` of `shared/modelPriority.ts` `MODEL_CATALOG` ids (Fable, Opus, Sonnet, and the
  Gemini models agy runs: the Gemini 4 family and, w9877, Gemini Helium `gemini-helium` / `gemini-helium-xhigh`, which
  draws on the same shared Gemini quota as Neon, so one `agy usage` reading scores both, list order breaks their tie, and
  the w9491 cap holds both). No key is **Auto** (w9135): Chat is Primary Opus with Fallback Neon (Opus alone with config
  `orchestrator.gemini: "off"`), Workers is Primary Neon and Opus (no Fallback), Small tasks is Primary Neon and Sonnet
  (no Fallback), and the dispatcher is unchanged (config `orchestrator.gemini` then `orchestrator.model`).
- **The pick (`resolveModelTiers`, updated w9194).** Primary uses hybrid quota ranking (`rankQuotaCandidates`, lothsahn
  2026-12-14):
  - **Weekly-only plans** (no 5-hour window, e.g. Claude Ultra): ordered among themselves strictly by **soonest weekly reset**.
  - **Plans with a 5-hour window** (e.g. Gemini Neon, Claude Max): ordered among themselves by the **weighted quota score**
    (`quotaScorePerDay`: `(100 - weekly %) / effectiveHours(hoursToReset, resetOffsetHours) * 24 * (100 - 5-hour %) / 100`,
    in %/day, with default 24 h soft offset and `MIN_HOURS_TO_RESET = 1`).
    **The weekly room counts only up to the plan's cap (w9203):** `cap - weekly %` in place of `100 - weekly %`, where the cap
    is Gemini's 80% hold (`agyCap`, w9491) once that hold applies to the account, else 100. Without it Neon at 70% weekly
    scored as if it had 30 points left when the portal could use only 10, so it outranked Opus and was drained to its 80% cap
    3.4 days before its reset (measured 2026-12-17/18).
  - **Mixed (both kinds present):** the highest-scoring 5-hour plan competes against the **soonest-expiring weekly-only plan**
    on the same `%/day` headroom-per-effective-hour scale, with a `3×` pacing weight (`FIVE_HOUR_MIXED_WEIGHT`) on the 5-hour
    plan (and full `1.0×` 5-hour room on the weekly-only plan, never the old 50% placeholder of r36). Because a 5-hour plan
    cannot burst-drain at the end of the week, this ensures it gets steady use in every 5-hour window while it has weekly
    quota left, yields to the weekly-only plan as its 5-hour window fills up, and still yields when the weekly-only plan's
    reset is imminent. Ties break by soonest future reset then list order; scored beats unscored.
  One Primary model pins it. Fallback: the first that can run, in order, only when no Primary one can. None can: the first
  Primary entry, which waits for its pool as before. A Claude model can run when its pool (the person's, `poolOf`; the system
  payer's for the dispatcher) has a token not used up or capped — and for worker/small lists (`w9590`), at least one token
  that `machineRunEnv` can actually start a worker on (not held at 5-hour >= 80%, retired at weekly >= 99%, reserved, or
  slot-taken on `one-at-a-time`); its candidate is the pool's winning token (`Vault.pools`),
  carrying its `score`, `resetsAt`, and `hasSessionLimit` (`!noSessionLimit`). A pinned dispatcher token (`claudeAccounts.dispatcher: "vault:<name>"`)
  is also checked so a refused or exhausted pin is skipped in favour of its fallback (`w9590`). A Gemini model can run when the Antigravity
  sign-in it would use is in the vault (config `orchestrator.agySignIn` when set, for the dispatcher and people on the portal pool, w8996, w11696; else the
  person's pool's, the system payer's for the dispatcher), the portal's agy is in place, its coordinator is not in an agy
  fall-back window, and that sign-in's last `agy usage` check (AgyAccounts, `agyGeminiQuota`) shows no Gemini window at 100%;
  its score uses both the Gemini weekly meter and the 5-hour meter (a missing or already-reset 5-hour meter counts as 0% used
  = full `1.0×` room; a 5-hour-only group with no weekly meter scores over its 5-hour window with offset 0). A skip is silent
  in the chat and shown in Settings ("X skipped: why").
- **The pool setting comes before the list (w11696).** lothsahn, 2026-12-27: "it's about fully using all my own subs first
  before falling back. The pool setting should have priority over the model selection." The setting (the choices table
  below) says which accounts may be used; the list then picks a model among those. Under `own-first` the whole list,
  Primary then Fallback, is resolved on the person's own accounts of every provider first (`Agents.resolveModels`), and on
  the shared ones only when none of its models can run on an own account; so a later model on an own account comes before
  the first model on a shared one. When no listed model can run on any own account the list is resolved on the shared
  accounts: the setting never adds a model the person did not list. A stopped or idle worker on an own account follows the
  same rule when every own account of its provider is out: it moves to another provider's own account with a hand-off
  (`providerFallbackPlan`), except one whose model a person named; one already on a shared account stays there. A person who
  chose a pool (own-first, a pin, another person's) has their own orchestrator on that pool too: config
  `orchestrator.agySignIn` is the sign-in of the dispatcher and of people on the portal pool.
  **The dispatcher follows it too (w11823)**, on the system payer's accounts: under their `own-first` its whole list is tried
  on their own accounts first (`Agents.dispatcherOwnFirst`), and only then on a Google account shared with or lent to them. It
  goes back between turns once an own account has room. An account or pool in `claudeAccounts.dispatcher` still wins, and then
  its list is resolved as before. `orchestrator.agySignIn` still names its one Google account; one the payer does not own
  comes after their own Claude accounts.
  "Has room" is the pool's own rule: a worker's Claude account below its 5-hour hold, weekly retirement and caps; an
  orchestrator's Claude account until it is used up, refused or capped; a Google account below the portal's weekly cap,
  healthy and not used up.
- **Where it applies.** Every worker start reads the list then (`workerForcedModel`); an Auto list that picks its first entry
  keeps the w8628 and w8703 rules (Auto, routine turns, a small start's own Sonnet). A running worker follows a list change at
  its next turn within its engine only: a Claude worker never moves to agy or back (`runsOn`) for a normal preference change,
  **except on provider exhaustion (`w9590`, `w9491`)**: cross-provider fallback is general across all configured providers
  (`MODEL_ENGINES` via `Agents.providerOf` / `pickFallbackModel` / `providerFallbackPlan`, with no fixed pairing). Whenever a
  worker's current provider cannot serve it (e.g. Claude pool held/retired/exhausted/refused/empty, `agyCap` 80% weekly cap,
  Neon 5-hour or weekly 100% quota, or an errored Gemini worker resuming after a runtime `RESOURCE_EXHAUSTED`/rate-limit error
  before the next poll refresh), both new starts (`startWorker`) and resumes/idle moves (`providerFallbackPlan`) move to the
  next configured provider with capacity (the person's model list first, else the first other configured provider with room)
  in a new conversation opened with a transcript hand-off (`Handover (w9590)` or `Handover (w9491)`), logged via
  `modelSwitches` and the request's ledger log. Live idle Claude workers are left alone under a 5-hour hold so their warm
  prompt cache is not discarded; once a worker moves to a fallback provider, it stays there when the original provider frees
  up (no context-losing bounce). Requests already Blocked on a held Claude pool's usage gate also wake up once any other
  configured provider has room (`gateServes` -> `otherProviderHasRoom`). A coordinator takes its Chat or
  Dispatcher pick at its next turn (`chatForcedModel`), moves between Claude and agy between turns (`coordinatorGemini`,
  `applyAccountConfig`), and falls back to agy in `orchestratorEnv` if its Claude pool is completely exhausted/refused even on
  a Claude-only list (`w9590`). An ops job takes the Workers list's Claude pick (`opsModelFor`).
- **Setting them.** Settings, **Models**: one card per list with Primary and Fallback rows (up, down, to the other tier,
  remove, "Add a model…", "Use Auto") and a "Now:" line with the pick, its tier, its reset and the models passed over;
  every change and every other tab's comes back live through the `/ws` settings event, which refetches `GET /api/models`
  (`{ catalog, lists }`). `POST /api/settings` `{ modelList: { kind, tiers } }` (`tiers: null` is Auto; the dispatcher's needs an
  owner, 403). An orchestrator: `set_default_model` `chat`, `workers`, `small_workers`, `dispatcher` (owner only), each
  `{ primary, fallback }` or `"auto"`, all checked before any is written; its answer says what each now picks.
- **Migration and the old keys.** At load, a portal with no `modelLists` turns `AppSettings.model` (a forced Claude model)
  into the Primary of that person's three lists, and `AppSettings.geminiModel` into their Workers Fallback after it (or after
  Opus). `set_default_model` `model` / `gemini_model` and `POST /api/settings` `{ model }` / `{ geminiModel }` still work:
  they set the lists the same way and still write the old keys, so a rollback keeps the choice.

**Default model and Default Gemini model (w8628; replaced by the model lists above, w9100).** lothsahn, 2026-12-06: "Please urgently add a configuration option for the
default model for the pool. It should go under "Claude pool" ... Fable/Opus/Sonnet ... this would drive the primary model used
by the orchestrator, dispatcher, and workers", "I'd also like a Default Gemini model, right under that ... Neon", then "For each
there should also be an "Auto" option that will pick the best model. That should do what we do today ... For Antigravity, Auto
should use Neon", and "The model setting should be per user, as it is today for the pool selection".
- **The settings.** Two per person, beside the pool setting: `AppSettings.model` and `AppSettings.geminiModel`
  (`data/state.json`, by user id; `server/modelPrefs.ts`). No key is **Auto**, the default, so nobody's work changed on
  deploy. Each person sets their own in **Settings**, **Claude pool**, under "Bill my work to": **Default model** (Auto, Fable,
  Opus, Sonnet: the aliases, always the latest version of each, w11694) and **Default Gemini model** (Auto, Neon
  `gemini-4-neon`, Neon extra-high `gemini-4-neon-xhigh`, Helium `gemini-helium`, Helium extra-high `gemini-helium-xhigh`), through `POST /api/settings` `{ model: "sonnet" }` /
  `{ geminiModel: "neon" }` (`"auto"` or `null` clears it). Their orchestrator does it with `set_default_model` (`model`,
  `gemini_model`), only on their own words; an owner's may name another login with `person`. The server refuses, nothing
  written, an unknown login or a value not in the list, and logs each change (`default model (w8628): lothsahn's Claude
  sessions now start on sonnet (was auto), set by …`). These are per-person settings, not config.json keys, so
  `set_app_config` does not take them (as it does not take `pool`); config `defaultModel` and `orchestrator.model` stay the
  values Auto uses.
- **One setting, read live (w8744).** lothsahn, 2026-12-06: "The portal setting should be per user and apply a per user
  setting. The global default should always be auto", "It should be honored unless I specifically tell you to dispatch a
  workitem with a different model". The Settings select (now labelled "My default model (overrides the portal's Auto)") and
  `set_default_model` write the same per-person setting, and every start reads it then (`Agents.claudeModelFor`). The
  portal-wide default is config `defaultModel: "auto"` (Opus for a worker, `autoWorkerModel`); a portal that still says
  `"opus"` has it rewritten to `"auto"` at start (`pruneRetiredConfig`, the old file kept as `config.json.prev`). Under Auto
  an orchestrator names another model only with `small: …` (Sonnet or Haiku) or `asked: <the person's words>`; anything
  else is refused with the person's live setting (on 2026-12-06 at 22:24Z the dispatcher started w8736 on Fable with
  `model_reason: "lothsahn's default model"`, a copy from its context, 7 minutes after lothsahn had set Auto in Settings).
  Work billed to a person takes that person's setting: intake, FFBox and nightly work the person `vault.unattributed`
  names, and the dispatcher's start for nobody on the system payer (`Agents.modelPersonFor`).
- **Auto** is today's per-role choice: the orchestrators on `orchestrator.model` (opus) with their routine turns on
  `orchestrator.routineModel` (`server/turnModel.ts`), workers on Opus (`defaultModel: "auto"`) or the model the dispatcher names with
  `small: …` (Sonnet), the ops worker on Opus, standing agents on the model each was made with.
- **Fable, Opus or Sonnet forces that model** on the person's own Claude work: their orchestrator on every turn from its next
  one, routine turns included (`TurnModels.pick`, the session's per-turn `setModel`, so no restart); every worker started for
  them (`Agents.startWorker`, by the start's `requestedBy`; the dispatcher's `small: …` pick is dropped, `workerModelChoice`); a
  new orchestrator of theirs; and the ops worker's jobs for them (`Agents.opsModelFor`: each job is a fresh process). A model the
  person named themselves still wins: a dashboard start with a model, or `start_agent` with `model_reason: "asked: <their
  words>"`. A new standing agent's form offers the person's model first, and an existing standing agent keeps the model it was
  made with.
- **Their running, idle and stopped workers follow it too (w8703).** lothsahn, 2026-12-06: "Can we switch the workers to
  fable?", "When the model is switched on the UI it should affect running workers too". A worker's process keeps the model it
  started with (the daemon's workers have no per-turn `setModel`), so a worker changes model by starting a new process in the
  same conversation, the route the token switch uses (w1745, w1375, w1076):
  - **Which model.** `Agents.modelPlan`: the default model of the person whose open request the worker has in hand
    (`modelPersonFor`, as a start), compared by family with the model its process started on (`workerModelWant`,
    `server/workerModel.ts`: "fable" and the `claude-fable-5-2` its process reports are the same model). It reads the setting at
    every start, so there is no apply step: the Settings page (`POST /api/settings`) and `set_default_model` write the same
    record (`Agents.setModelPref`) and both reach every worker.
  - **A live idle worker** moves at its next message, between turns: `SessionManager.moveFor` (`modelMove`, beside
    `accountMove` and `codeMove`) stops its process, the message waits in the send queue and starts the next process on the
    model, with the same SDK session. **Never mid-turn**: a message sent mid-turn reaches the running process, which finishes
    its turn on the model it has. Not while a background task runs (a build the restart would end) or a night runs under it
    (w8417); automatic compaction waits for the move, so no `/compact` is paid on the old model first.
  - **A stopped worker** (paused, at a limit, waiting on CI, a blocker or a check-in) takes the model with the start it has
    anyway: `MachineManager.dispatchSend` asks `hooks.modelFor` for every new worker process, so no unblock, check-in or
    resume brings one back on the old model, and it costs no restart of its own. A second message sent while that start
    is still in flight reaches the process the first one started, so it names no other model: a default changed in those
    seconds moves the worker at its next turn.
  - **Who keeps their model.** A worker a person named a model for (`SessionInfo.modelPinned: "asked"`: `start_agent` with
    `asked: …`, or a dashboard start naming another model than their default; a worker from before the pin was recorded is
    read from its start line on the request, `startedAsked`); the dispatcher's own start for nobody (`"auto"`) and
    unattributed work, which stay on Auto; a worker with no open request in hand; standing agents. A worker moved to another
    sandbox carries its pin.
  - **Back to Auto.** A worker forced onto a default model keeps the model Auto gave it (`SessionInfo.modelAuto`), and moves
    back to it at its next turn once its person is on Auto again. A worker with no `modelAuto` whose start line on its request
    says a default put it on its model ("on fable (the person's default model)", from before w8703 kept `modelAuto`, or an
    orchestrator's "on fable (lothsahn's default model)") moves back to config `defaultModel` the same way (w8742,
    `startedOnDefault`). Only a model a person asked for ("asked: …") is kept, also when it is the same as their default.
  - **No stale default at a start.** The default model is read when the worker is placed; on Auto, a model an orchestrator
    names because it is "the person's default model" is not taken, and the worker starts on `defaultModel` (w8742).
  - **A model its account cannot run.** A worker whose new process still reports another model is not restarted for the same
    model again (`modelTried`), so it never restarts at every turn; its own person's next change of the setting asks it again, another
    person's change does not.
  - **What it costs.** Prompt caches are per model, so a worker's first turn on the new model writes its whole context to the
    cache instead of reading it. By the list prices in `shared/spend.ts` (sourced, 2026-12-24), on Fable 5.2 that is $10
    per million tokens written for a 5-minute entry ($16 for a 1-hour one) against $0.20 read: about $1.0 to $1.6 more per
    100,000 tokens of context, once per worker, and only for one whose cache was still warm (a worker stopped for longer than
    its cache lives pays that write at its next turn whatever its model). The later turns cost the new model's own prices.
  - **The log.** Each switch is logged like a token switch (`server/modelSwitch.ts`): `model switch (w8703): worker <id>
    moved from <old> to <new>: <person>'s default model is <new> (<request>); its conversation is kept` in the portal journal,
    in the log of every request the worker holds, and as a system line in its transcript; the last 80 are kept in
    `data/model-switches.json`. `system_status` lists the last 24 hours, the workers still waiting for their next turn (and
    why: mid-turn, a background task), and, on each token's line, how many agents run on each model with each listed
    agent's own (`agentsOnLine`). A change of the setting logs how many workers will move, and `set_default_model` answers it.
- **Work nobody asked for** stays on Auto, as the pool setting leaves it on its own config: the dispatcher (it has no person;
  `ownerOf` is undefined for it), workers started for no person, and work filed under the system payer for nobody (intake,
  FFBox, nightly and other unattributed work, `vault.ts` `unattributedKind`: `Agents.modelPersonFor`), even when the system
  payer picked a model for their own work. A request that runs for someone (`runsFor`) takes that person's setting.
- Both values are checked before either is written: a bad value changes nothing (`set_default_model`, `POST /api/settings`,
  which answers 400).
- **Gemini.** The Antigravity CLI (agy 1.5.23) takes `--model <id>` ("Model for the current CLI session", `agy --help`); its
  docs name Neon `gemini-4-neon` (https://antigravity.google/docs/models), which is also agy's own default. **Auto passes no
  `--model`**, so agy runs its default, Neon, exactly as before; Neon passes `--model gemini-4-neon`. Today the only agy run is
  the vault page's sign-in check (`AgyAccounts.check`, `server/agyAccounts.ts`), which uses the account owner's setting; agy
  work started later reads the same `geminiModelIdOf`. Neon is not on agy's Free or Plus plans (its docs), so a check of an
  account whose plan lacks it fails once someone picks Neon explicitly: go back to Auto.
- Tests: `server/modelPrefs.test.ts`, `server/machineSandboxesModel.test.ts`, `server/w8628DispatcherStart.test.ts` and the w8628 test in
  `server/accountRouting.test.ts`; w8703: `server/w8703WorkerModel.test.ts` (on a test machine: a live idle worker, a stopped
  one, the pins, back to Auto), `server/modelSwitch.test.ts` and the w8703 tests in `server/workerModel.test.ts`.

**Picking another person's pool (w1717).** lothsahn, 2026-10-21: "Please modify ff-factory so I can use tokens in ben's pool",
then "Make the pool that we use a setting in the settings menu, and it defaults to "self". Any operator can change that
setting", "and that setting will affect both new workitems as well as when an operator comments on or pushes an existing
workitem forward", "all operators are the same--default to self, can change it to a different pool if desired", and on the
first design (one row per person): "This is really overly complicated.  It should just be one row that allows me to override
my default pool for another operator (ben) and then all my billing goes there, or vice versa".
- **The setting.** One per person, `AppSettings.pool` (`data/state.json`, by user id), one of the choices under "Whose
  accounts your work runs on" below. Each operator sets their own in the portal's **Settings** (the gear), **Account pool**
  (`POST /api/settings` `{ pool: "ben" }`, for the signed-in person only, the route the heartbeat already used). A person's
  own orchestrator does it for them with `set_pool`, only in a turn its person started with a message of their own. The
  server refuses, nothing written, an unknown login or a person with no Claude pool (`withPool`, `Vault.hasClaudeFor`). No
  person is a special case: lothsahn may pick Ben's pool and Ben lothsahn's.
- **Whose accounts your work runs on: the choices (w11462).** One list, `shared/poolChoices.ts`, gives the Settings page,
  `set_pool`, `account_settings` and the log the same value, label and meaning:

  | Value | Label | Whose accounts |
  |---|---|---|
  | `pool` (no key stored, the default) | Portal pool (shared accounts) | every account that serves the person: their own and the shared ones |
  | `own-first` | Use my own accounts first | every account of their own, whatever model it runs, until none has room; only then those shared with anyone; never another person's `owner` one, lent by the hub or not (w11685) |
  | another login | <Name>'s pool | that person's accounts, with their limits |
  | `vault:<account>` | Pin: <account> | that account only |

  A stored `self` or the person's own login (from before w10804) still means `pool`, as the page has shown it since. The
  tools and `portal_action` refuse the word `self`: from w10804 (2026-12-24) to w11462 `set_pool`'s text called it "their
  own" while it set the portal pool, and an orchestrator undid lothsahn's own-first with it two minutes after they chose it.
- **Who set it, and what a tool may not undo (w11462).** `AppSettings.prefChanges` keeps the last change of each pool, model
  list and heartbeat: when, by whom, through what (the Settings page, `set_pool`, `set_default_model`, `set_heartbeat`,
  `portal_action`, the hub) and the value before. The log line names the same, old value first
  (`… is now "Portal pool (shared accounts)" (pool) (was "Use my own accounts first" (own-first)), set by Ben's orchestrator
  (set_pool)`), and so do the tools' answers. `account_settings` (read) shows a person's settings with label, value, who and
  when, and the choices they have.
  A change the person made on the page (or that the hub sent, or that nobody recorded) stands (`prefGuard`,
  `server/prefSource.ts`): for its first 24 hours, and after that against a call that acts on a message or a card older than
  it, a tool changes nothing and says what is set. What passes is a message the person **typed after** their change, quoted in
  `words`; a click on a card or a reaction never does. An owner's orchestrator does not replace another person's own choice.
- **A member with no Claude token of their own** (Lens Scout factory's w13, 2026-11-14): their orchestrator cannot start
  (`noTokenWhy`, w1078: the first message is refused, "Not sent", and put back in the box) until their work bills to
  someone's pool. They can pick it themselves in Settings, but a person on their first sign-in does not know to, so an
  owner's orchestrator sets it for them in advance: `set_pool` with `person` (`{ person: "cassidy", pool: "ben" }`), in a
  turn the owner started, checked by the same `withPool`. A member's orchestrator naming another person is refused. The
  refusal's text names both routes.
- **The Account pool is one setting for all projects, kept by the main portal (w11736).** lothsahn, 2026-12-27: "One setting
  for all projects." It can be changed from the Settings page or with `set_pool` in any project or on the main portal; the
  main record changes, and every project gets it, with who set it, when, through what and where (`prefChanges[..].where`, "in
  Lens Scout"). Before, a project kept a value of its own until the main one next changed (w10805).
  - **How a project's change travels.** Only the main portal calls a project, never the other way. The project checks the
    choice, then hangs it on its answer to the main portal's 5-second poll (`poolAsks` of `POST /internal/account-events`,
    `server/poolAsks.ts`). The main portal decides (`Agents.takePoolAsk`) and answers in `PUT /internal/user-prefs`
    (`poolAnswers`), beside the new value. The page or tool call waits for that, at most 20 seconds.
  - **Main portal not reachable:** the change fails and says so. The project stores nothing before the answer, and an ask that
    timed out is withdrawn, so it is never applied later. If the main portal had collected the ask but its answer never came,
    the message says the change is not confirmed and to look at the setting first. A lost answer goes again with the next poll
    and the change is made once.
  - **Two changes at nearly the same time:** the first to reach the main portal stands. An ask carries the time of the last
    change its project knew (`seen`); when the main record has changed since, the ask is refused and names the present value.
    A project that was offline takes the present value at the first push after it is back.
  - **Permissions:** checked in the project and again on the main portal, against its own accounts: both people hold a grant to
    that project, only an owner of the main portal sets another person's (and only with `set_pool`), and `withPool` refuses an
    account the person may not use.
  - **Releases that differ.** `poolSet` in the push (each person's last change) marks a main portal that keeps the setting. An
    older project ignores it and a project under an older main portal does not get it; both keep the rule of w10805: the
    project's own value holds until the main one moves. Putting the main portal back to an older release changes no value.
  - **At the switch** (a project's first push with `poolSet`) the main record wins for lothsahn (`MAIN_WINS_AT_SWITCH`), whose
    decision this is. Anyone else whose project had another value keeps it there (`AppSettings.poolHeld`) until they choose:
    their Settings page and `account_settings` name both, with a button for each, and any new choice ends it.
- **Model lists and the dispatcher list, set on the hub or on one project's cell (w10805).** Set on the hub, one goes to every
  project the person is in (`PUT /internal/user-prefs`). Set on a cell, it holds on that cell only. The cell keeps what the
  hub last sent (`AppSettings.hubPrefs`) and moves a preference only when the hub's own value changed or was cleared since
  (`mergeHubPrefs`, `server/accountBroker.ts`). On the first push the hub's value wins where it has one. Each overwritten value
  is in the cell's log (`w10805: preferences from the hub: ...`).
- **A change from the hub acts at once, as a save on the cell does (w11685).** `Agents.takeHubPrefs` runs the same steps as
  `Agents.setPool` (`poolSettingMoved`): an idle orchestrator moves and Blocked requests are released. The cell also answers
  which pool settings it still holds at another value, and the hub's log says so once per change (`cell lens-scout: its own
  pool setting stays for cassidy: ...`).
- **Both Settings pages say when a project still uses another pool setting (w11685).** The main portal's page names each such
  project (`GET /api/pool-projects`, asked of every cell the person is in), and a project that could not be asked, with why.
  One button makes the project follow (`POST /api/pool-follow` with the two values the page showed; from the main portal it
  travels as `followPool` in the preferences push). `Agents.followMainPool` sets nothing when either value changed since.
- **A pool setting of the other kind moves a worker too (w11685).** A Google worker whose person now allows only Claude
  accounts, or the other way round, starts fresh with its hand-over on what the setting allows, at its next message, live or
  stopped. With no room there the message waits and goes on by itself; before, a Google worker stopped with an error.
- **A message to a busy worker after such a change (w11735).** A worker mid-turn, or with a background task, keeps its process
  and its account until that is over. A message to it needs no new account, so it goes to the running process
  (`LaunchSpec.liveOnly`: the daemon starts nothing from it), and the worker moves at its next message after that. Before, the
  portal still asked for an account of the old kind for it and refused the message again and again. When the daemon runs no
  process for it any more, the message comes back and starts the worker on what the setting allows. An older daemon gets no such
  message: it waits at the portal until the turn ends. A worker whose model a person named (`modelPinned`) stays on it and waits.
  A request that waits like this is Blocked with the reason: the setting, that the pinned account is of the other kind (or is
  not in the vault), and what has no room.
- **Under `own-first`, back to an own account (w11685).** A worker or a person's orchestrator that went to a shared account while
  its person's own had no room goes back at its next message once one has (`Vault.ownFirstPick`, the pick a start would
  make). Before, it stayed on the shared one until its process ended. The dispatcher goes back from a lent Google account the
  same way (w11823, `Agents.dispatcherGoogleBack`).
- **No setting, no account of their own (w10805).** A member invited to a project works from every account lent
  to that project, `owner` ones included, and every one shared with anyone, with no `set_pool` step (`servesPerson`). The checks that restart a session on another pool
  ask whether its account may serve the person (`Vault.claudeServes`, the rule that picks a run's account), not whether they
  own it. With no account lent there or shared, such a member is refused, as on the hub, where an `owner` account serves its
  owner and whoever's pool setting names them.
- **What it moves: all of the person's Claude billing.** Their orchestrator and the ops worker's jobs for them
  (`poolRunEnv`, `server/secrets.ts`), and the dispatcher when it is pinned to no token of its own and runs on the system payer's
  pool (it follows the payer's setting; a dispatcher pinned with `claudeAccounts.dispatcher` stays on its pinned token). And every
  worker and standing agent run whose person (`personForWork`: who last acted on the request, else
  `vault.unattributed`'s person, else its requester, section 10) has a setting takes its Claude token from that pool
  (`machineRunEnv` → `VaultRun.claudeOwner` → `eligible`, `server/secrets.ts`, `server/vault.ts`). So a new request follows its
  filer's setting, and a note, an answer, an approval, a reopen or a priority change takes a request over (w1031) onto the pool
  **the actor's** setting picks; with "self" nothing differs from before. The setting is read at each process start, not
  stored on requests: changing it moves all of that person's work, and an idle live worker restarts on the new pool at its next
  message (`Agents.accountMove`, w1717 line; never mid-turn or with a background task), and so does an idle orchestrator
  (`Agents.orchestratorPoolMove`; a message during its turn still reaches that turn, and the move waits for the next). The ops
  worker starts a fresh process for every job, so its next job is on the new pool. The ledger cleanup's limit check reads the
  picked pool (`limitsClearFor`).
- **What it does not move.** The GitHub token and the other secrets stay the person's own (the run's `userId`), and so does a
  pinned dispatcher's token. A /mcp remote orchestrator runs on its person's own Claude, not the vault, so nothing moves there.
- **The picked pool keeps its own limits.** Its tokens are judged exactly as for its owner's work: the 5-hour hold, one at a
  time, retire, used up, the dispatcher's reserve and its stop line. The orchestrator and the ops worker use it as they use
  their own pool: past its caps when every token is at a limit (the dispatcher's reserved token last), stopping only once
  every token is used up. When no token may serve a worker, the run is **held** on that pool
  ("ben's Claude token pool is held (lothsahn's work runs on ben's pool: their pool setting, w1717): …") and waits; it never
  falls back to the person's own pool. A picked pool with no usable token does not start, with the reason and "set it back to
  self in Settings".
- **A changed setting releases the old pool's holds at once (w8685).** A worker held so leaves its request Blocked on the
  held pool's token (a usage blocker, w2231), and the watch clears that only when that token's pool has room. On 2026-12-06
  lothsahn set his pool back to self at 16:16Z and about 40 of his requests stayed Blocked on ben's weekly limit while his
  own pool sat at 0%. Now `Agents.setPool` has `Orchestrators.poolChanged` look at each of the person's Blocked requests
  again: a usage blocker naming a pool they no longer run on is cleared when the pool they run on now has room (the worker
  is resumed and its parked message goes, so it starts on the new pool with nobody messaging it), and is pointed at the new
  pool (its token and reset, so the ledger's reason follows) when that one is held too. The portal runs the same look once
  at each start (at its first usage reading) for switches made earlier, quietly: the blocker goes and the request is active
  again (`new` with no worker), but nothing is started or messaged (its people may have stopped those workers since). A
  parked message waits for the worker's next message from a person or an orchestrator (`SessionManager.keepParked`); a
  check-in or another gate's resume parks with it instead of starting the worker, and a check-in the block held is dropped,
  not handed back. The dispatcher gets one `[ledger]` line with the list. Tests:
  `orchestratorsPoolSwitch.test.ts`.
- **What the ledger shows.** The account each process started on (`SessionInfo.ranAs`) names the pool and whose work it is:
  `vault token vault-ben-1 …nQAA (ben's pool, for lothsahn's work by their pool setting, docs/vault.md)`; `ranFor` stays the
  person. `spend_report` attributes each turn to that account, and to the request and its person as before (`docs/spend.md`), so
  Ben's tokens show lothsahn's spend under their own account label, and lothsahn's requests stay lothsahn's.

**The order (w971, w1659, hybrid w9194).** Hybrid quota ranking (`rankPoolTokens`, `server/tokenPool.ts`; lothsahn,
2026-12-14) among the tokens the caps allow:
- **Weekly-only tokens** (`noSessionLimit`, w2709: weekly present, 5-hour absent, e.g. Claude Ultra): ordered among
  themselves strictly by **soonest weekly reset**.
- **5-hour tokens** (plans with a 5-hour window): ordered among themselves by the **weighted quota score** (`scoreOf`:
  `((100 - weekly %) / effectiveHours(hoursToWeeklyReset, resetOffsetHours)) * 24 * (100 - 5-hour %) / 100`, in %/day, with
  `MIN_HOURS_TO_RESET = 1` and default `resetOffsetHours = 24`).
  A token with its own `vault.pool.weeklyCapPercent` (w2785) scores `cap - weekly %` in place of `100 - weekly %` (w9203):
  the share its person keeps is not room the pool can plan with.
- **Mixed pools (both kinds present):** the highest-scoring 5-hour token competes against the **soonest-expiring weekly-only
  token** on the same `%/day` headroom-per-effective-hour scale, with a `3×` pacing weight (`FIVE_HOUR_MIXED_WEIGHT`) on the
  5-hour token so it consumes its 5-hour sessions steadily through the week instead of getting stranded at 5-hour caps near
  reset, while the weekly-only token keeps full `1.0×` 5-hour room (never the old made-up 50% of r36) and still wins when the
  5-hour token's session fills up or the weekly-only reset is imminent. Higher wins; remaining tokens follow by the same
  two-queue merge.
- **Every cap applies first**, as before: the 5-hour hold at 80% (only on a token with a 5-hour limit), one at a time from 95%
  weekly, retired at 99%, per-token `weeklyCapPercent`, used up at 100%, the dispatcher's reserve and its stop line, and the
  near-reset lift below. The order only ranks the tokens that pass (`pickPool` filters by `usable`, then ranks).
- **Ties** (equal score within `1e-9` or equal weekly reset): soonest weekly reset, then soonest 5-hour reset, fewer live
  runs, then the name. A token with no reading or no weekly reset time (unscored) goes after every scored token.
- The portal's pool listing (`Vault.pools`, w979) lists the tokens a worker may take first, each part in this order.
- The same order applies to workers, standing agents, a person's orchestrator and the ops worker; a session still keeps its token
  while it passes (sticky), but not one inside the dispatcher's reserve (below).
- **A resume picks its account by the same rule as a new job (w1375).** Ben, 2026-10-15: "Resuming a worker whose vault account is
  retired must move it to the person's usable account, not loop". On 2026-10-15 vault-ben-3 was retired (weekly 100%, until
  Mon 05:00Z) and workers 19939b45 (w1335), 14fac04c (w1360), 012acc44 (w1329) and a735f37c (w1332) stalled on it again at
  once after being resumed. Every resume (a limit or restart resume, the ledger cleanup's revival, a CI or blocker unblock, a
  dispatcher follow-up, `message_agent`, a `wake_me` check-in) is one `SessionManager.send`, which does one of two things:
  - **no live process:** the message starts a new one, and `machineRunEnv` → `Vault.forRun` → `pickPool` picks the account.
    The saved pick is only the sticky one, kept while it still passes (`ok`, or `one-at-a-time` with its slot free), so a
    retired or used-up account is skipped for the person's usable one (for Ben, vault-ben-2). Nothing usable: `PoolHeldError`,
    the message waits in the send queue (`on: 'pool'`, Blocked, up to 8 days) and goes when a token frees, as a new job's first
    prompt does. It never starts on the retired account, so it cannot hit its limit again and loop;
  - **a live idle process** keeps the token it started on, and that was the leak: the 13:15Z resumes of w1335 went to a process
    still on vault-ben-3 ("already on it"). `Agents.accountMove` now also returns a reason when its token (`SessionInfo.account`)
    is `retired` or `exhausted` (`agents.tokenUnusable`, wired in `server/index.ts` from `vault.pools`), so `moveFor` stops
    the idle process and the message starts the next one as above. Not mid-turn (the message reaches the running turn, which
    moves at its next message) and not with a background task running. A `held` (5-hour 80%) or `one-at-a-time` token still
    works, so a live process on one is left alone.
  The ledger cleanup decides whether to resume a worker a limit cut off from its person's pool too (`limitsClearFor` →
  `poolForRef`: some token of the pool is one a new worker would get), not from the meters of the one account that hit it. Without
  a pool for that person it reads that account's meters as before.

**When a token runs out (w1745).** lothsahn, 2026-10-22: "we do want to run that account out. Can we have it run the account
out and then have the dispatcher notice and change them once out?" A running agent keeps the token its process started on
while that token works: nothing moves it early, at any meter, so a token is used up before its reset. Each point *read* from the
code and covered by `server/tokenSwitch.test.ts`:
- **Out.** A token is out when Claude refuses it, or when the pool retires it (weekly at `vault.pool.retireWeeklyPercent`,
  or at the token's own `vault.pool.weeklyCapPercent`, w2785, above). A refusal is a session's `rate_limit_event` with status `rejected` (not `allowed_warning`, not an `overage` one), or a
  turn that ends on Claude's limit line ("You've hit your weekly limit · resets 3am", `LIMIT_END` in `server/ledgerRules.ts`),
  on any session, the dispatcher's included. It marks the token's refused window (the event's type, else the line's words, else
  the fuller meter) **used up** until that window's reset (the event's `resetsAt`, else the meter's, else an hour):
  `UsageTracker.markOut` in `server/usage.ts`, kept in `usage.json` as `outs` so a restart keeps it, and never lowered by a
  poll before the reset (a poll at 98% would otherwise put it back in the pool, and its agents back onto it; the meters also do not show every limit: a model's own weekly limit refuses a token whose weekly meter is low).
  **Ending a mark early is a person's (w8737).** A plan limit reset on the Claude account makes the token work again while the mark stays (2026-12-06: vault-lothsahn-1 refused at 21:57Z, reset at 22:08Z, polls at weekly 13%, pool still "used up" until 12-13). Two ways, both `UsageTracker.clearOuts` (the mark goes from memory and `usage.json`, one journal line each, `usage: … is no longer out (w8737): ...`, then a poll): the portal's **Refresh usage** button (POST `/api/usage/refresh`) clears **every** mark, and an owner's orchestrator has **`clear_token_mark`** (`account`: a token's label, vault name or last four characters, or `all`; without it, the marks are listed). A token Claude still refuses is marked again at its next refusal.
  **One re-check at the reset (w8737).** When a mark's reset time has passed, the portal asks that token one real request (`probeToken`, a one-token Haiku request; `UsageTracker.recheckOuts`), once per mark, never before the reset and never on the 15-minute usage poll: served, the mark has ended; refused, the token is marked again until the reset that refusal names (else the next weekly reset) and re-checked once then. A usage reading never clears a mark. The journal says
  `usage: vault-ben-1 …nQAA is out (w1745): ...`.
- **Every agent on it moves at its next turn** (w1375's path: `Agents.accountMove`, `tokenUnusable`): an idle worker's
  process stops before its next message and the message starts a new one, in the same conversation, sandbox and requests, on
  the pool's best token (`pickPool`). Never mid-turn (a message during a turn reaches that turn), never with a background task
  running. On a machine the agent runs in an agent host (`machine/agentHost.ts`) that keeps the environment it was launched
  with, so a message whose run has other credentials (`credsOf`: a hash of the Claude and GitHub tokens, kept in the host
  folder's `creds.sha`) never goes to a host whose agent has ended: the host is told to stop and a new host carries the message
  on the new token (`server/hostCreds.test.ts`). Before that fix, on 2026-10-22 17:23Z, worker 568cd4d4's message reached its
  closing host, which started the agent again on vault-ben-1 …nQAA, and the turn ended on the weekly limit at once. A host an
  older daemon started has no `creds.sha`; its credentials count as other, so it gets no message once its agent has ended
  either (9888f324 on Biscuit, 19:10Z the same day, sat in such a host, adopted across the daemon update, and went back onto
  vault-ben-1). A worker whose process must move is not compacted first: the automatic compaction (`AutoCompactor.check`,
  `moving` = `Agents.accountMoveWhy`) waits for the restart, since a `/compact` sent 2 s after the limit ran on the used-up token,
  failed at once and kept the turn open ahead of the resume (7d4cb2df and 9888f324). A person's **orchestrator** moves the same way (`orchestratorPoolMove` → `orchestratorOut`) when its token is used
  up and its pool has a token that is not, or when it is retired and its pool has one that is neither; it uses the pool up as
  before otherwise. A **standing agent** starts each run on a fresh process, so its next run picks a token with room. The
  **dispatcher** (w5921) moves the same way within the one pool its config names (`dispatcherMove` in `server/tokenSwitch.ts`):
  on `"pool:<login>"` or unpinned (the system payer's pool, by their pool setting) it is resumed on a token of that pool with
  room, and never on another pool's (lothsahn, 2026-11-26: "If it's out of quota it should pick another sub within that pool. It
  shouldn't use a different pool"); with none, it waits, and its log and alert say "every token of ben's pool ... is out, so it
  waits and never runs on another Claude pool; the first to reset is <token>, at <time>" (`dispatcherWait`). Pinned to one token
  (`"vault:<name>"`) it waits for that token's reset. Before it waits it goes on to its list's Gemini model (w11700, below). The ops worker starts a fresh process for every job.
- **A config change applies at once, between turns** (w5921, lothsahn: "Changing that config should take effect immediately.
  If it requires a restart the dispatcher should be restarted."). `Agents.applyAccountConfig` runs right after
  `set_app_config claudeAccounts.dispatcher`, at the end of `set_pool`, and every 30 s (`server/index.ts`): each live, idle
  orchestrator whose process runs on another token or pool than its config names now (the dispatcher: its pin, its pool, or its
  a person's orchestrator: their pool setting, w1717) is stopped, with a system line in its history and no message (no turn
  spent); its next message starts it on the right token, its conversation kept. One mid-turn, or with a background task,
  finishes on the token it started on (a turn is never killed) and moves at the first check after. A token that ran out is not
  a config move: the dispatcher leaves it at its next message or turn's end (w1745), once; a restart that lands on the same
  token again (the pool's pick keeps a sticky capped one when nothing else passes its caps) is not moved again for 30 min, so
  it never loops. A dispatcher moved into a pool with no room waits (its queued messages are kept as long as a worker's), and
  the operators' orchestrators get a `[token alert]` with the first reset; `set_app_config` says so in its answer too.
- **An agent the limit stopped is resumed at once** (`TokenSwitch.turnEnded`, 3 seconds after its turn ends): when the pool
  its work runs on can serve it (`limitsClearFor`, the rule the ledger cleanup uses: its person's pool, or the pool their
  setting names, w1717) it gets `[token switch] Your last turn stopped because vault-ben-1 …nQAA ran out ... Carry on where you
  stopped`, which waits in the send queue while its process restarts on the new token. A standing agent gets a new run with
  that text; a person's orchestrator the same message.
- **No token with room: held, as before.** A worker's open requests are **Blocked** on the out token's usage gate
  (`Orchestrators.tokenStopBlocked`, the w1109 gate; its people are told why), and the blocker watch resumes it when an
  account its person's work may use has room (`gateServes`, w11701, below), on that account. The row names the account, its
  owner and why ("Claude refuses vault-ben-1 …nQAA (ben's account) and no other account lothsahn's work may use has room"). The ledger cleanup no longer stalls a blocked request for its worker's
  cut-off (`cutOffStep`): its blocker resumes it. An orchestrator stays where it is (the pool banner says why); a standing run
  waits for its pool (w1126). A worker whose process could not move (a background task kept it) and is refused again within
  two hours is not resumed at once, nor held on a gate that would clear at once: it moves at its first message once nothing
  keeps the process. And it is not left there: every minute `TokenSwitch.tick` resumes a worker still idle on an out token
  whose last turn ended on the limit line, 10 minutes after that turn (`RETRY_STUCK_MS`), with no background task and a pool
  with room, at most 3 times per token (`MAX_STUCK_RETRIES`), each logged `... is still idle on vault-ben-1 …nQAA, which is
  out, 11 min after its turn stopped there; resumed again ... (1 of 3)`. A portal restart forgets who was resumed; this
  finds them from their sessions. Before it, worker 7d4cb2df (w1752) sat on vault-ben-1 from 18:31Z on 2026-10-22, waiting
  for a message nothing sent.
- **Only the person's own pool.** The new token comes from the pool `pickPool` reads for the work's person (their own, or the one
  their pool setting names, w1717), never another person's, the host's or any fallback. A lothsahn worker on his out token waits
  while Ben's pool has room, unless lothsahn's setting names Ben's pool.
- **Logged.** When the moved process reports its new account, the switch goes in the portal journal, in the log of every
  request the agent holds, and in `system_status`: `token switch (w1745): worker 8f2f4372 moved from vault-ben-1 …nQAA to
  vault-ben-2 …dAAA: vault-ben-1 …nQAA ran out ("You've hit your weekly limit ...")`. `system_status` also lists each token
  out now ("Token out (w1745): ... Still on it: ...") and the moves waiting for their next process, and the last 24 hours of
  switches (`data/token-switches.json` keeps the last 20). A token is only ever named by its vault name and last four characters.
- **Stuck on the limit: an alert (w5921).** lothsahn, 2026-11-26: "Why was it hung without a decision? Why did it stall?" From
  03:38Z that day the dispatcher's process stayed on vault-ben-2, which Claude refused (weekly, reset 08:00Z), while its config
  had moved to vault-ben-3; every turn ended at once on the limit line and nobody was told. Now the dispatcher, or a person's
  orchestrator, ending `LIMIT_STREAK` (2) turns in a row on Claude's usage limit on one token sends a `[token alert]` line to
  the operators' orchestrators (the owners and everyone with a Claude pool, never the stuck one itself), once per streak: the
  token (vault name and last four), when its window resets, and what FF Factory did about it (`TokenSwitch.alertStreak`;
  journal `token alert (w5921): ...`). While the dispatcher's last turn ended on the limit and the window has not reset,
  `system_status` says `Dispatcher rate-limited (w5921): The dispatcher is rate-limited on <token> until <time>`, an undecided
  request's live state gives that as its reason (Working, then Stalled past the 15-minute bound), and the w2217 re-offer waits
  until the dispatcher runs again instead of going to the same stuck process (`Orchestrators.undecidedBound`). Moving the
  dispatcher itself off the token is the next change (w5921, w5891).
**When Claude refuses a token (w8924).** On 2026-12-09 at 20:10Z worker 0ced0cfc (w8923) started on Ben's vault token ben-pw
(…EQAA) and its whole first turn was "Your organization has disabled Claude subscription access for Claude Code · Use an
Anthropic API key instead, or ask your admin to enable access", while system_status still showed the token `pool:ok priority`,
so every new job of Ben's would have gone to it and failed the same way. Such a refusal is not a limit and has no reset. Now
(`server/tokenSwitch.ts` `authEnded`, `server/usage.ts` `markRefused`; tests in `server/tokenSwitch.test.ts`, "w8924"):
- **What counts.** A turn whose whole result (short, at its start) is Claude refusing the credential itself
  (`authRefused` in `server/ledgerRules.ts`): an organization that disabled Claude subscription access, "Invalid API key", an
  OAuth token revoked or expired, an account or organization disabled, a subscription revoked or ended, the API's own 401
  `authentication_error` or 403 `permission_error`. Never a rate or usage limit (`LIMIT_END`, a 429, "rate limit"): those mark a
  window used up until its reset, as above. A report that quotes the line is not one.
- **The token is marked unusable, with the reason** (`UsageTracker.markRefused`, kept in `usage.json` as `refused`, so a
  restart keeps it). Its pool state is `exhausted` with `refused` set, so every role's pick skips it (workers, the
  orchestrators' use-it-up, the ops worker, the dispatcher) and every agent on it moves at its next turn, whatever its meters
  read. It has no reset: it stays until an owner clears it (`clear_token_mark`, which lists it, or the **Refresh usage**
  button), a re-check is answered (below), or the token is rotated (a new value is a new key) or removed. A token Claude still refuses is marked again at its
  next refusal.
- **The turn runs again on the next token of the pool.** The agent is resumed like one a limit stopped: its process stops on
  the refused token, and a `[token refused]` message asks it to do what the message before asked, on the pool's pick, in the
  same conversation, sandbox and requests. With no other token that can serve it, a worker's requests are held on the usage
  gate, as after a limit. The ops worker is not resumed (a fresh process per job).
- **Where it shows.** The pool label reads `pool:refused` with "refused by Claude since <time> (<the refusal>)" in the accounts
  list, `fffctl vault list` and system_status's pool lines, and system_status has a `Token refused (w8924): <name> …<last4>:
  Claude refuses it since ...` line with who is still on it. The vault page (in Portal settings (Settings at the end of the project tab bar) → Token vault) shows each Claude
  token's pool label and line under it, the refusal in red.
- **Asked again every 6 hours (w11685).** `UsageTracker.recheckRefusals` sends one one-token request per refused token, so a renewed
  plan serves again with nobody clearing the mark. An answer ends the mark, and so does a plan limit (a 429 that names the
  limit and its reset; the token is then out until that reset). A 401, a 403, a bare 429 or no connection keeps it. A project's cell leaves the hub's tokens to the hub, whose answer comes with the account state.
- **An ended plan counts, and a chat never stays on it (w11685).** On 2026-12-27 lothsahn's orchestrator in the Final Factory
  project ran on Ben's ended account from 11:44Z to 11:58Z, each turn ending on "Claude Code can't use your Claude
  subscription, usually because your plan has ended or a payment is past due" (`oauth_org_not_allowed`), wording
  `authRefused` did not know, so nothing was marked. It is known now. An orchestrator or the dispatcher on a refused account
  restarts before its next message even when no other account has room: no pick gives a refused one, and a dispatcher pinned
  to one (`claudeAccounts.dispatcher`) waits too. The messages wait, the refused turn's own message among them, and
  the chat names the account, its owner and Claude's words. No agent moves to an account outside its person's pool setting.
- **A setting that leaves no account waits; it never borrows (w11685).** An orchestrator whose person's setting offers no
  usable account keeps its messages, says so in the chat and runs them when one is usable. The dispatcher follows the
  setting of the person whose accounts pay for it, on Claude and Google, and a standing agent's re-run after a refusal is
  billed to the person who asked for that run.
- **Its owner is told once.** The token's owner's orchestrator (the vault entry's `owner`; only one that exists) gets one
  `[token refused]` message per mark, naming the token by vault name and last four only, what refused it and what clears it.

**Near a weekly reset (w1539; the w1659 offset retired by w2722).** lothsahn, 2026-10-21: "Instead of having it go first like that, can we just adjust the
weighting so it gets used sooner? Like subtract 12 or 18 hours from the time remaining so that it starts getting consumed
first?", then "Let's make the new setting 24 hours, not 12", with his earlier limit (2026-10-19): "We don't want it to always use the token about to expire first, though, as we
want to be able to handle a sudden 5 hour burst of activity--and if all the tokens are used up except one, we'll only have 1 5
hour session to pull from." Two rules (`server/tokenPool.ts`); the first is retired since w2722, the order now being the soonest reset outright:
- **The soft offset (retired by w2722; was the order, `effectiveHours`).** The score divides by the hours to the reset less
  `vault.pool.resetOffsetHours` (24), softly: `h - 24 x (1 - e^(-h/24))`, never below 1 h. Days from the reset that is the hours
  less 24; near it the weight grows smoothly (26 h counts as 10.1, 12 h as 2.6, 3 h as 1), so no token jumps the queue at an
  hour mark, and a token with little room left near its reset still waits behind one with much more. On 2026-10-21 ~06:00Z the
  score alone ranked vault-ben-3 (58% left, 119 h) over vault-ben-2 (12%, 26 h) and vault-ben-1 (22%, 45 h), 0.47 / 0.46 / 0.45
  %/h; with the offset the order was ben-2 (1.19), ben-1 (0.82), ben-3 (0.59). `vault.pool.resetOffsetHours` is still accepted in
  config.json so an old file loads, and does nothing.
- **The caps lifted (`judgePool`).** Inside the last `vault.pool.nearResetHours` (12) before a token's weekly reset its
  **one-at-a-time (95%) and retire (99%) caps are lifted**: room left at the reset is lost, so it may take parallel work up to
  100%. Only while at least `vault.pool.nearResetFloorTokens` (1) **other** token of the pool can take a new process on its own
  reading, so a burst always has more than one 5-hour window; a pool of one token never lifts its caps. The 5-hour hold, the
  dispatcher's reserve and stop line, and 100% still apply. The order is unchanged by it: the soonest weekly reset (w2722).
- The orchestrator's and the ops worker's rules are unchanged: they read the same states and the same order.

*What the offset rested on* (history, w1659, `scripts/pool-replay.py` on the journal's `usage:` lines from 2026-10-06 to 2026-10-21 06:00Z, 4,171
readings; the portal keeps no other meter history). Measured: the room left at the pooled tokens' weekly resets was 0-3% (ben-1
1%, ben-2 0%, ben-3 0%, lothsahn-1 2% and 3%). Replayed (an estimate; Ben's three tokens 2026-10-12..21, 30 shuffled quiet and busy
weeks of the measured days, at 0.7 / 0.85 / 1.0 of the measured demand; a 5-hour point is 6.5 weekly points, fitted):

| Scheme | room lost per reset | room left 24 h before a reset | hours with <= 1 token ready | worst-case burst share |
|---|---|---|---|---|
| the score alone (w971) | 20.61 / 8.71 / 2.65 | 40.1 / 23.5 / 10.2 | 3.5 / 64 / 283 | 0.56 / 0.28 / 0.08 |
| w1539: 12 h "goes first" + caps lifted | 20.57 / 8.45 / 2.19 | 41.0 / 24.6 / 11.0 | 1.2 / 51 / 252 | 0.58 / 0.29 / 0.09 |
| subtract 12 h (floor 1 h), caps lifted | 20.36 / 8.29 / 2.11 | 40.4 / 23.0 / 9.8 | 2.5 / 54 / 267 | 0.51 / 0.23 / 0.06 |
| subtract 18 h (floor 1 h), caps lifted | 20.29 / 8.24 / 2.09 | 39.6 / 21.7 / 8.8 | 2.8 / 54 / 267 | 0.44 / 0.19 / 0.05 |
| soft 12 h, caps lifted | 20.40 / 8.28 / 2.11 | 40.3 / 23.1 / 9.9 | 2.2 / 53 / 261 | 0.52 / 0.25 / 0.07 |
| soft 18 h, caps lifted | 20.33 / 8.26 / 2.11 | 40.0 / 22.5 / 9.4 | 2.5 / 54 / 264 | 0.49 / 0.23 / 0.05 |
| **soft 24 h, caps lifted (the default, lothsahn's pick)** | **20.31 / 8.25 / 2.09** | **39.7 / 22.0 / 9.0** | **2.5 / 54 / 266** | **0.47 / 0.21 / 0.05** |
| soft 12 h, caps not lifted | 20.40 / 8.49 / 2.49 | 40.1 / 22.6 / 9.4 | 4.0 / 64 / 284 | 0.49 / 0.24 / 0.06 |

- The soft 24 h offset uses the room before a reset sooner than w1539 (1.3-2.6 points less left a day out) and loses a little
  less at the resets (0.10-0.26 points); it costs some burst readiness against w1539 (1-14 more hours with one token ready in
  about five weeks, a worst-case share 0.04-0.11 lower). Soft 12 h sits between them (0.7-1.5 points sooner, 1-9 more hours,
  0.02-0.06 lower). Against the score alone the 24 h offset has fewer hours with one token ready, with a worst-case share
  0.03-0.09 lower. The hard offsets (lothsahn's "subtract 12 or 18 hours" with a 1 h floor) put every token inside the last
  13 or 19 h at the front, the switch he asked to drop, and lost more worst-case burst for no less room lost.
- **The caps lifted still help**: without them the offsets left 11-23 more hours with one token ready at 0.85 and 1.0 of the
  demand, and lost up to 0.4 points more per reset. A 24 h lift window brought the hours with one token ready under w1539's in
  the replay (46 / 249), but the replay does not model processes cut off at 100% mid-run, so it stays 12 h.
- **A burst guard on the weight** (no offset while no other token had 12, 20 or 30% of weekly room) did not help: within an
  hour of the same hours with one token ready, and a lower worst-case share, since dropping the weight sends that work to the
  other tokens just when they are low. The floor stays on the caps.
- The replay assumes every token is the same plan and one process burns at most 2% weekly an hour; the ranking held at 1 and 4.

The meters are the ones `UsageTracker` polls (section 4a).

**A limit for one project** on an account, while the others go on using it, is set by the account's owner: section 18 (w11810).

**The limits** (one system-wide set, config `vault.pool.*`, percent 0 to 100 unless the table says otherwise, defaults below; **anyone** may change them
with `set_app_config`, not only an owner; the one-at-a-time limit may not be above the retire limit; each change is
logged in the portal journal with who made it; they apply at the next process start, no restart):

| Key | Default | A token at or past it |
|---|---|---|
| `vault.pool.sessionHoldPercent` | 80 | its **5-hour** meter: no new process on it until that window resets |
| `vault.pool.onePerWeeklyPercent` | 95 | its **weekly** meter: **one** live process at a time |
| `vault.pool.retireWeeklyPercent` | 99 | its weekly meter: **retired**, handed to nobody until the weekly window resets |
| `vault.pool.nearResetHours` | 12 | (hours, 0 to 168; 0 turns it off) inside these last hours before its **weekly reset**: its one-at-a-time and retire caps are lifted ("Near a weekly reset" above, w1539) |
| `vault.pool.nearResetFloorTokens` | 1 | (whole tokens, 0 to 10) the near-reset rule applies only while at least this many **other** tokens of the pool can take a new process |
| `vault.pool.resetOffsetHours` | (retired) | retired with the score by w2722: still accepted in config.json, does nothing, and `set_app_config` no longer takes it |
| `vault.pool.weeklyCapPercent` | none | (a map of vault entry name to percent, e.g. `{"vault-ben-3": 90}`) that token's **own** weekly cap (w2785, Ben: "stopping using ryding.ben@gmail.com account at 90% so I have 10% for personal use"): at or above it the token is **retired** for all work, kept for its person: the near-reset rule never lifts it, and neither the orchestrator's use-it-up nor the ops worker takes it; its agents move at their next turn as off any retired token (w1375, w1745); it comes back once its weekly window resets below the cap. `set_app_config` merges what it is given into the map (`"vault-ben-3=90"`, or `{"vault-ben-3": 90}`); a name set to `null` (or `"vault-ben-3=off"`) drops that cap, `null` drops them all. Only the token's owner or the admin sets, changes or drops its cap (w11815, section 17). The token's line in system_status reads `weekly 91% (cap 90%): retired until Mon 05:00Z`; a cap naming no Claude token gets a WARNING line. The dispatcher's pinned token stays the dispatcher's (`claudeAccounts.dispatcher`): a cap keeps workers and other agents off it, not the dispatcher. Set on the **main portal**, it holds in every project the account is lent to (section 17, w11814); set in a project, only there, and the lower of the two holds |
| `vault.pool.dispatcherStopPercent` | 95 | the **dispatcher's pinned token** only, either meter: its workers are asked to save and stop, and no new worker starts on it until that window resets ("The stop line" below, w1109) |
| (at 100) | | either meter: **used up**, handed to nobody until it resets (a rejection by the API counts as 100) |

A token with no numbers yet counts as 50% on both meters, so it passes every rule and ranks last (no weekly reset time); its
line says both are unknown. A token whose reading has a weekly window and no 5-hour one is on a plan with **no 5-hour limit**
(Ultra since 2026-10-30, w2709): it counts as 0% on that meter, so the 5-hour hold and buffer never apply, and its line shows the
weekly figure only (`noSessionLimit`, `shared/types.ts`). "Live" counts the
sessions whose process started on the token, not the asking session itself, and a pick made in the last 20 seconds before
its process shows (two starts cannot both take the last slot).

**Sticky per session.** A session keeps its token only while the token still passes these checks; otherwise it moves to
the next. The choice is made at each process start, never mid-process.

**When the pool has no token that may serve the run** (every one held, one-at-a-time with a process running, retired or
used up):

| Role | What happens |
|---|---|
| A worker, a standing agent | **Held** with the reason ("lothsahn's Claude token pool is held: every token is at a limit (a: 5-hour 90% (>= 80): held until Fri 14:00Z; b: …): the first frees up Fri 14:00Z"): a worker's first prompt queues and is tried again, a standing agent's run ends "Could not start: <reason>" and the next scheduled run tries again; no fallback to another credential (none exists since w1078) or anyone else's pool |
| The **ops worker** (w1112) | **Never held by the caps** (lothsahn, 2026-10-12: "The ops worker should not hold based on tokens, just like the dispatcher"): like the orchestrator below, it runs on the person's token with the most room while any is only past its caps, one at a time not binding it, but it takes the dispatcher's reserved token **last**, after every other token not used up. Once every token is used up (100%: Claude refuses them) it does not start: "<person>'s Claude token pool is used up, so the orchestration worker cannot start until a token resets (...)" with the reset (`poolRunEnv`). Its job is short and rare (a deploy, a restart, a machine update) and a person asked for it in their own words, so a cap that keeps workers from eating the person's own use has nothing to keep here |
| A person's own **orchestrator** | **Uses the pool up**: while some token is only past its caps (held, one-at-a-time, retired) but not used up, it runs on the one with the most room (the soonest reset on a tie), and the one-at-a-time rule does not bind it. A token inside the dispatcher's reserve (next section) is used before any of those, and only when no other token passes its caps. Once every token is used up it **stops** with the reason and the next reset on the dashboard; there is no override and no fallback |
| A token **inside the dispatcher's reserve**, when no other token of the person has room (w971) | A worker or a standing agent is **held** like at any limit (the reason names the buffer and when it lifts); the person's orchestrator runs on it, as it did before; the ops worker runs on the person's other tokens past their caps first and on it only when it is the last one not used up (w1112) |
| The **dispatcher** | The token `claudeAccounts.dispatcher` pins (w996, "The dispatcher on a vault token" below) and is never held; unpinned, the system payer's pool setting: their own tokens, the one it pins, or the person's it names, never a shared or lent Claude token unless the payer has no enabled one of their own (w1078, w11700). Under the payer's `own-first`, their own Google account comes before a shared or lent one, and every own account before those (w11823). A pinned token the vault cannot give stops it with the reason |

**What a token at the one-at-a-time limit is (w747, relabelled w979).** A token at 95% weekly is not over its cap: it still
works, one process at a time, until 99%. Under each pooled token the portal's accounts list, `system_status` ("Claude token
pool, <person>") and `fffctl vault list` show one label and the token's own meters, nothing calculated (lothsahn, 2026-10-11:
"just say pool:ok (if it's not in one-at a time mode), pool:one-at-a-time (if it is in one at a time mode, even if nothing is
using it), and the pool slot that is currently the one that will get picked for each pool should be marked "priority" on the same
line ... Remove all the other calculations entirely"):
- `pool:ok`: below the one-at-a-time limit (95%), or inside the last 12 h before its weekly reset with its caps lifted (w1539).
- `pool:one-at-a-time`: from the one-at-a-time limit up to the retire limit, **whether its one slot is free or taken** (before
  w979 a free slot read `ok`). A new job still starts on it when the slot is free, and waits when it is taken; the queue's "held"
  reason says which ("... one job at a time; its slot is taken (1 running)").
- `pool:held`, `pool:retired`, `pool:exhausted`, `pool:reserved`: the rarer states, in the same form, with their reason
  after it as before (held until, retired until, used up until, the dispatcher's buffer).
- ` priority` after the label on the one token per pool that the picker would hand a new worker now (`pickPool` without a sticky
  session: the soonest weekly reset among the tokens a worker may use, w2722). At most one per pool; none when nothing may serve a worker.
  Example: `vault-ben-1 …nQAA pool:ok priority`.
- Kept: the 5-hour and weekly percent with their resets, the agents running on it. Gone: the %/day score, the 5-hour-room factor,
  "N% weekly left over N days", "N% left before it stops", and the slot-free/taken sentence on the line.
Tokens are listed in the picker's order. "At a limit" and "wait until the reset" are said only when every token is held or
retired; "used up" only when every token is at 100% or rejected.

**The banner at the top of the dashboard (w747).** A pool warning is shown only to the person whose pool it is (the server
sends each connected page only its own: `warningsForUser`, `hostForUser`); the owners still see every pool in
`system_status` and on the accounts page. It appears only when **no** token of that person can take new work: every one held
or retired ("Every one of your Claude tokens is at a limit (...). New work waits until the first one frees up (Fri 14:00Z).")
or every one used up ("All your Claude tokens are used up (...) ... and the orchestrator is stopped; there is no override.").
A token that is merely busy with its one job (`slot-taken`) shows no banner: the next job starts when the running one
finishes, which the queue's "held" reason says. The banner about the dispatcher's reserve (`reserve:…`) is for **the
person whose pool holds the dispatcher's token** (its vault entry's owner), and for each owner when the entry has none; never
for everyone (w1108, lothsahn: "Please only show the dispatcher message to the operator whose pool that token is in.";
`reserveWarnings`, `server/secrets.ts`). Its text and the system_status line are unchanged.

**No token, no run (w1078).** A person with **no** Claude token in the vault, or none that the key opens, has no account to
run on, and nothing stands in for it: the host token, the token file, the stored login, a machine's login and a per-person
`userClaudeEnv` token are all gone (lothsahn, 2026-10-12: "get rid of the fallback mode, everything runs off the vault").
The session does not start and says why in the start error and in `system_status`'s vault warnings: "<person> has no Claude
token in the vault, so <the run> cannot start: add one with `sudo fffctl vault add-claude <person>`", with how an owner shares an account (`noTokenWhy`,
`server/secrets.ts`), or "<person>'s Claude token pool cannot serve <the run>: <the entry problems>" when they have tokens
and none opens. A pool that is only held or used up waits as above. Work nobody asked for runs on the pool of
`vault.unattributed`'s person (section 10); with none named it does not start.

**The dispatcher's reserve (enforced since w971).** The vault token the dispatcher is pinned to (`claudeAccounts.dispatcher`
"vault:<entry name>", resolved from config at each look), or on `"pool:<login>"` the token of that pool it runs on now (w5891),
keeps a buffer for it (before w1078 the token file, the host token and
the host login had one too; they are gone). Unpinned, the dispatcher runs on the system payer's pool and has no reserve:
that pool's own limits hold it like anyone's. The buffer is: **5% of the weekly window for each day left until that window resets** (35% with seven days to go, 5%
with one, 0 at the reset; `vault.pool.reservePerDayPercent`) and **20% of the 5-hour window**
(`vault.pool.reserveSessionPercent`). The reserve is the dispatcher's: it may always run into it, up to 100%, and
nothing checks it before the dispatcher starts.

Until w971 nothing was refused by it, and vault-ben-2 (the token file's token, also in Ben's pool) sat at 97% weekly with
both orchestrators, the ops worker and two workers on it, while vault-ben-1 had 73% left. Now **the dispatcher's pinned vault
token** (matched by the token's fingerprint, `reservedCredentials` in
`server/secrets.ts` against the entry's `fingerprint`; `reservedFor` in `server/index.ts`), **while either meter is inside
its buffer, is handed to no new run while another token of that person's pool has room** (state `reserved`: no worker, no
standing agent, no ops worker, no orchestrator). "Has room" means passes every cap in section 4 (not held, not at its one slot,
not retired, not used up). When none does:
- a person's own **orchestrator** takes the reserved token as before (it uses the pool up; docs above), so nothing new
  locks it out;
- the **ops worker** (w1112) runs on the person's other tokens past their caps first, and on the reserved token only when every other one is used up: it may eat into the buffer, like the dispatcher, but last. *Why last and not never* (a judgment): a pool of one token, lothsahn's on 2026-10-12, is the dispatcher's own token, and "never" would hold the deploy lothsahn asked for whenever that token is inside its buffer, which is what w1112 removes; a deploy or a machine update is a few dollars of use, against the hours a worker can run;
- a **worker and a standing agent wait** (held), like at any other limit. *Why workers wait* (a judgment, with
  the sources I have): the reserve exists so the dispatcher, which starts every worker, never runs dry (the section above and
  w739); a worker that eats the last of it can stop the dispatcher for everyone, while a waiting worker costs a delay. The
  same reasoning already holds workers at 95% and 99% so the person's own orchestrator keeps the pool's last part (this
  section, "when the pool has no token that may serve the run"). The wait is bounded and visible: the held reason and
  `system_status` name when the buffer lifts, which is when the week's buffer (5% a day) has shrunk below what is left, at
  the latest at the weekly reset, or the 5-hour reset for the 5-hour buffer. Not measured on live traffic.
- A token with no reading yet counts as inside its reserve (`noReading`), so it is the last choice until its first reading.

Running processes are never touched. The pick is made at each process start, resumes included, so a worker or orchestrator already
on the reserved token moves to another token at its next start or resume. `system_status` shows each reserve ("the
dispatcher's vault token vault-ben-2 …dAAA: weekly 41%, reserve 25% (5 days to reset); 5-hour 12%, reserve 20%") and, while a meter is inside
the buffer with other runs on the credential, the dashboard shows a warning. Both the status line and the warning name only
the limit or limits that put the token inside the buffer, each with its figure, its buffer and its reset ("5-hour 93%
(buffer 20%), resets in 10 min"; both, when both are inside; `reserveReason` in `server/tokenPool.ts`): the week is never given
as the reason while it is outside its buffer (w828). One token is one account: two tokens of one Claude account are not matched,
so such a token would have its own meters and its own reserve.

**The stop line (w1109).** lothsahn, 2026-10-12: "at 95%+ session or weekly usage the dispatcher asks all workers using the
dispatcher key to stop, save their work and push". When either meter of the dispatcher's pinned token reaches
`vault.pool.dispatcherStopPercent` (95; anyone may change it with `set_app_config`, like the other limits), the portal
(`DispatcherStop`, `server/dispatcherStop.ts`, every 30 seconds from `server/index.ts`) does this, each point *read* from the code
and covered by `server/dispatcherStop.test.ts`:
- **Who is asked.** Every worker (`kind` worker) whose process runs on that token (`SessionInfo.account`) and is mid-turn
  (running, starting, or waiting for a permission). Not the dispatcher, not the orchestrators (they use the pool up, above), not
  the ops worker (the harness takes no message to it but its own orchestrators', w597, and w1112 runs it past the caps), not
  standing agents (one short scheduled run each), not other tokens' workers. An idle worker is not asked: it has nothing running,
  and its next message restarts its process on another token first (below).
- **Once per crossing.** A crossing starts when a meter reaches the line and ends when both are below it again (the window's reset)
  or the dispatcher is pinned to another token. Each worker is asked once in it, however many readings follow; a worker that
  starts a turn on the token later in the same crossing (one with a background task keeps its process) is asked once too. The
  crossing and who was asked are kept in `data/dispatcher-stop.json`, so a portal restart does not ask them again.
- **The message** (`[token stop] ...`, `stopMessage`) goes the normal way (`SessionManager.send`, from the harness), so a worker
  mid-turn reads it at its next step: do not start anything long; commit the work in progress on its own branch and push it, and if
  the push is refused (a guard, a hook, a protected branch) keep the commit local and say so, never discard or stash; end the turn
  with a report and a `wNNN: still open: stopped at the dispatcher token's stop line; resumes on a token with room` line; set no
  wake_me.
- **Interrupted after 15 minutes** (`INTERRUPT_AFTER_MS`) if it is still mid-turn. *Why 15* (a judgment, not measured): a worker
  reads a message sent mid-turn only after the tool call it is in, and a foreground shell command may run 10 minutes (Claude
  Code's Bash timeout, 600000 ms at most); committing, the repos' prepush checks, pushing and the report take a few minutes more;
  the restart drain gives the same wrap-up 10 minutes (`drainMinutes`, `server/restart.ts`). An interrupt loses nothing: the work
  stays in the worker's sandbox, committed or not, and the sandbox stays its own. At 95% the token has 5% left, so the wait costs
  at most a few points of the dispatcher's margin.
- **Then its requests are Blocked** on that token's limit (`Orchestrators.tokenStopBlocked`): a `usage` gate naming the token
  ("vault-lothsahn-1 …EAAA's usage limit"), set as the worker's own, once its turn has ended (asked and finished, or
  interrupted). Blocked, not Queued: a usage limit is a thing, not capacity (docs/orchestrators.md, "Waiting, Queued, Blocked";
  w1089 keeps Queued for a free place only). The gate clears when an account the waiting request's person may use can serve a
  worker again (`gateServes` in `server/usageGate.ts`: some token of their pool is the one `pickPool` would hand a new worker),
  which is at once when another of those tokens has room, else at the reset that frees one. The blocker watch then resumes that worker
  (`resumeGatedWorker`), and since its idle process still runs on the stopped token, `Agents.accountMove` stops it first and the
  message starts a new process in the same conversation on a token with room. A usage gate naming any vault token clears this
  way (the pool's answer), also one rotated, disabled or removed since when the person is known (w11701); a usage gate naming another account (an email) still clears when its meters are under 90%.
- **Whose pool a usage gate asks (w11701).** The waiting request's person's, as their pool setting picks it (`personPool`: their
  own, with the shared accounts it offers, or the pool or account they chose), never the named token's owner's. Until w11701 it
  asked the owner's: ann's worker, stopped on bo's shared account when Claude refused it or it was used up, waited for BO's
  accounts while ann's own had room, and was started with none to run on when only bo's own-work-only account was free. The
  gate's end (`until`) is the first reset among the same accounts. The person is the request's (`personForWork`: for work nobody
  asked for by name, the person `vault.unattributed` bills), or the one the worker its end resumes runs for when that worker
  holds two people's requests (`Orchestrators.gateWho`). An account not granted to workers, or not to that worker's computer,
  is no room: the start would only be held again. Someone whose setting offers no
  account waits, unless another provider has room for them. A gate with no known person asks the owner's pool, as before.
- **A start no account may serve names the held account from fields, not from the error's text** (w11709). `PoolHeldError.hold`
  (`PoolHold` in `server/vault.ts`) carries the person the start was for and the held account's label, owner, reason and
  reset; `forRun` fills it from the pick (`heldReason` in `server/tokenPool.ts`): the account that frees first, one Claude
  refuses only when there is no other. `Agents.poolBlock` blocks the worker's requests on that account: "vault-ben-1 …nQAA
  (ben's account) is held and no other account lothsahn's work may use has room: weekly 100% ...". Until w11709 it looked
  for the person's own pool in the error's words, so a person with only other people's shared accounts, or whose setting is
  `own-first` or one pinned account, could stay Queued with no row. A setting that leaves no account at all (a pinned
  account no longer in the vault, or not granted to that computer) has none to name: that message stays Queued with the reason, as does a pair run's.
  An account not granted to the worker's computer, or that does not open with this vault key, is no room for the gate
  (`claudePoolFor` with `on`): the start would be held again.
- **The move to another provider counts the same accounts as the start** (w11711). `Agents.claudePool` asks `claudePoolFor`
  with `on` for a worker, so an account not granted to workers or to its computer, or that does not open with this vault key,
  is no room there either. Until then one that did not open still counted (the grants were read since w11696): the gate
  cleared because another provider had room, the worker came back on Claude, was held, and its request went between Blocked and Working about once a minute. A new worker its start put on another provider
  is not put back on a full one before its first turn, unless its own is out too.
- **No new job on the token from the same reading.** A meter at the stop line counts as **inside the dispatcher's reserve**
  (`reserveOf`: `stopWeekly`, `stopSession`), so the token is `pool:reserved`: no worker or standing agent is handed it (they
  move to another token of the person's, or are held when none has room), and the person's own orchestrator still takes it when
  nothing else has room, as with the reserve (the ops worker follows its own rule, w1112). The reason names the line ("weekly 96% (stop line 95%), resets in
  12 h"), and it lifts at that window's reset. *What this changes in the caps:* the 5-hour meter was already covered (80% holds the
  token for every worker); the weekly meter was covered by the reserve buffer except on the last day before the weekly reset, when
  the buffer (5% a day) falls under 5% and 95-99% weekly was the `one-at-a-time` band with its slot free (the dispatcher takes no
  slot), so a worker could still start there. The stop line closes that gap. Without a pinned token there is no stop line: the
  dispatcher is then on its payer's pool, whose own caps hold it like anyone's.
- `system_status` shows a crossing in progress ("Dispatcher token stop (w1109): ... N worker(s) asked to save and stop, still
  working: ..."), and the server log has a `token stop:` line for each ask, interrupt and block.

**The dispatcher on a vault token (w996).** `claudeAccounts.dispatcher` takes `"vault:<entry name>"`, e.g.
`"vault:vault-lothsahn-1"` (lothsahn, 2026-10-11: "Please make Lothsahn's token the dispatcher token"). It is one named token,
not "a person's pool": the dispatcher has no person, picking from a pool by its order would put it on whichever token comes first
that day rather than the token asked for, and the reserve needs one credential to sit on. An owner's setting
(`OWNER_ONLY_KEYS`, `server/appConfig.ts`); `set_app_config` refuses a name that is not an enabled Claude entry the key opens, and the
config check refuses the value for the orchestrator. What it changes, each point *read* from the code:
- **The process.** The dispatcher starts with that token alone (`pinnedDispatcherEnv`, from `orchestratorEnv` in
  `server/agents.ts`), at each process start; since w5921 a change restarts it between turns (`applyAccountConfig`, above). The entry
  needs no role or machine grant, and does not have to be the dispatcher's person's: the setting is the consent.
- **Unpinned (w1078).** With no pin (`claudeAccounts.dispatcher` unset, or `"vault"`, which `set_app_config` stores as no key),
  the dispatcher runs on the system payer's pool (`poolRunEnv` with `identity.systemPayer()`).
  Before w1078 it stayed on the token file or the host token.
- **One rule for the accounts it may use, and Gemini before it waits (w11700).** `Agents.dispatcherAccount` says which Claude
  tokens those are: the config's pin or pool; else, by the system payer's pool setting, the token it pins, the tokens owned
  by the person it names, or the payer's own (portal pool and own-first). A token somebody shares or lends is never one of
  them, except for a payer with no enabled Claude token of their own (a portal on lent ones): then what is shared with them is. A pin
  to a token no longer shared with the payer gives it none. Its model list, its start (`orchestratorEnv`) and its move and wait (`dispatcherMove`, `dispatcherWait`) all read it.
  *Why:* on 2026-12-27 a portal's own Claude tokens were all refused while a lent one had room; the list and the start
  counted the lent one, the move check stopped the dispatcher for it, and its Gemini fallback was never tried. With no room
  under the rule the list goes on to its Gemini entry (a list with none: w9590's fallback), and it returns to Claude at the
  next 30-second pass after a token has room. When Gemini cannot run either, the waiting line and alert end with "no
  fallback was used: gemini-4-neon: <why>". A payer pinned to a Claude account has no Google account by that pin, so there the
  fallback needs `orchestrator.agySignIn` or a `claudeAccounts.dispatcher` value.
- **The reserve moves with it** (`reservedCredentials` in `server/secrets.ts`). The 5%-a-day weekly and 20% 5-hour buffer
  (the numbers above, `vault.pool.reservePerDayPercent` / `reserveSessionPercent`) is kept on that token from the next look,
  matched by its fingerprint. So the rule holds on the pinned token: no new worker, standing agent, ops worker or orchestrator while the
  person's other tokens have room; when none does, the orchestrator takes it, the ops worker takes it once the person's other tokens
  are used up (w1112), and workers **wait**. *Consequence worth knowing:*
  on a pool of **one** token, the person's workers wait whenever that token is inside the buffer (e.g. weekly above 75% with five
  days to the reset, above 95% with one). With two or more
  tokens workers move to the others. The dispatcher itself is never held: it may run into the buffer up to 100%.
- **The dispatcher takes no pool slot** (`liveOnAccount`): its own live process is not counted toward the one-at-a-time slot
  (95% to 99% weekly) of the token it is on, and not toward the "N running" the held reasons give. *Why* (a design call,
  not measured): the reserve is already the rule that protects the dispatcher on that token; counting its always-on
  process as well would hold the token's one slot for the whole last part of the week, so the person's workers could never
  use it there, which is more than the reserve asks. The two rules only differ in the last day before the weekly reset, when the
  buffer has shrunk below 5% and 95% or more is the one-at-a-time zone and no longer inside the buffer. The dispatcher is
  still named under the token in `system_status` ("N running: …"). Workers and the person's orchestrator count as before.
- **On one person's pool (w5891).** `claudeAccounts.dispatcher` also takes `"pool:<login>"`, e.g. `"pool:ben"` (lothsahn,
  w5921: "Ben's pool not a particular token"). The dispatcher starts on any token of that person's **own** pool with room
  (`poolRunEnv` with `ownPool`), whatever their pool setting names, and never on another person's credential. `set_app_config`
  stores the login's own spelling and refuses an unknown login or one with no enabled Claude token (`fffctl conf set`, which
  runs apart from the portal, checks only the shape). *Decisions* (lothsahn left them to the worker; reasons, not measured):
  **the reserve** is kept on the token it runs on now (`reservedCredentials` with `VaultContext.dispatcherOn`), so it moves with
  the dispatcher and the person's workers prefer the pool's other tokens, as with a pin; reserving the whole pool would hold every
  worker of that person whenever any token neared its buffer. **`dispatcherStopPercent`** (`dispatcherToken` in
  `server/index.ts`) reads the token it is on only once no other token of that pool has room (`dispatcherRoomIn`: not used
  up, retired, capped or held, not marked out, below the stop line): before then the dispatcher at its stop line moves to that
  token at its next message or turn's end (`dispatcherMove` with `atStop`), so stopping the person's workers would protect
  nothing. The stop fires only when no token of the pool has room. One rule serves both, so a token at the line always either
  moves or stops (review of #1312: a capped token counted as room for the stop and not for the move, so neither happened).
- **If the vault cannot give the token** (entry removed or disabled, key missing or wrong) the dispatcher does not start
  (w1078; before, it ran on the token file or the host token): `pinnedDispatcherEnv` throws `PoolHeldError` with "the dispatcher
  is pinned to vault token <name> (claudeAccounts.dispatcher), but the vault has no usable Claude entry of that name, so it
  does not start: fix the entry (`fffctl vault list`), or pin another", which the log, the start error and `system_status`'s
  vault warning show. `set_app_config claudeAccounts.dispatcher "vault:<other name>"` pins another, `"pool:<login>"` puts it
  on that person's pool, and `"vault"` (or `null`) puts it on the payer's pool, each applied at once between turns (w5921).
  Only those forms are accepted: `"token"`, `"login"` and `"tokenfile"` are retired.

**Which account runs what (w1078).** Every Claude process is on a vault token and no other credential: it starts with that
token as `CLAUDE_CODE_OAUTH_TOKEN` alone, every other Claude credential removed first (for a machine's run the daemon drops its
own with `LaunchSpec.login`, so an `ANTHROPIC_API_KEY` in its environment cannot outrank the token). A person's orchestrator
and the ops worker run that way in the portal (`poolRunEnv`); workers and standing agents on every machine run that way
(`machineRunEnv`), on the pool of the person their work is for (section 10). The old switches (`userClaudeEnv`,
`machines.claudeFromVault`, `machines.useHostClaudeEnv`, `claudeAccounts.orchestrator`) are retired and ignored if a config
still sets them; the portal's start takes them out of config.json ([accounts.md](accounts.md)).

### 4a. Where the numbers come from, and how stale they are

- **The usage endpoint** (`/api/oauth/usage`) needs the `user:profile` scope. A token from `claude setup-token` has only
  `user:inference` and answers **403** *(sourced: community reports of the same 403, e.g. claude-code issues 22450,
  24200; measured on the dispatcher's token file by lothsahn, 2026-10-09)*. Re-issuing cannot add the scope: it is fixed
  in the CLI's authorization URL, and an interactive `/login` token that has it rotates its refresh token, so it does not
  suit unattended use.
- **The rate-limit headers** of any `/v1/messages` reply (`anthropic-ratelimit-unified-5h-*`, `-7d-*`: utilization as a
  fraction, reset as epoch seconds) carry the same two windows and need only `user:inference`. FFBox reads usage this
  way for its setup-tokens (*sourced:* `scripts/claude_keys.py` in Final-Factory/ffbox, commit 57c35a5b4b, which says
  the 403 was "measured 2026-09-04" and the headers answer; it takes them from a one-token Haiku call and from a 429
  reply too). `fetchTokenLimits` does the same here. It already ran when the endpoint answered 429; it now also runs on
  **403**, and the endpoint is not asked again for that token for six hours. It costs one Haiku request with one output
  token. Not measured here with an inference-only token: the first poll after the deploy logs `via the API's rate-limit
  headers` for it.
- **The SDK's `rate_limit_event`** (from the same headers on a running session's own requests) raises a token's meter
  between polls and never lowers it (a guess at its frequency and scale; it is a floor, the next poll replaces it).
- **How stale:** the regular poll is every `usagePollMinutes` (15). A token near a limit (5-hour at 60% or more, weekly
  at 90% or more, or with no numbers) is also polled alone every **2 minutes**. How far a token can overshoot a limit in
  an interval depends on the work on it and was **not measured** (no poll history existed to measure from): every poll
  logs the percentages (`usage: … Weekly 41%, Session 33%`), so a week of the journal gives the largest rise per interval.
  Between polls a pick can be a few percent stale; the caps leave 20% of the 5-hour window and 1% of the week for it.
- **A reading outlives a restart and a failed poll (w1041).** `data/usage.json` already held each credential's last reading
  and loaded it at startup, but a failed poll replaced a token's reading with "unknown" (no numbers), and an unknown reading
  counts 50% on both windows, and "no reading" counts as inside the dispatcher's reserve (`reserveOf`). On 2026-10-11 at
  20:30Z (14:30 local) the deploy restarted the portal; the first poll of vault-lothsahn-1 got **429 (Retry-After 60 min)** from
  the endpoint and "fetch failed" from the headers call, the saved 8% / 28% was overwritten with unknown, and the pool showed
  `reserved` until the 14:32 poll read the headers (*measured, portal journal 2026-10-11 14:29 to 14:33 local*). Now:
  - a failed poll keeps that token's own last reading with the failure (`UsageEntry.usage.error`); only a 401 (token rejected)
    drops it, because old numbers would hide that the token cannot run;
  - every reading the scheduler and `system_status` use goes through `effectiveUsage` (`server/usage.ts`, via
    `UsageTracker.usageOf`): a window whose reset time has passed counts as **0%** (the weekly one rolls forward by whole weeks),
    and a reading this process has not read itself, or whose last poll failed, is labelled `[persisted reading: read 12 min
    ago; ...]` in the pool lines, the reserve lines and the accounts list;
  - **staleness bound: 6 hours** (`STALE_READING_MS`). Older than that, a window not yet reset counts as at least 50% (the same
    assumption as a token never read); a high old reading stays high, because a window's counter only goes up before its reset.
    Why six: longer than the endpoint's 60-minute Retry-After and several 15-minute polls, longer than one 5-hour window, and
    short enough that the weekly counter cannot have moved far (vault-lothsahn-1 read 6% at 13:29 and 8% at 14:32 local,
    +2 points in an hour, measured: about +12 in six hours at that pace). A guess for a heavier pace;
  - the endpoint's refusals are persisted too (`holds` in `usage.json`: a 429's Retry-After and a 403's six hours, by token key),
    so a restarted portal does not ask again inside them;
  - a token on a kept reading is polled at the 2-minute near-poll pace until a poll answers.
  The file holds the token's key (a hash prefix), its label (name and last four characters) and numbers; never a token.

## 5. Security review

| Threat | What stops it |
|---|---|
| A worker machine is compromised | It holds only its machine token. With it, it receives what the portal sends its runs: the Claude token chosen for each, and the entries granted to that machine. It cannot list the vault, ask for an entry, or see another machine's grants. Revoke the machine (one command) and rotate what it was granted; the vault shows exactly which entries name it |
| An agent on a worker machine reads its environment | It sees its own run's secrets, as today (it must, to use them). The vault narrows that from everything in the machine's keyring to what its run needs |
| The data folder leaks (a backup, `fffctl migrate`, a copy) | `vault.json` holds ciphertext; the key is never in `data/` or a backup |
| An orchestrator on the portal (the same OS user) goes for the key | The secret guard refuses reads of `vault.keyFile`, `/etc/fff`, `/run/credentials` and `$CREDENTIALS_DIRECTORY` (`portalSecretRules`), as it refuses `data/` and the secrets folder, and the variable is removed from the agents' environment. This is a seatbelt, not a boundary: a shell command of the same user can still read the credential while the service runs. The boundary is the one D2 accepted |
| A value reaches a log, a transcript or chat | No route, tool or command returns one. Transcripts, the daemon log and the portal log redact Claude, GitHub, provider and Discord tokens by pattern, and every vault value by value, whatever its form: the portal learns them from the vault and each daemon from the launch specs it gets (`addSecretValues`). A rotated or removed value stays on the list, because a run started before still holds it. Errors name entries, never values |
| Someone asks an agent in chat to add or print a token | There is no tool for it. Values enter through fffctl (root in the VM) or the owner's own browser session |
| FFBox | Nothing is shared: no FFBox secret is in the vault, and no vault value goes to FFBox |
| The FFBox host's root | Can read the VM's memory and disk (D2, accepted with mitigations). The vault keeps the values out of `config.json` and `data/`; it does not change that boundary |

**What reaches a worker machine:** the machine token on disk, and, for the life of each agent process, that run's
environment. Nothing else.

## 6. Migration

Each step can be undone on its own. The commands are in [Cut-over](#cut-over).

1. **Build the vault in the VM, after the portal's cut-over (w508).** The key is made in the VM; `vault.json` is in
   `data/`, so a later `fffctl migrate` carries it; the FFBox host keeps the tokens and the key's spare copy (sections 8, 11). Do not fill a
   vault on BEAST's portal: its key would have to be carried across by hand.
2. **Enter the tokens:** each person's Claude and GitHub tokens on the FFBox host, then `fff-vm vault-sync` (section
   11); Max's Discord token in the VM with `fffctl vault add`.
3. **Switch one machine at a time (until w1078):** `set_app_config machines.claudeFromVault true machine: "<id>"`, m3 first, then
   m5, LothDesktop, BEAST. Its next agent process ran on a vault token, running ones kept theirs; a machine that was offline
   took the vault path at its next process (w737). **w1078 ended the switch:** every machine's runs take a vault token, the key
   is retired and the portal's start takes it out of config.json. If the vault cannot give a token (the key is unreadable, no
   entry is eligible for the run's person) the run does not start and says why (section 4, "No token, no run"); it used to
   fall back to the host token or the machine's own login.
4. **Grant the other secrets** to that machine, then check that a worker there can `gh auth status` and push, and, on
   the posting machine, that `ffdiscord` posts.
5. **Retire the machine's own logins** (`claude /logout`, and LothDesktop's Discord token in `secrets.env`): no run uses a
   machine's Claude login since w1078, so they are only stale credentials on the machine. **Keep the
   machine's `gh` login** (w868): the daemon's own fetches (a new sandbox, the base refresh) and the pushes of a branch
   handover still use it (section 13.3).
   Until a machine's login is retired, a Claude process a worker starts itself from its shell (`claude -p`, a script on
   the Agent SDK: a measurement, a replay) does not get the worker's vault token, which is only in the agent process's
   environment, and silently runs on that login: someone else's account (w1158: the first context probes on biscuit ran
   on biscuit's own login, about $1.70, and that login then answered with its seven-day limit). Give such a process the
   agent's own token (`CLAUDE_CODE_OAUTH_TOKEN` of the agent process, `/proc/$PPID/environ` on Linux; never print it)
   and check its last four characters against the worker brief's "Claude account" line before the first call.

**Rolling back** a machine's grants: take the machine out of the entry's grants. A Claude token has no machine to roll back
to (w1078); a release from before w1078 would read `claudeFromVault` again, which the newer release's start removed
([portal-on-ffbox-host.md](portal-on-ffbox-host.md), 7.5a).

**w510** (the portal no longer runs workers): every worker then runs on a machine through a daemon, the only path the
vault serves, so there is no host-worker branch to keep. **w511** (one worker root): its `secrets/` folder keeps only
the machine token; the Claude token, `gh-token` and bot configs it planned to copy in come from the vault, so the
installer needs no secret but the machine credential. **w513** (the installer): it asks for that credential
(`fffctl machine-credential issue <id> --out FILE` in the VM) and nothing else.

## 7. Sharing one subscription token across several machines

**The question:** may one Claude subscription token (`claude setup-token`) run agents on several machines at the same
time?

- **Mechanically, yes** *(sourced)*. Claude Code's [authentication docs](https://code.claude.com/docs/en/authentication)
  ("Generate a long-lived token") describe `claude setup-token` as "a one-year OAuth token for CI pipelines, scripts, or
  other environments where interactive browser login isn't available", to set "wherever you want to authenticate".
  Neither that page, the [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page nor the
  [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (effective 2025-10-08, read 2026-10-06) limits the
  number of machines or concurrent sessions *(searched: those three pages)*.
- **Automation is allowed for this credential** *(sourced)*. The Consumer Terms forbid access "through automated or
  non-human means … except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly
  permit it". The setup-token docs explicitly permit CI pipelines and scripts, and the legal page says the plan limits
  "assume ordinary, individual usage of Claude Code and the Agent SDK".
- **The limits are per account, not per machine** *(measured)*. The usage endpoint answers one 5-hour and one weekly
  window per token's account (`parseUsage`, `server/usage.ts`), and the meters already show one account used from
  several machines (before w1078 the host token on BEAST and the Macs; now a person's vault token). Several machines on one token share one budget; section 4
  spreads runs across the accounts.
- **The real constraint is whose work it is** *(sourced, with a guess on how it applies)*. The Consumer Terms: "You may
  not share your Account login information, Anthropic API key, or Account credentials with anyone else. You also may
  not make your Account available to anyone else." A token running its owner's own agents on the owner's machines is
  the owner's own use. A token running work someone else asked for is, on a plain reading, making the account
  available to someone else. *Guess:* whether two people building one game together count as "anyone else" is not
  settled by the terms. So entries default to `share: owner`, and sharing is the owner's explicit choice for their own
  token. The documented routes for shared team use are a Team plan (a seat per person) or API keys under the Commercial
  Terms.
- **Enforcement** *(sourced)*: "Anthropic reserves the right to take measures to enforce these restrictions and may do
  so without prior notice" (legal page). Round-the-clock multi-agent use may be judged beyond "ordinary, individual
  usage" *(guess: no threshold is published)*.

**Answer:** one token on several of its owner's machines at once is fine *(sourced)*. One token serving other people's
work is the risk; lothsahn decided each person's tokens serve only their own work (section 10).

## 8. Moving the portal (w508) and backups

- **The FFBox host is where the tokens live** (lothsahn, 2026-10-06; [section 11](#11-the-tokens-on-the-ffbox-host)).
  The VM's vault is filled from there by `fff-vm vault-sync`, so a rebuilt or moved VM gets them back from the host.
  What is added in the VM is copied to the host every night, so the host is the full backup ([section 12](#12-adding-in-the-vm-and-the-nightly-copy-to-the-host-w749)).
- **In the VM's daily backup, without its key** (w5529): `fff-backup` packs `data/vault.json` (its `.prev` and other
  `vault.json.*` copies left out), never the key (`/etc/fff` is not under `/srv/fff`, and the script refuses a key file
  among what it packs). A backup's vault opens only with the key below; the monthly restore drill checks that it does
  (docs/portal-on-ffbox-host.md, 2.2).
- **The key's spare copy** is `/etc/fff-vm/secrets/vault.key` on the host, kept in step with the VM's key by every
  `fff-vm vault-sync` (the one before kept as `.prev`). Entries added by hand in the VM (Max's Discord token, say) are
  copied to the host's `vault-extra/` at night and put back by the sync; they open again after a rebuild once root puts that
  copy back:
  `sudo sh -c 'fff-vm ssh "sudo install -m 0600 /dev/stdin /etc/fff/vault.key" < /etc/fff-vm/secrets/vault.key' && sudo fff-vm ssh 'sudo fffctl vault init'`.

## 9. Follow-ups

- **Built (w738, w739, w1078):** the orchestrators on vault tokens: each person's orchestrator, and the ops worker working for
  them, runs on that person's pool (section 4). w1078 finished it: the dispatcher is on a vault token too (pinned or the
  payer's pool), `claudeTokenFile` is gone and the portal deletes `/srv/fff/secrets/claude-oauth-token`.
- The meters attribute a stopped vault session of an orchestrator by the token it ran on last (`Vault.lastPickOf`,
  persisted across portal restarts in `data/vault-picks.json`, w10138); a worker's stopped session by the current config rather than the token it ran on, as for every
  account (`sessionSource`); live sessions are exact.
- A dedicated OS user for the portal's own agents would make the key boundary real rather than a seatbelt (section 5).
- The seal authenticates a value with its entry's id and kind, not its grants: someone who can write `data/` (the
  portal's user) could re-grant an entry. Sealing the grants too would make every grant change need the key.

## 10. Whose tokens

lothsahn's decision (2026-10-06): "I would like the portal to hand out my Claude and GitHub tokens for requests from my
orchestrator and the same from Ben's." And for work nobody asked for by name: "Intake should be my token. Nightly sentry
Ben. Ffbox me unless it provides an operator... In that case, use the token of the operator."

**The rule.** A worker run gets the Claude token and the GitHub token of the person its work is for, and nobody else's. w1031
(lothsahn, 2026-10-11: "When a user on fffactory answers an intake question or otherwise updates a work item it should switch
to them going forward. Use their Claude and GitHub tokens. Likewise intake should use my Claude and GitHub tokens. Discord inputs
should follow ben if it's Ben's user requesting or mine if it's my user.") put one rule above the table: **the person who last
acted on a request is the person its workers run for** (`WorkItem.runsFor`, below). The table is the answer for a request nobody has
acted on since it was filed.

| The run | Whose tokens | Where the code decides |
|---|---|---|
| A request a person filed (their orchestrator's `request_work`, a trusted Discord request to Max) | that person's | the run's `requestedBy` (`machineRunEnv`) |
| A worker a person's orchestrator started directly | that person's | the same (`actingFor`, the author of the message it serves) |
| A request both people asked for (one merged into the other) | the person who filed it first | `WorkItem.requestedBy`; a merge adds people to `requesters` only (the merge in `Orchestrators.decide`, `server/orchestrators.ts`), and the dispatcher's `work_id` starts run as `requestedBy` (`dispatcherActor`). *Why:* it is the one requester the ledger already bills and attributes the request to; picking per run among `requesters` would make two runs of one request land on different accounts |
| Intake work nobody named: Discord bug reports, FFBox reports and diagnoses, release follow-ups | config `vault.unattributed.intake`, default `lothsahn` | `WorkItem.unattributed` (set by `fileIntake` when no person asked), `unattributedKind`, `tokenPersonForWork` |
| FFBox-filed work naming no operator | `vault.unattributed.ffbox`, default `lothsahn` | the same |
| FFBox work naming an operator (an ffdev dev request, an operator's escalation) | that operator's, mapped to the FF Factory login of the same name | the request is filed for them (`fileDevRequest` from `server/devRequests.ts`; an operator's escalation in `server/intake.ts`), so it is not unattributed |
| A request filed from a nightly lab regression (source `nightly`) | `vault.unattributed.intake`, default `lothsahn` (w1031: the brief counts the lab's regressions as the intake's) | `unattributedKind` |
| The nightly run and review jobs (sources `nightly-run`, `nightly-review`), the nightly regression sentry and the workers its delegations start | `vault.unattributed.nightly`, default `lothsahn` (w1031: "Yes, move the nightly jobs to me"; was `ben`), also when `intake.nightly.run.person` (or `.review`'s) names whom the job is for: that person hears a missing night and the ledger shows the job for them, but the pool is this key's (w4306: w4303 ran on lothsahn's pool although the key said `ben`) | `unattributedKind` (by the source alone, or a delegation from `nightly-regression-sentry`); the sentry's own runs in `server/standing.ts` |
| A pair run or timed leg a worker files from its request (`request_pair`, `timed_place`) | the same as that request: the person who took it over (`runsFor`), else the pool its kind of nobody's work maps to, else its requester (w4306: before, it copied only `requestedBy`, the system payer for nobody's work) | `inheritedPayer` (`server/vault.ts`) in `newPair` and `newTimedLeg` (`server/orchestrators.ts`), carried in `WorkItem.unattributedAs` |
| Anything else no person asked for | the system payer's (config `systemPayer`) | `machineRunEnv` |

**Take-over on action (w1031).** When a person acts on a request in FF Factory, `Orchestrators.takeOver` (`server/orchestrators.ts`)
sets `WorkItem.runsFor` to them, and `tokenPersonForWork` (`server/vault.ts`) then returns them ahead of every row of the table.
Acting is one of these, from a login that exists, through the web UI, the person's orchestrator or FFBox:

| Action | Where it is caught |
|---|---|
| answers a question (a design question, the intake's or the dispatcher's) | `updateNow` (a note on a request with a question), `answerFromFfbox` |
| approves or declines an intake request | `approveIntake`, `declineIntake` (the web routes, `update_work approve/decline`, a recorded conditional decision) |
| adds a note | `updateNow`, `noteForOther` (another owner's request) |
| reopens | `updateNow`, `closeForOther` |
| changes its priority, or presses Start now | `updateNow`, `bumpWork` |
| files it again, or joins it from Discord or FFBox (a known person's own input) | `fileNow` (repeat), `fileIntake` (repeat with a person), `fileDevRequest` (covered), `DevRequests.onMessage` |

`update_work` counts only in a turn the person started with their own message (`turnFrom`/`lastFrom` is `human`). A worker's report,
a harness message, a relayed Discord or FFBox text and the dispatcher's own decisions never count (`decide`, the ledger sweep,
`fileDelegation` do not call `takeOver`). The switch is logged on the request ("now runs for Lothsahn: Lothsahn pressed "Start
now" (was ben; …)"), shown on its row in the dashboard and in `list_work`, and applies from the worker's **next turn**
(w1076, below). `SessionInfo.ranAs` keeps the account each process started on, so `spend_report` attributes every turn to the
account it ran on (`docs/spend.md`).

**GitHub attribution follows the request creator on take-over (w9511, w10192).** On a person-created request
(`!unattributedKind(w)`), answering a question, adding a note, bumping, or reopening as another owner still moves
Claude/AI billing (`WorkItem.runsFor.userId`) to the acting owner per w1031/w3606, but **GitHub attribution** (the
GitHub token for PR opening/merging and the worker's git commit identity) stays with the request's creator
(`w.requestedBy.userId`, recorded in `runsFor.githubUserId`) — unless `GithubTokens.canReachRepo` reports the
creator's token cannot reach the request's repository while the acting owner's can. On unattributed requests (intake,
FFBox, or nightly work nobody asked for by name), the w9511 rule applies: taking over switches GitHub attribution to the
acting owner if their token can reach the repository, otherwise keeps the previous reachable GitHub owner.
`githubPersonForWork` and `sessionGithubPerson` (`server/vault.ts`) pass that owner as `githubOwner` to `Vault.forRun`,
`githubTokenFor`, portal `ghRunner` calls (including `merge_on_green`), and worker commit identity resolution.
`Orchestrators.accountClash` also keeps separate GitHub attribution people in separate sessions so one session never
commits or pushes for two different people.

**One person's tokens per turn (w1076).** lothsahn: "Why was that running on Ben's account? I messaged that on discord. It
should have run on my account" (his w1072 was sent into Ben's worker a33e1437 and ran on Ben's pool until Ben's session limit).
Every turn a worker spends on a request runs on that request's person's tokens (`personForWork`: `tokenPersonForWork`, else its
requester). Of the options weighed, a session's process does not switch account per message: a Claude Code process takes its
token at start, a message that arrives mid-turn joins the turn in flight, prompt caches do not carry across accounts, and a
session with two people's requests would bill each for re-reading the other's context on every turn. Instead:

- **One person per session.** A request never goes into a session that has another person's open request in hand
  (`Orchestrators.accountClash`): `message_agent` starts a new session in the same sandbox, `decide_work link` is refused
  (docs/orchestrators.md, "One person per session").
- **The session's person is its requests' person**, read at every process start (`machineSandboxSpec` → `tokenUserOf` →
  `Orchestrators.sessionPersonOf`, `sessionPerson` in `server/vault.ts`), not whoever started the session; a new worker's first
  process uses the request it was started for (`startWorker`'s `workId`), since it starts before the ledger links it. Two
  people in one session anyway (a take-over of one of several requests, or a join from before w1076): the person it last ran
  for keeps it, so it never flips, and the other request moves out on its next `message_agent`.
- **A live process follows its person at a turn boundary.** `SessionInfo.ranFor` is whose pool token
  its process started on (`MachineRunEnv.person`). When its requests now name another person (a
  take-over), the next message waits (`SessionManager.accountMove`, `moveFor`): an idle process is stopped and the message
  starts a new process on the new person's tokens in the same conversation; a process mid-turn finishes that turn first.
  Not while it runs a background task (a build the restart would kill): that process carries on until it ends. The daemon's
  session reports never overwrite `ranAs` or `ranFor` (it keeps the copy of the first start).
- **A limit is its own account's.** The ledger cleanup does not hold a request on another person's usage limit: a worker that
  stopped on a limit while holding another person's request gets that request moved (the dispatcher is told), and a worker
  whose next process runs on another person's tokens than the account at its limit is resumed at once.

**No fallback (w1031, for everyone since w1078).** A person never runs on the host token, a machine's login or another
person's token: when none of theirs is eligible because the vault key is gone or none opens, the run does not start and says why
with a `PoolHeldError` (`machineRunEnv`, section 4 "No token, no run"); a pool at its caps is held. Until w1078 a person with no
Claude token in the vault at all kept a transition fallback, and a machine with `machines.claudeFromVault` off was outside these
rules; both are gone.
A GitHub token missing for the person (`machines.githubFromVault` on) gets a host notice, once per person, machine and day
(`VaultContext.onGithubMissing`, `hostNotice`), besides the `system_status` line; the run is not held (decision 13.3). While
`machines.githubVaultOnly` is off it still uses the machine's own gh login, so it pushes as that login; on, its gh and push fail
with a plain message (13.9).

The token person changes only which vault entries a run gets. Who a request is billed to in the ledger, who hears
about it, and the usage attribution stay as they are.

**Tokens are not shared across people**, except by a person's pool setting (w1717, section 4): it moves only the Claude
token, never the GitHub token. Every per-person entry is `share: owner`. A run whose person has no token in
the vault gets nobody else's: it does not start, and `system_status` warns (w1078; before, it ran on the machine's own login or the host token). Change the defaults with `vault.unattributed` in `config.json`, e.g.
`"vault": { "unattributed": { "intake": "lothsahn", "ffbox": "lothsahn", "nightly": "ben" } }` (user ids).

**Setting it without editing config.json (w1289).** `set_app_config` takes `vault.unattributed.intake`, `vault.unattributed.ffbox`
and `vault.unattributed.nightly` (`server/appConfig.ts`; lothsahn, 2026-10-14: moving the nightly review and its regression
jobs onto Ben's pool). Each value is a user id, and the change is checked before anything is written:

- **A login that exists.** An unknown id is refused, naming the logins (`identity` users). The id is stored in the login's own
  spelling (`Ben` becomes `ben`).
- **A person with a Claude pool.** `Vault.hasClaudeFor` (`server/vault.ts`): an enabled Claude entry the person owns that the
  vault key opens. A person with none is refused, because every run of that kind would then not start ("No fallback", above).
  With no vault loaded in the process the check cannot be made, so the change is refused.
- **`null` clears the key** back to the default (`UNATTRIBUTED_DEFAULTS`: `lothsahn` for all three kinds). It is always allowed,
  needs neither a login nor a pool, and removes `vault.unattributed` from `config.json` once its last key is gone. (A `null`
  that was refused would leave no way back to the default short of editing the file by hand.)
- **The owner's only**, like `claudeAccounts.dispatcher` (`OWNER_ONLY_KEYS`): the dispatcher runs it for a request an owner asked
  for in their own words (`work_id`), or from an owner's own orchestrator.
- **Live, no restart.** `setAppConfig` updates the running config object, and every reader looks the person up when it needs
  them and keeps no copy from startup: `unattributedPerson` and `tokenPersonForWork` (`server/vault.ts`) from the token picks and
  `machineRunEnv`, the standing-agent launch for the Nightly Regression Sentry (`server/standing.ts`), and the nightly review's
  filing (`onNightlyWorkerTurn`, `server/intake.ts`). The next run or process start of that kind takes the new person; a request
  a person has acted on (`runsFor`) stays with them, as before. A live process follows at its turn boundary (w1076).

Changing `vault.unattributed.nightly` changes whose Claude pool and GitHub token the nightly run, review and sentry jobs use, and
nothing else about the nightly: `intake.nightly.run.person` and `intake.nightly.review.person` stay as set (that login hears a
missing or broken night). One consequence is older than this setting: the review jobs the nightly merge review files
(`onNightlyWorkerTurn`) are filed with the nightly person as their owner, so with `nightly` set to `ben` they are Ben's requests
in the ledger and his orchestrator hears their reports.

## 11. The tokens on the FFBox host

**Where:** on the FFBox host (Loth2400), root only, beside what the VM installer already keeps:

```text
/etc/fff-vm/secrets/                     0700 root
  people/<user id>/claude-token          0600: one 'claude setup-token' token (sk-ant-oat01-...)
  people/<user id>/claude-tokens/<name>  0600: more of them, one token per file: the person's pool (w739); 0700 folder
  people/<user id>/gemini-tokens/<name>  0600: one Antigravity (Gemini) CLI sign-in bundle per file (w9697); 0700 folder
  people/<user id>/gemini-tokens/<name>.meta
                                         0600: its metadata (type=gemini, kind=antigravity, share, roles, machines)
  people/<user id>/github-token          0600: one fine-grained GitHub token (github_pat_...)
  vault.key                              0600: the spare copy of the VM's vault key
```

`claude-token` stays and is a pool of one. A `<name>` in `claude-tokens/` or `gemini-tokens/` is 1 to 16 of `a-z 0-9 . _ -`, starting with a letter or digit
(upper case is read as lower). Each file in `claude-tokens/` is an entry `vault-<user>-<name>` (`claude-token` is `vault-<user>`); all of a person's Claude entries are
their pool (section 4). Each file in `gemini-tokens/` is an Antigravity CLI sign-in (`kind: antigravity`) named **`vault-<user>-gemini-<name>`** (w9741, e.g. `vault-ben-gemini-1` — separate from Claude slots so `claude-tokens/1` and `gemini-tokens/1` never collide), with `<name>.meta` recording `type=gemini` and its grants (`share`, `roles`, `machines`; defaulting to `share=owner`, `roles=workers,standing`, `machines=*` if `.meta` is absent). Renaming an Antigravity entry (`fffctl vault rename` or `fffctl vault put` matching its fingerprint) preserves its entry `id`, fingerprint, cell lending, and usage/spend calibration history, and automatically repoints `config.json`'s `orchestrator.agySignIn` when it named the old entry.

**How the VM gets them: pushed in, not shared.** `sudo fff-vm vault-sync` (`deploy/vm/host/vault.sh`) sends each file
over ssh's stdin to `fffctl vault put` in the VM, as the installer already sends the Claude and GitHub tokens
(`push_secret`, `deploy/vm/host/guest.sh`). The entries are `vault-<user>` (claude-token), `vault-<user>-<name>` (claude-tokens/<name>) and `vault-<user>-github`, `share:
owner`, for workers and standing agents on every machine. A second run changes nothing; a new value rotates its entry; a
removed file removes its entry. An entry that exists only in the VM (added with `fffctl vault add-claude`) is copied to the host first and so is never taken for one whose file is gone. Entries not named `vault-…` or `host-…` (added by hand) are left alone (and copied to the host first: [section 12](#12-adding-in-the-vm-and-the-nightly-copy-to-the-host-w749)); two files that would make one name (a pool file called `github` beside a `github-token`) make one entry, the other is skipped with a warning. The installer's guest step
runs it too, so a re-run or a rebuilt VM is filled again.

*Why not a read-only virtiofs share:* it needs a new device in the VM's libvirt definition and a cold restart of the
VM; while mounted, every file in it is readable from inside the VM by root and anything root runs, at any time, rather
than only the values the vault was given; and the vault would need a second reader for it. The push needs nothing new
on the host and reuses a path the installer already uses and CI already tests.

**Checks before a value goes in:** a Claude token must be one `sk-ant-oat01-…` token; a GitHub token must be
fine-grained (`github_pat_…`). A classic `ghp_` token is refused: lothsahn asked for fine-grained tokens, one per person,
scoped to the Final-Factory repositories.

## 12. Adding in the VM, and the nightly copy to the host (w749)

lothsahn (2026-10-09): "I would also like a fffctl command that can be run in the VM that adds a key to the vault, and I
would like to update the nightly host vm restart process to copy any vault keys that exist within the VM to the host."

- **Code:** `vault_add_claude` in `deploy/vm/guest/fffctl` (the add), the `export` case in `server/vaultCli.ts` and
  `Vault.reveal` in `server/vault.ts` (the only way a value leaves the VM), `vault_pull`, `vault_target`, `vault_fetch`,
  `vault_restore_extras` and the changes to `vault_sync` in `deploy/vm/host/vault.sh`, `nightly_vault_copy` and
  `fff-vm vault-pull` in `deploy/vm/host/fff-vm`. Tests: `deploy/vm/test/fff-vault-add.test.sh` (the add),
  `fff-vault-sync.test.sh` (the copy, the sync after it, the conflict rule, removal), `fff-vm-nightly.test.sh` case 11 (the
  copy comes before the drain), `ci-vm-e2e.sh` (all of it in a real guest), `server/vault.test.ts` (`export`).

### 12.0 The Claude account's email on the accounts list (w785)

A `claude setup-token` token cannot say whose it is, so the accounts list shows an email only when a person recorded one on the
entry (`VaultEntryMeta.email`, not secret, never read from the token). **Sourced, not measured** (no setup-token was available to
try; the vault's are not ours to use): the token is minted with `user:inference` alone (the CLI's `setup-token` login is
`inferenceOnly`, see the top of `server/usage.ts`); the profile and usage endpoints need `user:profile` and answer 403 for it
(claude-code issues 22450 and 24200); with `CLAUDE_CODE_OAUTH_TOKEN` set, `/status` and `~/.claude.json` `oauthAccount` show no email or
organisation (issue 90298, "no way to verify which org/account a setup-token token is scoped to"); the one owner-naming reply header found (documented for API keys, never seen for a token) is
`anthropic-organization-id`, an organisation id, not an address (Anthropic's API overview, headers). So the email
is whatever someone types, and is shown only then (nothing is shown, never a guess, when none is recorded). Set it:
- when adding: `sudo fffctl vault add-claude <person> [<name>] --email <address>` (on a terminal it asks, Enter skips), or the portal's Settings, Token vault,
  Add a token, "account email";
- afterwards, without the token: `sudo fffctl vault grant vault-ben-2 --email <address>` (`--email ''` clears), or the portal's Settings, Token vault,
  the entry's **Grant**, "account email". `fffctl vault put --email` does the same; `put` without `--email` (the host's sync) leaves it alone.
The Claude usage sheet and the footer's plan line name a plan by it (`AccountUsage.vaultEmail`, a display field apart from `email`, which usage gates match; w1389), the vault name ("ben-2") when none is recorded; the full address and the vault name are on the row's hover.
It is on the entry's subtext line on the dashboard and in `system_status` ("- vault-ben-2 …dAAA [ben@example.com; agents on it: …]"), before
the other uses of the same token (docs/accounts.md). It lives in the VM's `vault.json` only, which the daily backup leaves out (section 8): a rebuilt
VM needs it typed again.

### 12.1 Adding a Claude token in the VM

```bash
# on the FFBox host (a hidden prompt: -t gives the VM a terminal):
sudo fff-vm ssh -t 'sudo fffctl vault add-claude <person>'
# or in the VM, as its admin account:
sudo fffctl vault add-claude <person> [<name>]
```

`<person>` is the portal user id (`lothsahn`, `ben`). The token is typed at a prompt that does not echo it, or piped in on
stdin (`printf '%s\n' "$T" | sudo fffctl vault add-claude ben`); it is never an argument, so it is not in `ps`, in the shell
history or in a log, and a third word is refused for that reason. It must be one `sk-ant-oat01-…` token
(`claude setup-token`); anything else is refused and not echoed.

The entry is **`vault-<person>-<n>`**, where `<n>` is the next number no entry holds (a `host-<person>-claude-<n>` the host
still has to rename counts as held), or `vault-<person>-<name>` when a `<name>` (1 to 16 of `a-z 0-9 . _ -`, lower-cased) is
given. It is what `fff-vm vault-sync` makes from `claude-tokens/<n>`: the person's own (`share: owner`), for workers and
standing agents on every machine, so it is in their pool at once (section 4). A name that exists is refused; replacing a
token is `fffctl vault rotate`, and the host's file wins over that (12.4). A person with no entry before is said ("nobody
had a vault entry for 'x'"), so a mistyped user id is noticed; `sudo fffctl vault remove <entry>` takes it back.

**Other secrets** keep `sudo fffctl vault add --kind github|env … --file FILE` (or `--stdin`): the same rules (never the
command line, never shown back), and the nightly copies them too (12.2). Only Claude tokens have the short form, because
only they have a naming scheme the pool reads.

### 12.2 The periodic and nightly copy to the host

Two host-side timers run the same read-from-VM copy (`vault_pull`, host-initiated over root-to-root ssh):

- **Periodic copy (`fff-vm-vault-pull.timer`, w9697, w9741):** runs `fff-vm vault-pull-tick` every `VAULT_PULL_INTERVAL_SEC` seconds
  (default **120 s**, `AccuracySec=10s`, so any Claude token, Antigravity/Gemini sign-in, or fine-grained GitHub token added
  or rotated in the portal reaches `/etc/fff-vm/secrets/people/<id>/...` within ~2 minutes; set `VAULT_PULL_INTERVAL_SEC=0`
  to disable). It skips quietly while the VM is off or in nightly maintenance, holds a non-blocking lock
  (`/run/fff-vm/vault-pull.lock`), and deduplicates conflict/failure alerts (`vault-pull-alert.sha`) so one problem alerts once.
  It **only pulls** — it never pushes to the VM, never overwrites a Claude/GitHub host file (host-file-wins on conflict stays),
  applies VM deletion tombstones (`fffctl vault export --deleted`) to remove matching host copies, and records each entry's
  `disabled` state (`vault-disabled` and `vault-extra/<name>/meta`). The §12.3 security boundary is unchanged: the VM never
  writes host files and never triggers commands on the host.
- **Nightly copy (`fff-vm-nightly.timer`, 12:00 UTC):** `fff-vm nightly` runs `nightly_vault_copy` **first**, while the VM is
  up and before it drains the portal: every vault entry that exists in the VM and has no file on the host is copied to the host.
  It runs every night whether or not the VM restarts tonight (`NIGHTLY_MODE=off` skips the whole nightly). It never holds the
  restart back and never fails it: a problem is logged and sent as an alert (names and last four characters only). The same
  copy is `sudo fff-vm vault-pull` by hand, and the first step of every `fff-vm vault-sync` and of the installer's own sync, so
  a sync **never removes an entry that only the VM has**; when the copy cannot run (the VM's portal is not updated yet) the
  sync removes nothing and says so.

| The VM's entry | The host's file (`/etc/fff-vm/secrets/`, files 0600 root, folders 0700) |
|---|---|
| Claude, `vault-<person>` | `people/<person>/claude-token` |
| Claude, `vault-<person>-<n>` (not `-github`) | `people/<person>/claude-tokens/<n>` |
| Antigravity (Gemini), `vault-<person>-gemini-<n>` owned by `<person>` (w9697, w9741) | `people/<person>/gemini-tokens/<n>`, with `type=gemini`, `kind=antigravity` and its grants in `<n>.meta` |
| GitHub, `vault-<person>-github`, a fine-grained token | `people/<person>/github-token` |
| any other personal entry owned by `<person>` (w9741): `share: owner` entries such as named GitHub tokens (`finalfactory-git-ben`), personal `env` entries, `gemini` API keys, classic `ghp_` tokens, or personal Claude/Antigravity sign-ins | `people/<person>/extras/<name>/value`, with its kind, variable, grants and `disabled` flag in `people/<person>/extras/<name>/meta` |
| shared, ownerless, or build/release accounts: Max's `max-discord`, build/release credentials (`roles` containing `releases`, e.g. `lothsahn-steam` / `FFSTEAM_PASSWORD` even when `owner` names a person), shared `env`/`github`/`gemini` entries (`share: anyone`), or ownerless entries (`owner: -`) | `vault-extra/<name>/value`, with its kind, variable, grants and `disabled` flag in `vault-extra/<name>/meta` |

*Why personal non-standard entries live in `people/<person>/extras/<name>/` and shared/build accounts stay in `vault-extra/` (w9741):*
personal entries stay under `people/<person>/`, whatever their name, keeping their exact VM name and grants
(`env`, `share`, `roles`, `machines`, `disabled`) in `meta` — e.g. `finalfactory-git-ben` under `people/ben/extras/finalfactory-git-ben/`.
Shared or build/release accounts (such as `lothsahn-steam` with `FFSTEAM_PASSWORD`, `share=anyone`, `roles=releases`) stay in
`vault-extra/` even when their `owner` field names a person. Legacy personal entries still in `vault-extra/` are migrated
automatically into `people/<person>/extras/<name>/` (with the old `vault-extra/<name>/` copy removed once verified) on the
next `vault-pull` or `vault-sync`, with no manual file moves and no duplicate entries. When the VM lacks an entry that has a
copy in `people/<person>/extras/` or `vault-extra/` (a rebuilt VM), `vault_restore_extras` puts it back with its grants
(`fffctl vault put`); it only ever creates, and an entry the VM has is never changed from the host.

**What the VM lists is not trusted.** `fffctl vault export --manifest` lists each entry's name, kind, variable, owner,
grants, fingerprint and last four characters, no value. The host checks every field against the pattern a vault entry can
have before any of it becomes a path or part of a command (a `../` in a name or an owner, a `;` in the grants: skipped and
said); fetches one value at a time with `fffctl vault export <name>`, straight into a 0600 file; checks its fingerprint
against the listing and its shape against its kind; and only then links it into place.

*The patterns are the portal's own kinds and roles* (w8078, w9697, `vault_shape_problems` in `deploy/vm/host/vault.sh`): kinds
`claude`, `github`, `env`, `gemini` and `antigravity` (the manifest leaves `github-app` out), roles any of `workers`, `standing` and
`releases`. Until w8078 the host knew only `workers,standing` and `claude|github|env`, so a Steam build-account entry
(`FFSTEAM_PASSWORD`, role `releases` since w5551) was "not shaped like a vault entry" on every sync. Being skipped, it made
the copy count as failed, and that blocked every removal (lothsahn's `lothsahn-steam` on Loth2400, 2026-12-04). Each pattern still
allows only letters, digits and `.` `_` `-` (and `,` `*` in the lists), so a `../`, a `;` or a space is refused as before. The
warning now names the field that failed, never its value: `skipped (lothsahn-steam: its roles field does not match)`. A
`gemini` API key value is checked like the portal checks it (`AIza` and 35 characters) and kept in `vault-extra/`. An
`antigravity` sign-in bundle is checked like `agyBundleProblem` (`<= 48 KB`, compact JSON `{v:1, files:{...}}` with 1–8 files
under `.gemini/` or `.config/antigravity/`) and kept in `people/<owner>/gemini-tokens/<name>` + `<name>.meta` (or `vault-extra/`
if ownerless).

*A skipped entry blocks only the removals it could hide* (w8078 warn-only, enforced by w8097 on lothsahn's go of 2026-12-04:
"Go: enforce it after the test gap is closed and an independent review passes"). When the copy skipped an entry (its shape)
or could not fetch one, the sync still removes the entries the copy itself classed as deleted here on purpose: the last full
sync had a file for them (`vault-synced`), the file is gone now, and the VM listed them in a shape the host accepts. It logs
each as `removed <name> (its file is gone from …; the copy from the VM found it deleted here on purpose)` and then warns
`the copy from the VM skipped or could not fetch some entries …: only entries deleted here on purpose were removed; kept: <names>`.
Every other entry stays. This can never take an entry that only the VM has: such an entry is not in `vault-synced`, and a
skipped or unfetched one never reaches that classification (the copy checks the class before it fetches, and skips a
malformed line before either). The removed names are also dropped from `vault-synced`, so the same name added in the VM
again later is copied, not taken for a deletion. Three cases still remove nothing:

- the VM's list could not be read at all (`fffctl vault export --manifest` failed: a portal too old, ssh down): the copy
  classed nothing, and the sync says `nothing was removed from the VM`;
- the scan found no token file under `people/` at all while the vault holds `vault-*` entries (w744), with or without a
  failed copy, unless `--prune` says so; and with a failed copy even `--prune` removes only the deleted-on-purpose ones;
- an extra (`vault-extra/<name>/`) is never removed, and one whose `meta` is not a vault entry's grants is not restored into
  a rebuilt VM (`meta is not a vault entry's grants (<field>)`): its host copy is kept as it is.

*A remove the VM refuses is said and retried* (w8145, from w8128's review). On every path the sync warns `could not remove
<name> from the VM`, exits 1, and keeps the name in `vault-synced`, so the next copy again takes the entry for a deletion
(not for one to copy back) and the next sync removes it. After a failed copy the name is also listed among the kept. If
`vault-synced` cannot be rewritten (its `grep` errors), the old file is kept as it was, never emptied, and that is said.

*A limit of `vault-synced`* (existing, not changed): it tells a deletion from a VM-only entry by name alone. When a host file
is deleted and the same name is created again in the VM before any sync runs, the next copy takes the new entry for that
deletion and the sync removes it. Put the new token in the host file instead, or sync once between the two steps.

Tests: `deploy/vm/test/fff-vault-sync.test.sh` (an entry the VM lists but the copy skipped, one it could not fetch, a
malformed extra's `meta`, a name re-added in the VM after its removal, the no-file scan with a failed copy, a remove the VM
refuses on both paths, and a `vault-synced` rewrite whose `grep` errors).

### 12.3 Security

- **Root to root, over what is already there.** `fffctl vault export` is the one command that prints a value. It refuses a
  caller that is not root and a standard output that is a terminal, so a value goes to a pipe or a file or nowhere
  (`server/vaultCli.ts`, `export`). The FFBox host's root runs it over the same ssh key and pinned host key as `fff-vm ssh`
  (`vssh`, `/etc/fff-vm/ssh/id_ed25519`, root's), and the value goes from ssh's output into a file made under `umask 077`.
  It is never an argument, an environment variable, a log line or the journal. D2 already lets the host's root read the
  VM's memory and disk (section 5); this copy puts the value in one more root-only place on that host and gives no one
  else a way to it.
- **Not read-only, and refused to everyone but a person.** `export` and `add-claude` are in `FFFCTL_FORMS.vault.changes`
  (`server/opsWorker.ts`), not `allowed`: the server's shell guard refuses them to the ops worker with a reason,
  `fff-ops-priv` has no case for them, and `server/opsFffctlForms.test.ts` fails if either is ever made allowed. w745's rule
  that no read-only command prints a value stands. **No portal route, API, MCP tool or orchestrator access:** `Vault.reveal`
  is called from `server/vaultCli.ts` only (`vault.test.ts` fails on a second caller, or one in the web app); no
  `/api/vault` route returns a value (section 2).
- **Logs carry names, the last four characters and fingerprints, nothing else.** The fingerprint is the 12 hex characters
  `fffctl vault list` shows already. The nightly's alert says the same. Example, as `journalctl -u fff-vm-nightly` shows it
  (the values here are made up):

  ```text
  fff-vm: vault: copied vault-ben-3 (…c2d8, fb5bd9bd1555) from the VM to /etc/fff-vm/secrets/people/ben/claude-tokens/3
  fff-vm: vault: copied max-discord (…e7Qa, 91c0d2a4be07) from the VM to /etc/fff-vm/secrets/vault-extra/max-discord/value
  fff-vm: vault: copy from the VM: 7 entries; 2 copied, 5 already here, 0 conflicts, 0 deleted here, not copied back, 0 old host-… names, 0 skipped
  ```
- **The VM is the less trusted side.** The copy only creates a file under a name the host has no file for (a hard link, so
  a file that appears meanwhile is not replaced); it never changes a person's file (12.4). A VM that lies can add token
  files for new names, as it could add entries; it cannot read a host file, overwrite one, or make the host run anything.
- **Where the copies rest** (not measured): the host files are as exposed as the `claude-token` files already there
  (root-only on the host, the same folder). Searched `deploy/` and `docs/` for a backup of `/etc/fff-vm`: none is
  configured in this repo; whether the FFBox host has one of its own is not known here.

### 12.4 When the host has a file and the VM has another value: the host file wins

Chosen: **the host file wins.** The copy never changes it. It logs the conflict (the VM's and the host file's last four
characters and fingerprints) and raises an alert, and the sync that follows rotates the VM entry to the host's value, as
`vault-sync` always did. Reasons: *(sourced from the code)* the host file is the place the runbook has always said to
rotate a token (Cut-over, "Rotating a token later"), and the sync has always made it win over the VM; *(reasoned)* a copy
that can only create cannot be turned by a mistake or a compromised VM into an overwrite of the host's backup; and the host
cannot tell which value is newer (a file's age and a VM entry's date come from two clocks).

The one case that costs something: a person runs `fffctl vault rotate vault-ben-2` in the VM, as the old token expired,
and the host still has the old one in its file. The nightly then logs and alerts the conflict, and the sync puts the old
token back. To keep the new one, put it in the host file (`/etc/fff-vm/secrets/people/ben/claude-tokens/2`) and run
`sudo fff-vm vault-sync`. `fffctl vault rotate` on a `vault-…` entry says this where it is done. **Antigravity sign-ins (`people/<id>/gemini-tokens/`, w9697):** `agy` refreshes its Google OAuth token in the VM automatically (`server/agyAccounts.ts` rotates the vault entry), so when the VM holds a newer bundle than the host file, `vault-pull` / `nightly_vault_copy` updates `people/<id>/gemini-tokens/<name>` from the VM (keeping the previous bundle as `<name>.prev`, ignored by `vault-sync`) with no conflict alert, so `vault-sync` never reverts a live refreshed OAuth token. An existing `<name>.meta` file is left untouched by `vault-pull`, so host-side grant edits (`share=anyone`, `roles`, `machines`) win on `vault-sync`. **Extras are the other way round:** they have no editor but the VM, so a changed value there replaces the host copy (the old one kept as `value.prev`) and the VM wins.

### 12.5 Removing or disabling a token for good (updated w9741)

The host's files are the backup, and three small host-side state files beside the keys keep delete and disabled state in step:
`vault-synced` (names the last sync found a file for), `vault-tombstones` (VM deletion records already applied on this host),
and `vault-disabled` (names of `people/` entries disabled in the VM; `vault-extra/<name>/meta` carries `disabled=0|1`).

- **Deleted in the portal (`DELETE /api/vault/<name>`) or in the VM (`sudo fffctl vault remove <name>`) (w9741):** `Vault.remove`
  records a deletion tombstone in `data/vault.json` (`deleted[name] = { at, fingerprint, kind, owner? }`, metadata only, never a
  value), cleared when that name is added or renamed back. On the next `fff-vm vault-pull` (the 2-minute timer, the nightly, or
  the first step of `fff-vm vault-sync`), the host reads `fffctl vault export --deleted`, validates each record, and removes any
  host copy (`people/<id>/...` or `vault-extra/<name>/`) whose fingerprint matches the tombstone, dropping the name from
  `vault-synced` and `vault-disabled` and recording `(name, fingerprint, at)` in `vault-tombstones`. A deleted entry therefore
  stays deleted across `fff-vm vault-sync` and across a VM rebuild. Two safeguards keep host edits safe:
  - if the host file holds a **different** value (different fingerprint), it is kept and the next `vault-sync` pushes the new
    token and clears the tombstone;
  - each tombstone is applied once (tracked in `vault-tombstones`), so deliberately placing the same token back on the host later
    is not undone by an older tombstone;
  - a rebuilt VM has an empty `data/vault.json` with no tombstones, so `fff-vm vault-sync` still restores every remaining host
    backup file.
- **Deleted on the host (`people/<id>/...`):** delete the file (and `<name>.meta` / `<name>.prev` if present), then run
  `sudo fff-vm vault-sync`. The entry leaves the VM, and a pull in between does not bring the file back. Revoke the token (or
  Google sign-in) where it was made, too.
- **Disabled in the portal (`PATCH /api/vault/<name> { disabled: true }`) or VM (`fffctl vault grant <name> --disable`) (w9741):**
  `fffctl vault put` never flips an existing entry's `disabled` flag unless `--enable` or `--disable` is explicitly passed.
  `vault-pull` records the VM's `disabled` state in `vault-disabled` (for `people/` entries) and `disabled=1` in
  `vault-extra/<name>/meta` (updating `meta` even when the secret value is unchanged). `vault-sync` and `vault_restore_extras`
  pass `--disable` for disabled entries, so a disabled entry stays disabled across `fff-vm vault-sync` and across a VM rebuild,
  and re-enabling it in the portal clears the host disabled record on the next pull.
- A host that has never run the sync with this change has no `vault-synced`: an entry with no file is then taken for a new
  one and copied (the safe way round), until one sync has recorded the names. A portal older than w9741 does not know
  `export --deleted` and is skipped quietly without failing `vault-pull`.

### 12.6 Install (nothing runs until lothsahn does it)

On the FFBox host:

```bash
cd /opt/ff-factory && sudo git pull
sudo deploy/vm/host/install.sh --guest-only            # the new fffctl (add-claude) in the VM, and fff-vm, vault.sh on the host
sudo fff-vm ssh 'sudo fffctl update'                   # the VM's portal release with `export` (the nightly copy needs it); this is the portal update
sudo fff-vm vault-sync                                 # records what has a file; copies the VM-only entries (Max's token) to vault-extra/
```

`add-claude` works after `install.sh --guest-only` alone (it uses commands every release has). Until the portal is updated,
`fff-vm vault-pull` says the VM cannot list its entries, the sync removes nothing, and the nightly alerts; nothing is
lost. No VM reboot; the next nightly runs the copy.

## 13. GitHub tokens per person (w868)

lothsahn (2026-10-10): "I would like you to enhance the portal vault to take GitHub fine grained access tokens as well. I'd
like the right token to get used based on whether a request is Ben or lothsahn. Let's setup the framework for that similar to
Claude tokens and I can get them installed for a switchover."

A fine-grained token reaches only Final-Factory's repositories. Another account's private repositories (a modder's) are
reached through a GitHub App that account installs, kind `github-app`: [github-apps.md](github-apps.md) (w1519).

- **Code:** `server/githubTokens.ts` (the switch `githubFromVault`, the portal's runner `ghRunner`, the daemon's token
  `forMachine`, the probe and the health lines), `Vault.githubFor` / `Vault.githubTokens` and the `github` option of
  `Vault.forRun` (`server/vault.ts`), the GitHub part of `machineRunEnv` (`server/secrets.ts`), `githubToken` on the
  `switch` and `save_work` messages (`server/machineProtocol.ts`, `githubNetEnv` in `machine/daemon.ts`), the vault page
  (`GithubHealth` in `web/src/components/Vault.tsx`). Tests: `server/githubTokens.test.ts`, the GitHub cases in
  `server/vault.test.ts`.
- **The tokens are the ones sections 10 to 12 already carry:** `people/<person>/github-token` on the FFBox host, synced to
  the entry `vault-<person>-github` (`share: owner`, workers and standing agents on every machine). Nothing new to install
  on a machine, no second store.
- **Off until switched on.** One owner-only setting, `machines.githubFromVault`, per
  machine (true, false, or an object with `"*"` for the rest), `"*"` for the rest, and the machine id **`portal`** for the portal's own reads. Before w868 a GitHub entry went
  to every run it was granted to whether or not anything was switched on; now it goes nowhere until this is on. *Measured
  before the change:* this worker (w868, a lothsahn request on m3) had no `GH_TOKEN`, and `gh auth status` showed m3's own
  login (`bryding`, a `gho_` OAuth token), so no lothsahn GitHub entry was being handed out on m3. A Ben entry, if one
  exists, would stop being handed out at the deploy and Ben's runs would use the machine's login again, which on m3 is Ben's
  account anyway (a guess for the other machines: the w511 map has BEAST's gh logged in as Ben too).

### 13.1 Which credential each GitHub caller uses

| Caller | Before (all measured or read in the code) | With `machines.githubFromVault` on |
|---|---|---|
| A worker's or standing agent's `gh` and `git push` | the machine's own gh login (on m3: `bryding`) | the request person's `vault-<person>-github` as `GH_TOKEN`, plus the credential helper (section 3) |
| The daemon's push in `switch_branch`, and its push of a released worker's saved work (w656) | the machine's own login | that worker's person's token, sent with the `switch` / `save_work` message (`githubToken`); an older daemon ignores the field and uses its login |
| The daemon's fetch for a new sandbox, the base refresh, a branch handover's push (`placeAgain`) | the machine's own login | the daemon's own vault token (w11633, 13.9): no request is behind them |
| The portal's blocker watch: `ci:` and `pr:` gates (`gh pr view`, the Actions runs) | the portal's own gh login (D7) | on `portal`: the person of the first request waiting on that PR (its requester, or the configured person for unnamed work, section 10) |
| The portal's ledger sweep, intake's merged-PR reads, a sandbox's PR look, FFBox's PR summary | D7 | on `portal`: the system payer's token (work no request is behind) |
| The orchestrator-memory push and the public-repo check (`server/memoryGit.ts`, `server/publicGit.ts`) | D7 | on `portal`: the system payer's token (w11633). A memory push it is refused is made again on D7 while `machines.githubVaultOnly` is off |
| A project's cell (`cellMode`, w11565): its base clone's fetch, its memory push, every read of its own | none: a cell's account never gets a GitHub login, and its fetches failed with "could not read Username for 'https://github.com'" | always the cell's own vault, whatever `machines.githubFromVault` says: a GitHub App's token for the repository, else the system payer's `vault-<person>-github` (`server/portalGit.ts`, `GithubTokens.gitAccess`). It goes in the environment of the one git call that talks to GitHub. With no usable token the failure says so; no other login is lent |

**Where a rotated GitHub token is entered (w11565).** Each portal opens its own vault and nothing copies a GitHub entry from
the main portal to a cell, so a new `vault-<person>-github` goes, before the old one is revoked, into: the FFBox host's file
`people/<person>/github-token` followed by `fff-vm vault-sync` (section 12.4; that updates the main portal, and the host's
file wins over a value typed there), and Settings, Token vault on the page of every project whose cell holds an entry of that
name (`/p/<project>/`). An agent already running keeps the old token until it starts again.

### 13.2 The CI reads that failed since 2026-10-10 07:45Z, and the permissions each person's token needs

**What failed** *(measured: the ledger's unblock lines, e.g. w857 at 08:15, 08:32 and 08:49 UTC)*: "FF Factory could not read
CI on Final-Factory/FinalFactory#1371 for 15 min (its checks: GraphQL: Resource not accessible by personal access token
(repository.pullRequest.statusCheckRollup.nodes.0…", and the Actions-runs fallback "gh: Resource not accessible by personal
access token (HTTP 403)".

**Which token:** the portal's own gh login in the VM, D7 (`fffctl gh-login`, [portal-on-ffbox-host.md](portal-on-ffbox-host.md)),
a fine-grained token: every `ci:` read runs `server/blockerWatch.ts` `ghChecks` in the portal process with no `GH_TOKEN`
(code; the token's value is not visible to a worker, only its effect).

**What it lacks** *(sourced: GitHub, "Permissions required for fine-grained personal access tokens", read 2026-10-10)*:

- **Checks:** no fine-grained token can have it. The page has no "Checks" section at all, so the check-run nodes of
  `statusCheckRollup` are refused for every fine-grained token, D7's and the people's alike. This is permanent; `ghChecks`
  reads Actions runs instead (w829).
- **Actions: Read** on Final-Factory/FinalFactory: `GET /repos/{owner}/{repo}/actions/runs` is listed under "Actions"
  (read), and that call is the one answering 403. D7 was made with "read access to the repos the portal queries", which
  covers Pull requests and Metadata (its `gh pr view` of the state works) but evidently not Actions.
- *Why from about 07:45Z (a guess):* w846 (merged 04:33Z) made `ci:` gates the way every worker waits for CI; the portal
  deploy that carried it put many such gates on the watch from the morning on. The token itself was probably never able to
  read Actions runs.

**Fixing D7 now, without the switchover** (lothsahn, if he wants it before the person tokens): on github.com, the D7 token's
account → Settings → Developer settings → Fine-grained tokens → the portal's token → Edit → Repository permissions →
**Actions: Read-only** (and **Commit statuses: Read-only**) → Update. Editing keeps the same token value, so nothing in
the VM changes. If the organization requires approval for fine-grained tokens, an owner approves the change first.
Alternatively, the switchover below puts the portal's reads on the person tokens, which have Actions read.

**Until then (w889).** Ben, 2026-10-10: "Yes fix it", after every PR that day waited the 15-minute fallback. Two changes in
the portal, neither a token change:

- **A third reading, the merge state** (`mergeStateCi`, `server/blockerWatch.ts`). When checks and Actions runs are both
  refused, `ghChecks` reads the PR's REST `mergeable_state` (Pull requests: read, which D7 has). GitHub calls a PR
  `unstable` while a check is pending or failing and `clean` once all pass *(measured 2026-10-10 with a token that reads
  everything: #1393 with "Test in editmode" in progress, `unstable`; #1387 with every check done and green, `clean`)*. So
  `clean` after `unstable` on the same head commit is a green finish, and its wait clears at the next read (within about
  4 minutes). A PR seen `clean` without an `unstable` before it (checks not started yet) is not taken for green. Running and
  failed CI both read `unstable`, so a red CI still waits the 15 minutes. *Not measured:* that GitHub gives a token without
  Checks or Actions the same `mergeable_state`; the health check below shows what the live token gets.
- **A loud health check** (`server/ciReadHealth.ts`). At start (after a minute) and every 30 minutes the portal reads CI on
  the game repo's newest PR with the credential the watch uses for work no request is behind (D7, or the system payer's
  token with the `portal` switch on), and records the best it reads: `checks`, `actions`, `merge-state` or `none`. Below
  `actions`: a `WARNING: GitHub CI reads (w889)` line in `system_status` with GitHub's words and the fix, a dashboard banner
  for everyone ("FF Factory cannot read CI on pull requests."), and a `[host]` notice to the dispatcher plus the host
  notification, once when it turns bad and once when it recovers. Tested in `server/ciReadHealth.test.ts`.
- **The fix, in one line:** the portal's D7 token, on Final-Factory/FinalFactory: **Actions: Read-only** (Pull requests:
  Read-only and Metadata: Read-only, which it has); Commit statuses: Read-only is optional. Checks cannot be granted to a
  fine-grained token. Edit the token in place on github.com; its value stays, so nothing goes into the VM.

**One permission set per token.** A fine-grained token has one list of permissions for all the repositories it is given;
"repo by repo" is which repositories to select. **The requirements are lothsahn's** (2026-10-10, w904): "Give it these repo
permissions: Actions (RW), Artifact metadata (RO), Commit statuses (RW), Contents (RW), Discussions (RW), Issues (RW),
Metadata (Required), Pull requests (RW), Workflows (RW). And these organizational permissions: Self-hosted runners (RO). As
we find more permissions we need, please add them to the requirements". In code they are one list,
`shared/githubRequirements.ts`; `server/githubTokens.test.ts` fails when this table and that list disagree. The probe
(13.3) checks every token against them, and a dashboard banner asks for the token to be updated when one is missing
(13.6). **A worker that GitHub refuses (403, "Resource not accessible") for a permission or repository not listed here adds
it to `shared/githubRequirements.ts` and this table in a pull request, and says so in its report** (the evidence-gate lesson
"github-403-adds-a-requirement").

| Setting | Value | Why (sourced from GitHub's permissions page unless said) / how its read half is probed |
|---|---|---|
| Resource owner | **Final-Factory** | every required repository is the organization's |
| Repository access | **All repositories**, or select the list below | |
| Actions (repository) | **Read and write** | read runs, jobs and logs; re-run a failed job (`POST …/actions/runs/{id}/rerun`, write). Probe: `GET /repos/{repo}/actions/runs` |
| Administration (repository) | **Read-only** | ffu only, for its repo-level self-hosted runners: ffu's CI wait lists them (`server/blockerWatch.ts` `awayNow`; w5928, measured 2026-11-25: 403 with `X-Accepted-Github-Permissions: administration=read` without it). Probe: `GET /repos/Final-Factory/ffu/actions/runners` |
| Artifact metadata (repository) | **Read-only** | artifact storage and deployment records. Probe: `GET /orgs/Final-Factory/artifacts/{digest}/metadata/storage-records` with a made-up digest: 404 counts as allowed, 403 as refused *(measured with a token that may read: 404)* |
| Commit statuses (repository) | **Read and write** | the status part of a PR's checks (`GET …/commits/{ref}/status`). Probe: that, on `HEAD` |
| Contents (repository) | **Read and write** | `git push`; merging a PR (`PUT …/pulls/{n}/merge` is listed under Contents, write). Probe: `GET /repos/{repo}/commits` |
| Discussions (repository) | **Read and write** | GitHub's REST has no Discussions endpoints (none on the permissions page). Probe: GraphQL `repository.discussions` |
| Issues (repository) | **Read and write** | PR conversation comments go through `…/issues/{n}/comments`; issues themselves. Probe: `GET /repos/{repo}/issues` |
| Metadata (repository) | **Read-only** | required by GitHub for any repository. Probe: `GET /repos/{repo}` (404: the repository is not selected) |
| Pull requests (repository) | **Read and write** | create, edit, comment on and read PRs (`POST …/pulls`). Probe: `GET /repos/{repo}/pulls` |
| Workflows (repository) | **Read and write** | pushing a commit that changes `.github/workflows/`. Write only: nothing to probe |
| Self-hosted runners (organization) | **Read-only** | the organization's runners (BEAST's and the ffbox runners). Probe: `GET /orgs/Final-Factory/actions/runners` |
| Checks | not offered | GitHub has no Checks permission for fine-grained tokens: `gh pr checks` cannot work with one |
| Expiration | the longest offered; write the date down | the vault page shows it from GitHub's `GitHub-Authentication-Token-Expiration` header; the banner warns 14 days before |

**Not checked:** the write half of every "Read and write" permission, and Workflows, which is write only. Reading them would
mean writing, so the probe does not try, and the banner says which ones it could not check.

The required repositories (config `vault.githubRepos`, default these eleven, lothsahn's list) *(what FF Factory does in each:
measured from `gh repo list Final-Factory` and the repositories named in this repo's code and the worker briefs)*:

| Repository | What FF Factory does there | Needed |
|---|---|---|
| Final-Factory/FinalFactory (internal) | workers push branches, open and merge PRs into master, read and re-run CI; the portal reads PR states and CI | required |
| Final-Factory/ff-factory (public) | workers' PRs to this portal, merged on green; the ledger sweep reads its PRs | required |
| Final-Factory/final-factory-agents (public) | skills and lessons (`publish-skills`) | required |
| Final-Factory/ffbox (private) | workers push fixes to ffbox master one at a time (w857's brief), read its code | required |
| Final-Factory/finalfactory-agent-kit (public) | the players' HowToPlay (`learnToPlay`) | required |
| Final-Factory/ff-marketing (private) | marketing skills' work | required |
| Final-Factory/ff-orchestrator-memory (private) | the orchestrators' memory (the portal's D7 push) | required |
| Final-Factory/KNN (internal) | the game's KNN package (lothsahn, w904) | required |
| Final-Factory/ffu (private) | workers read its code and CI; the portal reads its CI (w2894); created 2026-11-01 (w2898) | required |
| Final-Factory/Facepunch.Steamworks (public) | the game's Steamworks fork (lothsahn, w904) | required |
| Final-Factory/ff-factory-private, multiplayer-community-contributions, nevergames-website | none found in this repo's code or briefs | no ("All repositories" covers them anyway) |
| Final-Factory/FinalFactoryModTemplate (public) | the mod template (game repo `CLAUDE.md`, "Modding"); moved from bryding/ into the organization (w1650), where a vault token's push and pull request worked | required |
| Lothsahn/* | personal repositories | **cannot**: a fine-grained token has one resource owner. With `GH_TOKEN` set, gh and git use only it, so work on these fails with the person token; such work needs a run without the switch (its machine `githubFromVault` off) |

### 13.3 Selection, fallback, expiry

- **Whose token:** the same person as the Claude token (section 10): a request's requester, the configured person for
  intake, FFBox and nightly work nobody named (`vault.unattributed`), else the system payer. A worker's run, the daemon's
  push for it and the portal's reads of its gates all name that person. Request-less portal reads use the system payer's.
- **Which entry:** the person's own GitHub entry, then one shared with anyone (`share: anyone`, by name); never another
  person's own (`share: owner`), as for every vault entry (`eligible`).
- **None usable** (no entry, disabled, refused, expired): the caller keeps the credential it had before (the machine's
  gh login, D7 for the portal), and `system_status` says so ("no usable vault GitHub token for a workers run on m3 for
  sam", 24 hours); with `machines.githubVaultOnly` on, the call fails instead (13.9). Not held, unlike a Claude pool: a GitHub token has no capacity to
  wait for, and the fallback is what ran until now. *Decision (reasoned):* holding a person's work until a token is rotated
  would stop every push for a typo; the alert is enough while the machine logins stay.
- **401 (bad credentials, revoked, expired):** the portal's own call that got it is made again on D7 at once (13.9: only while `machines.githubVaultOnly` is off); the token is
  marked "not used" and no run, push or read gets it until it is rotated (a new fingerprint) or the next probe passes.
- **403 "Resource not accessible by personal access token":** a permission the token lacks. The portal's read is made
  again on D7 and the token's last error names the call; the token stays in use (other calls may be allowed). A refused
  `statusCheckRollup` is expected for every fine-grained token and is not recorded.
- **Expiry:** read from GitHub's `GitHub-Authentication-Token-Expiration` header at each probe *(sourced:
  composer/composer#11688 reads the same header for `composer diagnose`; not measured, no fine-grained token was available
  here)*. Past it, the token is not used; 14 days before, the line turns amber ("rotate it soon").
- **Probe** (w904): at start, whenever the vault changes (a new or rotated token, within 5 minutes), every 6 hours, and at
  once on **Re-check now**. It reads `GET /user` (the GitHub account and id, and the expiry header; it needs no permission),
  the organization's Self-hosted runners and Artifact metadata reads, and, per required repository (config
  `vault.githubRepos`), each probe of 13.2's table. That is about 75 requests per token per probe, against GitHub's 5,000
  an hour. Write halves are not probed (that would mean writing), and no API a token can call lists a fine-grained token's
  permissions, so each read is a real request and its answer is the measurement. A read that gets no answer (a network
  blip) is not counted against the token.
- **The portal's own gh login (D7) is probed the same way** (w904), through `gh api -i` and `gh api graphql` as the portal's
  user: gh reads its own credential, so the portal never handles the value. It is listed as "the portal's own gh login
  (D7)", with its own banner for the owners.

### 13.4 Attribution: what changes when a person's token pushes

- **Commit authorship follows the request's GitHub person (w10192):** each worker process receives `user.name` and
  `user.email` via `GIT_CONFIG_*` (`gitIdentityEnv`, w3093) and `workerIsolation` (`GIT_CONFIG_GLOBAL`) set to the
  GitHub noreply identity fetched from `GET /user` on that person's own usable vault GitHub token:
  `<login> <<id>+<login>@users.noreply.github.com>` (login only — never a real name or private email address).
  Using git config rather than `GIT_AUTHOR_*` preserves original authors during `git rebase` and `git cherry-pick`.
  If a person has no known GitHub identity (no owned token or not yet probed), FF Factory falls back to the neutral
  noreply identity `FF Factory <ff-factory@users.noreply.github.com>` (`NEUTRAL_GIT_IDENTITY`) and logs it rather than
  silently crediting another person; once probed, an idle worker restarts at its next turn boundary onto the real
  identity. Automatic / no-single-person commits (orchestrator memory backups, standing agents, save/rescue commits)
  likewise use neutral `users.noreply.github.com` identities.
- **PRs and comments do:** a PR a worker opens, a comment, a review or a merge is by the token's account. Today all of it is
  m3's or BEAST's login (measured on m3: `bryding`, for lothsahn's requests too); after the switch lothsahn's requests show
  as Lothsahn (GitHub id 10092359), Ben's as Ben.
- **Branch protection and required reviews:** nothing changes *(measured 2026-10-10, `gh api`)*. Final-Factory/FinalFactory
  (w1137 retires `develop`; this is the state before.) `develop` has only the ruleset "Protect master and develop from rewrites" (no deletion, no force push, no bypass actors) and
  no required reviews or checks; `master` requires a PR with 0 approvals, linear history and resolved conversations;
  ff-factory `main` is unprotected and has no rulesets. No rule depends on who authored the PR.
- **FFBox reads comments by author, and lothsahn is its GitHub operator** *(sourced: Final-Factory/ffbox at 162c44c,
  `scripts/ffwatch.py` `is_github_operator`, `take_review_trigger`, `take_feedback`; `config.md` "operators")*. A pull request
  comment or review by GitHub id 10092359 is taken as lothsahn's own instruction: a `#codereview` / `!codereview` trigger starts
  a review, and any comment on a PR FFBox opened (`ffbox/` branches) or is already in starts a feedback run, billed to his
  subscription. With his token, a worker's comment on such a PR would do that. FFBox does not look at who authored a PR
  (searched `scripts/` for pull-request author reads: none). So a worker with a person's token is told in its brief to post
  no comment on FFBox's PRs unless the person asked for it. **This is the one real fork (13.7).**
- **Merging FFBox's PRs** (w860, w862) is unchanged: FFBox sees the merge and posts its notice itself, whoever merged.
- **`gh pr checks` stops working for workers on a person's token** (no Checks permission for fine-grained tokens): the brief
  tells them to read CI with `gh run list --commit <head sha>` and `gh run view`.

### 13.5 Machines

Nothing to install. The token reaches a worker in its launch spec (`spec.env.GH_TOKEN`), and the daemon's pushes in the
`switch` or `save_work` message, over the authenticated daemon link, as Claude tokens do (section 3): never on disk, never
in chat, redacted from transcripts and logs by pattern and by value (`addSecretValues`, the daemon learns a pushed one before
use). A daemon from before w868 ignores `githubToken` and pushes on its own login; its workers get the token anyway (the
spec is old). The daemon's own fetches have a vault token
too, and a machine's own gh login is only the log-only fallback of 13.9: it is neither reported nor asked for.

### 13.6 The banner, the vault page and system_status

**The banner (w904).** lothsahn (2026-10-10): "Can you please build checks that if the necessary repos and permissions aren't
present, a banner appears at the top asking for the github token to be updated?" When a token lacks anything of 13.2, or is
refused (401), expired or within 14 days of its expiry, a banner "A GitHub token needs updating." is at the top of the
dashboard for **the token's own person and every owner** (the portal login's for the owners). It names the token
(`vault-<person>-github …abcd`, and its GitHub account), what it lacks ("Final-Factory/ff-marketing: not selected";
"Actions: read refused on FinalFactory"; "Self-hosted runners (organization Final-Factory): read refused"), the fix (edit the
token on github.com, Repository access and Permissions; its value stays, so nothing changes in the vault) and the
permissions it could not check (the write halves). Its **Re-check now** button probes every token and the portal login at
once (`POST /api/github/recheck`, anyone signed in, at most every 30 seconds); the banner clears by itself on the next
probe that finds nothing missing. Closing it hides it until its text changes.

**A rate limit is not a missing permission (w1186).** On 2026-10-13 about 00:47 UTC GitHub's rate limit on lothsahn's account
(403 "API rate limit exceeded for user ID 10092359") refused the probe's Artifact metadata and Self-hosted runners reads and
the banner said "read refused", and lothsahn was asked to edit a token that had those permissions all along. The probe now
tells the two apart from the real answer's own headers and body, never from `gh api rate_limit` (it reported 5000 left all
night while real calls were refused): a 403 or 429 with `X-RateLimit-Remaining: 0` or a `Retry-After` (a secondary limit),
or any answer whose message says "rate limit exceeded" or whose GraphQL error is `RATE_LIMITED` (server/githubTokens.ts
`rateLimitOf`). A rate-limited read stops the probe where it is and **keeps the credential's last verdict** (what it lacked,
when it was read); nothing is counted as refused, no token banner and no `[host]` notice is raised for it, and the token is
still used. A separate banner **"GitHub is rate limiting us."** (kind `github-rate-limit`, for the token's person and the
owners, one per GitHub account since its tokens share one budget) names the token or tokens, the account, GitHub's words and
the reset time from `X-RateLimit-Reset` (or `Retry-After`); without one the credential is read again every 10 minutes. The
credential is not probed again before the reset, and the banner clears by itself on the first good call after it (the
probe's own, or any portal gh call that succeeds on that credential). The CI-read check (w889) keeps its last measurement
the same way. `system_status` shows `RATE LIMITED by GitHub (…)` on the credential's line.

**Also loud:** a `WARNING: GitHub token …` line per such token in `system_status`, and a `[host]` notice to the dispatcher
plus the host notification, once when a token turns bad (or what it lacks changes) and once when it has everything again.

**The vault page.** Each GitHub entry on Portal settings (Settings at the end of the project tab bar) → Token vault has a line under it: the GitHub account it acts as, its
expiry with the days left, what it lacks, when it was probed, its last use ("given to a workers run on m3 for lothsahn",
"CI on Final-Factory/FinalFactory#1372") and its last error; amber when it lacks anything. Below the list: where GitHub
tokens from the vault are on, the portal login's line, and **Re-check now**. Last use and last error live in the portal's
memory (empty after a restart until the next use).

### 13.7 Switchover for lothsahn

Nothing switches until he does it, and each step is undone by the matching rollback line. Before step 4, the only change
anyone sees is the new line on the vault page.

1. **Decide the fork (FFBox comments, 13.4).** Recommended: switch as below; workers are told not to comment on FFBox PRs.
   The other choice is to keep lothsahn's requests on the machine login for comments, which this framework does not split
   (a token is all of gh). Ask if a guard (refuse `gh pr comment` on `ffbox/` PRs for his token) is wanted on top.
2. **Make each token** (each person, on github.com, signed in as themselves): Settings → Developer settings → Personal
   access tokens → Fine-grained tokens → Generate new token, with the settings of 13.2. If the organization asks for
   approval, an owner approves it under Final-Factory → Settings → Personal access tokens → Pending requests.
3. **Install them on the FFBox host** (as root; the value is typed at a hidden prompt, never on a command line or in chat):

   ```bash
   sudo install -d -m 0700 /etc/fff-vm/secrets/people/lothsahn /etc/fff-vm/secrets/people/ben
   sudo bash -c 'umask 077; read -rs -p "lothsahn GitHub token: " t && printf "%s\n" "$t" > /etc/fff-vm/secrets/people/lothsahn/github-token'; echo
   sudo bash -c 'umask 077; read -rs -p "Ben GitHub token: " t && printf "%s\n" "$t" > /etc/fff-vm/secrets/people/ben/github-token'; echo
   sudo fff-vm vault-sync                     # "added vault-lothsahn-github", "added vault-ben-github"
   ```

   Ben types his own at the second prompt (a shared tmux session), or hands it over outside chat (Cut-over, step 2).
   This needs the portal deployed with w868 (`sudo fff-vm ssh 'sudo fffctl update'`): on an older portal the entries would
   go to every run at once (the pre-w868 behaviour).
4. **Check before switching:** Portal settings (Settings at the end of the project tab bar) → Token vault, or `system_status`: each `vault-<person>-github` line shows the
   right GitHub account (lothsahn's has id 10092359), an expiry, and "reads ok on 7 repositories" (or names what is
   missing: fix it in the token's settings; a new or rotated token is probed within 5 minutes, a permission changed on the
   same token shows at its next probe, within 6 hours, or at once after a portal restart).
5. **Switch the portal's reads first:** `set_app_config machines.githubFromVault true machine: "portal"`. Check: the next
   `ci:` gate clears within about 4 minutes of its checks finishing, the log has no new `blocker watch: cannot read CI`,
   and the token's line shows "last used … (CI on …)".
6. **Switch one machine:** `set_app_config machines.githubFromVault true machine: "m3"`. Check with the next worker there
   for lothsahn: its brief has "GitHub: your gh and git push act as the token vault-lothsahn-github …abcd", `gh auth
   status` there shows Lothsahn, and its PR shows him as author. One for Ben's request shows Ben. Then m5, beast,
   lothdesktop, biscuit (or `true` without `machine` for all).
7. **Rotation later:** replace the host file, `sudo fff-vm vault-sync`; the new token is probed at once.

### 13.8 Rollback

`set_app_config machines.githubFromVault false machine: "<id>"` (or `"portal"`, or without `machine` for all): the next
process start, push or read uses the login it had before. Nothing else to undo: the tokens can stay in the vault, given to
nobody. To remove one for good: delete its host file, `sudo fff-vm vault-sync`, and revoke it on github.com.

### 13.9 Only the vault: `machines.githubVaultOnly` (w11633)

lothsahn: "We should only use GitHub from the vault". A computer's own `gh` login is its owner's, for their own use: nothing
signs it out, and nothing of FF Factory's needs it.

- **The daemon's own git and gh** (fetches, clones, clean-up's "is it pushed?" checks, rescue pushes, the bench script, the
  CI runner installer, the guard's pull request and public-repository checks) run on one vault token. The portal picks it per
  computer (`GithubTokens.daemonToken`): the person `vault.unattributed.intake` names (default `lothsahn`), else the system
  payer. It goes to the daemon as `own_github` after its hello and when it changes (looked at every minute and at each vault
  change), is kept in memory only, and reaches git as `GH_TOKEN` plus a credential helper (`machine/vaultGithub.ts`,
  `server/safeGit.ts` `setNetGitEnv`). It is never lent to a run. A project's child daemon gets its own project's, from that
  project's portal.
- **No usable vault token.** `machines.githubVaultOnly` decides, per computer or for all; its key `portal` is for the portal's
  own calls:
  - **off (the default): log only.** The computer's own login answers as before, and the log says once per kind of call what
    would have been refused. Each such line ends in `(log only, w11633)`: grep the daemon logs and the portal's journal for it.
  - **on: refused.** The call fails with "FF Factory has no usable GitHub token in its vault for this, …", its line ends in
    `(refused, w11633)`, and gh is given a placeholder token so it never looks in the keyring. Public repositories still
    fetch: git asks for a login only after a 401.
- **Switching it on:** first a day with no `(log only, w11633)` line on that computer, then
  `set_app_config machines.githubVaultOnly true machine: "<id>"`. Back: `false`; it takes effect within a minute.
- **Limits.**
  - The switch is not kept on disk, so a starting daemon is "log only" until its portal first answers, even with the switch
    on. Its git waits up to 30 s for that answer. What can wait longer does, so it never falls back over a late link: the
    bench script's fetch waits up to 5 min, and Windows' gh self-test for Low workers for as long as it takes; that test
    tries only the vault token. (LothLaptop's token came 91 s and 117 s after two starts on 2026-12-27 and 28.)
  - The daemon's git makes no second try on the computer's login when its vault token lacks a repository. The portal's own
    calls do, while the switch is off.
  - A project's child daemon with `childGithubMode` on lends no login whatever this switch says (docs/multi-project.md 3.2).
  - The ops worker's GitHub jobs run in the portal on the job's person's vault token (`ops_github`, w11641;
    [ops-worker.md](ops-worker.md#git-and-github-jobs-w1869)), so the switch's `portal` key covers them.
  - The deploy and set-up scripts take the vault's token first and keep the computer's login as a logged fallback (13.10).

## Decisions

1. **Sharing across people:** no. Each person's own tokens for their own work (lothsahn, 2026-10-06; section 10).
2. **Where the tokens and the key's spare copy live:** on the FFBox host under `/etc/fff-vm`, root only, not in the
   VM's daily backup (lothsahn, 2026-10-06; section 11).
3. **The workers' GitHub token:** one fine-grained token per person, scoped to the Final-Factory repositories
   (lothsahn, 2026-10-06), in place of w511's single workers' token.
4. **Entries made in the VM are copied to the host every night** (lothsahn, 2026-10-09, w749; section 12): root to root, a
   person's file is only created, the host file wins a conflict, the ops worker and the portal have no way to a value.
5. **The right person's GitHub token for each request** (lothsahn, 2026-10-10, w868: "I'd like the right token to get used
   based on whether a request is Ben or lothsahn"): workers, the daemon's pushes for them and the portal's reads, behind
   `machines.githubFromVault`, off until he switches (section 13).

## Cut-over

In order. Nothing here runs until lothsahn says so; each person puts in their own tokens, on the FFBox host, never
through chat. It assumes the portal runs in the VM (w508's cut-over) and this change is on `main`.

**1. The portal and the scripts** (lothsahn, on the FFBox host):

```bash
cd /opt/ff-factory && sudo git pull
sudo deploy/vm/host/install.sh --guest-only          # new fffctl, fff-portal.service, fff-backup; the VM's vault key; fff-vm vault-sync; and, since w744, the host's fff-vm and vault.sh
sudo fff-vm ssh 'sudo fffctl update'
sudo fff-vm ssh 'sudo fffctl status'                 # until the release is main's newest and /api/health answers
sudo fff-vm ssh 'sudo fffctl vault list'             # "key: loaded"
```

**2. Each person's tokens** (each person makes their own; lothsahn or Ben puts them on the host as root):

- **Claude:** on any computer signed in to your claude.ai account, run `claude setup-token` and copy the token it
  prints.
- **GitHub:** github.com → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new
  token:
  - Resource owner: **Final-Factory**; Repository access: **All repositories** (or select the eleven of section 13.2);
  - Permissions: the list in section 13.2 ([GitHub tokens per person](#13-github-tokens-per-person-w868)): repository
    permissions Actions, Commit statuses, Contents, Discussions, Issues, Pull requests and Workflows: Read and write;
    Artifact metadata: Read-only; Metadata: Read-only (required); organization permission Self-hosted runners: Read-only;
  - Expiration: up to a year; note the date. If the organization requires approval for fine-grained tokens, an owner
    approves it under the organization's Settings → Personal access tokens.
- **Put them on the host** (`<id>` is your portal user id: `lothsahn`, `ben`). `bash -c`, not `sh -c`: on the host `sh` is
  dash, whose `read` has no `-s` ("read: Illegal option -s"). Each command reads the token from the
  terminal without echoing it, so it is never on a command line, in shell history or in chat:

```bash
sudo install -d -m 0700 /etc/fff-vm/secrets/people/<id>
sudo bash -c 'umask 077; read -rs -p "Claude token: " t && printf "%s\n" "$t" > /etc/fff-vm/secrets/people/<id>/claude-token'; echo
sudo bash -c 'umask 077; read -rs -p "GitHub token: " t && printf "%s\n" "$t" > /etc/fff-vm/secrets/people/<id>/github-token'; echo
sudo fff-vm vault-sync                               # "added vault-<id>", "added vault-<id>-github"; values never shown
```

Ben is not on the FFBox host: lothsahn runs the same commands there, and Ben types his own tokens at the hidden prompts
(the two can share one ssh session to the host, for instance with `tmux`), or Ben hands the two values to lothsahn
through a channel that is not chat (in person, or a password manager's share).

**2a. More than one Claude token for a person (w739):** the same, one file per token, in the pool folder (each its own
`claude setup-token` from a different Claude account, or the same account's second login):

```bash
sudo install -d -m 0700 /etc/fff-vm/secrets/people/<id>/claude-tokens
sudo bash -c 'umask 077; read -rs -p "Claude token (second): " t && printf "%s\n" "$t" > /etc/fff-vm/secrets/people/<id>/claude-tokens/second'; echo
sudo fff-vm vault-sync                               # "added vault-<id>-second"; values never shown
sudo fff-vm ssh 'sudo fffctl vault list'             # the pool section: both tokens, their state, meters and resets
```

From then on only the person's pool serves their runs (section 4). Since w1078 someone with no token in the vault has no
account: their runs do not start until `sudo fffctl vault add-claude <id>` (or a file above) gives them one.

**3. Check:** `sudo fff-vm ssh 'sudo fffctl vault list'` shows `vault-lothsahn`, `vault-lothsahn-github`,
`vault-ben`, `vault-ben-github`, each with its last four characters; within a minute the usage meters show
"vault-<id> …abcd" accounts.

**3b. The names before w748 carry over (w748).** The sync used to name the entries `host-<user>-claude`,
`host-<user>-claude-<name>` and `host-<user>-github`; lothsahn asked for shorter names that are not cut off on the
dashboard. Nobody enters a token again: after the portal is updated, `sudo fff-vm vault-sync` sends each file to
`fffctl vault put` under its new name, and `put` finds the old entry holding the same token and **renames** it (`fffctl vault
rename OLD NEW` does the same by hand): its id, token, owner, grants, meters and the sessions' last pick stay, so no pool loses a
token in between and nothing running changes. The answer says `renamed: vault-ben-1 … (was host-ben-claude-1)`. A sync
against a portal that cannot rename yet (it is not updated) warns `host-ben-claude-1 stays: its new name vault-ben-1 is not in
the vault yet`, changes nothing, and the next sync after `fffctl update` renames. An old entry still there beside its new one (its
file holds another token now) is removed. The old names are never removed while their file exists.

**3a. The pool works** (after the deploy and a `vault-sync`): `sudo fff-vm ssh 'sudo fffctl vault list'` ends with a "Claude
token pools" section, one line per token: its last four characters, its label (`pool:ok`, `pool:one-at-a-time`, `pool:held`, `pool:retired`,
`pool:exhausted`, `pool:reserved`, with ` priority` on the one a new job gets), its 5-hour and weekly percent with their resets, and how many agents ran on it at the portal's last save.
`system_status` has a "Claude token pool, <person>" line per person with the same, the agents running on each token, and
a verdict, plus a line per reserved credential ("the dispatcher's vault token vault-ben-2 …dAAA: weekly 41%, reserve 25% (5 days to
reset)…"). A token whose line says "no numbers yet" has not been polled: wait for the next poll (2 to 15 minutes).

**3c. The orchestrators on their own pool (w738; the only way since w1078).** Once a person's tokens are in, their orchestrator
starts on their pool at its next session start (a running one keeps its token until its process restarts, so restart them from
the dashboard or wait for the next idle stop), and the ops worker picks the pool of whichever person's orchestrator gave it the
job, at the start of every job. `system_status`'s "Claude account per agent" line says "every one a vault token", and each pool
line names the orchestrator's token. There is no setting for it any more and no rollback to a token file: a config from before
w1078 gets `claudeAccounts.orchestrator` written out as `"vault"` (the only value) by the portal's start, set or not, so an
older release rolled back to also finds them on their pools.

**4. Max's Discord token, for the posting machine only** (in the VM; unchanged):
`sudo fffctl vault add --kind env --env FFDISCORD_APP_TOKEN --name max-discord --share anyone --machines lothdesktop --file /tmp/d && shred -u /tmp/d`.

**5. Workers on the vault (every machine, since w1078).** There is nothing to switch on: a worker started on any machine for
lothsahn's request says "vault token vault-lothsahn …abcd" in its brief, and `gh auth status` there shows his token (where
`machines.githubFromVault` is on); one for Ben's request shows Ben's. Before w1078 lothsahn switched `machines.claudeFromVault`
on per machine (m3, m5, lothdesktop, beast); the portal's start removed that key.

**6. Retire each machine's own Claude logins** (section 6, step 5): nothing runs on them any more.

**The installed `fff-vm` and the installer's sync are one function (w744).** `sudo fff-vm vault-sync` runs
`/usr/local/lib/fff-vm/vault.sh`; `install.sh --guest-only` runs `vault.sh` from the checkout for its own sync. Until w744
`--guest-only` left the installed copy alone, so a host whose installed copy predated the pool (w739) added
`people/<id>/claude-tokens/<name>` with the installer and then removed those entries with `fff-vm vault-sync`, which did
not know the folder and read every `host-…` entry as one whose file was gone. Now every mode of `install.sh` (`--guest-only`
included) copies `lib.sh`, `pathwatch.sh`, `vault.sh`, `fff-vm.conf.example` and `fff-vm` to `/usr/local/lib/fff-vm` and
`/usr/local/sbin` (`install_host_scripts`, `deploy/vm/host/lib.sh`), so after any `git pull` and install run the two agree. A sync
never removes an entry whose file exists (a file that is not a token now is warned about and its entry stays), and a scan that
finds no token file at all while `host-…` entries exist removes none: `sudo fff-vm vault-sync --prune` says that every
person's files really are gone. Run `install.sh` from the clone you pull in (`git -C <clone> pull`), not from another one.

**Rotating a token later:** replace its file (step 2), then `sudo fff-vm vault-sync`. **Removing a person's:** delete
their files, then `sudo fff-vm vault-sync`; revoke the tokens where they were made.

**Rollback of the Claude accounts (w1078):** there is no setting that puts a role back on a host token, token file or login.
Rolling the portal back to a release from before w1078 is `fffctl rollback` (it puts FFBox's connector hash back into
config.json; [portal-on-ffbox-host.md](portal-on-ffbox-host.md)) and nothing else: the start kept the old config.json,
host token and token-file keys included, in the secrets folder as `config.json.before-w1078-<time>`, for a person to restore by
hand. A machine to cut off
entirely: `sudo fff-vm ssh 'sudo fffctl machine-credential revoke <id>'`.

## Runbook

**Add, rotate or remove a person's tokens:** the files under `/etc/fff-vm/secrets/people/<id>/` (`claude-tokens/`, `gemini-tokens/`, `github-token`), then
`sudo fff-vm vault-sync` (Cut-over, step 2). **Add a Claude token from the VM instead:** `sudo fff-vm ssh -t 'sudo fffctl vault add-claude <id>'`
(a hidden prompt); the nightly copies it to the host, or now: `sudo fff-vm vault-pull` (section 12). **Remove for good:** delete the
host file, then `sudo fff-vm vault-sync` (section 12.5).

**Antigravity (Gemini) sign-ins (w9697):**
- **Find:** `/etc/fff-vm/secrets/people/<id>/gemini-tokens/<n>` (0600, sealed bundle) and `<n>.meta` (0600, `type=gemini`, `kind=antigravity`, `share`, `roles`, `machines`), synced as `vault-<id>-<n>` (same slot scheme as `claude-tokens/`). List in the VM with `sudo fffctl vault list` (shows `type gemini`, share, and coordinator pin).
- **Add:** sign in through Portal settings → Token vault → "Sign in a Google account (Antigravity CLI)" (or `/agy-sign-in/<id>`). The nightly copy copies it to `people/<id>/gemini-tokens/<name>` + `<name>.meta`, or run `sudo fff-vm vault-pull` on the FFBox host now.
- **Rotate:** sign in again through Settings → Token vault (Google OAuth refreshes are also rotated automatically by the portal); `sudo fff-vm vault-pull` / nightly updates the host file and keeps `<name>.prev`. To change grants (`share=anyone` vs `owner`), edit `<name>.meta` and run `sudo fff-vm vault-sync`.
- **Remove:** delete `/etc/fff-vm/secrets/people/<id>/gemini-tokens/<name>` (and `<name>.meta` / `<name>.prev`), then `sudo fff-vm vault-sync`, and revoke the sign-in in Google Account settings.

**Any other secret** (in the VM): `sudo fffctl vault add … --file FILE`, or Portal settings (Settings at the end of the project tab bar) → Token vault → Add a token
(owners only). The value is never shown again. `sudo fffctl vault rotate <name> --file FILE` replaces it; runs started
from then get it.

**Change who gets an entry:** `sudo fffctl vault grant <name> [--machines m3,m5|*] [--roles workers,standing]
[--owner ID] [--share owner|anyone] [--enable|--disable]`. A `host-…` entry's grants are reset by the next
`vault-sync`.

**Enroll a machine** (a new one, or after a revoke):
1. In the VM: `sudo fffctl machine-credential issue <id> --out /tmp/<id>.cred`. It is written to that file (0600) and
   never printed; a daemon still on the credential before it is dropped within 20 s.
2. Move the file to the machine and give it to the worker installer (w513, [worker-install.md](worker-install.md)):
   `-CredentialFile` on Windows, `--credential-file` on a Mac. It goes into the root's `secrets/machine-token`. Delete
   the file in the VM and on the machine. (A machine still deployed by `add_machine` gets its own credential that way.)
3. The machine's daemon connects; `list_machines` shows it online.

**Cut a machine off:** `sudo fffctl machine-credential revoke <id>` (or ✕ beside it in the dialog). Its link drops
within 20 s; its sandboxes and sessions stay for when it is enrolled again.

### 13.10 The deploy and set-up scripts (w11642)

The scripts that deploy the portal and set a portal or a project up run beside a portal that may be down, so they open its
vault themselves (`server/deployToken.ts`, read-only) and take the token of the person of 13.9: the one
`vault.unattributed.intake` names, else the system payer. Each GitHub call is one *step*: `githubStep` (`server/githubStep.ts`)
in TypeScript, `github_step` (`deploy/vm/guest/lib.sh`) in the VM's scripts, `GitHubStep` in `scripts/update-steps.ps1`.

| Script | Steps |
|---|---|
| `fff-update` (the VM's portal deploy) | `app: first clone`, `app: fetch into the first clone`, `app: clone again`, `app: fetch into the new clone`, `app: fetch` |
| `fff-base-refresh`, `fffctl base-clone` | `base: fetch`, `base: first clone` |
| `scripts/update-steps.ps1` (a portal on Windows) | `portal: look for the new name`, `portal: git fetch`, `portal: git pull` |
| `scripts/instance/update-all.ts` | `<instance>: git fetch`, `updater: git fetch` |
| `scripts/instance/new.ts` | `new instance: clone ff-factory`, `new instance: clone the project's base` |
| `server/setup.ts` | `setup: clone the base`, `setup: fetch the base`, `setup: check out the base` (LFS) |

**A deploy never depends on the vault.** A step runs with the vault's token first. When there is none (vault locked,
unreadable, damaged, slow over 20 s, no token, a release too old or too broken to read it), or the command fails with it, the
same command runs once more with the login the computer has. Both are logged, with the reason. `machines.githubVaultOnly`
(13.9) does not apply to these scripts: with it on and the vault locked, no deploy could bring the fix.

**The token is in the environment of that one git command only**: not in an argument, a file, a log line or a trace. The
script gets it from `deployToken.ts` over file descriptor 3; run by hand, that program prints no token.

**Reading a log.** Every line has `github login: <step>:` and ends in `(w11642)`:

| Line says | Meaning |
|---|---|
| `vault token <name …last4>` | GitHub asked for a login and took the vault's token |
| `no login asked for (a public repository); vault token … was ready` | GitHub asked for none. ff-factory is public, so `app:` steps say this |
| `FALLBACK to this computer's own login: <why>` | the vault token was missing, refused (`GitHub refused vault token …`) or the command failed with it. The next line says what then answered |
| `this computer's own login` | the fallback worked |
| `failed with this computer's own login too` | the step failed; the script's own error follows |

(The VM's scripts write "machine" for "computer".) In the VM: `journalctl -u fff-update -u fff-base-refresh | grep w11642`.
With `portal_logs`, search for `w11642` in two sources: `updater` for the `app:` steps and `base_refresh` for `base: fetch`
(`journal` does not include it).

A deploy starts with the scripts the deploy before it installed, then runs the new release's own `install.sh`, which fetches
once more with the new scripts. So the deploy that brought w11642 (2026-12-27, a3097fa) wrote one `app: fetch`: `FALLBACK …: no
current release that can read the vault`, since the release still running was older, then `no login asked for (a public
repository)`, so no login was used. From the next deploy on, `app:` steps can read the vault. They still prove little, as
ff-factory is public. The proof is `base: fetch`: the game's repository is private, so `vault token …` there means GitHub took
the vault's token. A portal with no base clone (`fffctl base-clone remove`) writes no such line.

**A new portal has no vault yet.** Its first clones say `FALLBACK …: first-time set-up: …` and use the login the computer has:
in the VM the one `fffctl gh-login` gives it (the installer asks for it, deploy/vm/RUNBOOK.md); elsewhere the person's `gh auth login`.
A public repository needs none. Then add a GitHub token on the new portal's Token vault page: every later step takes it by
itself. `scripts/instance/new.ts --vault-from <config.json>` takes the token of a portal already on this computer instead;
without a login for a private base, let `new.ts` finish, add the token, then run `FFSB_CONFIG=<config.json> node server/setup.ts`.

**A new use of a computer's own login fails `npm test`**: `scripts/deployLogin.test.ts` reads these scripts and lists the
allowed exceptions, each with its reason (`fffctl gh-login`, `scripts/republish-public.ps1`, ...).

**Taking the fallback out** is a later change, once a real deploy's log shows the vault token used and no `FALLBACK`. First-time
set-up must keep a way in without a vault.

## 14. Secrets in what the portal keeps, and the scrub (w1584)

A worker's failing test printed its vault GitHub token (`GH_TOKEN`, ff-factory PR #445, w1519). The value reached two places:
the model (the tool result) and Claude Code's own transcript on the worker's machine
(`~/.claude/projects/<cwd>/<session>.jsonl`), which nothing of FF Factory writes. Since then:

- **Tests never see a credential.** `npm test` and `npm run test:coverage` load `scripts/testEnv.ts` first (`node --import`),
  which deletes every variable named like one (`shared/secretShapes.ts` `SECRET_ENV`: `*_TOKEN`, `*_KEY`, `*_SECRET`,
  `*_PASSWORD`, `*_PAT`; a vault env-kind entry must have such a name, `envNameProblem`) or holding a token-shaped value.
  `scripts/testEnv.test.ts` plants fake tokens in the parent environment and checks no test process (or a process it
  starts) sees one.
- **Every store masks before it writes or sends.** Transcript events (`server/store.ts`), and now also session records and
  standing agents and delegations (`state.json`), work items (`work.json`: the log, DONE reports, `[needs you]` text, notes),
  every event a page hears (`emit`), push notifications, the daemon log, and text attachments on arrival (`.log`, `.txt`,
  `.json`, `.jsonl`, `.md`, `.csv`, `.yaml` up to 64 MB, kept under the SHA-256 of the masked copy). Search reads the
  transcripts, so it never had its own copy. Masking (`redactSecrets`, `redactValue` string by string): every value the vault
  holds, and the shapes `ghp_` `gho_` `ghs_` `ghu_` `ghr_` `github_pat_`, `sk-ant-…`, PEM private keys (whole or cut off),
  `ffm_`, `ffsb_`, `ffpv1_`, `tskey-`, age keys and Discord tokens, each to its last four characters
  (`github_pat_[redacted …yVC9]`). The GitHub shapes had a look-behind that let a token through after a JSON `\n` or a
  terminal colour code; that is gone.
- **The scrub** (`server/scrubSecrets.ts`) masks what is already on disk. The portal runs it over its data folder at start,
  once per `SCRUB_VERSION` (`<dataDir>/secret-scrub.json` records it), logging paths and counts. Its first
  log line gives the files and bytes to scan. Each finished file is noted in `<dataDir>/secret-scrub.progress`, so a scan
  stopped midway skips at the next start what it finished and has not changed since (w11540); JSON lines are read a few MB
  at a time, whatever the file's size. It reads and masks on a
  thread of its own (`server/scrubThread.ts`, w5613: on the portal's thread, scrub version 3 held the event loop up to 10 s
  over one big transcript); the portal's thread only swaps each masked file in, in one turn, keeping what was appended since
  the read (`commitScrubbed`). Its last line says how long the longest piece on the portal's thread took: the number to
  check after a `SCRUB_VERSION` bump. By hand:

  ```sh
  sudo fffctl scrub-secrets --dry-run   # counts only; the ops worker may run this one
  sudo fffctl scrub-secrets             # masks in place: the data folder and the portal account's ~/.claude/projects
  ```

  It prints one line per file that held secrets (`<path>: redacted N`, never a value), a total, and last `remaining: N`.
  `remaining: 0` means nothing is left. It never rewrites the vault, keys, logins, `vapid.json`, `config.json`, the
  attachment and upload stores, or the live `state.json` and `work.json` (the portal masks those itself at start), and leaves
  a file changed in the last two minutes (named; run it again). On a worker machine, with the release's checkout:
  `node server/scrubSecretsCli.ts --no-data --claude-projects ~/.claude/projects [--dry-run]`.

- **By value, whatever the name, in every common form** (w1688: a worker printed its environment through a filter of its
  own that hid only names with TOKEN, and `FFSTEAM_PASSWORD`'s value reached Claude Code's transcript in clear). A launch
  spec lists the variables the vault gave the run (`LaunchSpec.secretEnv`), and the daemon and the agent host learn those
  values (`addSecretEnv`) along with every `SECRET_ENV` name and token-shaped value; an older daemon goes by the names. The
  portal learns its vault's values, the vault key, the VAPID private key and its own secret environment. One regular
  expression masks each value as it is, URL-encoded (either hex case, `+` for a space), base64 and base64url of the bare
  value, and JSON-escaped, rebuilt only when the set changes: 0.5 ms per 180 KB of text with 10 values, 4.6 ms with 2,000,
  under 1 µs for a short event (measured on beast; the old per-value check took 42 ms at 2,000). A value under 8 characters
  (`MIN_SECRET_LENGTH`) is not masked by value, since masking every "1234" or "admin" would rewrite ordinary words, and its
  name is logged (`secrets: not masked by value, under 8 characters: …`); the vault refuses an env secret that short
  anyway. A value under 16 characters is masked without its last four. agent_transcript, search_transcripts' snippets and
  post_as_max's text are masked again as they are read or sent, and the agent host's own log too.
- **Claude Code's own transcripts, in place** (`server/cliScrub.ts`). The CLI writes every tool result to
  `~/.claude/projects/<cwd>/<session>.jsonl` (and tool-results files, subagents' transcripts) before FF Factory sees it.
  Each daemon, and the portal for its orchestrators, watches that folder and overwrites every known value, in all its forms,
  with a mask of the same length (`[redacted*****]`), so the line stays valid JSON, nothing moves and the CLI appending at
  that moment loses nothing; each agent temp folder's `claude` folder (background task output) is swept every 2 minutes.
  A value learnt that was not known is looked for in every file once (a GitHub App token minted just now is not). A daemon
  keeps which bytes were already searched for which values in `scrub-record.jsonl` in its folder (`server/scrubRecord.ts`,
  w11779), since its values are in memory only: after a restart it reads what was written since, and for a value an agent
  brings back, from where the search for that value ended. The record holds an HMAC of each value under the machine's
  credential, never a value; deleting it, or changing the credential, costs one full read. Each pass
  that masked something is logged by path and count, and a daemon's goes to the portal's clean-up log (`portal_logs`
  source cleanup, that machine, `"kind":"secret-scrub"`). `FF_CLI_SCRUB=off` turns it off (the tests).

What masking cannot reach: what the model already read (the value was in the tool result it was sent), and the second or so
between Claude Code writing a line and the scrubber masking it. A run's `GH_TOKEN` is in its environment by design (`gh` and the git credential helper read it), so `env` in a
worker's shell still shows it to the model; only keeping it out of the environment would change that.

## 15. Gemini credentials (w8013)

ben, 2026-12-04: "as a start to the migration from claude to gemini, can you add my google account to this portal so it can
eventually be used like the anthropic accounts". A vault entry of kind **`gemini`** holds one AI Studio API key (`AIza…`, 39
characters) made on a person's Google account, with that account's email beside it. It is stored, sealed and rotated like
any other entry (sections 2 to 4), and added the same way: Settings → Vault → kind "Gemini API key (Google account)", or
`fffctl vault add`. Only an owner adds one; a worker never sees or adds the value.

**Why an API key, not a Google sign-in** (w8013's research, 2026-12-04):

- Gemini CLI's "Login with Google" no longer serves free, Google AI Pro or Ultra (Google One) accounts since 2026-06-18; those
  moved to Antigravity CLI (`agy`), whose sign-in is interactive (sourced:
  https://geminicli.com/docs/resources/quota-and-pricing/). Its sign-in files can be held after all: section 16. The same page names an API key as the route for
  headless runs (`GEMINI_API_KEY`). A Google One subscription's quota therefore cannot be handed to a run the way a
  `claude setup-token` token is.
- Vertex AI needs a Google Cloud project, a billing account and a service-account key or ADC login: more to hold, no gain
  for one account (guess, from the Vertex docs; not tried).
- An AI Studio key bills its Google Cloud project per token. Gemini 4 Neon: $3 input, $15 output, $0.15 cached input per
  million tokens, batch half (sourced: https://aistudio.google.com/docs/pricing). Neon has no free tier; the paid tiers open
  at $100 and $1,000 of spend, and the published rate-limit page gives no per-minute figure for Neon (sourced:
  https://aistudio.google.com/docs/rate-limits).

**What the portal does with it today.** No run is given one: `eligible` in `server/vault.ts` is false for every `gemini`
entry whatever its roles and machines say, so `forRun` and the Claude pool are unchanged. `server/geminiAccounts.ts` checks
each enabled key at start, when the vault changes (a new or rotated key at once) and then once a day: it lists the models
the key sees (`GET /v1beta/models`) and asks `gemini-4-neon` for one word at low thinking (about 70 tokens, under a tenth of
a cent, measured 2026-12-04: 41 prompt, 2 output, 28 thinking tokens). The key goes in the `x-goog-api-key` header, never a
URL. The vault page shows the result under the entry, and system_status gives one line per key: the model that answered
(`modelVersion`), its service tier, the tokens, the Gemini 4 models visible, or a `WARNING:` with Google's error and, after a
429, the quota ids Google names.

**What Google does not expose** (measured 2026-12-04 on a 200 from gemini-4-neon): no plan, remaining quota, usage or reset
time for a key; a 200 carries no rate-limit headers. The limits are those of the key's project tier, on the AI Studio
project page, so the status line says that rather than a number.

**Next step toward running agents on it** (not built; ben chose the Antigravity CLI sign-in instead, section 16): a launch backend that runs one role's agent through Gemini CLI or
`agy` headless with the key as `GEMINI_API_KEY`. It touches `eligible`/`forRun` (hand a `gemini` entry to that backend's
runs only), `server/launch.ts` and `machine/agentHost.ts` (start a different CLI), `server/sessions.ts` and the transcript
store (another event format), the MCP servers (stdio for that CLI), `server/guard.ts`'s hooks, and `server/spend.ts`
(Gemini prices). w7970 holds the wider map.

## 16. Antigravity CLI sign-ins (w8013)

ben, 2026-12-05, on how Gemini should run: "i want to use the antigravity cli, like we use claude code, not api". So the
account is held as an **Antigravity CLI (`agy`) sign-in** on his Google AI plan, not a per-token API key. A vault entry of
kind **`antigravity`** holds the files `agy` writes when a Google account signs in, sealed like every other entry. The
section 15 `gemini` key kind stays: no run is given one, and it checks only keys that exist.

**The orchestration worker** (w11734) gets no part of a sign-in: its sandbox holds placeholders, and a proxy in the portal puts
the real token in ([ops-worker.md](ops-worker.md#on-claude-code-or-on-the-antigravity-cli-w11734)).

**How agy keeps its sign-in** (w8013's research):

- On macOS it keeps it in the Keychain (Windows: Credential Manager) and falls back to a token file when the keychain is
  locked or unreachable, a remote shell included; on Linux it skips the keyring when no D-Bus runs; token refreshes write to
  that file (sourced: `agy changelog`, 1.5.23). `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` forces the file (measured: the string is in
  the 1.5.23 binary; the portal sets it on every run).
- On Linux the files are `~/.gemini/antigravity-cli/antigravity-oauth-token` and `~/.config/antigravity/credential-user-scope`;
  copied into a container (mode 600) they worked for `agy --print`, so a sign-in moves between machines (sourced:
  https://github.com/harbor-framework/harbor/issues/4566). Not yet measured here across machines.
- agy has no `login` subcommand: run with no arguments in a terminal it asks "Select login method: 1. Google OAuth / 2. Use a
  Google Cloud project". When it sees a remote session (`SSH_CONNECTION` set), Google OAuth prints an accounts.google.com link
  (PKCE S256, offline access, `prompt=consent`, 7 scopes, redirect `https://antigravity.google/oauth-callback`); the person
  signs in, and the page shows a code to paste back (measured on m5, 2026-12-05; matches
  https://maude.pilotdev.fr/guides/antigravity-cli-on-a-server/). Without a terminal it answers "empty prompt", and it waits
  for answers to its terminal probes before drawing (measured).

**Signing in** (`server/agyAccounts.ts`, `AgySignIn`): Settings → Vault → "Sign in a Google account (Antigravity CLI)", a name
(e.g. `agy-ben`) and its owner. The portal runs `agy` in a pseudo-terminal (a small python3 relay; on Windows, pipes, below) in a fresh, empty HOME under
its data folder, with a minimal environment of its own (never the portal's), answers the probes, picks Google OAuth and shows
Google's link. The owner opens it, signs in with their Google account, and pastes the code into the page. The portal then
collects the token files agy wrote under `.gemini/` and `.config/antigravity/` (names holding oauth, token, credential or
secret; at most 8 files of 16 KB), seals them as one entry (`{"v":1,"files":{path:base64}}`, shared owner-only), deletes the
HOME and checks it at once. One sign-in runs at a time; it expires after 15 minutes. Only an owner can start one. The code and
the files are never logged or shown; agy's output is masked before it is kept.

**Started by the person's orchestrator, finished on one page** (w8013; ben, 2026-12-09: "I want to use, like, my ultra
subscription, just like we use the ultra subscription for Anthropic. So, please make sure there's a way to do that easily,
and ideally agentically, so I don't have to use the UI"). `portal_action` `POST /api/vault-agy/start` with `{name, owner}`
starts the sign-in, as the owner's click does, and answers `page`: `<publicUrl>/agy-sign-in/<id>`, a page of the portal's
own (`server/agySignInPage.ts`, no app bundle). The orchestrator hands the person that one link; it holds no secret (the
page reads the sign-in through the owner-only `GET /api/vault-agy/<id>` with the person's own portal cookie). On the page
the person presses "Sign in with Google", signs in, and pastes back what Google's page shows: the code, or that page's whole
address (`codeFromPaste` takes the `code` from it and refuses an address whose `state` is another sign-in's). The code
goes from their browser to the portal only, never through a chat, a ledger or a log; pasting it stays the person's
(`portal_action` refuses the code route). The page then shows the account, the model that answered and `agy usage`.

The page is opened on a phone as often as on a desk, and often in a browser that is not logged in to the portal (w8938).
Its card fits the screen. A person who is not logged in gets one link, "Log in to the portal", to the portal's login with
`?next=/agy-sign-in/<id>`; the login goes straight back to the page (`afterLogin`, `shared/afterLogin.ts`), which honours
that one path shape and nothing else, so `next` can send a fresh login to no other page, on this site or off it. A page
left open while the person logs in in another tab carries on when it shows again. A link whose sign-in is gone (a newer
one replaced it, the portal restarted, it expired) and a person who is no owner each get the page's own sentence, and a
link on to the portal, instead of the API's error text.

**Why one paste is left** (2026-12-09): the sign-in link's redirect is `https://antigravity.google/oauth-callback`, a page of
Google's, fixed by agy's Google client (measured on m5, 2026-12-05). Google sends the code to that page, in the person's
browser, and nowhere the portal can listen; the PKCE verifier that turns the code into tokens stays inside agy. That page
shows the code with a "Copy to clipboard" button and "Paste this code into your application to complete authentication"
(sourced: https://antigravity.google/oauth-callback). Google documents the same paste for a CLI on a remote machine, and no
device-code flow, loopback flag or token import (sourced: https://antigravity.google/docs/install/?tab=cli; a token import
was only proposed by a user, https://github.com/google-antigravity/antigravity-cli/issues/78). `AGY_ADC_AUTH` with gcloud
credentials is documented "for headless enterprise environments", a Google Cloud project, so a guess is that it bills the
project and not the Ultra plan: not used.

**Plan quota, not API billing** (2026-12-09). A Google OAuth sign-in runs on the Google AI plan's Antigravity quota: Ultra
has "The highest, most generous quota, refreshed every five hours", and a Gemini API key instead bills "directly at Gemini
Developer API pricing"; Workspace plans include none (sourced: https://antigravity.google/docs/plans?app=cli). Past the
quota, Pro and Ultra may spend bought AI credits, but only when the CLI's `useG1Credits` setting (or "Use AI Credits" in
`/config`) is on (sourced: https://antigravity.google/docs/cli/credits; agy's changelog: "a new `UseG1Credits` setting to
enable automatic credit usage"). The portal's HOMEs hold no agy settings, so it stays off (a guess that off is the default
from that wording; not measured). `agy usage` prints one row per quota limit, with the model group, limit, remaining and reset
time (sourced: https://antigravity.google/docs/cli/commands/usage, from 1.5.22); the docs do not say it names the plan, so
whether "Ultra" shows is measured at Ben's first sign-in. The section 15 API-key kind is left out of anything a person is asked
to do.

The portal runs the pinned agy 1.5.23 build (the one w8014 put on machines), downloaded into its data folder and checked by
SHA-256.

**On a Windows portal** (w8912: the Wingman instance portal runs on BEAST): the pinned `agy_cli_windows_x64.zip` holds one
`antigravity.exe`, opened with Windows' own `System32\tar.exe` (Git Bash's tar cannot read a zip) and kept as `bin\agy.exe`.
agy finds its home through `USERPROFILE` there, so the environment sets it, `HOME`, `APPDATA`, `LOCALAPPDATA` and `TEMP` inside
the private home, plus `SystemRoot`. There is no pty: the sign-in runs `agy acp --login` on plain pipes, which prints "Open
this link in a browser to log in with Google:", the link, and "Then paste the authorization code, or the full URL of the page
you land on, and press Enter:", reads one line ending in `\n`, and exits once signed in. It waits for the code with no time
limit (measured on LothDesktop, agy 1.5.23: still waiting at 100 s). `agy -p` would also print the link, but it gives up
after 60 s ("Error: authentication timed out"), which is too short for a person. A killed agy.exe keeps its home's files
busy until it has exited (EBUSY, measured), so a cancelled sign-in removes the home on its exit.

**What the portal does with it today.** Every config `usagePollMinutes` (default 15, the Claude accounts' poll; w9097, it was
once a day), at start, and on demand ("Check now" on the vault page), the portal restores each entry's files into a fresh HOME, runs `agy usage`, and
keeps what it shows (the plan and the quota lines) and the account's email; at sign-in it also asks the default model for one
word (`agy -p ... --output-format json`) and keeps which model answered. When agy refreshed the token, the new files replace
the sealed ones (a vault rotate). system_status shows one line per sign-in, or a `WARNING:` when agy says to sign in again.

**On the usage sheet** (w9018, w9069): the sidebar's "Computers & plan usage" sheet lists each sign-in as one more line of
Plan usage, after the Claude accounts and in their format ("agy-ben - weekly 17%, session 10%": the fullest quota group's
windows, red when one is full, yellow from 80%). Its hover is the accounts' card: its type ("Antigravity (Gemini) sign-in"),
whose sign-in it is, how many of the portal's agents run on it now (sessions whose account is `agy:<its fingerprint>`), per
quota group a session (5 h) and a weekly bar of the share used with its reset time, and when it was checked.
agy 1.5.23 prints the lines as "Gemini Models Weekly Limit Remaining 83% 2026-12-17T05:36:48Z" (measured: the hub's check of
agy-ben, 2026-12-11); `parseAgyUsage` turns remaining into used. A window it cannot read shows "unknown", and a sign-in with
no readable quota says why (not checked yet, the check failed, or no quota lines). The figures are as of the last check
(every `usagePollMinutes`); "Refresh usage" also runs every sign-in's check (`agy usage` only, no prompt), after the one
running if a check is under way. The email and the files never reach the browser.

**Live, as the Claude accounts** (w9097): whenever what the sheet shows moves (a check ends, at start, on its poll or on
Refresh usage; a sign-in is added, disabled or removed; an agent starts or stops on one), the portal sends open pages an
`antigravity` event over /ws with the whole list (`AppState.antigravity`'s shape, sent only when it changed), as it sends
`accounts` for the Claude accounts; a page that reconnects gets it in its `state`. A session on a sign-in names it in its
details ("agy-ben", hover "Antigravity sign-in: agy-ben") as one on a Claude account names that, and the orchestrator's
usage lines (system_status) list the sign-ins after the Claude accounts. Not the same yet, each waiting on a decision: no
out-mark when a run hits agy's quota (a Claude token is marked out and the pool moves on), and the pick of a person's
sign-in (vault.ts `agyFor`) reads neither quota nor its last check.

**Next step toward running agents on it** (not built): an agy runtime for one role. At launch it restores the entry's files
into the worker's HOME with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, runs `agy -p` headless, and writes refreshed files back.
It touches `eligible`/`forRun` (an `antigravity` entry for that runtime's runs only), `server/launch.ts` and
`machine/agentHost.ts` (start agy, not claude), `server/sessions.ts` and the transcript store (agy's event format), the MCP
config (agy's own), `server/guard.ts`'s hooks, and `server/spend.ts` (plan quota, not dollars). Two runs sharing one sign-in
may race on a refresh; that needs a lock or one sign-in per machine.

**One vault, one way for every subscription** (w9028; lothsahn, 2026-12-12, asking why the Gemini plan sat apart from
Ben's pool: "let's store both within the same vault and not have separate vaults. We can leave the \"all orchestrators on
Ben's neon\" for now, but let's change the storage so all subscriptions are stored in the same way"). What the code held
then (read, not guessed): an `antigravity` entry was already an ordinary entry of `vault.json`, in the same `VaultEntry`
shape as a Claude token, sealed with the same key and AAD (`ffvault1|id|kind`), with the same owner, share, roles and
machines fields, lent to cells by the same §17 push (w8912). No second vault or file ever held one. What set it apart was
how it was read: pools (`Vault.pools`, system_status, `fffctl vault list`) listed Claude tokens only, and
`orchestrator.agySignIn` took a bare entry name where `claudeAccounts` takes `vault:<name>` or `pool:<login>`. So:

- `SUBSCRIPTION_KINDS` (`claude`, `antigravity`) are a person's plan subscriptions, and `Vault.subscriptions()` lists each
  owner's enabled ones together, Claude first. `fffctl vault list` shows each person's Antigravity sign-ins under their
  pool, and system_status has one line per pool that holds one, marking the sign-in the coordinators run on. Metadata
  only: no value leaves the vault through either.
- `orchestrator.agySignIn` takes `vault:<entry name>`, `pool:<login>` (the oldest sign-in that person owns; never someone
  else's shared one) or the bare name. `Vault.agyForPin` reads it for every coordinator (`coordinatorAgyEnv`); since w11696
  that is the dispatcher and people on the portal pool, and a person who chose a pool runs on that pool's Google account.
- Nothing migrates: the live file needed no change, so the deploy rewrites no byte of it, and a rollback reads it as
  before (tested on a copy of the live layout, `server/vaultSubscriptions.test.ts`). The live setting stays `agy-ben`, and
  `agy-ben` keeps `share: anyone`. Routing is unchanged: every coordinator on Gemini still runs on Ben's sign-in, and a
  person's agy worker with no sign-in of their own still falls back to it (`agyFor`).
- Usage stays where each kind's check puts it: Claude's meters in `usage.json` by fingerprint, an Antigravity sign-in's
  `agy usage` lines on its check (`AgyAccounts`), which w9018 shows on the subscription panel. Both are keyed by the vault
  entry (its fingerprint or name), so the panel reads both from the one vault's list.
- Left as it was: H4's split (w8946) still puts `agy-ben` in one vault only. Each side refreshes its own copy, so two
  copies would race. A cell that needs it gets it through §17's lending, which carries both kinds.

**Host files under `people/<id>/gemini-tokens/` and `vault-<id>-<n>` naming (w9697).** lothsahn (2026-12-18): "Specifically I'd like them in `/etc/fff-vm/secrets/people/ben` like `claude-tokens`. Put it in a `gemini-tokens` folder" with metadata indicating type `gemini`, and "agy-ben should probably end up getting renamed `vault-ben-#`".
- **Layout:** `/etc/fff-vm/secrets/people/<id>/gemini-tokens/<n>` (`0600` in a `0700` folder) holds the sealed bundle JSON, and `<n>.meta` (`0600`) holds `type=gemini`, `kind=antigravity`, `share`, `roles`, and `machines` (for Ben's shared sign-in: `share=anyone`, `roles=workers,standing`, `machines=*`). It syncs as `vault-<id>-<n>` using the next free slot number `<n>` that no Claude or Gemini entry holds (`vault-sync` refuses any slot collision with `claude-tokens/`). The `type=gemini` metadata (and `kind: antigravity` in `vault.json`), not the entry name, distinguishes Gemini sign-ins from Claude tokens.
- **Sync, nightly copy, refresh, removal, rebuild:** `vault-pull` / `nightly_vault_copy` copies any owned `vault-<id>-<n>` `antigravity` entry from the VM into `people/<id>/gemini-tokens/<n>` + `<n>.meta` (updating `<n>` and keeping `<n>.prev` when `agy` refreshes its OAuth token in the VM, without clobbering `<n>.meta` or raising a conflict alert). `vault-sync` pushes `people/<id>/gemini-tokens/<n>` with its `.meta` grants (`fffctl vault put --kind antigravity`), restores it into a rebuilt VM, and removes it from the VM when the host bundle file is deleted (tracked in `vault-synced`). Pre-rename entries (e.g. `agy-ben`) back up safely to `vault-extra/agy-ben/`, are never deleted mid-migration, and are skipped (never double-restored) once renamed under `people/<id>/gemini-tokens/<n>`.
- **Cell lending & usage/spend continuity:** `Vault.syncFromHub` propagates a hub rename (`agy-ben` → `vault-ben-<n>`) to lent cell entries by `fromHub.id`, and `QuotaCalibrationStore.recordSample` merges prior `agy-ben` samples and aliases into `vault-ben-<n>` on the first poll so usage meters and spend history stay joined.
- **Migrating and renaming `agy-ben` → `vault-ben-<n>` on the FFBox host (root; copy-first, zero-loss order):**
  1. Install updated host scripts and the periodic `fff-vm-vault-pull.timer` unit, then back up `agy-ben` from the VM before changing anything (keeps `vault-extra/agy-ben/` as the untouched pre-migration backup):
     ```bash
     cd /opt/ff-factory && sudo git pull
     sudo deploy/vm/host/install.sh --host-only --yes # installs updated vault.sh, fff-vm, and fff-vm-vault-pull.timer (every 120s)
     sudo fff-vm vault-pull                          # backs up agy-ben to vault-extra/agy-ben/ (verified by SHA-256)
     ```
  2. Pick the next free `<n>` for `ben` across all `vault-ben-*` entries (e.g. `4` if `vault-ben-1..3` exist; never collide with a Claude entry), temporarily point `orchestrator.agySignIn` to `"pool:ben"` (or update it immediately after rename), rename `agy-ben` in place, and pin `orchestrator.agySignIn` to `"vault:vault-ben-<n>"`:
     ```bash
     sudo fff-vm ssh 'sudo fffctl vault list --names'   # pick next free <n> for ben
     # Set config orchestrator.agySignIn to "pool:ben" (zero-gap during rename) via set_app_config
     sudo fff-vm ssh 'sudo fffctl vault rename agy-ben vault-ben-<n>'
     # Set config orchestrator.agySignIn to "vault:vault-ben-<n>" via set_app_config
     ```
  3. Pull `vault-ben-<n>` into `people/ben/gemini-tokens/<n>` + `<n>.meta`, verify SHA-256 fingerprint matches both the VM manifest and `vault-extra/agy-ben/value` (never print the secret), and run `vault-sync` + `vault list` while keeping `vault-extra/agy-ben/` untouched:
     ```bash
     sudo fff-vm vault-pull
     sudo sh -c 'tr -d "[:space:]" </etc/fff-vm/secrets/people/ben/gemini-tokens/<n> | sha256sum | cut -c1-12'
     sudo fff-vm ssh 'sudo fffctl vault export --manifest' | awk -F'\t' '$1=="vault-ben-<n>"{print $1,$2,$4,$5,$8}'
     sudo cat /etc/fff-vm/secrets/people/ben/gemini-tokens/<n>.meta
     sudo fff-vm vault-sync                          # keeps vault-ben-<n> unchanged; skips vault-extra/agy-ben without double-restore
     sudo fff-vm ssh 'sudo fffctl vault list'        # verify vault-ben-<n> shows type gemini, shared with anyone, coordinators
     ```
  4. Confirm a Gemini run starts and succeeds on `vault-ben-<n>`. If any step above fails, stop immediately with both copies intact and report.
  5. **Only after** that Gemini run succeeds, remove the pre-migration `vault-extra/agy-ben` backup:
     ```bash
     sudo rm -rf /etc/fff-vm/secrets/vault-extra/agy-ben
     ```

## 17. Claude sign-ins lent from the main portal to project cells (w8926)

**Now (w10805, w10948).** Lending is **on by default for every project** with a cell, whoever owns the project (ben,
2026-12-23: the shared pool serves every project, with an opt-out per project and per owner):

| Entry | Goes to | Serves there |
|---|---|---|
| `share: anyone` | every project | everyone in it |
| `share: owner` | only projects where its owner holds a role (owner or member) | everyone in it (on the hub: its owner, and whoever's pool setting names them) |

**Lending is what lets a project's members use an account** (ben, 2026-12-23: anyone invited to a project "can use the
pool"). `share` still decides which projects an entry reaches, and who may use it on the hub. In the cell, an entry with
`fromHub` serves any member (`servesPerson`, `server/vault.ts`), and only for work in that project. Switching the lending off
removes the entry from the cell with the next push, so its members stop there: a new session is refused, and a
person's orchestrator or worker already running on it (`Vault.gone`) is stopped between turns; a turn under way finishes. So an owner who joins another project lends
their `owner` entries to its members by default: they switch that project off to keep them out.

**A rotated entry is the same account (w11675).** A process keeps the key of the value it started with (`SessionInfo.account`),
while the entry gets a new value by itself whenever the hub's quota check saves Google's refreshed sign-in, and a cell gets it
with the next push. Each entry therefore keeps the fingerprints of its earlier values (`former`: hash prefixes, at most 2000,
in no listing), and every comparison of a process with an entry goes through `Vault.currentKey`, `keyNow` or `accountEntry`,
never through `fingerprint` alone. So a rotation restarts nobody; removing or disabling the entry, ending its lending, or a
Google sign-in no longer shared with the person still does, between turns. A process on an earlier value restarts on the new
one only after a turn was refused. Changing the entry's email makes it another account: its earlier values are forgotten.

Three things take an entry out: its **owner's own switch** for that project (any project, one they hold no role in included), the
**admin's limit** on the project (`ProjectRecord.pool`: `off`, or an `allowlist` of entry names), and, for a cell on another
machine, the entry's **machines** grant. The rest of this section is how it works, and why it was built.

ben, 2026-12-09 (w8926): an owner signs in to Claude once, on the main portal (the hub), and each project cell they own runs
their orchestrator and workers on that account, with no token pasted into the cell's vault.

**Antigravity CLI sign-ins go the same way** (w8912, 2026-12-10). An owner's enabled `antigravity` entries (section 16, a
Google sign-in for agy) are lent with their Claude entries, by the same switch: `LentClaude.kind` is `antigravity` (absent
means `claude`, so an older hub's push reads as before), the cell checks the bundle as `agyBundleProblem` does (up to
`AGY_BUNDLE_MAX`, where a Claude token keeps its 4096 limit) and keeps it as an `antigravity` entry with `fromHub`, and the
cell's agy runs (`Vault.agyFor`, config `agentProvider`) take it like one signed in there. So Ben signs in to Google once, on
the hub, and the project cells (Wingman) run on it. Like a Claude entry it serves every member of the
project it is lent to who is on the portal pool (w10805, w11685); before, an `owner` sign-in served only its owner's sessions there. A cell on code older than w8912 refuses a push
carrying one (a bundle is over its 4096 limit) and keeps what it had until it updates.

**What goes where** (`server/claudeLending.ts`, `Vault.lendable`, `Vault.syncFromHub`):

- The hub keeps each person's choice per project in `data/claude-lending.json` (`{version: 1, choices: {person: {project:
  boolean}}}`). Settings → Vault on the main portal shows "Your Claude and Google sign-ins in the projects": one switch per
  project with a cell, whoever owns it, the entries that go, and "(the default)" until they choose; Default forgets the choice.
  `GET` and `PUT /api/vault/lending` answer a portal owner, and a member who owns a `claude` or `antigravity` entry.
- **The admin may set another person's choice** (w11813; lothsahn, 2026-12-28): `PUT /api/vault/lending {"person": "ben",
  "project": "final-factory", "on": true}`, `GET /api/vault/lending?person=ben`, or "Whose accounts the projects may use" on the
  same page. The choice is per person and project, so it lends **all** of that person's entries that may go there, not one;
  the project's allowlist or a limit (section 18) narrows it. Anyone else who names another person gets a 403, a portal owner
  without the admin flag included; an unknown person or a project without a cell a 404. With `person`, `on` must be given:
  `true`, `false`, or `null` for the default. Without `person` it is the caller's own choice, as before.
- **Who changed it, and when** (w11813), is kept beside the choices: `changes: {person: {project: {on, by, at}}}` in the same
  file, whose version stays 1. A file without it reads as before, and a release before w11813 ignores it and keeps it. A
  record is shown only while it is about the choice in force, so a choice changed by an older release shows no name. The owner
  sees "switched on by <name>, <time>" and gets one line in their own FF Factory chat when the admin changed it. The owner has
  the last word: their next switch replaces the admin's. A login without the portal has no chat or Settings page there: the
  change is made, and the answer says `told: false`, for the admin to tell them.
- **The default is on** (w10805). w8926 had it off for everyone, because the admin holds every project as owner and so a
  project added later on another machine would get his tokens with no click; ben chose that on 2026-12-23. A person's choice
  covers their own entries only.
- What a cell gets (`lentFor`): each owner's enabled `claude` and `antigravity` entries by the table above, never one the hub was itself lent. A remote
  cell (one on another machine) gets only entries whose machines grant is `*` or names that cell's `cell.machine` or one of its worker machines; a cell on
  the hub's VM holds them where the hub does. When the hub's own key is not loaded or one of the entries does not open,
  the hub sends that cell nothing (said once in its log), never a short list: a key problem on the hub must not take the
  tokens from every project's runs.
- **Usage goes with the entries** (`PUT /internal/account-state`, w10805): names, emails, meters and limits, no secret, and only
  of the entries that cell gets. When the hub cannot read its vault it cannot tell which those are, and sends no usage at all
  (w10948; it sent every account's before).
- The hub sends the list as `PUT /internal/claude` (`{entries: [{id, name, owner, email?, share, roles, machines, value}]}`)
  with the people and settings pushes (`CellProxy.pushCell`): at start, every 15 s when it changed, every ten minutes
  anyway, at once on a vault change or a switch. It keeps only a SHA-256 of what it sent and never logs the body. A cell
  that is not allowed gets an empty list, which takes back what it was lent.
- **No token before the cell says yes.** The hub first sends `{probe: true}`; only a 200 (the cell runs this code and its
  vault key is loaded) lets the list follow. A cell older than w8926 answers 404 (said once, asked again every ten minutes),
  one with no vault key 503: neither is ever sent a token. A failed push asks again with a probe.
- **Archiving takes them back.** An archived project gets no pushes, so the admin's archive sends its cell an empty list
  first (`CellProxy.takeBackClaude`); if the cell does not answer, the hub logs it, and the entries are rotated on the hub.
- **Only an entry's owner (or the admin) changes its sharing** (section 2): a relabel, or a wider share, by another Final
  Factory owner would move the token to other people's work and projects.
- The cell checks the body (`checkLentBody`: at most 32 entries, each field typed and bounded) and makes its hub entries
  exactly that list (`syncFromHub`), under its file lock in one write, and writes nothing when nothing changed. Each entry
  is checked as a typed add is (`valueProblem`, `checkGrant`, a value already held under another name), and the owner of a
  `share: owner` entry must hold a role in the cell's project (the cell's own people, from `/internal/people`): an entry failing a check is refused
  and named in the answer and the cell's log, never its value.
- On the cell such an entry carries `fromHub: {id, adopted?}` and shows "Lent by the main portal…" in place of Rotate,
  Change and Remove; the API refuses those with 409 (the next push would undo them anyway). `fffctl` on the cell's machine
  still can, as a repair; the next push sets the entry back.

**The copies pasted into cells before** (BEAST, measured 2026-12-09: `ben-factory` held vault-ben-1 and vault-ben-github,
`lens-factory` vault-ben-1 to 3 and vault-ben-github, `math-factory` ben-main-ultra; Wingman's vault was empty). The
first push to a cell **takes them over**, with nothing lost: an
enabled local `claude` entry of the same owner with the same value, or with the same name when both carry the same account
email, becomes the hub's entry (`adopted`), keeps its name, so a run, a cap or a pin naming it still works, and takes the
hub's grant (and, for a name match, its value). Any other same-name entry (another owner's, one with no email to prove its
account, one switched off) is left exactly as it is and the hub's entry is added beside it as `<name>-hub`; an owner who
wants one name removes the pasted copy. A copy switched off in the cell is never taken over. GitHub and other kinds are
never touched. When the owner stops lending (or removes the entry on the
hub), an adopted entry goes with the rest: the owner took it back.

**Checking a cell runs on a lent sign-in** (w8926, measured on Wingman, 2026-12-10). Since w10805 a
member login with no account and no pool setting tests it: its first message runs on a lent entry. To check without one,
read the cell's own files on its machine, read-only and with no values:
each orchestrator in its `data/state.json` names its `account` as `token:<12 hex>`, which is the `fingerprint` of the
`data/vault.json` entry it ran on, and an entry from the hub carries `fromHub`. Then check that the `lastResultAt` of the
owner's personal orchestrator and the dispatcher is after the cell's `w8926: the hub's Claude entries: added …` line, and that
no "has no Claude token" line follows it in the cell's log. On Wingman, both ran a turn at 00:44Z on vault-ben-3, three
minutes after the push. The cell's own notices (a ledger re-offer or its update restart) start them, so no test message is
needed.

**Review.** A fresh adversarial reviewer (an `ff-agents:deep-thinker` agent, given the code and this threat model, not the
author's conclusions) reviewed the first version: the default, name matching, a hub key problem, archiving, owner relabels,
disabled copies and tokens sent to cells that cannot take them were fixed as above. Left as they were: the hub's signature
covers the method, path, time and nonce but not the body (true of every `/internal` call; the channel to a remote cell runs
inside the tailnet's WireGuard), and `cell.machine` is a label the admin types.

**Threat model.** A remote cell runs on another machine and is treated as untrusted: it is sent only what the table above
gives it, less what an owner or the admin left out and what the machines grants keep off its machine, and the hub takes nothing from it (the push is one way; the
cell's answer is names and counts, logged by the hub as counts). A cell compromised on its machine holds the tokens it was
lent, as it held the pasted copies before: switching the project off, or rotating the entry on the hub, is the way back.

**Final Factory cell vault key and `agy-ben` single-owner rule (w8946, H4).** When Final Factory moves into `/p/final-factory/`:

- **No re-sealing (`--copy-vault-key`):** Vault AES-256-GCM AAD binds only to `ffvault1|id|kind` (`server/vault.ts`), not to file path or portal. `fff-cell create final-factory --copy-vault-key` copies `/etc/fff/vault.key` to `/etc/fff/cells/final-factory/vault.key` (`0600 root:root`), so `server/h4FinalFactoryCell.ts` splits `vault.json` entries byte-for-byte without unsealing any secret.
- **Plain Claude copies:** Migrated Claude tokens stay plain entries (no `fromHub`, `claude-lending.json` untouched). `Vault.syncFromHub` only manages `fromHub` entries; lending is on by default (w10805), so the hub's first push takes over a copy with the same fingerprint.
- **`agy-ben` single owner:** `server/agyAccounts.ts` runs `agy usage` and rotates Google's refresh token when `!entry.fromHub`, so two plain copies would race each other. `h4FinalFactoryCell.ts` places `agy-ben` in one vault only (`--agy-owner hub|final-factory`, default `hub`; lending shares it to cells with `fromHub`).

### An account's weekly cap in the projects it is lent to (w11814)

lothsahn, 2026-12-29: "Set my Claude account to max out at 95%". A Claude account's weekly cap (section 4,
`vault.pool.weeklyCapPercent`) set on the main portal holds in every project the account is lent to, with nothing to set there.

- **How it gets there.** `PUT /internal/account-state` carries `weeklyCaps`: percent by the main portal's entry id, for the Claude
  accounts lent to that project and no other. A cap set, changed or cleared goes with the next push, within about 15 s, and the
  project uses it at its next pick, with no restart. The project finds its entry by that id, whatever its name there.
- **With the project's own.** A project's own `weeklyCapPercent` still works there. The lower of the two holds. A limit on what
  one project may use (section 18) is a different thing and holds beside it: whichever is reached first.
- **When the main portal says nothing.** An empty map means no caps. With no `weeklyCaps` in a push (a main portal on an older
  release), with an unreadable one (the project's log says so), with no push at all, and after a restart, the project keeps the
  caps it last had (`data/hub-account-state.json`), with no time limit: a cap is its owner's wish, and only they end it.
- **A project on an older release** takes the push and leaves the caps out, so there the account stops at the general limit (99%)
  until that project is updated, and up to 2 minutes after.
- **What it does not reach.** A dispatcher pinned to the account (`claudeAccounts.dispatcher`), as on the main portal; and an entry
  a project added for the same account by itself with another token, which is not the lent one: cap that one in the project.
- **Where it shows.** system_status in the project: `Claude weekly cap: vault-lothsahn-1 95%, set on the main portal` in part
  accounts, and `(cap 95%, set on the main portal)` in the token's own line; with a lower one there, `(cap 90%, set in this
  project; the main portal's is 95%)`. `vault list` on the project's host shows the same.
- **Who may set it.** Only the account's owner or the admin: the next heading.

### Who may set an account's weekly cap (w11815)

lothsahn, 2026-12-29 (w11814): only an account's owner, or the admin, sets its cap. On the main portal `set_app_config`
compares the `vault.pool.weeklyCapPercent` map before and after, and refuses the whole change when it adds, changes or drops
the cap of an entry whose owner is neither the person asking nor asked for by the admin, naming the entry and its owner. The
rule is the one for an entry's sharing (w10948, section 2).

- **`null`** drops every cap, so it takes the admin while another owner has one: `"<entry>=off"` drops one.
- **The person asking** is the orchestrator's own person. For the dispatcher it is the one person who wrote to it in that turn.
  A request (`work_id`) does not count, even its own person's: others write on it too (a note, a merge, an approval), so it does
  not prove who asked. Nor does a turn two people wrote in. People do not write to the dispatcher today, so in practice it sets no
  owned account's cap: the owner or the admin tells their own orchestrator.
- **The earlier checks stay**: an owner's own orchestrator still needs that owner's turn or words, the dispatcher a person who
  asked. A name with no owner in the vault (the portal's own entry, a deleted one) has only those.
- **In a project's portal**, a cap on an account the main portal lent there needs only the earlier checks. The lower of the two
  caps holds, so an entry there can only tighten the owner's cap or give it back, never raise it. An account added in the
  project itself has no cap from the main portal, so there only its owner sets it
  (a project's portal is not told who the admin is).

## 18. What one project may use of an account (w11810)

lothsahn, 2026-12-28 (w11810): "Let's have a configurable limit per sub per project so that we can limit one project while
letting others continue." Before it, an owner had a weekly cap for the whole account (section 4 `weeklyCapPercent`; Gemini's
cap, [agy-runtime.md](agy-runtime.md)) and the lending switch of section 17, which stays off after the reset until someone
remembers it.

**The limit** is a percent of one account's whole week that one project may use itself. The account's owner sets it on the main
portal's Settings page, "What each project may use of your accounts", for each project on each of their Claude and Google
accounts; their orchestrator does with
`portal_action {method: "PUT", path: "/api/vault/project-limits", body: {account: "vault-ben-3", project: "wingman", percent: 40}}`
(`percent: null` clears it; `GET` lists limits and use). `"@main"` is the main portal's own work. Without `person` it is
always the caller's own accounts. There is no limit until one is set, and then nothing differs from before.

**The admin may set another owner's limit** (w11813), by the rules of section 17's lending switch: `{"person": "ben", "account":
"vault-ben-gemini-1", "project": "final-factory", "percent": 70}`, or `GET ...?person=ben`; 403 for anyone else, the account must be
that person's, who and when is kept (`changes` in `data/project-limits.json`) and shown, the owner gets one line in their
chat, and the owner can change it again. A limit may be set before the project is lent the account: set it first, then switch
the lending on. The cell then gets the limit before it gets the account (`CellProxy.pushCell`); when
the limit does not reach it, a newly lent account with one waits for the next push.

**At its limit** a project is held off that account until the account's weekly reset, wherever a run gets an account there:
new and resumed workers, orchestrators, the dispatcher, standing agents and the ops worker. A running turn ends as it does at
an account's own cap, and the next one moves. Each run takes the next account its person's Account pool setting allows, by the
same rules as always; the limit never widens that setting. With no other account it waits, its request reads Blocked with the
account, the limit and the reset time, and it goes on by itself. Other projects are not touched. A dispatcher pinned with
`claudeAccounts.dispatcher: "vault:<name>"` runs on the system payer's pool while its project is held there, then goes back.
The account's cap, its used-up and refused marks and the lending switch work as before: whichever holds first, holds.

**How use is counted** (`server/projectLimits.ts`). Only the provider's meter says how full an account is, and it does not say by
whom. Every portal's turn log (docs/spend.md) says what its own turns cost: dollars on Claude, weighted tokens on Gemini. So:

- A project's use is its share of all projects' cost on that account since the week began, times the meter's percent.
- It is never more than its own cost at the account's measured cost per percent, less a 10% margin. Without this the owner's own
  use outside FF Factory would be put on the projects. The cost per percent is measured over the last 8 days, over at least 20
  points of the meter, and only while every project on the account reports; the last good value is kept.
- The week begins at the reset time, or when the meter falls by 10 points or more (3 with a new reset time): providers have reset
  accounts in mid-week, once with the same reset time as before.
- With no reading for an hour, the cost alone decides. With no measured cost either, a project that used anything is held, and
  the line says why, until the account is read again (an hour's grace after a reset).

Measured before it was built (27 and 28 Dec 2026, against 21 to 26 Dec): $42.6 and about $40.7 per percent of a Claude week, 7.5
and at most 7.2 million weighted tokens per percent of a Google one, so about 5%. What it cannot see: a turn counts when it
ends, so a long one shows late; and the owner's own use is told apart only as far as the measured cost goes.

**Between portals.** The main portal keeps the limits (`data/project-limits.json`, by entry id) and the count
(`data/project-limits-use.json`), and decides every 30 s and at every change. It asks each project portal once a minute what it
used (`POST /internal/account-events` with `usage: true`), and sends the decision with the account's state
(`PUT /internal/account-state`, `limit`). The project portal obeys it wherever it picks, and a hold with a reset time holds to
that time even while the main portal is away. A project portal on an older release cannot report: it is charged the use nobody
else explains, and its account is sent as used up (Claude) or held by its cap (Google), which every release since w10805 obeys.

**Where it shows.** The Settings page: per account its meter and reset, per project its use, limit and hold. system_status, part
accounts: one line per limit, on the main portal and in the project. The portal's log: a line when a project is held or let go.

**After the first limit is set,** compare a day later each project's counted use with the account's meter, by account and project:
the projects' uses should add up to the meter, less what the owner used themselves.
