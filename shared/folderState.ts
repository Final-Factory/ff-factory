/**
 * The state mark of a light agent folder that holds unsaved work (w10896). The daemon ends its refusal to delete one with it
 * (machine/folderState.ts); the portal files one request per folder and mark (server/folderSaves.ts), and a delete that names the
 * mark goes only while the folder is still in exactly that state.
 */
export interface FolderState {
  mark: string;
  /** What is unsaved, one line each: files with their sizes, commits with their subjects. */
  items: string[];
  /** When the first and the last of it were made (ms), where all of it is commits made in the folder. */
  made?: { from: number; to: number };
}

const TAG = /\n\[unsaved ([0-9a-f]{32})\]((?:\n- [^\n]*)*)$/;

/** The dates go as the first item, so a portal that does not know them still reads the rest. */
const MADE = /^made (\d{1,15})-(\d{1,15})$/;

const oneLine = (s: string): string => {
  const line = s.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return line.length > 600 ? `${line.slice(0, 600)}... (cut here)` : line;
};

export const withFolderState = (why: string, s: FolderState): string => `${why}\n[unsaved ${s.mark}]${[...(s.made ? [`made ${s.made.from}-${s.made.to}`] : []), ...s.items].map((i) => `\n- ${oneLine(i)}`).join('')}`;

/** A refusal's words and, where its daemon gave one, the folder's state. */
export function splitFolderState(text: string): { why: string; state?: FolderState } {
  const m = TAG.exec(text);
  if (!m) return { why: text };
  const items = m[2]!.split('\n- ').slice(1);
  const made = MADE.exec(items[0] ?? '');
  return { why: text.slice(0, m.index), state: { mark: m[1]!, items: made ? items.slice(1) : items, ...(made ? { made: { from: Number(made[1]), to: Number(made[2]) } } : {}) } };
}

/** In a refusal: GitHub was not asked for a limit of calls, which ends by itself (machine/onGithub.ts). */
export const GITHUB_LATER = 'asked again later';
/** How a refusal ends when something in the folder could not be checked now (a remote that did not answer): it carries no mark. */
export const UNCHECKED = 'part of it could not be checked now; nothing was deleted';

/**
 * w11705: how the refusal of a finished worker's light folder ends when only time, or a switch, keeps it (its worker closed a moment
 * ago, something uses it, the clean-up only lists): nothing in it needs a request, and the portal asks again soon. One that
 * lasts for hours is told once.
 */
export const SWEEP_WAITS = 'it is asked about again within minutes (w11705)';

export const CLEARED = 'Folder cleared:';

/** The line a worker's DONE carries once nothing in the folder is needed any more: all of it saved, or shown not to be needed. */
export const clearedLine = (machine: string, folder: string, mark: string): string => `${CLEARED} ${machine}/${folder} ${mark}`;

const DONE_ONLY = /^[\s*_>`-]*(DONE[*_`]*:?[*_`]*\s+[*_`]*w\d+|w\d+[*_`]*\s*[:\u2014\u2013-]\s*[*_`]*DONE)[\s.`*_]*$/i;
const TRAILER = /^[\s*_>`-]*(Learned|Ships in|pre-1\.0|FFU)[*_`]*:/i;

/**
 * Whether `report`, one report's own text, ends with that line. After it only other cleared lines, one DONE line with nothing
 * but its id, and one of each line that closes a report (Learned, ...) may follow; anywhere else it is a quote, or was taken back after.
 */
export function saysCleared(report: string, machine: string, folder: string, mark: string): boolean {
  const want = clearedLine(machine, folder, mark).toLowerCase();
  const own = report.split('\n').map((l) => l.trim().replace(/^`(.*)`$/, '$1')).filter(Boolean);
  const after = new Set<string>();
  for (const l of own.reverse()) {
    if (l.toLowerCase() === want) return true;
    if (l.startsWith(CLEARED)) continue;
    const kind = DONE_ONLY.test(l) ? 'done' : TRAILER.exec(l)?.[1]!.toLowerCase();
    if (!kind || after.has(kind)) return false;
    after.add(kind);
  }
  return false;
}
