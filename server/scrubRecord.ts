// What the transcript scrubber (server/cliScrub.ts) has already looked through, kept across a restart (w11779). The known secret
// values live in memory only, so each start of a daemon read every Claude Code transcript in full, and again at the first agent
// start, which brings the vault's values back: beast's daemon read 649 MB/s 20 s after its first agent came back on 2026-12-28.
// This file says which bytes were already searched for which values, so a restart reads only what was written since.
//
// It holds no value: each is an HMAC-SHA256 under the machine's own credential, which is not in the file. A record of another
// credential, of other encodings (server/secrets.ts forms) or a damaged one counts as none, and everything is read again.
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileDurableAsync } from './durable.ts';
import { secretBytesMatcher } from './secrets.ts';

/** One file as it was when it was searched: its identity (scrubInPlace fileId), its size and its time of change. */
export interface Scanned {
  id: string;
  size: number;
  mtimeMs: number;
}

/** Values (their MACs) and, for each file, the bytes from its start that were searched for all of them. A value is in one group. */
export interface ScanGroup {
  at: number;
  macs: Set<string>;
  files: Map<string, Scanned>;
}

const KIND = 'ff-scrub-record-1';
/** Values not known now keep a group of their own for each earlier start, up to this many; the two oldest become one. */
const MAX_GROUPS = 4;
/** A group whose values nobody has brought back for this long is dropped. */
const KEEP_MS = 30 * 24 * 3_600_000;
/** Files put into words, or read back, between two turns of the event loop. */
const SLICE = 1_000;
const breathe = () => new Promise<void>((r) => setImmediate(r));

/**
 * From which byte `now` must still be searched, given what was searched of it before. A transcript (.jsonl) is only ever
 * appended to, so one that grew is trusted up to the size it had; any other file must be untouched. 0: all of it.
 */
export function trustedUpTo(file: string, was: Scanned | undefined, now: Scanned | undefined): number {
  if (!was || !now || was.id !== now.id || now.size < was.size) return 0;
  if (now.size === was.size && now.mtimeMs === was.mtimeMs) return was.size;
  return /\.jsonl$/i.test(file) ? was.size : 0;
}

export class ScrubRecord {
  groups: ScanGroup[] = [];
  private file: string;
  private key: string;
  constructor(o: { file: string; key: string }) {
    this.file = o.file;
    this.key = o.key;
  }

  mac(value: string): string {
    return createHmac('sha256', this.key).update(`value\0${value}`).digest('base64url');
  }

  /** The credential and the encodings searched for: a record made with others says nothing about today's search. */
  private stamp(): string {
    const probe = secretBytesMatcher(['probe a+b/c?d=é"\\\n>>>???~~~'])!;
    return createHmac('sha256', this.key).update(`stamp\0${probe.re.source}`).digest('base64url');
  }

  /** The record on disk, by the thread pool and in slices. Why it was not used, when there was one. */
  async load(): Promise<string | undefined> {
    this.groups = [];
    let text: string;
    try {
      text = await fs.promises.readFile(this.file, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' ? undefined : `could not be read (${code})`;
    }
    try {
      const lines = text.split('\n');
      const head = JSON.parse(lines[0]) as { kind: string; stamp: string; files: number; groups: { at: number; macs: string[] }[] };
      if (head.kind !== KIND || head.stamp !== this.stamp()) return 'is of another credential or version';
      if (head.files !== lines.length - 2) return 'is damaged';
      const groups = head.groups.map((g): ScanGroup => ({ at: g.at, macs: new Set(g.macs), files: new Map() }));
      for (let i = 1; i <= head.files; i++) {
        const [f, ...seen] = JSON.parse(lines[i]) as [string, ...([string, number, number] | number | null)[]];
        const made: (Scanned | undefined)[] = [];
        for (const [k, s] of seen.entries()) {
          const one = typeof s === 'number' ? made[s] : s ? { id: s[0], size: s[1], mtimeMs: s[2] } : undefined;
          if (one && (typeof one.id !== 'string' || !(one.size >= 0) || typeof one.mtimeMs !== 'number')) return 'is damaged';
          made.push(one);
          if (one) groups[k].files.set(f, one);
        }
        if (i % SLICE === 0) await breathe();
      }
      this.groups = groups;
      return undefined;
    } catch {
      return 'is damaged';
    }
  }

  /** `file` is another one by now, or was cut: nothing searched before counts for it. */
  forget(file: string) {
    for (const g of this.groups) g.files.delete(file);
  }

  /** Every byte of `files` (as far as each says) was searched for every one of `values`: the newest group, and those values leave the others. */
  note(values: readonly string[], files: Map<string, Scanned>, now = Date.now()) {
    const macs = new Set(values.map((v) => this.mac(v)));
    const rest = this.groups
      .map((g): ScanGroup => ({ ...g, macs: new Set([...g.macs].filter((m) => !macs.has(m))) }))
      .filter((g) => g.macs.size && now - g.at < KEEP_MS);
    this.groups = [...(macs.size ? [{ at: now, macs, files: new Map(files) }] : []), ...rest];
    while (this.groups.length > MAX_GROUPS) this.groups.push(both(this.groups.pop()!, this.groups.pop()!));
  }

  async save(): Promise<void> {
    const groups = this.groups;
    const names = new Set(groups.flatMap((g) => [...g.files.keys()]));
    const lines = [JSON.stringify({ kind: KIND, stamp: this.stamp(), files: names.size, groups: groups.map((g) => ({ at: g.at, macs: [...g.macs] })) })];
    let n = 0;
    for (const f of names) {
      const seen = groups.map((g) => g.files.get(f));
      // the same as an earlier group's (most are): that group's number
      const same = (s: Scanned, k: number) => seen.findIndex((x, j) => j < k && x && x.id === s.id && x.size === s.size && x.mtimeMs === s.mtimeMs);
      lines.push(JSON.stringify([f, ...seen.map((s, k) => (!s ? null : same(s, k) >= 0 ? same(s, k) : [s.id, s.size, s.mtimeMs]))]));
      if (++n % SLICE === 0) await breathe();
    }
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await writeFileDurableAsync(this.file, lines.map((l) => `${l}\n`), { generations: 0, mode: 0o600 });
  }
}

/** Two groups as one: what was searched for the values of both, so the lesser of the two for each file. */
function both(a: ScanGroup, b: ScanGroup): ScanGroup {
  const files = new Map<string, Scanned>();
  for (const [f, x] of a.files) {
    const y = b.files.get(f);
    if (!y || x.id !== y.id) continue;
    files.set(f, x.size < y.size || (x.size === y.size && x.mtimeMs <= y.mtimeMs) ? x : y);
  }
  return { at: Math.max(a.at, b.at), macs: new Set([...a.macs, ...b.macs]), files };
}
