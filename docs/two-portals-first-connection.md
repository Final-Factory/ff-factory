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
5. No other computer is being connected, and no deploy or daemon update is due in the next hour.

## The calls

Connect, on the main portal, as the admin (or an owner, where owner-machines is on):

    PUT /api/admin/projects/final-factory/machines/lothdesktop
    {"profile":"full","cap":20,"reserve":10}

The cap is within the computer's own agent limit and cannot raise it. The reserve is a suggestion (half).

The way back:

    DELETE /api/admin/projects/final-factory/machines/lothdesktop

It takes two steps: the second portal starts no new worker there, and the connection goes once its workers there have ended their
turns. It must neither cut them off nor stay for ever. The cases "a disconnect waits for the second portal's worker's turn to
end" and "a disconnect finishes once the second portal's workers' turns are over" test the two; both must hold on the running version.

## The first 10 minutes

Look at once, then at about 2, 5 and 10 minutes:

| Look at | It must be |
|---|---|
| LothDesktop in both portals | online in both; the main portal's daemon was not restarted |
| The main portal's workers there | the same ones, still running; CI jobs too |
| The connection | connected, or waiting for the game sandboxes the main portal's workers still hold. Waiting is right |
| Limits, runner counts, holds, pause | as written down. The FFU slot count above all: a project's daemon could set it back to 4 |
| FFU slots and sandboxes in each portal | the ones the other portal's workers hold show as in use |
| Agents running, both portals together | at most the agent limit |
| The folders | every one on the list still there, the counts of unsaved files no lower |
| Both daemons' logs | no removed folder whose worker is the other portal's or unknown; no program ended that is the other's |

Only the main portal's daemon cleans the disk. A clean-up asked of the second portal's is refused, which is right.

The test does not cover the slots' own build caches (`cache/slots`), the size limit of the shared cargo folder, or real CI runners
(it uses a stand-in job). Look at those by hand: list `cache/slots` before, and compare after the first clean-up pass.

Only then start one small worker from Final Factory's portal in a light folder, let it finish, and look again after 30 minutes
(the age at which a finished worker's folder may go) and after the next clean-up pass. Leave it at one computer for a day.

## Stop at once if

- a folder on the list is gone or lost files, or a log says it removed, packed or took one of a worker it does not know;
- a worker of either portal stops without its own portal stopping it;
- a limit, runner count, hold or pause differs from what was written down;
- more agents or editors run than the limits allow;
- free space falls under 40 GB.

Then: pause LothDesktop from its tray (both portals' new starts wait; running workers go on), send the `DELETE` above, touch no folder,
start no clean-up by hand, and report what was seen with the log lines and times. Do not connect again, or any other computer, until
the cause has a case in `server/twoPortals.test.ts`.

## The next computers

One at a time, each with its own list and its own 10 minutes: m3, biscuit, m5, beast. LothLaptop is last and only when
lothsahn ends its holds. The caps and reserves are in w11545.
