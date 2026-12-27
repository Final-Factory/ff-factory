import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mediaHolds, placeholderSvg, removedMedia, removedText, removedUpload, topicRequest, writeTombstone } from './mediaRetention.ts';
import { Store } from './store.ts';
import { normalizeSetting } from './appConfig.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-10-26T12:00:00Z');

type S = Pick<SessionInfo, 'id' | 'kind' | 'status' | 'lastActivityAt' | 'waitingOn' | 'openAsks'>;

function tree(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, uploads: path.join(root, 'data', 'uploads'), review: path.join(root, 'review') };
}

const session = (id: string, over: Partial<S> = {}): S => ({ id, kind: 'worker', status: 'idle', lastActivityAt: new Date(NOW - 30 * DAY).toISOString(), ...over }) as S;

test('mediaHolds and topicRequest', () => {
  const h = mediaHolds([session('a', { status: 'starting' }), session('b')], [{ id: 'W12', status: 'blocked', sessionIds: ['c'] }, { id: 'w13', status: 'cancelled', sessionIds: ['d'] }] as unknown as WorkItem[]);
  assert.deepEqual([...h.sessions].sort(), ['a', 'c']);
  assert.deepEqual([...h.requests], ['w12']);
  assert.equal(topicRequest('w2268-retention'), 'w2268');
  assert.equal(topicRequest('W77'), 'w77');
  assert.equal(topicRequest('w12x'), undefined);
  assert.equal(topicRequest('misc'), undefined);
});

test('w11647: a removed file leaves its name, date and days: a still of those words for a picture, never a broken link', (t) => {
  const x = tree(t);
  const pic = path.join(x.uploads, 's1', 'abc.png');
  const clip = path.join(x.review, 'topic', 'clip.mp4');
  for (const f of [pic, clip]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    writeTombstone(path.dirname(f), { [path.basename(f)]: { at: '2027-01-27T09:00:00.000Z', days: 30, bytes: 42 } });
  }
  assert.equal(removedMedia(pic)?.days, 30);
  assert.equal(removedMedia(path.join(path.dirname(clip), 'never.png')), undefined, 'a file that was never there is a plain 404');
  assert.equal(removedUpload(path.dirname(pic), 'abc')?.name, 'abc.png');
  assert.equal(removedUpload(path.dirname(pic), 'zzz'), undefined);
  assert.equal(removedText(pic, removedMedia(pic)!), '[image removed: abc.png, 27 Jan 2027, unused for 30 days]');
  assert.equal(removedText(clip, removedMedia(clip)!), '[video removed: clip.mp4, 27 Jan 2027, unused for 30 days]');
  assert.match(placeholderSvg(pic, removedMedia(pic)!).toString(), /^<svg[\s\S]*\[image removed: abc\.png, 27 Jan 2027, unused for 30 days\][\s\S]*>27 Jan 2027, unused for 30 days<[\s\S]*<\/svg>$/);
  assert.doesNotMatch(placeholderSvg('a<script>&".png', removedMedia(pic)!).toString(), /<script>/);

  const store = new Store(path.join(x.root, 'data'));
  assert.equal(store.removedImage('s1', 'abc')?.days, 30, 'the /api/uploads route finds it by id');

  // Put back by hand: no longer "removed".
  fs.writeFileSync(pic, 'x');
  assert.equal(removedMedia(pic), undefined);
  assert.equal(removedUpload(path.dirname(pic), 'abc'), undefined);
});

test('the setting hostGuard.cleanup.mediaDays', () => {
  assert.equal(normalizeSetting('hostGuard.cleanup.mediaDays', 30), 30);
  assert.equal(normalizeSetting('hostGuard.cleanup.mediaDays', 0), 0);
  assert.throws(() => normalizeSetting('hostGuard.cleanup.mediaDays', 1.5), /0 \(never\) or a whole number of days/);
  assert.throws(() => normalizeSetting('hostGuard.cleanup.mediaDays', -1), /0 \(never\)/);
});
