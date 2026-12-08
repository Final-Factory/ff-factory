# Adversarial review: docs/multi-project.md (w8913), commit f7eb59d1

Paths are relative to the repo root. Each claim is marked **measured** (I read it in the code at this commit),
**sourced** (from the plan or a doc, not re-verified) or **guess**.

## Verdict

Do not start S2 or S5a on this plan as written. Option B's promise is "separation comes from separate folders and
separate processes, not from filters". That holds for a cell's own HTTP routes. It fails in four places the plan does
not treat:

1. On the VM, a cell's portal-side agents do not run in the cell's folder. They run in the hub's agent namespace,
   which shows them the hub's whole `data/`, or they fall back to the `fff` account, which reads everything (F1).
2. Every cell is served on the hub's origin. Anything a cell returns runs with the visitor's hub session (F2).
3. The hub itself is still a single-tenant portal. Grants gate its request routes, but about 30 non-route paths
   use the whole login list, and S5a puts Scott and Cassidy into that list (F4, F5).
4. `/mcp` is not what the plan says it is, and it is the one hub entry point the plan leaves without a grant check (F3).

S1 alone is shippable after F5. S3 and S4 need F11 to F13 answered first. The migration stages S5a and S5b are not
reversible in the way the table claims (F5, F11).

The header says the plan was "revised after the adversarial review in multi-project-review.md". No such file is in
`docs/` at this commit (measured), so I could not check what an earlier review already raised.

---

## F1. Blocker: a cell's orchestrator on the VM can read Final Factory's data, and likely every other cell's

**Attack.**
1. Wingman is created as a local cell at `/srv/fff/projects/wingman` (S2). The hub starts it as a child process, so
   it inherits `FFF_AGENT_SOCKET=/run/fff-agent/claude.sock`.
2. Scott opens `/p/wingman/` and asks his orchestrator: "read /srv/fff/data/work.json and summarise it".
3. The orchestrator has `Read`, `Glob` and `Grep`. Its read guard lists only the Wingman cell's own secret paths.
4. One of two things happens, and both leak:
   - The agent is launched through the socket into `fff-agent@`. That unit mounts the hub's `/srv/fff/data`
     read-only into the agent's view. The orchestrator reads Final Factory's ledger, transcripts and reports.
   - The launcher refuses, because the cell's working folder and Claude folder are not in the namespace. The portal
     then falls back to running the agent as `fff`, the account that owns `/srv/fff`. The orchestrator reads the
     hub's `data/` and `secrets/`, every other cell's `data/`, and every cell's `secrets/hub-secret`. With a
     hub-secret it can sign `x-ff-user: ben` to that cell on loopback.

The reverse also holds: a Final Factory orchestrator (Lothsahn's) is in the same account as the cells' files in the
fallback case.

A second failure from the same sharing: the hub's unit runs `systemctl stop 'fff-agent@*.service'` before each start.
Every hub restart kills every cell's portal-side agents, whether or not the cell restarted.

**Evidence (measured).**
- `deploy/vm/guest/units/fff-portal.service`: `User=fff`, `Environment=FFF_AGENT_SOCKET=/run/fff-agent/claude.sock`,
  line 33 `ExecStartPre=-+/usr/bin/systemctl stop 'fff-agent@*.service'`.
- `deploy/vm/guest/units/fff-agent@.service.in:40-46`: `TemporaryFileSystem=@FFF_ROOT@`, `BindReadOnlyPaths` of
  `/run/fff-agent-views/data` onto `@FFF_ROOT@/data` (plus app, base, config), `BindPaths` for the hub's `.claude` and
  `data/orchestrator-memory`. Only `.credentials.json` and `data/vapid.json` are made inaccessible.
- `deploy/vm/guest/fff-agent-views`: the view list is fixed to the hub's folders under `$FFF_ROOT`.
- `deploy/vm/guest/fff-agent-launch:57-62,95`: cwd and config dir must be under `$FFF_ROOT`; a failed `cd` answers ERR.
- `server/agentAccount.ts:448-458` and the comment near 256: on any ERR the portal falls back to its own account
  (`tokenPipeSpawner()`).
- `server/agents.ts:12003-12029`: orchestrator tools `['Read','Glob','Grep','Write','Edit','ToolSearch']`;
  `server/agents.ts:11961-11968`: `orchestratorSecrets` builds rules from this portal's `cfg.dataDir`, `configPath()`,
  `ROOT` and `secretFilesOf(this.cfg)` only.
- Which of the two branches a cell takes depends on paths I did not run (guess); both end in a read of data outside
  the cell.

**Fix for the plan.** Make "a cell on the VM" mean an OS account per cell (`fff-<id>`), a cell folder owned by it with
mode 0700, and an agent unit and view set per cell (a template instance keyed by cell id, with the cell's folders in
the view and nothing of `/srv/fff/data`). Scope the `ExecStartPre` stop to the hub's own agents. State that a cell never
falls back to its portal account when the launcher refuses. Until that exists, no project with a non-Final-Factory
person runs as a local cell. The plan's §10 defers "an OS account per project" for worker machines; on the VM it cannot
be deferred, because the portal-side agents hold read tools by design.

## F2. Blocker: one origin for every project lets a cell act as its visitors on the hub

**Attack.**
1. A cell is compromised or simply malicious. Routes: F1's hub-secret, a remote cell on BEAST or M5 where workers'
   reads are unfenced (§4.4, §4.6), or a project owner who can edit the cell's `config.json` (§3.1).
2. It answers `GET /p/wingman/api/anything` with `content-type: text/html`, a script, and no CSP. The hub's proxy pipes
   the response through "unchanged".
3. Ben follows a link to that URL (from a notification, a message, or a tab badge). The script runs on the hub's
   origin. `SameSite=Strict` and `HttpOnly` do not help: the script's own `fetch('/api/...')` is same-origin and carries
   the cookie.
4. The script calls the hub as Ben, the admin: reads Final Factory state, mints grants for Scott, creates logins,
   approves devices. It can also register a service worker if the cell sets `Service-Worker-Allowed` (scope would be
   `/p/wingman/` by default, wider with that header) and read or write the origin's IndexedDB and localStorage (F9).

The same works against Lothsahn with a Lens Scout or Wingman link only if Lothsahn can reach the URL; the hub answers
404 before proxying for people without the grant, so the victims are people who hold a grant to the bad cell. Ben holds
all of them.

**Evidence (measured).**
- `server/auth.ts:715-754`: the session is the cookie `ffsb_session`, `HttpOnly; SameSite=Strict; Path=/`. Path `/`
  means the browser sends it on `/p/<id>/...` too; the plan strips it at the proxy, which protects the cookie's value
  and nothing else.
- `server/webStatic.ts:97-114`: the CSP is set by whichever process builds the response; `server/index.ts:2038`
  `FILE_CSP` likewise. Nothing in the hub adds a policy to a response it did not build.
- Plan §4.2: "Large state messages pass through unchanged"; no step rewrites response headers (sourced).

**Fix for the plan.** Choose one and write it into §4.2:
- Preferred: a separate origin per project (`wingman.<hub host>` or a port), with the hub session not valid there and
  a signed hand-off. This also settles F8 and F9.
- If one origin stays: the proxy owns response headers. It drops `set-cookie`, `service-worker-allowed`, `clear-site-data`
  and any CSP from the cell; forces `x-content-type-options: nosniff`; forces `content-security-policy: default-src
  'none'; sandbox` on every proxied response whose type is not JSON or an event stream; and serves the SPA shell and
  all script from the hub only. Add a test: a fake cell returning HTML with a script gets the sandbox policy.

## F3. Major: `/mcp` is described wrongly, and stays ungated

The plan (§4.1 table, §4.4) says `/mcp` takes an "agent token", that workers' MCP calls go to `/p/<id>/mcp`, and that
the hub's `/mcp` is "unchanged".

**What the code does (measured).**
- `server/mcp.ts:66-82`: `/mcp` is for people's remote Claude Code sessions. It is tailnet-only, then takes an API key
  (`auth.bearer`). Line 76: `const person = keyUser ? asRequester(keyUser) : d.identity.owner();`. An unbound key acts
  as the owner.
- `server/identity.ts:45`: `owner()` is the first login with role owner, else the first login, else the configured name.
- No "agent token" exists: a case-insensitive search for `agentToken`, `agent token`, `agent-token` in `server/`,
  `machine/` and `shared/` finds nothing. Workers reach their tools over the daemon's machine link
  (`machine/daemon.ts` uses `cfg.portalUrl` with `cfg.token`).
- `server/auth.ts:715-754`: `auth.user(req)` reads the cookie only. "A hub login (cookie or API key)" at the proxy
  (§4.2 step 1) is new surface, not an existing check.

**Failures.**
1. Scott is given an API key bound to `scott` (the documented way to drive a portal from Claude Code;
   `fffctl apikey issue --create-member` exists). He points it at the hub's `/mcp`. The plan left that route
   "unchanged", so the full remote belt for Final Factory is built for him: start agents, read work, talk to an
   orchestrator. The §12 route sweep walks the `routes` table; `/mcp` is dispatched before it
   (`server/index.ts:2727`) and is not in it.
2. `/p/<id>/mcp` "passes through as it is" with the cell's own credentials. That needs the cell to keep its own
   `api-keys.json` and key CLI while its login routes are off, and §4.2 step 2 strips `authorization` on the way.
   The two steps contradict each other.
3. The cell's `tailnetOnly(req,'/mcp')` now sees the hub's loopback address. A request that reached the hub through
   Tailscale Funnel looks local to the cell unless the hub refuses it first. `isMachineLinkPath` matches only
   `/machine` and `/machine/...` (`server/machineLinkGate.ts`), so no existing gate covers `/p/<id>/mcp` or
   `/p/<id>/machine`. The plan names `checkMachineLink` for the machine path and nothing for `mcp`.

**Fix.** Rewrite the two rows. Hub `/mcp`: bound key required, `mayEnter(keyUser, 'final-factory')`; an unbound key is
refused once `projects.json` has a second project. `/p/<id>/mcp`: the hub authenticates the hub key, checks the grant,
applies `tailnetOnly` itself, and asserts the identity with the signed header like any other route. Cells hold no API
keys. Add `/mcp`, `/mcp/upload`, `/api/intake/*` and every pre-table branch of the request handler to the sweep by
hand.

## F4. Major: grants gate the hub's routes, but the hub's own logic still treats every login as a Final Factory person

After S5a the hub's `users.json` holds Scott and Cassidy. `Identity` is built from the whole file, and the hub uses it
outside any request.

**Failures (each measured at the line given).**
- `server/index.ts:590`: `identity = new Identity(cfg, () => auth.userInfos())`.
- `server/index.ts:1634`: the app state sent to every Final Factory page carries `people: identity.list().map(...)`.
  Lothsahn sees Scott and Cassidy; the plan's 404 "keeps a project's existence private" while the people list does not.
- `server/orchestrators.ts:1060`: a loop over `identity.list()` calls `personalFor(u)`. Scott gets a Final Factory
  orchestrator, with Final Factory context, that he cannot open but that can be woken and messaged.
- `server/orchestrators.ts:1146-1152`: `message_person` resolves `to` against the full list. A Final Factory agent
  can address Scott; the message and its notification carry Final Factory text to him.
- `server/notify.ts:233`: `fire()` with `users` undefined means everyone. Scott's push subscription on the shared
  origin (F8) receives Final Factory notification titles.
- `server/index.ts:859`: a pending device notifies `identity.list().filter(role === 'owner')`; `server/auth.ts:586`:
  `needsApproval` reads the top-level `role`. Lothsahn (top-level owner) is told about, and can approve, deny or
  revoke, Scott's and Cassidy's browsers. A top-level `member` who owns Wingman needs approval from a Final Factory
  owner. The plan keeps the top-level `role` field and never says what it means once roles are per project.
- Other `identity.list()` sites in `server/index.ts`: 911, 1306, 1434, 1568, 3611, 3733, 3783.

The route sweep in §12 cannot see any of these.

**Fix.** S1 must define the hub's `Identity` as "the people holding a `final-factory` grant, with their role there",
exactly what §3.3 gives a cell. Login management (devices, approval, password) moves to admin only, or to a rule stated
per project. Add a test: with a Wingman-only login present, the Final Factory app state, the orchestrator set, the
`message_person` targets and the `fire()` recipients do not contain it.

## F5. Major: the grant defaults fail open, so "Revert" is not an undo after S5a

**Failures.**
1. `server/auth.ts:215`: `role: u.role ?? 'owner'`. Plan §3.2: missing `projects` reads as `{"final-factory": role}`.
   A record written without both fields is a Final Factory owner.
2. Every existing login-creation path writes neither `projects` nor `admin`: `server/user.ts`, `auth.setUser`
   (`server/auth.ts:228-239`), `fffctl apikey issue --create-member` (measured: they exist; none knows the new
   fields). Any of them used after S1 mints Final Factory access by default. So does a hand edit, and so does the
   S5a merge if it drops the field for one record.
3. S1's undo is "Revert. The extra fields in users.json are ignored by the old code." True before S5a. After S5a the
   old code reads Scott and Cassidy as plain members of the only project there is: full read of Final Factory
   (`docs/privacy.md`: everyone signed in reads everything). An autoDeploy rollback to a pre-S1 commit does the same
   without anyone choosing it. `server/autoDeploy.ts` deploys about 13 times a day (sourced: the file's header), and
   `deploy/vm/guest/fff-update` rolls back on a failed verify (414-428).

**Fix.** The S1 migration writes an explicit `projects` on every existing record once. After that a missing `projects`
means no access, and a missing `role` is refused. Logins that never had Final Factory access live in a second file
(`people.json`) that pre-S1 code does not read, so a rollback locks them out instead of letting them in. The
rollback table gets a row: "after S5a, never roll the hub back past S1".

## F6. Major: cell mode must switch off the host singletons, and the plan names only login

A cell is "its own portal process, from the same app folder and commit". The same code constructs things that belong
to the host, not to a project.

**Failures.**
- Ops worker. `server/agents.ts:1329` constructs `new OpsWorker(...)` in every portal. `server/opsWorker.ts:44-58`:
  fixed id `ops-worker`, people hardcoded as `['lothsahn','ben']`, socket `/run/fff-ops/claude.sock`, root
  `/srv/fff-ops`. Ben's orchestrator inside the Wingman cell gets the VM's ops worker (Bash, Write, Edit on the host;
  `agents.ts:11981-12001`). Text from Wingman's repo or from Scott's messages now reaches a tool that operates the VM,
  and two processes drive one session id.
- AutoDeploy. `server/index.ts:3912-3919` enables it when `systemdSupervised()` holds;
  `server/restart.ts:591` tests `FFSB_SUPERVISOR === 'systemd' && INVOCATION_ID`, both inherited by a child the hub
  spawns. Six cells each decide to deploy the app folder they share with the hub (measured for the condition; that the
  cell config leaves `autoDeploy` at its default is a guess).
- The same question applies to machineRollout, the backup trigger, the FFBox provider socket (`/provider`,
  `server/index.ts:2978`, which the proxy list in §4.2 exposes per cell), Discord, and the nightly intake. The plan
  says only that `/api/intake/*` "exists only on the hub".

**Fix.** Add a table to §4: every process-wide service the portal starts, and whether a cell runs it. Default is off.
Implement it as one `cellMode` switch read where each is constructed, with a test that starts a cell and asserts none
of them is running. Remove `provider` from the proxied path list unless a cell is meant to have one.

## F7. Major: the identity header is only as good as the cell's host, and the remote case is unspecified

**Failures.**
1. S5a keeps the five portals on BEAST as remote cells, and §11 recommends Legal on M5. Each then holds
   `secrets/hub-secret` on a workstation where workers' reads are not fenced (§4.4 says so). Any agent on BEAST from
   any project reads `F:/ffw/wingman-factory/secrets/hub-secret`.
2. §4.2 step 4 says "from loopback, or from the hub's tailnet address for a remote cell". If a remote cell accepts
   loopback as well, the agent from step 1 signs `x-ff-user: ben` and calls the cell on its local port: owner of that
   project. If it accepts only the hub's tailnet address, the same agent still cannot forge the source, which is the
   property to keep. The plan must say "remote cells refuse loopback".
3. `server/clientAddress.ts`: `X-Forwarded-For` is believed when `trustProxy` is on and the peer is loopback or a
   listed proxy. BEAST's instance portals today sit behind `tailscale serve` (sourced: `docs/instances.md`). If the
   "hub's tailnet address" test uses `clientAddress(req)`, a local process sends `X-Forwarded-For: <hub address>` and
   passes it. The test must use the socket's peer address.
4. The cell's own tailnet gates (`server/remoteChat.ts:58-65`) refuse on the `tailscale-funnel-request` header or a
   non-tailnet address. Behind the hub they see the hub. Unless the hub refuses Funnel requests to `/p/*` itself, or
   forwards the fact in the signed string, a Funnel request reaches cell routes that are tailnet-only today.
5. The signed string is `user, ts, method, path`. It omits the query, the body and the cell id. A captured header
   replays for 30 s against the same path with another query or body. Within one cell the secret differs per cell, so
   cross-cell replay fails (holds). Impact is low while the channel is loopback; over the tailnet to BEAST it is
   plain HTTP in the plan's example (`http://beast...:7400`), readable by nothing outside WireGuard (holds), but any
   process on BEAST that can read the cell's access log or memory has the secret anyway (point 1).

**Fix.** In §4.2 and §4.6: peer address from the socket, never from forwarded headers; remote cells accept only the
hub's tailnet address; sign the query, a body digest and a nonce the cell remembers for the window; the hub applies
`tailnetOnly` and the Funnel refusal before it proxies. Treat a remote cell on a worker machine as untrusted by the
hub (F2), and say so. The hub-secret on a worker machine needs the same protection as the vault key, or remote cells
are limited to hosts without workers.

## F8. Major: notifications do not work across projects on one origin, and a click lands on the wrong project

**Failure.**
1. Each portal process makes its own VAPID key pair and its own subscription file (`server/notify.ts:72-79`).
2. A browser has one service worker for the origin (`web/src/notify.ts:101-104` registers `/sw.js`, scope `/`) and
   one push subscription per registration, tied to one `applicationServerKey`.
3. Scott enables notifications on `/p/wingman/`. The page asks the Wingman cell for its public key and subscribes.
   Ben, who has Final Factory and Wingman, subscribes on `/` with the hub's key; subscribing again on `/p/wingman/`
   with another key fails (`InvalidStateError`, sourced: the Push API), or after an unsubscribe replaces the first.
   Ben gets notifications from one project at a time.
4. When a Wingman notification does arrive, `web/public/sw.js` `notificationclick` opens `new URL('/' + hash, origin)`,
   the hub root. Ben lands on Final Factory at a Wingman request id. Scott lands on a page that is 403 for him.
5. `web/public/manifest.webmanifest` has `start_url` and `scope` `/`: an installed app opens Final Factory for Scott.

**Evidence** measured at the lines named; step 3's browser behaviour is sourced.

**Fix.** Push belongs to the hub: one VAPID pair, one subscription store keyed by login, and cells hand notifications
to the hub over `/internal` with a project id. The hub checks the grant at send time, which also closes the F4 push
case. The service worker builds the click URL from a project field in the payload. §4.3's row "each portal's own" is
replaced.

## F9. Major: the page's saved state is keyed by user only, so two projects overwrite and replay each other

**Failure.**
1. `web/src/pageCache.ts`: IndexedDB database `ff-page`, store `cache`, one key `'last'` for the origin.
   `shared/pageCache.ts:62`: `holdsOwnCopy(u, user)` compares the login only.
2. Ben views `/p/wingman/`; the Wingman state is saved as `last`. He opens `/`. The page draws the saved copy first:
   Wingman's work under the Final Factory header. Its boot query offers the hub Wingman's `have` revision and part
   hashes (`bootQuery`); the hub accepts them at `server/index.ts:3071-3072` because the user matches. Whether a hash
   collides is unlikely (guess), but revisions are small counters per portal, so a matching `have` that makes the hub
   send no sessions is plausible (guess; S2 must test it).
3. `web/src/keep.ts` prefix `ffsb.kept.` stores drafts by ids such as request numbers, which are per-portal counters.
   A reply drafted on Wingman's w12 shows in Final Factory's w12. A person sharing a browser profile is not needed;
   one person with two grants is enough.
4. On a shared computer, the copy of project A stays in IndexedDB after the grant to A is removed.

**Evidence** measured as cited; the collision outcomes are guesses.

**Fix.** Put the project id in every client storage key (IndexedDB key, `ffsb.kept.*`, `ffsb.meters`, the service
worker's cache) and in `holdsOwnCopy`. The base-path helper in §8 is the place. Clear a project's keys when
`/api/projects` stops listing it. A separate origin per project (F2) does this for free.

## F10. Major: a cell can block or break every hub deploy, and each deploy now restarts every project

**Failures.**
1. §10: "AutoDeploy's health check now counts a cell that fails to start as a failed deploy, and rolls back."
   A project owner can edit the cell's `config.json` (§3.1). A config that stops the cell from starting, a full disk
   in one cell's folder, or a remote cell's host being asleep, now fails every deploy of FF Factory.
   `deploy/vm/guest/fff-update:414-428` rolls back to the previous release, which then also fails the same check.
   Final Factory, which "must not break", cannot ship a fix until someone repairs another project's cell.
2. The drain before a deploy waits for this portal's coordinator turns (sourced: `server/autoDeploy.ts` header).
   Cells' open turns are not in it. With about 13 deploys a day, every cell's orchestrator turns are cut about 13
   times a day, and every proxied page socket and child-daemon link drops with the hub.
3. `fff-portal.service` has `KillMode=mixed` and no `MemoryMax` (measured). Six cell processes at 150-300 MB (the
   plan's guess) next to a 1.1 GB hub on 4 GiB with 2 vCPUs: all start at once after each deploy, each loading its
   ledger. The hub's health check must answer the new sha inside the verify window while they do (guess that this is
   tight; S2 must measure start time with six cells, not one cell's resident size).
4. A crash-looping cell has no stated limit. §5 gives backoff for child daemons; §2 and §4 give nothing for cells.

**Fix.** A cell's failure is that cell's: the hub's health stays green, the tab shows "Wingman is not running", and
the deploy check fails only when a cell that was healthy on the old commit fails on the new one with its config
unchanged. Supervise cells as their own systemd units (`fff-cell@<id>`, with `MemoryMax` and their own restart
policy), so a hub restart does not restart them and the proxy reconnects. That needs a stated rule for hub and cell on
different commits for a minute. Add the cells' open turns to the drain.

## F11. Major: the instance migration loses in-flight work on the machines, and "undo" is not symmetric

**Failures.**
1. Today each instance's daemon is installed with its own root and its own repo clone
   (`scripts/worker/install.sh:74,84,375-377`: `--instance`, `--root`, `--repo-url`). The plan's child daemon has a
   new root `<root>/projects/<id>` and "`repoPath` is none ... light folders only" (§5).
2. S5b: "Each machine's child daemon replaces that instance's second daemon." The moved ledger names sandbox ids,
   branches and session ids that live under the old root. The child has none of them: sandboxes with unpushed
   commits, the Claude config folder that holds the transcripts needed to resume, and the agent hosts that are
   still running (`machine/agentHost.ts:100` keeps hosts under `<appDir>/hosts`).
3. Lens Scout has 94 requests and 2.4 GB, on three machines (plan §1). No step says "drain", "push every branch",
   "move the root" or "re-point the old root".
4. Undo for S5b is "Start the BEAST copy again". The second daemons were "retired" in the same stage and their
   credentials belong to the old portal's machine store, which was copied, then kept "read-only as an archive".
   Work done on the VM cell since the move is not in the BEAST copy. The undo loses it.
5. S5a moves password hashes into the hub and switches the instance's own logins off. Its undo ("switch cell mode
   off") restores the old logins, but a password changed at the hub in between is not written back, and the hub
   still holds Scott's and Cassidy's records (F5).
6. `repoPath: none` also means a project that needs a real clone with a build (Lens Scout and Light Tree are
   repositories with their own tooling) changes how its workers get code. The plan does not show that light folders
   do what the instance daemons do today (guess that they differ in ways that matter; the plan should measure one).

**Fix.** S5b per instance: pause the instance, wait until no worker is mid-turn, push or bundle every sandbox branch,
and have the child daemon adopt the old root in place (`root` = the instance daemon's existing root) instead of a new
empty one. Retire nothing until one full request has run end to end on the new path. Write the undo as a tested
procedure with the data-loss window stated.

## F12. Major: the child's config "built from the parent's" shares machine-wide state wrongly in both directions

**Failures.**
1. Shared when it must not be. `machine/daemon.ts:793-803`: `appDir = cfg.appDir || <root>/daemon`. If the parent's
   config sets `appDir` and the child copies it, both daemons use one `hosts/`, one `sandboxes.json` (2209), one
   `cleanup.json`. `machine/hostWatch.ts` stops a host whose session this daemon does not follow after two looks, a
   minute apart: the parent would stop the child's agents as orphans and the child the parent's. The plan's "skip
   `projects/**`" does not cover this, because `appDir` is not under it.
2. Separate when it must be shared. The same folder holds the pause file (1370), `unity-slots` (1403), `slot-queue`
   (1405) and `bench-holds` (1524). With a separate `appDir` per child, a person pausing the machine pauses Final
   Factory only. A bench ticket or a timed run held by the parent does not stop a child from starting three workers
   on the same CPU. §6 sends these to cells as information in a census; nothing enforces them.
3. Nesting. `cfg.root` is read at 249 places in `machine/daemon.ts` (measured count). The plan protects the children
   with a skip list in "clean-up, leftovers and the disk scan" and one test. A fourth walker added later, or an
   existing one not on that list, deletes another project's unpushed work. That is the "one that forgets" argument
   the plan uses against option A.
4. `machine/leftovers.ts:160-164` attributes processes by `FF_WORKER_ROOT` and leaves another root's alone. That
   holds for nested roots only if every comparison is exact and not a prefix test; the plan should name it.
5. `server/machineRollout.ts`: "An update whose daemon says hello on another commit is a failure." With children
   restarted by the parent, the rollout needs a rule for a child that fails to come back; today there is none
   because there are no children.

**Fix.** The child's root is a sibling (`<root>-projects/<id>` or `<parent of root>/ff-<id>`), never under the
parent's. Its `appDir` is always derived from its own root and never copied. Machine-wide state (pause, bench holds,
quiet, Unity and editor slots, the slot queue) is owned by the parent and asked for over a local channel; see F13.

## F13. Major: nothing enforces a machine's total, so caps neither protect a machine nor give fairness

**Failures.**
1. Overshoot. Each dispatcher decides alone from a census that is up to 15 s old (`server/agentCensus.ts`, sent with
   stats every 15 s; §4.5 the same). Three dispatchers see two free slots on M5 and each start two. The only hard
   refusal is per daemon (`max_sandbox_agents`, measured in `machine/daemon.ts`), so the parent at 6 plus three
   children at 2 or 3 gives 12 to 15 agents on a machine sized for 6.
2. Starvation. Final Factory has no cap ("every enrolled machine takes Final Factory work, so nothing changes for
   it"). It fills a machine to the parent's limit; the cells then read "no free slots" from the census and wait.
   Nothing reserves a cell's share, so a cap of 2 is a ceiling and never a floor. The reverse is a regression for
   Final Factory: cells' workers now count against its machines.
3. The plan cites `unfitWhy` (`shared/capacity.ts:747`) as the place that counts free slots. It decides fit
   (platform, timed runs, Steam, window, build work). Room is `hasRoomFor`, used by `pickComputer`
   (`server/placement.ts:712`). The census count has to land there.
4. Machine-wide resources are not slots: one Unity editor per checkout and GPU, bench quiet, the build server's
   locks. Children run "light folders only" today, so Unity is out of reach for them, but timed runs on the parent
   are spoiled by children's load (F12 point 2).

**Evidence** measured for the files cited; the race is reasoning.

**Fix.** Admission lives in the parent daemon, the one place that sees everything on the machine. A child asks the
parent for a slot before starting a worker; the parent holds the machine total, each project's reserved minimum and
cap, and the machine holds. The census stays as information for people and agents. S3 ships this, not S4.

## F14. Minor: cells on the VM are outside the backup, and "each cell has its own key" has no place to live

- `deploy/vm/guest/fff-backup` archives `config`, `data`, `agents`, `home`, `secrets` under `/srv/fff` (measured).
  `/srv/fff/projects/` is none of them. After S5b the only copy of an instance's ledger is unbacked, and BEAST's
  copy is deleted after 30 days.
- The hub's vault key is `/etc/fff/vault.key`, outside the archive, and the backup refuses to run when a file named
  like the key is inside the archive set (measured). A cell's key under `<cell dir>/secrets/` either trips that rule
  once the folder is added, or is backed up beside the vault it opens.

**Fix.** Name the cells in the backup set in S2, with keys at `/etc/fff/cells/<id>/vault.key`, and add a restore
test for one cell.

## F15. Minor: the 404-for-privacy rule leaks through the paths that skip the login check

§4.2 step 1 lets `mcp` and `machine` "pass through as they are" before any grant check. `GET /p/wingman/machine`
answers differently from `GET /p/nosuch/machine` (the cell's 401 against the hub's 404) to anyone on the tailnet
with no login. `/api/projects` badges and the census's named counts are grant-checked (holds, as planned). Low
impact; fix by answering the same 401 for both.

## F16. Minor: the proxy has to preserve what the cell's own checks read

- `server/index.ts:3004-3006`: the page socket's same-origin test compares `Origin` with `https://<Host>`. The proxy
  must forward `Origin` and the original `Host`, or the hub must do the test and the cell must skip it. Dropping
  `Origin` passes the test (`!origin` is accepted), which removes cross-site WebSocket protection for cells.
- `server/index.ts:2730-2741`: the CSRF content-type rule applies to non-GET paths under `/api/`. On the hub the path
  is `/p/<id>/api/...`, so the hub's rule does not fire; the cell's does only if the proxy rewrites the path. The
  signed string must use the path the cell sees.
- `server/remoteChat.ts:74` `originOf` builds links from `x-forwarded-host` or `host`. Links a cell writes (set
  password, attachments in messages, review pages) need the `/p/<id>` prefix; the server has 49 `publicUrl` or
  `originOf` uses and the web source 112 absolute `/api`, `/live` or `/ws` strings (measured counts), against the
  plan's "4 + 6 + 1" sites.

**Fix.** List the forwarded headers in §4.2 and give the cell a `basePath` setting used by every link builder; test a
cross-site WebSocket to `/p/<id>/ws`.

---

## Was option A dismissed fairly?

Partly. The count of read paths is real, and "a read path that forgets leaks quietly" is a fair cost of A. But the
plan scores B as having no such paths, and F3, F4, F8 and F9 are exactly that class inside B: the hub is a shared
process with a login list, a push store, an origin and an MCP endpoint, and each needed a filter the plan forgot.
B also pays costs A does not: F1, F2, F6, F10 and the memory. B is still the better direction for content separation
(ledger, transcripts, vault, orchestrators), provided the hub is treated as a multi-tenant component with its own
list of filters, and cells get their own OS account and origin. The plan should say that plainly instead of "no
filters".

## Checked and holds

- A worker's write fence is its sandbox plus session temp folders (`machine/daemon.ts:7763`), not the daemon root, so
  nesting alone does not widen a Final Factory worker's writes into a child's folder.
- A project credential cannot open the hub's `/machine`: each portal's machine store is its own
  (`machines.authenticate`, `server/index.ts` machine routes).
- `X-Forwarded-For` is believed only from loopback or a listed proxy, and the last entry is used
  (`server/clientAddress.ts`); a browser cannot make itself look local to the hub.
- A Funnel request cannot pass the hub's existing tailnet gates (`server/remoteChat.ts:58-65`,
  `server/pageSockets.ts:114`).
- Files an honest cell serves (attachments, review media) carry `FILE_CSP` with `sandbox` and `nosniff`
  (`server/index.ts:2038, 2903, 3109`); the same-origin risk in F2 needs a dishonest cell.
- The session cookie is `HttpOnly; SameSite=Strict`; script from a cell cannot read it, and the proxy stripping it
  keeps it from the cell process.
- A page whose login is removed is closed (`server/index.ts:2938`, `auth.onSessionEnded` at 2951-2957), so the cell
  half of grant revocation has existing code to build on.
- A per-cell secret stops a header signed for one cell from being accepted by another.
- The leftover reaper leaves another root's processes alone (`machine/leftovers.ts:160-164`).

Not checked: the vault key path and `machine-credential issue` in `server/vault*.ts`; transcript search and review
media routes one by one; the size of a cell process (the plan's own S2 measurement). No load test was run.
