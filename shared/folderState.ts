/**
 * The state mark of a light agent folder that holds unsaved work (w10896). The daemon ends its refusal to delete one with it
 * (machine/folderState.ts); the portal files one request per folder and mark (server/folderSaves.ts), and a delete that names the
 * mark goes only while the folder is still in exactly that state.
 */
export interface FolderState {
  mark: string;
  /** What is unsaved, one line each: files with their sizes, commits with their subjects. */
  items: string[];
}

const TAG = /\n\[unsaved ([0-9a-f]{32})\]((?:\n- [^\n]*)*)$/;

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 240);

export const withFolderState = (why: string, s: FolderState): string => `${why}\n[unsaved ${s.mark}]${s.items.map((i) => `\n- ${oneLine(i)}`).join('')}`;

/** A refusal's words and, where its daemon gave one, the folder's state. */
export function splitFolderState(text: string): { why: string; state?: FolderState } {
  const m = TAG.exec(text);
  if (!m) return { why: text };
  return { why: text.slice(0, m.index), state: { mark: m[1]!, items: m[2]!.split('\n- ').slice(1) } };
}

export const CLEARED = 'Folder cleared:';

/** The line a worker's DONE carries once nothing in the folder is needed any more: all of it saved, or shown not to be needed. */
export const clearedLine = (machine: string, folder: string, mark: string): string => `${CLEARED} ${machine}/${folder} ${mark}`;

export function saysCleared(report: string, machine: string, folder: string, mark: string): boolean {
  const want = clearedLine(machine, folder, mark).toLowerCase();
  return report.split('\n').some((l) => l.replace(/[`*]/g, '').replace(/^\s*[-•]\s*/, '').trim().replace(/\.$/, '').toLowerCase() === want);
}
