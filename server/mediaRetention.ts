// What a removed picture or video leaves (w2268, w11647): each folder that lost one keeps a tombstone (TOMBSTONE) with its name, when and
// after how many days. The routes answer a removed picture with a still of those words and a removed video with 410, so the page shows
// "[image removed: shot.png, 27 Jan 2027, unused for 30 days]" where it was, never a broken image. The rule itself is largeFiles.ts.
import fs from 'node:fs';
import path from 'node:path';
import { WORK_OPEN, type MediaSummary, type MediaTally, type SessionInfo, type WorkItem } from '../shared/types.ts';
export type { MediaSummary, MediaTally };

/** The pictures (PNG, JPG, GIF, WebP, SVG) and videos (MP4, M4V, WebM, MOV) the rule removes. */
export const MEDIA_FILE = /\.(png|jpe?g|gif|webp|svg|mp4|m4v|webm|mov)$/i;
export const VIDEO_FILE = /\.(mp4|m4v|webm|mov)$/i;
/** Beside the files a folder lost: their names, when and after how many days. */
export const TOMBSTONE = '.media-removed.json';

export type Tombstone = Record<string, { at: string; days: number; bytes: number }>;

type SessionLike = Pick<SessionInfo, 'id' | 'kind' | 'status' | 'lastActivityAt' | 'waitingOn' | 'openAsks'>;
type WorkLike = Pick<WorkItem, 'id' | 'status' | 'sessionIds'>;

const LIVE = new Set(['running', 'starting', 'waiting_permission']);
const isOpen = (w: WorkLike) => WORK_OPEN.includes(w.status) || w.status === 'stalled';

export interface MediaHolds {
  /** Sessions whose media stay whole. */
  sessions: Set<string>;
  /** Open or stalled request ids, lower case: their review topics stay whole. */
  requests: Set<string>;
  /** Everything open requests and pending questions say, with / for \: a file named here stays. */
  text: string;
}

/** What keeps media whatever its age, from the sessions and the ledger. */
export function mediaHolds(sessions: Iterable<SessionLike>, work: Iterable<WorkLike>): MediaHolds {
  const held = new Set<string>();
  const requests = new Set<string>();
  const text: string[] = [];
  for (const w of work) {
    if (!isOpen(w)) continue;
    requests.add(w.id.toLowerCase());
    for (const s of w.sessionIds ?? []) held.add(s);
    text.push(JSON.stringify(w));
  }
  for (const s of sessions) {
    if (LIVE.has(s.status) || s.waitingOn || s.openAsks?.length) held.add(s.id);
    if (s.waitingOn) text.push(JSON.stringify(s.waitingOn));
    if (s.openAsks?.length) text.push(JSON.stringify(s.openAsks));
  }
  return { sessions: held, requests, text: text.join('\n').replace(/\\\\|\\/g, '/') };
}

/** The request a review topic is named for (`w2268-retention` → w2268), or undefined. */
export const topicRequest = (topic: string) => /^(w\d+)(?=$|[-_. ])/i.exec(topic)?.[1].toLowerCase();

export function readTombstone(dir: string): Tombstone {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, TOMBSTONE), 'utf8'));
    return t && typeof t === 'object' && !Array.isArray(t) ? (t as Tombstone) : {};
  } catch {
    return {};
  }
}

export function writeTombstone(dir: string, add: Tombstone) {
  const t = { ...readTombstone(dir), ...add };
  const tmp = path.join(dir, `${TOMBSTONE}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(t));
  fs.renameSync(tmp, path.join(dir, TOMBSTONE));
}

/** Whether `file` was removed by this rule: its tombstone entry, or undefined (never there, or gone some other way). */
export function removedMedia(file: string): Tombstone[string] | undefined {
  if (fs.existsSync(file)) return undefined;
  return readTombstone(path.dirname(file))[path.basename(file)];
}

/** An upload removed by this rule, by its id (the file name without its extension). */
export function removedUpload(sessionDir: string, id: string): (Gone & { name: string }) | undefined {
  const t = readTombstone(sessionDir);
  const name = Object.keys(t).find((n) => n.slice(0, n.lastIndexOf('.')) === id);
  return name && !fs.existsSync(path.join(sessionDir, name)) ? { ...t[name], name } : undefined;
}

type Gone = Tombstone[string];

/** "removed: shot.png, 27 Jan 2027, unused for 30 days". */
export const removedWords = (name: string, at: string, days: number) =>
  `removed: ${name}, ${new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}, unused for ${days} day${days === 1 ? '' : 's'}`;

/** What the page shows instead: "[image removed: shot.png, 27 Jan 2027, unused for 30 days]". */
export const removedText = (file: string, gone: Gone) => `[${VIDEO_FILE.test(file) ? 'video' : MEDIA_FILE.test(file) ? 'image' : 'file'} ${removedWords(path.basename(file), gone.at, gone.days)}]`;

const xml = (s: string) => s.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** The still served in a removed picture's place: the same words, so every view that showed it shows them instead. */
export function placeholderSvg(file: string, gone: Gone): Buffer {
  const text = removedText(file, gone);
  const name = path.basename(file);
  const lines = ['image removed', name.length > 44 ? `${name.slice(0, 40)}…` : name, removedWords('', gone.at, gone.days).slice('removed: , '.length)];
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="84" viewBox="0 0 320 84"><title>${xml(text)}</title><rect x="1" y="1" width="318" height="82" rx="6" fill="#23262b" stroke="#5a5f68" stroke-dasharray="5 4"/>${lines
      .map((l, i) => `<text x="160" y="${26 + i * 20}" font-family="system-ui, sans-serif" font-size="13" fill="#a8adb5" text-anchor="middle">${xml(l)}</text>`)
      .join('')}</svg>`,
  );
}

/** A pass's line in the clean-up log readout (portal_logs cleanup), of the passes before w11647. */
export function describeMedia(m: MediaSummary): string {
  const mb = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : `${(b / 1024 ** 2).toFixed(1)} MB`);
  const t = (x: MediaTally) => `${x.files} file(s) ${mb(x.bytes)}`;
  return `media retention (${m.days} days)${m.dryRun ? ', dry run' : ''}: ${m.dryRun ? 'would remove' : 'removed'} ${m.removedFiles} picture/video file(s), ${mb(m.freedBytes)} freed; kept ${t(m.keptReferenced)} still referenced, ${t(m.keptYoung)} newer; before: uploads ${t(m.inventory.uploads)}, review ${t(m.inventory.review)}`;
}
