# The project seam: one core, a portal per job

FF Factory was built for Final Factory, and its agents' briefs say so. Config `project` (server/config.ts,
`ProjectConfig`) lets a portal run another job on the same core: a legal case room, a SketchUp studio, an audiology
front office. Leave it unset and every brief is Final Factory's, byte for byte (server/project.test.ts).

```json
"project": {
  "name": "Ken Martin Audiology",
  "description": "a three-person audiology practice's front office",
  "unity": false,
  "community": false,
  "integration": "local",
  "worldBriefFile": "/srv/pack/world-brief.md",
  "orchestratorBriefFile": "/srv/pack/orchestrator-brief.md",
  "workerBriefFile": "/srv/pack/worker-brief.md",
  "heading": "What should the office work on?",
  "suggestions": ["Check benefits for tomorrow's appointments", "Send this week's recall messages"],
  "timerExample": "check tomorrow's schedule every morning at 7"
}
```

| Key | Default | What it changes |
|---|---|---|
| `name`, `description` | Final Factory, "a Unity 6 DOTS space automation game …" | The first line of the dispatcher's and each personal orchestrator's brief, and "an isolated sandbox of the `<name>` repo" in the worker's. A name other than Final Factory also names the portal page: the sidebar, in place of the host name, and the tab title. It also names the product "Ryding Factory" on that portal (below). |
| `unity` | true | false drops the worker brief's "Unity" section. |
| `community` | true | false drops the worker brief's Discord rules (FFBox, Max, #bug-reports) and the page's Max and FFBox strip. |
| `heading` | "What should the factory work on?" | The heading of the orchestrator page's empty state. |
| `suggestions`, `timerExample` | by the project's name (below) | The page's own first lines: up to 6 suggestion chips under that heading, and the standing job the Timers dialog gives as its example when an orchestrator has none. |
| `integration` | `pull-request` | `local`: no pull requests and no CI. Drops "Waiting on CI" and "Your pull requests", and the Git section tells the worker to commit and land work as "This deployment" says (for example: a person approves a proposal on a card, then the worker merges to main). |
| `worldBriefFile` | none | Replaces the orchestrators' "what there is" list (sandboxes, machines, standing agents, FFBox, Max, the intake) with the job's own; the "Your tools" line stays. |
| `orchestratorBriefFile` | none | Appended to both orchestrators' briefs as "## This deployment". |
| `workerBriefFile` | none | Appended to every worker's brief as "## This deployment", before "Reporting". |

Brief paths resolve against the app folder (absolute paths are fine). A file that cannot be read is logged once and
leaves its brief as it was.

**A project's home is its own** (w8938). Without `suggestions` and `timerExample`, what the page offers goes by the
project's name, the same test as the product's name below (shared/projectHome.ts):

| The project | Chips | Timers example |
|---|---|---|
| Final Factory (no `name`, or that name) | "What's running, and what needs me?", "Start work on spec 098", "Play the tutorial single-player and log the bugs", "Read the Discord forums and find bugs" | "check FFBox for new desync PRs every hour" |
| Any other | "What's running, and what needs me?", "What changed since yesterday?", "What should I look at first?", "What can you do here?" | "tell me every morning at 9 what changed overnight" |

A project the hub creates holds its name and nothing else (docs/multi-project.md), so it gets the second row until its
owners write lines of its own. Each key wins by itself: chips with no `timerExample` keep the neutral example. The page
applies the rule, not the server: one build of the page serves every project, a project's own server may be older than
it, and a cell's tab whose state names no project still counts as "any other" (web/src/brand.ts `pageProject`). Tests:
`server/project.test.ts`, `e2e/projectHome.spec.ts`.

What it does not do yet: the shared rule blocks (processes, disk, shell steps, evidence) still speak of the game in
places ("a game player left running", "a Steam branch"), and `read_rules` topics are Final Factory's. A job's
`workerBriefFile` says which of those do not apply. Splitting those blocks into a Final Factory pack is the next step
(report r76, "Build plan").

## A second portal on machines that already run one (w3714)

Once it runs, add it to its computer's instance list: every merge Final Factory's portal verifies then reaches it and its
daemons with no hand step (docs/instances.md, w14).

What standing up Ben's Light Tree portal on BEAST, m5, m3 and biscuit beside the live one took (2026-11-08, measured):

- **Its own everything.** Its own port, `dataDir`, base clone, vault key, scheduled tasks or LaunchAgents with their own
  names, and a daemon per machine with its own `root`, token file and `CLAUDE_CONFIG_DIR`. The full worker installer
  (`scripts/worker/install.sh`) refuses a machine that already has a daemon, so the second daemon is a plain
  `node machine/daemon.ts <daemon.json>` of a pinned commit.
- **Make the machine record before the daemon dials.** The portal admits a daemon only for a machine it has a record
  of; without one each dial is a failed login, and after 10 the address is locked out for 15 minutes (HTTP 429). Make
  the records first with `POST /api/machines/join` (owners only), which also gives a code a machine on the tailnet can
  redeem itself at `POST /machine/join`.
- **Clone the project repo at each daemon's `repoPath`.** The installer clones it; a hand-made daemon must too. Without
  it `git check-ref-format` fails in a missing folder and `create_sandbox` refuses every branch name as "not a valid
  branch name", which reads like a portal bug. Later fetches use the vault's GitHub token.
- **macOS with nobody logged in at the screen** has no `gui/<uid>` launchd domain (bootstrap error 125): bootstrap into
  `user/<uid>` with `LimitLoadToSessionType` `Background` (keep `Aqua` too), and wait for a `bootout` to finish before
  the next `bootstrap` (error 5 otherwise).
- **Each daemon's leftovers sweep spares the other's workers** by their `FF_WORKER_ROOT` (`sameRoot`,
  machine/leftovers.ts): both daemons on a computer have the same machine id, so before this the live BEAST and m3
  daemons ended the Light Tree workers' `claude` every few minutes ("exited with code 1"). Give the second daemon its own
  `root`.
- **A repository outside the Final-Factory organization** is not probed for the organization's runners and artifacts
  (`inGithubOrg`, server/githubTokens.ts), and a repository with no pull request yet is "not measured" rather than a CI
  read fault (`ciUnmeasured`, server/ciReadHealth.ts), so a new instance's dashboard opens without false banners once config `vault.githubRepos` names its own
  repositories (`["bryding/light-tree"]`); left unset it falls back to Final Factory's (`GITHUB_REQUIRED_REPOS`,
  server/index.ts), and the token reads as lacking the organization's Self-hosted runners.
- **Register BEAST's logon tasks as the plain user name over ssh** (w4038, 2026-11-13, measured): a `Register-ScheduledTask`
  run over ssh reads `$env:USERDOMAIN` as `WORKGROUP`, and `WORKGROUP\rydin` fails with "No mapping between account names
  and security IDs"; use `$env:USERNAME` alone, as the `fflighttree-*` tasks do.
- **`Stop-ScheduledTask` leaves the portal's or daemon's `node` running** (w4038, measured): the task ends its shell
  wrapper, not the node it started, so a restart that starts the task again gets a second daemon beside the orphan. End
  that instance's `start-*.sh` and `node` by command line (its own folder in the path) before `Start-ScheduledTask`.
- **A new instance is one command, `scripts/instance/new.ts`** (w14): `node scripts/instance/new.ts --name <slug>
  --project "<Project Name>" --repo <git url> --port <n> --dir <folder> [--machines a,b] [--owner] [--payer]
  [--public-url] [--dry-run]` refuses a taken name, port or folder, clones and builds ff-factory into `<dir>/app`, writes
  the vault key, `config.json` (checked by the portal's own `loadConfig`) and placeholder briefs, writes and registers the
  logon task (Windows) or LaunchAgent (macOS), waits for `/api/health`, adds the instance to the list
  (docs/instances.md), and prints what needs the owner: the first login (`server/user.ts`), the vault tokens, and per
  machine its record, credential and `--instance` install line. `--dry-run` prints it all and changes nothing. The
  script is the one source now: copies rebuilt from Light Tree's first-draft scripts failed on m5 and m3 (w4038).
- **A sandbox worker on BEAST cannot run it** (w6207, 2026-11-26, measured): since w5539 a worker's tools run at Low
  integrity and every root folder they do not write stays Medium, so making `F:/ffw/<dir>` fails with "Permission
  denied". `--dry-run` works from a worker's own ff-factory clone and checks the name, port and folder; the real run
  goes to the ops worker (or a person's own shell) as the user, not elevated. Ssh from another machine would step
  around that fence, so a worker hands the step up instead.

## The product's name: Ryding Factory

The shared product is called **Ryding Factory** (Ben, 2026-11-14, Lens Scout's request w15: "Ryding Factory"). Final
Factory's own install, the one with `project` unset, is the hub and has shown **Ryding Factory** on its pages since
w9003 (Ben: "change the name of the main thing so its not FF factory but Ryding factory, its confusing with Final Factory
cell"): the page title, the login page, the sidebar, the PWA manifest, push notifications, the All projects view's portal
entry ("Ryding Factory (the portal)") and its Dispatcher and Workers views. The Final Factory project keeps its own name,
"Final Factory", on its tab. Final Factory's agents' briefs and tool texts still say FF Factory (`branded` leaves them as
they are there). Every other install reads "Ryding Factory for `<name>`" (server/config.ts `productName`, `brandName`,
`branded`, `isFinalFactoryInstall`):

- **The page:** the sidebar's name ("Ryding Factory" over the project's name), the tab title, the login page, the About
  line, the banners and tooltips that name the product (web/src/brand.ts, from `AppState.config.project.product`).
- **The installed app:** index.html's `<title>` and Home Screen title and the PWA manifest's `name` and `short_name`
  are rewritten as they are served (server/webStatic.ts `withBrand`, `brandedManifest`): the name "Ryding Factory for
  `<name>`", the Home Screen label the project's name alone.
- **The agents:** each worker's, orchestrator's and the ops worker's brief and their machine tools' texts say "Ryding
  Factory" where they said "FF Factory" (`branded`, applied once to the finished text).

Not renamed: identifiers and markers code matches ("[FF Factory] PAUSE:", the `FFFactoryDaemon` task,
`com.fffactory.daemon`, `~/.ff-factory`, `ffsb-*`, `fff-*`, the `FF_*` and `FFSB_*` variables, the `ff-agents` plugin, the
repo `Final-Factory/ff-factory`), the commit identity, the messages the portal sends agents at run time, and these docs,
which still say FF Factory.
