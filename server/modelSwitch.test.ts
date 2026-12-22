import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ModelSwitches } from './modelSwitch.ts';
import { removeTmp, tmpDir } from './testTmp.ts';

/**
 * w8703: the log of workers moved to their person's default model, kept like the token switches (server/tokenSwitch.ts):
 * one line per switch for the journal and the requests, the last ones on disk across a restart, and system_status's lines.
 */
test('w8703: a model switch is one line, kept across a restart, and system_status says the last 24 hours and what still waits', (t) => {
  const dir = tmpDir('ff-w8703-');
  t.after(() => removeTmp(dir));
  const file = path.join(dir, 'model-switches.json');
  let now = Date.parse('2026-12-06T20:00:00Z');
  const a = new ModelSwitches({ file, now: () => now });
  assert.deepEqual(a.statusLines([]), [], 'nothing to say');
  const line = a.record({ sessionId: '967f62fb', title: 'w8388: ffu CI', from: 'claude-opus-5-5', to: 'fable', why: "lothsahn's default model is fable (w8388); its conversation is kept", requests: ['w8388'] });
  assert.equal(line, "model switch (w8703): worker 967f62fb moved from claude-opus-5-5 to fable: lothsahn's default model is fable (w8388); its conversation is kept");
  now += 60_000;
  a.record({ sessionId: 'ed29a090', title: 'w8601', from: 'fable', to: 'opus', why: "w8601's work is back on Auto, which gave it opus; its conversation is kept", requests: [] });
  const b = new ModelSwitches({ file, now: () => now });
  assert.equal(b.switches().length, 2, 'read back from disk');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /token|sk-ant/i, 'no credential in the file');
  assert.deepEqual(b.statusLines([{ sessionId: 'c2744350', from: 'claude-opus-5-5', to: 'fable', person: 'lothsahn', requests: ['w8507'], wait: 'mid-turn: after this turn' }, { sessionId: 'c95ef237', from: 'fable', to: 'opus', requests: [] }]), [
    'Model switches waiting for a next turn (w8703, docs/vault.md "Default model"): 2. Each worker\'s process restarts on the model between turns, never mid-turn, its conversation kept:',
    "  worker c2744350 (w8507): claude-opus-5-5 → fable (lothsahn's default model); mid-turn: after this turn",
    '  worker c95ef237: fable → opus (Auto again)',
    'Model switches in the last 24 h (w8703): 2',
    "  2026-12-06 20:00Z worker 967f62fb (w8388): claude-opus-5-5 → fable: lothsahn's default model is fable (w8388); its conversation is kept",
    "  2026-12-06 20:01Z worker ed29a090: fable → opus: w8601's work is back on Auto, which gave it opus; its conversation is kept",
  ]);
  now += 25 * 3_600_000;
  assert.deepEqual(b.statusLines([]), [], 'older than a day: not listed');
  for (let i = 0; i < 100; i++) b.record({ sessionId: `s${i}`, title: 't', from: 'opus', to: 'fable', why: 'x', requests: [] });
  assert.equal(new ModelSwitches({ file }).switches().length, 80, 'the last 80 are kept');
  assert.equal(new ModelSwitches({ file: path.join(dir, 'missing.json') }).switches().length, 0, 'no file yet: empty');
});
