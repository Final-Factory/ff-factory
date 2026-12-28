// w8348: the daemon's own state files in its own temp folder, <worker root>/tmp-daemon (DAEMON_TMP_CHILD, w6000), which no
// worker writes (writeLock.ts, workerFence.ts, lowIntegrity.ts). runnerUnits' runner-units.json, the CI load gate's
// ci-load-gate.json and ciFirstWin's ci-first-lowered.json were in <worker root>/tmp, which a worker can write, and were read
// back as the daemon's own: a worker could forge what the daemon then acts on (start a runner from a folder it named, raise a
// process's priority, keep a unit from its heal). The w7241 pattern (machine/runnerMove.ts placeStateStore): the old file is
// read once, as a regular file only, when the new one is not there, then removed (one that is there but cannot be read is
// left for a person), and a marker beside the new file closes the
// old place for good. What came from the old place is answered with `old: true`: the caller acts on it only where it can check
// the entry is its own (each module's read says how).
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_TMP_CHILD } from '../server/claudeHome.ts';
import { offLoop } from '../server/fsChecks.ts';
import { ownFolderUnder, readRegularText, writeFresh } from '../server/fsLink.ts';

/** The state file `name` in the daemon's own temp folder. */
export const daemonStateFile = (root: string, name: string) => path.join(root, DAEMON_TMP_CHILD, name);
/** Where it was before w8348: <worker root>/tmp, the workers' to write. Read once, then never again. */
export const oldDaemonStateFile = (root: string, name: string) => path.join(root, 'tmp', name);
/** The marker that closes the old place: `<name without .json>.migrated` beside the state file (runner-place.migrated's style). */
export const daemonStateMarker = (root: string, name: string) => path.join(root, DAEMON_TMP_CHILD, `${name.replace(/\.json$/, '')}.migrated`);

export interface DaemonStateRead {
  /** The file's text; undefined when there is none (or it is not a regular file). */
  text: string | undefined;
  /** The text came from the old place in <worker root>/tmp: a worker may have written it. */
  old: boolean;
}

function mark(root: string, name: string) {
  const marker = daemonStateMarker(root, name);
  try {
    if (fs.existsSync(marker)) return;
    ownFolderUnder(root, path.dirname(marker), { make: true });
    writeFresh(marker, `the old <root>/tmp/${name} is never read again (w8348)\n`, true);
  } catch {
    // not written: the old place is looked at again on the next read, and what is there is still read as old
  }
}

/**
 * The state's text: the new file when it is there; otherwise, until the marker is there, the old file once (a regular file
 * only, never through a link or a FIFO), which is then removed (left in place when it could not be read) and the marker
 * written either way: unlike runnerEnv's (w8340), which looks again at an unreadable file, nothing here is worth a second
 * look (the state is soon written anew and that closes the old place too). The caller writes what it keeps of an
 * old text back with writeDaemonState once it has checked it; the old text itself is never copied to the new place.
 */
export function readDaemonState(root: string, name: string, log?: (line: string) => void): DaemonStateRead {
  const file = daemonStateFile(root, name);
  if (fs.existsSync(file)) return { text: readRegularText(file), old: false };
  if (fs.existsSync(daemonStateMarker(root, name))) return { text: undefined, old: false };
  const was = oldDaemonStateFile(root, name);
  const text = readRegularText(was);
  if (text === undefined && fs.existsSync(was)) {
    // there but not read (a link, a FIFO, a folder, or a file the daemon may not read): left for a person to look at;
    // the marker closes it, so it is never read as state
    log?.(`daemon state: ${was} is there but is not a regular file the daemon can read: left in place and never read (w8348)`);
  } else if (text !== undefined) {
    try {
      fs.unlinkSync(was); // unlink takes a link away, never what it leads to
    } catch {
      // gone already or held: the marker closes it either way
    }
  }
  mark(root, name);
  if (text !== undefined) log?.(`daemon state: ${was} read once and removed; what the daemon keeps of it is in ${file} (w8348)`);
  return { text, old: text !== undefined };
}

/** Writes the state file in tmp-daemon, never through a link (the folder checked as a real one under the root), and closes the old place. */
export function writeDaemonState(root: string, name: string, text: string): void {
  writeOwnFile(root, daemonStateFile(root, name), text);
  mark(root, name);
}

const underWay = new Set<Promise<void>>();

/** `write` kept until it ends, for stateWritesDone. */
function track(write: Promise<void>): Promise<void> {
  underWay.add(write);
  const done = () => void underWay.delete(write);
  write.then(done, done);
  return write;
}

/**
 * writeDaemonState, the same checks and the same write, on the file-check thread (w11748: on the event loop its realpath held
 * BEAST's daemon 19.5 s, 2026-12-27 22:41Z). For every write a running daemon makes. Writes land in the order they are asked
 * for, each with the text it was given; a caller that acts on the state being kept waits for the promise first.
 */
export const writeDaemonStateLater = (root: string, name: string, text: string): Promise<void> => track(offLoop('writeDaemonState', root, name, text));

/** The same for a state file whose module closes its old place itself (machine/runnerEnv.ts): the folder checked, the file written. */
export const writeOwnFileLater = (root: string, file: string, text: string): Promise<void> => track(offLoop('writeOwnFile', root, file, text));

/** Before the process exits: resolves once the state writes asked for so far have ended, written or not, or after capMs. */
export async function stateWritesDone(capMs = 10_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<void>((r) => (timer = setTimeout(r, capMs)));
  await Promise.race([Promise.allSettled([...underWay]), cap]);
  clearTimeout(timer);
}

/** Writes `file` whole, never through a link: its folder is made and checked as a real one under `root`. */
export function writeOwnFile(root: string, file: string, text: string): void {
  ownFolderUnder(root, path.dirname(file), { make: true });
  writeFresh(file, text, true);
}

/** Removes the state file (nothing to keep) and closes the old place, so a file a worker puts there later is never read. */
export function removeDaemonState(root: string, name: string): void {
  fs.rmSync(daemonStateFile(root, name), { force: true });
  mark(root, name);
}
