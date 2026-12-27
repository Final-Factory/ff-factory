import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { ComputerFiles as OnComputer } from '../machine/computerFiles.ts';
import type { ComputerFilesAnswer } from '../shared/computerFiles.ts';
import { AttachmentStore } from './attachments.ts';
import { ComputerFiles, describeComputerFiles, type ComputerFilesRequest } from './computerFiles.ts';
import { LargeFiles } from './largeFiles.ts';
import { retentionSettings } from './retention.ts';

const DAY = 86_400_000;
const T0 = Date.now();
const FIX = 'w1440-old-save.zip';

/** A portal and one computer, both real, joined by a function call. Files are made now; the portal's clock runs `ahead` days on. */
function fleet(t: { after(fn: () => void): void }, o: { ahead?: number; retention?: object; other?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'computer-files-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const worker = path.join(root, 'ffw');
  const repo = path.join(worker, 'repo');
  for (const d of [data, repo, path.join(worker, 'sandboxes', 'slot1', 'Inbox'), path.join(worker, 'nightly-history', 'fixtures')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'FETCH_HEAD'), `${'a'.repeat(40)}\tnot-for-merge\tbranch 'master' of https://example.invalid/game\n`);
  const ticks = { now: 0 };
  const clock = { now: T0 };
  const cfg = { retention: { ...o.retention } as Record<string, unknown> };
  const use = { sessions: [] as object[], work: [] as object[], kept: [] as string[] };
  const git = { named: 1, fail: false, err: '' };
  const online = { on: true };
  const lines: string[] = [];
  const asked: ComputerFilesRequest[] = [];
  const attachments = new AttachmentStore(data, () => ({}), () => clock.now);
  const large = new LargeFiles({
    dataDir: data,
    uploadsDir: path.join(data, 'uploads'),
    reviewRoot: path.join(root, 'review'),
    reportsRoot: path.join(data, 'reports'),
    attachments,
    uses: {
      sessions: () => use.sessions as never,
      work: () => use.work as never,
      standing: () => [],
      reports: () => [],
      keptAttachments: () => use.kept,
      jsonFiles: [path.join(data, 'timers.json')],
      memoryRoots: [],
      transcript: (id) => path.join(data, 'transcripts', `${id}.jsonl`),
    },
    settings: () => retentionSettings(cfg),
    ...(o.other ? { other: o.other } : {}),
    log: () => {},
    now: () => clock.now,
    readRate: 1e12,
  });
  const folders = [{ id: 'slot1', path: path.join(worker, 'sandboxes', 'slot1') }];
  const computer = new OnComputer({
    root: worker,
    folders: () => folders,
    repoPath: repo,
    git: async (args) => {
      if (git.fail) throw new Error('git could not run');
      if (args[0] === 'rev-parse') return { code: 0, out: 'FETCH_HEAD\n', err: '' };
      if (args[0] === 'remote') return { code: 0, out: 'https://user:x@example.invalid/game.git\n', err: '' };
      if (args[0] === 'for-each-ref') return { code: 0, out: 'refs/remotes/origin/master\nrefs/remotes/origin/someone/branch\n', err: '' };
      if (args[0] === 'cat-file') return { code: 0, out: 'tree\n', err: '' };
      assert.equal(args[0], 'grep');
      assert.ok(args.includes('w1440-old-save') && !args.includes('refs/remotes/origin/someone/branch'));
      return { code: git.named, out: '', err: git.err };
    },
    log: (l) => lines.push(l),
    ticks: () => ticks.now,
    // The runner's temp folder is on C:, where the rule touches nothing (labFixtures.test.ts tests that).
    onDriveC: () => false,
  });
  const hook: { ask?: (req: ComputerFilesRequest) => void } = {};
  const files = new ComputerFiles({
    dataDir: data,
    attachments,
    judge: (i, deleting) => large.judgeOther(i, deleting),
    machines: () => [{ id: 'biscuit', online: online.on }],
    ask: async (_id, req): Promise<ComputerFilesAnswer> => {
      asked.push(req);
      hook.ask?.(req);
      return JSON.parse(JSON.stringify(await computer.answer(JSON.parse(JSON.stringify(req)))));
    },
    fixtures: true,
    settings: () => retentionSettings(cfg),
    log: (l) => lines.push(l),
    now: () => clock.now,
  });
  const upload = async (name: string, body: Buffer = randomBytes(60)) => {
    const { uploadId } = attachments.begin({ name, size: body.length, uploadedBy: 'x' } as never);
    return (await attachments.append(uploadId, 0, Readable.from([body]))).attachment!;
  };
  const inbox = (name: string, body: Buffer | number = 60) => {
    const f = path.join(folders[0].path, 'Inbox', name);
    fs.writeFileSync(f, typeof body === 'number' ? Buffer.alloc(body, 1) : body);
    return f;
  };
  const copy = async (name: string) => {
    const body = randomBytes(60);
    const a = await upload(name, body);
    return { a, file: inbox(`${a.id}-${a.name}`, body) };
  };
  const fixture = async (o: { held?: boolean } = {}) => {
    const body = randomBytes(80);
    const f = path.join(worker, 'nightly-history', 'fixtures', FIX);
    fs.writeFileSync(f, body);
    return { file: f, a: o.held === false ? undefined : await upload(FIX, body) };
  };
  const later = (days = o.ahead ?? 40) => {
    clock.now = T0 + days * DAY;
  };
  const kept = async (place: 'inbox' | 'fixture' = 'inbox') => Object.keys((await files.list()).places[place].kept);
  return { root, worker, repo, data, clock, ticks, cfg, use, git, online, lines, asked, attachments, large, computer, files, folders, hook, upload, inbox, copy, fixture, later, kept };
}
const ON = { deleteOnComputers: true };

test('w11680: list-only by default: says what 30 days would remove on a computer, and removes nothing', async (t) => {
  const p = fleet(t);
  const { file } = await p.copy('old.zip');
  const fx = await p.fixture();
  assert.deepEqual(await p.kept(), ['newer']);
  p.later();
  const l = await p.files.list();
  assert.deepEqual(l.due.map((d) => [d.machine, d.place, d.folder, d.bytes]).sort(), [['biscuit', 'fixture', '', 80], ['biscuit', 'inbox', 'slot1', 60]]);
  assert.equal(await p.files.batch(), undefined);
  assert.ok(fs.existsSync(file) && fs.existsSync(fx.file));
  assert.ok(p.asked.every((r) => !r.remove));
  assert.match(describeComputerFiles(l)[0], /would remove \(list only, nothing is deleted\): 1 file\(s\)/);
});

test('w11680: with its switch on, a batch removes what is due and says so; the portal keeps its own', async (t) => {
  const p = fleet(t, { retention: ON });
  const { a, file } = await p.copy('old.zip');
  const fx = await p.fixture();
  p.later();
  await p.files.list();
  assert.deepEqual(await p.files.batch(), { files: 2, bytes: 140 });
  assert.ok(!fs.existsSync(file) && !fs.existsSync(fx.file));
  assert.ok(fs.existsSync(p.attachments.blobPath(a.sha256)));
  const log = fs.readFileSync(p.files.removedFile, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  assert.deepEqual(log.map((r) => [r.machine, r.freed]).sort(), [['biscuit', 60], ['biscuit', 80]]);
});

test('w11680: the switch of the portal\'s own files removes nothing on a computer', async (t) => {
  const p = fleet(t, { retention: { delete: true } });
  const { file } = await p.copy('old.zip');
  p.later();
  await p.files.list();
  assert.equal(await p.files.batch(), undefined);
  assert.ok(fs.existsSync(file));
});

test('w11680: in use: an open request, an unfinished worker, a kept attachment or a pin keeps a copy, and 30 days run from the end', async (t) => {
  const p = fleet(t);
  const { a } = await p.copy('old.zip');
  p.later();
  p.use.work = [{ id: 'w9', status: 'open', sessionIds: [], text: `see ${a.id}`, updatedAt: new Date(T0).toISOString() }];
  assert.deepEqual(await p.kept(), ['in use'], 'an open request names it');
  p.use.work = [];
  assert.deepEqual(await p.kept(), ['newer'], 'its use ended just now');
  p.later(75);
  assert.equal((await p.files.list()).due.length, 1);
  fs.mkdirSync(path.join(p.data, 'transcripts'));
  fs.writeFileSync(path.join(p.data, 'transcripts', 's1.jsonl'), `${JSON.stringify({ text: `Inbox/${a.id}-old.zip` })}\n`);
  p.use.sessions = [{ id: 's1', kind: 'worker', status: 'running', lastActivityAt: new Date(T0).toISOString() }];
  assert.deepEqual(await p.kept(), ['in use'], 'a running worker was given it');
  p.use.sessions = [];
  p.later(110);
  p.use.kept = [a.id];
  assert.deepEqual(await p.kept(), ['in use']);
});

test('w11680: a use that begins after the list was made stops the batch', async (t) => {
  const p = fleet(t, { retention: ON });
  const { a, file } = await p.copy('old.zip');
  p.later();
  assert.equal((await p.files.list()).due.length, 1);
  p.use.work = [{ id: 'w9', status: 'open', sessionIds: [], text: a.id, updatedAt: new Date(p.clock.now).toISOString() }];
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  assert.ok(fs.existsSync(file));
});

test('w11680: not known: no record in the portal, its own file missing, or a changed copy keeps it, each with its reason', async (t) => {
  const p = fleet(t, { retention: ON });
  p.inbox('att_zzzzzzzzzzzz-lost.zip');
  p.later();
  assert.deepEqual(await p.kept(), ['this portal has no record of the attachment']);
  fs.rmSync(path.join(p.folders[0].path, 'Inbox', 'att_zzzzzzzzzzzz-lost.zip'));
  p.clock.now = T0;
  const { a, file } = await p.copy('old.zip');
  p.later();
  fs.appendFileSync(file, 'more');
  assert.match((await p.kept())[0], /changed on the computer/);
  fs.truncateSync(file, 60);
  fs.rmSync(p.attachments.blobPath(a.sha256));
  assert.deepEqual(await p.kept(), ["the portal's own file is missing"]);
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  assert.ok(fs.existsSync(file));
});

test('w11680: a copy with the right size and other content is kept by the computer', async (t) => {
  const p = fleet(t, { retention: ON });
  const a = await p.upload('old.zip');
  const file = p.inbox(`${a.id}-old.zip`, 60);
  p.later();
  assert.equal((await p.files.list()).due.length, 1);
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  assert.ok(fs.existsSync(file));
  assert.ok(p.lines.some((l) => /its content is not what the portal has/.test(l)));
});

test('w11680: an attachment the portal removed by the rule lets its copies go', async (t) => {
  const p = fleet(t, { retention: { ...ON, delete: true } });
  const { a, file } = await p.copy('old.zip');
  p.later();
  fs.utimesSync(p.attachments.blobPath(a.sha256), new Date(T0), new Date(T0));
  await p.large.list();
  await p.large.batch();
  assert.equal(p.attachments.get(a.id), undefined);
  assert.equal(p.attachments.removedByRule(a.id)?.size, 60);
  await p.files.list();
  assert.deepEqual(await p.files.batch(), { files: 1, bytes: 60 });
  assert.ok(!fs.existsSync(file));
});

test('w11680: uses that cannot be read keep every file, when listing and when removing', async (t) => {
  const p = fleet(t, { retention: ON, other: 'the other portal' });
  await p.copy('old.zip');
  p.later();
  const l = await p.files.list();
  assert.deepEqual(Object.keys(l.places.inbox.kept), ['what uses it could not be told']);
  assert.ok(l.unread.some((u) => /has not said lately/.test(u)));
  const q = fleet(t, { retention: ON });
  const { file } = await q.copy('old.zip');
  q.later();
  assert.equal((await q.files.list()).due.length, 1);
  fs.writeFileSync(path.join(q.data, 'timers.json'), '{ broken');
  assert.deepEqual(await q.files.batch(), { files: 0, bytes: 0 });
  assert.ok(fs.existsSync(file));
});

test('w11680: a fixture stays when a test names it, when that cannot be told, or when the portal has no copy', async (t) => {
  const p = fleet(t, { retention: ON });
  const { file } = await p.fixture({ held: false });
  p.later();
  assert.deepEqual(await p.kept('fixture'), ['the portal has no copy of it']);
  p.git.named = 0;
  assert.deepEqual(await p.kept('fixture'), ['a scheduled test names it']);
  const unsure = ['whether a scheduled test names it could not be told'];
  p.git.named = 128;
  assert.deepEqual(await p.kept('fixture'), unsure);
  p.git.fail = true;
  assert.deepEqual(await p.kept('fixture'), unsure);
  p.git.fail = false;
  p.git.err = 'fatal: unable to read 1234';
  p.git.named = 1;
  assert.deepEqual(await p.kept('fixture'), unsure, 'git could not read all of the scripts');
  p.git.err = '';
  p.git.named = 1;
  const old = new Date(Date.now() - 5 * DAY);
  fs.utimesSync(path.join(p.repo, 'FETCH_HEAD'), old, old);
  assert.deepEqual(await p.kept('fixture'), unsure, 'a clone not fetched lately does not know');
  await p.files.batch();
  assert.ok(fs.existsSync(file));
});

test('w11680: a fixture a test begins to name after the list is kept by the computer', async (t) => {
  const p = fleet(t, { retention: ON });
  const { file } = await p.fixture();
  p.later();
  assert.equal((await p.files.list()).due.length, 1);
  p.hook.ask = (r) => r.remove && (p.git.named = 0);
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  assert.ok(fs.existsSync(file));
});

test('w11680: the caps hold across a restart, a list of yesterday or of other days removes nothing, and the switch stops a batch', async (t) => {
  const p = fleet(t, { retention: { ...ON, batchFiles: 1 } });
  await p.copy('a.zip');
  await p.copy('b.zip');
  p.later();
  assert.equal((await p.files.list()).due.length, 2);
  assert.deepEqual(await p.files.batch(), { files: 1, bytes: 60 });
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 }, 'the same hour');
  p.clock.now += 2 * 3_600_000;
  p.cfg.retention.days = 31;
  assert.equal(await p.files.batch(), undefined);
  delete p.cfg.retention.days;
  p.hook.ask = () => (p.cfg.retention.deleteOnComputers = false);
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  p.hook.ask = undefined;
  p.cfg.retention.deleteOnComputers = true;
  p.clock.now += 2 * DAY;
  assert.equal(await p.files.batch(), undefined);
  assert.equal(fs.readdirSync(path.join(p.folders[0].path, 'Inbox')).length, 1);
});

test('w11680: a computer that is offline or does not answer is named, not guessed', async (t) => {
  const p = fleet(t, { retention: ON });
  const { file } = await p.copy('old.zip');
  p.later();
  await p.files.list();
  p.online.on = false;
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  assert.deepEqual((await p.files.list()).notAsked, { biscuit: 'offline' });
  p.online.on = true;
  p.hook.ask = () => {
    throw new Error('no answer within 120 s');
  };
  assert.deepEqual((await p.files.list()).notAsked, { biscuit: 'no answer within 120 s' });
  assert.ok(fs.existsSync(file));
});

test('w11680: the computer removes only a listed file of its own two places: no path, link, main clone or place outside its root', async (t) => {
  const p = fleet(t);
  const { file, a } = await p.copy('old.zip');
  const name = path.basename(file);
  const [row] = (await p.computer.answer({})).files;
  const no = async (over: object, why: RegExp) => {
    const r = (await p.computer.answer({ remove: { ...row, sha256: a.sha256, ...over } })).removed!;
    assert.ok('kept' in r, JSON.stringify(over));
    assert.match(r.kept, why);
    assert.ok(fs.existsSync(file));
  };
  await no({ name: `../${name}` }, /not a file name/);
  await no({ name: '.gitignore' }, /not a file name/);
  await no({ folder: '../slot1' }, /not one folder/);
  await no({ place: 'review' }, /not a place/);
  await no({ bytes: 61 }, /not the file that was listed/);
  await no({ changedMs: row.changedMs - 1 }, /not the file that was listed/);
  await no({ sha256: createHash('sha256').update('x').digest('hex') }, /content/);
  await no({ place: 'fixture', folder: '', name: FIX, sha256: undefined }, /content was not named/);

  const outside = path.join(p.root, 'person');
  fs.mkdirSync(path.join(outside, 'Inbox'), { recursive: true });
  fs.copyFileSync(file, path.join(outside, 'Inbox', name));
  p.folders.push({ id: 'out', path: outside });
  fs.mkdirSync(path.join(p.repo, 'Inbox'));
  fs.copyFileSync(file, path.join(p.repo, 'Inbox', name));
  p.folders.push({ id: 'main', path: p.repo });
  if (process.platform !== 'win32') {
    fs.symlinkSync(file, path.join(path.dirname(file), 'att_aaaaaaaaaaaa-link.zip'));
    fs.mkdirSync(path.join(p.worker, 'sandboxes', 'slot2'));
    fs.symlinkSync(path.join(outside, 'Inbox'), path.join(p.worker, 'sandboxes', 'slot2', 'Inbox'));
    p.folders.push({ id: 'slot2', path: path.join(p.worker, 'sandboxes', 'slot2') });
  }
  const l = await p.computer.answer({});
  assert.deepEqual(l.files.map((f) => f.name), [name]);
  assert.ok(l.unread.some((u) => /^out.*outside the worker install folder/.test(u)) && l.unread.some((u) => /^main.*main clone/.test(u)));
  await no({ folder: 'out' }, /outside/);
  await no({ folder: 'main' }, /main clone/);
  assert.ok(fs.existsSync(path.join(outside, 'Inbox', name)) && fs.existsSync(path.join(p.repo, 'Inbox', name)));
});

test('w11680: an attachment sent again while a batch runs is kept, though the computer kept its old copy', async (t) => {
  const p = fleet(t, { retention: ON });
  const one = await p.copy('a.zip');
  const two = await p.copy('b.zip');
  p.later();
  await p.files.list();
  let first = true;
  p.hook.ask = (r) => {
    if (!r.remove || !first) return;
    first = false;
    const other = r.remove.name.startsWith(one.a.id) ? two : one;
    p.use.work = [{ id: 'w9', status: 'open', sessionIds: [], text: other.a.id, updatedAt: new Date(p.clock.now).toISOString() }];
  };
  assert.deepEqual(await p.files.batch(), { files: 1, bytes: 60 });
  assert.equal([one.file, two.file].filter((f) => fs.existsSync(f)).length, 1);
});

test('w11680: an order that waited too long is not carried out: the portal has given up on it', async (t) => {
  const p = fleet(t);
  const { file, a } = await p.copy('old.zip');
  const [row] = (await p.computer.answer({})).files;
  const slow = p.computer.answer({});
  const order = p.computer.answer({ remove: { ...row, sha256: a.sha256 } });
  p.ticks.now += 91_000;
  await slow;
  assert.deepEqual((await order).removed, { kept: 'the order came too long ago' });
  assert.ok(fs.existsSync(file));
});

test('w11680: a copy edited to the same size is kept after the portal removed its own, and so is one whose content was not noted', async (t) => {
  const p = fleet(t, { retention: { ...ON, delete: true } });
  const { a, file } = await p.copy('old.zip');
  fs.writeFileSync(file, Buffer.alloc(60, 7));
  p.later();
  fs.utimesSync(p.attachments.blobPath(a.sha256), new Date(T0), new Date(T0));
  await p.large.list();
  await p.large.batch();
  const gone = p.attachments.removedByRule(a.id)! as { sha256?: string };
  assert.equal(gone.sha256, a.sha256);
  await p.files.list();
  assert.deepEqual(await p.files.batch(), { files: 0, bytes: 0 });
  delete gone.sha256;
  assert.deepEqual(await p.kept(), ['the portal removed it without noting its content']);
  assert.ok(fs.existsSync(file));
});

test('w11680: a removal log that cannot be written removes nothing', async (t) => {
  const p = fleet(t, { retention: ON });
  const { file } = await p.copy('old.zip');
  p.later();
  await p.files.list();
  fs.mkdirSync(p.files.removedFile);
  await assert.rejects(p.files.batch());
  assert.ok(fs.existsSync(file));
});

test('w11680: with real git: a name in a script marked binary counts, a failed fetch or a missing object is not known', async (t) => {
  const p = fleet(t);
  await p.fixture();
  const from = path.join(p.root, 'origin');
  const clone = path.join(p.root, 'clone');
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  fs.mkdirSync(path.join(from, 'scripts', 'nightly'), { recursive: true });
  run(from, 'init', '-q', '-b', 'master');
  const put = (text: string) => {
    fs.writeFileSync(path.join(from, 'scripts', 'nightly', 'a.json'), text);
    fs.writeFileSync(path.join(from, '.gitattributes'), '*.json binary\n');
    run(from, 'add', '-A');
    run(from, 'commit', '-qm', 'x');
  };
  put('{"save": "lab:other.zip"}\n');
  execFileSync('git', ['clone', '-q', '--no-hardlinks', from, clone], { stdio: 'ignore' });
  const c = new OnComputer({
    root: p.worker,
    folders: () => [],
    repoPath: clone,
    git: async (args) => {
      const r = spawnSync('git', ['-C', clone, ...args], { encoding: 'utf8' });
      return { code: r.status!, out: r.stdout, err: r.stderr };
    },
    log: () => {},
    onDriveC: () => false,
  });
  const named = async () => (await c.answer({ fixtures: true })).files[0].named;
  assert.equal(await named(), undefined, 'never fetched since it was cloned');
  run(clone, 'fetch', '-q', 'origin');
  assert.equal(await named(), false);
  put(`{"save": "lab:${FIX}"}\n`);
  run(clone, 'fetch', '-q', 'origin');
  assert.equal(await named(), true);
  put('{"save": "lab:third.zip"}\n');
  run(clone, 'fetch', '-q', 'origin');
  assert.equal(await named(), false);
  execFileSync('git', ['clone', '-q', '--no-hardlinks', from, path.join(p.root, 'elsewhere')], { stdio: 'ignore' });
  const blob = run(clone, 'rev-parse', 'origin/master:scripts/nightly/a.json');
  const object = path.join(clone, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  if (fs.existsSync(object)) {
    fs.renameSync(object, `${object}.away`);
    assert.equal(await named(), undefined, 'a script could not be read');
    fs.renameSync(`${object}.away`, object);
  }
  run(clone, 'fetch', '-q', p.root + '/elsewhere', 'master');
  assert.equal(await named(), undefined, 'the last fetch was from another folder');
  run(clone, 'fetch', '-q', 'origin');
  assert.equal(await named(), false);
  fs.renameSync(from, `${from}-gone`);
  spawnSync('git', ['-C', clone, 'fetch', '-q', 'origin']);
  assert.equal(await named(), undefined, 'the last fetch failed');
});
