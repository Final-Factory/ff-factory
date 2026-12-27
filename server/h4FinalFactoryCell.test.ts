import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkState } from './store.ts';
import { SCRUB_MARKER } from './scrubSecrets.ts';
import { Vault } from './vault.ts';
import { H4_REPORT, applyH4Split, h4CountsProblem, planH4Split } from './h4FinalFactoryCell.ts';
import { joinH4Cell } from './h4Join.ts';
import { ReportStore } from './reports.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFixture(hubRoot: string) {
  const data = path.join(hubRoot, 'data');
  const cfgDir = path.join(hubRoot, 'config');
  const secrets = path.join(hubRoot, 'secrets');
  fs.mkdirSync(path.join(data, 'transcripts'), { recursive: true });
  fs.mkdirSync(path.join(data, 'orchestrator-memory', 'portal-person-ben'), { recursive: true });
  fs.mkdirSync(path.join(data, 'orchestrator-memory', 'person-ben'), { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(secrets, { recursive: true });

  // H3 marker
  fs.writeFileSync(path.join(data, W8945_REPORT), '# w8945 done\n');
  fs.writeFileSync(path.join(data, SCRUB_MARKER), '{"done":true}');
  fs.writeFileSync(path.join(data, 'claude-lending.json'), JSON.stringify({ choices: { ben: { wingman: true } } }, null, 2));
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ port: 8787, publicUrl: 'https://hub.example', repo: { url: '', basePath: path.join(hubRoot, 'base') }, providers: { ffbox: { enabled: true } } }, null, 2));

  // Real sealed vault with a real key (claude, env, antigravity)
  const keyFile = path.join(hubRoot, 'vault.key');
  fs.writeFileSync(keyFile, randomBytes(32).toString('base64') + '\n', { mode: 0o600 });
  const vault = new Vault({ file: path.join(data, 'vault.json'), key: () => ({ file: keyFile }) });
  const claudeTok = 'sk-ant-oat01-' + 'a'.repeat(80);
  vault.add({ name: 'claude-ben', kind: 'claude', value: claudeTok, owner: 'ben' });
  vault.add({ name: 'steam-build', kind: 'env', env: 'FFSTEAM_PASSWORD', value: 'steam-password-secret', owner: 'ben' });
  const agyBundle = JSON.stringify({ v: 1, files: { '.gemini/oauth.json': Buffer.from('google-refresh-token').toString('base64') } });
  vault.add({ name: 'agy-ben', kind: 'antigravity', value: agyBundle, owner: 'ben' });

  // Work items: 2 portal, 2 game; includes historical pruned session ref + cross-ledger ops ref
  fs.writeFileSync(
    path.join(data, 'work.json'),
    JSON.stringify({
      seq: 9000,
      items: [
        { id: 'w8946', title: 'H4 portal work', status: 'active', ledger: 'portal', sessionIds: ['s-hub-w1', 's-pruned-old'], notes: [{ text: 'n1' }], log: ['l1'] },
        { id: 'w8950', title: 'Game bug fix', status: 'active', sessionIds: ['s-ff-w1', 's-ops'], notes: [{ text: 'n2' }, { text: 'n3' }], log: ['l2', 'l3'] },
        { id: 'w8951', title: 'Shared historical', status: 'done', sessionIds: ['s-shared'], notes: [], log: [] },
        { id: 'w8952', title: 'Portal shared', status: 'done', ledger: 'portal', sessionIds: ['s-shared'], notes: [], log: [] },
      ],
    }),
  );

  // Real state.json schema (server/store.ts Persisted: arrays of records with .id, kind: 'orchestrator' with orchestratorRole/portal)
  fs.writeFileSync(
    path.join(data, 'state.json'),
    JSON.stringify({
      orchestratorId: 's-disp',
      sandboxes: [{ id: 'sb1' }],
      sessions: [
        { id: 's-ops', kind: 'ops' },
        { id: 's-p-hub', kind: 'orchestrator', orchestratorRole: 'personal', portal: true },
        { id: 's-p-ff', kind: 'orchestrator', orchestratorRole: 'personal' },
        { id: 's-disp', kind: 'orchestrator', orchestratorRole: 'dispatcher' },
        { id: 's-stand', kind: 'standing' },
        { id: 's-hub-w1', kind: 'worker' },
        { id: 's-ff-w1', kind: 'worker' },
        { id: 's-shared', kind: 'worker' },
      ],
      standingAgents: [{ id: 'sa1' }],
      delegations: [
        { id: 'del-hub', workId: 'w8946' },
        { id: 'del-ff', workId: 'w8950' },
      ],
      machines: [{ id: 'beast', online: true, ssh: { host: '100.1.2.3', user: 'ben' }, ciRunners: { at: '2026-12-25T22:06:11Z', runners: [] }, ciRunnerCounts: {}, runnerHold: { why: 'h' } }],
      settings: { heartbeatMinutes: 15, dismissedEvents: ['e1'] },
    }),
  );

  // Transcripts: plain .jsonl plus compressed .jsonl.gz and .jsonl.gz.tail
  for (const sid of ['s-ops', 's-p-hub', 's-p-ff', 's-disp', 's-stand', 's-ff-w1', 's-shared']) {
    fs.writeFileSync(path.join(data, 'transcripts', `${sid}.jsonl`), `{"sid":"${sid}"}\n`);
  }
  fs.writeFileSync(path.join(data, 'transcripts', 's-hub-w1.jsonl.gz'), 'gz-stub');
  fs.writeFileSync(path.join(data, 'transcripts', 's-hub-w1.jsonl.gz.tail'), 'tail-stub');

  // Timers (real TimerRecord.owner) & wakes
  fs.writeFileSync(path.join(data, 'timers.json'), JSON.stringify({ timers: [{ id: 't1', owner: 's-p-hub' }, { id: 't2', owner: 's-p-ff' }] }));
  fs.writeFileSync(path.join(data, 'wakes.json'), JSON.stringify({ 's-hub-w1': { at: 1 }, 's-ff-w1': { at: 2 } }));

  // Reports r1 to r4, filed by the real store (w11551: a file no report has was made up here, and read by the split).
  const reports = new ReportStore(data);
  for (const [id, title] of [['w8946', 'H4'], ['w8950', 'Game'], ['w1', 'FF Factory: closed long ago'], ['w2', 'Belts, closed long ago']]) {
    reports.file({ title: `About ${id}`, kind: 'investigation', body: `Text of ${id}.` }, { id, title, requesters: [] }, undefined);
  }

  // API keys: 1 user MCP key + 1 nightly scoped key
  fs.writeFileSync(
    path.join(data, 'api-keys.json'),
    JSON.stringify([
      { name: 'ben-mcp', sha256: 'a'.repeat(64), createdAt: '2026-12-01T00:00:00Z', user: 'ben' },
      { name: 'nightly', sha256: 'b'.repeat(64), createdAt: '2026-12-01T00:00:00Z', scope: 'nightly' },
    ]),
  );

  return { keyFile };
}

describe('w8946 PR 7: H4 data migration & symmetric rollback (--dry-run / --apply / --join)', () => {
  it('dry-run writes nothing; --apply splits real array-shaped state.json, preserves byte-for-byte vault & agy-ben on hub only, and --join merges back with zero loss', async () => {
    const base = tmpDir('ff-w8946-mig-');
    const hubRoot = path.join(base, 'hub');
    const ffRoot = path.join(base, 'ff-cell');
    try {
      const { keyFile } = makeFixture(hubRoot);
      // The base clone's links stay as git has them (w11565); Windows needs a right to make one.
      fs.mkdirSync(path.join(hubRoot, 'base'), { recursive: true });
      fs.writeFileSync(path.join(hubRoot, 'base', 'CLAUDE.md'), 'x');
      if (process.platform !== 'win32') fs.symlinkSync('CLAUDE.md', path.join(hubRoot, 'base', 'AGENTS.md'));
      const lendingShaBefore = createHash('sha256').update(fs.readFileSync(path.join(hubRoot, 'data', 'claude-lending.json'))).digest('hex');

      // 1. Dry run writes nothing
      const dry = planH4Split(hubRoot, ffRoot, { agyOwner: 'hub' });
      assert.deepEqual(dry.problems, []);
      assert.equal(dry.hub.work, 2);
      assert.equal(dry.ff.work, 2);
      assert.equal(dry.hub.sessions, 4, 'ops + portal personal + hub worker + shared worker');
      assert.equal(dry.ff.sessions, 5, 'ff personal + dispatcher + standing + ff worker + shared worker');
      assert.deepEqual(dry.sharedHistoricalWorkers, ['s-shared']);
      assert.deepEqual(dry.danglingHubSessions, []);
      assert.deepEqual(dry.danglingFfSessions, []);
      assert.deepEqual(dry.preExistingMissingSessions, ['s-pruned-old']);
      assert.equal(dry.hub.timers, 1);
      assert.equal(dry.ff.timers, 1);
      assert.equal(dry.hub.agyEntries, 1);
      assert.equal(dry.ff.agyEntries, 0);
      assert.equal(fs.existsSync(ffRoot), false, 'dry run must not create ffRoot');
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', H4_REPORT)), false, 'dry run must not write H4 marker');

      // w11545: a split that does not say what happens to each computer changes nothing.
      for (const computers of [undefined, 'm9=1/1']) await assert.rejects(() => applyH4Split(hubRoot, ffRoot, { port: 7411, agyOwner: 'hub', onCopy: true, computers }), /computer/);
      assert.equal(fs.existsSync(ffRoot), false);
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', H4_REPORT)), false);

      // 2. Apply split
      const applied = await applyH4Split(hubRoot, ffRoot, { port: 7411, agyOwner: 'hub', onCopy: true, computers: 'beast=12/6' });
      if (process.platform !== 'win32') assert.equal(fs.readlinkSync(path.join(ffRoot, 'base', 'AGENTS.md')), 'CLAUDE.md');
      assert.deepEqual(applied.problems, []);
      const record = JSON.parse(fs.readFileSync(path.join(hubRoot, 'data', 'projects.json'), 'utf8')).projects.find((p: any) => p.id === 'final-factory');
      assert.deepEqual(record.machines, { beast: { cap: 12, reserve: 6, profile: 'full', pendingAssign: true } }, 'queued as full: it connects at its next hello');
      assert.match(fs.readFileSync(path.join(hubRoot, 'data', H4_REPORT), 'utf8'), /Computers queued for the cell: beast 12\/6; left with the portal: none/);
      assert.ok(applied.backupDir && fs.existsSync(applied.backupDir));
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', H4_REPORT)), true);

      // Both hub and ff state.json must pass server/store.ts checkState (arrays of records with .id)
      const hubStateAfter = JSON.parse(fs.readFileSync(path.join(hubRoot, 'data', 'state.json'), 'utf8'));
      const ffStateAfter = JSON.parse(fs.readFileSync(path.join(ffRoot, 'data', 'state.json'), 'utf8'));
      assert.equal(checkState(hubStateAfter), undefined, 'hub state.json must pass checkState');
      assert.equal(checkState(ffStateAfter), undefined, 'ff state.json must pass checkState');
      assert.deepEqual(hubStateAfter.sessions.map((s: any) => s.id).sort(), ['s-hub-w1', 's-ops', 's-p-hub', 's-shared']);
      assert.deepEqual(ffStateAfter.sessions.map((s: any) => s.id).sort(), ['s-disp', 's-ff-w1', 's-p-ff', 's-shared', 's-stand']);
      assert.deepEqual(hubStateAfter.delegations.map((d: any) => d.id), ['del-hub']);
      assert.deepEqual(ffStateAfter.delegations.map((d: any) => d.id), ['del-ff']);
      assert.equal(ffStateAfter.machines[0].ssh, undefined, 'ff machine records must strip ssh');
      assert.equal(ffStateAfter.machines[0].online, false);
      for (const k of ['ciRunners', 'ciRunnerCounts', 'runnerHold']) assert.equal(k in ffStateAfter.machines[0], false, `${k} stays the main portal's (w11634)`);

      // w11540: both sides know the secret scrub is done, so a new cell does not read every transcript again at its start.
      for (const root of [hubRoot, ffRoot]) assert.equal(fs.readFileSync(path.join(root, 'data', SCRUB_MARKER), 'utf8'), '{"done":true}');

      // Compressed hub transcript (.jsonl.gz + .tail) stays on hub, not moved to ff cell
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', 'transcripts', 's-hub-w1.jsonl.gz')), true);
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', 'transcripts', 's-hub-w1.jsonl.gz.tail')), true);
      assert.equal(fs.existsSync(path.join(ffRoot, 'data', 'transcripts', 's-hub-w1.jsonl.gz')), false);

      // Verify claude-lending.json untouched byte-for-byte
      const lendingShaAfter = createHash('sha256').update(fs.readFileSync(path.join(hubRoot, 'data', 'claude-lending.json'))).digest('hex');
      assert.equal(lendingShaAfter, lendingShaBefore);

      // Verify Vault opens BOTH sides with the exact same copied key and decrypts every entry identically!
      const ffKeyFile = path.join(base, 'ff-vault.key');
      fs.copyFileSync(keyFile, ffKeyFile);
      const hubVault = new Vault({ file: path.join(hubRoot, 'data', 'vault.json'), key: () => ({ file: keyFile }) });
      const ffVault = new Vault({ file: path.join(ffRoot, 'data', 'vault.json'), key: () => ({ file: ffKeyFile }) });
      const expectedClaude = 'sk-ant-oat01-' + 'a'.repeat(80);
      assert.equal(hubVault.reveal('claude-ben'), expectedClaude);
      assert.equal(ffVault.reveal('claude-ben'), expectedClaude);
      const expectedAgy = JSON.stringify({ v: 1, files: { '.gemini/oauth.json': Buffer.from('google-refresh-token').toString('base64') } });
      assert.equal(hubVault.reveal('agy-ben'), expectedAgy);
      assert.equal(ffVault.list().some((e) => e.name === 'agy-ben'), false, 'agy-ben must live on hub only');
      assert.equal(ffVault.reveal('steam-build'), 'steam-password-secret');
      assert.equal(hubVault.list().some((e) => e.name === 'steam-build'), false, 'env secret moves to FF cell only');

      // Verify FF api-keys has ONLY scoped nightly key (zero user MCP keys)
      const ffKeys = JSON.parse(fs.readFileSync(path.join(ffRoot, 'data', 'api-keys.json'), 'utf8'));
      assert.deepEqual(ffKeys.map((k: any) => k.name), ['nightly']);

      // w11590: Final Factory's portal goes on with numbers of its own; the hub's counter and every old id stay.
      assert.deepEqual(record.requestNumbers, { from: 100_000, to: 199_999, usedBefore: 9000 });
      assert.equal(JSON.parse(fs.readFileSync(path.join(hubRoot, 'data', 'work.json'), 'utf8')).seq, 9000);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ffRoot, 'data', 'work.json'), 'utf8')).seq, 99_999, 'its next request is w100000');
      assert.equal(applied.ff.workSeq, 99_999);

      // Verify hub config & projects.json updated
      const hubCfg = JSON.parse(fs.readFileSync(path.join(hubRoot, 'config', 'config.json'), 'utf8'));
      assert.equal(hubCfg.hub.finalFactoryCell, true);
      const ffCfg = JSON.parse(fs.readFileSync(path.join(ffRoot, 'config', 'config.json'), 'utf8'));
      assert.equal(ffCfg.cellMode.project, 'final-factory');
      assert.equal(ffCfg.port, 7411);

      // 3. Simulate post-cutover activity on BOTH sides, then run --join!
      const hubWork = JSON.parse(fs.readFileSync(path.join(hubRoot, 'data', 'work.json'), 'utf8'));
      hubWork.seq = 9002;
      hubWork.items.push({ id: 'w9001', title: 'New hub req', status: 'active', ledger: 'portal', sessionIds: [], notes: [], log: [] });
      fs.writeFileSync(path.join(hubRoot, 'data', 'work.json'), JSON.stringify(hubWork));

      const ffWork = JSON.parse(fs.readFileSync(path.join(ffRoot, 'data', 'work.json'), 'utf8'));
      ffWork.seq = 9005;
      ffWork.items.push({ id: 'w9005', title: 'New FF req', status: 'active', sessionIds: [], notes: [], log: [] });
      fs.writeFileSync(path.join(ffRoot, 'data', 'work.json'), JSON.stringify(ffWork));
      fs.writeFileSync(path.join(ffRoot, 'data', 'transcripts', 's-post-ff.jsonl'), '{"post":true}\n');

      const joined = joinH4Cell(hubRoot, ffRoot);
      assert.equal(joined.mergedWork, 6);
      assert.equal(joined.mergedSessions, 8);
      assert.equal(joined.mergedVault, 3);
      assert.equal(joined.mergedReports, 4);
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', 'transcripts', 's-post-ff.jsonl')), true);
      assert.equal(fs.existsSync(path.join(hubRoot, 'data', H4_REPORT)), false);

      const joinedState = JSON.parse(fs.readFileSync(path.join(hubRoot, 'data', 'state.json'), 'utf8'));
      assert.equal(checkState(joinedState), undefined, 'joined state.json must pass checkState');
      assert.equal(joinedState.machines[0].ssh.host, '100.1.2.3', 'joined hub keeps original machine ssh config');

      const joinedWork = JSON.parse(fs.readFileSync(path.join(hubRoot, 'data', 'work.json'), 'utf8'));
      assert.equal(joinedWork.seq, 9005);
      const joinedCfg = JSON.parse(fs.readFileSync(path.join(hubRoot, 'config', 'config.json'), 'utf8'));
      assert.equal(joinedCfg.hub.finalFactoryCell, false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('h4CountsProblem still fails when a real dangling sessionId is reported', () => {
    const c = { work: 1, workSeq: 1, notes: 0, logLines: 0, sessions: 1, transcripts: 0, timers: 0, wakes: 0, reports: 0, vaultEntries: 0, agyEntries: 0, apiKeys: 0, claudeLendingSha256: '' };
    const zero = { ...c, work: 0, sessions: 0 };
    const problems = h4CountsProblem(c, c, zero, [], ['s-missing'], [], [], [], []);
    assert.ok(problems.some((p) => p.includes('dangling hub sessionIds: s-missing')));
  });
});

describe('w11551: the split and the reports', () => {
  it('sends each report where its request goes, by its title once the ledger dropped the request, and each portal lists its own', async () => {
    const base = tmpDir('ff-w11551-');
    const [hub, ff] = [path.join(base, 'hub'), path.join(base, 'ff-cell')];
    try {
      makeFixture(hub);
      const r = await applyH4Split(hub, ff, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
      assert.deepEqual(r.problems, []);
      const list = (root: string) => new ReportStore(path.join(root, 'data')).list().map((x) => `${x.id} ${x.workId}`).sort();
      assert.deepEqual(list(hub), ['r1 w8946', 'r3 w1']);
      assert.deepEqual(list(ff), ['r2 w8950', 'r4 w2']);
      assert.match(fs.readFileSync(path.join(hub, 'data', 'reports', 'r1', 'rev-1.md'), 'utf8'), /Text of w8946/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
