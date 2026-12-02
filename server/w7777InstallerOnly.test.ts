import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { opsBrief } from './opsWorker.ts';

// w7777 (lothsahn): standard machine upgrades go through the installer and updater only; the ops worker only fixes problems.
test('w7777: the ops worker brief says it never carries a standard upgrade', () => {
  assert.match(opsBrief('Lothsahn'), /Standard upgrades come only from the installer or updater, never by your hand \(w7777/);
});

test('w7777: the ops_worker tool description says rollouts go into the installer', () => {
  const src = readFileSync(new URL('./agents.ts', import.meta.url), 'utf8');
  assert.match(src, /never sent to it as a hand step on each machine \(w7777\)/);
});

test('w7777: the install, machine and ops worker docs carry the rule', () => {
  const doc = (f: string) => readFileSync(new URL(`../docs/${f}`, import.meta.url), 'utf8');
  assert.match(doc('worker-install.md'), /Standard upgrades go through the installer and updater only\*\* \(w7777/);
  assert.match(doc('worker-install.md'), /Does this rollout need an ops-worker or hand step on any machine\? If yes,\s+move it into the installer or updater\./);
  assert.match(doc('ops-worker.md'), /Standard upgrades come only from the installer or updater, never a hand step\*\* \(w7777/);
  assert.match(doc('machines.md'), /standard upgrade reaches a machine only by\s+its installer or update \(w7777\)/);
});
