// w11547: a real split, both sides grown since, and the way back.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { H4_REPORT, applyH4Split } from './h4FinalFactoryCell.ts';
import { tmpDir } from './testTmp.ts';
import { H4JoinRefusal, joinH4Cell, undoH4Join } from './h4Join.ts';
import { SCRUB_MARKER } from './scrubSecrets.ts';
import { Vault } from './vault.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';

let base: string;
let hub: string;
let cell: string;
let keyFile: string;

const put = (root: string, rel: string, v: unknown) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v));
};
const text = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const get = (root: string, rel: string) => JSON.parse(text(root, rel));
const edit = (root: string, rel: string, f: (v: any) => void) => {
  const v = get(root, rel);
  f(v);
  put(root, rel, v);
};
const vaultAt = (root: string) => new Vault({ file: path.join(root, 'data', 'vault.json'), key: () => ({ file: keyFile }) });

/** Every file under a root with its content's hash; the join's own folders apart. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.h4-join-')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out[r] = createHash('sha256').update(fs.readFileSync(path.join(d, e.name))).digest('hex');
    }
  };
  walk(root, '');
  return out;
}

const line = (seq: number, t: number, x: string) => `${JSON.stringify({ seq, t, x })}\n`;

function history(file: string, prs: string[], runs: string[]) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS ci_prs(pr TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, key TEXT UNIQUE);');
  for (const p of prs) db.prepare('INSERT INTO ci_prs VALUES (?)').run(p);
  for (const r of runs) db.prepare('INSERT INTO runs(key) VALUES (?)').run(r);
  db.close();
}

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11547-'));
  hub = path.join(base, 'hub');
  cell = path.join(hub, 'projects', 'final-factory');
  keyFile = path.join(base, 'vault.key');
  fs.writeFileSync(keyFile, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
  put(hub, `data/${W8945_REPORT}`, '# done\n');
  put(hub, `data/${SCRUB_MARKER}`, '{"done":true}');
  put(hub, 'config/config.json', {
    port: 7410, publicUrl: 'https://hub.example', dataDir: path.join(hub, 'data'), sandboxRoot: path.join(hub, 'sandboxes'), standingRoot: path.join(hub, 'agents'),
    review: { root: path.join(hub, 'review') }, repo: { url: '', basePath: path.join(hub, 'base') }, limits: { a: 1 }, providers: { ffbox: { enabled: true } },
  });
  put(hub, 'data/projects.json', { projects: [{ id: 'other' }] });
  put(hub, 'data/work.json', {
    seq: 100,
    items: [
      { id: 'w90', title: 'portal', status: 'active', ledger: 'portal', sessionIds: ['s-hub', 's-both'], notes: [], log: [] },
      { id: 'w91', title: 'game', status: 'active', sessionIds: ['s-ff', 's-both'], notes: [], log: [] },
    ],
  });
  put(hub, 'data/state.json', {
    orchestratorId: 's-disp',
    sandboxes: [],
    sessions: [{ id: 's-disp', kind: 'orchestrator', orchestratorRole: 'dispatcher' }, { id: 's-hub', kind: 'worker' }, { id: 's-ff', kind: 'worker' }, { id: 's-both', kind: 'worker' }],
    standingAgents: [{ id: 'sa', name: 'x' }],
    delegations: [],
    machines: [{ id: 'beast', online: true, ssh: { host: '100.1.2.3', user: 'ben' } }],
    settings: { heartbeatMinutes: 15 },
  });
  put(hub, 'data/timers.json', { timers: [] });
  put(hub, 'data/wakes.json', {});
  put(hub, 'data/spend.json', { requests: { w90: { usd: 1 }, w91: { usd: 2 } }, sessions: { 's-both': { usd: 10 } } });
  put(hub, 'data/spend-days.json', { '2026-12-24': 100 });
  put(hub, 'data/usage.json', { a: 1 });
  put(hub, 'data/api-keys.json', [{ name: 'nightly', sha256: 'b'.repeat(64), createdAt: '2026-12-01T00:00:00Z', scope: 'nightly' }]);
  put(hub, 'data/transcripts/s-both.jsonl', line(1, 1000, 'shared'));
  put(hub, 'data/transcripts/s-ff.jsonl', line(1, 1000, 'ff'));
  put(hub, 'data/orchestrator-memory/notes.md', 'one\n');
  put(hub, 'agents/sa/file.md', 'agent\n');
  history(path.join(hub, 'data', 'test-history.db'), ['1'], ['a']);
  const v = vaultAt(hub);
  v.add({ name: 'claude-ben', kind: 'claude', value: `sk-ant-oat01-${'a'.repeat(80)}`, owner: 'ben' });
  v.add({ name: 'steam', kind: 'env', env: 'FFSTEAM_PASSWORD', value: 'steam-secret', owner: 'ben' });

  assert.deepEqual((await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' })).problems, []);
  // Everything below happens after the split.
  const past = new Date(Date.now() - 60_000);
  for (const root of [hub]) for (const rel of Object.keys(tree(root))) fs.utimesSync(path.join(root, rel), past, past);
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

/** Both portals went on: the same next numbers on both, and every kind of file. */
function grow() {
  edit(hub, 'data/work.json', (w) => {
    w.seq = 102;
    w.items.push({ id: 'w101', title: 'hub new', status: 'active', ledger: 'portal', sessionIds: ['s-hub'], notes: [{ at: 1, text: 'about w101' }], log: [] }, { id: 'w102', title: 'hub second', status: 'active', sessionIds: [], notes: [], log: [] });
    w.items[0].notes.push({ at: 1, text: 'hub note' });
  });
  edit(cell, 'data/work.json', (w) => {
    w.seq = 103;
    w.items.push(
      { id: 'w101', title: 'cell new', status: 'active', sessionIds: ['s-new'], notes: [{ at: 1, text: 'w101 follows w103; branch w101-belts; see r1' }], log: [] },
      { id: 'w103', title: 'cell third', status: 'active', after: ['w101'], sessionIds: [], notes: [], log: [] },
    );
    w.items.find((x: any) => x.id === 'w91').status = 'done';
  });
  edit(cell, 'data/state.json', (s) => {
    s.sessions.push({ id: 's-new', kind: 'worker', workId: 'w101', cwd: path.join(cell, 'agents', 'sa') });
    s.standingAgents[0].name = 'renamed on the cell';
  });
  edit(hub, 'data/state.json', (s) => {
    s.settings.heartbeatMinutes = 30;
  });
  put(hub, 'data/reports/r1/report.json', { id: 'r1', workId: 'w101', title: 'h' });
  put(cell, 'data/reports/r1/report.json', { id: 'r1', workId: 'w101', title: 'c' });
  put(cell, 'data/reports/r1/v1.md', 'Report r1 of w101.\n');
  put(hub, 'data/reports/seq.json', { seq: 1 });
  put(cell, 'data/reports/seq.json', { seq: 1 });
  edit(hub, 'data/spend.json', (s) => {
    s.sessions['s-both'].usd = 11;
    s.requests.w101 = { usd: 1 };
  });
  edit(cell, 'data/spend.json', (s) => {
    s.sessions['s-both'].usd = 15;
    s.requests.w101 = { usd: 7 };
  });
  edit(hub, 'data/spend-days.json', (d) => void (d['2026-12-25'] = 3));
  put(cell, 'data/spend-days.json', { ...get(cell, 'data/spend-days.json'), '2026-12-25': 4 });
  put(hub, 'data/transcripts/s-both.jsonl', line(1, 1000, 'shared') + line(2, 3000, 'hub'));
  fs.rmSync(path.join(cell, 'data/transcripts/s-both.jsonl'));
  put(cell, 'data/transcripts/s-both.jsonl.gz', zlib.gzipSync(line(1, 1000, 'shared') + line(2, 2000, 'cell')));
  put(cell, 'data/transcripts/s-new.jsonl', line(1, 5000, 'new'));
  put(cell, 'data/orchestrator-memory/notes.md', 'one\ncell, for w101\n');
  put(hub, 'data/orchestrator-memory/notes.md', 'one\nhub\n');
  put(cell, 'review/a/clip.txt', 'clip of w101');
  put(cell, 'agents/sa/file.md', 'agent grew\n');
  put(cell, `home/.claude/projects/${path.join(cell, 'agents', 'sa').replace(/[^A-Za-z0-9]/g, '-')}/s-new.jsonl`, '{"type":"user"}\n');
  put(cell, 'data/spend-turns/beast.jsonl', '{"at":2,"workId":"w101"}\n');
  put(hub, 'data/spend-turns/beast.jsonl', '{"at":1,"workId":"w101"}\n');
  history(path.join(hub, 'data', 'test-history.db'), ['2'], ['h']);
  history(path.join(cell, 'data', 'test-history.db'), ['3'], ['c']);
  vaultAt(cell).add({ name: 'new-on-cell', kind: 'env', env: 'X_TOKEN', value: 'cell-secret', owner: 'ben' });
  vaultAt(hub).add({ name: 'new-on-hub', kind: 'env', env: 'Y_TOKEN', value: 'hub-secret', owner: 'ben' });
  edit(cell, 'config/config.json', (c) => void (c.limits = { a: 2 }));
}

const refusesUnchanged = (re: RegExp) => {
  const was = tree(hub);
  assert.throws(() => joinH4Cell(hub, cell), (e: Error) => e instanceof H4JoinRefusal && re.test(e.message));
  assert.deepEqual(tree(hub), was, 'a refusal changes nothing');
  assert.deepEqual(fs.readdirSync(hub).filter((d) => d.startsWith('.h4-join-')), [], 'and leaves nothing behind');
};

describe('w11547: joining the hub and the Final Factory cell again', () => {
  it('keeps both sides’ requests, reports and growth, and every link of the renumbered ones', () => {
    grow();
    const cellWas = tree(cell);
    const r = joinH4Cell(hub, cell);
    assert.deepEqual(r.renumbered, { requests: [{ from: 'w101', to: 'w104' }], reports: [{ from: 'r1', to: 'r2' }] });
    assert.deepEqual(tree(cell), cellWas, 'the cell is only read');

    const w = get(hub, 'data/work.json');
    const by = Object.fromEntries(w.items.map((x: any) => [x.id, x]));
    assert.deepEqual(w.items.map((x: any) => x.id), ['w90', 'w91', 'w101', 'w102', 'w103', 'w104']);
    assert.equal(w.seq, 104);
    assert.equal(by.w101.title, 'hub new');
    assert.equal(by.w101.notes[0].text, 'about w101');
    assert.equal(by.w102.ledger, 'portal', 'what the hub filed since stays portal work');
    assert.equal(by.w104.title, 'cell new');
    assert.equal(by.w104.notes[0].text, 'w104 follows w103; branch w101-belts; see r2');
    assert.match(by.w104.log.at(-1), /renumbered from w101/);
    assert.deepEqual(by.w103.after, ['w104']);
    assert.equal(by.w91.status, 'done');
    assert.equal(by.w90.notes[0].text, 'hub note');

    const s = get(hub, 'data/state.json');
    assert.equal(s.sessions.find((x: any) => x.id === 's-new').workId, 'w104');
    assert.equal(s.sessions.find((x: any) => x.id === 's-new').cwd, path.join(hub, 'agents', 'sa'));
    assert.equal(s.standingAgents[0].name, 'renamed on the cell');
    assert.equal(s.settings.heartbeatMinutes, 30);
    assert.equal(s.machines[0].ssh.host, '100.1.2.3');
    assert.equal(s.orchestratorId, 's-disp');

    assert.deepEqual(get(hub, 'data/reports/r1/report.json'), { id: 'r1', workId: 'w101', title: 'h' });
    assert.deepEqual(get(hub, 'data/reports/r2/report.json'), { id: 'r2', workId: 'w104', title: 'c' });
    assert.equal(text(hub, 'data/reports/r2/v1.md'), 'Report r2 of w104.\n');
    assert.equal(get(hub, 'data/reports/seq.json').seq, 2);

    const spend = get(hub, 'data/spend.json');
    assert.equal(spend.sessions['s-both'].usd, 16, '10 before, 1 on the hub, 5 on the cell');
    assert.deepEqual([spend.requests.w101.usd, spend.requests.w104.usd, spend.requests.w91.usd], [1, 7, 2]);
    assert.deepEqual(get(hub, 'data/spend-days.json'), { '2026-12-24': 100, '2026-12-25': 7 });

    const both = text(hub, 'data/transcripts/s-both.jsonl').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(both.map((e) => [e.seq, e.x]), [[1, 'shared'], [2, 'cell'], [3, 'hub']]);
    assert.ok(fs.existsSync(path.join(hub, 'data/transcripts/s-new.jsonl')));
    assert.deepEqual(text(hub, 'data/orchestrator-memory/notes.md').trim().split('\n').sort(), ['cell, for w104', 'hub', 'one']);
    assert.equal(text(hub, 'review/a/clip.txt'), 'clip of w104');
    assert.equal(text(hub, 'agents/sa/file.md'), 'agent grew\n');
    assert.ok(fs.existsSync(path.join(hub, `home/.claude/projects/${path.join(hub, 'agents', 'sa').replace(/[^A-Za-z0-9]/g, '-')}/s-new.jsonl`)));
    assert.equal(text(hub, 'data/spend-turns/beast.jsonl'), '{"at":1,"workId":"w101"}\n{"at":2,"workId":"w104"}\n');

    const db = new DatabaseSync(path.join(hub, 'data/test-history.db'));
    assert.deepEqual((db.prepare('SELECT pr FROM ci_prs ORDER BY pr').all() as any[]).map((x) => x.pr), ['1', '2', '3']);
    db.close();
    assert.ok(r.conflicts.some((c) => /1 test runs only the hub/.test(c)));

    const v = vaultAt(hub);
    assert.deepEqual(['steam', 'new-on-cell', 'new-on-hub'].map((n) => v.reveal(n)), ['steam-secret', 'cell-secret', 'hub-secret']);

    const cfg = get(hub, 'config/config.json');
    assert.equal(cfg.port, 7410);
    assert.equal(cfg.publicUrl, 'https://hub.example');
    assert.equal(cfg.dataDir, path.join(hub, 'data'));
    assert.equal(cfg.review.root, path.join(hub, 'review'));
    assert.equal(cfg.cellMode, undefined);
    assert.deepEqual(cfg.limits, { a: 2 });
    assert.equal(cfg.providers.ffbox.enabled, true, 'FFBox is back on');
    assert.equal(cfg.hub.finalFactoryCell, false);
    assert.deepEqual(r.configFromCell, ['limits']);
    assert.deepEqual(get(hub, 'data/projects.json').projects.map((p: any) => p.id), ['other']);
    assert.ok(!fs.existsSync(path.join(hub, 'data', H4_REPORT)));

    const said = JSON.stringify(r);
    for (const secret of ['cell new', 'hub new', 'cell-secret', 'hub-secret', 'steam-secret']) assert.ok(!said.includes(secret), 'the report never holds contents');
  });

  it('a report copied back from the cell (w11551) stays one report', () => {
    const r9 = { id: 'r9', workId: 'w90', title: 'back', createdAt: '2026-12-01T00:00:00Z', history: [{ n: 1, at: '2026-12-01T00:00:00Z' }] };
    for (const root of [hub, cell]) {
      put(root, 'data/reports/r9/report.json', r9);
      put(root, 'data/reports/r9/rev-1.md', 'Text.\n');
      put(root, 'data/reports/seq.json', { seq: 9 });
    }
    const r = joinH4Cell(hub, cell);
    assert.deepEqual(r.renumbered.reports, []);
    assert.deepEqual(fs.readdirSync(path.join(hub, 'data/reports')).sort(), ['r9', 'seq.json']);
    assert.deepEqual(get(hub, 'data/reports/r9/report.json'), r9);
  });

  it('two vault entries added under one name both stay, and a value both sides hold stays once', () => {
    vaultAt(hub).add({ name: 'tok', kind: 'env', env: 'A_TOKEN', value: 'value-one', owner: 'ben' });
    vaultAt(cell).add({ name: 'tok', kind: 'env', env: 'A_TOKEN', value: 'value-two', owner: 'ben' });
    joinH4Cell(hub, cell);
    const v = vaultAt(hub);
    assert.deepEqual([v.reveal('tok'), v.reveal('tok-cell')], ['value-one', 'value-two']);
    assert.equal(v.list().filter((e) => e.name.startsWith('claude-ben')).length, 1);
  });

  it('w11590: the split skips a block another project has; joining a cell that filed nothing leaves the counter, one that did goes on after it', async () => {
    for (const filed of [false, true]) {
      const root = tmpDir('w11590-join-');
      const [hub, cell] = [path.join(root, 'hub'), path.join(root, 'cell')];
      put(hub, 'config/config.json', { project: { name: 'Final Factory' } });
      put(hub, 'data/projects.json', { projects: [{ id: 'other', requestNumbers: { from: 100_000, to: 199_999 } }] });
      put(hub, 'data/work.json', { seq: 9000, items: [] });
      put(hub, 'data/state.json', { machines: [], sandboxes: [], sessions: [], settings: {} });
      put(hub, 'data/w8945-portal-ledger.md', '# Report');
      const r = await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
      assert.deepEqual(r.problems, []);
      assert.equal(get(cell, 'data/work.json').seq, 199_999);
      if (filed) edit(cell, 'data/work.json', (w) => void (w.seq = 200_003));
      joinH4Cell(hub, cell);
      assert.equal(get(hub, 'data/work.json').seq, filed ? 200_003 : 9000);
    }
  });

  it('refuses, changing nothing, whenever it cannot join safely', () => {
    grow();
    const file = (root: string, rel: string, now: string | undefined, re: RegExp) => {
      const f = path.join(root, rel);
      const was = fs.existsSync(f) ? fs.readFileSync(f) : undefined;
      if (now === undefined) fs.rmSync(f);
      else put(root, rel, now);
      refusesUnchanged(re);
      if (was) fs.writeFileSync(f, was);
      else fs.rmSync(f);
    };
    file(hub, 'data/alive.json', '{}', /running/);
    file(cell, 'data/alive.json', '{}', /running/);
    file(cell, 'data/work.json', '{"seq": 1', /cell's work\.json cannot be read/);
    file(cell, 'data/spend.json', 'x', /cell's spend\.json cannot be read/);
    file(cell, 'data/vault.json', undefined, /vault\.json is missing/);
    file(cell, 'data/work.json', JSON.stringify({ seq: 5, items: [] }), /counter \(5\) is below/);
    file(cell, 'data/transcripts/s-both.jsonl.gz', 'not gzip', /compressed transcript/);
    file(cell, 'data/test-history.db', 'not a database at all, but long enough to be read as one'.repeat(20), /test-history\.db cannot be joined/);
    file(cell, 'data/timers.json', undefined, /cell's timers\.json is missing/);
    file(hub, 'data/spend.json', undefined, /hub's spend\.json is missing/);

    fs.renameSync(path.join(cell, 'data/work.json'), path.join(cell, 'data/work.json.1'));
    refusesUnchanged(/older generation/);
    fs.renameSync(path.join(cell, 'data/work.json.1'), path.join(cell, 'data/work.json'));

    const projects = text(hub, 'data/projects.json');
    edit(hub, 'data/projects.json', (p) => void (p.projects.find((x: any) => x.id === 'final-factory').machines = { biscuit: {} }));
    refusesUnchanged(/assigned to the Final Factory project \(biscuit\)/);
    edit(hub, 'data/projects.json', (p) => void (p.projects.find((x: any) => x.id === 'final-factory').machines = { biscuit: {}, m3: { cap: 3, reserve: 1, profile: 'full', pendingAssign: true } }));
    refusesUnchanged(/assigned to the Final Factory project \(biscuit\)/);
    put(hub, 'data/projects.json', projects);

    const config = text(hub, 'config/config.json');
    edit(hub, 'config/config.json', (c) => void (c.review.root = '/elsewhere'));
    refusesUnchanged(/keeps that folder at \/elsewhere/);
    put(hub, 'config/config.json', config);

    const work = text(hub, 'data/work.json');
    edit(hub, 'data/work.json', (w) => void w.items.push({ id: 'w91', title: 'again', ledger: 'portal' }));
    refusesUnchanged(/before the split are in both ledgers: w91/);
    put(hub, 'data/work.json', work);

    fs.renameSync(path.join(hub, 'data/backups'), path.join(hub, 'data/moved'));
    refusesUnchanged(/split's own backup/);
    fs.renameSync(path.join(hub, 'data/moved'), path.join(hub, 'data/backups'));

    // A copy taken while the portals write: the rehearsal says so and goes on.
    const both = path.join(base, 'copy');
    fs.cpSync(hub, both, { recursive: true, preserveTimestamps: true });
    put(cell, 'data/alive.json', '{}');
    fs.writeFileSync(path.join(both, 'projects/final-factory/data/test-history.db'), 'torn'.repeat(400));
    assert.ok(joinH4Cell(both, path.join(both, 'projects/final-factory'), { onCopy: true }).conflicts.some((c) => /test-history\.db: not tried/.test(c)));
    fs.rmSync(path.join(cell, 'data/alive.json'));

    joinH4Cell(hub, cell);
    assert.throws(() => joinH4Cell(hub, cell), /no split to take back/, 'a second rollback finds nothing to do');
  });

  it('killed at any point, the next run ends with exactly what an undisturbed one does', () => {
    grow();
    const now = '2026-12-26T10:00:00.000Z';
    const saved = path.join(base, 'saved');
    fs.cpSync(hub, saved, { recursive: true, preserveTimestamps: true });
    let steps = 0;
    joinH4Cell(hub, cell, { now: new Date(now), onStep: (_n, total) => (steps = total) });
    const whole = tree(hub);
    assert.ok(steps > 20);
    for (const at of [1, 5, Math.floor(steps / 2), steps - 1, steps]) {
      fs.rmSync(hub, { recursive: true });
      fs.cpSync(saved, hub, { recursive: true, preserveTimestamps: true });
      const was = tree(hub);
      const script = `import { joinH4Cell } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'h4Join.ts')).href)};
        joinH4Cell(${JSON.stringify(hub)}, ${JSON.stringify(cell)}, { now: new Date(${JSON.stringify(now)}), onStep: (n) => { if (n === ${at}) process.kill(process.pid, 'SIGKILL'); } });`;
      const p = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
      // Windows has no signals: a process that kills itself so ends with code 1 and says nothing.
      if (process.platform === 'win32') assert.deepEqual([p.status, p.stderr], [1, '']);
      else assert.equal(p.signal, 'SIGKILL', p.stderr);
      assert.notDeepEqual(tree(hub), was, `step ${at} had changed something`);
      joinH4Cell(hub, cell, { now: new Date(now) });
      assert.deepEqual(tree(hub), whole, `killed after step ${at} of ${steps}`);
    }
  });

  it('is taken back whole by the caller’s hard-link snapshot and its own journal', () => {
    grow();
    const was = tree(hub);
    const snapshot = path.join(base, 'undo');
    const link = (from: string, to: string) => {
      fs.mkdirSync(to, { recursive: true });
      for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        if (e.isDirectory()) link(path.join(from, e.name), path.join(to, e.name));
        else fs.linkSync(path.join(from, e.name), path.join(to, e.name));
      }
    };
    for (const d of ['config', 'data']) link(path.join(hub, d), path.join(snapshot, d));
    joinH4Cell(hub, cell, { snapshot });
    assert.notDeepEqual(tree(hub), was);
    for (const d of ['config', 'data']) {
      fs.renameSync(path.join(hub, d), path.join(base, `${d}.failed`));
      fs.renameSync(path.join(snapshot, d), path.join(hub, d));
    }
    assert.equal(undoH4Join(hub, '/another/snapshot'), 0, 'another run’s join is left alone');
    assert.ok(undoH4Join(hub, snapshot) > 0);
    assert.deepEqual(tree(hub), was);
    assert.equal(undoH4Join(hub, snapshot), 0);
  });

  it('keeps every file it replaced', () => {
    grow();
    const was = tree(hub);
    const r = joinH4Cell(hub, cell);
    const now = tree(hub);
    const kept = tree(path.join(hub, r.kept));
    for (const [rel, sha] of Object.entries(was)) if (now[rel] !== sha) assert.equal(kept[rel], sha, rel);
  });
});
