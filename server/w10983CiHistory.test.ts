// w10983: CI history and the lab's fixtures do work by the pull request and the holder's list, not by all that is stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AttachmentStore } from './attachments.ts';
import { LabFixtures } from './labFixtures.ts';
import { FFU_REPO, TestHistory, type CiRunRecord } from './testHistory.ts';

const tmp = (t: { after(fn: () => void): void }, tag: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
};

test('w10983: an earlier green run is looked for among the pull request\'s own runs', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10983-ci-'));
  const history = new TestHistory({ dataDir });
  t.after(() => {
    history.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const run = (runId: number, pr: number, greenKey: string, conclusion: string): CiRunRecord => {
    const at = `2026-12-21T0${runId}:00:00Z`;
    return {
      repo: FFU_REPO, runId, attempt: 1, workflow: 'ci.yml', name: 'ci', event: 'pull_request', reason: 'pr-gate', branch: 'b', sha: String(runId), pr,
      request: null, status: 'completed', conclusion, createdAt: at, startedAt: at, completedAt: at, queueS: 0, runS: 1, runnerS: 1, greenKey, url: null, jobs: [],
    };
  };
  history.addCiRuns([run(1, 5, 'aaaa', 'success'), run(2, 6, 'bbbb', 'success'), run(3, 5, 'cccc', 'failure')]);
  const db = (history as unknown as { db: DatabaseSync }).db;
  const real = db.prepare.bind(db);
  let sql = '';
  db.prepare = (q) => real((sql = q));
  const prior = (pr: number, key: string, before = '2026-12-21T09:00:00Z') => history.hasPriorGreenKey(FFU_REPO, pr, key, before);
  assert.equal(prior(5, 'aaaa'), true);
  assert.equal(prior(5, 'aaaa', '2026-12-21T01:00:00Z'), false, 'not before it');
  assert.equal(prior(5, 'bbbb'), false, 'another pull request\'s');
  assert.equal(prior(5, 'cccc'), false, 'not green');
  const plan = real(`EXPLAIN QUERY PLAN ${sql}`).all(FFU_REPO, 5, 'aaaa', '2026-12-21T09:00:00Z') as { detail: string }[];
  assert.match(plan.map((r) => r.detail).join('\n'), /ci_runs_pr \(repo=\? AND pr=\?\)/);
});

test('w10983: the fixtures a holder lists that the portal has are marked used in one write', async (t) => {
  const files = tmp(t, 'w10983-files-');
  const store = new AttachmentStore(tmp(t, 'w10983-data-'));
  const listed: { name: string; size: number; sha256: string }[] = [];
  const stale = '2026-12-01T00:00:00.000Z';
  const ids: string[] = [];
  for (const name of ['a.zip', 'b.zip', 'c.zip']) {
    fs.writeFileSync(path.join(files, name), name);
    ids.push((await store.addFile(path.join(files, name))).id);
    store.get(ids.at(-1)!)!.lastUsedAt = stale;
    listed.push({ name, size: name.length, sha256: createHash('sha256').update(name).digest('hex') });
  }
  const s = store as unknown as { save(): void };
  const save = s.save.bind(store);
  let saves = 0;
  s.save = () => (saves++, save());
  const lf: LabFixtures = new LabFixtures({
    store,
    holders: () => ['pc'],
    log: () => {},
    post: (to, msg) => (setImmediate(() => lf.onReport(to, { type: 'lab_fixture_result', id: (msg as { id: string }).id, ok: true, files: listed })), true),
  });
  await (lf as unknown as { warm(holder: string): Promise<void> }).warm('pc');
  assert.equal(saves, 1);
  for (const id of ids) assert.notEqual(store.get(id)!.lastUsedAt, stale);
});
