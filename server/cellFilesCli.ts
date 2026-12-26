// What a project cell keeps, for `fffctl cell files ID` (deploy/vm/guest/fff-cell cmd_files, w11564). Read only, and it prints
// no file's contents: counts, dates, the settings that delete, and with --find one file's size, date and SHA-256, or when the
// clean-up removed it. fff-cell runs it as the cell's own account.
//
//   node server/cellFilesCli.ts <cellRoot> [--deleted | --find (review|uploads|transcripts|attachments)/<path>]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_DEFAULTS } from './attachments.ts';
import { DEFAULT_CLEANUP } from './config.ts';
import { dataGuardSettings, diskOf } from './dataGuard.ts';
import { guardRecord } from './h4Chats.ts';
import { readTombstone } from './mediaRetention.ts';

const FOLDERS = { review: 'review', uploads: 'data/uploads', transcripts: 'data/transcripts', attachments: 'data/attachments' } as const;
const NAME = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]{0,199}$/;

const readJson = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined);

function count(dir: string) {
  const n = { files: 0, bytes: 0 };
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return; // not there, or gone meanwhile
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      const st = e.isFile() ? fs.lstatSync(path.join(d, e.name), { throwIfNoEntry: false }) : undefined;
      if (!st) continue;
      n.files++;
      n.bytes += st.size;
    }
  };
  walk(dir);
  return n;
}

/** The chats the portal's guard deleted: its record (w11603) and the spend record's marks, newest first. */
function deletedChats(data: string) {
  const at = new Map<string, string>();
  const spend = readJson<{ sessions?: Record<string, { transcript?: { state: string; prunedAt?: string } }> }>(path.join(data, 'spend.json'));
  for (const [id, s] of Object.entries(spend?.sessions ?? {})) if (s.transcript?.state === 'pruned') at.set(id, s.transcript.prunedAt ?? '');
  for (const d of guardRecord(data)) at.set(d.id, d.at);
  return [...at].map(([id, t]) => ({ id, at: t })).sort((a, b) => b.at.localeCompare(a.at));
}

export function cellFiles(root: string, all = false) {
  const data = path.join(root, 'data');
  const cfg = readJson<{ dataGuard?: object; attachments?: { retentionDays?: number }; hostGuard?: { cleanup?: { mediaDays?: number } } }>(path.join(root, 'config', 'config.json')) ?? {};
  const deleted = deletedChats(data);
  const disk = diskOf(root);
  return {
    folders: Object.fromEntries(Object.entries(FOLDERS).map(([k, rel]) => [k, count(path.join(root, rel))])),
    diskUsedPercent: disk && Math.round((disk.usedBytes / disk.totalBytes) * 1000) / 10,
    settings: { dataGuard: dataGuardSettings(cfg), mediaDays: cfg.hostGuard?.cleanup?.mediaDays ?? DEFAULT_CLEANUP.mediaDays, attachmentDays: cfg.attachments?.retentionDays ?? ATTACHMENT_DEFAULTS.retentionDays },
    // A chat that was deleted and restored since is still in the guard's record.
    chatsDeletedByTheGuard: deleted.length,
    ...(all ? { deleted } : { newestDeleted: deleted.slice(0, 5) }),
  };
}

/** One file by name. No link is followed, and no part of the name starts with a dot. */
export function findFile(root: string, name: string) {
  const [top, ...rest] = name.split('/');
  if (!Object.hasOwn(FOLDERS, top) || !rest.length || rest.length > 6 || !rest.every((p) => NAME.test(p))) throw new Error(`--find takes (${Object.keys(FOLDERS).join('|')})/<path>, of letters, digits and _ . @ + -`);
  let file = path.join(root, FOLDERS[top as keyof typeof FOLDERS]);
  let st: fs.Stats | undefined;
  for (const [i, p] of rest.entries()) {
    file = path.join(file, p);
    st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !(i < rest.length - 1 ? st.isDirectory() : st.isFile())) throw new Error(`${name} is not a plain file`);
    if (!st) break;
  }
  const removed = readTombstone(path.dirname(path.join(root, FOLDERS[top as keyof typeof FOLDERS], ...rest)))[rest.at(-1)!];
  if (!st) return { name, exists: false, ...(removed ? { removedByCleanUp: removed.at, afterDays: removed.days, bytes: removed.bytes } : {}) };
  const hash = createHash('sha256');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return { name, exists: true, bytes: st.size, modified: st.mtime.toISOString(), sha256: hash.digest('hex') };
}

// Real paths: fff-cell starts it through app/current, a link to the release.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename)) {
  const [root, flag, name, ...more] = process.argv.slice(2);
  if (!root || more.length || (flag && flag !== '--deleted' && flag !== '--find') || (flag === '--find') !== !!name) {
    console.error('Usage: node server/cellFilesCli.ts <cellRoot> [--deleted | --find (review|uploads|transcripts|attachments)/<path>]');
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(name ? findFile(root, name) : cellFiles(root, flag === '--deleted'), null, 2));
  } catch (e) {
    console.error(`cellFilesCli: ${(e as Error).message}`);
    process.exit(1);
  }
}
