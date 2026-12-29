# One portal, many projects (w8913)

Status: plan, second revision. It answers the adversarial review [multi-project-review.md](multi-project-review.md)
(Fable 5.2, of commit f7eb59d1, findings F1 to F16). Stage S1 is built: PR #2070 (open on 2026-12-08). Stage S2a (the proxy and the cell's identity) is built on the
branch `w8913-s2a-proxy`. Each stage below is
its own pull request. Line numbers in `server/` are S1's tree. A statement marked *[unverified]* was not checked
against the code or the machines.

Ben's ask (w8913, 2026-12-08), in short: stop peeling off a package and a portal for each new project. One portal shows
a tab per project, the way Claude Desktop does. Each computer is registered once. Each project names the computers that
take its work. Every project's agents can see what every computer is doing. Ben adds a person and ticks the projects
they may see: Scott gets Wingman, Cassidy gets Lens Scout, Lothsahn gets Final Factory, and Ben gets everything.

## Review status

| Finding (review) | Severity | Answered in | Status |
|---|---|---|---|
| F1. A cell's agents on the VM can read the hub's data | Blocker | §4.7 | designed; gates S2 |
| F2. One origin lets a cell act as its visitors on the hub | Blocker | §4.2, §4.9 | the response rules built in S2a (server/cellProxy.ts); the hub serving the page and script under `/p/<id>/` is S2b. An origin per project waits on a probe (§4.9) |
| F3. `/mcp` described wrongly, and ungated | Major | §4.1, §4.2 | partly settled in S1 (a key of a login without the Final Factory grant is refused); the rest designed, S2 |
| F4. The hub's logic treats every login as a Final Factory person | Major | §3.2 | settled in S1 |
| F5. Grant defaults fail open; "revert" is not an undo | Major | §3.2, §9 | settled in S1; rollback rule in §9 |
| F6. Cell mode must turn off the host's singletons | Major | §4.8 | built in S2a, except the rows §4.8 marks as later |
| F7. The identity header, and remote cells | Major | §4.2, §4.6 | built in S2a (server/cellIdentity.ts; a remote cell's `hubPeer` too); remote cells in use are S5a |
| F8. Notifications across one origin | Major | §4.9 | designed, S2 |
| F9. The page cache is keyed by user only | Major | §4.9, §8 | designed, S2 |
| F10. A cell can block hub deploys | Major | §4.7 | designed, S2 |
| F11. Migration loses in-flight work; undo not symmetric | Major | §5, §9.1 | designed, S5a and S5b |
| F12. The child daemon's config | Major | §5 | designed, S3 |
| F13. Nothing enforces a machine's total | Major | §5, §7 | designed, S3 |
| F14. Backups and vault keys of cells | Minor | §4.7 | designed, S2 |
| F15. The 404 rule leaks through `mcp` and `machine` | Minor | §4.2 | built in S2a |
| F16. The proxy must keep Origin, Host, CSRF and the base path | Minor | §4.2, §8 | Origin, Host and CSRF built in S2a; the base path is S2b |

S2 and S5a do not start while a finding they are gated by (§9) is open.

## 1. What exists today

- **One project per portal.** `config.project` (server/config.ts:187) names the project and points at its briefs. A
  second project means a second portal: `scripts/instance/new.ts` makes a folder with its own `app/` clone, `config.json`,
  `data/`, `secrets/`, a logon task and a port. On each machine that takes its work it also makes a second daemon with
  its own credential. `scripts/instance/update-all.ts` keeps those copies current from `F:/ffw/instances/instances.json`
  ([instances.md](instances.md)). *(sourced: the files named)*
- **Five instances run this way on BEAST** today. They are listed in `F:/ffw/instances/instances.json`:

  | Instance | Project (repo) | Folder | Port and address | Machines | Logins (role) | Requests | `data/` | GitHub token in its vault |
  |---|---|---|---|---|---|---|---|---|
  | lens-scout | Lens Scout (bryding/lens-scout) | F:/ffw/lens-factory | 8892, BEAST's Funnel on 443 | beast, m3, m5 | ben (owner), cassidy (member) | 94 | 2.4 GB | Ben's (`vault-ben-github`) |
  | light-tree | Light Tree (bryding/light-tree) | F:/ffw/ben-factory | 8891, BEAST's tailnet address | beast, m3, m5 | ben (owner) | 20 | 631 MB | Ben's (`vault-ben-github`) |
  | left-to-solve | Left to Solve (bryding/left-to-solve) | F:/ffw/math-factory | 8893, no `publicUrl` | beast | ben (owner) | 15 | 478 MB | none |
  | wingman | Wingman (bryding/wingman) | F:/ffw/wingman-factory | 8894, BEAST's Funnel on 10000 | m5 | ben (owner), scott (member) | 1 | 294 MB | none (no vault file) |
  | audiology-demo | Ken Martin Audiology (a local bare repo, `F:/ffw/demos/audiology-demo/origin.git`) | F:/ffw/demos/audiology-demo | 8890, BEAST's tailnet address | beast | ben (owner) | none | 1 MB | none |

  Every instance listens on `0.0.0.0`. Each also runs a second daemon on every machine in its list, so BEAST, M3 and M5
  each run up to five daemons. None sets `agentProvider`, so all run on Claude. A run with no GitHub token for its
  person falls back to the machine's own `gh` login ([vault.md](vault.md) §13) *[unverified: which account each
  machine's `gh` login is]*. Lothsahn has no login on any instance. *(measured: each instance's config.json,
  data/users.json and data/vault.json, 2026-12-08)*
- **The legal harness** is the Aether Case Room on M5. It is a separate app, not an FF Factory portal, with its own
  chat history format. Its repo is `~/projects/save-aether`, local only. *(measured, and r76, w2931's report)*
- **Before S1, everyone read everything.** Roles were `owner` and `member` (server/auth.ts, data/users.json). A member
  acts only on their own work (shared/actAccess.ts). No read path filters by user ([privacy.md](privacy.md)). S1 added
  grants (§3.2).
- **The main portal** is the VM `fff.tailedfcad.ts.net`: 2 vCPUs, 4 GiB of RAM. The portal peaks at 1.1 GB resident. It
  deploys itself on every merge to main (server/autoDeploy.ts), and server/machineRollout.ts updates the daemons.
  Releases are folders, `/srv/fff/app/releases/<sha12>`, with `current` and `previous` links (deploy/vm/guest/fff-update:6-7).
- **How the VM is reached.** Its only way in from outside is its own Tailscale Funnel, which serves
  `https://fff.tailedfcad.ts.net` on 443 and proxies it to `127.0.0.1:8790`. There is no Caddy or other web front.
  Funnel serves only the node's `ts.net` name, on 443, 8443 or 10000. The tailnet policy (Ben is its admin) lets
  `tag:fff-portal` reach the machines on port 22, and BEAST for backups, and nothing else. *(sourced:
  [portal-on-ffbox-host.md](portal-on-ffbox-host.md) §3 items 2 and 6, §4.1)*
- **The agy runtime** (w8912, [agy-runtime.md](agy-runtime.md)) is chosen per portal by `agentProvider`. A project's
  runtime is its cell's `agentProvider`.

## 2. The choice: one process with a project id everywhere, or a hub with a cell per project

**A. A project id on everything, in one portal process.** Every stored record gets a `projectId`: WorkItem
(shared/types.ts:2650), SessionInfo (:185), attachments, reports, review media, standing agents, delegations, timers and
vault entries. Every read path then filters by the viewer's grants. The read paths that would need a filter include:

- `appState(user)` and `appStateIn` (server/index.ts:1342, :1370);
- the page broadcast (index.ts:3205), which builds one JSON string for every page today;
- about 22 of the 33 GET routes that return content (index.ts:2895 onward);
- the MCP tool handlers (server/mcp.ts:30, :75; agents.ts:1429 `handlersFor`);
- the orchestrator's belt (agents.ts:10940);
- notifications (server/notify.ts:233);
- transcript search;
- attachment and review file serving.

Placement would need the project at about 9 sites: `places()` and `placesWork()` (agents.ts:8510, :8593),
`pickComputer` (placement.ts:712), `unfitWhy` (shared/capacity.ts:747) and the `start_agent` refusals
(agents.ts:9145-9264). `cfg.repo` is read in 51 places, and the game repo is hardcoded in several.

The dispatcher would be shared, and so would each person's orchestrator, so one transcript would mix projects. That is
the leak Ben's grants exist to prevent. *(measured: two code maps of commit b291b7fc)*

Under A, every new read path added later has to remember the filter. One that forgets leaks a project, quietly.

**B. A hub with project cells.** The hub stays a single login and a single URL. Each project other than Final Factory
runs as a **cell**: its own portal process, from the same release, with its own config, data folder, vault,
dispatcher, orchestrators and ledger, and on the VM its own OS account (§4.7). The hub routes `/p/<project>/…` to it and
tells it who the signed-in person is. A project's content is separated by folders, processes and accounts, not by
filters, so a read path nobody remembered still reads only its own project's data. This is also the shape the
instances already have (`new.ts`).

The hub itself is still shared. It holds the logins, the push store, the origin and the MCP endpoint, and each of those
needs a filter, as under A (review, "Was option A dismissed fairly?"). S1 put in the login filters (§3.2). §4.1 and §4.9
list the rest.

**Chosen: B.** Final Factory stays in the hub's own process, so the work that runs today is not touched. It is the
hub's built-in project (`final-factory`). Every later project is a cell.

What B costs:

- **Memory.** One Node process per cell, about 150-300 MB each at a small ledger *(guess; S2 measures it on the VM)*.
  Past about 5 cells, the VM needs more RAM or the cells run on another host (§4.6).
- **An OS account, a systemd unit and an agent unit per cell on the VM** (§4.7), made by a root step.
- **Code shared between projects.** Cells run the hub's release, so every project gets the same FF Factory. A
  project-specific feature is a project setting, as it is today.

## 3. Data model

### 3.1 The project registry: `<hub dataDir>/projects.json`

```jsonc
{
  "projects": [
    { "id": "final-factory", "name": "Final Factory", "builtIn": true },
    {
      "id": "wingman", "name": "Wingman",
      "cell": {
        "dir": "/srv/fff/projects/wingman",   // owned by the OS account fff-wingman, mode 0700 (§4.7)
        "port": 7411,                          // loopback only
        "url": null                            // or "http://<BEAST's tailnet address>:8894" for a remote cell (§4.6)
      },
      "github": { "login": "bryding", "token": "vault-ben-github" },   // §3.4: a vault entry's name, never a token
      "machines": { "m5": { "cap": 3, "reserve": 1 } },               // §5, §7
      "requestNumbers": { "from": 200000, "to": 299999 },              // §3.5
      "createdBy": "ben", "createdAt": "2026-12-08T…"
    }
  ]
}
```

- `id` is a slug, `[a-z0-9-]{2,32}`, and never changes. `final-factory` is reserved. S1 reads `id`, `name`, `builtIn`
  and `archived` (server/projects.ts); S2 adds the rest.
- `machines` lists the computers that take the project's work, each with a cap and a reserve (§7).
- Final Factory's entry has no `machines`: every enrolled machine takes its work, as today, under the parent daemon's
  admission (§5).
- The cell's own `config.json` holds the rest: `project`, `repo`, `agentProvider`, `vault.githubRepos`, briefs and
  suggestions. The hub writes it when the project is created, and the project's owners edit it through the cell's
  settings. The cell refuses edits to the keys the hub owns: `cellMode`, `basePath`, `publicUrl` and the GitHub identity.

### 3.2 Users and grants (S1, built)

S1 (PR #2070; server/auth.ts, [identity.md](identity.md) "Projects and grants") stores them this way:

- **Two files.** `data/users.json` holds Final Factory's logins and the admins. `data/people.json` holds the logins
  with no Final Factory grant. Code from before S1 never reads `people.json`, so rolling back past S1 locks those
  logins out instead of letting them into Final Factory.
- **A record:** `{ "username": "scott", "hash": "…", "displayName": "Scott", "role": "member", "projects": { "wingman": "member" } }`.
- **Normalised on every read** (`users()`). A `users.json` record without `projects` holds `{"final-factory": role}`,
  as code before S1 reads it. A `people.json` record loses `admin` and any `final-factory` grant, whatever it says.
  `writeExplicitGrants()` writes every record's grants out at each portal start, so a missing `projects` is read at
  most until the next start. `projectRole` returns nothing for a login without a grant: it fails closed.
- **The top-level `role`** is kept equal to the Final Factory grant (`syncRole`): the admin is an owner, and a login of
  other projects only is a member. Code from before S1 reads the same role, so a rollback changes nobody's access.
- **`admin`** (Ben) creates projects and logins, sets grants and assigns machines, and holds every project as owner.
  Nothing sets it automatically: Ben is made admin once S1 is deployed, by the ops worker's `fffctl user admin ben --by ben`
  (`server/userCli.ts`, as the portal's account; the ops worker cannot act as that account, so `node server/user.ts ben
  --admin` was out of its reach). Owners are not admins: Lothsahn is an owner of Final Factory, and an admin could grant
  himself Wingman, which Ben ruled out.
  `setGrants` refuses to leave no admin, or Final Factory without an owner.
- **Grants are read on every request** from the files, so a change takes effect at once.

**Owners connecting computers (w11546; built, off).** Only the admin connects computers to projects, unless the admin
turns on a setting that lets a project's owner do it for their own project. It lives in the hub's `projects.json`
(`ownerMachines: {mode, owners}`, server/ownerMachines.ts), is read on every request, and anything unreadable is off.

- **`mode`:** `off` (the default: a login that is not the admin is refused as before; a project's owner who asks for its
  computer list gets `on: false` and nothing else), `own` (an owner uses only
  the computers recorded as theirs) or `all` (any enrolled computer).
- **`owners`:** whose each computer is, `{<computer>: <login>}`. The portal recorded that nowhere before. A join code
  keeps who made it, but any owner may make one for a computer that is already enrolled, so it proves nothing and is not
  used. The admin fills this in; a computer not listed is nobody's. Deleting the login or the computer clears its entry.
- **Who changes it:** the admin only, by `PUT /api/admin/owner-machines` with `mode`, `owners` or both (`owners` merges;
  null clears one). `set_app_config` has no key for it. `portal_action` runs that route as its person, so it answers
  anyone else 403 there too.
- **What an owner may do:** connect, change and disconnect computers for a project they own, on the project's Settings
  page or by `portal_action` (the routes of §5). A member, another project's owner and a portal owner may not.
- **What an owner newly sees**, from `GET /api/admin/projects/<id>/machines` for their own project: the id, name and
  online state of each computer they may use, why it cannot take the project now, its number of agent slots, and the
  most their project may run and reserve there. Those two numbers show how much the other projects hold together, never
  which projects. Also their own project's computers with cap and reserve. Not whose a computer is, nor any other
  project's name, share or people. In mode `all` that is every enrolled computer.
- **No taking.** An owner's cap fits in the slots the others have not reserved. An owner's reserve never pushes what
  another project can reach under that project's cap; while the hub itself runs Final Factory (before H4) that project
  reaches every slot, so an owner can reserve none. A computer another project holds whole (`full`) is refused as
  `full`. Keeping or lowering the share the project has takes nothing, so these limits never refuse it (the full-assignment
  check below still can). A share from before the project was archived (`lapsed`) is no such claim. Every check runs again
  after the cell answers.
- **A connected computer trusts the project.** Its workers run there as the computer's own user, and the project's cell
  decides what they run and whether they are fenced; a project with no GitHub login of its own may use the computer's. So
  a cell that is not on the hub (`cell.url`) gets its first share of a computer from the admin only. In mode `all` each
  project owner can run code on every enrolled computer: choose it only if every owner is trusted with that.
- **One change at a time** for a project on a computer, on the hub and in its daemon, in the order asked. An
  owner's is refused while another one runs, so a row of them never holds off the admin's disconnect. A change that
  fails after the cell made a new credential keeps the old share; `renew` marks one whose credential ended, and it gets a
  new one at the computer's next hello.
- **Not covered:** agents of the hub itself (All projects) hold no recorded share, so nothing here keeps slots for them.
  The admin's own assignments are not held to these limits.
- **Full assignments** (Final Factory's) pass the same readiness check as the admin's (`assignRefusal`, w11545): refused,
  and never queued, unless the computer is online and its daemon says `fullProfileShared`. An owner also cannot
  disconnect a full one while that is missing, since letting go cleans the folders both use; the admin still can.
- **Before the admin turns it on:** w11545's fix is live on the hub and on the computers' daemons (without it an owner of
  Final Factory is refused every computer), and Ben has said yes.
- **The log** has a line for each change and each refusal of a share, with the login.
- **Turning it off** stops further changes and leaves connected computers connected; the admin disconnects them on
  Projects & People.

**How S1 settles F4.** The hub's `Identity` is built from `auth.userInfos()`, which holds only the logins with a Final
Factory grant, with their role there. So the app state's people list, the orchestrator set, `message_person` targets,
the vault's people and device notices name only Final Factory people. `notifier.mayHear` drops a push to a login
without the grant. An owner of Final Factory sees and decides only Final Factory people's browsers; the admin decides
every login's (`decidesDevicesOf`). A login without the grant gets 403 "no access to this project" on every `/api`
route but `/api/me`, `/api/projects` and `/api/admin/*`, no page socket, and a page listing its projects as `/p/<id>/`
links. *(measured: S1's server/auth.ts and server/index.ts)*

**How S1 settles F5.** Grants are explicit on every `users.json` record after the first start. Logins outside Final
Factory live where old code never looks. The top-level role equals the Final Factory grant. One default stays on
purpose: a `users.json` record with neither `projects` nor `role` (a hand edit) still reads as a Final Factory owner,
exactly as code before S1 reads it. So nothing writes another project's login into `users.json` by hand: S5a imports
logins through `auth.setUser` and `setGrants`, which put each record in its file (§9.1). The login paths older than S1
(`server/user.ts` without `--projects`, `fffctl apikey issue --create-member` through server/memberKeys.ts:67) still
make Final Factory logins, which is what they are for.

**A connected computer still trusts the project, within these limits** (w11548; `machine/childRuns.ts`). A computer assigned to
a project runs what that project's cell sends, and a remote cell runs code nobody here chose. So the limits are kept by
the project's child daemon on the computer; the cell cannot turn one off.

**Each limit only warns until its rule is turned on for the computer.** Two keys in the computer's own `daemon.json`, copied
into every child's at its start: `childFenceMode` (a light child's fence, folders, launch values, messages and leftover runs)
and `childGithubMode` (the computer's `gh` login). `warn`, the default, changes nothing for a run: the child's log says once per
run what `on` would do (`... (warn only, w11548)`: which runs are outside the fence, which would be refused, which variables
would go, which have no project token). `on` enforces it. To go live: read those lines on each connected computer, give the
projects they name a token, then set the keys to `on` and restart that computer's daemon. To go back, set `warn` and restart.
One project can differ from its computer (w11556): `childRuleModes` in the same file goes first for the projects it names, so
`"childGithubMode": "on", "childRuleModes": { "demo": { "childGithubMode": "warn" } }` turns the rule on for all but
`demo`, say while its vault has no token. A project or rule it does not name follows the two keys. The computer's daemon logs a
project's own rules at each start of that project's daemon; a misspelled project id is not logged, so check `project rules: ...`.
`ops_worker machine_update project_rules` sets it without a hand edit, on Windows, macOS and Linux:
`demo:fence=on+github=warn`, one rule or more, these two each `off`, `warn` or `on` (`off` enforces nothing and logs nothing). It is
merged in: that project's other rules, the other projects and the two keys stay. The update restarts the daemon, and its report
reads back from `daemon.json`, in two `Project rules` lines, the project's rules, whether it is connected to that computer, and the
two keys. A successful report without those lines comes from a daemon older than the setting, which ignored it: update again. The
computer's machine config file never moves any of these keys; an update copies them into it. The first start with the fence rule `on`
ends each agent still running from before once, and an agent from before the GitHub rule keeps the old logins in its guard until
its next message, which starts it anew. The start-up line
`project rules: ...` says which hold. The checks for a planted link before a light folder is made or deleted, and before an
attachment is written, always hold. The table is what `on` gives:

| | A light child (its own root, `ff-<id>`) | A full-profile child (Final Factory's, `sharedRoot`) |
|---|---|---|
| **Worker fence** | Every run, or it does not start. The fence of its OS is on whatever `daemon.json` or `worker_fence` says: Low integrity on Windows, seatbelt on macOS, Landlock on Linux | As its parent's settings say; standing agents run outside it |
| **A run sent without a sandbox** (a standing agent) | Gets a folder of its own, `<root>/sandboxes/own-<name>`, and is fenced there. Its notes are copied over once from the child's own `agents/<id>`, and its conversation starts fresh | Runs in the folder it names, as on its parent |
| **A folder outside the child's sandbox root**, through a link too | Refused, with the reason in the session | As its parent |
| **What the cell may choose in a launch** | Not the fence, the programs started, or variables that load code or move settings (`PATH`, `LD_*`, `DYLD_*`, `PYTHON*`, `NODE_OPTIONS`, `HOME`, `GIT_*` and the like), and no `FF_*` variable but the known ones: the daemon drops them. The sandbox root is always the child's own | As its parent |
| **Messages from the cell** | Only the types on the daemon's own list. One that starts a program outside the fence (editor, timed run, Steam, lab fixture), works on a game sandbox or changes the computer's own state is refused, and so is a type it does not know | As its parent |
| **The daemon's own `git`**, and the `git` and `gh` of the guard in each agent's host (w11555) | Starts inside the fence, the look at a clone's config too, or does not start. So does a `git` asked for while the daemon is still making the fence at its start | Outside the fence, as its parent's |
| **What the daemon and an agent's host change in folders the runs can write** (made, written, renamed, deleted) | Every such call is made by a small program inside the fence, or refused (w11555). An attachment is downloaded into the daemon's own folder first | Attachments are never written through a linked `Inbox` or file |
| **A run already going when the daemon starts** | Ended unless its start was marked as fenced | As its parent |
| **The computer's own `gh` login** | The daemon never reads or lends it. Its own `git` and `gh`, and those of the guard in each agent's host, use the project's token or none: no credential helper, `.netrc`, askpass program, ssh key or global setting that could hold a login. A run may still find one: see below | The same |

- **No project token means no GitHub.** `GH_CONFIG_DIR` is an empty folder in the child's root and `GH_TOKEN` is the word
  `this-project-has-no-github-token`, because `gh` looks in the OS keyring when its folder is empty but never past
  `GH_TOKEN`. The agent's instructions, the daemon's log and the computer's GitHub line all say the project has no token.
  Add one to the project's vault to give its runs GitHub ([vault.md](vault.md) §13).
- **A child runs the main install's pinned tools** (w11595), light or full, and places none of its own: Rust, node, the
  agents' Python, uv, gh, agy, ShellCheck, gitleaks, git-lfs and, on Windows, the agents' Git. On Windows they are under the main root's `tools`; on macOS and
  Linux in the main daemon's folder, where the workers' read fence gives back `app`, `code` and exactly the pinned tool folders
  (`codeReadBack`, server/daemonReads.ts), read only. The child's log says `project tools (w11595): ready: ...` or `NOT READY: ...`,
  and list_machines shows a NOT READY line while one is missing. A light child on Windows used the computer's own Git before
  w11612: at Low its `git.exe` works, but Git Bash, hooks, shell aliases and local clones all fail (measured on BEAST: `sh` may
  not open the msys objects a Medium Git made). Each session's own Git (`tools\git-session`) is now made in the child's root from
  the main install's `tools\git`. The main install's Low workers can write that Git, so they can change what a light child's
  workers run, at Low; the child's daemon runs it only as [worker-root.md](worker-root.md) says.
- **A full-profile child uses the main daemon's fence** (w11579). It shares its parent's root and owns the computer's game
  sandboxes, so there is no smaller root to fence it to: its sandbox workers get the fence the main daemon's own get, with the
  same locks on the main clone, the shared caches, `players`, `seed` and `tools`. It starts none until the main daemon has said,
  within the last 90 seconds and from a process that runs, that its fence is on, and until its own check of that fence passed; it
  waits while that one is still being set up, and otherwise refuses them with the reason. Only the main daemon labels the shared
  folders and makes caches in them; the project's daemon asks it for those of a new light folder. Its standing agents run
  outside the fence, as the main daemon's do: they watch that machine. A computer whose main daemon has no fence starts no worker
  of such a project, unless `"projectsWithoutWorkerFence": true` stands in its own `daemon.json`; no portal and no project can set
  that. Which settings the child takes over, and why each other one is left out, is in `machine/childDaemons.ts` (`FULL_COPIED`,
  `FULL_LEFT_OUT`); a test fails for a new setting in neither. Its cell is run by the hub's own operator. The `gh` rule needs no such exception, so it holds there too. Never give the full
  profile to a project whose owner you would not trust with the computer.
- **What this does not close.** Do not connect a computer to a project whose owner you would not trust with it until these are.
  - *Reads.* The write fence stops writes. Unless the read fence is enforced on the computer
    ([worker-root.md](worker-root.md)), a run can read what its user can: SSH keys, the OS keyring, and the `gh` login itself,
    by clearing the two variables above and asking `gh`.
  - *A full-profile child, a parent daemon, and a light child whose fence rule only warns* still run `git` outside the fence.
    `server/safeGit.ts` puts aside the programs a clone's config names, but one written between that look and the call runs as
    the daemon.
  - *What the daemon reads in a run's folder* goes through no fence, but for the two clean-ups below that keep or send what they
    read (w11561). A link can show the daemon another file of the computer's user. What it changes there is fenced.
  - *Programs and worker threads.* The guard below covers the daemon's and the agent hosts' own file calls, and those of their
    two check threads, which get the fence with each piece of work. A program they start, or another thread of theirs, that
    writes in a run's folder is outside it. The known ones are fenced, or off in a light child. A new program has to be
    started through `launchedProgram`, and a new thread has to pass `fenceThread` to `serveChecks`, or it refuses the work.
  - *Another run of the same project.* Its folders are open to the project's other runs on Windows, where they share one level,
    and an agent host's `git` there reaches them too.
  - *Modes, owners and times on Linux.* Landlock has no rule for `chmod`, `chown` and `utimes`: through a link they change a
    file of the computer's user outside the fence. A run can do that by itself, so the daemon's calls add nothing.
  - *Linux before 7.1 with `projectsWithoutSocketFence`*, below.
- **How the daemon works in folders its workers write** (w11555). A look before the work, at a clone's config or for a planted
  link, always leaves an instant in which a worker can change what was looked at. So the work itself runs where a worker's
  trick gains nothing: inside the workers' fence. `setGitLauncher` (server/safeGit.ts) gives every `git` of the process one
  launcher, and machine/childGit.ts makes it: `sandbox-exec` on macOS, `ff-landlock.py` on Linux, a Low copy of node on
  Windows. An agent's host gets the launcher of its own run's fence, so on macOS and Linux its `git` reaches no
  other run's folder. With no fence set up, the call is refused, never run outside it.
  - *Links in the install* (w11777): ten minutes after its start (later on a paused computer) each daemon looks once, for at most 100 seconds and off its main
    loop, for links in its root and its own folder that lead to where runs write. Its log has the counts and the first 20
    found, on lines that begin with `run links:`. It changes nothing.
  - *Its file calls* are wrapped at one place, server/fenceGuard.ts: each `node:fs` call that changes a path a run can write
    (`wayReached`, server/fenceWay.ts) is made, with the same arguments and answer, by one small node inside the fence, which stays for a
    minute after its last call. New code needs nothing for it, except to open files for writing with `fs.promises.open`:
    `openSync` and `createWriteStream` are refused there, and said once in the log. Where the runs write is remembered and
    looked at again every ten seconds off the event loop (machine/diskLook.ts, w11743). A question that meets an error keeps
    its last answer and is asked again soon; after five looks in a row with no answer at all (each question has a minute)
    nothing more is started in the fence until the disk answers, and the log says `disk look:`. Where the call's own path really
    leads is asked anew each time, off the loop too for a call that answers later (`fs.promises`, a callback). A `*Sync`
    call and `createWriteStream` still ask in place, so on a slow disk prefer the others.
  - *Every step of the way counts* (w11777), not only where a path ends: one step in a folder open to runs, and the call is
    made inside the fence or refused. The same look decides for a tree the daemon deletes with a program and for its pinned
    writes. A path whose folder has no link in it, and is spelled as the disk has it, costs one look more at most; one with a
    link is walked name by name, some ten looks. So give a worker root by its real path, not through a link. What the look
    cannot see is said at the top of server/fenceWay.ts.
  - *What such a program is given:* a node gets a short list of plain variables and nothing else. `git` loses every variable
    whose name looks like a credential's, the daemon's own token first, since a program planted in a clone inherits them. It
    keeps the GitHub login it fetches with, which a run that is lent one has itself.
  - *Why not a copy of the config:* `git` also reads attributes, `info/`, worktree and submodule settings and hooks from the
    clone, and still writes through links in it. A copy would have to follow every one of them, in every version of `git`.
  - *Why not open folder handles:* Node can work from one only on Linux (`/proc/self/fd`), not on macOS or Windows.
  - *What it costs:* on Linux about 85 ms a `git` call (measured on biscuit, 40 calls: 86 ms against 1 ms), and a call that looks
    at the config first pays it twice. A file call pays the start of the small node only when none is up.
  - *The two clean-ups that save work first* (w11561), the rescue of commits from closed clones and the packing of closed temp
    folders, read the closed worker's folder inside the fence too, so a link swapped in while they work shows them no more than a
    run could read itself. What they read comes out through a pipe:
    - *The archive* of a temp folder is written by the daemon to `<root>/tmp-daemon/closed-temp`, which no run can read. This
      needs the read rules on and proven on the computer (`readFence` in `daemon.json`); without them the folder stays, and the log
      says so once.
    - *The commits* go as a `git` pack into a repository of the daemon's own that no run can write (`machine/ownPush.ts`). It has
      no config, hook or link of the clone's, and only the push from there has the GitHub token. It asks origin which commits it
      has; if origin has lost one that the clone counts on, the push fails and the clone stays. No bundle is made in its place.
    - *Where they may go:* only to a private repository named in `closedCloneRepos` of `daemon.json` (`["owner/name"]`, none by
      default). The clone's own config says where its origin is, so a run could otherwise name any repository the computer's login
      can write. The list is the computer's, set by hand in its `daemon.json`, and holds for every project there: a run of one
      project can have its commits pushed to another's listed repository, on a `rescue/` branch. And only while the daemon has that login: with `childGithubMode` `on` it has none, cannot tell that a repository is
      private, and pushes nothing. A clone that is not pushed stays until the packing takes its folder.
    - *What stays open:* a run that began before the read rules were on, or one after they were turned off, can read the archives
      (on macOS and Linux; on Windows the rule is on the folder). Archives made before, in `<root>/backups/closed-temp`, are not moved.
  - *What a light child does without:* setting closed test repositories aside, FFU slots and their ports, per-sandbox copies of the
    tool caches, a cargo cache filled from the user's own, the Unity bridge, packed game players and timed runs.
- **Linux before 7.1** (Landlock ABI 9). Landlock there cannot keep a run from the user's `systemd` socket, which starts
  programs outside the fence. With `childFenceMode` `on`, a light child on such a kernel starts no run and no `git`, and says
  why on the computer's page; with `warn` its log says that it would. To accept the gap for every project on that computer, set
  `"projectsWithoutSocketFence": true` in its own `daemon.json` and restart its daemon; no portal and no project can set it.
  On 2026-12-26 biscuit (7.0) was the only Linux computer connected, and it ran no project's daemon.
- **Side effects.** A run inherits the emptied list of credential helpers, so a helper named in its repository's own config is
  not asked either (one given with `git -c` is). The folder a run without a sandbox gets (`own-<name>`) stays after it ends.

**No name a portal sends can point a computer at another folder** (w11566; `machine/portalValues.ts`). Unlike the two rules
above, this one has no setting. It holds in every daemon: a computer's own, a light child and a full-profile child.

- **Names, as they arrive.** A worker id, sandbox or light folder name, job id, content hash, branch or folder in a message must
  fit a strict pattern, or the whole message is refused before anything is done. The refusal says which value and why, goes in
  the daemon's log (`... from the portal refused: ...`), and is the portal's answer where the message has one. A value is never
  repaired: a repaired id can be another worker's.
- **Folders, right before use, with links followed.** A run works only in the sandbox it names or, for a standing agent, in a
  folder of the daemon's `agents` folder. The host folder and temp folder made and emptied by its id, and every sandbox and
  light folder that is made, taken over, renamed or deleted, must be itself in its place: a link there, or on the way to it,
  is refused. The sandbox root may be a link (a Dev Drive).
- **Clean-up's nightly folders** are looked at one by one: a bad one is left out and logged, the other settings are taken.
- **The sandbox root itself.** On a worker root install a portal cannot move it. On an older install it can, but never to a
  drive, a folder that holds a home folder, one inside the clone, or one inside or around the daemon's own folder. A refused root leaves
  the settings in force, and the computer stays connected.
- **A new message type** does not compile until the table in `machine/portalValues.ts` says what is checked in it.
- **What this does not limit:** what a portal asks a computer to run (its programs, environment and prompts). The rules above do.

### 3.3 What a cell is told

The hub sends each cell, over the internal channel (§4.5):

- **The people.** Only the people with a grant to that project, with their display name and their role there. The
  cell's `users.json` becomes a copy the hub writes. Its own login, password and API-key routes are off.
- **The census** (§6). The other projects show only as counts.
- **The settings the hub owns:** the GitHub identity (§3.4), `basePath` (`/p/<id>`) and `publicUrl`
  (`<hub URL>/p/<id>`).
- **The numbers its requests get** (§3.5).
- **A per-cell secret** for the signed identity (§4.2). The hub keeps its copy in `/srv/fff/secrets/cells/<id>`; the
  cell's copy is `<cell dir>/secrets/hub-secret`, mode 0600, owned by the cell's account.

### 3.4 Which GitHub account a project pushes as

- `github.login` is the GitHub login the project's workers push and open pull requests as. `github.token` names a vault
  entry of kind `github` in that project's own vault: the cell's, or the hub's for Final Factory. `projects.json` never
  holds a token.
- Today a run gets the GitHub token of the person its work is for, where `machines.githubFromVault` is on, else the
  machine's `gh` login ([vault.md](vault.md) §13); in a project's child daemon, else none (§3.2). §1 shows what each
  instance holds.
- With `github` set, every run of the project, and the cell's own `gh` calls, use that token for the project's
  repositories instead of the person's. A GitHub App installation still wins for the repositories it covers
  ([github-apps.md](github-apps.md)). Without `github`, today's per-person rule holds.
- Ben's projects push as Ben (`bryding`), with Ben's token in each project's vault. Final Factory has no `github`, so
  nothing changes for it.
- Only the admin changes `github`, on the Projects page. The hub sends it to the cell over `/internal/project`. When it
  is saved, the cell checks that the token answers GitHub's `GET /user` with that login, and says so if not. Every
  change is logged with who made it.

### 3.5 Request numbers (w11590)

No two portals hand out the same new request number (server/requestNumbers.ts, server/portalNumbers.ts).

- **Each project with a portal of its own has a block of 100,000 numbers**, `requestNumbers` in its record (§3.1): the first
  free one over every number the main portal has used, so the first is w100000 to w199999. An archived project keeps its
  block. The main portal takes every other number and steps over the blocks.
- **When it is given:** when a project is added; when the hub starts, to a project that has none; and by
  `fffctl migrate-h4`, which starts Final Factory's counter there. A rollback goes on after the highest number used.
- **How the cell learns it:** with its settings (`PUT /internal/project`), kept in `cell-project.json`. It counts on in its
  block from then, and answers the highest number it had used before (`usedBefore`). The hub notes that once and goes on
  above it. A cell that has not answered yet still counts as it did, so a project's numbers are its own from the first
  answer on, within about 15 seconds of both running this release (the hub sends the settings again until it answers).
- **Requests filed before keep their numbers.** Between Final Factory's move and this change both portals counted on from
  the same number, so one id there can name two requests. The record's `both` (`above`, `upTo`) says which, and `read_work`
  of such a request says whose it is and to check the title.
- **An id of another portal:** the tools that take a request id say which portal it belongs to. A project other than Final
  Factory is told by its numbers, not its name, since who asks may hold no grant to it (§3.2).
- A project that uses up its block files no more requests until the admin changes its `requestNumbers`.

## 4. Where permissions are enforced

The rule: **the hub decides who reaches a project, and the cell decides what that person may do inside it,** the way
the portal decides today. A cell holds only its own data. The hub is shared, so it keeps its own filters (§4.1, §4.9).

### 4.1 The hub's own routes (Final Factory)

| Path | Before S1 | S1 (built) and later |
|---|---|---|
| `/api/*` | `auth.user(req)`: the session cookie | S1: a login plus the `final-factory` grant. Open without the grant: `/api/me`, `/api/projects`, `/api/admin/*` (which check the admin flag), and the branches before the gate: `/api/health`, `/api/login`, `/api/set-password`, `/api/logout`. `/api/intake/*` takes its own scoped key. |
| `/ws` page socket | login and same origin | S1: plus the grant |
| `/live/<id>` | `liveHub.canWatch` | S1: plus the grant |
| `/mcp`, `/mcp/upload` (server/mcp.ts:66-82) | tailnet only, then an API key; a bound key acts as its login, an unbound one as the owner | S1: a key bound to a login without the grant is refused, because `routeMcp` looks the login up in `auth.userInfo`, which holds only Final Factory people. S2: an unbound key is refused once `projects.json` lists a second project. |
| `/provider`, `/machine` | FFBox's provider, the daemons' links | unchanged: Final Factory's own |
| static files, `/set-password` | open | open |

The first plan said `/mcp` takes an "agent token". No such token exists (review F3). `/mcp` serves people's remote
Claude Code sessions with API keys, and API keys reach nothing under `/api/*`. Workers reach their tools over their
daemon's machine link (`machine/daemon.ts`: `cfg.portalUrl` with `cfg.token`).

Before S2 deploys, each unbound key is issued again as a key bound to its person. The portal logs how many unbound keys
it holds at each start (server/index.ts, "unbound MCP key(s) act for the owner").

The route sweep (§12) walks the `routes` table and, by hand, every branch the request handler takes before it: `/mcp`,
`/mcp/upload`, `/api/intake/*`, `/provider`, `/machine`, `/live`, `/ws` and `/p/*`.

### 4.2 The proxy to a cell: `/p/<id>/{api,ws,live,mcp,machine}`

`provider` is not proxied: a cell has no FFBox provider (§4.8). The page, its scripts and every other static file under
`/p/<id>/` come from the hub (§4.9), never from the cell.

**Requests.**

1. **Who.**
   - `api`, `ws`, `live`: the hub's session cookie, and a grant to `<id>`.
   - `mcp`: the hub applies `tailnetOnly` and the Funnel refusal itself, then takes a hub API key bound to a login with
     a grant to `<id>`. Cells hold no API keys, and the key never reaches the cell.
   - `machine`: the hub applies `checkMachineLink` (w5575's tailnet rule) itself, because `isMachineLinkPath` matches
     only `/machine` (server/machineLinkGate.ts:34). It then pipes the link, and the cell checks the machine credential
     as today.
   - **One answer for no (F15).** Without a hub login or key, every path answers the same 401, whether or not the
     project exists. With one, an unknown project and a project without a grant both answer 404 `no such project`.
     For `machine`, the hub answers an unknown project with the same 401 body a cell gives a bad credential.
2. **Stripped.** `cookie`, `authorization`, every `x-ff-*`, `x-forwarded-*`, `forwarded` and `tailscale-*` header the
   client sent. The cell never sees a hub session or key, and a browser cannot forge an identity.
3. **Kept (F16).** The original `Host` and `Origin`, and the content, range, caching and WebSocket upgrade headers.
   The hub runs the same-origin test on `ws` and `live` upgrades itself, and refuses an upgrade with no `Origin`. It
   applies the CSRF content-type rule to non-GET `/p/<id>/api/*`, since its own rule matches only paths starting
   `/api/` (index.ts:2831-2842). The cell sees the path without `/p/<id>` and runs both checks again.
4. **Added.** `x-ff-user`, `x-ff-ts` (unix ms), `x-ff-nonce` (128 random bits), `x-ff-reach` (`tailnet`, `funnel` or
   `outside`, as the hub's own `tailnetOnly` judged the request) and
   `x-ff-sig: HMAC-SHA256(cell secret, "v1\n<cell id>\n<user>\n<ts>\n<nonce>\n<reach>\n<method>\n<path and query as the cell sees them>")`.
5. **Checked by the cell (F7).** The socket's peer address (`req.socket.remoteAddress`), never `clientAddress()` and
   never a forwarded header: loopback for a local cell, the hub's tailnet address for a remote one (§4.6). Then a valid
   signature under 30 seconds old, a nonce not seen in the last 60 seconds, and a user in the hub's people list for
   this cell. In cell mode, the cell's tailnet-only checks (server/remoteChat.ts:58-65) read the signed `reach`, so a
   Funnel request the hub passed on is still a Funnel request to the cell.
6. **Sockets.** A page socket to a cell carries its user. When a grant is removed, the hub closes that person's
   sockets to the cell, and the cell's next message about people does the same. The cell already closes a page whose
   login has gone (index.ts `openPages`, w5533).

**As built (S2a).** `server/cellProxy.ts` (the hub) and `server/cellIdentity.ts` (the cell). Three points differ from the
list above:

- `authorization` is stripped on every path but `machine`, and there it goes on only in the machine-token form
  (`Bearer ffm_...`): a daemon's link carries its machine token in it, and the cell checks that token as today (item 1).
  A `machine` request is signed with the empty user.
- The hub checks an attachment chunk's `x-ff-upload: 1` and then adds it again (an `x-ff-*` header), so the cell's own
  CSRF rule passes.
- `x-forwarded-proto` is stripped like every `x-forwarded-*` header, so a cell sees plain HTTP: its `Secure` cookie flag
  and `originOf` are not used in cell mode (the cell sets no cookie).

A signed `GET /api/health` is not needed: the cell answers it unsigned, for its unit's health check. Everything else,
static files included, is refused without the hub's signature.

**The answer's side (an adversarial review of the S2a code, 2026-12-08).** A cell runs another project's agents, so the
hub trusts nothing it answers:

- **Headers.** A cell's answer keeps only the headers that describe its body and its caching (`content-*`,
  `accept-ranges`, `cache-control`, `etag`, `last-modified`, `expires`, `vary`, `date`, `retry-after`); every other
  header is dropped, `location`, `www-authenticate`, `nel`, `report-to`, `strict-transport-security`, `alt-svc` and
  `permissions-policy` among them.
- **Content types.** Only an allowed content type goes out: JSON, event streams, plain text, csv, markdown, html (under
  the sandbox policy), pdf, archives, and images, audio, video and fonts. Any other type, every script type among them,
  goes out as `application/octet-stream`.
- **Statuses.** A redirect (3xx but 304), or a status outside 200 to 599, goes out as 502: the browser would follow it
  onto the hub with its method and body.
- **Time and size.** The hub waits 60 seconds for a cell's status line and for a 101. An `/internal` answer is capped at
  64 KB and 15 seconds. Pushes go to every cell at once, one call in flight per cell, and a push asked for while one
  runs runs again after it.
- **Unknown projects.** `/machine` for an unknown project answers as for a cell that is down (502), so it tells nobody
  which projects exist.
- **A project that is not running.** A login that holds a listed project whose cell the hub cannot reach (none yet, or
  not started) gets 503 `project not running`, and its page says "<name> is not running". Everyone else still gets the
  one 404 (F15).
- **The name `hub`.** A new login may not take the name `hub`, which the hub signs its own calls with.

Closed before the first cell runs (the review's leftovers):

- The hub signs the client's address as it judged it (`x-ff-peer`, the last field of the signed string when present).
  A cell's `clientAddress` is that address, so a machine join's `whois` and its wrong-code throttle see the machine,
  not the hub. A request with no `x-ff-peer` (an older hub) still verifies and keeps its socket's address.
- The 15-second sweep also closes a proxied socket whose hub session expired, and ends an MCP call in flight whose
  login or grant went.
- A cell's unsigned `/api/health` names nobody's sockets.
- projects.json, users.json, people.json and the cell secrets are read again only when the file's stat changes
  (`readJsonCached`; each caller gets its own copy).

The signed string has no body digest, which the review asked for. The nonce makes a captured header single-use, the
channel is loopback or WireGuard, and a digest would make the hub hold every upload before sending it.

**Responses (F2).** The hub owns every header a cell's response carries to a browser:

- dropped: `set-cookie`, `service-worker-allowed`, `clear-site-data`, `content-security-policy*`, `access-control-*`,
  `refresh` and `link`;
- forced: `x-content-type-options: nosniff` on every response, and on every response that is not JSON or an event
  stream, the hub's `FILE_CSP` (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`,
  index.ts:2139);
- retyped: a JavaScript or WebAssembly type becomes `application/octet-stream`, since no cell route serves script.

The proxy is plain Node: `http.request` for HTTP and a raw socket pipe for upgrades. It adds no dependency. Uploads
stream through. Bodies are not touched, so large state messages keep the cell's per-message deflate end to end.

### 4.3 The data a cell holds, and why each is private

| Data | Where it lives | Why another project cannot read it |
|---|---|---|
| Ledger (work.json), state, sessions | the cell's `data/` | another process, folder and (on the VM) OS account; the hub never serves it |
| Transcripts and transcript search | the cell's `data/transcripts` | `search_transcripts` and `agent_transcript` read only their own portal's folder |
| Attachments, uploads, reports, review media | the cell's `data/` | served only by the cell's routes, behind the proxy's grant and response rules |
| Vault (Claude, agy, GitHub and Steam entries) | the cell's `vault.json` | its own key, `/etc/fff/cells/<id>/vault.key` (§4.7) |
| Orchestrator memory | the cell's `data/orchestrator-memory` | as above |
| Discord, FFBox, the nightly lab, the ops worker | the hub only | a cell runs none of them (§4.8) |
| Notifications | the hub only: one key pair and one subscription store | a cell hands its notices to the hub, which checks the grant at send time (§4.9) |

### 4.4 Agents and machines

- **Agents.** A worker's tools ride its daemon's machine link. A Wingman worker's daemon is Wingman's child daemon,
  which dials `<hub>/p/wingman/machine`, so its calls reach only the Wingman cell. A person's remote Claude Code uses
  `/p/wingman/mcp` with a hub API key (§4.2).
- **Machine credentials, per project.** When Ben assigns M5 to Wingman, the hub:
  1. asks the cell to issue a machine credential for `m5` (the code `vaultCli machine-credential issue` runs today);
  2. sends it to M5's daemon over M5's own link, as a `project-assign` message;
  3. records the assignment.

  M5's daemon starts a child daemon for Wingman (§5) with that credential. Unassigning reverses this: the hub tells the
  daemon to stop the child, and tells the cell to revoke the credential. A cell knows only the credentials of the
  machines assigned to it, and a Wingman credential cannot open Final Factory's `/machine`, because the hub's machine
  store never had it.
- **Workers on a shared machine.** The worker guard (server/guard.ts, the worker fence) confines writes to the worker's
  sandbox. Reads are not fenced: a worker can `cat` a file in another project's folder on the same disk. This is true
  today with separate instances, and the guard is a seatbelt, not a boundary ([privacy.md](privacy.md)). An OS account
  per project on worker machines is a follow-up (§10). On the VM it is not deferred (§4.7), because portal-side agents
  hold read tools by design.

### 4.5 The hub-cell channel

The hub calls `http://<cell>/internal/*` with the signed headers of §4.2 (user `hub`). The cell refuses `/internal/*`
from any other peer, and the hub never proxies `/internal`. Cells never call the hub: the hub opens every connection.
Each call carries a channel version, and both sides accept the current and the previous one, so a hub and a cell may
run different releases for a while (§4.7).

| Call | Purpose |
|---|---|
| `PUT /internal/people` | the people with a grant here, with their roles |
| `PUT /internal/project` | the settings the hub owns: GitHub identity, `basePath`, `publicUrl`, `cellMode`, and `machines`, where each computer stands with the project (`connected`, `queued` or `leaving`; w11545) |
| `PUT /internal/claude` | the Claude entries its owners lend it from the hub's vault, by their choice (w8926, [vault.md §17](vault.md#17-claude-sign-ins-lent-from-the-main-portal-to-project-cells-w8926)) |
| `PUT /internal/account-state`, `limit` on an account | what this project may use of it and whether it is held (w11810, [vault.md §18](vault.md#18-what-one-project-may-use-of-an-account-w11810)); `POST /internal/account-events` with `usage: true` asks what it used |
| `PUT /internal/account-state`, `weeklyCaps` | the main portal's weekly caps of the Claude accounts lent to this project, percent by entry id (w11814, [vault.md §17](vault.md#an-accounts-weekly-cap-in-the-projects-it-is-lent-to-w11814)); absent or unreadable, the project keeps the last ones |
| `PUT /internal/census` | the machine census (§6), every 15 s |
| `POST /internal/machine-credential` | issue or revoke a credential for a machine |
| `POST /internal/notices` `{boot?, after?}` | the cell's notices since the hub last asked, for the hub to send (§4.9); polled every 5 s, not a stream |
| `POST /internal/badge` | counts for the tab bar: what waits on each person (their "Waiting on you"), per login; no titles |
| `POST /internal/master-outbox` `{boot?, after?}` | outbound `message_master` messages from a person's project orchestrator to their All projects (master) orchestrator (w10694); polled every 5 s |
| `POST /internal/master-reply` `{id, person, text?, problem?}` | the All projects (master) orchestrator's reply (or error) back to the originating project orchestrator (w10694) |

S2a builds the first two calls, with the channel version in an `x-ff-channel` header (now 1; 0 is also taken). The hub
sends both at start, when a grant changes, and every ten minutes, and the people before it passes on a person's first
request to a cell whose last list did not name them (w8913, `CellProxy.peopleFirst`, waiting up to 5 s: a login made
by `fffctl user add` or `user probe` was otherwise refused until the next 15-second push); a cell keeps the settings in
`data/cell-project.json`, writes its people to its `users.json` with no password, and closes the sockets of a person
taken off. The census comes with S4 and the machine credentials with S3; until then a cell answers them 404. The
notices and the badge came with S2c (§8, "Built in S2c"). Both are POST, not GET: the hub signs a call over its path
alone, so the hub's place in the cell's log goes in the body.

### 4.6 Remote cells

A cell may run on another host (`cell.url`), reached over the tailnet with the signed headers of §4.2. S5a uses this to
put the running instances on BEAST under the hub before their data moves.

- **The hub does not trust a remote cell (F7).** On a worker machine (BEAST, M5) every agent there can read the cell's
  files, its `hub-secret` included (§4.4). That exposes that one project, as today. It never exposes the hub: the
  secret is per cell, and the hub treats the cell's responses by the rules of §4.2.
- **A remote cell accepts only the hub's tailnet address,** judged by the socket's peer. It refuses loopback, so an
  agent on the same machine that read the secret cannot use it, and traffic from that machine's `tailscale serve` or
  Funnel (which arrives from loopback) cannot reach it.
- **Before an instance becomes a remote cell:** its Funnel or serve entry comes off (Lens Scout's on BEAST's 443,
  Wingman's on BEAST's 10000); `trustProxy` goes off; it keeps its port for the hub only.
- **The tailnet policy** lets `tag:fff-portal` reach only the machines' port 22 and BEAST for backups (§1). Ben, as
  tailnet admin, adds a grant for each remote cell's port.
- Hub-to-cell traffic is plain HTTP inside WireGuard.

**As built (S5a).** An instance goes under the hub in place: its data, vault and runtime stay where they are.

- **The registry.** The admin adds the project on the Projects view as "a portal already running on another computer":
  its address (`http://<tailnet IP>:<port>`, nothing more) and the machine it runs on (`cell.url` and `cell.machine`,
  server/projects.ts). An address another cell has already is refused. The record carries `importLogins: true` until
  the hub has its logins.
- **The secret reaches the instance without a person or an agent copying it.** A daemon that runs children says
  `cellSecrets` in its hello; the hub then sends `cell_secret` for each remote cell on that machine, and again on each
  reconnect. The daemon writes it to `<worker root>/secrets/cells/<project>/hub-secret` (folder 0700, file 0600, through
  a temporary file and a rename, only when it changed; machine/cellSecrets.ts) and answers `cell_secret_saved`, which the
  hub logs without the secret. No protocol bump: an older daemon never says `cellSecrets`, so it is never sent one.
- **The switch.** `scripts/instance/to-cell.ts` (run by the ops worker) sets `cellMode`, `trustProxy: false` and
  `host: 0.0.0.0` in the instance's config.json, kept first as `config.json.pre-cell`, and the instance's `expect` in
  instances.json. `0.0.0.0`, not the tailnet IP: update-all.ts checks each instance's health on `127.0.0.1`, and the
  cell's own peer check (the hub's tailnet IP only, `/api/health` exempt) keeps everyone else out. It prints the steps
  left: the Funnel or serve entry off, the restart, and each of the instance's daemons dialled at `<hub>/p/<project>`
  (their daemon.json `portalUrl`; their machine tokens stay good, since the cell keeps its own machines.json).
  `--hub-url <hub>` does that last step itself: it files `data/restart.request` with `relocate: <hub>/p/<project>`, so
  the instance's portal drains, sends each connected daemon there (`relocate`, docs/restart.md), writes
  `relocate.result.json` and exits; then its task is started again as a cell. A daemon takes a `/p/<id>` URL only from
  this change on, and only when the hub's host is pinned for it: relocate.result.json names any that refused, and the
  ops worker sets their `portalUrl` by hand. Without the step a daemon dials the cell straight and is refused (403
  "not from the hub", named in the refusal and in the daemon's log); the updater reads that refusal as a wrong
  `portalUrl`, stops waiting at once and puts no old code back (w8913, Light Tree's update of 2026-12-09, which waited
  40 minutes and then put the old code back to no end).
- **The logins.** An instance's users.json is replaced by the hub's people the first time the hub sends them. Before that
  write the cell keeps its logins in `data/users.pre-cell.json` (0600, written once, only when some login has a
  password). The hub asks for them with `POST /internal/logins` within a minute of the cell answering (and again from
  the "Bring in its logins" button), checks the answer whole (server/cellLogins.ts), and adds each new name to
  people.json with that one project, its hash unchanged, so each person signs in with the password they had. Two points
  differ from §9.1 step 3: **a name the hub has already is kept exactly as the hub has it and gains nothing** (a remote
  cell is untrusted, F7: it must not be able to grant a hub login anything, nor make one of its names take over a hub
  login); the admin grants such a person the project by hand. And a hash is taken only with the hub's own scrypt
  parameters, so a cell cannot make a sign-in at the hub cost more memory or time.
- **Undo:** `to-cell.ts --undo` puts config.json and the logins back (users.json and people.json from
  users.pre-cell.json; what it replaces is kept as `*.cell.json`) and prints the rest: the Funnel or serve entry back,
  the restart, the daemons dialled at their own address again (`--portal-url <its own base URL>` files that relocate),
the project archived at the hub.

### 4.7 A cell on the VM

- **An OS account per cell (F1).** `fff-<id>` owns `/srv/fff/projects/<id>`, mode 0700. The cell's portal runs as that
  account in its own unit, `fff-cell@<id>.service`. It reads the release folder it runs (public code) and nothing else
  under `/srv/fff`. Before the first cell starts, S2 checks that `/srv/fff/data`, `secrets`, `config` and `home` are
  closed to other accounts *[unverified: their modes today]*.
- **Its agents in their own unit and views (F1).** Each cell gets an agent socket and unit template of its own
  (`fff-<id>-agent.socket`, `fff-<id>-agent@.service`), made from `fff-agent@.service.in`, whose views hold only the
  cell's folders and nothing of `/srv/fff/data`. The hub's unit stops `fff-agent@*.service` before each start
  (fff-portal.service:33); that pattern does not match the cells' names, so a hub restart no longer kills a cell's
  agents.
- **No fallback (F1).** When the launcher refuses, a cell's agent does not start, and the cell's owners and the admin
  are told. A cell never runs an agent as its portal account, as the hub can today (`tokenPipeSpawner`,
  server/agentAccount.ts:456).
- **Until this exists, no project with a person outside Final Factory runs as a local cell.**
- **Creating a cell takes root.** The hub writes a request file that a root path unit acts on, the way
  `data/update.wanted` starts `fff-update` today (fff-update.path). `fffctl cell create <id>` adds the account, the
  folder, the units, the vault key and the hub secret. `fffctl cell archive <id>` stops the units and keeps the folder.
- **Supervision (F10).** `fff-cell@<id>` has a `MemoryMax` set from S2's measurement, `Restart=on-failure` and a start
  limit of 5 starts in 10 minutes. Past that it stays down, its tab says "<name> is not running", and the admin is
  told. A hub restart does not restart cells. Their page sockets and machine links drop with the hub and reconnect.
  A cell's own restart leaves its machines' agents running, as the hub's does, unless its config says
  `machines.keepAgentsOnRestart: false` (w11567).
- **Deploys (F10).** The hub's verify (`fff-update`) never looks at cells. After the hub is verified, the cells
  restart one at a time onto the new release, each after draining its own coordinator turns. A cell that was healthy
  on the previous release and fails on the new one, with its config unchanged, goes back to the previous release
  alone, and the admin is told. A cell never rolls the hub back. For `/p/<id>/` the hub serves the web build of the
  cell's own release, so the page always matches its cell.
- **Backups (F14).** `fff-backup` archives `projects` beside `config data agents home secrets` (fff-backup:54). Each
  cell's vault key is `/etc/fff/cells/<id>/vault.key`, root's and outside `/srv/fff`, so the backup's key check passes.
  It reaches the cell by `OpenFile=`, as the hub's key does (fff-portal.service:55), in a drop-in `fff-cell create`
  writes for each cell (`/etc/systemd/system/fff-cell@<id>.service.d/vault-key.conf`): `OpenFile=` expands no `%i`, so
  the template cannot hold it (the first VM run failed at step FDS with the line in the template). S2 adds one cell to
  `fff-backup-drill`.

**As built (S2c, the VM's half).** `deploy/vm/guest/fff-cell` (`fffctl cell`), `units/fff-cell@.service`,
`units/fff-cell-apply.{path,service}`. Where it differs from the plan above, or is still open:

- **Requests.** The hub writes the cell's secret to `secrets/cells/<id>`, then `data/cell-requests/<id>.json`;
  `fff-cell-apply.path` starts `fff-cell apply` as root, which checks every field (the id, the action, the port in
  7411-7499 and free, `publicUrl` exactly `http(s)://host[:port]/p/<id>`, the name cut to 64 printable characters), runs
  `create` or `archive`, writes `data/cell-results/<id>.json` (fff's, 0600) and removes the request. A malformed request
  gets `ok: false` with a one-line error. A request file whose name is not an id is removed unanswered.
- **create** makes or repairs, never wipes: the account `fff-<id>` (nologin, its own group, never in `fff`'s), the folder
  (0700, the cell's) with `config data secrets home`, `secrets/hub-secret` copied from the hub's, the vault key (root's,
  0600), `config.json` only when missing (a repair rewrites `cellMode` and `publicUrl` alone and refuses another port).
  It records the cell in `/etc/fff/cells/<id>/cell.json`, closes `/srv/fff/{data,secrets,config,home}` to other
  accounts, makes or repairs its agents (below), enables and starts `fff-cell@<id>` and waits up to 2 minutes for its
  `/api/health`. **archive** stops and disables the unit and its agents' units and keeps the folder, the accounts, the
  key and the port.
- **The unit.** The hub's release, node and hardening, plus `TemporaryFileSystem=/srv/fff` with the release (read only)
  and the cell's own folder bound in: a cell sees nothing else of `/srv/fff`. Its memory cap is
  below. `fff-cell@` does not match the hub's `fff-agent@*.service` stop.
- **Its memory (w11540).** Final Factory's cell was killed at its 1.5G cap seconds after each start on 2026-12-24.
  *Measured* on biscuit, 2026-12-25, single short runs on made data with no chat running: a cell peaks at 317 MB empty,
  817 MB with 8,872 agent sessions, 762-957 MB with 17,745. Caps:
  - What took the live one past 1.5G, then past 3G (*measured*, 2026-12-26: seven kills in 30 minutes, about 2.9 GB held
    each time), were jobs that read whole transcripts at each start. The secret scan and the search index now read any
    transcript a few MB at a time (`server/filePieces.ts`). *Measured* on biscuit on made data of the live cell's shape
    (2,862 transcripts, 2.9 GB of text, the largest 500 MB): a start's peak went from 2,300 to 988 MB with the scan, from
    1,647 to 787 MB without it. The data guard's compressing and the spend record's jobs read the same way: compressing one
    300 MB transcript went from 1,062 to 158 MB, reading a 120 MB one for the spend record from 395 to 235 MB. A scan stopped midway goes on
    where it stopped (docs/vault.md). A start logs what the data folder holds as `data: …` (counts and sizes, no names).
  - At rest, half of what the process held was freed memory glibc had kept. The unit sets `MALLOC_MMAP_THRESHOLD_` and
    `MALLOC_TRIM_THRESHOLD_` to 256 KB, which stops glibc raising them as it runs: *measured* on biscuit on the same data,
    65 s after a start, one run each side by side, 693 MB went to 555 MB. `MALLOC_ARENA_MAX=2` gave little on top (541 MB).
  - The portal logs its own peak (`memory: this process peaked at …`, `server/memoryLog.ts`) 2 minutes after a start and
    when it has grown by 100 MB. systemd's "memory peak" and `memory.peak` count the file cache too, which the kernel takes
    back at the cap, so they read as high as the cap on a healthy cell.
  - `fffctl cell status <id>` shows the programs' own memory (`anon` in the cgroup's `memory.stat`) apart from the file cache
    and the total. Its act-now line, two thirds of the cap (*a guess*), is about own memory alone: on 2026-12-27 a total of
    4,695 MB was taken for a leak while own memory was 1,545 MB (*measured*). fff-health's line before a restart of the hub
    names the same two. No alert is sent on a memory reading: the watchdog's and the hub's alerts go by a cell that is down
    or killed.
  - `fff-cell memory-for <id>` gives the cap: 1 GB, plus 256 MB per 1,000 sessions, at most 3 GB or half of the VM's room,
    whichever is more (*a guess*: headroom over the 3 GB the live one was killed at), and never more than the VM's memory
    less 4.25 GB for the hub (`CELL_HUB_RESERVE_MB`; its
    highest recorded peak is 4.1 GB, file cache included) and the other cells' caps, though never under 1 GB. `create`
    uses it, `create --memory-max` over that room is refused, and each deploy raises a running cell's cap when its data has grown (it never lowers one).
  - The cap is written to `/etc/systemd/system/fff-cell@<id>.service.d/memory.conf`. Drop-ins apply by file name, so it wins
    over `systemctl set-property` (`50-MemoryMax.conf`). A higher cap a person set that way, or in a drop-in of their own, is
    taken over as the cell's recorded cap at the next sizing.
  - When the VM itself runs short the kernel ends an agent first, then a cell, the hub last (`OOMScoreAdjust` 500, 300,
    -500). An agent has a cap of its own (`MemoryMax=3G`) outside the cell's.
  - A chat whose Claude Code transcript is over 128 MB is cut to its last two compactions before it resumes
    (`server/transcriptTrim.ts`, docs/transcript-seal.md): Claude Code reads all of it into memory (*measured*: 2,742 MB for
    2,263 MB).
- **A cell that is down (w11540).** `fff-watchdog` looks at every active cell each 30 s. One that failed is started again
  after 2 minutes, then 4, 8, up to once an hour, for as long as it takes, and only while the VM has the cell's whole cap
  free; one that runs but has not answered for 5 minutes is restarted. Before each start its cap is sized anew
  (`fff-cell raise-memory`). A cell that has not yet run for 10 minutes in a row on this VM
  (`/etc/fff/cells/<id>/seen-running`) gets five restarts, then the watchdog gives up and the owners are told so. A cell that
  systemd itself started again three times within 15 minutes counts as down although its unit is active at each look: its cap
  is sized anew at each such restart, for the next start, and it is well again after 15 minutes with fewer than three. It never
  starts one a person stopped (disabled), or anything while the watchdog is paused. The hub (`server/cellDownAlert.ts`) tells the owners and its orchestrator once when any cell, on the VM
  or on another computer, has not answered for 3 minutes, with the project's name and the cause, and once when it is back; what
  it told is in `data/cell-down.json`, so a deploy does not repeat it. On another computer the cell's own supervisor
  (`scripts/supervise.ps1`) starts it again.
- **A cell with no computers (w11545).** A cell keeps a record of every computer it ever knew, so one the hub has not
  connected to the project used to show there only as offline. The settings push now carries `machines`; the cell notes it on
  each record (`Machine.projectLink`, `shared/projectLink.ts`), and its list_machines, its refusals and the computer's page say
  "not connected to this project yet", "waiting to be connected" or "being disconnected". The hub
  (`server/noComputersAlert.ts`) tells the project's owners and the admins once when a project has had no connected computer for
  15 minutes, and once when it has one again; what it told is in `data/no-computers.json`.
- **An owner starts a stopped cell (w11544).** The down message says so in plain words: "Start the <id> project's portal." The
  owner's orchestrator calls `ops_worker` `cell_start` ([ops-worker.md](ops-worker.md#starting-a-projects-stopped-portal-w11544)),
  which ends in a `start` request here. `fff-cell start <id>` takes only a cell that exists, is recorded active and is failed or
  stopped. It gives it the cap `memory-for` works out (or the one asked for, within what the VM can spare), clears systemd's
  failed state and the watchdog's count, starts it and waits for `/api/health`. Port, name, config, key and data stay; nothing
  is repaired. A start request older than 15 minutes is refused.
  An owner can also click **Start** on the stopped project's page (`POST /api/projects/<id>/start`): the hub writes the same
  request, with the computed cap. It takes only the owner's own signed-in click (`auth.ownClickRefusal`; `portal_action` is
  refused), only for a cell on this server that does not answer, and never replaces a request root has not finished.
- **Its agents (no fallback).** `create` makes the cell's agents' account `fff-<id>-agent` (nologin, its own group,
  never sharing a uid or group with `fff`, `fff-<id>` or `fff-agent`), its folder `/srv/fff-cell-agents/<id>` (the
  agents' working folder and home, 0700) and three units in `/etc/systemd/system`: `fff-<id>-agent.socket`
  (`/run/fff-<id>-agent/claude.sock`, 0600 `fff-<id>`), `fff-<id>-agent@.service`, rendered from the hub's
  `fff-agent@.service.in` (`install_scripts` keeps a copy in `/usr/local/lib/fff/units`), and
  `fff-<id>-agent-views.service`, which runs `fff-agent-views start <id>`. The views are idmapped binds of the release
  and of the cell's own `base`, `config`, `data`, `home/.claude` and `data/orchestrator-memory`. Each source must be the
  cell's account's real folder (no link, its realpath, owned by `fff-<id>`), and a missing one is made as that account.
  Inside an agent's unit `/srv/fff` is empty except for those views: nothing of `/srv/fff/data`, the hub's secrets or
  home, or another cell. The unit has the hub agent's hardening and its own pid namespace. `fff-agent-launch` takes the
  cell's folder from the unit (`PORTAL_DIR`, `AGENT_UNIT`): an agent's folder must be under the cell's folder or the
  release. Its fence probe also reports the hub's folders and `/etc/fff/cells`. None of these names matches
  `fff-agent@*.service`. `create` is a repair: it rewrites a unit only when it differs, restarts the views and the socket
  only when changed or down, and checks the views (`fff-agent-views check <id>`) before the cell starts. `archive`
  disables the socket and the views and stops every `fff-<id>-agent@` instance. `fff-cell restart-running` repairs
  each running cell's agents too, so cells made before this get them at the next deploy.
- **The portal's side.** `fff-cell@.service` names the socket in `FFF_AGENT_SOCKET` and stops `fff-%i-agent@*.service`
  before each start and after each stop, as the hub's unit does with its own. `NoExecPaths` is not lifted at all:
  `/srv`, `/tmp`, `/run`, `/dev/shm` and `/home` stay no-exec for the cell's portal, which only connects to the socket;
  exec happens in `fff-<id>-agent@.service` alone. In cell mode (`cellMode.project`, server/agentAccount.ts
  `cellAgentOptions`) every agent goes through that socket, whatever the hub's agent-account mode, switch file or
  breaker. On any failure before the launcher's OK (no socket, a refused connection, `ERR`, no answer), or a stall after
  it, nothing starts. The SDK's process errors and exits, the cell's journal logs why, and `notifier.host` alerts the
  cell's owners once per reason every 6 hours, naming `fffctl cell create <id>` as the repair. The admin hears of it
  through the cell's notices to the hub (`/internal/notices`, §4.5 and §4.9), not through a path of its own. A cell unit under
  systemd that names no socket (one from before this) refuses the same way. A cell run by hand outside systemd starts
  agents as before. One known gap of the exec fence: a process can still run code from a memfd.
- **Deploys.** After the hub's verify, and after a hub rollback, `fff-update` starts `fff-cell restart-running` in a
  unit of its own: each running cell restarts onto the hub's current release, one at a time, with a 2-minute health
  wait. A cell that does not come back is reported to the dispatcher; the hub is not touched. There is no per-cell
  rollback and no drain of a cell's turns before its restart. The hub sends such a cell no update call: it reads the
  commit in the cell's `/api/health` for up to 10 minutes and logs `cell <id>: runs the hub's release, now on <commit>
  like the hub`, or that it did not come to that commit and what it last answered (w11189).
- **Backups.** `projects` is archived with the hub's folders; the backup refuses to run if `/etc/fff/cells` is under
  `/srv/fff`, and the drill checks the first cell in the archive (its config, data JSON and its vault copy against its
  own key) and that no hub or cell key is in it by content hash.
- **Not done:** the "<name> is not running" tab and the admin's alert when a cell hits its start limit, a cell's own web
  build, and an uninstall of a single cell (the host's uninstall removes the whole VM).

### 4.8 What a cell does not run (F6)

**Whose CI (w11565).** One portal looks after the CI of ffu and FinalFactory (the CI queue, the trunk watch, mass merges):
Final Factory's cell, or the one portal of an install that has no such cell (`ownsGameCi`, server/config.ts). The main
portal beside that cell, another project's cell and another project's own portal do not poll them. Polling was not harmless:
the trunk watch acts on what it reads, so two portals would each have filed a red trunk's fix.

**The base clone (w11565).** Each portal, main or cell, says it once when its base clone has had no good refresh for an hour
(the fetch failed, or HEAD could not move), and once when it works again (`BaseFetchAlert`, server/baseRefresh.ts; kept in
`<dataDir>/base-fetch.json`). A cell whose clone is its own (`base/` beside its `data/`) does not stop at modified files:
it keeps them, staged and not, as a commit under `refs/ff-saved/<time>-<commit>` in that clone, logs the ref, puts them
back and moves HEAD. `git -C <base> show <ref>` reads one; nothing deletes them. Anywhere else modified files hold HEAD, since
a person may be working there. Final Factory's cell needed it: the move copied the clone with `fs.cpSync`, which makes
relative links absolute, so git read `AGENTS.md` as modified and HEAD never moved. The move now copies links as they are.

One switch, `cellMode`, set by the hub (§4.5) and read where each service is built. A test starts a cell and checks
that none of the "off" rows runs.

As built (S2a): config `cellMode` is `{ "project", "hubPeer", "secretFile" }` (server/config.ts `checkCellMode`), set in
the cell's own config.json, since S2c makes the units that write it. A cell logs one line at start naming every service
it left off, and `server/cellProxy.test.ts` checks it. Two rows stay on in S2a: push keys and subscriptions (§4.9; the
browser's notices come with S2b and S2c), and bench holds, timed runs and Unity slots (machine-wide; they move to the
parent daemon in S3). The backup trigger is the host's `fff-backup` unit, not the portal, so there is nothing in a cell
to turn off.

| Service | Built at | In a cell |
|---|---|---|
| Ops worker (root tools on the VM; its people `lothsahn` and `ben` are fixed) | agents.ts:1329, opsWorker.ts:50-55 | off |
| AutoDeploy | index.ts:4019-4021 (`systemdSupervised()`) | off |
| Machine rollout | server/machineRollout.ts | off: the parent daemon restarts children (§5) |
| Its own daemon installs: add_machine (ssh or `local`) and the offline redeploy | machines.ts `cellDeployRefusal` | off (w8913, 2026-12-10): a cell's own install is the default FFFactoryDaemon task in `%USERPROFILE%\.ff-factory`, the hub's task name on every computer. The Wingman cell's add_machine of its own host BEAST re-pointed BEAST's FFFactoryDaemon task every 30 minutes, and BEAST's daemon update refused from then on. A computer comes to a cell from the hub (`PUT /api/admin/projects/<id>/machines/<machine>`); a worker_install record is still made. On Windows the install also refuses a task that runs another folder, and the uninstall leaves it (machineDeployWin.ts `TASK_OWNER_FN`) |
| FFBox provider (`/provider`) and Max | index.ts:364-366 | off, and not proxied |
| Intake (nightly, FFBox, Discord), bug threads, lab fixtures | index.ts:732, :1103-1143 | off |
| Outside watch, host health, path health, unit watchdog | index.ts:538, :965, :1042, :1067 | off: they watch the host |
| Batch reverts, the master batch watch, the ffu post-merge watch, CI test history, gate tuning | index.ts (`cellSkips`) | off (S2c): they act on Final Factory's repos with the machine's gh login. A cell started on BEAST with them on tried to open three ffu reverts (GitHub refused each, a merge conflict) |
| Voice's automatic install | index.ts (`voice.autoInstall`) | off (S2c): it downloads Whisper and its CUDA wheels; the Install button still can |
| Backup trigger | the host's | off |
| Push keys and subscriptions | notify.ts:72-79 | off: the hub's (§4.9) |
| Logins, passwords, API keys, device approval | auth.ts | off: the hub's |
| Bench holds, timed runs, Unity slots | index.ts:602-628, :686 | off: machine-wide, the parent daemon's (§5) |
| Dispatcher, orchestrators, ledger, vault, data guard, GitHub tokens | | on: the cell's own |

Wingman's instance today has `auto-deploy.json`, `intake.json`, `max.json`, `ffu-postmerge.json` and
`machine-rollout.json` in its data folder, so these services start in an instance portal now *(measured; whether each
acts there is not checked)*.

### 4.9 The browser: one origin (F2, F8, F9)

**What the deployment allows** (§1): one public name, `fff.tailedfcad.ts.net`, through Funnel, which serves only the
node's `ts.net` name and the ports 443, 8443 and 10000. There is no front that could give `wingman.<host>`. Ports
would give two more origins, not six, and cookies ignore the port, so a port would separate script and storage but
not the session cookie.

**Chosen: one origin, and the hub owns what the browser runs.**

- The hub serves the page, scripts, styles, workers and manifest for every project from its release folders. The
  proxy carries data only (§4.2).
- The page's CSP names script sources by path: `script-src 'self'` (server/webStatic.ts:97-114) becomes the hub's
  `/assets/`, `/voice-tap.js` and `/sw.js`, and `worker-src` becomes `/sw.js`. Nothing under `/p/` can then run as
  script on the hub's origin, even through markup injected into the page.
- The proxy owns response headers (§4.2).
- What is left is a bug in the page that turns a cell's JSON into markup. The one `innerHTML` site is Mermaid's SVG,
  drawn with `securityLevel: 'strict'` (web/src/components/Mermaid.tsx:12). That is the exposure the page already has
  to agent text.

**Why not an origin per project now.** No host name per project exists, and each origin would need its own login
hand-off, device approval and push subscription. If a probe shows Funnel serves a Tailscale Service name
(`wingman.tailedfcad.ts.net`), a later stage (S7) gives each project its own name, with the hub's session cookie
host-only and a signed one-time hand-off; the rules above stay *[unverified: Funnel on Service names]*.

**Push (F8).** One VAPID key pair and one subscription store, the hub's (`data/vapid.json`, notify.ts:72-79). The hub
reads each cell's notices (§4.5) and sends them with the project's id and path, after checking the grant at send time
(S1's `mayHear` does this for the hub's own notices). The service worker's click opens the path in the payload
(web/public/sw.js, S2b). The manifest keeps `start_url` and `scope` `/`. The hub's `/` shows a login without
the Final Factory grant its projects, as S1 does.

**Saved state (F9).** The project id goes into every key the page stores: the IndexedDB `ff-page` key `last`
(web/src/pageCache.ts), the `ffsb.kept.*` drafts (web/src/keep.ts), `ffsb.meters` and the service worker's cache, and
into `holdsOwnCopy` (shared/pageCache.ts:62). The base-path helper (§8) builds them. When `/api/projects` stops listing
a project, the page deletes that project's keys.

### 4.10 One sign-in for every tab

Ben (2026-12-09): "ok i want user's credentials to work once, so if i click a tab i should already be signed in in
virtue of even seeing the tab."

There is one login, the hub's. A cell has no login of its own in cell mode: `Auth.user()` there reads only the user
the hub signed onto the request (§4.5, server/cellIdentity.ts), and the hub signs it only after the grant check, so
seeing a tab already means the hub let that person in. The cell still checks the user is one of its people, the list
the hub sends it (`PUT /internal/people`, every 15 s on a change and every 10 minutes).

That list can lag: a user granted a minute ago, a cell just converted or restarted. The cell then answers 401, and
the page used to show a login form for it, a second sign-in that could not work. Now:

- The hub turns a cell's 401 on `/p/<id>/{api,ws,live,mcp}` into 503 `project getting ready` (an upgrade into a 503
  refusal), logs `cell <id>: refused a login the hub let in (...)` at most every 5 s, and sends the cell its people
  at once (server/cellProxy.ts). `/machine` keeps the cell's own answer: a daemon signs its own requests.
- The page shows "Opening <name>..." with "You are signed in" for that 503, never the Login page, and opens the tab
  by itself when the cell answers (web/src/api.ts, store.ts, ProjectTabs.tsx `ProjectDown`).
- A tab the login lacks stays 404 `no such project` (§4.2), so it answers as if it were not there.
- `fffctl user probe` checks each held tab opens signed in (§12).

## 5. Machines: registered once, one daemon per project

- A machine enrolls once, with the hub, as today. Its daemon is the **parent**. It keeps running Final Factory's work,
  and its config and folders do not change.
- When the hub assigns the machine to a project, the parent writes the child's `daemon.json`:
  - `root` is a sibling of the parent's root, `<parent of root>/ff-<id>`, never inside it (F12). For an instance that
    moves (S5b), it is that instance daemon's existing root, adopted in place (F11);
  - `appDir` is `<root>/daemon`, always derived and never copied from the parent's config (machine/daemon.ts:795);
  - `portalUrl` is `<hub>/p/<id>`, and the credential is the one the hub sent, in `<root>/secrets/machine-token`;
  - `repoPath` is the project's own clone under the child's root: the instance daemon's clone for a moved instance,
    else made at first start from the project's repo. Game sandboxes stay Final Factory's;
  - the agent-slot count is the project's cap, and `CLAUDE_CONFIG_DIR` is its own, under its root.

  The parent then starts `node machine/daemon.ts` from its own app folder, with that config.
- **The parent supervises its children.** It restarts a child that exits, with backoff, and stops them when it stops.
  When the parent updates (machineRollout), it restarts its children on the new code. A child that does not say hello
  on the new commit within 10 minutes is a failed rollout of that project on that machine: its cell and the admin are
  told, and the parent's own rollout is not failed by it. On unassign, the parent stops the child and leaves its
  folder; a later clean-up may remove it once no repository in it holds unpushed work.
- **Machine-wide state is the parent's (F12).** Pause, bench holds, quiet, Unity and editor slots and the slot queue
  stay in the parent's `appDir` (machine/daemon.ts:1370-1524). A child asks the parent over a local channel (loopback,
  with a per-child token the parent writes into the child's folder) before it starts a worker. A paused machine or a
  held bench refuses the child too.
- **Admission (F13).** The parent sees the whole machine, so it decides every start, its own and its children's,
  against the machine's agent limit (`agentLimit`), each project's cap and reserve, and the holds. A reserve is a
  floor only while the project has work waiting: when a slot frees, a project under its reserve with a start waiting
  gets it first. Nothing running is stopped. A refused start goes back to its dispatcher's queue with the reason.
  With `steadyFfu` on the computer (w11648, off by default) the reserve of each running child is a floor at all times (never the computer's last place, and no start of it under memory pressure): a
  project whose portal reads the computer as full sends no start, so no refusal says that it waits.
- **Sweeps.** Children's roots are siblings, so the parent's clean-up, leftovers and disk scan never walk them. The
  leftover reaper compares worker roots exactly (`sameRoot`, machine/leftovers.ts:956), so another root's processes
  are left alone. A test proves both (§12).
- **Every OS.** The child is the same daemon, started the same way on Windows, macOS and Linux (CLAUDE.md, w6996).
  macOS's Seatbelt profile takes the child's root as its write root.

**As built (S3).** The pieces:

- **The cell:** `server/cellMachines.ts` answers `POST /internal/machine-credential`. The body is `{machine, action:
  "issue" | "revoke", cap?}`. It is routed by `cellInternal` after `CellIdentity.verify`, so only the hub's signed channel
  reaches it. Issue makes the machine's record (no ssh, its cap as `agentLimit`) or replaces its credential. Revoke
  drops a live link. The record stays.
- **The hub:** `PUT` and `DELETE /api/admin/projects/<id>/machines/<machine>` (server/index.ts; the admin, and a
  project's owner while §3.2's setting is on), with a
  machine picker on the Projects tab (web/src/components/Projects.tsx).
  - Assign refuses Final Factory, an archived project, and a machine whose daemon did not offer `childDaemons` in its
    hello.
  - It then gets the credential from the cell, sends `project_assign {project, cap, reserve, token}`, and records
    `machines` in projects.json.
  - Unassign sends `project_unassign` and asks the cell to revoke. If the cell does not answer, the unassign is still
    recorded, and the answer carries a warning.
  - **A full-profile share is let go in two steps (w11545).** The hub marks it `leaving`, keeps its credential, and sends
    `project_unassign`. The computer starts nothing more of the project, waits until its workers' turns have ended (a job an
    idle worker left running gets up to an hour, and a portal that is away up to 15 minutes to take their last words), stops the
    child, takes the game sandboxes back and answers `project_unassigned`; only then does the hub revoke and forget it. An
    offline computer is asked at its next hello (`project_sync` leaves the share out of both its lists). Assigning it again meanwhile takes
    the mark away. The admin asking a second time, of a computer that is offline or whose program is too old to answer,
    ends it at once. **While it waits (w11573)** the daemon says which workers still run (`project_leaving`), and the page names
    them. An admin can end them with `DELETE ...?force=1`, offered where the daemon's hello says `projectForce`: they are ended
    and no file is deleted. The cases are in docs/two-portals-first-connection.md, "The rare cases".
  - Archiving a project unassigns its machines' children. Bringing it back needs a new assign.
  - At each hello that offers `childDaemons`, the hub sends `project_sync` with the machine's projects, and in
    `gone` those whose own record no longer gives them the machine. A child of a project in `gone` stops. A child in
    neither list goes on (w11567), so a list cut short, or a hub that lost its records, ends no project's workers; the daemon
    logs it. A daemon from before w11567 stops every child not listed.
  - **Whose a thing is** (w11567, `machine/scopeLabel.ts`): what a daemon makes carries its scope, `hub` or the project's id, as in
    `FF_DAEMON_SCOPE`. It is `scope` in an agent host's `place.json`, in each sandbox of `sandboxes.json` and in a worker's note in
    `.ff-workers`; `label` (with the session it is for) on an ffu slot in `slots.json`; and `.ff-owner.json` in a worker's temp
    folder. Nothing acts on it yet. No label means "not known", never the hub's: older code writes none and drops the one in a
    note it rewrites, and what is not known is kept. A worker can write the last two, so they are a hint, never a permission.
  - **Whose what has no label is** (w11567, `machine/ownerRecord.ts`): an agent from before the labels, one whose host folder is
    gone, and every light folder. Each daemon writes its own down in `owners.json` in its app folder, which no worker can write
    to: at its start every agent in its hosts folder, then each agent it starts, a light folder when it makes one, and every 15 s
    all its light folders (on a root it shares, those it made). An agent two scopes claim counts as nobody's. An agent not seen
    for 60 days leaves it. What is asked of an agent (`machine/door.ts`) goes by its label, else by this record; of a light folder
    or a file in it, by this record. A late stop of an agent that no longer runs here and that nothing names finds nothing to do
    and is let through, its removal only once no host or temp folder of it is left.
- **The parent:** `machine/childDaemons.ts`. It writes `<parent of root>/ff-<id>/daemon/daemon.json` (`childConfig`) and
  the credential, in a secrets folder locked to the owner (icacls on Windows, 0700 elsewhere). It keeps
  `daemon/children.json` (no tokens), and it starts `node <its app folder>/machine/daemon.ts <that config>`. The child's
  output goes to `<child root>/logs/daemon.log`. Past 50 MB, the log is moved aside at the child's next start. Its stdin is a pipe, and the child quits when
  the pipe closes, so it cannot outlive its parent.
  - `children.json` is saved before anything acts on it, with a copy beside it (`children.json.last`) read when the first cannot be.
    With neither readable the computer does not guess who owns its folders: it cleans up nothing, refuses to assign and unassign,
    and reads again until one is.
  - A child that exits is restarted with backoff. A new credential restarts it at once.
  - The parent's own start (after an update, say) starts its children again on the new code.
  - **One left behind (w11614, `machine/childRunning.ts`).** The parent exits long before its own forced stop of a child, so a
    hung child, which never sees its stdin close, outlived it. Each child started is written to `children-running.json` in the
    parent's `appDir` (pid, start time, command line; on Linux the boot id and start tick too) and taken out when it is seen to
    exit. (On Windows a child is in libuv's kill-on-close job, so Windows ends a hung one with its parent; the record is
    the same there, for one that outlives it all the same.) Before a start, a recorded one still running gets 10 s to stop by itself, then SIGTERM, then SIGKILL (Windows:
    ended at once). Its identity is read again before each signal. Only its own pid is ended, never its tree: the workers'
    agent hosts run on and the new child adopts them.
    - *Another start time and another command line:* the pid was reused; it is left alone and the new child starts.
    - *Only one of the two fits, it cannot be read, or it cannot be ended:* no second child starts. Two would adopt the same
      agent hosts and both tell the portal of the same workers. The workers run on in their hosts meanwhile. It is
      logged, told to the portal with `project_rollout {ok:false}` (at most hourly) and tried again with the usual backoff.
    - An unassign, and giving the game sandboxes back, wait for its end too. One of a project no longer assigned is ended at the start.
  - **One daemon per folder** (w11567, `machine/folderLock.ts`). Every daemon, the computer's own and each project's, takes an
    operating-system lock on `<appDir>/daemon-lock/lock` as it starts. It ends with the process, however that ends, and no agent host
    holds it on. A daemon that finds it held waits before it
    touches anything: it logs `folder lock: another process has it (waiting for it ...)` with who took it last (`holder.json`
    beside it) and `still waiting` every 15 s, and starts when the other one ends. After 5 minutes it logs `starting without it` and
    starts all the same (a hung daemon ends itself after 3), so a lock that stays held never stops a computer's work. An update takes
    a daemon that waits for one that is starting (its log grows) and puts nothing back meanwhile. `not taken, going on without it`
    means this computer or file system gives no lock; such a start does not wait. A release before this lock takes none, so the
    checks by pid above stay. `FF_FOLDER_LOCK` (daemon.json `env`): `log` only says that it is held, `off` takes no lock.
  - **A project inside the main daemon** (w11567, `machine/childInside.ts`). `inside` in a project's record in children.json means its
    work runs in the main daemon. **Nothing writes it yet**; this release only obeys it: no daemon is started for the project, an
    assign or unassign of it is refused, its files and sandboxes are left alone, and its portal is told. Code without that file would
    start a second daemon beside the main one's work in the same folders, so no update, install or put-back goes to such code while the mark is there (`machine/handoverCode.ts`).
    A failed update then keeps the new code, waits for its daemon and says `NOT put back: ...` with the reason. The same check now
    also stops a put-back to code from before #2827 once a project holds the game sandboxes.
    A light project's mark can be `{ "ownDaemon": true }`: inside or not, its work is in its own root and files, so a release that
    cannot run it inside starts its own daemon as before, the project keeps working after a put-back, and no code is refused for it.
    The mark stays through an assign, for the next release that can. On a full project (it shares the root) that form counts as any other.
  - **What a portal may ask** (w11567, `machine/door.ts`). Every message type is in one of six classes: `computer` (acts on the
    whole computer: the main portal's), `game` (the main portal's and a full project's), `owned` (names a worker, a sandbox, a file
    or a call: its project's portal's, by the labels above), `project` (the sender's own facts and settings),
    `settings` (the clean-up, pause, usage and slot settings a daemon keeps in its own folder: a light project's portal sets its own, a
    full project shares that folder, so there they are the main portal's) and `harmless`. A
    new type does not compile until it is classed. `FF_LINK_DOOR` (daemon.json `env`) is `warn` when unset: nothing is refused, and
    a line `door: ...` says once what would be. `computer` refuses all but the owned things, `on` those too, `off` looks at
    nothing. A sender that waits for an answer gets one. While each daemon has one portal, only a thing labelled as another
    project's can be refused; a project's own daemon logs which types it still gets that the main daemon would refuse, and those
    need another way before a project moves inside. That daemon also keeps `<app folder>/door.json` (`machine/doorRecord.ts`): what
    of its own work the door would refuse, and when a message to an agent, a stop and a clean-up of its own first went through.
    `notReady` reads it: a project may move inside only once all three went through and nothing was unclear since. A start after an
    unclear one begins again; the log says `door: ... it may move into the shared daemon`. What a light child refuses (`lightChildRefusal`) stays refused in every mode.
  - **What each portal said** (w11567, `machine/portalFacts.ts`): its lists of workers, check-ins, owners and closed workers, its
    limits and pool settings, what is not sent to it yet and the tool calls that wait for it are one record per project. A
    question for the whole computer reads all of them and fails closed: not welcomed until every portal said so, owners not known
    until every portal sent them, no worker a stranger or removed while any portal lists it. A daemon has one portal today and
    refuses a second; a step that has not been told which portal it means throws with several.
    Its workers' priorities, its bar on heavy work and its hold on game players (`bench_priorities`) are in that record too, and are
    put together as for two daemons on one root (`machine/sharedBench.ts`): a hold either sets holds for the computer. Of
    `personPlay` only the main portal's counts.
  - **One id is one worker** (w11567, `idTaken`): a worker's id is eight characters its portal draws, and its host folder, temp
    folder, notes and slots go by it alone. So that they need no new names, a start is refused when another portal of the same
    daemon has a worker of that id (about one pair in four billion); that message fails with words to start a new worker. While
    the project its host is labelled with has not said its list yet, the portal queues the message again. A worker that moved
    to another portal, or is in both (`partKnown`), is no clash.
  - **Whose login a call has** (w11567, `server/projectRun.ts`): the login of the daemon's own `git` and `gh`, the launcher that starts
    git inside the worker fence, the fence its file calls go through and the workers' Claude Code folder are one record per project.
    What a portal's message starts finds that project's record in all it awaits, its timers too; other work finds the process's own,
    the only one while a daemon has one portal. The daemon writes no login into its own environment once it runs: a light child keeps
    the project's token in that record and gives it to its git, its `gh`, its agent hosts and its ffu slot runs. Before a second
    project moves inside, work started outside a message (start-up, timers) must name its project too.
    An agent's launch that waited its turn, and an answer of the spawn thread, come back in the project that asked. For a second
    project in a process, `splitProcessEnv()` (`server/projectProcessEnv.ts`) makes `process.env` that project's own in its work and in
    the programs it starts; nothing calls it yet. It does not reach a worker thread made without `env` or with `SHARE_ENV`,
    `os.tmpdir()` on macOS and Linux, or a value read when a file is loaded: read the environment where it is used.
  - **What an agent host gets of the daemon's environment** (w11567, `machine/hostEnvList.ts`): a list of names (folders, the desktop
    session, tool caches, git's settings, FF Factory's own), what the project's daemon.json names in `env`, and what the launch gives.
    `FF_HOST_ENV` (daemon.json `env`) is `warn` when unset: a host still gets everything, and the log says once per name what is on
    neither (`host environment: …`, never a value). `on` leaves those out for hosts started from then on, `off` looks at nothing.
    A name the log shows that agents need goes on the list, or in that computer's `env`, before `on`. The computer's logins
    (`SSH_AUTH_SOCK` among them) are not on it.
    The daemon's own call token (`FF_DAEMON_TOKEN`, `FF_DAEMON_RPC`) is left out under every setting: each agent has its own, and a
    worker able to read its host's environment could otherwise call as the daemon.
  - **What is masked, and whose a call is** (w11567): each project keeps its own 2,000 newest secret values, so one project's many never
    push out another's; every text is masked by all of them. The daemon's calls (`machine/daemonRpc.ts`) take one key per project
    (`RpcKeys`): the key a token was signed with says whose the caller is, and the call runs as that project's. A key file that is
    there and cannot be read is no longer replaced by a new one, which shut every running agent out for good: that project's agents
    get no token until the daemon starts again and can read it, and the others' go on. A project that moves inside brings its key file
    and its `rpc.json` with it, so its running agents' tokens stay good.
  - **What is the whole process's** (w11567, `startDaemon`, `runDaemon` and `watchProcess` in `machine/daemon.ts`): `startDaemon` starts one
    project's daemon and sets only what is that project's. The signals, the kept-running handlers and the parent's stdin are
    `runDaemon`'s; the priority, the loop and freeze watches, the stall profiles, the supervisor's marks and the boot anchor are the
    main daemon's. A project whose record has `inside` (`server/projectRun.ts`) starts none of those, names itself in each log line,
    and where a daemon would end its process it calls `inside.end` with the exit code.
  - **A light project's daemon in the main program** (w11567, `machine/insideProject.ts`, off until the computer's `daemon.json` says
    so): `"childProgram": "main"` for every light project, or `"childRuleModes": { "<id>": { "childProgram": "main" } }` for one,
    which goes first. Unset or `"own"` is a process of its own, as is a full project's daemon always. It is read when the main
    daemon starts. An older release does not know the word and starts a process, so an update can be put back.
    - `ops_worker machine_update project_rules` sets it for one project: `demo:program=main`, and `demo:program=own` to go back.
    - The project keeps its own root, `daemon.json`, credential, folder lock, environment, temp folder and logins. Its log lines go to the
      main daemon's log with `[<id>]` in front. `/unassign`, a new credential and the main daemon's stop end it as they end a
      process: it is shut down and what it had to write is written.
    - It runs once in a program. When it is to start again, the main daemon starts itself again, since timers of the first one could still
      work on the same folders. One that does not end when asked does the same after 30 s.
    - A crash or a hang takes both daemons down; agents run on in their hosts. Every start is counted in
      `<app folder>/inside-starts.json` first. After two on one release that did not last 10 minutes, the project gets a process of its own until
      the next release, and the portal is told.
    - It waits for its folder's lock as long as another process holds it: `children-running.json` names no process of its own.
    - What acts on the computer is the main portal's: `FF_LINK_DOOR=computer` refuses it from the project's portal.
  - **What a module remembers for a project** (w11567, `perProject` in `server/projectRun.ts`): the pinned `gh` of the evidence gate, the
    rule for a portal's redirects, the files that keep GitHub's and a comparison's answers, the mark on the daemon's git and the
    install flags its hello carries are kept per project. A project that has set none has none: it never gets another's. The threads
    that check folders and write files are shared, so each ask brings its project's fence, or takes the last one's away; a write that
    waited in the queue goes out as the project that asked for it.
  - **Whose message is being handled** (w11567, `machine/handling.ts`): a daemon keeps the last 8 messages and workers' calls, each with
    its project, type and time, in `<app dir>/handling/<pid>.json`. The main loop writes them to shared memory and a thread to disk,
    so a slow disk holds nothing. An exit in order removes the file. The next daemon says what a dead one left: `handling: the daemon
    started … (pid N) did not end in order; it was still handling link X of <project>`. A hang, a SIGKILL or a native crash inside a
    message names it. A death after a message's first `await`, in a timer or by running out of memory often says `no message was open`
    and gives the last ones: that names no culprit, so a rule that sets a project aside may count only an open one. The daemon only
    logs this. `FF_HANDLING=off` (daemon.json `env`) keeps nothing.
  - **A child that hangs as it starts** (w11614) leaves in its log: `connecting to <url>`; `start: the main loop turns` at once,
    after 10 s and after 60 s, written past the log thread; and the freeze watch thread's own `its thread runs` and, a minute
    on, when the main loop last beat. The missing lines name the part that hung. The parent's "said no hello" report quotes
    the log's last line.
  - No hello on the parent's version within 10 minutes sends `project_rollout {ok:false}`. The hub tells the admin
    (machine report and host notice). The parent's own rollout is not failed by it.
- **Admission:** `machine/childAdmission.ts`, on 127.0.0.1 with a per-child token in `<child root>/secrets/
  parent-admission.json`. The token is new at each start of the parent.
  - The child asks `/admit` before each worker start and reports its census every 15 s.
  - The parent decides against its pause, an exclusive bench ticket granted, its agent limit as the machine's total,
    each project's cap, and the reserves of projects with a start refused in the last 5 minutes (with `steadyFfu`: of every
    running child, and a place for the holder of an ffu build slot between its turns; no such project starts anything while memory pressure is `warn` or `critical`).
  - An admitted start holds its slot until the child counts it, or for 1 minute.
  - While it has children, the parent's own starts are counted against the same total.
  - A refusal ends `(the machine's admission)` and matches `AGENT_CAP_REFUSAL`, so the cell requeues it with the
    reason. A parent that does not answer refuses the start.
- **The read fence covers every root's credentials.** The parent's runs are fenced from each child's `secrets`
  folder (`ChildDaemons.secretsDirs`). The parent writes each child's `daemon/fence.json` (its own and the other
  children's secrets folders, and its daemon folder) and copies its `read-fence` mode beside it, at every start,
  every assign and unassign, and when the hub switches the machine's fence. A child's runs are then fenced from the
  parent's credential and its siblings', and Linux's hold on `on` looks at the parent's code link, whose code the child
  runs. On Windows the No-Read-Up labels are on the folders themselves, so one daemon's labels hold for every run.
- **Admission is cooperative.** The parent counts what each child reports. A child could report fewer starts than it
  has; only the child's own daemon holds its admission token (the fence above keeps runs from it), and a child that
  lied could as well ignore its own cap, so the parent does not police it further.
- **No project assigned changes nothing.** No file, folder, process or port is made, and the parent's starts are
  decided as before. The only difference is the hello's `childDaemons: true`, and the hub's empty `project_sync` is a
  no-op (machine/childDaemons.test.ts).

Departures from the plan above:

- **No project clone yet.** The child's `repoPath` is `<child root>/repo`, and nothing clones it. Its agents work in
  light folders (`maxUnity` 0), and Final Factory's game sandboxes stay the parent's.
- **Machine-wide jobs are the parent's alone.** The child's leftover reaper, clean-up, tray, runner and bench-quiet are
  off, so a child's orphaned processes are not reaped yet. Its plugins and Claude login are what a fresh daemon gets;
  nothing of the parent's is copied.
- **The CI runners are always the parent's (w11583),** a full-profile child's computer included: the two share one worker
  root, so both would find the same runners. The parent alone writes each runner's `.ff-compile-cache.env`, temp folder, hook
  copy, start entry and priority; pauses, holds, moves, heals, scales and starts them; keeps their state files in the root
  (`tmp-daemon/ci-load-gate.json`, `daemon/bench.queue/runners.json`, `quiet.json` and its lock); and sweeps the shared FFU
  slots and writes their mode files (`ffu-take-sweep.json`, `ffu-take-admission.json`, `checkout-pin.json`,
  `ffu-rescue-refusals.json`). A hold set in the project's portal stops no runner: set it in the main one. The parent never
  gives the runners up, so a disconnect hands nothing back (machine/ciRunnerOwner.ts and its test).
  **What the project's portal shows of them (w11634)** is the parent's word: each answer to a full-profile child's 15 s report
  carries the parent's last look, its plan and what a hold does, and the child passes it to its portal when it changes and
  every 5 minutes (machine/mainRunners.ts). The project's portal sends that computer no plan and no hold for the runners,
  refuses a `ci_runners` count, and marks a reading over 15 minutes old `OLD READING` with its age; placement ignores one. A
  light child gets none. The copy of the main portal's records made at the move leaves the runners' state and counts out.
- **The limits of one computer count both daemons (w11584)** where a full-profile child shares the parent's root. Each daemon
  keeps its own queue of Unity starts and says in its `shared-root-facts.json` who waits there for memory, which slots it
  granted whose Unity has not shown yet, and its portal's bench marks (machine/sharedRoot.ts, machine/sharedLimits.test.ts):
  - New builds wait behind the longest memory wait of either queue. Only the parent holds builds, the project's workers' too.
  - A Unity slot the other daemon granted counts before its process shows; running ones are counted from the process list.
  - The memory a Unity still grows into is claimed once, by the parent. The child claims only the starts it promises.
  - `bench.queue/priorities.json` is made of both portals' marks; a work bar either portal sets holds.
  - A bench ticket's number is one holder's, and a daemon leaves the other's `closed.json` marks and `person.json` alone.

  Still per daemon: the order of the two Unity queues, closing an idle editor for a higher priority, and whether a person's
  game holds the work (`machines.personPlay`). Two starts granted in the same second can still miss each other.
- **A parent without a root install refuses children.** It says so to the hub in `project_rollout`.
- **A failed rollout is told to the hub's admin only.** The cell is not told. It sees the machine offline.

## 6. The machine census: shared machine state, private content

Every project's agents see what every machine is doing, without seeing whose work it is. The census is information
for people, agents and each dispatcher's first guess. It enforces nothing; the parent's admission does (§5).

- **Where the data comes from.** The parent daemon puts its children's occupancy into its beat: per project, the
  workers running, busy folders and open editors. It also sends what it sends today: load, memory, disk, screen
  locked, holds such as a bench ticket, `noLoadTests`, pause, and the person using the machine. The hub holds the
  census without trusting any cell.
- **What each project sees.**
  - Its own work there, in full, from its own ledger.
  - Every machine's load, holds, pause and person-in-use, in full. These are machine facts, not project content.
  - The other projects' occupancy as counts, under their name if the viewer holds a grant to that project, else as
    "another project".
  - No titles, request ids, branches or repos of another project.
- **Where it shows.** On the Machines tab of every project, and in the agents' `list_machines`, as a new `others`
  field per machine.

### As built (S4)

The census also carries what a computer's main daemon does for every project there (`main`, w11762): the numbers of its last clean-up
pass, never a path, and its values of the machine-wide switches (`PARENT_RUN_KEYS`, shared/machineBaseline.ts). A project's own daemon
has those switches `off` by design and does not clean the shared disk, so a project's `list_machines` and computer pages show the
main daemon's clean-up and values, and count none of these switches as drift.

The code is in server/machineCensus.ts; the tests are in server/w8913MachineCensus.test.ts and machine/childDaemons.test.ts.

- **The beat.** The parent daemon's `stats` carries `projects: ProjectOccupancy[]` (server/machineProtocol.ts) while any
  child runs there: per project, its agents mid-turn (the child's loopback count plus admitted starts not yet counted,
  `ChildDaemons.occupancy`), its cap and reserve, whether its child runs, and `kept`, the places kept free for it now
  (w11648; the other portals count them as taken and show only the agents that run). This is optional and needs no protocol bump
  (the fingerprint note in machineProtocol.test.ts). A beat without it means no other project is there.
- **The hub.**
  - `Machines.occupancy` keeps each machine's list for 45 s (`OCCUPANCY_FRESH_MS`) and drops it when the machine goes
    offline.
  - Placement adds the other projects' agents to the machine's count: `capFull` says how many of them are "other
    projects'", and so does the dispatcher's `Computer.midTurn` (server/agents.ts), which `hasRoomFor` and
    `pickComputer` read. A guess from a beat up to 15 s old still meets the parent daemon's refusal.
- **Labels.**
  - Agents get one `list_machines` line per machine: "N agents of other projects mid-turn here", as counts only and
    never with a name.
  - People get `MachineStats.others`, added per person as each `machine_stats` event and page snapshot is sent
    (`statsForUser` in server/index.ts). A project appears by name, with its id and cap, only to a person with a grant to
    it. All the rest are summed into one "other projects" entry, so nobody learns how many projects they cannot see.
  - The Machines view shows the list as "Others: …" beside the meters.
- **The cell.**
  - Every 15 s the hub sends each cell `PUT /internal/census` (`censusFor`), and the cell checks it with
    `checkCensus`. The census carries:
    - every machine's facts: online, platform, load, memory, disk, pause reason, the person playing there, and
      noLoadTests;
    - every project's agents there, Final Factory's included;
    - the grants and project names of that cell's own people only.
  - The cell (`CellCensusStore`) leaves its own project out of the others and labels the rest per person as the hub
    does.
  - It counts none of them against its machines' caps, because a cell's machine cap is its project's share and the
    parent daemon enforces the machine's total.
  - Its `list_machines` adds a section on the machines its project is not on, with machine facts and counts only.
  - The cell trusts a census for 60 s; after that it shows nothing.
- **Not yet.** A cell's Machines view shows only its own machines. The other machines appear for its agents in
  `list_machines`, but there is no page view of them yet. Admission still decides everything (§5); the census decides
  nothing.

## 7. Placement and fairness

- **Each cell has its own dispatcher.** It places only on the machines whose child daemons dialled it, which are
  exactly the machines assigned to the project, because no other machine has a credential for it.
- **The cap and the machine's total** are enforced by the parent daemon (§5), not by each dispatcher.
- **Final Factory's placement sees the other projects.** The census's other-project workers count in `hasRoomFor`
  (server/placement.ts:451), which `pickComputer` uses. (`unfitWhy` decides fit, not room; the first plan named the
  wrong function.) A dispatcher that guesses wrong from a census up to 15 s old gets the parent's refusal and places
  elsewhere.
- **Fairness between projects** comes from a cap and a reserve per project and machine (defaults: cap 2, reserve 1),
  which the admin sets (or the project's owner, within what the others leave: §3.2). A queue that crosses projects, with weighted shares, is left for later.

## 8. The UI

- **A tab bar** across the top, Claude-Desktop style: one tab per project the person holds a grant to, each with its
  needs-attention badge (`/internal/badge` through the hub's `/api/projects`). A `+` at the end, for the admin, adds a
  project. A person with one project sees no bar.
- **A tab is a URL.** Final Factory is `/`, Wingman is `/p/wingman/`. The page takes its base from `location.pathname`.
  The web source has 112 absolute `/api`, `/live` or `/ws` strings (review F16, measured), not the 11 sites the first
  plan counted. All of them go through one base-path helper, and a test fails on a new absolute one outside it. The
  server's link builders (49 `publicUrl` or `originOf` uses) read the cell's `basePath`. Switching tabs is a
  navigation, so a long Final Factory state never sits in memory while you look at Wingman.
- **Admin: Projects & People** (Portal settings, §8.1, admin only). S1 built the People part: add a login with its grants in one
  write and a one-time set-password link, change grants, delete a login. The same link comes from the ops worker:
  `fffctl user link ID [--hours N] --by ben` makes it and never prints it (w10947): it waits in the person's card on this
  page (**Show the waiting link**) for the admin, who sends it on; it refuses an owner's or the admin's login. S2 adds:
  - **Projects:** a name, a repo URL, the runtime (Claude, or agy and Gemini 4 Neon), the GitHub identity (§3.4), the
    machines with their caps and reserves, and who gets it. Archive a project.
  - **Machines** per project: tick or untick, and set the cap and reserve.
- **An owner's Computers** (a project's Settings, w11546): the same choice for one project, shown to its owners only while
  §3.2's setting is on. The setting itself, and whose each computer is, are on the admin's Projects tab.
- **Branding.** In a cell the header reads "Ryding Factory" and the project's name; Final Factory keeps "FF Factory",
  as `config.project` does today.

**Built in S2b** (the page side; the `/p/<id>` proxy is S2's other half):

- **The base-path helper** is `web/src/base.ts`. `at()` builds this page's project URLs (101 sites), `socketUrl()` its
  sockets (`/ws`, `/live`), and `hub()` the hub's own routes (18 sites). Only the `HUB_PATHS` routes may go through
  `hub()`: login, logout, `/api/me` (as `hubMe`), `/api/projects`, `/api/admin/*`, `/api/devices*`, `/api/push*` and
  `/api/health`, whose build is the hub's page. `server/webBase.test.ts` fails on a new absolute `/api`, `/ws`, `/live`
  or `/mcp` string outside these. The plan counted 112 sites; the code had 118 literals and 2 socket URLs.
- **Saved state (F9).** `storeKey()` adds `@<id>` on a cell's page. Final Factory's keys are unchanged. A cell's
  keys are `last@wingman` (IndexedDB `ff-page`), `ffsb.kept@wingman.*`, `ffsb.draft@wingman.*` and `ffsb.meters@wingman`.
  The composer's `ffsb.draft.<session>` key was missing from F9's list. `holdsOwnCopy` and `bootQuery` take the
  project, so a copy reads as `wingman:ben`. When `/api/projects` stops listing a project, the page deletes its keys.
  Signing out clears every project's saved copy. The service worker keeps no page cache, only the notifications-off
  flag, which stays per device.
- **The hub serves the page** at `/p/<id>/...` (`server/index.ts` `cellPath`, `server/webStatic.ts` `servePage`):
  - It is the same `index.html`, named for the project, with its own ETag. Assets stay at `/assets/`.
  - `/p/<hub id>/` and a missing trailing slash redirect.
  - Until the proxy lands, `/p/<id>/{api,ws,live,mcp,machine}` answers 401 when signed out and 404 without a grant.
    With a grant it answers 503 `project not running`, and the page then shows "<name> is not running".
- **The CSP** names `/assets/`, `/voice-tap.js` and `/sw.js` on the request's Host in `script-src`, and `/sw.js` in
  `worker-src` (§4.9).
- **Notifications.** A click opens the path in the notification's payload (`/` by default) and focuses a window only if
  it shows that project.
- **The tab bar** (`web/src/components/ProjectTabs.tsx`):
  - It appears only for a login with two or more projects. The current tab is lit.
  - **A tab switches in the page, with no page load** (w8913, Ben 2026-12-09: "when i click a tab the whole app seems
    to reload. it should be more like claude app and feel seamless switching between things"). A tab is still a link
    (`/` or `/p/<id>/`, so a middle click or Ctrl+click opens a browser tab of its own), but a plain click calls
    `switchProject` (`web/src/store.ts`):
    - It saves the project being left (its saved copy, w6763) and closes its socket.
    - It moves the URL with `history.pushState`, and `setBase` (`web/src/base.ts`) moves `BASE`, `PROJECT` and
      `PAGE_PATH`. These are live bindings read at each call, so nothing in `web/src` may copy them into a
      module-level constant (`server/webBase.test.ts` names any that does).
    - It empties the project state (sessions, transcripts, open cards) and runs `boot()`: the target's saved copy is
      drawn at once, and its socket's first state is only what changed since.
    - The chats the project being left had loaded (those on screen and the last few closed, as `openSession` caches
      them) are kept in the page's memory by project (`keptChats`). Back on that tab they are drawn at once, with no
      "Loading the conversation…" (the live tabs probe's stills on 0e5c88a showed it on every return), and each one that
      opens fetches its newest events again, as a reconnect does, since its socket was closed meanwhile. Signing out or
      in forgets them all.
    - The project's whole state is kept in memory the same way (`keptPages`): the tab left puts its live state there,
      and once the tab bar is known the page reads every other tab's saved copy from IndexedDB ahead. `boot()` draws a
      kept state in the same task as the click, where it used to wait for IndexedDB first (`PAGE_CACHE_READ_WAIT_MS`,
      up to 400 ms). Only a project this browser never opened waits for its first state. The wait was not most of the
      time, though: the live tabs probe had Final Factory's tab opened again up 401/408 ms (desktop/phone) after its
      click on 3c0d870 and still 340/305 ms on 080b8ae, which draws without it. The rest is the page itself: the
      `ProjectPage` is mounted again and draws the whole state (5.5 MB, 410 sessions for the probe's login), and the
      portal's `page socket ready` lines for that run's first loads had its render at 531-648 ms. *(measured: the probe's
      lines and the portal journal, 2026-12-10; that the draw is the rest is inferred.)* The tabs probe prints the
      page's own clock beside its own since then ("in the page, on screen N ms after the click").
    - The pages of the last projects opened stay mounted (w8989, `KEEP_MOUNTED`, 6), hidden in React's `<Activity>`
      (`App.tsx` `ProjectPage`). The live tabs probe on 20050d8 still had Final Factory opened again on screen 160/168 ms
      (desktop/phone) after its click, all of it the page drawn anew; Legal's small state drew in 75 ms. *(measured:
      the probe's "in the page" lines, 2026-12-10.)* Now the tab left keeps its whole store state in memory
      (`keptLive`), and each kept page reads its own through `useStore` (`PageBaseContext`). A tab opened again puts that
      same state object back, so its page is only shown: nothing on it renders anew. Its socket starts and the first
      state lays only what changed since it was left, as on a load (`pageBoot`), and each chat that opens fetches its
      newest events again (`staleChats`).
      - A hidden page's effects are ended (React ends them when an `<Activity>` hides), so its chats, timers and
        listeners stop, and its store subscriptions with them. The page has one socket, the shown project's.
      - The page longest unseen past `KEEP_MOUNTED` is unmounted; a page whose project was not signed in and up when
        left (the sign-in card, "not running") is never kept. Those fall back to `keptPages` above.
      - Signing out or in, and "signed in elsewhere", forget every kept page (`forgetKeptLive`).
      - A lookup across the document finds the shown page's element (`util.ts` `shownEl`): request row ids and
        overlays are in each kept page too.
      - Each kept page holds its project's state and its DOM in memory. *(guess: the state is shared by reference with
        what the page held, so the cost is mostly the DOM.)*
    - The tab bar stays mounted. Each project's page is its own (`ProjectPage` mounts one per project), so no view
      keeps one project's scroll place, open card or draft box in the next.
    - A read of the old project still on its way never settles and is aborted (`web/src/api.ts` `request`), so its
      answer cannot land on the new page. A write already sent still goes.
    - The browser's back and forward move between projects the same way (`popstate`). Each project reopens at its
      last route (`#/...`).
    - Anything else that moves between projects (the no-access page's list, the `+` form, a one-project login's
      redirect) goes through `switchProject`.
    - A later page that is no one project's (a view across projects) is one more path for the tab bar and this
      switch, not a second way to move.
  - Each tab shows how many things wait on you there (`.project-tab-badge`, S2c), kept current within seconds
    ("The tab bar's counts", below). All projects shows the sum, outlined, and its hover text says where they wait.
  - **On a narrow screen the strip scrolls sideways, and an arrow says so** (w8938: a phone showed "W" for Wingman
    and nothing said the bar goes on). Names stay whole. `ProjectTabs.tsx` measures the strip (a passive scroll
    listener and a ResizeObserver; state is set only when a flag flips): more at the start once the first tab is cut
    there, more at the end while a tab or the "+" is cut or hidden there, and what lies under the pinned gear counts as
    hidden. An end with more shows a button, "More projects" (`project-tabs-more`) or "Earlier projects"
    (`project-tabs-earlier`), as `TabRow` does for a page's own tabs. A press scrolls on to a tab's edge: the first
    tab that was cut stands whole beside the arrow, or the strip stops at its end, where the last tab rests at the
    bar's padding from the edge (a tab's gap from the gear) and that arrow goes.
    - **The arrows take no room.** Each end of the scroller has a sticky cap (`.project-tabs-cap`, always in the row;
      an empty one takes its 2 px gap back with a margin), and an arrow is absolutely placed on its cap, over the tabs,
      with the bar's colour behind it and a short fade on its inner side (14 px, 8 px on a phone). So no tab moves when
      one comes or goes, and the strip's scroll width is the tabs' own. A first try faded the strip's edge with no
      button (a sticky `::after` and 22 px of margin before the gear): on a 390 px phone the fade fell on a whole name,
      so nothing said the bar goes on, and the bar's end stood 48 px short of the edge.
    - **The Settings gear** is in the end cap, pinned at the bar's end with the bar's colour behind it, so the tabs
      scroll under it; where the row fits it stands at the far right as before (`margin-left: auto`) and no arrow
      shows. A sticky box stops at the bar's content edge, its 8 px padding short of the screen's (measured in Chromium
      and WebKit), so the cap paints that padding too. On a phone the button is its icon alone, a gear since w8986 (the
      circle with rays it was read as a brightness switch).
    - **On a phone** (up to 640 px) an arrow is 28 px wide (32 px above that), a tab's side padding is 8 px and the
      gear shows its icon alone: an iPhone's 390 px then holds "All projects", "Final Factory" and "Lens Scout" whole
      before the arrow and the gear (measured in Windows' font; the page uses the system's, so a wider one puts the
      third name's end under the arrow).
    - **No `scroll-padding`.** With one, focus on a sticky arrow or on the gear scrolled the strip by itself (160 px
      and 191 px, measured in WebKit and in Chromium), so one press ran to the bar's end. The current tab is brought
      clear of the arrows in code instead (`reveal`: when the page or the tabs change, and when a tab takes the
      keyboard's focus).
    - After an arrow's press the tab that slid under the still pointer is not lit till the pointer moves (`.quiet`,
      as `.tab-row` does): lit, it read as the tab the press had picked.
    - While the tabs are not known yet, the bar's reserved place (`project-tabs-reserved`, w8980) stays an empty bar:
      no cap, no arrow, no gear, nothing to focus.
  - **The bar is drawn with the page's first paint** (w8938). It used to be asked for once the page's state had
    landed, so on every load it arrived one round trip after the page and pushed it down by its own height (38 px,
    measured), and a reload on All projects showed a project's page first. The page now keeps the hub's last answer in
    its browser (`ffsb.tabs`, `shared/tabsCopy.ts`) and sets it in the same render as its first state; the hub's
    answer follows and corrects it. The rules of the copy:
    - `/api/projects` answers `user`, the login it answered, and the copy is kept under that name. It is drawn only
      when the page's own state names the same login.
    - A logout and a session the server no longer knows remove it, and an answer asked for under an earlier login is
      dropped when it lands late.
    - It holds what the bar draws (each tab's id, name, role, path and count) and gives no access: every tab is a
      link the hub and the cell check again. A record that is not exactly that shape is not drawn at all, and a tab's
      path must be its own project's page (`/` or `/p/<id>/`).
    - After a login the browser holds no copy, so the page asks for the bar beside its state, not after it.
  - The admin's `+` adds a project (S2c, below).
  - A cell's header reads "Ryding Factory" over the project's name.
- **Left for the proxy stage.** A machine's `portalUrl` is still the bare origin (MachinePanel.tsx validates origin
  only); §5's `<hub>/p/<id>` waits for the cells.

**Built in S2c, the portal side** (the VM side, `fffctl cell`, is §4.7's "As built"):

- **Projects from the UI.** The admin's `+` at the end of the tab bar opens a small form: a name and an id. The id is
  filled from the name (`slugOf`), and the form shows the page it will have, `/p/<id>/`. Settings, Projects & People
  lists every project with Archive and Bring back, and the same form. Only the admin sees either: `/api/projects`
  says `admin`, and the page keeps it as `tabsAdmin`.
- **The routes.** `POST /api/admin/projects` `{id, name}` adds a project, and `PUT /api/admin/projects/<id>`
  `{name?, archived?}` renames, archives or brings one back. Both are the admin's alone (403 for anyone else) and
  answer 404 in a cell. `Projects.add` refuses an id in use (archived and unreadable records count), the hub's own id
  a bad slug, an id over 22 characters and the names the VM keeps for itself (`cellIdProblem`, the same rules as
  `fff-cell`'s `id_problem`: the account `fff-<id>-agent` must fit 32 characters). It gives the cell the lowest free port in 7411-7499 and the folder `/srv/fff/projects/<id>`.
  Archive keeps the record and its grants, and takes the tab and the cell away.
- **Asking root for the cell.** The hub runs as fff and cannot add an account, a unit or a vault key, so it writes
  `<hub dataDir>/cell-requests/<id>.json` (mode 0600, written then renamed):
  `{"v":1,"action":"create"|"archive","id","name","port","publicUrl":"<hub>/p/<id>","by","at"}`. A newer request for
  the cell replaces an older one. Before a create it makes the cell's hub secret (`<secretsDir>/cells/<id>`). Root's
  path unit runs `fffctl cell apply`, removes the request and answers in `<hub dataDir>/cell-results/<id>.json`:
  `{"v":1,"action","id","ok","error"?,"at"}`. Every 5 seconds the hub reads each answer, logs it and removes it; an
  answer naming another cell than its file, or larger than 4 KB, is logged and dropped. `GET /api/admin/people` shows
  each cell's waiting request and root's last answer, and the projects list reads "waiting for the server to start
  it", "started" or "failed: <reason>".
- **Off the VM** (BEAST's dev portal, the e2e runs) nothing answers a request. It waits, and the project's tab says
  it is not running.
- **Unbound MCP keys: a change from the table in §4.1.** The hub still takes an unbound key at its own `/mcp`, where
  it acts for the owner in Final Factory only. The proxy refuses an unbound key at every `/p/<id>/mcp` (S2a), so such
  a key reaches no other project. Refusing it at the hub too would cut off the one unbound key in use (the journal
  logs 1 at each start) and protect nothing more. Issue it again as a key bound to its person when that person next
  needs a change.
  Each use of it is logged (w11601): `portal_logs {source: "journal", grep: "has no person (w11601)"}` shows the key's
  name, address, path and client. Once an owner says it is replaced and removed, such keys are refused.
- **A cell's notices reach the phones** (`server/cellNotices.ts`). People subscribe at the hub, so a cell pushes to no
  phone: in cell mode `Notifier.fired` keeps each notice and who it is for in a log of 200 (`NoticeLog`). Every 5
  seconds the hub asks each cell `POST /internal/notices` `{boot, after}` and gets at most 50 newer ones. A hub that
  names no boot (it just started) learns where the log stands and sends none of it; a cell that restarted (another
  boot) gives its log from the start; a notice older than 10 minutes when the hub first sees it is not sent. The hub
  checks every field (`checkNoticesAnswer`: a known kind, titles and bodies clipped, the url only an in-app `#/...`
  route, the tag and the logins cleaned) and sends it with `Notifier.relay` as "<project>: <title>", with the path
  `/p/<id>/` and the tag `<id>:<tag>`, to each subscription whose login holds a grant to that project at send time
  and whose kind is on. A cell that stops answering is logged once, and again when it answers.
- **The tab bar's counts.** Every 15 seconds the hub asks each cell `POST /internal/badge` and keeps
  `{counts: {<login>: n}}` (`checkBadgeAnswer`: at most 500 logins, each count at most 999). A count is the cell's
  own "Waiting on you" for that person (`shared/waiting.ts` `onYou`, the same list its page shows), with no titles.
  `/api/projects` and `/api/me` add `waiting` to each tab: the hub's own project counted at once, a cell's from its
  last answer, and none when that is over 2 minutes old. The page asks again every minute while it is visible and
  when its window comes back.
  - **On a portal-only hub Final Factory is a cell too** (w11643, `server/tabCounts.ts`): its tab shows its cell's count.
    The portal's own cards are no project's: `/api/projects` gives them as `portalWaiting` to who holds the portal, and
    only All projects counts them (`allWaiting`). Before, they stood on Final Factory's tab and its own cards nowhere.
  - **A card that opens or closes shows within about ten seconds, with no reload** (w11643). Each `POST /internal/notices`
    answer (every 5 s) carries `waits`, a hash of the open cards from field reads alone (`waitMark`); when it moves, the
    hub asks that cell's badge at once. A visible page asks `GET /api/projects/waiting` (`{mark}`) every 5 s and reads
    `/api/projects` when the mark moved. The shown page's own count comes from its live state and stands over the hub's
    answer, so a card answered there leaves its number at once. A wait only the live state shows (a report's "waiting on")
    is found by the 15 s and one minute polls.
  - The other-chats lookup (`POST /internal/person-asks`) carries the same list's requests as `cards`, Final Factory's
    included, and names a project it could not read.

### 8.1 Portal settings, and the hub that is not a project (w8937)

The vault, the people, the devices and the rest that serve every project are the portal's, not Final Factory's. Ben,
2026-12-10: "Final Factory is just one of the projects that we can work on."

**Built in H1 (w8937, the first step).**

- **Where they are.** *Settings* at the end of the project tab bar opens **Portal settings** over the All projects
  view (`PortalSettingsModal`, `web/src/components/Settings.tsx`). It holds the hub's token vault (with Claude lending),
  Projects & People (the admin's alone, as before) and Devices. A project tab's own Settings (the sidebar's) keeps that
  project's settings: notifications, voice, the Claude pool and default models, the version, and on a cell's page that
  cell's own vault. When the person manages the portal it carries a line, "Open portal settings", and never a second
  copy of the controls.
- **Who sees them.** `/api/projects` answers `portal: true` for the admin and for who holds the portal grant (H2 below;
  in H1 it was an owner of the hub's project) (`portalOwner`, `server/index.ts`). They see the tab bar, the All projects tab and the Settings button, even with one
  project. Members see none of it.
- **Lothsahn's view (an owner of Final Factory only).** He opens Portal settings and sees the vault and the devices as he
  did in Final Factory's Settings: each vault entry keeps its owner and share rules, and the people he can grant to are
  Final Factory's. He does not see Projects & People, which lists every project's people and stays the admin's. Why:
  each section answers from the same owner-only route as before, so H1 changes where the controls are and nothing about
  who reads what; w8913's isolation (no other project's contents, chats or people) holds by construction.
- **Routes are unchanged.** The vault is still `/api/vault*` on the hub (`atOrHub('hub', ...)` in `web/src/api.ts`;
  `SHARED_PATHS` in `web/src/base.ts` lists the routes that both the hub and a cell answer for themselves).
  portal_action (w8928) and agents' vault routes answer as before; the tool manifest needs no change.

**Built in H2 (w8944): the portal grant.**

- **The grant.** A login in `users.json` carries `portal: "owner" | "none"`, apart from its project roles (`portalRole`,
  `server/auth.ts`). The admin always holds it. `people.json` (logins of other projects only) never carries it: giving
  the grant to such a login moves it to `users.json`, the hub's own, without a Final Factory grant; taking it moves the
  login back.
- **What checks it.** On the hub, `Auth.ownsPortal` and `managesHere`: the vault (`requireOwner`), devices
  (`requireDeviceOwner`, `deviceDecisionRoute`, `decidesDevicesOf`), push and the GitHub re-check, and Portal settings
  (`portalOwner`). A portal owner without a Final Factory grant reaches those routes at the hub gate and in
  `portal_action` (`PORTAL_ROUTES` in `openWithoutProject`, `server/index.ts`), and nothing else of Final Factory. A
  cell has no portal grant: its owners are its project's. The owner device approval treats a portal owner as an owner.
  What stays on the Final Factory role: Final Factory's own routes and its orchestrators' routing (`routeHeld`, H3).
- **The migration.** At start, once, `writeExplicitPortal` writes every `users.json` login's grant out: `owner` for the
  admin and every owner of Final Factory, `none` for the rest. Until it is written the same rule is read, so nobody's
  access changes on the day (`server/w8944PortalGrant.test.ts`). A new login holds it only when given (the People page,
  `node server/user.ts <login> --portal` or `--no-portal` in the VM; `fffctl user list` marks it `[portal]`), or as the
  portal's very first login.
- **Who gives it.** The admin, with the **Portal** box on each person's card in Projects & People. Lothsahn keeps
  Portal settings (the vault and devices) through the migrated grant, and not Projects & People, which stays the
  admin's.

**Built in H3 (w8945): the portal's own ledger and orchestrator at the hub.** Ben (2026-12-10): "Final Factory is
just one of the projects that we can work on."

- **The ledger.** The hub keeps one `work.json`; a request in the portal's ledger carries `ledger: "portal"`
  (`WorkItem.ledger`, `shared/types.ts`). Ids stay one sequence, so a request keeps its id wherever it lives. The
  dispatcher and placement read every request as before; what changes is who hears about one and which chat lists it.
  H4 moves the rest (Final Factory's) out into its cell and leaves the portal's here. From then on every request at the hub
  (`isPortalOnlyHub`) is the portal's: its `Store` marks each one as it is saved and as `work.json` loads (w11560), so one
  FF Factory files itself (a pair run, a folder save) is listed too.
- **What goes there.** Portal work (`isPortalWork`, `shared/portalWork.ts`: FF Factory's repo, or a title or brief that
  names FF Factory) filed by a portal owner, and anything filed from a portal chat (whose filing of another project's
  repo is refused: file it from that project's chat). Only a portal owner files portal work, and only at the hub
  (`portalWorkProblem`). A delegation of portal work is tagged the same way (`fileDelegation`).
- **The portal orchestrator.** Each portal owner has a second personal orchestrator, `SessionInfo.portal`, titled
  "<name> · FF Factory" (`personalFor(r, true)`, `server/orchestrators.ts`). Its `list_work` shows the portal's ledger
  only, and the project chat's shows everything else (`server/agents.ts`). News of a request (any `toPeople` line whose
  first request id is a portal one) goes to the portal chat of a portal owner and to the project chat of anyone else;
  closing a card looks in both chats (`chatsOf`). Its brief is `portalChatBrief`.
- **On a portal-only hub, the portal chat is the main one (w11559).** Once Final Factory runs in its own cell
  (`isPortalOnlyHub`), the project chat a portal owner still has on the hub is from before the move. Every notice, timer,
  wake, heartbeat, alert, FFBox line and remote client call goes to `homeFor(r)` (`homeOf(userId)` only finds it): the All
  projects chat there, the project chat on a legacy hub and in a cell. News of a hub request goes there with or without its
  `ledger` mark, since a portal-only hub's ledger holds portal requests only; a Final Factory request lives in its cell,
  which tells its people in their chat there. **Without the portal grant** a person has no All projects chat: they keep the
  one chat they have on the hub, no notice is dropped or sent to someone else, and none is refused.
- **Its memory.** `orchestrator-memory/portal-person-<id>/`, seeded once from the person's own `person-<id>/`
  (`seedPortalMemory`, `server/orchestratorMemory.ts`), then its own. Deleting a login removes the portal chat and its
  memory too (`server/loginDelete.ts`).
- **In the All projects view.** A portal owner has an entry "FF Factory" (`PORTAL_ENTRY` = `portal`,
  `shared/masterRoute.ts`; no project may take that id): its chat and cards are `GET /api/for-me?ledger=portal`, its
  orchestrator `POST /api/for-me/orchestrator?ledger=portal`, both refused (403) to anyone without the portal grant and in
  a cell. The router's portal choice is that entry, no longer the hub's project, and the "Which project?" panel names it
  "FF Factory (the portal)". `POST /api/orchestrator/reset` with `which: "portal"` starts it afresh. On the Final Factory
  tab its requests stay on the Dispatcher page, marked **FF Factory**.
- **GitHub authority** (w8934) reads the portal grant: a portal owner's workers may act on FF Factory's repo as its owner
  (`portalRoleOf`, `server/githubAuthority.ts`).
- **The migration** (`server/w8945PortalLedger.ts`). Once, on the hub's first start with H3, never in a cell:
  - it copies `work.json`, `timers.json`, `wakes.json` and `state.json` to `data/backups/w8945-<time>/`;
  - it writes the plan (`data/w8945-portal-ledger.md.dry-run`): every request it moves and why (its repo is FF Factory's,
    or it names no repo of ours and its title names FF Factory), and the requests whose brief only mentions FF Factory,
    which stay;
  - it sets `ledger` on each with one log line, and nothing else: ids, notes, chats (`sessionIds` and their transcripts),
    timers and wakes stay where they are, and `updatedAt` is kept;
  - it counts requests (each ledger), notes, log lines, chats, transcripts, timers (and those on requests) and wakes before
    and after into `data/w8945-portal-ledger.md`, which is also its mark that it ran; a count that differs is named there
    and in the portal log line `w8945: N requests moved`.
  - By hand, on a copy of a data folder: `node server/w8945PortalLedger.ts <folder>` prints the dry run and writes
    nothing; `--apply` runs it (only on a copy: a running portal keeps its ledger in memory).
- **Not yet.** Identity lists the logins with a Final Factory grant, so a portal owner without one has no portal
  orchestrator until H4 makes the hub's identity the portal's. The portal's orchestrators still run in Final Factory's
  process and data folder, as everything at the hub does until H4.

**The steps after H1.** Today the hub is the Final Factory project: its process, data folder, ledger and orchestrators
are Final Factory's, and every portal right is a Final Factory grant. Each step below lands green and deployed on its own.

| Step | What moves | How nothing is lost |
| --- | --- | --- |
| H2 (built, w8944) | A portal grant of its own (`owner` of the portal), apart from the Final Factory grant. Devices, push, the vault and Portal settings check it, not the Final Factory role. | Every Final Factory owner today becomes a portal owner by migration, so nobody's access changes on the day. |
| H3 (built, w8945) | A portal ledger and orchestrator at the hub for ff-factory work: `shared/portalWork.ts` and `masterRoute` point at the hub, not Final Factory; the master orchestrator's home and memory move to the hub. | ff-factory requests in Final Factory's ledger (w8013, w8936, w8937 and the rest) move with their ids, notes, chats and timers by a one-off migration with a backup and a dry run; a moved id answers from its new home. |
| H4 (code built, w8946; live cut-over gated on dry run + Ben's go) | Final Factory becomes a cell like Wingman (`/p/final-factory/`). | Its data files (work.json, transcripts, timers.json, wakes.json, orchestrator-memory, intake, Max, providers, spend) move with it; the shared files (users, people, devices, push, projects, lending, machine tokens) stay; state.json, vault.json, usage.json and spend-days.json split. Old URLs forward to `/p/final-factory/*`. Cut over with a backup and symmetric `--join` rollback. |

**H4 as built (w8946, plan `r441`, awaiting live cut-over):**
- **Hub/cell decoupling (`server/auth.ts`, `server/index.ts`, `web/src/brand.ts`):** `Auth` checks `!this.isCell` (never `this.project === 'final-factory'`) for hub-only privileges (`writeHubPeople`, `ownsPortal`, portal-only `userInfos`). `server/index.ts` separates hub-only services from Final-Factory project features (`projectFeaturesOn`: Max, FFBox provider, intake, bug threads, lab fixtures, batch reverts, master batch watch, ffu post-merge watch, CI test history, gate tuning) so they run in the `final-factory` cell and stay off in non-FF cells. `web/src/brand.ts` preserves Final Factory branding under `/p/final-factory/`.
- **Flag & VM scripts (`server/config.ts`, `server/projects.ts`, `deploy/vm/guest/fff-cell`):** `hub.finalFactoryCell` enables `final-factory` as an ordinary cell in `projects.json`. `fff-cell create` accepts `--copy-vault-key`, `--memory-max <size>` (writes a per-cell `memory.conf` drop-in; w11540: without it the cap is measured from the data, §4.7, which replaced `final-factory`'s fixed 1.5G), and `--no-start`.
- **Old-URL forwarding (`server/h4Forward.ts`, `server/cellIdentity.ts`, `server/cellProxy.ts`):** `matchCellPath` recognizes `/p/<id>/provider`; when `finalFactoryAsCell` is on, legacy root `/api/intake/*`, `/mcp`, and FF `/api/*` routes forward to `/p/final-factory/...` while enforcing `w8913` grant isolation (403/404 for logins without a `final-factory` grant). An old picture, attachment or review-file link (`/api/uploads`, `/api/attachments`, `/api/image`) forwards when the main portal no longer has the file, also when the retention rule removed it there (w11647). If the cell does not have it either, the main portal answers with its "removed" words or 404. A Final Factory member who may not open the main portal's files always gets the cell's answer.
- **Full-profile child daemon (`machine/childDaemons.ts`, `machine/daemon.ts`, `server/projects.ts`):** Enforces at most one `profile: 'full'` project per machine, shares `<root>/repo`, `<root>/sandboxes`, and Unity in place via `sharedRoot` while keeping child `daemon.json`, `secrets/`, `temp/`, and `rpc/` isolated, toggles `gameOwner` on assign/unassign, and queues offline `pendingAssign` assignments for `onFullProfileHello`. **Refused until the shared root is safe (w11545):** the hub refuses `profile: 'full'` (`server/projectAssign.ts`, HTTP 409, nothing recorded or queued) unless the machine is online and its daemon's hello says `fullProfileShared`, which it says once it and the child know each other's workers in the temp folders, sandboxes and FFU slots they share. A queued assignment waits for the same flag. `final-factory` is refused the light profile.
- **Migration & symmetric rollback (`server/h4FinalFactoryCell.ts`, `deploy/vm/guest/fff-migrate-h4`, `fffctl migrate-h4`):** `dry-run` snapshots live files to scratch, runs `--apply --on-copy`, checks `vaultCli verify` on both vaults, and verifies `--join` round-trip with zero writes to live data. That copy check (the dry run's, and the apply's while the portal still serves) writes from a systemd scope capped at `H4_COPY_WRITE_MBPS` (40 MB/s; `fffctl conf set`): uncapped, its ~17 GB snapshot and the split's copies on it froze the portal and got it restarted in the 2026-12-19 and 2026-12-21 dry runs, as ionice's idle class does not hold back the kernel's writeback. `apply` backs up hub files, provisions the cell, splits data, and verifies every count + byte-for-byte vault equality; `--join` joins what both sides wrote since the split back into the hub (next item). The cell's port is checked by `dry-run`, when `apply` is asked for, and again before the portal stops (`fff-cell check-port`). The new cell is then watched (w11540): 2 minutes before the portal starts again, where a restart, an out-of-memory kill, memory over 90% of its cap or a minute without an answer undoes everything; and 5 minutes with the portal up, where it is reported and nothing is put back (the hub has new data; the undo snapshot is kept, `fffctl migrate-h4 rollback` goes back). A failure before the split starts the portal and resumes the watchdog. A failure during or after the split puts the hub back from an undo snapshot and starts the portal; only when that undo fails is the portal left held (`/run/fff/portal.hold`, until a rollback or `fffctl start`), so it never runs on half-split data (w9964). The split also writes `data/migrate-h4.mutating` on /srv, which `fff-portal.service`'s ExecCondition turns back into the hold after a reboot, and `fffctl status` names it; `fff-migrate-h4.service`'s ExecStopPost (`after-stop`) does the exit trap's work when a SIGKILL skipped it (w9971). Live cut-over runs only after PRs 1–7 deploy, `fffctl migrate-h4 dry-run` passes on the portal VM, and Ben gives explicit go + answers `r440` Q2/Q3.
- **The way back (`server/h4Join.ts`, `server/h4Rejoin.ts`, w11547): a fallback, run only on Ben's word.** The first `--join` dropped data once both sides had grown (the older of two requests with one id, the cell's spend, reports and more).
  - *What it keeps.* The split's own backup says what each side was given, so a change, a deletion and growth on both sides are told apart in every file. An id both sides gave out stays the hub's; the cell's request or report gets the next free number, in every file of the cell's that names it, and its log says which id it had. Spend is added up from what each side was given. Where both sides changed one value, the newer record's stands, the field is named, and the replaced file is kept in `/srv/fff/.h4-join-<time>/old`.
  - *When it refuses, changing nothing:* a portal is running; the split's marker or its backup (`data/backups/h4-*`) is gone; a file is missing or unreadable; a computer is still assigned to the Final Factory project; an old id is in both ledgers; the joined `state.json` would not load.
  - *A run cut off at any point* is taken back by the next one, which starts over. A rollback that fails puts config/ and data/ back from its snapshot, and the join's journal takes back what it wrote in `home/`, `agents/`, `review/` and `secrets/`. One killed while it put data/ back, between its two moves, leaves no live data/ (w11656): the portal's unit keeps it held, over a reboot too, and the next `rollback` (`--no-wait` too), or `after-stop`, first moves the data/ it had put aside back and goes on from there. A data/ that something made meanwhile is kept in `/srv/fff/.h4-stray-data.*`. One killed later, while the join's journal took back the rest, leaves the portal held too, and the next rollback finishes that first. The marker is trusted only as far as it names one of root's own `.h4-undo.*` folders right in `/srv/fff`; a snapshot that is no longer wanted is renamed to `.h4-gone.*` before it is deleted, so half of one is never put back. `--restore-backup --without-freed-files` keeps every line of `data/h4-duplicates/removed.jsonl`, though the backup's is older.
  - *Rehearse* (both portals keep running; nothing live is written; disk writes capped at `H4_COPY_WRITE_MBPS`, memory at 3 GB): `sudo fffctl migrate-h4 rehearse-rollback`. It prints counts, `renumbered`, `conflicts`, `leftInCell` and PASS or FAIL, never contents. It does not copy attachments, `agents/`, `review/`, the Antigravity home or clean-up logs, so conflicts there show only in the real run.
  - *The main portal's reports* (w11551): the split of 2026-12-25 sent every report to the cell. `sudo fffctl migrate-h4 check-reports` counts what would come back and writes nothing. `sudo fffctl migrate-h4 restore-reports --by <login>` (an owner's decision) copies back the reports from before the split whose request was the portal's (by title when the ledger no longer keeps the request), while both portals run; they show after the portal's next start. It never writes over a report the hub has, and the cell keeps its copies, which the join counts as the same report. Undo: delete the folders named in `/srv/fff/data/h4-reports-restored.json` from `/srv/fff/data/reports`.
  - *Final Factory's chat pictures and attachments* (w11564): the split of 2026-12-25 left them in the main portal; a later split copies them, counts them in its report and leaves the main portal's copies. `sudo fffctl migrate-h4 check-files` counts what Final Factory's chats, requests and reports name (in its portal, to copy, the main portal's own, nowhere), shows both portals' clean-up days, and writes nothing; `--missing` names what is nowhere, says which request (its status, and the field), waiting card (its date) or chat names each recent one, so that a stale card shows as one, and lists under `copiesInReview` the missing attachments whose id is in the name of a file in either portal's `review` folder. `recent` counts the files an open request, a waiting card or a message of the last 30 days names, and how many of those are nowhere; older ones are left to expire. Before copying, see that the main portal's clean-up keeps them (`hostGuard.cleanup.mediaDays` 0, `attachments.retentionDays` 3650) until the copy is checked; `copy-files` has Final Factory's running portal set the same two itself, records what they were in `data/h4-keep-settings.json`, and copies nothing when the portal does not answer in 90 seconds. `sudo fffctl migrate-h4 copy-files --by <login>` (an owner's decision) copies them while both portals run: each file is checked by its SHA-256, nothing in the cell is written over, 2 GB of disk stays free, and a second run does what is left. Pictures show at once; the cell takes the attachments in from `data/attachments/import/` within a minute. The main portal's own files are not copied, nor packed game players. Files from a backup or a snapshot go into `/srv/fff/data/h4-recovered/{uploads,attachments}` first (laid out as in `data/`, with that backup's `attachments/index.json`), and are used where the main portal has none. Undo: `sudo fffctl migrate-h4 undo-copy-files --by <login>` deletes the copies `data/h4-files-copied.json` in the cell lists and that are unchanged, and puts the two settings back unless somebody changed them since. It leaves a copy the main portal has no original of any more. A rollback's join counts a file both sides have as one, and brings back what only the cell has. Once the copy is checked, `sudo fffctl migrate-h4 free-originals` (w11651) lists what both portals have, which is on the disk twice: chat pictures, attachments and report media (`review`). It reads both files of each pair, compares their SHA-256, says how many files and bytes would be freed per kind and what stays and why (`kept`: `notInCell` is no duplicate; `differs`; `copyNotReadable`, a link or a file the cell's account cannot open; `sharedSession`, the main portal's or both's; `unknownOwner`; `portalNames`, the main portal's chats, requests, cards or reports name it; `movedChatNames`, only a chat that moved to Final Factory does; `agentNames`, only an agent's own history does; `gamePlayer`), `namedMostIn` says which of its files keep the most, gives examples of old links and what each opens afterwards, and names the byte-identical chat files of both, which it never deletes. A name is looked for as plain bytes (a picture's id, an attachment's id, a report file's name) in everything under the main portal's `data/` and its agents' histories, whatever stands around it (`server/h4Names.ts`), so a word that only looks like a name keeps a file too; so are the text files in its own report topics and in its agents' folders (`agents/`). A report page (HTML, Markdown) that stays keeps its whole topic, for it may show any file of it. It can miss a name a database splits over two of its pages, or one whose letters, digits or `-` are written as codes (`%2D`, `\u002d`, `&#45;`). It writes only that list, with every SHA-256, to `data/h4-duplicates/plan-<id>.json` in the main portal. `free-originals --apply --plan <id> --by <login> [--batches N]` (an owner's decision: only someone typing it starts it, no timer, start-up or update does, and the ops worker may only with `--by lothsahn`, on the written go for that plan, only in a job whose message from lothsahn's orchestrator, in a turn of lothsahn's own, names that plan (`free-originals --apply --plan <id>`): `fff-ops-priv` refuses it in any other job, a timer's and a read-only diagnosis job included) deletes the main portal's files of that plan and no other while both portals run: one batch (1 GB or 2,000 files) unless `--batches` says more, each pair read whole again just before; a file the main portal names by now, or that is no longer surely Final Factory's alone, is left alone, and so is one replaced since it was read. It refuses a plan older than 7 days, dated in the future or made on another computer, a portal whose report media is not in its `review/` folder (a rollback would not bring it back), a Final Factory portal whose clean-up settings would expire the copies or whose data guard may delete chats with their pictures (set `dataGuard.deleteChats` to false in its settings first, not in the file of a running portal, and leave it so for good: its copies are the only ones afterwards), and a split, rollback or `undo-copy-files` under way. It ends with an error at the first pair that is not as planned and deletes nothing after it. `data/h4-duplicates/removed.jsonl` has a line for each file before it goes (`removing`) and one once it is gone (`removed`, or `dropped` for an attachment's record; `stays`; `unknown` when the main portal did not answer); the attachments' files go with the main portal's next hourly clean-up. A file waits in `data/h4-duplicates/aside/` for the moment before it goes; what a cut off run left there, the next list or deletion puts back first. Run it again with the same plan for the next batch. While it works it holds `data/media-deletion.lock` of both portals (`server/mediaLock.ts`), as the media clean-up, the attachments' retention and the data guard do, so only one deletes at a time (`undo-copy-files` and a rollback take both too: a rollback holds the portal, so that no new batch starts, waits up to 10 minutes for the batch at work, and only then takes its snapshot (w11656); it refuses without room for what it copies back); any new clean-up of these files must take it too. A rollback stays possible and is only slower: its join copies the files back from the cell, the only copy then, and needs that much free disk. `rehearse-rollback` still runs after a deletion, but it copies neither attachments nor report media, so it proves the join and the chat pictures only: check the free disk space, and that the cell still has what `removed.jsonl` names, before a real rollback. `rollback --restore-backup` does not bring the freed files back, so it refuses once there are any; with `--without-freed-files` it runs, and Final Factory's folder must then be kept. It looks for the backup's folder before it stops, archives or writes anything. A rollback that fails keeps the deletion's log, also where `data/h4-duplicates` is a link made by hand. After an `undo-copy-files` Final Factory's portal keeps its clean-up off, as it has the only copy. Its own clean-up would keep them: it never expires what is older than the split. These and the two reports commands run in a scope of their own, capped at 1 GB of memory and `H4_COPY_WRITE_MBPS`, so one that needs more ends alone and says so; a copy cut off at any point is finished by running it again.
  - *Final Factory's chats its own portal deleted* (w11564): its data guard deleted chats after the split. `sudo fffctl migrate-h4 check-chats` matches them by name with the split's off-VM backup (`backup` in `data/migrate-h4.result.json`) and writes nothing: `toRestore`, `notInBackup`, and `unexplained` (in the backup, gone from the portal, with no mark of the guard's: a person may have deleted them, so they are not restored); `--missing` names them. It also counts the pictures Final Factory's data names that neither portal has any more: `picturesToRestore` are in the backup, `picturesNotInBackup` are lost. Then, in this order: set `dataGuard.deleteChats` to false in Final Factory's portal (w11603; the pause after a move is not enough, it ends by itself), `sudo fffctl migrate-h4 restore-chats --by <login>` (an owner's decision), and `copy-files` for those chats' pictures. The restore brings the `picturesToRestore` too, and a returned chat may name more of them: run `check-chats` once more afterwards, and the restore again if it counts any. The restore checks the archive's SHA-256, reads only those chats and pictures out of it, needs twice their size plus 2 GB free, never writes over a chat or a picture, and names each with its hash in the cell's `data/h4-chats-restored.json`. `undo-restore-chats --by <login>` removes those that still say the same. The portal marks them as kept again at its guard's next pass. Until `copy-files` has run, `hostGuard.cleanup.mediaDays` stays 0 in the main portal: its media clean-up is the only thing there that deletes those pictures.
  - *The computers* (w11545): the split of 2026-12-25 left Final Factory with none, and said it was complete. Now `dry-run` and `apply` refuse until every computer the project has is named: `--computers beast=12/6,lothlaptop=out` (ID=AGENTS/KEPT: at most 12 agents, 6 of them kept for Final Factory; `out` leaves it with the main portal; `none` for all of them). The split records the named ones as queued with the full profile, and the portal connects each at its next hello, under the same refusals as an assignment by hand (`server/projectAssign.ts`); its holds and limits are the machine's own and do not move. The result says `"complete": false` until each has connected, and `fffctl migrate-h4 status` checks again each time and names the ones missing and why (`computers now: …`). See `docs/two-portals-first-connection.md` before the first one connects.
  - *Standing agents' notes* (w11545): an agent that moved starts in the project daemon's own `agents/<id>`. Before its first run there, `machine/movedNotes.ts` copies the plain files (up to 1 MB each) of its folder with the computer's main daemon and logs what it left; that folder is not changed. A copy that fails fails that run, so blank notes never take the old ones' place.
  - *Before:* unassign every connected computer from Final Factory on its project page (its agents there end; one that is only queued goes with the rollback), and let agents finish: a restart ends turns that run in the portal.
  - *Roll back* (Ben): `sudo fffctl migrate-h4 rollback --no-wait --by ben`. It joins copies first and stops nothing if that refuses; then it stops both portals, joins, checks the vault and starts the portal. Follow it with `sudo fffctl migrate-h4 status`.
  - *Check afterwards:* `sudo fffctl migrate-h4 status` says `"ok": true` and gives `downtimeSec`; `sudo fffctl status` is healthy; `sudo journalctl -u fff-migrate-h4.service --since today` has the counts, the renumbered ids and the conflicts. In the portal: a request from each side since the split, a renumbered one, the reports list, today's spend, the vault, and FFBox on.
  - *What it cannot do:* branch names, transcripts and pull request texts keep the old number (`Request: w11540` in a merged PR now names the hub's request); a cell text that named the hub's request by a colliding id is read as the cell's own. Working folders and sign-ins of the cell stay in `/srv/fff/projects/final-factory`. That folder and `/srv/fff/.h4-join-*` are deleted by hand once nobody misses anything.
  - *Never* `rollback --restore-backup` for this: it loses everything both sides wrote since the split.
- **Safe retry after the failed cut-over (w9964):** the first live apply (w8946) stopped the portal for about 18 minutes and then died on a port another cell held, and its exit trap crashed on an unbound variable. Now:
  - The dry run runs every check the apply makes (`preflight_checks`, and `fff-cell check`, which mirrors `fff-cell create`: port, URL, memory, an existing cell config's port). It names a free port (`fff-cell free-port`), and an apply with no `--port` takes it.
  - The split runs on a copy while the portal still runs, so a split or verify failure costs no downtime.
  - The backup has two passes (GNU tar `--listed-incremental`): the full pass while the portal runs, then only the files changed since, with the portal stopped. Restoring extracts the parts in order.
  - `dry-run --backup-target T --measure-minutes M` times the final pass after M minutes of normal changes, to estimate the downtime. `result.json` records the apply's measured `downtimeSec`.
  - Before the split, a hard-link snapshot of config/ and data/ is taken. Every failure and every TERM, INT or HUP runs one EXIT trap that reads only global state. It puts the hub back from that snapshot, archives a half-made cell, starts the portal if this run stopped it, and always resumes the watchdog. If it cannot put the hub back, the portal stays held (`/run/fff/portal.hold`, and `data/migrate-h4.mutating` on disk, which names the undo snapshot) for a person to roll back. A rollback that ends while it still waits for a deletion has changed nothing: it starts both portals again, unless an earlier run had left the portal held, which stays so (w11656). A failed rollback starts the cell again only when it ran before on whole data, never one a cut-off split left half made. `apply` is refused while an earlier run's marker is there: roll that back first. A SIGKILL skips the trap: `after-stop` (w9971) then starts the portal, or keeps it held when the split or a rollback had begun.
  - `deploy/vm/test/fff-migrate-h4.test.sh` forces a failure at every stage and checks the hub is unchanged, the portal runs, the watchdog is resumed and no hold is left.
  - A stray `/srv/fff/secrets/cells/final-factory` left by a failed run is reused if it is valid, and refused if it is not.
  - A live retry needs lothsahn's and Ben's go.
- **One request looked up from the other ledger (`server/peerLedger.ts`, w11534):** after the split the portal's requests are in the hub's `work.json` and Final Factory's in its cell's, and requests on each side wait on requests of the other.
  - Every lookup by id (`findWork`, `unreadWork`, `missingWork`) has three outcomes: the request, "that ledger answered: no such request", or not read. Not read (the cell is down, not linked yet after a restart, an older release, or its last answer is over 2 minutes old) keeps the wait, the decision or the setting as it is, and it is looked at again. Only an answered "no such request" stalls a wait ("is not in the ledger (both ledgers were read)").
  - The hub calls the cell every 5 seconds (`POST /internal/ledger`). One call carries both directions: the ids each side asks for, and the answers. An answer has the request's status, merge target, outcome, waits and whether its worker delivered; none of it is stored. Someone who names the id here is told only which ledger has it and its status, since their access to the other project is not checked; a wait that ends passes the outcome to the request that waited.
  - An id in both ledgers means this side's own request.
  - Each id asked also carries the highest of the asking side's own requests waiting on it, which raises it there (w11773, [orchestrators.md](orchestrators.md#blockers-first)).

## 9. Rollout: each stage shippable and reversible

| Stage | What ships | Gated by | Seen by people | How to undo it |
|---|---|---|---|---|
| **S1. Grants** (built, PR #2070) | `people.json`; `admin` and `projects` on logins, written out at start; Final Factory's Identity, notices and device decisions for its own people only; the grant at `/api`, `/ws`, `/live` and on `/mcp` keys; `projects.json` with Final Factory only; `/api/projects`; the People page. Ben is made admin by hand after it deploys. | F4, F5 (settled here) | Ben sees a new page. Nobody loses access. | Revert. Before S5a, `users.json` reads as before and `people.json` is ignored. |
| **S2a. Proxy and identity** (built) | The registry's cell fields (§3.1) and the hub's cell secrets (§3.3); the `/p/<id>/{api,ws,live,mcp,machine}` proxy with signed identity and owned response headers (§4.2); `cellMode` and the cell's check of the signature; `PUT /internal/people` and `PUT /internal/project`; the §4.8 services off in a cell. | F6, F7 (local cells), F15, F16 (Origin, Host, CSRF) | Nobody: no `projects.json` lists a cell yet. The hub's paths under `/p/` that were static before now answer 401 or 404. | Revert. No cell exists until S2c. |
| **S2b. Base path and tabs** | The web page under `/p/<id>/` (served by the hub), its base path, per-project page storage and the tab bar. | F2 (the page and script), F8, F9, F16 (the base path) | People with a grant to a second project see its tab. | Revert the web change. |
| **S2c. Cells on the VM** | Cells as `fff-cell@<id>` units with an OS account, agent unit, vault key and backup each; projects from the UI; the push of notices; unbound `/mcp` keys refused. | F1, F3, F10, F14 | Ben can create a project. It runs as a local cell on the VM. | Archive the project. The cell stops and its folder stays. |
| **S3. Child daemons** | `project-assign` and `project-unassign`; children as siblings of the parent; the parent's admission and machine-wide state; per-project credentials; children in the rollout. Built for Windows, macOS and Linux. | F12, F13 | A project's work runs on its machines. | Unassign. The child stops; Final Factory's work on that machine was never touched. |
| **S4. Census** | `others` in the beat, `list_machines` and the Machines tab; the counts in `hasRoomFor`. | S3's admission | Agents see the other projects' load. | Revert. The field is additive. |
| **S5a. Instances under the hub** | Each instance on BEAST becomes a remote cell, in place (§9.1). | F7 (remote cells), F11 point 5, and S2 to S4 | Each person opens their projects in the one portal, and approves their browser there once. | §9.1, per instance. |
| **S5b. Instances move** | One instance at a time, to a local cell on the VM (§9.1). | F11, F14 | Same as S5a; the instance no longer runs on BEAST. | §9.1, per instance, before its retirement step. |
| **S6. Legal** | A Legal project, where Ben decides (§11), with the repo `~/projects/save-aether`. | Ben's answer in §11 | Ben sees the Legal tab. | Archive the project. |

**S2 in parts.** S2b (built) is the page side of S2:
- the base path and its test;
- per-project page storage and the deletion of a dropped project's keys;
- the hub serving `/p/<id>/` pages;
- the CSP by path;
- the notification path;
- the tab bar.

It is safe alone: a login with only Final Factory sees no bar, and its keys and page are unchanged. Every cell answers
"not running" until the proxy. S2c adds projects from the UI and the admin's `+`.

**Rollback rules.**

- **After S5a, never roll the hub back past S1.** Past S1, `people.json` is not read, so Scott and Cassidy are locked
  out; past S2, every cell is unreachable. `fff-update` enforces it: it refuses to activate a release without
  `server/projects.ts` while `data/projects.json` lists a cell. AutoDeploy's own rollback only goes to the previous
  release.
- **Before reverting any of S2a to S2c,** archive every cell.
- **A cell is never rolled back with the hub, nor the hub with a cell** (§4.7).

Deploys are automatic on merge. A restart of the VM portal after S2 and S5b goes through the ops worker; Ben asked for
the restart in w8913.

### 9.1 Moving one instance

**Before either stage, for every instance:** a backup of its folder; PR #2071 (the updater restarting a down portal,
§10) on BEAST, since each instance stays separate until its own stage; and left-to-solve's base clone repaired (§10).

**S5a, per instance (under the hub, data stays on BEAST):**

1. Ben adds the tailnet grant for the hub to reach the instance's port (§4.6).
2. The ops worker takes the instance's Funnel or serve entry off, sets `cellMode`, `trustProxy: false` and the hub's
   tailnet address in its config, and restarts it.
3. The hub imports the instance's logins with their password hashes through `auth.setUser` and `setGrants`, never by
   editing `users.json`, so a login without a Final Factory grant lands in `people.json`. A name that already exists
   at the hub (Ben's) keeps the hub's record and gains the grant. A name that exists in both places with a different
   display name is asked about first.
4. Each person signs in at the hub and approves their browser once, since a device cookie belongs to its origin.

Undo: write each password hash changed at the hub back into the instance's `users.json`; remove that project's grants
at the hub, and delete a `people.json` login left with none; switch cell mode off; put the Funnel or serve entry back.

**As built (S5a)** (the pieces are in §4.6's "As built"). Per instance:

1. Ben adds the tailnet grant for the hub to reach the instance's port.
2. The project is added at the hub: a portal on another computer, its address and its machine. Ben may do it in
   Settings > Projects & People; the ops worker does it with `fffctl project add-remote ID --name NAME --url
   http://HOST:PORT --machine MACHINE --by ben` (server/projectCli.ts, server/projectAdd.ts: the running hub adds it,
   sends the machine the secret and checks it reaches the cell's `/api/health`; exit 1 when it does not; again with the
   same values it adds nothing and checks again). Ben, 2026-12-09: "Can't you just do this? I don't want to have to open
   the fucking settings and add the stuff." That machine's daemon writes the hub's secret by itself.
3. The ops worker backs up the instance's folder, runs `node scripts/instance/to-cell.ts --list <instances.json>
   --instance <name> --project <id> --hub-peer <hub tailnet IP> --secret-file <worker root>/secrets/cells/<id>/hub-secret
   --hub-url <hub base URL>`, takes the Funnel or serve entry off, and starts the instance again once its
   `relocate.result.json` is written (the relocate sent its connected daemons to `<hub>/p/<id>`); a daemon it names as
   not moved gets that `portalUrl` by hand.
4. The hub brings the logins in by itself; its log says "the logins of <id>". A name the hub had already is listed as
   kept: the admin grants it the project by hand.
5. Each person signs in at the hub and approves their browser once.

Undo: `to-cell.ts --undo --portal-url <its own base URL>`, then the steps it prints.

**S5b, per instance (the data moves to the VM):**

1. Pause the instance's dispatcher. Wait until no worker is mid-turn, for at most 2 hours, then ask Ben.
2. Push every sandbox branch that has commits. Bundle any branch that cannot be pushed into the instance's folder.
3. Stop the instance. Copy its folder to `/srv/fff/projects/<id>`, checking sizes and SHA-256 file by file. Provision
   the cell (§4.7) and start it.
4. On each of its machines, the parent daemon starts a child that adopts the instance daemon's root in place, with a
   new credential from the new cell. The instance's second daemon is stopped, not removed.
5. Run one request end to end on the new path.
6. Only then retire the logon task, the `instances.json` entry and the second daemons. BEAST's folder is kept
   read-only for 30 days.

Undo, before step 6: stop the VM cell, copy its `data/` back to BEAST with the same checks, and start the instance and
its second daemons. Nothing is lost if the copy back succeeds; otherwise the work since step 3 is lost. After step 6,
the undo is a migration the other way, run by the same steps.

**Order:** Wingman (1 request, 294 MB, M5 only), Left to Solve (after its repair), Light Tree, Lens Scout (94 requests,
2.4 GB, three machines), then the audiology demo. The demo's repo is a local bare repo on BEAST, so it stays a remote
cell until that repo has a home the VM reaches.

## 10. What this plan does not do, and the risks

- **A worker can read another project's files on a shared machine** (§4.4), as today. An OS account per project on
  worker machines is a follow-up. On M5 it means Wingman's workers (Scott's project) can read the Case Room's files
  now, and the Legal cell's data if Legal runs on M5 (§11) *[unverified: whether Wingman's daemon and the Case Room run
  as one OS account on M5]*.
- **Root on the VM reads every cell.** It reads the hub today too.
- **The cells run the hub's release,** so a bad commit can break every project. A cell's failure stays that cell's,
  and a failing cell goes back to the previous release alone (§4.7).
- **Memory and disk on the VM** grow with each cell (§2). Five instances plus Legal make six cells: at an estimated
  150-300 MB each, 0.9-1.8 GB next to the hub's 1.1 GB peak, inside 4 GiB with little headroom *(guess)*. Their data
  adds 3.8 GB on a 120 GiB disk *(measured: §1)*. Each cell has a `MemoryMax` sized from
  its data (w11540, §4.7). The hub refuses a new local cell while the VM has under 1 GiB free. If the cells do not fit,
  either the VM's RAM grows or some cells stay remote. The VM's RAM was set by Lothsahn (w537), so that decision is
  Lothsahn's.
- **One origin.** A bug in the page that turns a cell's data into markup would act on the hub as the viewer (§4.9).
- **Left to Solve was down 2.5 days.** Its portal (:8893) stopped answering at 2026-12-06 08:45 UTC and came back at
  2026-12-08 22:16 UTC. `scripts/instance/update-all.ts` could not stop it within its time, then the portal exited
  cleanly on its restart request, and its task restarts only a failing exit, so nothing started it again. PR #2071
  (open on 2026-12-08) starts the task of a portal that has been down 10 minutes while its task is enabled. Every
  instance depends on it until its migration stage.
- **Left to Solve's base clone has a corrupt git index.** `git ls-files` in `F:/ffw/math-factory/base` answers
  "error: bad signature 0x00000000 / fatal: index file corrupt"; the index file was last written 2026-11-30
  *(measured, 2026-12-08)*. Before its migration, the ops worker backs up `.git/index`, rebuilds it with
  `git read-tree HEAD` (a mixed `git reset` does the same), and checks `git status` against the backup of the folder.
- **The Case Room** is not an FF Factory portal, so it cannot become a cell. The Legal project starts fresh, and the old
  history is archived or imported as Ben decides.

## 11. Decisions

**Who gets what after the migration:**

| Login | Grants | Source |
|---|---|---|
| ben | admin: every project, as owner. Set by hand after S1 deploys. | Ben, w8913 |
| lothsahn | Final Factory, owner, as today (the game, FFU, FFBox and FF Factory are all that project). Not Wingman, not Legal. No grant to the other four projects, since he has no login on any instance today. | Ben; measured for the instances |
| scott | Wingman, member, his role on the Wingman portal today. Legal only if Ben ticks it. | measured: F:/ffw/wingman-factory/data/users.json |
| cassidy | Lens Scout, member, and nothing else. | Ben confirmed; measured: F:/ffw/lens-factory/data/users.json |

- **Creating projects and logins, grants, machine assignment and each project's GitHub identity are the admin's**
  (Ben). Logins were made on the host with `server/user.ts` before S1, so no owner had this in the UI, and Lothsahn
  loses nothing he had.
- **GitHub identity:** Ben's projects push as `bryding` (§3.4). Final Factory is unchanged.
- **Machine state is shared and project content is private** (§6).
- **One origin for now** (§4.9).
- **For Ben** (real forks, asked on one card):
  1. Where does Legal run? On the VM as a local cell under its own account: off M5's shared disk, but on the VM whose
     root reads every cell. Or on M5 as a remote cell: then Wingman's workers, which run only on M5, can read it until
     M5 has an OS account per project, unless Wingman moves to another machine. No recommendation: the choice is whose
     reach Ben trusts more.
  2. Should the Case Room's old chat history be imported into Legal, or archived read-only on M5? Recommended: archived.
  3. When is the Case Room switched off? Recommended: once Ben has used the Legal tab for a week.
  4. Does Lothsahn get Lens Scout, Light Tree, Left to Solve or the audiology demo? This plan gives him none, as today.

## 12. Tests

- **Unit tests.**
  - `projectRole`, `users()` and `writeExplicitGrants` for every grant shape and both files (S1 has these:
    server/projectGrants.test.ts).
  - The signed identity: a bad signature, an old timestamp, a reused nonce, a changed query, a non-loopback peer for a
    local cell, a loopback peer for a remote cell, a forwarded `X-Forwarded-For` naming the hub, and a forged browser
    header are each refused.
  - The proxy strips the headers of §4.2, keeps `Host` and `Origin`, and refuses an upgrade without `Origin`.
  - The projects store: id rules and the reserved id.
- **A route sweep.** Every route the hub registers, and by hand every branch before the table (§4.1), called with a
  login that has no `final-factory` grant and with a key bound to it. Each answers 403 or 401, or is on the open
  list. A new route added without a grant check fails this test. S1 has the table half.
- **A cell end to end in CI.** The test starts a hub and a cell on loopback, signs in as `scott-test`, holding Wingman
  only, and checks:
  - `/api/projects` lists only Wingman; `/api/work` at the hub is 403; `/p/wingman/api/work` works;
  - `/p/other/…` and `/p/wingman/…` without a grant give the same 404, and `/p/<any>/machine` without a credential the
    same 401;
  - a hub key bound to `scott-test` is refused at `/mcp` and accepted at `/p/wingman/mcp`; an unbound key is refused;
  - the page socket for `/p/wingman/ws` gets the cell's state; a cross-site upgrade is refused; removing the grant
    closes the socket;
  - a fake cell answering HTML with a script, `set-cookie` and `service-worker-allowed` reaches the browser sandboxed
    and without those headers;
  - the cell runs none of the "off" services of §4.8;
  - a cell notice reaches a person with the grant and not one without; the click URL is `/p/wingman/…`;
  - the page keeps Wingman's and Final Factory's saved state apart.
- **On the VM, after S2:** a cell's orchestrator cannot read `/srv/fff/data/work.json`, another cell's folder or the
  hub secret, and a refused launch starts no agent; a hub restart leaves a cell's agents running; a cell that cannot
  start leaves the hub's deploy green; one cell is restored by `fff-backup-drill`.
- **The child daemon** on Windows, macOS and Linux CI: assign, the child dials and its credential is accepted; the
  child's root is a sibling and its `appDir` its own; the parent's and child's host watches leave each other's agents
  alone; three children asking at once never pass the machine's total; a paused parent refuses a child's start;
  unassign stops the child; the parent's sweeps and the leftover reaper leave the child's root alone.
  A child left hanging by a restart is ended before the next one starts (by Windows itself there), and its worker mid-turn runs on, is adopted
  and ends its turn once (`server/twoPortals.test.ts`, "a project daemon left hanging by a restart", real processes on all
  three; `server/w11614LeftoverDaemon.test.ts` for a reused pid and one that cannot be ended).
- **On the deployed portal,** after S2 and after each S5 step: log in as a test login for each role, check what each
  sees, and record it in the PR:
  - a Final Factory member, like Lothsahn;
  - a Wingman-only member, like Scott;
  - the admin.

  As built: `fffctl user probe --projects IDS|none --by LOGIN` (server/loginProbe.ts, the ops worker's form through
  `fff-ops-priv user probe`). It makes a throwaway member login `probe-<8 hex>` holding the projects named, with a
  password made in the command and never shown, signs it in at the running portal over loopback (approving its own
  browser when device approval for members is on), and checks its tabs (`/api/me`), the hub's own pages
  (`/api/intake`: 200 with a `final-factory` grant, else 403) and every other project through the hub
  (`/p/<id>/api/me`: let in with the grant, a cell that is down counted as let in; 404 without). It prints a PASS or
  FAIL line per check, then deletes the login through the running portal whatever happened, and exits 1 on any
  failure or a login it could not delete. An owner's grants are checked as a member's: the gate is the same, and an
  owner's sign-in from loopback would meet owner device approval. The roles: `--projects final-factory` (Lothsahn),
  `--projects wingman` (Scott), `--projects lens-scout` (Cassidy), every project (Ben's tabs) and `none`.
  For each project it holds it also checks the tab opens signed in (§4.10): `/p/<id>/api/me` answers 200 as the probe
  login, waiting up to `FFF_PROBE_READY_SEC` (45 s) through "project getting ready"; a login form (401), a wait that
  never ends or a cell that does not answer (502-504, not proven) fails. A tab it lacks gets no such check: it stays
  404, as if it were not there.
  Tests: server/w8913Probe.test.ts.

  Files (w11564): `fffctl user probe --projects ID --open REFS --by LOGIN` also opens up to 10 files in that one project
  while signed in, through the hub as its page does: `uploads/<session>/<id>` (a chat picture), `att_<id>` (an attachment)
  or `/srv/fff/review/<topic>/<file>`, with commas between. Each is a PASS or FAIL line with the answer, size and SHA-256 to
  compare with the file on disk; the placeholder of a cleaned-up picture fails. **It makes and deletes the same throwaway
  login, so the person's OK is needed each time it runs.**

  In a real browser (w8927, Ben: "let a worker drive a throwaway login in a real browser on the live portal"):
  `fffctl user probe --projects IDS --browser NAME --by LOGIN` (or `--like LOGIN --browser NAME`). While the probe
  login is still signed in, server/liveBrowser.ts runs the release's own `e2e/probe/NAME.spec.ts` (only a script of
  that folder: letters, digits and dashes) with its config `e2e/probe/playwright.config.ts`: headless Chromium at a
  desktop size (1440 x 900) and an iPhone's size (390 x 664, touch, Safari's user agent, in Chromium: the VM has
  no WebKit; a Pixel 7 before w8988), one worker, no retries, against the portal over loopback. The
  session cookie goes to the browser as a storage-state file only fff reads, removed after. Each test and size is one
  PASS or FAIL line beside the others. The stills the script saves go to the portal's attachment store through a
  hand-off like the login delete's (server/probeStills.ts: `data/probe-stills/<id>/`, plain PNG names, no links) and
  the command prints their attachment ids, which a worker reads with `fetch_attachment`. The login is deleted after,
  whatever happened.
  - Each cell the probe's browser opened made a chat of the probe login of its own. A cell removes those once the
    hub's people list (`PUT /internal/people`) no longer names the login (server/probeChat.ts `goneProbeChats`): they had
    stayed in the projects' sidebars as "w8913 probe" chats. Only a probe login's chats go this way, never a person's.
  - The browser: the ops worker that runs the probe reaches no internet, so fff-update fetches the headless Chromium
    of the release's own Playwright at each build, as the build account, into `$FFF_ROOT/app/browsers`; the browser's HOME and TMPDIR are a scratch folder in the portal's data folder (`probe-live/<id>`), removed after
    (`PLAYWRIGHT_BROWSERS_PATH`, passed by `fffctl user`); install.sh adds its libraries and fonts. A failed fetch
    is a warning, never a failed release: the browser probe then says the browser is missing.
  - No spend: a probe login (`probe-` and 8 hex digits, a name `auth.setUser` keeps for the probe) has no orchestrator.
    A message to its own orchestrator is recorded as theirs and answered by the probe's line and a card
    (server/probeChat.ts); answering the card records the answer and closes it. Nothing starts.
  - `master-view` (the first script, e2e/probe/masterCheck.ts): with two or more projects it opens All projects
    (w8925), sends one message to each project, sees it come back with the probe's reply, then answers each project's
    card from Waiting on you and sees it go; with one project it checks there is no All projects tab. CI runs the
    same check against its own portal (e2e/masterProbe.spec.ts), so a change that breaks it fails there first.
  - `picker` (w8939, Ben: "you have UI bugs", on the "Which project is this for?" panel), run with `--owner`: the probe
    then owns the hub (final-factory, which `--projects` must name) and is a member of the rest, so the panel offers it
    "FF Factory (the portal)". Its browser is approved by the command before it signs in (an approved device record,
    `fffctl user probe` as the approver), so owner device approval neither holds it nor tells the owners, and the record
    goes with the login. A probe login's router never runs the model (server/masterRouter.ts `PROBE_WHY`: the model would
    take a vault token): what the rules cannot place gets the panel, leaning to the portal. The script sends "make the
    buttons bigger" with "Any project": the panel, the portal first and recommended, no project highlighted, the whole
    message shown unclipped; Cancel puts the words back. Then "restart the portal": no panel, sent to the hub, the probe's
    reply back. CI runs it as an owner probe login of e2e (e2e/pickerProbe.spec.ts).
  - `tabs` (w8913, Ben: "it should be more like claude app and feel seamless switching between things"; "if i click a
    tab i should already be signed in in virtue of even seeing the tab"): with two or more projects it opens the first,
    clicks each other project's tab and back, then the browser's back and forward. Each tab must open signed in (no
    sign-in card, not "not running", the project's own page up) and the page must never load again (a mark set on the
    window at the start survives, no load event). Back on the first tab its chat must be drawn at once, never "Loading
    the conversation…". Each switch prints a `measured:` line (the ms until the project's page and its chat were up),
    which the probe shows with its checks (`server/liveBrowser.ts` `reportChecks`), and it saves a still per step. CI
    checks the same no-reload switch and the kept chat against its own portal (e2e/projects.spec.ts).
  Speed probes (w8980), the baseline of how fast the portal is for a person, 10 runs each at the desktop and phone sizes,
    each a `measured:` line with its median and worst, timed in the page (performance.now() at the first frame the
    condition holds): `--browser speed-load` (All projects cold in a new browser and warm on a reload: to usable, each
    project's first /for-me, the reload's layout shift), `speed-tabs` (each project tab to its page and chat up, back to
    All projects, Portal settings to its sheet with `--owner`) and `speed-chat` (All projects chat: Send to the message on
    screen, and to the probe's answer). A project that is down is named, not timed. Helpers: e2e/probe/speedMeasure.ts.
  `views` (w10824): the hub's own ledger (Dispatcher), machines (Overview), chat and Settings, each opened 10 times and timed the
    same way, and every browser error on the way (uncaught, console, a script or style that did not load): one fails it,
    except a chat attachment's 404 and Safari's notice of an unknown viewport key. CI runs
    the same check against its own portal (e2e/viewsProbe.spec.ts; e2e/probe/viewsCheck.ts).
  `look` (w8988, the live re-probe after w8938's fixes), run as a member or with `--owner` (who manages the portal: the
    Settings gear): the All projects view 2 s after it opens, as it comes and with one project's read held back 8 s in
    the browser (what answered shows, the late one is named); the tab bar at rest, after one tap on its arrow and on a
    project's own page (each tab whole, partly or out of sight, the arrows, the gear); the notes after a send to two of
    the probe's projects (the router's answer and one refusal are answered in the browser), and the "Which project is
    this for?" panel (the quote, the reason, Cancel, the first choice). Each look prints `measured:` lines and stills;
    its checks are soft, so a failing look leaves the stills of the rest.
    w8997 added a fifth look (e2e/probe/portalViewsCheck.ts, run in CI by e2e/portalViewsProbe.spec.ts): with `--owner`, All
    projects' own Dispatcher (Requests and Conversation) and Workers, each request and each worker's request checked against
    the portal's ledger in /api/state; as a member, no Dispatcher / Workers switch.
  Tests: server/w8927ProbeBrowser.test.ts, e2e/masterProbe.spec.ts, deploy/vm/test/fff-ops.test.sh.
