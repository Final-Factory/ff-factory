# Connecting the first computer to a second portal

For whoever connects LothDesktop to Final Factory's own portal (w11545, w11552). lothsahn's decision of 2026-12-26: safety
first; no computer is connected until the safety fix is live and the hand-over is tested. The connect call is an owner's to
approve, in their own words, on the day.

## Before: all of these, or do not connect

1. `OPEN` in `server/twoPortals.test.ts` is empty on `main`, and the CI job "Two portals on one computer" is green on
   ubuntu, macos and windows for that commit.
2. That commit, or a later one, runs in **both** portals and in LothDesktop's daemon. Read the running version of each; a merge
   is not a deploy. The hub refuses `full` for a computer whose daemon does not say it can share its folders: never work
   around that refusal.
3. Read and write down, from the main portal, for LothDesktop:
   - **online**, and which workers are running or waiting on it. If it is offline, stop, whatever the portal answers: nobody
     could watch the connection being made;
   - the agent limit (20 when this was written), the FFU slot count, the editor limit, the CI runner counts;
   - any hold, drain or pause, and who set it. LothLaptop's stay as they are and it is not part of this;
   - which CI jobs run there, and the FFU slots and sandboxes in use, with their holders;
   - free disk space. Under 60 GB (a guess, well above the 40 GB low-space line), make room first:
     low space is when clean-up removes most.
4. List the folders on LothDesktop in the worker install folder: `tmp/ffa-*`, `sandboxes/*`, `sandboxes/agent-work/*`,
   `ffu-sandboxes/slot*`, with each clone's `git status --short | wc -l`. Keep the list: it is what the checks below compare with.
5. The main daemon's worker fence is on: its log on that computer says so after its last start (Windows `Low is on
   for sandbox agents`, macOS `seatbelt is on`, Linux `landlock is on`) and has no `worker fence: FAILED`. The project's workers start inside
   that fence (w11579), so without it none starts there.
6. No other computer is being connected, and no deploy or daemon update is due in the next hour.

## The calls

Connect, on the main portal, as the admin (or an owner, where owner-machines is on):

    PUT /api/admin/projects/final-factory/machines/lothdesktop
    {"profile":"full","cap":20,"reserve":10}

The game sandboxes change hands only once no worker or open request of the main portal keeps one and no timed run plays there. Until
then the connection waits, says what it waits for, and the main portal starts nobody new in the free ones; light folders and FFU
slots go on as before. That can take hours: do not end a worker to make it faster.

The cap is within the computer's own agent limit and cannot raise it. The reserve is a suggestion (half).

The way back:

    DELETE /api/admin/projects/final-factory/machines/lothdesktop

It takes two steps. The second portal starts no new worker there and makes, deletes or renames no sandbox. The connection goes
once its workers there have ended their turns and nothing of its sandboxes is under way. An idle worker's background job gets up
to an hour to end by itself. If the second portal is out of reach, its daemon waits up to 15 minutes to deliver what it still has
to say. It must neither cut a turn off nor stay for ever. The cases "a disconnect waits for the second portal's worker's turn to
end" and "a disconnect finishes once the second portal's workers' turns are over" test the two; both must hold on the running version.

**While it waits, the page names the workers it waits for** (w11573; Portal settings, Projects: "waits for worker 1a2b3c4d in alpha").
End such a worker from its own portal. When that portal is gone for good and the worker hangs, an admin presses **End them now** beside
it (the same call with `?force=1`). The project's daemon stops, each of its workers there is ended once it is known to be that worker
and not another program with a reused number, and the rest of the disconnect goes on. No file is deleted: what they had not saved stays
in their folders. One that cannot be told apart is left running and the disconnect says so and tries again; restart the computer then.
Only an online computer whose daemon has this offers it.

**What the project leaves.** Its light folders stay, and the main portal lists them as "Left by final-factory". An admin frees one with
**Delete the folder** on its page. The computer refuses while anything runs in it or it holds work saved nowhere else, and nothing
overrides that: connect the project again to reach that work. Its FFU build slots are free again once unused for 2 hours; unpushed work in them is saved first.

## The first 10 minutes

Look at once, then at about 2, 5 and 10 minutes:

| Look at | It must be |
|---|---|
| LothDesktop in both portals | online in both; the main portal's daemon was not restarted |
| The main portal's workers there | the same ones, still running; CI jobs too |
| The connection | connected, or waiting for the game sandboxes the main portal's workers still hold. Waiting is right. A stalled request holds none once its worker is gone, with no check-in due, and a look finds no program and nothing unsaved there; else the wait names what was found |
| The game sandboxes, once connected | all of them listed in the second portal with their branches, none in the main one |
| Limits, runner counts, holds, pause | as written down. The FFU slot count above all: a project's daemon could set it back to 4 |
| FFU slots and sandboxes in each portal | the ones the other portal's workers hold show as in use |
| Agents running, both portals together | at most the agent limit |
| The folders | every one on the list still there, the counts of unsaved files no lower |
| Each CI runner's `_work/.ff-compile-cache.env` | there, and still there five minutes later: only the main daemon writes it |
| `shared-root-facts.json` in both daemons' folders | written within the last 90 seconds, each with a `unity` part (w11584): so each daemon counts the other's Unity starts |
| `<root>/daemon/bench.queue/priorities.json` | the sessions of both portals' workers, and it stays so |
| Both daemons' logs | no removed folder whose worker is the other portal's or unknown; no program ended that is the other's |

Only the main portal's daemon cleans the disk. A clean-up asked of the second portal's is refused, which is right.

The test does not cover the slots' own build caches (`cache/slots`), the size limit of the shared cargo folder, or real CI runners
(it uses a stand-in job). Look at those by hand: list `cache/slots` before, and compare after the first clean-up pass.

**No real work yet.** First, both of these (w11579):

1. **Its daemon says its fence is on.** In `<root>/../ff-final-factory/daemon/logs/daemon.log`, after its last start: `the main
   daemon's fence is on; this project's workers start inside it`, on Windows also `Low is on for this project's sandbox agents`, and
   no `worker fence: FAILED` after it. While the main daemon is still setting its fence up (over half an hour on LothDesktop once), it waits.
   `worker fence: FAILED` names the reason: its workers are refused, which is safe. Disconnect, and bring the reason back. Never
   turn a fence off to get past it, and never set `projectsWithoutWorkerFence`.
2. **One harmless trial worker starts.** From Final Factory's portal, in a new light folder, a worker asked only to write a file in its
   folder, to print `UV_CACHE_DIR`, and to try to make a file in `<root>/players` and in `<root>/repo`. The first must work, the cache must
   be its own (`cache/slots/agentN/uv`), and the last two must be refused. Delete a file that was made, and disconnect.

Let it finish, and look again after 30 minutes
(the age at which a finished worker's folder may go) and after the next clean-up pass. Leave it at one computer for a day.

## Stop at once if

- a folder on the list is gone or lost files, or a log says it removed, packed or took one of a worker it does not know;
- a worker of either portal stops without its own portal stopping it;
- a limit, runner count, hold or pause differs from what was written down;
- more agents or editors run than the limits allow;
- free space falls under 40 GB;
- the main portal says that a project's list of game sandboxes is lost. The folders are still there: list them before anything else.

Never put a daemon from before the hand-over (pull request #2827) on a connected computer: disconnect first. It would take the
sandboxes for its own while the second portal's workers are in them. An update over the link and `worker.ts update` refuse such code
while a project is connected (w11573, `machine/handoverCode.ts`). A daemon put there by hand is not checked, so the rule stands.

Then: pause LothDesktop from its tray (both portals' new starts wait; running workers go on), send the `DELETE` above, touch no folder,
start no clean-up by hand, and report what was seen with the log lines and times. Do not connect again, or any other computer, until
the cause has a case in `server/twoPortals.test.ts`.

## The next computers

One at a time, each with its own list and its own 10 minutes: m3, biscuit, m5, beast. LothLaptop is last and only when
lothsahn ends its holds. The caps and reserves are in w11545.

## The rare cases (w11573)

Ten cases left out of pull request #2827. Each was first shown by a test, then fixed. "Rig" is `server/twoPortals.test.ts`; the rest are
unit tests with "case N" in their name, most in `machine/handoverEdges.test.ts`.

| # | Case | Now | Test |
|---|---|---|---|
| 1 | Windows: a second copy of the main daemon stayed while a project was connected | the older copy ends itself; one of its own project daemons is never taken for the newer copy | `handoverEdges` |
| 2 | FFU slots the project's workers held stayed held after a disconnect | each is free once unused for 2 hours, its unpushed work saved first | `handoverEdges` |
| 3 | The project's light folders were kept for good, unseen | listed as "Left by ..." and freed by a person, never with unsaved work in them | `sharedRoot`, rig "light folders" |
| 4 | Facts dated in the future counted as fresh | one more than 5 s ahead of the clock counts as old, so nothing is cleaned by it | `handoverEdges` |
| 5 | A damaged `sandboxes.json` was copied back as it was | unreadable entries are left out, the sandboxes they were come from its older versions, and the log says so | `handoverEdges` |
| 6 | A reused process number held up a disconnect | the start time is compared too; when it cannot be read, the program counts as running | `handoverEdges` |
| 7 | A worker whose turn never ends held it up, unnamed | the page names it | `handoverEdges`, rig "connect, disconnect, reconnect" |
| 8 | Going back to a daemon from before #2827 | refused while a project is connected | `handoverCode`, `machineLink` |
| 9 | The project's portal is gone and a worker hangs | an admin ends it with "End them now" | `handoverEdges`, rig "a disconnect by force" |
| 10 | Both copies of the project list unreadable, and only the log said so | the main portal is told, hourly until it is readable again | `handoverEdges` |
