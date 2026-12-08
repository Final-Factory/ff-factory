# One portal, many projects (w8913)

Status: plan, revised after the adversarial review in
[multi-project-review.md](multi-project-review.md). Each stage below is its own pull request.

Ben's ask (w8913, 2026-12-08), in short: stop peeling off a package and a portal for each new project. One portal shows
a tab per project, the way Claude Desktop does. Each computer is registered once. Each project names the computers that
take its work. Every project's agents can see what every computer is doing. Ben adds a person and ticks the projects
they may see: Scott gets Wingman, Lothsahn gets Final Factory, and Ben gets everything.

## 1. What exists today

- **One project per portal.** `config.project` (server/config.ts:187) names the project and points at its briefs. A
  second project means a second portal: `scripts/instance/new.ts` makes a folder with its own `app/` clone, `config.json`,
  `data/`, `secrets/`, a logon task and a port. On each machine that takes its work it also makes a second daemon with
  its own credential. `scripts/instance/update-all.ts` keeps those copies current from `F:/ffw/instances/instances.json`
  ([instances.md](instances.md)). *(sourced: the files named)*
- **Five instances run this way on BEAST** today. They are listed in `F:/ffw/instances/instances.json`:

  | Instance | Project | Folder | Port | Machines | Logins (role) | Requests | `data/` |
  |---|---|---|---|---|---|---|---|
  | lens-scout | Lens Scout (bryding/lens-scout) | F:/ffw/lens-factory | 8892 | beast, m3, m5 | ben (owner), cassidy (member) | 94 | 2.4 GB |
  | light-tree | Light Tree (bryding/light-tree) | F:/ffw/ben-factory | 8891 | beast, m3, m5 | ben (owner) | 20 | 631 MB |
  | left-to-solve | Left to Solve (bryding/left-to-solve) | F:/ffw/math-factory | 8893 | beast | ben (owner) | 15 | 478 MB |
  | wingman | Wingman (bryding/wingman) | F:/ffw/wingman-factory | 8894 | m5 | ben (owner), scott (member) | 1 | 294 MB |
  | audiology-demo | Ken Martin Audiology (a local origin.git) | F:/ffw/demos/audiology-demo | 8890 | beast | ben (owner) | none | 1 MB |

  Each instance also runs a second daemon on every machine in its list, so BEAST, M3 and M5 each run up to five
  daemons. None of the instances sets `agentProvider`, so all of them run on Claude. *(measured: read each instance's
  config.json and data folder, 2026-12-08)*
- **The legal harness** is the Aether Case Room on M5. It is a separate app, not an FF Factory portal, with its own
  chat history format. Its repo is `~/projects/save-aether`, local only. *(measured, and r76, w2931's report)*
- **Everyone reads everything.** Roles are `owner` and `member` (server/auth.ts, data/users.json). A member acts only on
  their own work (shared/actAccess.ts). No read path filters by user ([privacy.md](privacy.md)). *(sourced)*
- **The main portal** is the VM `fff.tailedfcad.ts.net`: 2 vCPUs, 4 GiB of RAM. The portal itself peaks at 1.1 GB
  resident. It deploys itself on every merge to main (server/autoDeploy.ts), and server/machineRollout.ts updates the
  daemons. *(sourced: [portal-on-ffbox-host.md](portal-on-ffbox-host.md) §9)*
- **The agy runtime** (w8912, [agy-runtime.md](agy-runtime.md)) is chosen per portal by `agentProvider`, either for every
  role or one role at a time. A project on Gemini 4 Neon is a portal setting. This plan builds on that: a project's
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
the leak Ben's grants exist to prevent. *(measured: two code maps of this commit, b291b7fc)*

Under A, every new read path added later has to remember the filter. One that forgets leaks a project, quietly.

**B. A hub with project cells.** The hub stays a single login and a single URL. Each project other than Final Factory
runs as a **cell**: its own portal process, from the same app folder and commit, with its own config, data folder,
vault, dispatcher, orchestrators and ledger. The hub starts each cell, routes `/p/<project>/…` to it, and tells it who
the signed-in person is. Separation comes from separate folders and separate processes, not from filters, so a read
path nobody remembered still reads only its own project's data. This is also the shape the instances already have
(`new.ts`). What is new is one login, one URL, one daemon per machine, grants, and a shared view of the machines.

**Chosen: B.** Final Factory stays in the hub's own process, unchanged, so the work that runs today is not touched at
all. It is the hub's built-in project (`final-factory`). Every later project is a cell.

What B costs:

- **Memory.** One Node process per cell, about 150-300 MB each at a small ledger *(guess; S2 measures it on the VM)*.
  Two cells fit in the VM's headroom. Past about 5 cells, the VM needs more RAM or the cells run on another host.
  Remote cells (§4.6) already allow the second option.
- **Code shared between projects.** Cells run the hub's commit, so every project gets the same FF Factory. A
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
        "dir": "/srv/fff/projects/wingman",   // config.json, data/, secrets/, claude-portal/
        "port": 7411,                          // loopback only
        "url": null                            // or "http://beast.tailedfcad.ts.net:7400" for a remote cell (§4.6)
      },
      "machines": { "m5": { "maxWorkers": 3 } },
      "createdBy": "ben", "createdAt": "2026-12-08T…"
    }
  ]
}
```

- `id` is a slug, `[a-z0-9-]{2,32}`, and never changes. `final-factory` is reserved.
- `machines` lists the computers that take the project's work. Each has a cap on how many of the project's workers run
  there at once.
- Final Factory's own machines are the hub's machine list, as today. Its entry has no `machines` field: every
  enrolled machine takes Final Factory work, so nothing changes for it.
- The cell's own `config.json` holds everything else about the project: `project`, `repo`, `agentProvider`,
  `vault.githubRepos`, briefs and suggestions. The hub writes it when the project is created. The project's owners edit
  it afterwards through the cell's own settings, as they do today.

### 3.2 Users and grants: `<hub dataDir>/users.json`, extended

```jsonc
{ "username": "scott", "role": "member",
  "admin": false,
  "projects": { "wingman": "owner" } }        // project id -> role there
```

- **Missing `projects` reads as `{"final-factory": <role>}`.** That is exactly today's access. Lothsahn keeps
  `owner` on Final Factory, the game, FFU, FFBox and FF Factory, because those are all the Final Factory project.
- **`admin`** may create projects, create and delete logins, change grants and assign machines to projects. The first
  owner (Ben) is made admin by the migration. Admin also means a grant to every project as owner: this is Ben's
  portal.
- The role is per project. A person can own Wingman and be a member of Final Factory.
- **Grants are checked on every request.** A request reads the grant from the in-memory user table, which is reloaded
  when the file changes, as `auth.userInfo` already is. Removing a grant takes effect at once, and the hub closes that
  person's open sockets to that project (§4.2).

### 3.3 What a cell is told

The hub sends each cell, over the internal channel (§4.5):

- **The people.** Only the people with a grant to that project, with their display name and their role there. The
  cell's `users.json` becomes a copy the hub writes. Its own login routes are refused.
- **The census** (§6). The other projects show only as counts.
- **A per-cell secret,** for checking the identity the hub asserts. It sits in `<cell dir>/secrets/hub-secret`, mode
  0600.

## 4. Where permissions are enforced

The rule: **the hub decides who reaches a project, and the cell decides what that person may do inside it,** the way
the portal decides today. A cell holds only its own data, so a cell has nothing to leak about another project.

### 4.1 The hub's own routes (Final Factory)

Every route of the hub that serves Final Factory content needs the person to hold the `final-factory` grant. The check
goes where login is checked today:

| Path | Today | Under w8913 |
|---|---|---|
| `/api/*` (index.ts:2895) | `auth.user(req)` | A login, plus the `final-factory` grant. These routes stay open without it: `/api/me`, `/api/projects`, `/api/logout`, `/api/set-password`, and the device routes about one's own devices. |
| `/ws` page socket (index.ts:3022) | login and same origin | plus the grant |
| `/live/<id>` (index.ts:3005) | `liveHub.canWatch` | plus the grant |
| `/mcp` (index.ts:2727) | agent token | unchanged. Agent tokens are per portal, so a cell's agent token is unknown to the hub (§4.4). |
| API keys (server/apikey.ts) | bound to a user | the user's grants apply, with the same check |
| static files, `/set-password` | open | open. The SPA shell is the same for every project. |

The check is one function, `auth.mayEnter(user, projectId)`, used in each of those places. A test walks the route table
and checks that a login without the grant gets 403 from every content route (§8).

### 4.2 The proxy to a cell: `/p/<id>/{api,ws,live,mcp,machine,provider}`

The hub handles every `/p/<id>/…` request:

1. **Who.** Agent and machine routes (`mcp`, `machine`) carry the cell's own credentials and pass through as they are:
   the cell checks them (§4.4). Every other route needs a hub login (cookie or API key), and the person must hold a
   grant to `<id>`. Without one, it answers 404 `no such project`. A 404 instead of a 403 keeps a project's existence
   private.
2. **What is stripped.** The hub removes `cookie`, `authorization`, and any `x-ff-*` header the browser sent. The cell
   never sees a hub session or a key. A browser cannot forge an identity header, because the hub removes it.
3. **What is added.** The hub adds `x-ff-user: <username>`, `x-ff-ts: <unix ms>` and
   `x-ff-sig: HMAC-SHA256(secret, "<username>\n<ts>\n<method>\n<path>")`.
4. **What the cell checks.** The request must come from loopback, or from the hub's tailnet address for a remote cell.
   The signature must be valid and less than 30 seconds old, and the user must be in the hub's people list for this
   cell. `auth.user(req)` in a cell returns that user. In a cell, the cookie and password paths are switched off
   (`cell: true` in its config).
5. **Sockets.** A page socket to a cell carries its user. When a grant is removed, the hub closes that person's sockets
   to the cell, and the cell's next message about people does the same. The cell already closes a page whose login has
   gone (index.ts `openPages`, w5533).

The proxy is plain Node: `http.request` for HTTP and a raw socket pipe for upgrades. It adds no dependency. Uploads
stream through. Large state messages pass through unchanged, since the cell's per-message deflate goes end to end over
the pipe.

### 4.3 The data a cell holds, and why each is private

| Data | Where it lives | Why another project cannot read it |
|---|---|---|
| Ledger (work.json), state, sessions | the cell's `data/` | another process, another folder; the hub never serves it |
| Transcripts and transcript search | the cell's `data/transcripts` | `search_transcripts` and `agent_transcript` read only their own portal's folder |
| Attachments, uploads, reports, review media | the cell's `data/` | served only by the cell's routes, behind the proxy's grant |
| Vault (Claude, agy, GitHub and Steam entries) | the cell's own `vault.json` and `secrets/` | another file; each cell has its own key |
| Orchestrator memory | the cell's `data/orchestrator-memory` | as above |
| Discord, FFBox and the nightly lab | the hub only (the Final Factory project) | a cell has no FFBox intake: `/api/intake/*` exists only on the hub |
| Notifications (ntfy, push) | each portal's own | a cell notifies only the people it was told about |

### 4.4 Agents and machines

- **Agent tokens.** Every portal issues and checks its own agent tokens. A Wingman worker's MCP calls go to
  `<hub>/p/wingman/mcp`, and the hub pipes them to the Wingman cell. The same token at the hub's `/mcp` is unknown
  there, and is refused.
- **Machine credentials, per project.** When Ben assigns M5 to Wingman, the hub:
  1. asks the cell to issue a machine credential for `m5` (the code `vaultCli machine-credential issue` runs today);
  2. sends it to M5's daemon over M5's own link, as a `project-assign` message;
  3. records the assignment.

  M5's daemon starts a child daemon for Wingman (§5) with that credential. The child dials
  `<hub>/p/wingman/machine`. The hub applies the tailnet rule (`checkMachineLink`, w5575) and pipes the link to the
  cell, which checks the credential the way it does today.

  Unassigning reverses this: the hub tells the daemon to stop the child, and tells the cell to revoke the credential.
  A cell therefore knows only the credentials of the machines assigned to it. A Wingman credential cannot open
  Final Factory's `/machine`, because the hub's machine store never had it.
- **Workers on a shared machine.** A Wingman worker on M5 runs under a child daemon whose root, sandboxes and Claude
  folder sit under `<M5 root>/projects/wingman`. The worker guard (server/guard.ts, the worker fence) confines writes
  to that root. Reads are not fenced: a worker can `cat` a file in another project's folder on the same disk. This is
  true today with separate instances, and the guard is a seatbelt, not a boundary ([privacy.md](privacy.md)). The
  real boundary on a shared machine is an OS account per project. This plan leaves that for a later request, which is
  noted in §10.

### 4.5 The hub ↔ cell channel

The hub calls `http://127.0.0.1:<port>/internal/*` with the HMAC header. The cell refuses `/internal/*` from anywhere
else, and the hub never proxies `/internal`.

| Call | Purpose |
|---|---|
| `PUT /internal/people` | the people with a grant here, with their roles |
| `PUT /internal/census` | the machine census (§6), every 15 s |
| `POST /internal/machine-credential` | issue or revoke a credential for a machine |
| `GET /internal/badge` | counts for the tab bar: needs-attention and waiting on you, per person; no titles |

### 4.6 Remote cells

A cell may run on another host (`cell.url`). The proxy then goes over the tailnet with the same signed headers. The
cell accepts them only from the hub's tailnet address. Stage S5a (§7) uses this to bring the running Wingman portal on
BEAST under the hub without moving its data first.

## 5. Machines: registered once, one daemon each

- A machine enrolls once, with the hub, exactly as it does today. Its daemon is the **parent**. It keeps running Final
  Factory's work as now, and its config and folders do not change.
- When the hub assigns the machine to a project, the parent writes `<root>/projects/<id>/daemon.json`, built from its
  own config:
  - `root` is that folder;
  - `portalUrl` is `<hub>/p/<id>`;
  - the credential is the one the hub sent, in `<root>/projects/<id>/secrets/machine-token`;
  - `repoPath` is none, so the child runs light folders only (game sandboxes stay Final Factory's);
  - the agent-slot count is the project's cap;
  - it has its own `CLAUDE_CONFIG_DIR`.

  The parent then starts `node machine/daemon.ts` from its own app folder, with that config.
- **The parent supervises its children.** It restarts a child that exits, with backoff. When the parent updates
  (machineRollout), it stops its children and starts them again on the new code. When the parent stops, they stop too.
  On unassign, the parent stops the child and leaves its folder. A later clean-up may remove the folder once no
  repository in it holds unpushed work, the same rule light folders follow today.
- **The parent's own sweeps skip `<root>/projects/**`.** This covers clean-up, leftovers and the disk scan. A test
  proves it (§8), because a sweep that reached a child's folder would delete another project's work.
- **Every OS.** The child is the same daemon, started the same way on Windows, macOS and Linux (CLAUDE.md, w6996).
  macOS's Seatbelt profile takes the child's root as its write root.

## 6. The machine census: shared machine state, private content

Every project's agents see what every machine is doing, without seeing whose work it is.

- **Where the data comes from.** The parent daemon puts its children's occupancy into its beat: per project, the
  workers running, busy folders and open editors, read from each child's own status file. It also sends what it sends
  today: load, memory, disk, screen locked, holds such as a bench ticket, `noLoadTests`, pause, and the person using
  the machine. The hub thus holds the census without trusting any cell.
- **What each project sees.**
  - Its own work there, in full, from its own ledger.
  - Every machine's load, holds, pause and person-in-use, in full. These are machine facts, not project content.
  - The other projects' occupancy as counts, under their name if the viewer holds a grant to that project, else as
    "another project".
  - No titles, request ids, branches or repos of another project.
- **Where it shows.** On the Machines tab of every project, and in the agents' `list_machines`, as a new `others`
  field per machine. Agents then know that M5 is running another project's 3 workers and that a bench ticket is held
  there.

## 7. Placement and fairness

- **Each cell has its own dispatcher** on its own runtime. It places only on the machines whose child daemons dialled
  it, and those are exactly the machines assigned to the project, because no other machine has a credential for it.
  "Each project's work runs only on its assigned machines" therefore follows from the credentials, with no new
  placement code in the dispatcher.
- **The cap per machine** is the child's slot count. A project cannot run more workers on M5 than its cap.
- **Final Factory's placement sees the other projects.** `unfitWhy` (shared/capacity.ts:747) and `pickComputer`
  (placement.ts:712) count the census's other-project workers against a machine's free slots and its load gate. A
  machine full of Wingman work is then not chosen for Final Factory work either. The cells read the same census, so the
  rule is symmetric. *(The load gate today reads measured load per machine, which already includes another project's
  processes: the census adds the slot count, which load alone hides until the work starts. To confirm in S4.)*
- **Fairness between projects** comes from the caps, which Ben sets per project and machine (default 2), plus that
  shared slot count. A queue that crosses projects, with weighted shares, is left for later. With three projects and
  four machines, caps are enough *(guess)*.

## 8. The UI

- **A tab bar** across the top, Claude-Desktop style. It shows one tab per project the person holds a grant to, each
  with its needs-attention badge (`/internal/badge` through the hub's `/api/projects`). A `+` at the end, for admins,
  adds a project. A person with one project sees no bar, just as today.
- **A tab is a URL.** Final Factory is `/`, Wingman is `/p/wingman/`. The hub serves the same page for both, and the
  page takes its base from `location.pathname`. Every API call and socket in the page goes through one helper:
  - `web/src/api.ts:407`'s `url()` and its fetch helper;
  - the 4 bare `fetch('/api…')` sites;
  - the 6 `/api` image and link sites;
  - LiveStage.tsx:103.

  The page then talks to its own project only. Switching tabs is a navigation. Because each tab is its own page
  state, a long Final Factory state never sits in memory while you look at Wingman. Browser tabs work too.
- **Admin: Projects & People** (Settings, admins only):
  - **People.** Add a person: a login name, a display name, a one-time set-password link (the flow `/set-password`
    has), and a tick box per project with its role. Change ticks later. Delete a login.
  - **Projects.** New project: a name, a repo URL, the runtime (Claude, or agy and Gemini 4 Neon), the machines to
    assign with their caps, and who gets it. Archive a project.
  - **Machines** per project: tick or untick, and set the cap.
- **Branding.** The header reads "Ryding Factory — <project>" in a cell and keeps "FF Factory" on Final Factory, as
  `config.project` does today.

## 9. Rollout: each stage shippable and reversible

| Stage | What ships | Seen by people | How to undo it |
|---|---|---|---|
| **S1. Grants** | `projects.json` holding only Final Factory; `admin` and `projects` on users; `auth.mayEnter` at every hub route in §4.1; the Projects & People page; `/api/projects`. The migration makes Ben admin. | Ben sees a new page. Nobody loses anything: a missing `projects` reads as today's role. | Revert. The extra fields in users.json are ignored by the old code. |
| **S2. Cells** | The cell supervisor in the hub; the `/p/<id>` proxy with signed identity; cell mode in the server; the client base path and the tab bar; creating a project from the UI. | Ben can create a project. It runs as a cell on the VM. | Archive the project. The cell stops and its folder stays. A revert leaves the folder untouched. |
| **S3. Child daemons** | `project-assign` and `project-unassign`; the parent spawns, supervises and updates children; per-project credentials; sweeps that skip `projects/**`. Built for Windows, macOS and Linux. | A project's work runs on its machines. | Unassign. The child stops and Final Factory work on that machine was never touched. |
| **S4. Census** | `others` in the beat, `list_machines` and the Machines tab; the placement counts. | Agents see the other projects' load. | Revert. The field is additive. |
| **S5a. Instances under the hub** | The hub proxies `/p/<id>` to each instance portal still running on BEAST (remote cells, §4.6), and each is switched to cell mode. The instance's logins move into the hub's `users.json`, with their password hashes and their grant to that project, so nobody sets a new password: Scott gets Wingman, Cassidy gets Lens Scout, Ben gets all. A login whose name already exists in the hub (Ben's) keeps the hub's record. The migration refuses a name that exists in both places with a different display name, and asks first. Order: Wingman (smallest), Left to Solve, Light Tree, Lens Scout, then the audiology demo. | Each person opens their projects in the one portal. Cassidy and Scott approve their new browser once, since a device cookie belongs to the old origin. | Switch cell mode off on that instance. Its old URL and logins work again. |
| **S5b. Instances move** | One instance at a time. The ops worker stops the instance and copies its folder to the VM, checking sizes and SHA-256 file by file. The hub then supervises it as a local cell. Each machine's child daemon replaces that instance's second daemon. The old logon task, `instances.json` entry and second daemons are retired. BEAST's folder is kept read-only as an archive for 30 days. Wingman goes first. | Same as S5a, and the instance no longer runs on BEAST. | Start the BEAST copy again and point the remote cell's URL at it. |
| **S6. Legal** | A Legal project: a cell on M5's work only, with the repo `~/projects/save-aether`. The Case Room's old history is handled as Ben decides (§11). | Ben sees the Legal tab. | Archive the project. |

Deploys are automatic on merge. A restart of the VM portal after S2 and S5b goes through the ops worker; Ben asked
for the restart in w8913.

## 10. What this plan does not do, and the risks

- **A worker can read another project's files on a shared machine** (§4.4). It is the same as today. An OS account per
  project on shared machines is the fix, and goes to a follow-up request.
- **Root on the VM reads every cell.** It reads the hub today too. Nothing changes.
- **The cells run the hub's commit.** A bad deploy breaks every project at once. AutoDeploy's health check now counts a
  cell that fails to start as a failed deploy, and rolls back.
- **Memory and disk on the VM** grow with each cell (§2). Five instances plus Legal make six cells. At an estimated
  150-300 MB each, that is 0.9-1.8 GB next to the hub's 1.1 GB peak, inside 4 GiB but with little headroom *(guess)*.
  Their data adds 3.8 GB on a 120 GiB disk *(measured: §1)*.
  - S2 measures a cell's resident size.
  - The hub refuses a new local cell when the VM's free memory is under 1 GiB, and says to use a remote host.
  - If the measured size does not fit, either the VM's RAM grows or some cells stay remote on BEAST, M3 or M5. The
    VM's RAM was set by Lothsahn (w537), so the decision is Lothsahn's.
- **The Case Room** is not an FF Factory portal. It cannot become a cell. The Legal project starts fresh, and the old
  history is archived or imported as Ben decides.

## 11. Decisions

- (a) **Lothsahn** keeps everything they have today: owner of the Final Factory project, which holds the game, FFU, FFBox
  and FF Factory itself. Lothsahn does not get Wingman or Legal. What is new and admin-only (Ben): creating projects and
  logins, grants, and assigning machines to projects. Today logins are made on the host with `server/user.ts`, so no
  owner has that in the UI now, and Lothsahn loses nothing they had. *(sourced: docs/identity.md, scripts/instance/new.ts:381)*
- (b) **Scott**: Wingman only, as a member, which is Scott's role on the Wingman portal today. Scott gets Legal only if Ben
  ticks it. *(measured: F:/ffw/wingman-factory/data/users.json)*
- (b2) **Cassidy** (Ben, 2026-12-08: "include LensScout and Cassidy as a user too"): Lens Scout only, as a member,
  which is Cassidy's role on the Lens Scout portal today. Cassidy gets no Final Factory grant. *(measured: Cassidy is a login on
  F:/ffw/lens-factory and on no other instance)*
- (c) **Machine state is shared and project content is private** (§6).
- **For Ben** (real forks, asked on one card):
  1. Should the Case Room's old chat history be imported into the Legal project, or archived read-only on M5?
     Recommended: archive it on M5. Legal data then never reaches the shared VM.
  2. Should the Legal project's cell run on the VM like the others, or on M5, which holds the legal files today?
     Recommended: on M5, as a remote cell (§4.6). Its ledger and transcripts then stay off the VM.
  3. When is the Case Room switched off? Recommended: once Ben has used the Legal tab for a week.

## 12. Tests

- **Unit tests.**
  - `mayEnter` for every role and grant shape, including the missing `projects` field.
  - The HMAC: a bad signature, an old timestamp, a non-loopback source and a forged browser header are each refused.
  - The proxy strips `cookie` and `authorization`.
  - The projects store: id rules and the reserved id.
- **A route sweep.** Every route the hub registers is called with a login that has no `final-factory` grant. Each
  answers 403, or is on the open list. A new route added without a grant check fails this test.
- **A cell end to end in CI.** The test starts a hub and a cell on loopback, signs in as `scott-test`, holding Wingman
  only, and checks:
  - `/api/projects` lists only Wingman;
  - `/api/work` at the hub is 403;
  - `/p/wingman/api/work` works;
  - `/p/other/…` is 404;
  - the page socket for `/p/wingman/ws` gets the cell's state;
  - removing the grant closes that socket.
- **The child daemon** on Windows, macOS and Linux CI: assign, the child dials and its credential is accepted;
  unassign, the child stops; a parent sweep leaves `projects/**` alone.
- **On the deployed portal,** after S2 and after S5: log in as a test login for each role, check what each sees, and
  record it in the PR:
  - an FF-only member, like Lothsahn;
  - a Wingman-only owner, like Scott;
  - the admin.
