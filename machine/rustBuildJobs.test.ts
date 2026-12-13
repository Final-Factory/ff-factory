import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rustBuildJobsEnv, rustBuildJobsOf } from './rustBuildJobs.ts';

test('w5768: a daemon.json rustBuildJobs is a whole number from 1 to 256; anything else reads as unset and never throws', () => {
  for (const n of [1, 12, 16, 256]) assert.equal(rustBuildJobsOf(n), n);
  for (const bad of [undefined, null, 0, -1, 257, 1.5, NaN, Infinity, '12', true, [12], { n: 12 }]) assert.equal(rustBuildJobsOf(bad), undefined, String(bad));
});

test('w5768: rustBuildJobsEnv gives CARGO_BUILD_JOBS and FF_RUST_BUILD_JOBS together when set, and neither when unset', () => {
  assert.deepEqual(rustBuildJobsEnv(12), { CARGO_BUILD_JOBS: '12', FF_RUST_BUILD_JOBS: '12' });
  for (const unset of [undefined, 0, -3, 300, 'twelve', null]) assert.deepEqual(rustBuildJobsEnv(unset), {}, String(unset));
});
