import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RETENTION_DEFAULTS, retentionSettings } from './retention.ts';
import { normalizeSetting } from './appConfig.ts';

test('w11647: 30 days and list-only unless a real true says otherwise; the two old settings stay this portal\'s own values', () => {
  assert.deepEqual(retentionSettings(undefined), { days: 30, delete: false, deleteCopies: false, deleteOnComputers: false, batchBytes: 250 * 1024 * 1024, batchFiles: 200 });
  assert.equal(RETENTION_DEFAULTS.delete, false);
  const kept = retentionSettings({ hostGuard: { cleanup: { mediaDays: 0 } }, attachments: { retentionDays: 3650 } });
  assert.deepEqual([kept.mediaDays, kept.attachmentDays, kept.delete], [0, 3650, false]);
  for (const v of ['true', 1, {}, null]) assert.equal(retentionSettings({ retention: { delete: v as never } }).delete, false, `${JSON.stringify(v)} is not a yes`);
  assert.equal(retentionSettings({ retention: { delete: true } }).delete, true);
});

test('w11647: days that cannot be read never delete, and an own value that cannot be read keeps everything', () => {
  for (const days of ['30', -1, 0, 1.5, Number.NaN]) assert.deepEqual([retentionSettings({ retention: { delete: true, days: days as never } }).delete, retentionSettings({ retention: { days: days as never } }).days], [false, 30]);
  assert.equal(retentionSettings({ hostGuard: { cleanup: { mediaDays: 'x' as never } } }).mediaDays, 0);
  assert.equal(retentionSettings({ attachments: { retentionDays: -3 } }).attachmentDays, 0);
});

test('w11647: the retention settings an operator sets', () => {
  assert.equal(normalizeSetting('retention.days', 45), 45);
  assert.equal(normalizeSetting('retention.delete', true), true);
  assert.throws(() => normalizeSetting('retention.days', 0));
  assert.throws(() => normalizeSetting('retention.batchMB', 0));
});

test('w11680: the computers have a switch of their own, off unless a real true and readable settings say otherwise', () => {
  assert.equal(retentionSettings({ retention: { delete: true } }).deleteOnComputers, false);
  assert.deepEqual([retentionSettings({ retention: { deleteOnComputers: true } }).deleteOnComputers, retentionSettings({ retention: { deleteOnComputers: true } }).delete], [true, false]);
  for (const bad of [{ deleteOnComputers: 'true' }, { deleteOnComputers: true, days: '30' }, { deleteOnComputers: true, batchMB: -1 }]) assert.equal(retentionSettings({ retention: bad } as never).deleteOnComputers, false, JSON.stringify(bad));
  assert.equal(normalizeSetting('retention.deleteOnComputers', 'true'), true);
  assert.throws(() => normalizeSetting('retention.deleteOnComputers', 1));
});

test('w11647: a cap of 0 removes nothing, and one that cannot be read deletes nothing', () => {
  const s = retentionSettings({ retention: { delete: true, batchMB: 0, batchFiles: 0 } });
  assert.deepEqual([s.batchBytes, s.batchFiles], [0, 0]);
  for (const bad of [{ batchMB: '50' }, { batchFiles: -1 }, { batchMB: 1.5 }]) assert.equal(retentionSettings({ retention: { delete: true, ...bad } } as never).delete, false, JSON.stringify(bad));
  assert.equal(retentionSettings({ retention: { delete: true } }).delete, true);
});

test('w11647: removing copies has a switch of its own, and only a real true is one', () => {
  assert.equal(retentionSettings({ retention: { delete: true, deleteOnComputers: true } }).deleteCopies, false);
  assert.deepEqual([retentionSettings({ retention: { deleteCopies: true } }).deleteCopies, retentionSettings({ retention: { deleteCopies: true } }).delete], [true, false]);
  for (const bad of [{ deleteCopies: 'true' }, { deleteCopies: true, days: '30' }, { deleteCopies: true, batchMB: -1 }]) assert.equal(retentionSettings({ retention: bad as never }).deleteCopies, false);
  assert.equal(normalizeSetting('retention.deleteCopies', 'true'), true);
  assert.throws(() => normalizeSetting('retention.deleteCopies', 1));
});
