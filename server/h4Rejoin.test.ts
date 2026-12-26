import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { H4JoinRefusal, joinTranscripts, rejoin, rewriteJson, rewriter, unionLines, type RejoinCtx } from './h4Rejoin.ts';

const join = (o: unknown, hb: unknown, cb: unknown, h: unknown, c: unknown, more: Partial<RejoinCtx> = {}) => {
  const conflicts = new Set<string>();
  return { v: rejoin(o, hb, cb, h, c, 'f', 'hub', { conflicts, ...more }), conflicts: [...conflicts] };
};

describe('w11547: joining one value that two sides went on with', () => {
  it('takes the only change, whichever side made it, and restores what the split stripped', () => {
    assert.deepEqual(join({ a: 1, ssh: 'x' }, { a: 1, ssh: 'x' }, { a: 1 }, { a: 1, ssh: 'x' }, { a: 2 }).v, { a: 2, ssh: 'x' });
    assert.deepEqual(join({ a: 1 }, { a: 1 }, { a: 1 }, { a: 3 }, { a: 1 }).v, { a: 3 });
    assert.equal(join('o', undefined, undefined, undefined, undefined).v, 'o', 'given to neither side: back as it was');
  });

  it('a deletion counts only when the other side left the value alone', () => {
    const o = [{ id: 'a', n: 1 }, { id: 'b', n: 1 }];
    assert.deepEqual(join(o, o, o, [o[1]], o).v, [o[1]]);
    assert.deepEqual(join(o, o, o, [o[1]], [{ id: 'a', n: 2 }, o[1]]).v, [{ id: 'a', n: 2 }, o[1]]);
  });

  it('names what both sides changed, and takes the newer record', () => {
    const o = { s: 'x', updatedAt: '2026-12-25T01:00:00Z' };
    const r = join(o, o, o, { s: 'h', updatedAt: '2026-12-25T02:00:00Z' }, { s: 'c', updatedAt: '2026-12-25T03:00:00Z' });
    assert.equal((r.v as { s: string }).s, 'c');
    assert.ok(r.conflicts.includes('f.s'));
    assert.ok(!r.conflicts.join().includes('2026'), 'names only, no values');
  });

  it('adds spend up once, from what each side was given', () => {
    const o = { x: { usd: 10 }, y: { usd: 4 } };
    assert.deepEqual(join(o, { x: { usd: 10 } }, { x: { usd: 10 }, y: { usd: 4 } }, { x: { usd: 12 } }, { x: { usd: 15 }, y: { usd: 5 } }, { sum: true }).v, { x: { usd: 17 }, y: { usd: 5 } });
    assert.deepEqual(join({ d: 5 }, { d: 5 }, { d: 5 }, { d: 7, e: 1 }, { d: 7, e: 1 }, { sum: true }).v, { d: 9, e: 2 }, 'equal growth on both sides is still two growths');
  });

  it('refuses two different new records under one id', () => {
    assert.throws(() => join([], [], [], [{ id: 'n', a: 1 }], [{ id: 'n', a: 2 }], { strictIds: true }), H4JoinRefusal);
    assert.deepEqual(join([], [], [], [{ id: 'n', a: 1 }], [{ id: 'n', a: 1 }], { strictIds: true }).v, [{ id: 'n', a: 1 }]);
  });
});

describe('w11547: new numbers in the cell’s text', () => {
  const fix = rewriter([{ from: 'w11540', to: 'w11560' }, { from: 'w11542', to: 'w11561' }, { from: 'r460', to: 'r470' }], [{ from: '/srv/fff/projects/final-factory', to: '/srv/fff' }]);
  for (const [was, now] of [
    ['w11540', 'w11560'],
    ['see w11540, (w11542) and r460.', 'see w11560, (w11561) and r470.'],
    ['DONE: w11540.', 'DONE: w11560.'],
    ['w11540.c2', 'w11560.c2'],
    ['w11540:done', 'w11560:done'],
    ['https://hub.example/#/work/w11540', 'https://hub.example/#/work/w11560'],
    ['w11540-w11542', 'w11560-w11561'],
    ['w11540/w11542', 'w11560/w11561'],
    ['w11540-fix-belts', 'w11540-fix-belts'],
    ['branch agent/w11540-fix', 'branch agent/w11540-fix'],
    ['fix-w11540', 'fix-w11540'],
    ['w11540.md', 'w11540.md'],
    ['w115401 xw11540', 'w115401 xw11540'],
    ['/srv/fff/projects/final-factory/review/a.png', '/srv/fff/review/a.png'],
    ['/srv/fff/projects/final-factory-old/a', '/srv/fff/projects/final-factory-old/a'],
  ]) it(`${was} -> ${now}`, () => assert.equal(fix(was), now));

  it('renames keys too', () => assert.deepEqual(rewriteJson({ w11540: { also: ['w11542'] } }, fix), { w11560: { also: ['w11561'] } }));
});

describe('w11547: logs and transcripts', () => {
  it('keeps every line of both once, in time order', () => {
    const [a, b, c] = ['{"at":"2026-12-25T01:00:00Z"}', '{"at":"2026-12-25T02:00:00Z"}', '{"at":"2026-12-25T03:00:00Z"}'];
    assert.equal(unionLines(`${a}\n${c}\n`, `${a}\n${b}\n`), `${a}\n${b}\n${c}\n`);
  });

  it('joins two tails behind what they share, numbered on', () => {
    const l = (seq: number, t: number, x: string) => `${JSON.stringify({ seq, t, x })}\n`;
    const shared = l(1, 1000, 'both');
    const out = joinTranscripts(shared + l(2, 3000, 'hub'), shared + l(2, 2000, 'cell') + l(3, 4000, 'cell')).trim().split('\n').map((x) => JSON.parse(x));
    assert.deepEqual(out.map((e) => [e.seq, e.x]), [[1, 'both'], [2, 'cell'], [3, 'hub'], [4, 'cell']]);
    assert.equal(joinTranscripts(shared, shared + l(2, 2, 'c')), shared + l(2, 2, 'c'));
  });
});
