# Large files nothing uses: one rule, 30 days

w11647, lothsahn: "We should set a data retention policy of 30d for all large data (attachments, pictures, videos, etc) that are not
actively being used", and "Keep all transcript text, though". `server/retention.ts` (settings), `server/inUse.ts` (what is in use),
`server/largeFiles.ts` (the list, the batches, the exchange between two portals).

**It lists and deletes nothing until `retention.delete` is `true`.** Installing it switches off the older clean-up of pictures after 14
days and of attachments after 30: from then on only this rule removes them.

## Settings

`set_app_config`, in each portal for itself, from the next pass on; `null` is the default again.

| Key | Default | |
|---|---|---|
| `retention.days` | 30 | 1 to 3650: days without use |
| `retention.delete` | `false` | only a real `true` deletes. Set it to `false` and a batch stops before its next file. |
| `retention.deleteCopies` | `false` | the main portal's switch for files Final Factory's portal has too ("Files both portals have"). Only a real `true` deletes; `retention.delete` does not touch it, nor it that one. |
| `retention.deleteOnComputers` | `false` | the same switch for the two places on the computers (last section) |
| `retention.batchMB` | 250 | the most one hourly batch removes; a single larger file goes alone |
| `retention.batchFiles` | 200 | the most files in a batch |
| `hostGuard.cleanup.mediaDays` | none | this portal's own days for uploads, review, report media and voice recordings, in place of `retention.days`. 0 keeps every one. |
| `attachments.retentionDays` | none | the same for attachments. 3650 keeps every one. |

The two older settings have no default any more. A portal that has one written keeps it: a longer one (or 0) holds the file back, a shorter
one takes it earlier. The list counts what they hold separately, so it says what lifting them would free.

The batch: 250 MB an hour is 6 GB a day, more than a portal stores in a day, so the rule keeps up. A pass is seconds of work on a disk that
also serves the page, and an hour is time to read what went and stop the next one.

## What it covers

| Place | Where | Removed before w11647 |
|---|---|---|
| uploads | `data/uploads/<session>/` (chat pictures) | after 14 days (`mediaDays`) |
| review | `<review.root>/<topic>/` with its `.preview/` copies | pictures and videos after 14 days, other files never |
| report media | `data/reports/<rN>/media/` | never |
| attachments | `data/attachments/blobs/`, one stored file for every record with that content | after 30 days unused |
| voice recordings | `data/voice-debug/` (off by default) | never |

Only large files by their extension (`LARGE_EXT`): pictures, videos, sound, archives, PDFs, saves, dumps. A file someone attached goes by the attachments
row whatever its kind, so a `.txt` or `.md` attached to a message goes too; what the message says stays. A symlink is never followed. Not covered, on purpose: transcripts and every other record, packed game players (2 days, docs/attachments.md), uploads
left half done (a day), backups and snapshots, FFBox's player reports, git repositories (but see the next section).

Three older clean-ups still remove attachments while the switch is off, and with the keep-everything values, as before: packed game
players after 2 days, an upload left half done after a day, and a stored file no record names at once. If the
attachment index was lost, the files it no longer names are written to `data/attachments/unlisted.json` and stay until a person deletes
that file.

## In use

A file's days count from the latest of its own date, an attachment's last sending, and the end of every use of it. In use now:

- what an open, blocked or stalled request says or names, its sessions' pictures, its review folder, its reports' pictures. A status this
  code does not know counts as open;
- what a question card or a waiting line of any chat names;
- a request merged into another, until that one closes;
- a worker that is not finished: its pictures and everything its transcript names. Not finished is: running or waiting; on an open request,
  stopped or not; cut off in the middle of a turn (`cutOffSince`, also when its link dropped long ago); or stopped with no request in the
  ledger and nothing that says it is done. A stopped worker is finished when all its requests are closed, it said DONE, or it was stopped on purpose.
  Its requests are also those it was moved off (`movedOff`) and those the ledger has forgotten: it forgets closed ones only, and leaves
  their closing day on the worker (`requestsClosedAt`); for one forgotten before this rule the worker's title ("w12: ...") tells. A worker
  cut off in a turn stays in use until a later turn of it ends or it is stopped on purpose, whatever its requests say;
- what a timer, a check-in or a queued message names, and the sessions and requests in it;
- what a standing agent's settings, or an orchestrator's saved memory or inbox name;
- a player an open pair run needs.

A picture in a chat that never ends (an orchestrator, a standing agent, the ops worker) counts from its own date. Naming a review folder,
or one file in it, keeps the whole folder: a page there may show its neighbours. A file name alone ("shot.png") keeps every review file of
that name.

In a split portal each half also reads its own transcripts of the workers the other half says are in use (both know the workers from before
the split), and nothing goes until the other's word says it has done so. That takes a second hourly exchange after the first start. It holds again for an hour or two when a
worker both know begins again.

**The end of a use nothing dates** (a card answered, a timer fired) is the last pass that saw it: `data/large-files/in-use.json`. If that
file is lost, every file counts from that day. A card, timer or saved memory that ended before this rule was installed left no date, so what
only it named counts from the file's own date.

**Not known means kept.** A source that cannot be read keeps every file, and the log says which one. A file whose session or request no
portal knows counts from the day that was first seen.

**Several places, one file.** An attachment's stored file goes only when every record of it may. A file with another name on the same disk
(a hard link) frees nothing until its last name goes, and is counted so. The copies the main and the Final Factory portal both have are
separate files, not hard links (a second copy each): each portal judges its own, and each frees its own space
("Files both portals have" below).

**The two halves of a split portal.** Requests, chats and files moved on 2026-12-25, so a file in one may belong to a request in the other.
The main portal sends the other what it uses, and gets the same back, every hour (`POST /internal/large-files`, with the cell's secret). No
word for 26 hours, or 3 hours for a deletion: nothing goes.

**Dates after the move.** The split and the later copies gave each file in the Final Factory portal the day of the copy as its date (an
attachment's "last used" too), so by itself nothing there comes due before late January. The main portal's word therefore also names the
date of each of its files. Where it still has the same file (same place and path, same content; for an attachment every record of it), that
date counts instead. A file the main portal no longer has, one changed after the split and an attachment sent on, added again or copied more than once
since keep the later date. Uses count as for any
other file. The list says how much counts from which date. The main portal's own files kept their dates.

## Files both portals have

The main portal also lists which of its files it could remove early because Final Factory's portal has the same one (`copies` in its
`list.json`, and the log line "large files: copies the other portal keeps too"). **It deletes none of them until `retention.deleteCopies`
is `true` there.** Final Factory's portal never makes this list and its switch does nothing: only the main portal can delete this way.

A file is on it only when all of this holds:

- Final Factory's portal has a file in the same place with the same content. Both sides read the whole file and compare its SHA-256; name,
  size and an attachment's recorded hash do not count. For an attachment every record of it must match.
- That portal says it keeps its file, by its own rule and without looking at any copy elsewhere: it is in use there, or was within the
  last 30 days, with more than a day of those left. A file kept only because its use is not known, or one that comes due, does not count.
- The main portal does not use the file itself, now or in the last 30 days. A worker both portals know counts as Final Factory's alone only
  when it did nothing in the main portal since the split and no request there names it. What such a worker used before the split does
  not hold the file. What was in use in the main portal before it kept its own uses apart counts as its own, so the first weeks list too
  little rather than too much.
- One of the portals knows its owner, whatever its age, and it has one name on the disk.
- The other portal's word is less than 26 hours old, and both portals could read all their sources.

The line says how much could go, how much of that is in use in Final Factory's portal only, and how much stays for each reason.
What the main portal's own 30-day rule would take now is left out, so the two numbers add up. As in the list
of the 30-day rule, what the portal's own settings (`mediaDays`, `attachments.retentionDays`) hold is counted, not left out.

Report media and voice recordings are never on it: no old link of theirs leads to the other portal.

**Right before each deletion**, one file at a time:

1. The main portal judges the file again by the rule above, with its own uses, settings and switch as they are then.
2. It reads its own file in full, and asks Final Factory's portal (`POST /internal/large-files` with `copy`). That portal takes its own
   media lock, reads its file in full, judges it by its own rule, and answers with the SHA-256, the file's identity on the disk and whether it keeps it.
   It says no when it would remove its copy after fewer days without use than the main portal would (never, while `retention.delete` is off
   there or its own setting keeps every file), while it may delete chats (`dataGuard.deleteChats`), and while an undo of the split's
   copying waits. So switch `retention.delete` on in the main portal before Final Factory's, or no copy goes.
3. The contents must be the same and the two must be two files, not one reached twice. No answer, or any other answer, keeps the file.
4. Final Factory's portal has by then written down the date the main portal's copy gave the file (`data/large-files/kept-dates.json`), so its
   own 30 days go on from that date. Its rule never counts the main portal's copy as a reason to remove anything.
5. The main portal looks at its use, its file and the switch once more, and removes it.

These promises hold for the settings as they are then. A shorter `mediaDays`, `retentionDays` or `deleteChats` set later in Final Factory's
portal, or a chat a person removes there, takes the only copy.

It holds the media lock (on a full disk, where there is no room for one, it removes nothing) and shares the hour's cap (`batchMB`, `batchFiles`) with the 30-day rule, which goes first. `mediaDays: 0` or
`attachments.retentionDays: 3650` on the main portal hold these files too. Only the file goes: no text, no chat, no record of a request.

**Old links** to such a file open Final Factory's copy (`server/h4Forward.ts`); no "removed" words are left for it. A login without
access to Final Factory's project gets "not found" from the main portal, as for its other files. When Final Factory's portal removes its
copy after 30 days without use, the link shows that portal's "removed" words.

**The log.** `data/large-files/deleted.jsonl` has a line for each file with `copy`: where the other one is and its SHA-256, and an
attachment's `records`. `data/h4-duplicates/removed.jsonl` gets a line before (with the
`records` too) and one after: the split's undo commands read it, and the cap counts from it what a crash left out of the other.

**The way back**, while Final Factory's portal has its copy: an upload or review file is copied from the place named in `copy` to the same
place in the main portal's folder, and its SHA-256 compared. An attachment goes to `data/attachments/import/<name>/`: its file, named by
its SHA-256, beside a `records.json` of `{"records": [...]}` with the records of its log line. Make that folder under a name starting with
a dot and rename it once whole; the portal takes it in within a minute. Undoing the split brings these files back by itself.

To switch it on: read the list, lift `mediaDays` and `attachments.retentionDays` as below, open an old link of a file whose copy is gone
from the main portal already, then set `retention.deleteCopies` to `true` on the main portal and compare `deleted.jsonl` with the list after
the first hour. `false` stops it before the next file.

## What it writes

Every pass logs lines that start with `large files:` (`portal_logs` grep "large files:"): the total, then each place with ages, what is in
use, what is newer, what is not known, what this portal's own setting holds, what the other portal has too (also in total, with how much of it is in use here), and what comes due in each of
the next 4 weeks. The whole list is `data/large-files/list.json`.

- A list a quarter of an hour after the start, then daily. The first one is made again once the contents were compared with the other
  portal's (every file is read once, at 8 MB a second).
- A batch every hour while `retention.delete` is on. It removes only files on the saved list, oldest first, and judges each again right
  before: the switch, its use, its size and date. It holds the portal's media lock (`server/mediaLock.ts`), so it never works beside
  another deletion of these files.
- The hour's cap also counts what `deleted.jsonl` shows for the last 55 minutes, so a restart gives no second batch. A cap of 0 removes
  nothing. A setting that cannot be read turns deleting off.
- Each file removed is a line of `data/large-files/deleted.jsonl`: when, place, file, bytes, what the disk got back, its last use, the list.

**The text stays.** A removed picture shows as "[image removed: shot.png, 27 Jan 2027, unused for 30 days]" in the chat, the review page or
the report; a video and an attachment answer 410 with the same words. The words are on disk (`.media-removed.json` in the folder,
`attachments/removed.json`) before the file goes.

## Switching it on

One portal first: read its list, set `retention.delete` to `true`, lift `mediaDays` and `attachments.retentionDays` with `null`, compare
`deleted.jsonl` with the list after the first batches, then the other portal.

## Transcript text is kept

No default removes any, in any portal or on a computer:

| What removed text before | Now |
|---|---|
| the data guard: a removed session's chat 7 days after its last request closed; from 75% of the disk used, any chat past 7 days | only with `dataGuard.deleteChats` set to `true` (docs/spend.md) |
| deleting a session: an orchestrator's, the dispatcher's or an ops chat went at once | the text stays |
| a computer's agent host folder, at the session's end, or 6 hours after its host ended | stays until the portal has said its text is on its disk |
| lines sent on a link that then died | kept in the daemon until confirmed, and sent again |
| the daemon's queue for a portal it cannot reach, 20,000 messages | transcript lines are never dropped |
| Claude Code's own copy on a computer, 30 days (`cleanupPeriodDays`) | 3650 days |

Old text is compressed when the disk is over half full: written beside, read back and compared, then the plain file goes. Compressed text
opens and is searched like any other.

How a computer knows: every 20 seconds, and when a session ends, the daemon sends `mark` with the number of transcript lines it has sent,
and the portal answers `marked` once they are on its disk (`machine/delivery.ts`). The answer names, in `not`, each session whose text the
portal could not store: its disk refuses a line, it lost one, or it has no such session on that computer. That computer keeps those
sessions' folders. `daemon.delivered` in the host's folder says how far the portal has it, so a daemon that starts again sends the rest once
more. The portal knows a line it has by its number, time and kind; a different line under a number the portal used itself while the link was
down is kept under the next free number, with the computer's own number in `sentAs`.

Limits:
- A portal from before this answers no marks: a line then counts as delivered once sent.
- A new message to an ended session starts its folder afresh. Output not yet confirmed is moved to `unsent-text` beside the `hosts` folder
  first, and goes once the portal has it. When the portal never says so the file stays: nothing sends it again, a person can read it.
- While text is unconfirmed, a daemon that starts tells the portal again that the session ended.
- A last line cut short by a crash keeps its folder until the session's next message clears it (it is no whole line, so the portal cannot
  take it). Text the portal never takes stays for good, in its folder or in `unsent-text`.

## Unfinished git downloads (w11739)

A git download that was cut off leaves `tmp_pack_*`, `tmp_idx_*` or `tmp_rev_*` in the clone's pack folder. lothsahn, 2026-12-27: "Keep them for 7d
at a minimum from when they were made. Bake the retention policy into the harness". The minimum is `MIN_GIT_DAYS` in `server/gitRetention.ts`; no
setting makes it shorter.

| What deletes them by itself | Earliest |
|---|---|
| the daemon's look through the light folders' clones (`machine/gitLeftFiles.ts`, [docs/machines.md](machines.md), "Abandoned git") | 7 days after the file was made, and untouched for a day, and that look's other checks |
| git's own prune, in a gc that a git command of the portal's or a daemon's starts | 2 weeks after its last change (git's default). A git config (`gc.pruneExpire`) that says less than 7 days counts as 7 for these commands (`run()`, `server/proc.ts`) |

`FF_ABANDONED_GIT_DAYS` (daemon.json `env`) keeps them longer in the first row; less than 7, or no number, counts as 7. When a file was made is the
creation time the file system keeps (Windows, macOS, Linux). Where there is none, the last change of the file's record counts, which is never earlier
than its making; a time that cannot be right (1970) keeps the file. A file whose dates were set back, as a copy does, counts from when it came there.

Not held to it: a git that a person or a worker runs follows its own config, and a finished worker's folder still goes as a whole, clones in it
included, by its own rules (docs/machines.md), as does the delete check's own temporary fetch folder.

## Large files on the computers

Shorter rules cover most of them already (docs/disk-usage.md, docs/self-recovery.md): an agent's temp folder 2 hours, playtest sessions
14 days, builds 2 to 14 days, captures with their sandbox. Two places had no rule (w11680). On biscuit they held 2.7 GB on 2026-12-27.
`machine/computerFiles.ts` lists them on the computer; `server/computerFiles.ts` judges them by the same record of uses as above.

**It lists and deletes nothing until `retention.deleteOnComputers` is `true`**, a switch of its own: `retention.delete` does not touch the
computers. The days and the batch's caps are those of the table above; `attachments.retentionDays` is about the portal's own files only.

| Place | Goes after `retention.days` when | Always kept when |
|---|---|---|
| `Inbox/<id>-<name>` in a sandbox or light folder: a copy of an attachment | this portal has the attachment and its file, or removed it by this rule | an open request, an unfinished worker or anything else in "What is in use" names it; the portal has no record of it; it is not the portal's file (size, and SHA-256 before a removal) |
| `<worker root>/nightly-history/fixtures`: the nightly lab's saves | this portal has the same content (SHA-256), and no test script names it | a file in `scripts` or `.github` of origin's master, main, develop, release*, pre*, hotfix* or urgent* names it; the computer's clone did not fetch master in the last 2 days, or git fails |

The days count from the later of the file's last change, its arrival on the computer and the end of its last use.

- A list 20 minutes after the start, then daily, and again once a computer it missed is online: `data/large-files/computers.json` and
  `computer files:` lines in the log. Each kept group has its reason. A computer that is offline or has an older daemon is named there.
- A batch every hour while the switch is on: it asks the computer again, judges the uses again, and names one file at a time. The daemon
  makes the path itself and checks once more: inside the worker install folder, no link, not the main clone, not drive C:, the same size
  and date as listed, the same content (SHA-256), and for a fixture that no test names it. An order that waited over 90 seconds is not
  carried out.
- Each removal is a line of `data/large-files/computers-removed.jsonl`, and a `large files: removed` line in the computer's daemon log.
- Each portal judges only its own attachments. A copy whose attachment belongs to the other portal reads "no record" here and is due there.

Limits:
- "In use" is the rule's own meaning (`server/inUse.ts`): the chat of an orchestrator, an ops worker or a standing agent holds no file.
- A request that names a fixture without its extension, or only by its SHA-256, does not hold it: `fetch_lab_fixture` brings it back.
- Before w11647 the clean-up after 30 days left no note, so a copy of an attachment it removed reads "no record of the attachment" and
  stays. The list counts those apart; removing them needs a person's decision.
- Once a computer's fixture is gone, the portal's copy is an ordinary attachment and follows the rule for those.

To switch it on: read `computers.json`, set `retention.deleteOnComputers` to `true` in one portal, compare `computers-removed.jsonl` with
the list after the first batches, then the other portal.
