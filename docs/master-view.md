# The master view: one chat and one Waiting list across a person's projects (w8925)

Status: design, built in stages (below). It sits on the multi-project portal of w8913 ([multi-project.md](multi-project.md)):
the hub, project cells behind `/p/<id>/`, per-project grants and the tab bar.

Ben's ask (w8925, 2026-12-09, dictated): "I just want a new view where I'm just talking to one orchestrator and it can
delegate tasks across all of my active projects", with one "Waiting on you" and intake list for every project. Each
project's own orchestrator chat and Waiting tab stay as they are.

## 1. What it is

A view called **All projects**, first in the tab bar, for a login that holds two or more projects. It has two halves:

- **One chat.** The person writes once. The message goes, in their own words, to their own orchestrator in one project.
  Every project's replies to them come back into the same thread, each labelled with its project.
- **One list.** Everything that waits on them in every project ("Waiting on you": their orchestrators' questions,
  workers' cards, intake approvals for a reviewer, permission prompts), each labelled with its project. A button answers
  it in its project, through the same route the project's own page uses.

Nothing in a project changes. The master view reads and writes each project only through that project's own routes.

## 2. Where the master orchestrator runs: nowhere new

There is no new long-lived agent. The "master orchestrator" is the person's own orchestrator **in each project**, and
the view in the browser that talks to all of them. Choosing the project is one short model call at the hub (the
router, §3).

Why not a master agent of its own, at the hub, that converses and relays (sourced from multi-project.md §2, which chose
cells over one process to keep content apart):

- **It would hold every project's content in one transcript.** The hub's agents are Final Factory's. A master session
  stored there would show Wingman's or Lens Scout's words to Final Factory's owners and to transcript search. Keeping it
  apart needs a new private store, a new MCP tool set that calls cells as the person, and new rules for whose words a
  relayed message is.
- **It would put its own words in place of the person's.** A project's orchestrator weighs "the person said" heavily
  (approvals, holds, whose turn). A relay that rewrites Ben's message makes every approval second-hand. Sending his
  text as it is keeps each project's rules exactly as they are.
- **Cost and delay.** A master turn per message, then the project's turn: two Opus turns where one does.

What a project orchestrator already does covers the rest: it files work, starts workers and reports back in its chat.
A message that is about two projects is sent to each (the router names both, §3), word for word.

A master agent of its own stays possible later on the same parts (the feeds of §4 and the sends of §5); it is the open
question at the end.

## 3. Choosing the project (the router)

In order, the first that applies:

1. **A reply.** Replying to a labelled message sends to that message's project, with `replyTo` its seq there, as the
   project's own chat does.
2. **A chosen project.** The composer has a project chip. It starts empty ("Auto"). Clicking a project pins it for
   the next messages until it is cleared. Writing `@<name>` at the start ("@lens …", any unambiguous prefix of a
   project's id or name) picks that project for this message; the `@word` is taken off the text.
3. **The router.** `POST /api/master/route` at the hub, `{text, projects: [{id, recent: [titles]}], last?}`. The hub
   drops every project id the login holds no grant to (`projects.tabsFor`), then asks a small model (`haiku` by default,
   `master.routerModel` in config) once, with no tools, on the person's own Chat models and Account pool, so on Claude or
   Gemini (server/helperRun.ts, [agy-runtime.md](agy-runtime.md#helper-roles-w11737)): the project names, the titles of the person's recent requests in each (which the page already
   read under its grants, §4), the project of the last message, and the message. It answers `{projects: [ids],
   sure: boolean, why}`. Its prompt asks it to pick from what the text says, to keep the last project for a follow-up,
   and to answer `sure: false` only when two or more projects fit equally.
4. **Not sure.** The view asks in the thread: "Which project is this for?" with one button per project (and "Both" when
   the router named two). The message waits in the composer until one is pressed. The router never asks in words.

If the router fails (no token, a timeout of 20 s), the view asks as in 4. A router call costs about $0.001 (a guess:
a few hundred input tokens on Haiku).

## 4. Reading every project: `GET /api/for-me`

A new route in every project (the hub's Final Factory and each cell, the same code): what the master view needs of
the signed-in person, and nothing of anyone else's.

```
GET /api/for-me?after=<seq>
{ project, orchestrator: {id, status, busy} | null,
  chat:  [{seq, at, from: 'person'|'orchestrator'|'notice', text, forYou?, images?: [{id, mediaType, path?}]}],   // after `after`, at most 50
  cards: [ ...the person's onYou items, as compact cards (§6) ],
  recent: [titles of the person's 5 newest open requests],
  waiting: n }
```

- **Who.** The signed-in login (`auth.user`), checked as every route is. In a cell that is the hub's signed identity
  (`server/cellIdentity.ts`), so the cell's own grant check applies. It reads only that person's own orchestrator
  (`personalOf`, which makes none) and that person's `onYou`, the list their own Waiting tab shows.
- **The chat** is the person-visible part of their orchestrator's transcript, by the rule the project's orchestrator
  page uses for its quiet chat (shared/quietTurns.ts `shows`): the person's own messages (`from: 'human'`), the
  orchestrator's non-trivial text to them, notices that ask for attention, and its questions with buttons (`openAsks`).
  Tool calls, tool results and routine turns are left out.
- **Polling.** The page asks each project every 4 s while the view is open and visible, and every 60 s otherwise (as the
  tab badges do). With 6 projects that is 1.5 small requests a second. A project that does not answer is shown as
  "not answering" in the list; one that answers 404 runs an older release ("needs an update"). A read that brings
  nothing new changes nothing on the page: `mergeRead` (shared/masterChat.ts) answers the object it was given, and a part
  that did not change keeps its array, so no line is drawn again (w8938: a round of polls over a chat of 300 lines took
  32 ms of the page's main thread before, 6 ms after; measured in Chromium on a Mac).
- **The quick pace (w8938).** Each project is read on its own timer, so one that hangs holds up nobody else. A project
  whose orchestrator is `running` or `starting`, or that the person wrote to in the last 20 s, is read again 1 s after
  its last read ended, so an answer is on screen within about a second of being written instead of at the next 4 s
  round; `hotWait` (shared/masterChat.ts) slows that to 4 times the last read's duration, never slower than the calm
  4 s, so a portal that answers slowly is asked less. The quick pace is for a person who is there (`readPace`): one who
  touched the page in the last 3 minutes; a view left open overnight is read every 4 s, as before. A row under the
  chat says which projects are working ("Final Factory is working"). A held permission is not "working": its card in
  Waiting says it.
- **What a poll reads (w8938, server/forMePoll.ts).** While nothing is new, no transcript: the page asks from the seq of
  the last chat line it holds, and what the last read found ("no chat line above this seq") is kept until the transcript's
  last seq moves or a line already on file is rewritten (`Store.transcriptRewrites`). A line the chat leaves out (a tool
  call, its result) moves the last seq too, so while an orchestrator works a read at the quick pace reads the tail again,
  as every read did before. The cards and `recent` come from the waiting inputs every tab bar's count shares, read at
  most once every 5 s for everyone, so `recent` is as old as the cards beside it and the ledger is not sorted once more
  per poll. `node --import ./scripts/testEnv.ts scripts/bench-for-me.ts` times a poll before and after on a synthetic
  portal.
- **A message on its way (w8938).** The person's message is in the chat the moment they send it, as a dimmed bubble with
  what is happening to it: "Working out which project…" while the router is asked, "Sending to Final Factory…", then
  "Sent to Final Factory" until that project's chat shows the line itself, and after 5 s unshown "its orchestrator has
  not picked it up yet" (a message that waits in the send queue). It is held in the page only (`pending` in
  web/src/master.ts): a reload shows what the projects hold. `settle` (shared/masterChat.ts) takes a message off the
  list by position, not by text, since the project may add to the text (a voice mark, a held offer): the next new line
  of the person's in that project, above the last line held when the message was posted, takes the oldest message
  waiting there. A send the project answers with a note (`/compact`) or as a repeat leaves no line to wait for, so it
  is taken off at once. The "Sent to" note under the box is for a message the router placed, with its reason, for 8 s;
  a message the person placed needs none. Toasts are the whole page's, drawn once over
  this view and every project (w11644, `web/src/toasts.ts`): a failed send says so here too.

- **The first read is capped (w8980).** The view draws nothing of the projects ("Reading your projects…") until every
  project's first /for-me has answered, or 2 s have passed and at least one has (`FIRST_READ_CAP_MS`, `stillWaiting` in
  shared/masterChat.ts). Then it shows what answered: the chat's lines, or its first screen only once every project has
  answered (never the empty first screen and then a full chat), and "Nothing waits on you in <the projects read>". A
  project still out gets a quiet "Still reading <name>…" row in the chat and in Waiting. When it lands, its lines and
  cards go after what is shown, where the row stood (`linePhase`: before the cap, the projects read in time, then the
  ones read late, then every line since in time order), and the chat keeps its place with its "New messages" pill
  instead of scrolling what the person reads away. The late set and the cap's time are held in the page
  (web/src/master.ts `late`, `capAt`), never on the device. A reload of All projects keeps the project bar's place from
  the first frame (web/src/components/ProjectTabs.tsx), so the bar's arrival no longer pushes the page down (a 0.026
  layout shift before). Tests: server/masterChat.test.ts, e2e/masterCap.spec.ts (one project's /for-me held back).
How cell projects behind the hub are reached: the page calls `/p/<id>/api/for-me` (Final Factory's is `/api/for-me`),
through the hub's existing proxy (multi-project.md §4.2). The proxy checks the hub session and the grant, signs the
person's identity, and the cell answers for that person. Remote cells on BEAST are reached the same way; the hub adds
nothing.

## 5. Sending to a project, and answering its cards

Every write is the project's own route, called by the page under the person's own session, so each project applies its
own rules (`mayDrive`, `requireReviewer`, `answerWords`, whose turn it is) exactly as when the person clicks there:

| What | Route (under the project's base) |
|---|---|
| A message | `POST /api/sessions/<their orchestrator>/message` `{text, clientId, replyTo?}`; the orchestrator is made on first use by `POST /api/for-me/orchestrator` (personalFor) |
| A button of their orchestrator's question | `POST /api/sessions/<id>/answer` `{seq, choice, clientId}` |
| A worker's card (waiting_on_person) | as the project's Waiting tab does (WaitingTab.tsx `onAnswer`): `answerMessage(w, words, part)` (shared/questionCard.ts) sent to their own orchestrator in that project with `/message` |
| Intake approve / decline | `POST /api/work/<id>/approve`, `/decline` |
| A permission prompt, a delegation | "Open in <project>" (the project's own page, the card in focus) |

The text sent is the person's text, unchanged (`from: 'human'`, `requestedBy` the person, set by the project from the
signed identity, never by the page).

## 6. The cards

`/api/for-me` turns each `onYou` item into a card the master view can draw without the project's whole state: its key,
kind, the request id and title, the question (`cardParts`), its options, its age, whether it holds a worker, and the
route that answers it. The view shows the project's name on each card and sorts all projects' cards by the one order
`onYou` uses (holds first, then oldest). A card whose answer was sent shows "Sent" until the project's next answer drops
it.

## 7. Permissions

- **Who sees the view.** The tab bar's list (`/api/projects`, `tabsFor`) is the only list of projects the view uses. A
  login with one project gets no tab bar and so no master view. The view shows only the tabs it was given.
- **What crosses projects.** Nothing at the server. Each project's data reaches the page only through that project's
  own route, under the person's own grant, as their project tab gets it today. The browser puts the pieces side by side.
- **The router** sees the message, the names of the person's projects and the titles the page already read. The hub
  drops any project not in the login's grants before the call and refuses an answer naming one.
- **A grant removed** stops the project's answers at once (the proxy's 404), and the next `/api/projects` takes its
  tab and its cards off the view.
- **Saved state.** The master view's draft is the shared composer's, stored under `${storeKey('ffsb.draft')}.master`,
  cleared at sign-out like every other key (a draft left under w8925's old `ffsb.master.draft` is carried in once).
- **Open or closed** is kept for the browser tab (`sessionStorage`, `ffsb.master.open`), so a reload, the page's own
  reload after a deploy, and Back or Forward into the page come back to the view. A load that goes somewhere (a link
  followed in the tab, a typed address, a bookmark, a notification that opens the page) shows its target and closes the
  view for the tab (`opensAtLoad`, shared/masterChat.ts, from the load's navigation type), and so does a notification
  tapped while the view is open (web/src/notify.ts): the view sits over the project's page, so it would hide the very
  thing the person asked for (w8938). The view has no address of its own yet, so Back does not return to it.

## 8. Stages

1. **This design.**
2. **`/api/for-me`** in every project, with its tests (only the person's own items; no orchestrator made by a read).
3. **The router** at the hub (`/api/master/route`), with its tests (grants filter; fallback to asking).
4. **The view**: the All projects tab, the merged chat and the merged list, on the tab shell of w8913 (after its
   client-side tab switch, so switching to it is not a reload).
5. **The check on the live portal**, desktop and phone: a message that becomes work in a chosen project, its reply
   back, cards from two projects answered; a one-project login sees no master view.

## 9. Decided

- Relay or master agent: the relay (§2). Ben, 2026-12-09, through his orchestrator: "keep going with master view", with
  the relay as recommended. A master agent that converses itself can come later on the same parts if he finds it lacking.

## 10. What is built

- `GET /api/for-me` and `POST /api/for-me/orchestrator` in every project (server/index.ts, shared/forMe.ts), #2097.
- `POST /api/master/route` at the hub (server/masterRouter.ts, shared/masterRoute.ts), #2098. A login without the Final
  Factory grant reaches it too (`OPEN_WITHOUT_PROJECT`): it names only the projects the caller holds.
- The view (web/src/master.ts, web/src/components/MasterView.tsx): "All projects" first in the tab bar for a login of two
  or more projects. The project's own page stays mounted, hidden, under it, so leaving the view is instant. It polls each
  project's `/for-me` every 4 s while the page is seen, about every second while that project's orchestrator works
  (every minute while the page is not seen), and every write is the project's
  own route through the hub's proxy: the message to the person's own orchestrator, an ask card's button (`/answer`), a
  wait card's answer (`/message`, as the Waiting tab sends it), an intake approve or decline. Permission, delegation and
  hand-up cards open in their project. On a phone (under 900 px) a Chat / Waiting switch; on a desktop both side by side.
- Portal settings (w8937, [multi-project.md §8.1](multi-project.md)): *Settings* at the end of the tab bar opens the
  portal's vault, people and devices over this view, for the admin and the hub project's owners.
- **The chat (w8929).** The lines are drawn with the project chat's own parts: the person's messages as bubbles, an
  orchestrator's as Markdown prose with its project's tag, the For you tag and a Reply button on each, notices as a
  folded row, and the shared jump-to-latest pill. The box is the shared composer (web/src/components/Composer.tsx, its
  `target` prop): the same rounded box, mic and dictation, reply strip, pasted or dropped images (other files go in the
  project's own chat) and draft as every chat. A "To" pill inside the box picks the project ("Any project" asks the
  router); while a reply is in progress the pill shows and locks to the reply's project, since a reply goes there. Three
  layouts were mocked (a tag per line, a header per project, flat rows); a tag per line was picked because a reply goes
  to that line's project. Stills and the critic: the review folder w8929-orchestrator-input. Mermaid diagrams in every
  chat use the portal's palette (web/src/components/Mermaid.tsx).
- **The chat, round 2 (w8929, ben: "chat still looks like garbage on the main orchestrator").** The chat now reads like
  the project chat (web/src/components/Transcript.tsx): no chrome on each line. A project's name and initials
  head a run of its messages and show again only when the speaker changes or after a 15-minute gap; the gap drew the
  project chat's time divider (only a new day does now: "Notice rows, day lines and the chat's foot" below). Your own bubble says "to <project> · time" under it. Reply is the project chat's floating
  round button on the message (hover; on a phone a tap lights the message and shows a labelled Reply at its foot) and locks To to that project. For you shows again: the hub
  sends it as the line's `forYou` flag (shared/forMe.ts strips the mark from the text), which round 1 never read.
  Three directions were mocked (project-chat runs, a group chat with avatars and bubbles, a card per project); the
  runs were picked as the calmest and the closest to the chat Ben called nice, and bubbles crowd tables and code on a
  phone.
- **Notices and pictures (w8938).** A notice (`from: 'notice'`: a question that waits on the person, a worker waiting
  for a permission, a standing agent asking for work, another person's message) is the text the harness wrote for the
  orchestrator, so the chat never shows it as it is: `noticeWords` (MasterView.tsx) makes its row a sentence, and
  opened it shows `needsYouForPerson` (shared/notices.ts), the person's part of a question without the orchestrator's
  instructions. Pictures belong to a project, so each is read from the project of its line or card, never from the one
  the page is on: a line's `images` are the copies kept with that project's chat (`<base>/api/uploads/<its
  orchestrator's session>/<id>`: the person's own screenshots, and the stills an answer shows, matched to the text by
  `path`), any other path a line or a notice names is asked of `<base>/api/image` with that orchestrator's session,
  and a card's stills (`needsYou.previews`) with its worker's session (`mediaBase` on QuestionCard). The person's
  cookie is checked by that project as for every other read of it, so a project still shows only its own content
  (w8913). In an opened notice stills are thumbnails in a row; three stills fit one row of a card. The full-size
  viewer (`Lightbox`) is mounted once in ProjectTabs, over whichever of the two is up: inside the project's page it
  was hidden with that page, and a still clicked in this view opened nothing.
- **Notice rows, day lines and the chat's foot (w8938, ben: "chat still looks like garbage on the main
  orchestrator").** A fresh critic of the chat with a conversation in it found three things, and each has one answer.
  (1) Notices shared no edge with the rest: a centred grey row, its opened body hanging at a third edge, no mark that
  it opens, and a phone cut a row to its first words. A notice is now a row on the chat's left edge, built like a
  speaker's head: a round amber mark where the initials stand, the project, the time, then the sentence. A row with
  more to read ends in a fold mark and keeps one line of its sentence shut (two on a phone); a row with nothing to open
  (a permission) shows all of its sentence and is no button; the opened body sits under the project's name. The
  permission's sentence quotes the worker's title after "Worker", since a title is its task's name. (2) A time divider
  stood right over a line stamped with the same minute. Only a new day draws a divider, and it names the day alone
  (`fmtDay`, web/src/util.ts); a quiet spell within a day draws nothing of its own (a band of room there read as
  something missing, a second critic), and the next line's head carries the time. (3) The jump-to-latest button was a
  dark disc with no edge, so the words that ran under it read as missing. It wears a ring of the page's colour and
  stands at the chat's very foot, inside a 32 px strip in which the foot fades out while the chat is scrolled up
  (`.master-transcript.is-up`), so it covers no line above the strip; at the chat's end nothing is dimmed. A first try drew a 76 px band of the page's colour under the button: it hid a speaker's whole
  head on a desktop and a sixth of a phone's chat, so it went. The hub's approval card says each answer once: its two
  options carried a second line that repeated the label. The project chat's own notices, dividers and button are as
  they were.
- **What a probe of the live portal found (w8938).** Three small things, each with one answer; `e2e/masterLiveFindings.spec.ts`
  has the tests. (1) On a phone a toast lay over the message box. Up to 899 px, the width at which this view is one
  pane, toasts show at the top, under the page's bars (the tab bar, this view's Chat / Waiting switch, a page's header with
  its menu button, its tabs: `components/Toasts.tsx` measures where they end), and a tap goes through one, as a click
  does on a desktop. A confirmation goes 3 s after it appears; an error stays with a Dismiss button (w11644). A toast may lie over a page's first line for its few
  seconds, never over the message box or the bars. There a stack is one note, not cards laid over the chat: the toasts
  are joined (no gap, square corners where two meet, one hairline between them); the note is `--border-2` with a
  `--grey` edge, lighter than a card and than the person's own bubble (the first try's fill was 1 apart from the
  bubble's in each channel); and the stack has a dark rim and a short shadow (on the near-black page a shadow shows only
  over what is lighter than the page, and a longer one greyed the chat's line under the note as if it were switched
  off). An error keeps its red edge on all four sides. This holds on every page of the portal; a desktop keeps its
  toasts at the foot, each a card of its own. The older phone rule, which lifted them 80 px off the foot, cleared a
  one-line box and no taller one, and is gone. (2) The tab bar cut "Wingman" to "W" with no sign of more:
  multi-project.md, "The tab bar", has the strip's arrows and the pinned gear. (3) In "Which project is this for?" the
  person's message was the reason's grey and smaller than it. The panel is three lines: the question (`.master-ask-q`),
  the message as a quote in the text's colour at the question's size with a rule on its left (`master-ask-quote`), then
  the router's reason, small and dim, with no parentheses (`.master-ask-why`; it carries no test id, since
  `master-ask-<id>` are the buttons). Cancel stands at the trailing end of whichever row of buttons it lands on
  (`.master-ask-cancel`): it stood beside the last project in one panel and alone at a row's start in the next. (The
  probe's fourth point, the first load's wait, is w8980's: the cap on the first read.)
- **A notice leads to its answer (w8979, ben).** A notice that stands for something waiting on the person is matched
  to that project's card (`noticeLink`, shared/masterChat.ts): a needs-you notice to the wait or ask card of its
  request (any such card for a digest), a permission notice to the permission card of the same worker session made no
  later than 15 s after the notice and after that worker's previous permission notice (so an old notice never takes a
  newer prompt's card), a delegation notice to its delegation card. While the card is there the row offers its answer
  under it: a question's **Answer** (`master-line-<pid>-<seq>-answer-go`) brings the card into view, focuses it and washes it
  amber for 2 s (`.master-card-marked`; a phone switches to the Waiting pane first); a permission's **Allow** and
  **Deny** (`…-answer-allow`, `…-answer-deny`) post to that project's own `<base>/api/sessions/<sid>/permission`, so the
  project checks the person's cookie as for every other act there (w8913). Once the card is gone the row says "No
  longer waiting on you" (`…-done`) and offers nothing; a project not read yet draws neither. Every card carries
  `data-card="<pid>:<key>"`. An opened question's "What it is", "After the answer", "Pull requests", "Look at" and "The
  end of its last report" stand as small labels over their text (`labelParts`, shared/notices.ts).
- **Approve a delegation, and say how a permission was answered (w9012, ben).** A delegation notice whose card waits
  offers **Approve** (`…-answer-approve`) beside **Answer**: it posts to that project's own
  `<base>/api/delegations/<id>/approve` (master.ts `approveDelegation`), so that project checks the person's own cookie
  and records them as the approver, as the Approve on the standing agent's page does; rejecting with a reason stays on
  the card. Once answered the row says how: "Allowed", "Denied", "Approved", "Rejected", with "by <name>" when someone
  else answered, or "Approved automatically" (`…-done`, `data-answer="allow|deny|approve|reject"`). Each project's
  `/api/for-me` sends `answered`, the worker permission prompts answered lately that were the person's to see (their own
  workers', or answered by them), kept in the server's memory only (`PermissionAnswers`, server/forMePoll.ts: the last 200,
  for 3 days), and `decided`, the delegations decided in the last 3 days, from the delegations themselves
  (`decidedDelegations`); `noticeLink` matches one to a notice the way it matches a card. A permission answered before a
  restart, or anything older, says "No longer waiting on you". **Answer**
  has no chevron: beside an opened notice's fold mark, two alike chevrons said "open here" and "go there" the same way.
  The portal owners' All projects chat (OrchestratorView since w9008) offers the same since w9956 (§14).
- **Nothing in it (w8938).** The words are in shared/masterChat.ts, so `node --test` reads them. The chat with no line
  is the project chat's own first screen (`.orch-empty`): a heading, one line on how a message finds its project, and
  `masterStarters`, three first messages. A starter's chip keeps the short words and its message names every project
  that answers ("What's running in Final Factory and Wingman, and what needs me?"): a name is what the router sends on
  for sure (§3), so a first click never opens "Which project is this for?", and each project answers in the one chat.
  When no project answers, `noneAnswers` says so in place of the invitation; the box stays (a draft is never taken
  from under the person, and a deploy makes this state for some seconds), `masterPlaceholder` makes it read "No project
  is answering yet", and a send comes back to it with the reason. A login with no project reads "No project yet" and
  gets no box; who may add a project gets `master-add-project`, which opens the bar's form in the page itself, where
  it was pressed (`master-add-form`; `setAddingProject` in web/src/master.ts keeps it and the bar's + from both being
  open). With one project the box names it and the To pill, with nothing to pick, is not shown. The Waiting list with
  no card is `waitingNone`: "Nothing waits on you" is said only of projects whose read answered (reading, clear,
  partial, unread, empty): the green check when all did, a plain check when some did, amber when none did, and a folder
  with no tick for a login that holds no project (nothing was checked, so nothing is all clear). The To pill
  (`master-to`) shows the chosen name in `master-to-value` and is as wide as it; its select lies over the pill unseen,
  so a tap anywhere on it opens the browser's own picker, and the pill no longer grows with its longest option. The count of cards stands on the title and on the phone's switch in the project's own amber badge (`wp-count`). `unreadNote` stands under the cards when another project could not be read. On a
  phone, where the chat's head is hidden, `master-down` names the project that does not answer, and the pane's own
  "Waiting on you" title is kept for a screen reader only, since the switch over it says the same.
  e2e/masterEmpty.spec.ts.
- e2e/master.spec.ts, with the login `juggler` (Final Factory and Wingman, with a token) in e2e/server.ts.

## 11. Portal-wide work from the All projects chat (w8931)

Ben (w8931): "also the main orchestrator should be able to use workers too for general thing that apply to the webapp at
large, like these chat updates". Portal-wide work is work on FF Factory itself: its repository (`Final-Factory/ff-factory`),
the web app, the hub, project cells, logins and machines.

**Where it lives: the hub's own ledger and dispatcher (the Final Factory project), with `repo: Final-Factory/ff-factory`.**
No new hub-level ledger. Why (sourced from the code, 2026-12-09):

- FF Factory's requests already live there. The hub is the Final Factory project (`HUB_PROJECT`, server/auth.ts), its
  dispatcher already places a request with a non-game `repo` on any computer with a free agent slot (`resolveNeeds`,
  shared/capacity.ts, w1098), and w8913, w8928, w8929 and this request were all filed and run that way.
- The updates already flow back. The master view relays the person's words to their own orchestrator in the project the
  router picks (§2, §5) and shows that orchestrator's replies from `/api/for-me` (§4). The hub's orchestrator relays its
  workers' reports in its chat as for any request, so they show in the All projects chat with no new part.
- A second ledger would need a second dispatcher, its own machines and sandboxes view and its own close rules, and would
  split FF Factory's history in two. Nothing it would buy is asked for.

What w8931 added (w8945 since moved the portal's work out of the hub's project into the portal's own ledger, with the
"FF Factory" entry and a portal chat for each portal owner, and the gate reads the portal grant: docs/multi-project.md §8.1 H3):

- **The router** marks the hub's project "portal-wide work goes here" for a caller who is an owner there (an admin is one),
  set by the route from the caller's grants, never from the body. A message that names FF Factory (`FF Factory`,
  `ff-factory`, `@ff-factory`) goes there without the model; otherwise the model's prompt says that work on the portal
  itself goes to the marked project. A member's hub is not marked, so the name decides nothing for them.
- **The gate**, in `request_work` itself (server/orchestrators.ts `fileNow`, shared/portalWork.ts `portalWorkProblem`),
  so it holds whichever page or chat the words came from: a request whose `repo` is FF Factory's, or that gives no repo
  or one that is no repository of ours ("n/a", a made-up one) and names FF Factory anywhere in its title, brief or
  constraints (any dash or spacing: `ff.factory`, `FF‑Factory`), is refused unless the person is an owner of the hub's
  project or the admin, and is refused in every project cell (portal-wide work is the hub's). A request that names the
  game's or another repository is judged by that repository.
- The same gate holds for a delegation an orchestrator files for another (`fileDelegation`).
- **Standing agents**: `POST /api/standing` and its edit route took an `owner` from the body, so a member could set up a
  scheduled agent run as an owner (and pass the gate under the owner's role). Now only an owner may name someone else as
  a standing agent's owner, and only its owner or an owner may edit one (server/index.ts `standingOwnerCheck`).
- **The orchestrator's brief** says so in one line: an owner's orchestrator files portal-wide work at the hub with that repo, also
  from the All projects chat, and relays its workers' updates; a member's says it cannot; a cell's points at the hub.
- **portal_action (w8928)**: the master view's messages reach the person's own orchestrator, which already has it
  (server/toolManifest.ts, kind personal), and it runs the page's routes as that person, under their own role. It gives
  a member nothing an owner's routes would; see the limits below.

**Limits, from a fresh adversarial review before merge (2026-12-09).** The gate stops a member *filing* portal-wide work
through the ledger. It is not a wall around the ff-factory repository:

- A member can still start a raw agent session (`POST /api/sessions`, or portal_action on that page) and tell it anything,
  as before w8931. A worker's GitHub token is its machine's (unless `machines.githubFromVault`), so nothing ties a worker
  to the repo its request names. The real boundary is on GitHub (per-person tokens, or a guard rule refusing pushes,
  PRs and merges to ff-factory for a worker whose person is not a hub owner); handed up as a follow-up.
- Requests FF Factory files by itself are not the person's filing and are not gated: the `INVESTIGATE_AT` investigation
  (w1867), the turn-budget follow-ups, and FFBox dev requests from operators an owner configured (`fileDevRequest`).
  Moving a request between projects (server/routeRequests.ts) and a member joining an owner's request keep their
  existing checks.
- An owner's orchestrator acts on relayed words in its chat, a member's among them, as for all work there: it files for
  the person who asked (`for_user`), and a member's ask is refused at the gate.
- Members of Final Factory can read its ledger, FF Factory requests included, as before.

## 12. Questions about the portal answered in the All projects chat (w8936)

Ben: "when i ask questions about general access, you can answer it... or talk to the projects you think you need to to
figure out the answer". Before this change, a question like "can lothsahn log in to Wingman?" had two problems. The router
sent it to Wingman because the message names Wingman. At the hub, the orchestrator had no single read of who opens what,
so it asked a worker.

- **Routing** (`shared/masterRoute.ts`, `asksAboutAccess`): for a person whose hub project is marked `portal` (an owner of
  Final Factory, or the admin), a *question* that uses access words goes to the hub. That holds even when it names another
  project. Access words: log in, access, grant, permission, login, account, user, people, member, owner, admin, see, open,
  holds, machines. Work that only mentions a login ("fix the login page in Wingman") still goes where it names. The model
  router's prompt carries the same rule.
- **One read: `GET /api/access[?login=<name>]`** (`shared/portalAccess.ts`): who may open which live project, and their role
  there. The orchestrator reads it with `portal_action` (a GET needs no words). It is scoped as w8913 isolates people:
  - The admin sees every login and project.
  - Anyone else sees only the projects they hold, and only the logins that hold one of those.
  - A login outside that view answers `unknown`, worded the same whether it exists elsewhere or not.
  - A cell answers 404: logins live at the hub.
- **`ask_project`** (personal orchestrators at the hub; `server/projectAsk.ts`, `shared/projectAsk.ts`): for a project's own
  facts (its open requests, what its workers found), the hub sends the question to the same person's own orchestrator in
  that cell (`POST /internal/ask`, signed as the hub). The question reaches it as a harness line,
  `[project question <id>]`, never the person's words. That line asks for an answer only: it files no work, messages no
  worker and changes nothing. The hub then reads the reply every 10 s through `/internal/ask-answer` until that turn ends
  (at most 15 minutes), and sends it back to the asker as a `[project answer <id>]` line, fenced as data.
  - It refuses a project the person does not hold, with the same words as one that does not exist.
  - It allows at most 4 questions in flight per asker.
  - The wait lives in the portal process: a restart drops it.
  - A question the cell could not take is kept and tried again, as a routed message is (w11553, below).
- **Brief**: one line in the personal brief tells the orchestrator to answer these questions itself and never to file work
  or message a worker for them. The owner's brief cap moved to its measured 30,325 characters.

- **Portal setup goes to the hub too** (`aboutPortalSetup`). Ben's voice message about using his Google Ultra subscription
  instead of the Antigravity API got a "Which project is this for?" panel. Its reason said "portal-wide", but it offered
  only project buttons, with Final Factory highlighted, and it cut the text off. Since that report, a message about setting
  up the portal is the hub's with no panel, asked or told, whenever it names no other project. That covers accounts,
  subscriptions, the vault, tokens and API keys, sign-ins, settings, billing, the model providers (Claude, Codex, Gemini,
  Antigravity, OpenAI), machines and people. Bare "model", "plan" or "agent" are left out on purpose: those words come up in
  project work too. When the model router's one pick is the portal's own project, it counts as sure.
- **The panel** (`web/src/components/MasterView.tsx`). When the router still asks, a person who holds the portal project
  gets an **FF Factory (the portal)** choice first. It is marked recommended whenever the router leans to the portal (its
  pick, or "portal" in its reason; `portalLean`). No project button is highlighted as the default, and Final Factory is just
  one of them. The reason and the quoted message wrap in full, scrolling past 9 lines, with no ellipsis.
- **A routing check: `GET /api/master/route?text=<message>`** answers where the All projects chat would send that message
  for the caller by its rules alone (`{quick: RouteAnswer | null}`; `null` means the model decides). It sends nothing and
  calls no model, so an orchestrator checks the live routing as its person with `portal_action` GET.

Logs: `w8936: ask_project <id>: ...` at the hub and `w8936: question <id> from ...` in the cell.

## 13. The All projects Dispatcher and Workers (w8997)

Ben (w8997): "ok also to clarify i want the "all projects" to have a dispatcher and workers view too, its jsut the master
one". All projects has three views, switched by one row at its top (desktop and phone): **Chat** (the chat and Waiting
list of §1 to §12), **Dispatcher** and **Workers**. Dispatcher and Workers list the portal's ledger only (FF Factory's own
work, `ledger: 'portal'`, w8945); the Final Factory tab's Dispatcher and Workers list that project's ledger only.

- **The same components, no copy.** They are the hub page's own Dispatcher (DispatcherPanel) and worker board
  (WorkerBoard) on routes of their own, `#/portal/dispatcher[/<tab or wN>]` and `#/portal/workers`
  (shared/ledgerScope.ts), on the hub's page. The hub's `/api/state` already holds both ledgers' requests and every
  worker, so scoping is a filter in the page, not a new endpoint, and the kept-page behaviour of w8989 holds unchanged.
  The tab bar lights All projects, not Final Factory, on these routes; the Final Factory tab goes back to its own last
  route.
- **Scoping.** A request is in the portal's ledger when `ledger === 'portal'` (`inLedger`, `scopeWork`). A worker card is
  the portal's when its current request is a portal-ledger request; every other card (no request now, a request the
  page does not hold) is the project's (`scopeCards`). Every request and card is in exactly one of the two.
- **Links.** A link to a request in the other ledger (`#/dispatcher/wN` for a portal request, or the other way round)
  opens it where it lives, so ids from the chat or another page never show an empty page.
- **The Dispatcher's tabs** in All projects: Requests and Conversation (the one hub dispatcher's log; both ledgers have
  the same dispatcher). Waiting, Intake, Reports and Spend stay on the project tabs.
- **Who sees them:** a login that holds the portal (w8944's grant, `tabsPortal`) on the hub's page. Others see All
  projects as before, and `#/portal/...` is a missing page for them. A login without the portal still sees the hub's
  Dispatcher unscoped, as before.
- Tests: `server/ledgerScope.test.ts` (routes, scoping both ways), `e2e/allProjectsViews.spec.ts` (desktop and phone).

## 14. Unified master orchestrator (w9008)

Ben (w9008): every message sent in the master ("All projects") chat should go directly into the master orchestrator chat
itself—no pre-send auto-routing bypass—the master chat feed should not mix in messages from other projects' chats, and
the master view should reuse the standard orchestrator layout (Sidebar with Computers/Overview/Dispatcher, OrchestratorView,
and WaitingPanel) instead of a separate top-bar `Chat | Dispatcher | Workers | Computers` layout (`AllProjectsViews`).

- **Standard orchestrator Shell for portal owners.** For any login holding the portal grant (`tabsPortal`), clicking
  **All projects** opens the hub's standard `Shell` (`#/` on a portal-only hub, `#/portal` on a legacy hub), rendering the
  same `Sidebar` (Orchestrator, Dispatcher, Overview, Computers, AttentionList, Standing agents), `OrchestratorView`
  connected directly to `app.portalOrchestratorId`, and `WaitingPanel` (`>=1280px` side panel, or `#/portal/waiting` /
  `#/waiting` on narrow/phone). `AllProjectsViews`, `PortalWorkersBoard`, and `PortalComputersBoard` are removed;
  `OverviewBoard` and `DispatcherPanel` handle both `'portal'` and `'project'` scopes. Non-portal multi-project members
  (who have no portal orchestrator on the hub) keep `MasterView`.
- **Other people's rows: one per person (w9026).** A portal owner has two personal orchestrators (project and
  `portal: true`). `chatOwner` (`web/src/chatRows.ts`) names only the project one, and the Sidebar's other-people rows
  come from `otherChats`: deduplicated by `userId`, and never the viewer's own sessions, so in All projects the viewer's
  project orchestrator does not show as a second row (`server/sidebarChats.test.ts`).
- **Isolated master chat feed.** `OrchestratorView` displays only the master orchestrator's own transcript; messages from
  other projects' chats are never merged into it.
- **Orchestrator-driven routing (`route_to_project`, `shared/projectRoute.ts`, `server/projectRoute.ts`).** Every message
  sent in All projects lands directly in the master orchestrator with zero pre-send `POST /api/master/route` calls. The
  master orchestrator decides whether to handle portal-wide work itself (`request_work`) and/or route one or more parts of
  a message to target projects via `route_to_project` (`POST /internal/route` + `POST /internal/route-reply` on cells, or
  in-process delivery for a built-in hub project on legacy hubs), enforcing per-person grants (`projects.tabsFor`) and
  relaying each target project orchestrator's initial reply back as `[routed reply <id>]`.
  - **One reply arrives once (w11599).** A project's orchestrator often answers several routed messages in one turn, and the
    hub used to hand that turn back for each of them. It now reads all of a chat's open ids for one project together and
    sends one line per turn, under the newest id, naming the others ("It also answers ..."). What was handed back is kept in
    `project-routes.json`, so a copy found later or after a restart is skipped. Any different text still arrives.
  - A follow-up that is empty or only a dash is not sent. A thread closes 30 minutes after its first reply, or after 5
    follow-ups sent under its own id; one it is only named in does not count.
  - **A late reply still arrives (w11599).** After 15 minutes without a first reply the chat is told "no reply yet", once.
    The hub goes on looking once a minute for 12 hours (`ROUTE_LATE_MS`), across restarts, and the message no longer counts
    toward the 6 in flight. At the limit it stops without another line.
  - A closed thread is looked at every 5 minutes for 12 hours, the newest 20 per chat and project. It gets only a reply
    whose own text names it and that answers no open thread, up to 20 follow-ups in all.
  - The cell reads its orchestrator's last 600 transcript lines. When a long turn pushed the routed message out of them, it
    looks through the last 5,000 once a turn has ended (`routeReplyRead`).
- **A project with a cell is reached at its cell only (w11553, `server/keptSends.ts`).** The hub serves a project itself
  only when its own record says `builtIn` (a legacy hub's Final Factory). The project's id decides nothing: after Final
  Factory moved to a cell, a fallback on its id kept sending its messages to the hub's old chat.
  - When the cell is down, times out or refuses, the sender is told "NOT delivered", why, and that the message is kept.
    The hub tries it again every 30 s for 24 h (at most 20 per sender), across restarts, and a `[routed reply <id>]` or
    `[project answer <id>]` line follows, or one saying it was never delivered.
  - Before each retry the hub checks the person still holds the project, and asks the cell whether it has that id already.
    A retry carries the message's first send time, so words older than the 10-minute proof arrive as unverified.
  - Kept in `project-routes-kept.json` and `project-asks-kept.json`; the master's replies to a cell
    (`master-replies-kept.json`) are kept for 16 minutes, which is how long the cell waits for one.
  - On a portal-only hub a project chat from before the move stays readable. Its page shows a notice with a link to the
    project, and its orchestrator is told the same (`shared/movedChat.ts`).
  - Tests: `server/w11553CellRouting.test.ts`, `e2e/movedChat.spec.ts`.
- **Project-to-master direct messaging (`message_master`, `shared/masterMessage.ts`, `server/masterMessage.ts`, w10694).**
  A person's project-cell orchestrator (or built-in hub project orchestrator) can message that same person's All projects
  (master) orchestrator directly instead of asking the user to copy-paste into the All projects chat. Following the
  hub-initiated cell channel ([multi-project.md §4.5](multi-project.md#45-the-hub-cell-channel)), cells queue outbound
  messages in `MasterOutbox` (`POST /internal/master-outbox`, polled by the hub every 5 s); `MasterInbox` at the hub
  independently validates per-person project and portal grants, deduplication, in-flight caps (4), and hourly/harness
  loop guards (3 harness turns without a human message; 12/hr), delivers the message as a system line tagged
  `[from <project> orchestrator <id>]` (never `from: 'human'`, so all `personTurn` approval gates stay intact), polls for
  the master orchestrator's turn to finish, and posts the outcome back via `POST /internal/master-reply` as
  `[master reply <id>]`. Tests: `server/masterMessage.test.ts`.
- Tests: `server/projectRoute.test.ts`, `server/ledgerScope.test.ts`, `e2e/unifiedMasterChat.spec.ts`,
  `e2e/allProjectsViews.spec.ts`, `e2e/portalViewsProbe.spec.ts`.
- **Its notices lead to their answers too (w9956, ben).** The portal orchestrator's transcript (Transcript.tsx
  `NoticeRow`) offers what MasterView's notices do (§10, w8979, w9012), from the same pieces in
  web/src/components/NoticeAnswer.tsx: `noticeLink` matches each notice to a card of the page's own Waiting on you list
  (`cardsOf(useOnYou().list.items)`) or to `answered`/`decided` of `GET /api/for-me?ledger=portal` (read again when a
  permission or delegation leaves the list), a permission's notice knowing the same worker's notice before it. A
  permission gets Allow and Deny (`notice-<seq>-answer-allow`, `-deny`; `POST /api/sessions/<id>/permission`), a
  delegation Approve (`-approve`; `POST /api/delegations/<id>/approve`) beside Answer (`-go`), and an answered one
  `notice-<seq>-done` with `data-answer`, in the same words (`doneWords`). Only OrchestratorView with `session.portal`
  sets the `NoticeSourceProvider`; elsewhere a notice offers nothing, as before. Answer opens Waiting on you at its card
  (`openOnYou`); the panel scrolls it into view (to the top on the phone's page) and rings it for 1.5 s (`.flash` on the
  card), on every press (`waitOpenN`), so a press for a card already open still shows where it is (a critic).
  e2e/portalNoticeActions.spec.ts.

## 15. Reply to a person, links in a line, and the project chat's question (w9011)

Ben (w9011): the All projects chat (`MasterView`, the chat of a member with no portal grant, §14) should offer Reply on
another person's message, link the request ids and pull requests its lines name as the project chat does, and the
project chat's own question notice should read as All projects words it.

- **Reply on a person's message.** A relayed person-message notice (`[person message] …`) shows a **Reply** button under
  its quote (`master-line-<pid>-<seq>-reply`, named "Reply to <who> in <project>"). It is a button under the notice, not a
  hover action, because a tap on the notice's summary opens and shuts it, and a phone has no hover. Reply starts the same
  reply as a project line's (`startReply`): the box shows "Replying to <who>" and the To pill is set to that project and
  locked while the reply stands. The person's own words stay plain text, as in the project chat.
- **Links in a line.** Each line is drawn inside its own project's link scope (`IdLinkScopeContext`,
  web/src/components/IdLink.tsx): a `wNNN` opens that project's Dispatcher at the request (`<base>/#/dispatcher/<id>`,
  without a page load when the person stays in the portal, as `RequestLink` did), and a pull request named with its repo
  ("Final-Factory/ff-factory#2117") opens on GitHub in a new tab. A bare "#2117" stays text in All projects: the page
  does not hold each project's ledger, so it cannot tell which repo's PR it is. In the project chat it links when that
  project's ledger knows exactly one PR of that number (`resolveIdToken`, shared/idLinks.ts). Machine names and session
  ids are not linked in All projects, since their pages belong to the project.
- **The project chat's question.** A needs-you notice in the project chat (`NoticeRow`, web/src/components/Transcript.tsx)
  opens to `labelParts(needsYouForPerson(body))`, the same words All projects shows (§10, w8979): the person's parts under
  small labels, without the lines written for the orchestrator (how to ask it, the card's buttons, what not to do).
- Tests: `server/idLinks.test.ts`, and in `e2e/master.spec.ts` "another person's message takes a Reply, and ids in a
  line link into its own project" and "the project chat's question notice opens to the person's part of it only, as in
  All projects" (desktop-chromium and mobile-safari).
