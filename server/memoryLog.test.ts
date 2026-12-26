import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookAtMemory, memoryLine, STEP_MB } from './memoryLog.ts';

test('w11540: the memory line comes once, then only when the peak has grown', () => {
  const m = { peak: 1034, now: 700, heap: 230 };
  assert.equal(memoryLine(m, undefined, 125), 'memory: this process peaked at 1034 MB since its start 2 min ago; 700 MB now, 230 MB of it live heap');
  assert.equal(memoryLine({ ...m, peak: 1034 + STEP_MB - 1 }, 1034, 800), undefined);
  assert.match(memoryLine({ ...m, peak: 1034 + STEP_MB }, 1034, 800)!, /peaked at 1134 MB/);
});

test('w11540: the figures are megabytes, and the peak is at least what is held now', () => {
  const m = lookAtMemory();
  assert.ok(m.now > 20 && m.now < 4000 && m.heap < m.now, JSON.stringify(m));
  // the two counters are read a moment apart
  assert.ok(m.peak >= m.now - 20 && m.peak < 8000, JSON.stringify(m));
});
