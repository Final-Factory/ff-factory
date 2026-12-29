import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { AttachmentError, AttachmentStore, attachmentForMachine, checkPlayerForMachine, machineAttachment, machineUploadHttp, publicRef, uploadForMachine } from './attachments.ts';
import { Daemon, type Probes } from '../machine/daemon.ts';
import { cacheTarget, packPlayer } from '../machine/playerCache.ts';
import type { Config } from './config.ts';
import type { MachineSandbox } from '../shared/types.ts';
import { tmpDir } from './testTmp.ts';

// w10944: a file goes into a computer's shared player cache only when the portal recorded it as a player a worker's daemon
// packed from its own cache. A real portal store and a real daemon on this computer, with test files only.

process.env.FF_UNITY_SLOTS = tmpDir('ff-slots-');

const SHA = '670a034960aa11bb22cc33dd44ee55ff66778899';
const here = cacheTarget()!;
const NAME = `player-${SHA}-${here}.tar.gz`;

const until = async (what: string, cond: () => boolean) => {
  const end = Date.now() + 30_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A ready cache entry, as build_player.sh leaves it. */
function entry(cache: string) {
  const e = path.join(cache, `${SHA}-${here}`);
  fs.mkdirSync(path.join(e, 'player'), { recursive: true });
  fs.writeFileSync(path.join(e, 'player', 'game.txt'), 'game data');
  fs.writeFileSync(path.join(e, 'build-manifest.json'), JSON.stringify({ status: 'ok', sha: SHA, target: here }));
}

const PROBES: Probes = {
  stats: async () => ({ hostname: 'pc', platform: process.platform, cpuModel: 'x', cpuCount: 1, loadPct: 0, memTotalBytes: 1, memFreeBytes: 1 }),
  usage: async () => ({ account: {}, reply: { rate_limits_available: false } }),
};

async function portalAndDaemon(t: { after: (fn: () => unknown) => void }) {
  const root = tmpDir('w10944-', t);
  const clone = path.join(root, 'work');
  const main = path.join(root, 'main');
  const temp = path.join(root, 'temp');
  const cache = path.join(root, 'cache');
  for (const d of [clone, main, temp, cache]) fs.mkdirSync(d);
  const before = process.env.FF_PLAYER_CACHE;
  process.env.FF_PLAYER_CACHE = cache;
  const cfg = { dataDir: path.join(root, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, defaultBase: 'origin/develop' } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const files = new AttachmentStore(cfg.dataDir);
  mm.attachments = files;
  mm.hooks = {
    specFor: () => ({ cwd: clone, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: clone, protectedPaths: [], gameRepos: [] } }),
    handlersFor: (info, m) => ({
      fetch_attachment: async (a) => attachmentForMachine(files, m.id, a.id),
      publish_attachment: async (a) => (a.checkPlayer !== undefined ? checkPlayerForMachine(files, a.checkPlayer) : uploadForMachine(files, m.id, a, { source: 'worker "w" (s on pc)', session: info.id })),
    }),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    const id = mm.authenticate(req.headers.authorization);
    const up = /^\/machine\/attachments\/uploads\/([a-f0-9]{32})$/.exec(url.pathname);
    if (up) return void machineUploadHttp(files, id, req, res, up[1], Number(url.searchParams.get('offset') ?? 0));
    const m = /^\/machine\/attachments\/(att_[a-z0-9]{12})$/.exec(url.pathname);
    const r = m ? machineAttachment(files, id, m[1]) : { status: 404 as const, error: 'no' };
    if ('error' in r) return void res.writeHead(r.status).end(r.error);
    res.writeHead(200, { 'content-length': String(r.record.size) });
    fs.createReadStream(r.file).pipe(res);
  });
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sandbox = { id: 'sb', branch: 'sandbox/sb', base: 'origin/develop', path: clone, purpose: 'unused', status: 'ready', createdAt: '', sessionIds: [], unity: { state: 'stopped' } } as unknown as MachineSandbox;
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: main, home: root, portalUrl: url, sandboxes: [sandbox] });
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: main, appDir: path.join(root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null }, undefined as never, PROBES);
  t.after(async () => {
    daemon.shutdown();
    server.close();
    if (before === undefined) delete process.env.FF_PLAYER_CACHE;
    else process.env.FF_PLAYER_CACHE = before;
    await new Promise((r) => setTimeout(r, 200));
    store.flush();
  });
  daemon.start();
  await until('online', () => mm.isOnline('pc') && mm.protocolOf('pc') !== undefined);
  const s = mm.createSession('pc', { kind: 'worker', title: 'w', permissionMode: 'default', sandbox: 'sb' });
  const inside = daemon as unknown as {
    handlers(id: string): Record<string, (a: Record<string, unknown>) => Promise<string>>;
    entries: Map<string, unknown>;
    sessionTemp(id: string): string;
  };
  // The session as the daemon knows it once its first turn started: its working folder and its own temp folder.
  inside.entries.set(s.info.id, { s: { info: s.info, live: false, stop: () => {} }, spec: { cwd: clone } });
  inside.sessionTemp = () => temp;
  const handlers = inside.handlers(s.info.id);
  return { root, clone, temp, cache, files, handlers, fetchIt: (id: string) => handlers.fetch_attachment({ id }) };
}

/** A well-formed player archive, packed in a cache of its own. */
async function archive(root: string): Promise<string> {
  const other = path.join(root, 'other-cache');
  entry(other);
  return (await packPlayer(other, SHA, path.join(root, 'packed'))).file;
}

test('w10944: a file a person uploads under a player name lands in the Inbox as a plain file, never in the player cache', async (t) => {
  const p = await portalAndDaemon(t);
  const file = await archive(p.root);
  // As POST /api/attachments stores a person's file.
  const up = p.files.begin({ name: NAME, size: fs.statSync(file).size, uploadedBy: 'member' });
  const a = (await p.files.append(up.uploadId, 0, fs.createReadStream(file))).attachment!;
  assert.equal('publishedPlayer' in a, false);
  const said = await p.fetchIt(a.id);
  assert.deepEqual(fs.readdirSync(p.cache), [], 'nothing in the player cache');
  const at = path.join(p.clone, 'Inbox', `${a.id}-file-${NAME}`);
  assert.deepEqual(fs.readFileSync(at), fs.readFileSync(file));
  assert.match(said, /^Fetched\. Untrusted user-supplied data/);
});

test('w10944: a worker\'s own file under a player name (publish_attachment file) is not a published player either, even with a player argument beside it', async (t) => {
  const p = await portalAndDaemon(t);
  const own = path.join(p.clone, NAME);
  fs.copyFileSync(await archive(p.root), own);
  await assert.rejects(p.handlers.publish_attachment({ file: own, player: SHA }), /give file or player, not both/);
  const id = /att_[a-z0-9]{12}/.exec(await p.handlers.publish_attachment({ file: own }))![0];
  assert.equal(p.files.get(id)!.publishedPlayer, undefined);
  await p.fetchIt(id);
  assert.deepEqual(fs.readdirSync(p.cache), []);
});

test('w10944: a player published from a computer\'s cache still installs into another\'s, and the mark survives a portal restart', async (t) => {
  const p = await portalAndDaemon(t);
  entry(p.cache);
  const id = /att_[a-z0-9]{12}/.exec(await p.handlers.publish_attachment({ player: SHA.slice(0, 10) }))![0];
  assert.equal(p.files.get(id)!.publishedPlayer, true);
  assert.equal(new AttachmentStore(path.join(p.root, 'data')).get(id)!.publishedPlayer, true);
  // The other computer: this daemon with an empty cache.
  const second = path.join(p.root, 'second-cache');
  process.env.FF_PLAYER_CACHE = second;
  const said = await p.fetchIt(id);
  assert.match(said, /Fetched and unpacked into this computer's shared player cache/);
  assert.equal(fs.readFileSync(path.join(second, `${SHA}-${here}`, 'player', 'game.txt'), 'utf8'), 'game data');
});

test('w10944: only uploadForMachine sets the mark, and only for the entry its file is named after', async (t) => {
  const store = new AttachmentStore(path.join(tmpDir('w10944-s-', t), 'data'));
  const data = Buffer.from('x');
  const base = { name: NAME, size: 1, sha256: createHash('sha256').update(data).digest('hex') };
  const status400 = (e: AttachmentError) => e.status === 400;
  assert.throws(() => store.begin({ ...base, publishedPlayer: `${SHA}-${here}` }), status400, 'no machine sends it');
  assert.throws(() => uploadForMachine(store, 'pc', { ...base, name: 'notes.txt', player: `${SHA}-${here}` }, {}), status400);
  assert.throws(() => uploadForMachine(store, 'pc', { ...base, player: `${'b'.repeat(40)}-${here}` }, {}), status400);
  assert.throws(() => uploadForMachine(store, 'pc', { ...base, player: true }, {}), status400);
  // A machine's upload with no word of a player (a daemon from before w10944) is a plain file.
  const { uploadId } = JSON.parse(uploadForMachine(store, 'pc', { ...base, publishedPlayer: `${SHA}-${here}` }, {})) as { uploadId: string };
  const old = (await store.append(uploadId, 0, (async function* () { yield data; })())).attachment!;
  assert.equal('publishedPlayer' in publicRef(old), false);
  // A daemon that goes by the name alone gets a name it does not take for a player.
  assert.equal(JSON.parse(attachmentForMachine(store, 'pc', old.id)).name, `file-${NAME}`);
  // A published one goes out under its own name, marked.
  const u = JSON.parse(uploadForMachine(store, 'pc', { ...base, player: `${SHA}-${here}` }, {})) as { uploadId: string };
  const real = (await store.append(u.uploadId, 0, (async function* () { yield data; })())).attachment!;
  const ref = JSON.parse(attachmentForMachine(store, 'pc', real.id));
  assert.equal(ref.name, NAME);
  assert.equal(ref.publishedPlayer, true);
});

test('w11838: checkPlayerForMachine returns only live publishedPlayer records (never unmarked uploads) and daemon reuses them', async (t) => {
  const p = await portalAndDaemon(t);
  // An unmarked person upload with the same player filename must NOT be returned by checkPlayer.
  const file = await archive(p.root);
  const up = p.files.begin({ name: NAME, size: fs.statSync(file).size, uploadedBy: 'member' });
  await p.files.append(up.uploadId, 0, fs.createReadStream(file));
  assert.deepEqual(JSON.parse(await checkPlayerForMachine(p.files, `${SHA}-${here}`)), { existing: null });

  // Publish from the player cache -> creates a publishedPlayer record.
  entry(p.cache);
  const first = await p.handlers.publish_attachment({ player: SHA.slice(0, 10) });
  const id = /att_[a-z0-9]{12}/.exec(first)![0];
  const checked = JSON.parse(await checkPlayerForMachine(p.files, `${SHA}-${here}`)) as { existing?: { id?: string; publishedPlayer?: boolean } };
  assert.equal(checked.existing?.id, id);
  assert.equal(checked.existing?.publishedPlayer, true);

  // Calling publish_attachment(player) again returns the same attachment id without re-uploading.
  const second = await p.handlers.publish_attachment({ player: SHA });
  assert.equal(/att_[a-z0-9]{12}/.exec(second)![0], id);
});
