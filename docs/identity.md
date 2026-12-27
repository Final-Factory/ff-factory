# People: identity, attribution and whose account pays

Ben and Lothsahn share one FF Factory. Each has their own login and their own orchestrator chat
([orchestrators.md](orchestrators.md)), every message records who wrote it, and everything a message causes carries
that person as `requestedBy`. A
worker then runs on that person's Claude account when FF Factory holds one for them, and FFBox (from phase
3 of [ffbox-integration.md](ffbox-integration.md)) bills the work to that person's account on its side.

## Logins

- Each person has a login in `data/users.json`: a username, a scrypt hash, a display name and a role
  (`server/auth.ts`). The username is the **user id**. It never changes, and it is what FFBox maps to an
  account. The display name is what people and prompts see ("Lothsahn").
- **Projects and grants** (w8913, [multi-project.md](multi-project.md)). A login holds the projects it may enter, each
  with its role there (`projects` in its record, `server/auth.ts`); the portal's **admin** (`admin: true`, Ben) holds every
  project as owner, creates logins and sets grants on Settings > Projects & People (the ops worker: `fffctl user add ID --projects IDS
  --name NAME --by ben`, a member of projects other than Final Factory, and `fffctl user link ID --by ben`, its one-time
  set-password link, which waits on that page for the admin to send on and is never printed (w10947); or `node server/user.ts <login>
  --admin` or `fffctl user admin <login> --by <login>` in the VM, `--projects "final-factory=owner,wingman=member"`). A login of Final Factory sits in `data/users.json`; a login
  of other projects only sits in `data/people.json`, which code from before projects never reads, so rolling the portal
  back past w8913 locks those logins out instead of letting them into Final Factory (review F5). A `users.json` record
  without `projects` (written before projects) holds Final Factory with its role, and the portal writes every record's
  grants out once at start; `people.json` never gives Final Factory or admin, whatever it says. A login without the Final
  Factory grant is none of Final Factory's people: every `/api` route but `/api/me`, `/api/projects` and the admin's
  answers 403 "no access to this project", the page socket is refused, no list, notice or orchestrator names it, and its
  page lists its own projects. The top-level `role` follows the grants (Final Factory's role, or member), and an owner
  sees and decides only the browsers of their own project's people; the admin decides every login's.
- **A project cell** (w8913 S2a, `cellMode` in its config, [multi-project.md](multi-project.md) §4.2 and §4.5) has no
  login of its own. Its people come from the hub (`PUT /internal/people`, written to its `users.json` with no password),
  and every request reaches it through the hub's `/p/<id>/` proxy, signed with the cell's secret (HMAC over the user,
  time, nonce, reach, method and path; `server/cellIdentity.ts`). A cell refuses an unsigned or replayed request, answers
  its login, password, API-key, device and intake routes 404, and takes the hub's `x-ff-reach` in place of judging the
  address itself. The hub signs only a person granted the project, and answers everyone else the same 401 or 404.
- Failed logins are throttled per username at one client address, per client address and, as a wider backstop, per
  attempted username, never globally (w5521, w10947, `server/loginThrottle.ts`): a username at one address (an IPv6 /64)
  is refused for 15 minutes after 5 failures, and so is the address, whose count a sign-in under any name clears (the
  pair's it does not); a username, from any address, after 10, with a backoff of 1 s that doubles on each further failure
  and stops at 60 s, so its owner waits at most a minute. A browser that signed in as that username before
  (`data/signed-in-browsers.json`: SHA-256s of device cookies, 50 per login, 400 days; a new password, or an owner's
  Deny or Revoke, forgets them) is not held by the username's backoff, only by one of its own. Two passwords are checked at
  a time and the rest queue, 32 deep (8 from one address), known browsers in a line of their own that goes first; only past
  that is a sign-in answered "Busy". Each table holds at most 10,000 entries (keys cut to 64 characters, about 3 MB each when
  full, measured) and are swept every minute; an evicted entry's count stays in a fixed table of 65,536 salted
  hash buckets, so flooding the table with made-up names cannot reset a targeted name's backoff. Every login answer
  (unknown name, wrong or right password, throttled) is held to one time, measured on the machine: the slowest of
  its recent logins plus a tenth and 3 ms (`LoginTimer`), waited on a timer.
- The client address, for the login throttle and every other caller (join codes, the /provider, /machine and
  /machine/live sockets, page sockets, the tailnet-only checks, logs), comes from one helper,
  `server/clientAddress.ts` (w5535): X-Forwarded-For is believed only with `trustProxy` on and only from a connection
  out of this machine (Tailscale Serve and Funnel) or a configured proxy, and only its last entry, the one the proxy
  added; the entries before it are whatever the client wrote. The Funnel header is checked before any address, and a
  proxied request is not taken for this machine when `trustProxy` is off.
- Roles: `owner` (Ben, who runs the portal) and `member` (a teammate). The first login is the owner and
  later ones are members. A `users.json` written before roles existed reads every login as the owner.
  **Roles are recorded, and enforced in a few places so far:** an owner may close or reopen another person's request
  when they ask for it in their own turn (w402; docs/orchestrators.md, "Owners close each other's requests"), message another
  owner's workers and add notes to another owner's requests (w677), and have their answers to other people's workers' permission requests recorded and told (w891; docs/orchestrators.md,
  "Owners across each other's work"; members answer them as they always did). The other per-role limits (no M5 for a member, no `add_machine`,
  and so on) are phase 6 of the FFBox design, section 7.
- **What a member acts on** (w17, shared/actAccess.ts; every factory, Final Factory included). Ben: "you can see the
  other persons transcripts you just cant interact with it". Everyone signed in reads every session, transcript, request,
  report, attachment and review file. A member changes (message, react, answer, compact, reply, rename, interrupt,
  permission, mode, delete) only their own orchestrator, the workers and standing agent runs they asked for, and the
  workers of the requests they are on (filer, requesters, whom it runs for, whom its question waits on). Anything else
  answers 403: "this is another person's work: you can read it, but only the people on its request (and the owners) act
  on it". An owner acts on every session, under the orchestrator rules above.
- Manage logins on the host:

  ```
  node server/user.ts lothsahn --name "Lothsahn" --role member          # create, or change the password
  node server/user.ts lothsahn --name "Lothsahn" --role member --keep-password   # profile only
  node server/user.ts ben --link [--hours 24]                                     # a one-time set-password link
  ```

  `--link` (w3714) lets a person set their own password, so none passes through a chat: it writes
  `<publicUrl>/set-password#t=<token>` to `data/password-link-<name>.txt` (0600, never printed). The page sets the
  password once, before its hours run out, logs that browser in and signs the login out everywhere else. Only the
  token's SHA-256 is kept (`data/password-links.json`), a newer link replaces the older one, and a wrong token counts as a
  failed login (server/auth.ts `usePasswordLink`).
  **No link passes through a transcript** (w10947, Ben and Lothsahn; from w8913 until then `fffctl user link` printed it).
  The usual way is Settings > Projects & People, a person's **Password link**, which shows the admin the link once. A link
  made anywhere else (`fffctl user link ID --by ben`, server/userCli.ts; `node server/user.ts <name> --link`; the admin's
  orchestrator through `portal_action`) goes only into that file, and the person's card on the same page says one waits:
  **Show the waiting link** (`GET /api/admin/people/<id>/link`, the admin's own session only, 403 for an orchestrator).
  The file goes when the link is used, replaced or runs out. `fffctl user link` refuses an owner's and the admin's login,
  whose passwords stay their own.
- **Session and device cookies** (w10947). Over HTTPS they are `__Host-ffsb_session` and `__Host-ffsb_device`: a browser
  takes such a name only from this exact host, `Secure`, for `/` and with no `Domain`, so another host under the same
  tailnet domain cannot plant one, and the plain names are not read there. Over plain HTTP (a portal on this computer) the
  names have no prefix, which needs HTTPS. The change signed everyone out once. A browser an owner had approved or refused
  for a login keeps that answer: its old device id is taken over at its next sign-in. Rolling the portal back past
  w10947 signs everyone out once more and loses nothing: the old names and data files are unchanged.
- **Locked out?** On the portal's computer (in the VM as the portal's account), with `FFSB_CONFIG` naming the portal's config:
  `node server/user.ts <name> --link` writes a link that works at once, whatever the throttle holds for the name, and logs
  that browser in; `node server/user.ts <name>` sets a new password. The throttle's counts are in memory: 15 minutes, or a
  restart, clears them.
  The file keeps the `publicUrl` of when the link was made, while the token works at any address that reaches the
  portal: when the address changes (Lens Scout's w7 moved `:8443` to the no-port Funnel address), hand on the link with
  the new address in front of `/set-password`, or set `publicUrl` before minting. A portal behind Tailscale Funnel also
  checks `tailscale funnel status` first: an old entry can hold port 443 for a portal that is gone (w7 found one).

- **Device approval** (Lens Scout factory's w7; config `deviceApproval`, off by default). With `"members"`, a member's
  right password on a browser no owner approved for them opens no session: the login answers 202 and waits as a request,
  the owners get a push notice ("Cassidy asks to sign in from a new device"), and every owner's page shows a bar with
  the browser ("Safari on iPhone"), its address and **Approve** / **Deny**. The member's login page asks again every 10
  seconds for up to 30 minutes and signs in once an owner approves. This setting never holds an owner (owners: "Owner device approval" below).
  - A browser is known by a random 256-bit id in its own cookie (`ffsb_device`, `__Host-ffsb_device` over HTTPS, HttpOnly, SameSite=Strict, 400 days);
    only its SHA-256 is kept, per login, in `data/devices.json` (`server/devices.ts`). Clearing the cookies, a private
    window or another browser is a new device.
  - The browser that redeems a set-password link is approved by it: the owner minted the link for that person.
  - Deny keeps that browser refused (no new notice) until an owner approves it; an unanswered request is dropped after a
    week, a refusal after 30 days. `POST /api/devices/<id>/revoke` forgets an approved browser and ends its sessions.
  - The routes: `GET /api/devices`, `POST /api/devices/<id>/approve|deny|revoke`, an owner's logged-in session only
    (API keys never reach `/api/*`). Sessions a member opened before approval was turned on stay valid.
  - Turn it on with set_app_config `deviceApproval` `"members"` (an owner's setting). A portal behind Tailscale Funnel
    wants `trustProxy` true (also an owner's setting now) so the bar shows the member's real address and the cookies
    are `Secure`.

- **Owner device approval** (w5524 advisory, w7465 enforce; from finding 15 of the w5452 security audit; config
  `ownerDeviceApproval`, default `"advisory"`). The dashboard is public through Funnel, so a phished or reused owner
  password alone would let anyone in. An owner's right password on a browser no owner approved for that login, from
  **outside the tailnet**, is a new device. What happens to it depends on the setting (read live: a change takes effect
  at the next login, no restart):
  - `"advisory"` (the default): the login **always goes through**. The owners see a request in the bar above every page
    ("Ben signed in from a new device (advisory: enforce would have held it)"), the portal log says `owner login for
    "ben" from <address> would need approval ... let in (ownerDeviceApproval advisory)`, and the device log records it
    as **would need approval** (or **would be refused**, for a browser an owner denied). An error in the check itself
    (the device store, the log, the setting) is written to the portal log and the login goes on as with it off.
  - `"enforce"` (w7465): the login **waits**. The browser gets its device cookie and no session; the sign-in page says an
    owner must approve it and signs in by itself once one does (it re-posts for up to 30 minutes). The owners are told
    once (the bar, and the new-device notice), the portal log says `owner login for "ben" from <address> waits for an
    owner to approve device ...`, and the device log records **held**. A browser an owner denied is refused (403,
    **refused**). Approving, denying and revoking under enforce is done only from a browser already approved for its
    login, or over the tailnet, so a browser let in with the password alone (in advisory, before enforce was on) cannot
    approve itself. An error in the check from outside the tailnet refuses the login (503, "sign in over the tailnet")
    rather than letting a password alone through; over the tailnet an error still lets the owner in.
  - `"off"`: nothing is recorded. Any other value in config.json reads as advisory.
  - **The tailnet bypass**, in every mode. A login that did not come through Funnel (no `Tailscale-Funnel-Request`
    header, and a tailnet or local address: `server/remoteChat.ts` `tailnetOnly`, the same test `/mcp` uses) is never
    held: it approves its browser (`decidedBy` "tailnet login"), even one an owner denied, and is not logged. So a
    browser an owner signs in on once over the tailnet is known when it later comes through Funnel.
  - The device cookie is the members' one (`__Host-ffsb_device` behind HTTPS, HttpOnly, SameSite=Strict, Secure, 400 days):
    a random 256-bit id, of which the portal keeps only the SHA-256. It cannot be forged without the portal's file: an id
    the portal has no record of is a new device, so it needs no signature on top.
  - **Seeing who would be locked out.** Settings (This device) > **Devices**, for owners only: every browser approved,
    waiting or refused for a login, with **Approve**, **Deny**, **Revoke** (forget it and end its sessions; its next login
    outside the tailnet is a new device again: let in under advisory, held under enforce), and **Held or would have been
    held**: each such login of the last 180 days (time, who, browser, address, outcome; the User-Agent on hover). The
    same is `GET /api/devices` `log`, and `data/device-log.json` on the portal (no cookie or hash in it; the same
    browser's repeat within 30 minutes is one line).
  - **Turning enforce on** (an owner's decision; nothing turns it on by itself). First, in **Devices**: approve every
    browser you use (or sign in once on each over the tailnet), and **Deny** each waiting one you do not recognise.
    Then call set_app_config `ownerDeviceApproval` `"enforce"` (portal chat, or an owner's Claude Code over `/mcp`).
    Setting it ends every owner session that was not opened over the tailnet and whose browser is not approved
    (sessions opened under advisory from an unapproved browser, and those opened while it was off, which carry no
    browser), and its answer says how many (w7474); a portal that starts with config.json reading enforce does the same.
    Those owners sign in again: over the tailnet, or from an approved browser. A session opened before w7474 carries no
    tailnet mark, so it stays only if its browser is approved. Members' sessions are untouched. A member made an owner
    while enforce is on (`node server/user.ts <name> --role owner --keep-password`, a process of its own) is held to the
    same rule in the running portal: each of their sessions not opened over the tailnet, on a browser not approved,
    ends at its next request (w7486), with the journal line `ownerDeviceApproval enforce: ended an owner session at its
    use` (no name, id or cookie); if the device check itself fails, that request is refused and the session kept, and so it is
    when data/devices.json existed but neither it nor a saved copy can be read (w7497; a tailnet sign-in or a
    set-password link writes a new one, after which only the browsers approved since keep their sessions). When a
    session ends, by this check, the sweeps, a logout, a password change or a revoked browser, the page and
    live-view sockets opened with it close (4401), so an open page stops getting state at once (w7497). The
    journal line `ownerDeviceApproval enforce (...): ended N owner session(s)` has the count (no ids or cookies). Check it from a
    browser outside the tailnet that is not approved: the sign-in page should say it waits for an owner, and another
    owner's approval should let it in.
  - **Turning it back** (or the way back in if it locks anyone out). Any one of these, none of which needs the gated
    sign-in page:
    1. set_app_config `ownerDeviceApproval` `"advisory"` (or `"off"`) over `/mcp` with an owner's API key: an owner's
       Claude Code on the tailnet, or the ops worker. API keys do not pass through the device check, and it applies at
       once. `ownerDeviceApproval` is in `OWNER_ONLY_KEYS` (server/appConfig.ts): the ops worker sets it only with an
       owner's own words for it (the request names the owner who asked), so ask the ops worker in your own words.
    2. On the VM: set `"ownerDeviceApproval": "advisory"` in the portal's config.json (where `sudo fffctl config` reads
       it; deleting the key also gives advisory) and `sudo fffctl restart`.
    3. Sign in over the tailnet (the portal's `https://<host>.<tailnet>.ts.net` address from a device on the tailnet,
       not the Funnel address): never held, it approves that browser, which can then approve the others or change the
       setting in chat.
    A forgotten password is the set-password link above, which also approves the browser that redeems it. Tested in
    `server/ownerDevices.test.ts` ("recovery without a browser").

- `/mcp` API keys can be bound to a login: `node server/apikey.ts loth-laptop --user lothsahn`. Everything
  that key's tools start is requested by that person, and its `for_user` cannot name anyone else. A key
  minted before this change, or without `--user`, acts for the owner (by name in `server/mcp.ts`, the only owner default
  left in a login lookup). A bound key whose login no longer exists (`users.json` edited or restored) is refused with a
  401, and so is a browser session of such a login, which ends there (w5533, `Auth.bearer` and `Auth.user` in
  `server/auth.ts`); neither is ever read as the owner's. A key for a member login, written straight into a
  0600 file on a machine and never printed, is the orchestration worker's `fffctl apikey issue` (w1415,
  [ops-worker.md](ops-worker.md#api-keys-for-a-member-login-w1415)); owner logins and Ben's and Lothsahn's stay `apikey.ts`.
- Deleting a login (w1864): `sudo fffctl user delete <id> --by <your login>` in the VM (`server/userCli.ts`; the
  orchestration worker's form is member logins only, [ops-worker.md](ops-worker.md#deleting-a-member-login-w1864)). The
  running portal removes the login with its API keys, sessions, device approvals (w10), pool entry and settings, push
  subscriptions and its own orchestrator in one step, and prints what went, never a key or a password. It refuses the last owner and the login it
  is run as.
- `GET /api/me` returns the signed-in user's `userId`, `displayName` and `role`.

## Attribution

`Requester` is `{ userId, displayName }` (`shared/types.ts`). Where it is recorded:

| what | field | set from |
|---|---|---|
| a person's message, any chat | transcript `user` event `requestedBy` | the login that sent it (`server/index.ts`, `requesterOf`) |
| a message an orchestrator sends a worker (`message_agent`) | the event's `requestedBy` | a person's own orchestrator: its person; the dispatcher: the person it acts for (below) |
| a worker | `SessionInfo.requestedBy` | who started it: the login (Start agent), or the person the dispatcher acts for (`start_agent`): the filer of the request it serves |
| a person's own orchestrator | `SessionInfo.requestedBy` | its person |
| a work request | `WorkItem.requestedBy`, `requesters` | the person whose orchestrator filed it; a merge adds the merged request's people to `requesters` |
| the latest person a session heard from | `SessionInfo.lastRequestedBy` | set by people's and the orchestrator's messages, not by harness messages |
| a standing run | `StandingRun.requestedBy`, and the session's `requestedBy` for that run | the login that pressed Run now or wrote to it; the **system payer** for a scheduled run |
| a delegation request | `DelegationRequest.requestedBy` | the agent's owner (`StandingAgent.owner`, set to whoever created it), else the system payer (w527) |
| a delegation approval | `DelegationRequest.approvedBy`; the ledger request's `delegation.approvedBy` | the person who approved it. The ledger request is the owner's (`requestedBy`); a person who approved it joins its `requesters`. Its workers run for the owner, like any request's |
| a `[worker update]` to a person's orchestrator | the event's `requestedBy` | that person |

### Who the orchestrators act for

Each person writes only to their own orchestrator, and its tools act for them. The model still reads each message
with a first line `[from <display name>]` (`server/sessions.ts`, `promptText`); the transcript keeps the text without
it. A worker hears an orchestrator's messages as `[from the orchestrator, for <name>]`.

### Every message names its sender (w389)

Every message from a person, or from an orchestrator on a person's behalf, reaches the model with a first line naming
whose it is, in every kind of session: `[from <name>]` when a person typed it (an orchestrator's chat, a worker's chat
in the dashboard, a standing agent's), `[from the orchestrator, for <name>]` when an orchestrator sent it. When the
portal does not know the person, the line says so (`[from a person the portal did not name]`, `[from the orchestrator,
for no named person]`); a message is never left bare. The line survives the send queue (it is added as the message is
delivered) and a restart (the resume's list of unanswered messages says `(from <name>)`; `server/restart.ts`,
`senderOf`). Harness messages carry their own tags (`[wake_me]`, `[worker update]`, …) and no person.

Why: on 2026-10-04 Lothsahn typed "Undo the release hold" in a worker's chat. A person's message to a worker then
arrived bare, and the worker's prompt said "The user (the person who runs this portal) is Ben", so it wrote "Release hold
lifted (Ben, 18:38 UTC)" into a PR description: a release decision Ben never made. Agents' prompts now name the owner
only as the one who runs the portal (`server/config.ts`, `ownerLine`), and say to attribute an approval, a hold, an
override or a decision only to the person a message names, writing "unconfirmed" and asking when it names nobody
(`SENDER_RULE`).

The dispatcher's tools (`start_agent`, `message_agent`, `run_standing_agent_now`, `approve_delegation`) act for the
person who filed the request they serve (`work_id`; `server/orchestrators.ts`, `dispatcherActor`). Without a
`work_id`, `for_user` may only name someone the last 200 transcript events show asking (`server/identity.ts`,
`actingFor`: the people whose requests it heard, or who wrote to it) or the system payer, so text an agent wrote
cannot bill a stranger. With neither, the call is refused (nobody writes to the dispatcher, so no turn of its own counts).

### The system payer

Work nobody asked for is attributed to config `systemPayer`, a user id. Ben chose himself. It is settable with
`set_app_config systemPayer`, and defaults to the owner, which is also the fallback when the id names no
login. It applies to scheduled standing runs now, and to intake-triggered FFBox diagnoses from phase 4
(`trigger: "automatic"`, contract below).

### Where it shows

- Agent tabs show the person's name, and the phone's agent switcher adds "for <name>". An agent's details
  show "for <name>".
- In an agent's chat, messages from someone other than the person it works for have their name above them. A
  person's own orchestrator only has their messages.
- Standing runs show who started them by hand, and delegations show "approved by <name>".
- `[worker update]` lines say "(requested by <name>)".

## Local billing: a person's own Claude token

This covers work Lothsahn asks for that runs on Ben's machines: BEAST sandboxes and the M3. Lothsahn has no
access to the M5.

- A person's own token is a vault entry (`sudo fffctl vault add-claude <person>`, or a file on the FFBox host synced by
  `fff-vm vault-sync`: [vault.md](vault.md) sections 4 and 11). Their **pool** is all their Claude entries. Config
  `userClaudeEnv` held one env per user id until w1078 (`set_app_config userClaudeEnv.CLAUDE_CODE_OAUTH_TOKEN` with
  `user: "lothsahn"`); it is retired, ignored if present, and taken out of config.json at the portal's start
  ([accounts.md](accounts.md)). `set_app_config` no longer takes it, and `claudeEnvFor` is gone.
- An agent working for a person (`requestedBy`) runs on a token of that person's pool and nobody else's, on this host and on
  every machine: workers (`workerOptions`, `machineWorkerSpec`) and standing runs (`standing.ts`, `place`) through
  `machineRunEnv`, a person's orchestrator through `poolRunEnv` ([accounts.md](accounts.md)). Which person a request's workers
  use (the one who last acted, `vault.unattributed` for work nobody asked for, else the requester, else the payer):
  [vault.md](vault.md) section 10. A person with no usable token does not run: it waits when the pool is held, and is told
  why when they have none ("add one with `sudo fffctl vault add-claude <person>`"). There is no owner's account to fall back
  to, since w1078.
- The token is picked when an agent's process starts, and a live process follows its person at a turn boundary
  ([vault.md](vault.md) section 10).
- The dispatcher runs for the system payer: on the vault token `claudeAccounts.dispatcher` pins, else on the payer's pool.
- The usage meters list each vault token as its own account, named by its vault entry ("vault-lothsahn-1 …abcd"), with
  "agents working for Lothsahn" under it. The poll sends each token alone (`server/usage.ts`).

## FFBox

The phase 3 work messages (`submit`, `diagnose`, `stop`) each carry `requestedBy` and `trigger`, and never a
credential. FFBox picks the account by `requestedBy.userId`. With no account for that person it refuses the
work and never falls back to another person's account. The contract is in
[ffbox-connector-contract.md](ffbox-connector-contract.md), "Work messages". FF Factory does not send work to
FFBox yet.

## Follow-ups

- **Roles, enforced** in the tool handlers (the table in ffbox-integration.md, section 7). A member cannot
  use the M5, and in a turn that answers both people the narrower role applies.
- **The accepted/refused handling** when phase 3 wires `submit`: record `billedTo` and flag a mismatch with
  `requestedBy`. Show a refusal (`unknown_requester`, `no_account`) to the person who asked.
- **Low-privilege workers.** A login that can start a BEAST worker is, in effect, a shell as Ben's Windows
  user (README, "Known gaps"). Ben's open question 9 decides whether Lothsahn's login waits for that fix.
