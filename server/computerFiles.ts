/**
 * The 30-day rule for two places on the computers (w11680, docs/retention.md): copies of attachments in the workers' `Inbox` folders,
 * and the nightly lab's saves. The computers list them (machine/computerFiles.ts); this portal says which have been unused for
 * `retention.days`, by the same record of uses as its own files (largeFiles.ts), and writes the list and "computer files:" log lines.
 *
 * - Nothing is removed until `retention.deleteOnComputers` is true. Then an hourly batch asks the computer again, judges each file
 *   again, and has its daemon remove it, which checks it once more.
 * - A copy goes only when this portal has the attachment itself, or removed it by this rule. A fixture only when this portal has its
 *   content and no scheduled test names it. Whatever cannot be told stays, with the reason in the list.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ComputerFile, ComputerFileOrder, ComputerFilesAnswer } from '../shared/computerFiles.ts';
import { sourceSession, type AttachmentRecord, type AttachmentStore } from './attachments.ts';
import { LARGE_FILE, type OtherItem, type OtherVerdict, type Tally } from './largeFiles.ts';
import type { RetentionSettings } from './retention.ts';
import { fileWrites } from './writeLane.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A list older than this removes nothing. */
const LIST_GOOD_MS = 26 * HOUR;

export interface ComputerFilesRequest {
  fixtures?: boolean;
  remove?: ComputerFileOrder;
}

export interface ComputerFilesDeps {
  dataDir: string;
  attachments: Pick<AttachmentStore, 'get' | 'all' | 'blobPath' | 'isPinned' | 'removedByRule'>;
  /** Whether what uses these files has ended (LargeFiles.judgeOther); `deleting`: by what is known now, not today's list. */
  judge(items: OtherItem[], deleting: boolean): Promise<{ verdicts: OtherVerdict[]; unread: string[] }>;
  machines(): { id: string; online: boolean }[];
  ask(machineId: string, req: ComputerFilesRequest): Promise<ComputerFilesAnswer>;
  /** Whether the lab's fixtures are this portal's. */
  fixtures: boolean;
  settings(): RetentionSettings;
  log(line: string): void;
  now?: () => number;
}

export interface DueComputerFile extends ComputerFile {
  machine: string;
  usedAt: string;
}

export interface ComputerFileList {
  at: string;
  days: number;
  delete: boolean;
  machines: Record<string, { all: Tally; due: Tally }>;
  places: Record<ComputerFile['place'], { all: Tally; due: Tally; kept: Record<string, Tally> }>;
  /** Computers that were not listed, and why. */
  notAsked: Record<string, string>;
  unread: string[];
  /** Oldest use first: what a batch may remove. */
  due: DueComputerFile[];
}

const none = (): Tally => ({ files: 0, bytes: 0 });
const add = (t: Tally, bytes: number) => {
  t.files++;
  t.bytes += bytes;
};
const message = (e: unknown) => (e as Error).message;
const time = (s: string) => {
  const t = Date.parse(s);
  // A date that cannot be read is a use that has not ended.
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
};

type Verdict = { due: number } | { kept: string };

export class ComputerFiles {
  private readonly d: ComputerFilesDeps;
  private readonly now: () => number;
  readonly listFile: string;
  readonly removedFile: string;

  constructor(d: ComputerFilesDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.listFile = path.join(d.dataDir, 'large-files', 'computers.json');
    this.removedFile = path.join(d.dataDir, 'large-files', 'computers-removed.jsonl');
  }

  /** Asks every computer that is online and says what the rule would remove there. Changes nothing on them. */
  async list(): Promise<ComputerFileList> {
    const s = this.d.settings();
    const out: ComputerFileList = {
      at: new Date(this.now()).toISOString(),
      days: s.days,
      delete: s.deleteOnComputers,
      machines: {},
      places: { inbox: { all: none(), due: none(), kept: {} }, fixture: { all: none(), due: none(), kept: {} } },
      notAsked: {},
      unread: [],
      due: [],
    };
    const rows: { machine: string; file: ComputerFile }[] = [];
    for (const m of this.d.machines()) {
      if (!m.online) {
        out.notAsked[m.id] = 'offline';
        continue;
      }
      try {
        const a = await this.d.ask(m.id, this.d.fixtures ? { fixtures: true } : {});
        out.machines[m.id] = { all: none(), due: none() };
        out.unread.push(...a.unread.map((u) => `${m.id}: ${u}`));
        for (const file of a.files) rows.push({ machine: m.id, file });
      } catch (e) {
        out.notAsked[m.id] = message(e);
      }
    }
    const { verdicts, unread } = await this.judge(rows.map((r) => r.file), false);
    out.unread.push(...unread);
    rows.forEach(({ machine, file }, n) => {
      const v = verdicts[n];
      const place = out.places[file.place];
      // What the disk gets back: a file with another name there counts 0.
      const frees = file.linked ? 0 : file.bytes;
      add(place.all, file.bytes);
      add(out.machines[machine].all, file.bytes);
      if ('kept' in v) return add((place.kept[v.kept] ??= none()), file.bytes);
      add(place.due, frees);
      add(out.machines[machine].due, frees);
      out.due.push({ ...file, machine, usedAt: new Date(v.due).toISOString() });
    });
    out.due.sort((a, b) => a.usedAt.localeCompare(b.usedAt));
    await fsp.mkdir(path.dirname(this.listFile), { recursive: true });
    await fileWrites.writeJson(this.listFile, out);
    for (const line of describeComputerFiles(out)) this.d.log(line);
    return out;
  }

  /** When the kept list was made, for what days, and whom it missed. */
  async lastList(): Promise<ComputerFileList | undefined> {
    try {
      const l = JSON.parse(await fsp.readFile(this.listFile, 'utf8')) as ComputerFileList;
      return l && Array.isArray(l.due) && Number.isFinite(Date.parse(l.at)) ? l : undefined;
    } catch {
      return undefined;
    }
  }

  /** One hour's removals, while the switch is on: only files of the kept list, oldest first, within the batch's caps. */
  async batch(): Promise<Tally | undefined> {
    const on = () => {
      const s = this.d.settings();
      return s.deleteOnComputers ? s : undefined;
    };
    const s = on();
    if (!s) return undefined;
    const l = await this.lastList();
    const age = l ? this.now() - Date.parse(l.at) : Infinity;
    if (!l || l.days !== s.days || !(age >= 0 && age <= LIST_GOOD_MS)) return undefined;
    const lately = await this.removedLately();
    const done = none();
    const online = new Set(this.d.machines().filter((m) => m.online).map((m) => m.id));
    for (const machine of new Set(l.due.map((f) => f.machine))) {
      if (!online.has(machine)) continue;
      const listed = l.due.filter((f) => f.machine === machine);
      let files: ComputerFile[];
      try {
        const there = (await this.d.ask(machine, listed.some((f) => f.place === 'fixture') ? { fixtures: true } : {})).files;
        files = listed.flatMap((f) => there.find((t) => sameFile(t, f)) ?? []);
      } catch (e) {
        this.d.log(`computer files: ${machine} was not cleaned: ${message(e)}`);
        continue;
      }
      for (const file of files) {
        const total = { files: lately.files + done.files, bytes: lately.bytes + done.bytes };
        if (total.files >= s.batchFiles) return this.ended(done);
        // A single file over the cap goes alone.
        if (total.bytes + file.bytes > s.batchBytes && (total.files > 0 || s.batchBytes === 0)) continue;
        // What uses it may have changed since the batch began: read again before each file.
        const [v] = (await this.judge([file], true)).verdicts;
        if ('kept' in v) continue;
        // No removal without its line in the log: the caps count from it.
        await fsp.appendFile(this.removedFile, '');
        if (on()?.days !== s.days) return this.ended(done);
        const id = file.name.slice(0, 16);
        const record = file.place === 'inbox' ? this.d.attachments.get(id) : undefined;
        if (record && (this.d.attachments.isPinned(id) || time(record.lastUsedAt) > v.due)) continue;
        const sha256 = file.sha256 ?? record?.sha256 ?? this.d.attachments.removedByRule(id)?.sha256;
        if (!sha256) continue;
        let answer: ComputerFilesAnswer;
        try {
          answer = await this.d.ask(machine, { remove: { ...file, sha256 } });
        } catch (e) {
          // It may have been removed all the same: its own log says so. No more there this hour.
          this.d.log(`computer files: ${machine} did not finish removing ${file.folder} ${file.name}: ${message(e)}`);
          break;
        }
        const { removed } = answer;
        if (!removed || 'kept' in removed) {
          this.d.log(`computer files: ${machine} kept ${file.folder} ${file.name}: ${removed?.kept ?? 'it did not say'}`);
          continue;
        }
        add(done, file.bytes);
        // A line that cannot be written ends the whole batch.
        await fsp.appendFile(this.removedFile, `${JSON.stringify({ at: new Date(this.now()).toISOString(), machine, ...file, freed: removed.freed, usedAt: new Date(v.due).toISOString() })}\n`);
      }
    }
    return this.ended(done);
  }

  private ended(done: Tally): Tally {
    if (done.files) this.d.log(`computer files: removed ${say(done)}`);
    return done;
  }

  /** What went in the last hour, so a portal that starts again does not begin a second batch. */
  private async removedLately(): Promise<Tally> {
    const t = none();
    const text = await fsp.readFile(this.removedFile, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return '';
      throw e;
    });
    for (const line of text.split('\n')) {
      try {
        const r = JSON.parse(line) as { at: string; bytes: number };
        if (Date.parse(r.at) > this.now() - HOUR * 0.9) add(t, r.bytes);
      } catch {
        // a line cut short
      }
    }
    return t;
  }

  private async judge(files: ComputerFile[], deleting: boolean): Promise<{ verdicts: Verdict[]; unread: string[] }> {
    const asked = await Promise.all(files.map((f) => (f.place === 'inbox' ? this.inboxCopy(f) : this.fixture(f))));
    const items = asked.filter((a): a is OtherItem => !('kept' in a));
    const { verdicts, unread } = await this.d.judge(items, deleting);
    let n = 0;
    return {
      unread,
      verdicts: asked.map((a): Verdict => {
        if ('kept' in a) return a;
        const v = verdicts[n++];
        if (v?.why === 'due' && v.at !== undefined) return { due: v.at };
        return { kept: v?.why === 'in use' ? 'in use' : v?.why === 'young' ? 'newer' : 'what uses it could not be told' };
      }),
    };
  }

  private async hasContent(r: AttachmentRecord): Promise<boolean> {
    const st = await fsp.lstat(this.d.attachments.blobPath(r.sha256)).catch(() => undefined);
    return !!st?.isFile() && st.size === r.size;
  }

  private async inboxCopy(f: ComputerFile): Promise<OtherItem | { kept: string }> {
    const id = f.name.slice(0, 16);
    const base = { name: f.name, bytes: f.bytes, changedMs: f.changedMs };
    const r = this.d.attachments.get(id);
    if (r) {
      if (f.bytes !== r.size) return { kept: 'not the file the portal has: changed on the computer' };
      if (!(await this.hasContent(r))) return { kept: "the portal's own file is missing" };
      const from = sourceSession(r);
      return { ...base, ownAt: Math.max(time(r.createdAt), time(r.lastUsedAt)), tokens: [`a:${id}`, ...(from ? [`s:${from}`] : [])], ...(this.d.attachments.isPinned(id) ? { held: 'in use now' } : {}) };
    }
    const gone = this.d.attachments.removedByRule(id);
    if (!gone) return { kept: 'this portal has no record of the attachment' };
    if (!gone.sha256) return { kept: 'the portal removed it without noting its content' };
    if (f.bytes !== gone.size) return { kept: 'not the file the portal had: changed on the computer' };
    // It had been unused for its days when it was removed.
    return { ...base, ownAt: time(gone.at) - gone.days * DAY, tokens: [`a:${id}`] };
  }

  private async fixture(f: ComputerFile): Promise<OtherItem | { kept: string }> {
    if (f.named === true) return { kept: 'a scheduled test names it' };
    if (f.named !== false) return { kept: 'whether a scheduled test names it could not be told' };
    // Uses are found by large files' names: another kind of name would look unused.
    if (!LARGE_FILE.test(f.name)) return { kept: 'a name whose uses are not read' };
    const all = f.sha256 ? this.d.attachments.all().filter((a) => a.sha256 === f.sha256) : [];
    const r = all[0];
    if (!r || r.size !== f.bytes || !(await this.hasContent(r))) return { kept: 'the portal has no copy of it' };
    // The record's own last use says nothing: the portal renews it whenever the computer says hello.
    return { name: f.name, bytes: f.bytes, changedMs: f.changedMs, ownAt: 0, tokens: [`n:${f.name.toLowerCase()}`, ...all.map((a) => `a:${a.id}`)], ...(all.some((a) => this.d.attachments.isPinned(a.id)) ? { held: 'in use now' } : {}) };
  }
}

const sameFile = (a: ComputerFile, b: ComputerFile) => a.place === b.place && a.folder === b.folder && a.name === b.name && a.bytes === b.bytes && a.changedMs === b.changedMs && a.sha256 === b.sha256;

const size = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : `${(b / 1024 ** 2).toFixed(1)} MB`);
const say = (t: Tally) => `${t.files} file(s) ${size(t.bytes)}`;

/** The list as log lines (portal_logs grep "computer files:"). */
export function describeComputerFiles(l: ComputerFileList): string[] {
  const verb = l.delete ? 'to remove, a batch an hour' : 'would remove (list only, nothing is deleted)';
  const names = { inbox: "copies of attachments in workers' folders", fixture: 'lab fixtures' };
  const out: string[] = [];
  for (const place of ['inbox', 'fixture'] as const) {
    const p = l.places[place];
    if (!p.all.files) continue;
    const kept = Object.entries(p.kept).sort((a, b) => b[1].bytes - a[1].bytes).map(([why, t]) => `; kept ${say(t)}: ${why}`);
    out.push(`computer files: ${names[place]}: ${verb}: ${say(p.due)} unused for ${l.days} days, of ${say(p.all)}${kept.join('')}`);
  }
  const each = Object.entries(l.machines).filter(([, m]) => m.all.files).map(([id, m]) => `${id} ${say(m.due)} of ${say(m.all)}`);
  if (each.length) out.push(`computer files: by computer: ${each.join(', ')}`);
  const missed = Object.entries(l.notAsked).map(([id, why]) => `${id} (${why})`);
  if (missed.length) out.push(`computer files: not listed: ${missed.join(', ')}`);
  if (l.unread.length) out.push(`computer files: could not be read, so kept: ${l.unread.slice(0, 20).join('; ')}${l.unread.length > 20 ? `; and ${l.unread.length - 20} more` : ''}`);
  return out.length ? out : ['computer files: none'];
}

/** A list 20 minutes after the start and then daily, sooner when the days change or a computer it missed is online; a batch every hour. */
export function startComputerFiles(files: ComputerFiles, o: { settings(): RetentionSettings; machines(): { id: string; online: boolean }[]; log(line: string): void }): void {
  let running = false;
  const once = async () => {
    if (running) return;
    running = true;
    try {
      const last = await files.lastList();
      const back = o.machines().some((m) => m.online && last?.notAsked[m.id] === 'offline');
      if (!last || back || last.days !== o.settings().days || !(Math.abs(Date.now() - Date.parse(last.at)) < DAY - HOUR / 2)) await files.list();
      await files.batch();
    } catch (e) {
      o.log(`computer files: this hour's pass failed: ${message(e)}`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void once(), HOUR / 3).unref();
  setInterval(() => void once(), HOUR).unref();
}
