import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeSdkUpdater, compareSemver, stageAndSmokeSdk } from './claudeSdkUpdater.ts';
import { tmpDir } from './testTmp.ts';

test('w10137: compareSemver compares major.minor.patch numerically', () => {
  assert.equal(compareSemver('0.3.323', '0.3.355'), -1);
  assert.equal(compareSemver('0.3.355', '0.3.355'), 0);
  assert.equal(compareSemver('0.3.356', '0.3.355'), 1);
  assert.equal(compareSemver('0.4.0', '0.3.999'), 1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
});

test('w10137: ClaudeSdkUpdater skips when up to date, files after passing staging smoke, and avoids duplicates', async () => {
  const dir = tmpDir('sdk-upd-');
  let current = '0.3.355';
  let latest = '0.3.355';
  const filed: { version: string; current: string; cliVersion?: string; modelId?: string }[] = [];
  const notices: string[] = [];
  let smokeCalls = 0;

  const u = new ClaudeSdkUpdater({
    dataDir: dir,
    enabled: () => true,
    currentSdk: () => current,
    fetchLatest: async () => ({ version: latest }),
    claudeToken: () => 'sk-ant-oat01-test-token',
    stageAndSmoke: async () => {
      smokeCalls++;
      return { ok: true, cliVersion: '2.1.356', modelId: 'claude-sonnet-5-6', durationMs: 120 };
    },
    fileUpdate: (info) => {
      filed.push(info);
      return 'w10200';
    },
    tell: (t) => notices.push(t),
    log: () => undefined,
  });

  // 1. Up to date: no smoke, no filing.
  const r1 = await u.checkOnce();
  assert.equal(r1.action, 'up-to-date');
  assert.equal(smokeCalls, 0);
  assert.equal(filed.length, 0);

  // 2. Newer release appears: stages, smokes, passes, files update request.
  latest = '0.3.356';
  const r2 = await u.checkOnce();
  assert.equal(r2.action, 'filed');
  assert.equal(r2.workId, 'w10200');
  assert.equal(smokeCalls, 1);
  assert.equal(filed.length, 1);
  assert.equal(filed[0]!.version, '0.3.356');
  assert.equal(filed[0]!.cliVersion, '2.1.356');
  assert.equal(filed[0]!.modelId, 'claude-sonnet-5-6');
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /passed staging smoke check/);

  // 3. Repeat check while update is pending: does not re-smoke or re-file.
  const r3 = await u.checkOnce();
  assert.equal(r3.action, 'already-pending');
  assert.equal(smokeCalls, 1);
  assert.equal(filed.length, 1);

  // 4. After deploy catches up to 0.3.356, pending clears and lastGoodSdk updates.
  current = '0.3.356';
  const r4 = await u.checkOnce();
  assert.equal(r4.action, 'up-to-date');
  assert.equal(u.state.pendingVersion, undefined);
  assert.equal(u.state.lastGoodSdk, '0.3.356');
});

test('w10137: ClaudeSdkUpdater records failed staging smoke versions and never retries or files them', async () => {
  const dir = tmpDir('sdk-upd-fail-');
  const filed: unknown[] = [];
  const notices: string[] = [];
  let smokeCalls = 0;

  const u = new ClaudeSdkUpdater({
    dataDir: dir,
    enabled: () => true,
    currentSdk: () => '0.3.355',
    fetchLatest: async () => ({ version: '0.3.357' }),
    claudeToken: () => 'sk-ant-oat01-test-token',
    stageAndSmoke: async () => {
      smokeCalls++;
      return { ok: false, cliVersion: '2.1.357', error: 'segfault on init', durationMs: 50 };
    },
    fileUpdate: (info) => {
      filed.push(info);
      return 'w99999';
    },
    tell: (t) => notices.push(t),
    log: () => undefined,
  });

  const r1 = await u.checkOnce();
  assert.equal(r1.action, 'smoke-failed');
  assert.equal(filed.length, 0, 'failed candidate must never be filed');
  assert.equal(smokeCalls, 1);
  assert.ok(u.state.failedVersions['0.3.357']);
  assert.match(notices[0]!, /FAILED isolated staging smoke check/);

  // Second check skips the known-bad version without re-running staging smoke.
  const r2 = await u.checkOnce();
  assert.equal(r2.action, 'skipped-failed');
  assert.equal(smokeCalls, 1);
});

test('w10137: ClaudeSdkUpdater does not blindly file when no Vault Claude token is available', async () => {
  const dir = tmpDir('sdk-upd-notok-');
  let filed = 0;
  const u = new ClaudeSdkUpdater({
    dataDir: dir,
    enabled: () => true,
    currentSdk: () => '0.3.355',
    fetchLatest: async () => ({ version: '0.3.358' }),
    claudeToken: () => undefined,
    fileUpdate: () => {
      filed++;
      return 'w1';
    },
    log: () => undefined,
  });
  const r = await u.checkOnce();
  assert.equal(r.action, 'skipped-no-token');
  assert.equal(filed, 0);
});

test('w10137: stageAndSmokeSdk cleans up its isolated staging folder even on failure', async () => {
  const dir = tmpDir('sdk-stage-');
  const r = await stageAndSmokeSdk(dir, '0.3.399', 'sk-ant-oat01-test', {
    run: async () => ({ code: 1, stdout: '', stderr: 'ETARGET not found' }),
  });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /staging npm install .* failed/);
  const stagingRoot = path.join(dir, 'claude-sdk-staging');
  const leftover = fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot) : [];
  assert.deepEqual(leftover, [], 'staging directory is cleaned up after failure');
});
