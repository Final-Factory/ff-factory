// w11564: Final Factory's chats that its own portal's data guard deleted after the split (server/dataGuard.ts), back from
// the split's off-VM backup. `fffctl migrate-h4 check-chats | restore-chats | undo-restore-chats` (fff-migrate-h4 cmd_chats)
// runs this and does the ssh: it lists the archive's data/transcripts and data/uploads by name into <scratch>/<part>.list, and fetches the
// files this names in <scratch>/<part>.names, and nothing else, into <scratch>/<part>/.
//
//   node server/h4Chats.ts <hubRoot> <ffCellRoot> --check <scratch> [--missing]   counts; writes nothing (--missing: with the names)
//   node server/h4Chats.ts <hubRoot> <ffCellRoot> --plan <scratch>                refuses what a restore would refuse, writes <part>.names
//   node server/h4Chats.ts <hubRoot> <ffCellRoot> --apply <scratch> --by LOGIN    puts the fetched chats into the cell
//   node server/h4Chats.ts <hubRoot> <ffCellRoot> --undo                          takes the unchanged ones back
//
// With them come the pictures Final Factory's data names that neither portal has any more and the archive does. A returned
// chat may name more of those: check again after a restore. Pictures the main portal still has are copy-files' (h4CopyFiles.ts).
//
// It only adds: a chat the cell has in any form is never touched, nor a picture. Both portals may run.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import type { SessionSpend } from '../shared/spend.ts';
import { dataGuardSettings, listTranscripts } from './dataGuard.ts';
import { sessionSides } from './h4CopyFiles.ts';
import { planH4Files } from './h4Files.ts';
import { H4JoinRefusal, readMarker } from './h4Join.ts';
import { ownerOf } from './asOwner.ts';
import { KEEP_FREE_BYTES, copyFile, splitTime } from './h4Reports.ts';

/** In the cell's data once chats were restored: which, with the hash of what each says, so that it can be undone. */
export const CHATS_RECORD = 'h4-chats-restored.json';
/** The data guard's own record of what it deleted (w11603): a line {at, id, ...} per chat, older lines in `.1`. */
export const GUARD_RECORD = 'data-guard-deleted.jsonl';
const STAGE_PREFIX = '.h4-chats-';
const FORMS = ['.jsonl', '.jsonl.gz', '.jsonl.gz.tail'] as const;
type Form = (typeof FORMS)[number];
const LISTED = /^data\/transcripts\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127}?)(\.jsonl(?:\.gz(?:\.tail)?)?)$/;
const LISTED_PICTURE = /^data\/uploads\/(([\w-]+\/[\w-]+)\.[\w-]+)$/;

interface RestoredChat {
  id: string;
  /** Of the chat's text, whichever form it is stored in: the guard may compress it later. */
  sha256: string;
}
interface Run {
  at: string;
  by: string;
  chats: RestoredChat[];
  /** Under data/uploads/. */
  pictures: { rel: string; sha256: string }[];
  undone?: string;
}

interface Archived {
  part: number;
  /** The files that make the chat, with their sizes. */
  files: Map<Form, number>;
  bytes: number;
}

const readJson = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined);
const runsOf = (cellRoot: string): Run[] => readJson<{ runs: Run[] }>(path.join(cellRoot, 'data', CHATS_RECORD))?.runs ?? [];
const transcriptsOf = (cellRoot: string) => path.join(cellRoot, 'data', 'transcripts');
const formsIn = (dir: string, id: string) => FORMS.filter((f) => fs.existsSync(path.join(dir, `${id}${f}`)));

function writeRuns(cellRoot: string, runs: Run[]) {
  const file = path.join(cellRoot, 'data', CHATS_RECORD);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ runs }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** One line of `tar -tvzf`, GNU's or bsdtar's (a Mac's): the file and its size; undefined for anything but a plain file. */
export function listedFile(line: string): { name: string; size: number } | undefined {
  const m = /^-\S+\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d\d-\d\d\s+[\d:]+\s+(\S+)$/.exec(line) ?? /^-\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+[\d:]+\s+(\S+)$/.exec(line);
  return m ? { name: m[2], size: Number(m[1]) } : undefined;
}

interface ArchivedPicture {
  part: number;
  /** `<session>/<file>`. */
  rel: string;
  size: number;
}

/** The chats and pictures (by `<session>/<id>`) of the archive. A later part holds what changed after the one before, so the last part that has one wins. */
function archived(scratch: string) {
  const out = new Map<string, Archived>();
  const pictures = new Map<string, ArchivedPicture>();
  let part = 0;
  for (; fs.existsSync(path.join(scratch, `${part}.list`)); part++) {
    const found = new Map<string, Map<Form, number>>();
    for (const line of fs.readFileSync(path.join(scratch, `${part}.list`), 'utf8').split('\n')) {
      const f = listedFile(line);
      const pic = f && LISTED_PICTURE.exec(f.name);
      if (pic) pictures.set(pic[2], { part, rel: pic[1], size: f.size });
      const m = f && LISTED.exec(f.name);
      if (!m) continue;
      if (!found.has(m[1])) found.set(m[1], new Map());
      found.get(m[1])!.set(m[2] as Form, f.size);
    }
    for (const [id, all] of found) {
      // Both forms: it was listed while the guard compressed it, and the plain file is the whole one.
      const files = all.has('.jsonl') ? new Map([['.jsonl' as Form, all.get('.jsonl')!]]) : all;
      if (files.has('.jsonl') || files.has('.jsonl.gz')) out.set(id, { part, files, bytes: [...files.values()].reduce((a, b) => a + b, 0) });
    }
  }
  if (!part || !out.size) throw new H4JoinRefusal('the backup lists no chats');
  return { chats: out, pictures };
}

/** The chats the cell's portal deleted by itself since the split: its spend record's marks, the guard's record, what an undo took back. */
function deletedChats(cellRoot: string, splitAt: number): Map<string, string> {
  const data = path.join(cellRoot, 'data');
  const out = new Map<string, string>();
  for (const [id, s] of Object.entries(readJson<{ sessions?: Record<string, Pick<SessionSpend, 'transcript'>> }>(path.join(data, 'spend.json'))?.sessions ?? {}))
    if (s.transcript?.state === 'pruned' && Date.parse(s.transcript.prunedAt ?? '') >= splitAt) out.set(id, s.transcript.prunedAt!);
  for (const d of guardRecord(data)) if (Date.parse(d.at) >= splitAt) out.set(d.id, d.at);
  for (const r of runsOf(cellRoot)) for (const c of r.chats) if (!out.has(c.id)) out.set(c.id, r.at);
  return out;
}

/** The guard's record, oldest first; a torn line is left out. */
export function guardRecord(dataDir: string): { id: string; at: string }[] {
  const out: { id: string; at: string }[] = [];
  for (const f of [`${GUARD_RECORD}.1`, GUARD_RECORD].map((n) => path.join(dataDir, n))) {
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      try {
        const d = JSON.parse(line) as { id?: unknown; at?: unknown };
        if (typeof d.id === 'string' && typeof d.at === 'string') out.push({ id: d.id, at: d.at });
      } catch {
        // an empty or a torn line
      }
    }
  }
  return out;
}

/**
 * Whether the cell's guard may delete chats: read from its config.json, and only as this release's guard reads it, so a
 * setting the guard does not know counts for nothing. A move's pause (w11603) is not enough: it ends by itself, and the
 * guard would then delete the same chats again.
 */
export function guardDeletes(cellRoot: string, settings: (c: object) => object = dataGuardSettings): boolean {
  const cfg = readJson<object>(path.join(cellRoot, 'config', 'config.json')) ?? {};
  return (settings(cfg) as { deleteChats?: boolean }).deleteChats !== false;
}

export interface ChatsOptions {
  guardDeletes?: (cellRoot: string) => boolean;
  freeBytes?: () => number;
  now?: Date;
}

async function plan(hubRoot: string, cellRoot: string, scratch: string, o: ChatsOptions) {
  const splitAt = splitTime(readMarker(hubRoot).dir);
  const { chats: backup, pictures: backupPictures } = archived(scratch);
  const deleted = deletedChats(cellRoot, splitAt);
  const dir = transcriptsOf(cellRoot);
  const here = new Set(listTranscripts(dir).map((t) => t.id));
  const sideOf = sessionSides(hubRoot, cellRoot);
  const listed = new Set((readJson<{ sessions?: { id: string }[] }>(path.join(cellRoot, 'data', 'state.json'))?.sessions ?? []).map((s) => s.id));
  // A chat the portal still lists with no transcript, and the backup has one.
  const lost = [...listed].filter((id) => !here.has(id) && !deleted.has(id) && backup.has(id));
  const wanted = [...deleted.keys(), ...lost];
  const todo = wanted.filter((id) => !here.has(id) && backup.has(id)).sort();
  // Named by Final Factory's data, and neither portal has it.
  const { missing } = await planH4Files(hubRoot, cellRoot, { ownerOf: sideOf, now: o.now });
  const pictures = missing.pictures.flatMap((ref) => backupPictures.get(ref) ?? []);
  const names = {
    picturesToRestore: pictures.map((p) => p.rel),
    picturesNotInBackup: missing.pictures.filter((ref) => !backupPictures.has(ref)),
    notInBackup: wanted.filter((id) => !here.has(id) && !backup.has(id)).sort(),
    // Final Factory's in the backup, gone from its portal, and nothing says the guard did it: a person may have deleted it.
    unexplained: [...backup.keys()].filter((id) => !here.has(id) && !deleted.has(id) && !listed.has(id) && ['ff', 'both'].includes(sideOf(id))).sort(),
  };
  const bytes = todo.reduce((n, id) => n + backup.get(id)!.bytes, 0);
  const pictureBytes = pictures.reduce((n, p) => n + p.size, 0);
  const counts = {
    chatsInBackup: backup.size,
    deletedSinceSplit: deleted.size,
    listedWithoutChat: lost.length,
    alreadyThere: wanted.filter((id) => here.has(id)).length,
    toRestore: todo.length,
    bytes,
    notInBackup: names.notInBackup.length,
    unexplained: names.unexplained.length,
    picturesMissing: missing.pictures.length,
    picturesToRestore: pictures.length,
    pictureBytes,
    picturesNotInBackup: names.picturesNotInBackup.length,
  };
  return { backup, todo, pictures, counts, names };
}

const freeOn = (dir: string) => {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
};

/** What a restore would do, and whether the cell's guard may delete chats now. Writes nothing. */
export async function checkH4Chats(hubRoot: string, cellRoot: string, scratch: string, o: ChatsOptions = {}) {
  const { counts, names, todo } = await plan(hubRoot, cellRoot, scratch, o);
  return { counts: { ...counts, guardMayDelete: (o.guardDeletes ?? guardDeletes)(cellRoot) }, names: { ...names, toRestore: todo } };
}

function refuseUnless(cellRoot: string, bytes: number, o: ChatsOptions) {
  if ((o.guardDeletes ?? guardDeletes)(cellRoot)) throw new H4JoinRefusal("Final Factory's portal may still delete chats: set dataGuard.deleteChats to false there first");
  const free = (o.freeBytes ?? (() => freeOn(path.join(cellRoot, 'data'))))();
  // Twice: the fetched files and their copies are on the disk together.
  if (free < 2 * bytes + KEEP_FREE_BYTES) throw new H4JoinRefusal(`the chats and pictures take ${bytes} bytes, twice while they are copied, and the disk has ${free} free: ${KEEP_FREE_BYTES} must stay free`);
}

/** Refuses what a restore would refuse; else writes, per part, the names of the files to fetch. */
export async function planH4Chats(hubRoot: string, cellRoot: string, scratch: string, o: ChatsOptions = {}) {
  const { backup, todo, pictures, counts } = await plan(hubRoot, cellRoot, scratch, o);
  if (todo.length || pictures.length) refuseUnless(cellRoot, counts.bytes + counts.pictureBytes, o);
  const names = new Map<number, string[]>();
  for (const id of todo) {
    const a = backup.get(id)!;
    names.set(a.part, [...(names.get(a.part) ?? []), ...[...a.files.keys()].map((f) => `data/transcripts/${id}${f}`)]);
  }
  for (const { part, rel } of pictures) names.set(part, [...(names.get(part) ?? []), `data/uploads/${rel}`]);
  for (const [part, list] of names) fs.writeFileSync(path.join(scratch, `${part}.names`), `${list.join('\n')}\n`);
  return counts;
}

/** The hash of a chat's text; throws on a damaged .gz. */
const textHash = (file: string) => hashOf(file, file.endsWith('.gz'));
const fileHash = (file: string) => hashOf(file, false);
async function hashOf(file: string, unpack: boolean): Promise<string> {
  const hash = createHash('sha256');
  const sink = new Writable({
    write(b: Buffer, _enc, cb) {
      hash.update(b);
      cb();
    },
  });
  const from = fs.createReadStream(file, { fd: fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)) });
  await (unpack ? pipeline(from, zlib.createGunzip(), sink) : pipeline(from, sink));
  return hash.digest('hex');
}

/** Puts the fetched chats and pictures into the cell. Every one is read whole and checked before the first takes its place. */
export async function restoreH4Chats(hubRoot: string, cellRoot: string, scratch: string, by: string, o: ChatsOptions = {}) {
  const { backup, todo, pictures, counts } = await plan(hubRoot, cellRoot, scratch, o);
  if (!todo.length && !pictures.length) return { ...counts, restored: 0, picturesRestored: 0 };
  refuseUnless(cellRoot, counts.bytes + counts.pictureBytes, o);
  const dir = transcriptsOf(cellRoot);
  const asOwner = ownerOf(path.join(cellRoot, 'data'));
  const whole = (file: string, size: number, name: string) => {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size !== size) throw new Error(`${name} did not come whole from the backup: nothing was restored`);
  };
  const chats: (RestoredChat & { from: string; files: Form[] })[] = [];
  for (const id of todo) {
    const { part, files } = backup.get(id)!;
    const from = path.join(scratch, String(part), 'data', 'transcripts');
    for (const [form, size] of files) whole(path.join(from, `${id}${form}`), size, `${id}${form}`);
    const main: Form = files.has('.jsonl') ? '.jsonl' : '.jsonl.gz';
    chats.push({ id, sha256: await textHash(path.join(from, `${id}${main}`)), from, files: [...files.keys()] });
  }
  const pics: (Run['pictures'][number] & { from: string })[] = [];
  for (const { part, rel, size } of pictures) {
    const from = path.join(scratch, String(part), 'data', 'uploads', rel);
    whole(from, size, rel);
    pics.push({ rel, sha256: await fileHash(from), from });
  }
  const uploads = path.join(cellRoot, 'data', 'uploads');
  const stage = path.join(cellRoot, 'data', `${STAGE_PREFIX}${randomUUID()}`);
  let restored = 0;
  let picturesRestored = 0;
  try {
    // Named before any takes its place: a run cut off half way can be undone too.
    asOwner(() => {
      // What a killed run left.
      for (const d of fs.readdirSync(path.dirname(stage))) if (d.startsWith(STAGE_PREFIX)) fs.rmSync(path.join(path.dirname(stage), d), { recursive: true, force: true });
      fs.mkdirSync(stage, { mode: 0o700 });
      writeRuns(cellRoot, [...runsOf(cellRoot), { at: (o.now ?? new Date()).toISOString(), by, chats: chats.map(({ id, sha256 }) => ({ id, sha256 })), pictures: pics.map(({ rel, sha256 }) => ({ rel, sha256 })) }]);
    });
    for (const { id, from, files } of chats) {
      for (const f of files) copyFile(path.join(from, `${id}${f}`), path.join(stage, `${id}${f}`), asOwner);
      asOwner(() => {
        // The chat goes on since the plan: its new file stays alone.
        if (formsIn(dir, id).length) return;
        // The tail before the file it belongs to. A link never replaces a file, so one written just now stays.
        for (const f of [...files].reverse()) fs.linkSync(path.join(stage, `${id}${f}`), path.join(dir, `${id}${f}`));
        restored++;
      });
      asOwner(() => files.forEach((f) => fs.rmSync(path.join(stage, `${id}${f}`))));
    }
    for (const { rel, from } of pics) {
      const tmp = path.join(stage, 'picture');
      copyFile(from, tmp, asOwner);
      asOwner(() => {
        // The clean-up counts its days from now, as for a picture copy-files brought.
        fs.utimesSync(tmp, new Date(), new Date());
        const dst = path.join(uploads, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try {
          fs.linkSync(tmp, dst);
          picturesRestored++;
        } catch (e) {
          // It came back meanwhile: that one stays.
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        fs.rmSync(tmp);
      });
    }
  } finally {
    asOwner(() => fs.rmSync(stage, { recursive: true, force: true }));
  }
  return { ...counts, restored, picturesRestored };
}

/** Takes back the restored chats that say what they said then, and the restored pictures; what changed since stays. */
export async function undoH4Chats(cellRoot: string, now = new Date()) {
  const dir = transcriptsOf(cellRoot);
  const asOwner = ownerOf(path.join(cellRoot, 'data'));
  const n = { removed: 0, changedSince: 0, gone: 0, picturesRemoved: 0, picturesChangedSince: 0, picturesGone: 0 };
  const runs = runsOf(cellRoot);
  for (const run of runs.filter((r) => !r.undone)) {
    for (const { id, sha256 } of run.chats) {
      const forms = formsIn(dir, id);
      const main = forms.find((f) => f !== '.jsonl.gz.tail');
      if (!main) n.gone++;
      else if ((await textHash(path.join(dir, `${id}${main}`))) !== sha256) n.changedSince++;
      else {
        asOwner(() => forms.forEach((f) => fs.rmSync(path.join(dir, `${id}${f}`))));
        n.removed++;
      }
    }
    for (const { rel, sha256 } of run.pictures) {
      const file = path.join(cellRoot, 'data', 'uploads', rel);
      if (!fs.existsSync(file)) n.picturesGone++;
      else if ((await fileHash(file)) !== sha256) n.picturesChangedSince++;
      else {
        asOwner(() => fs.rmSync(file));
        n.picturesRemoved++;
      }
    }
    run.undone = now.toISOString();
  }
  if (runs.length) asOwner(() => writeRuns(cellRoot, runs));
  return n;
}

async function main(argv: string[]) {
  const [hubArg, cellArg, mode, scratch = '', ...more] = argv;
  const words = `${mode}${more.length ? ` ${more[0]}` : ''}`;
  const ok = { '--check': more.length === 0, '--check --missing': more.length === 1, '--plan': more.length === 0, '--apply --by': more.length === 2, '--undo': !scratch }[words];
  if (!ok || (mode !== '--undo' && !fs.existsSync(scratch))) {
    console.error('Usage: node server/h4Chats.ts <hubRoot> <ffCellRoot> --check SCRATCH [--missing] | --plan SCRATCH | --apply SCRATCH --by LOGIN | --undo');
    process.exit(2);
  }
  const [hub, cell] = [hubArg, cellArg].map((p) => path.resolve(p));
  let out: object;
  if (mode === '--undo') {
    readMarker(hub);
    out = { action: 'undo-restore-chats', ...(await undoH4Chats(cell)) };
  } else if (mode === '--plan') out = { action: 'plan-chats', ...(await planH4Chats(hub, cell, scratch)) };
  else if (mode === '--apply') out = { action: 'restore-chats', ...(await restoreH4Chats(hub, cell, scratch, more[1])) };
  else {
    const { counts, names } = await checkH4Chats(hub, cell, scratch);
    out = { action: 'check-chats', ...counts, ...(more.length ? { names } : {}) };
  }
  console.log(JSON.stringify({ ok: true, ...out }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`h4Chats: ${(e as Error).message}`);
    process.exit(1);
  }
}
