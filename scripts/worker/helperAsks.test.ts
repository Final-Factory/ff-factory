import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { clearHelperAsk, helperAskDecision, helperAsksFile, noteHelperDeclined, readHelperAsks } from './helperAsks.ts';

const tmpHost = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w6906-'));

test('w6906: an unattended update asks for a missing helper task once, then not again after a decline', () => {
  const host = tmpHost();
  try {
    assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false), { ask: true }, 'never asked: ask');
    noteHelperDeclined(host, 'ffsb-helper-dedup', 'the administrator step failed or was declined (1223): ', new Date('2026-11-22T05:53:59Z'));
    const d = helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false);
    assert.equal(d.ask, false, 'declined once: the next update over the link does not ask');
    assert.equal(!d.ask && d.declined.at, '2026-11-22T05:53:59.000Z');
    assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-deduprepair', false), { ask: true }, 'another task is asked for on its own');
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: an update a person runs (at the PC, elevated, install_helpers) asks again after a decline', () => {
  const host = tmpHost();
  try {
    noteHelperDeclined(host, 'ffsb-helper-grow', 'declined');
    assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-grow', true), { ask: true });
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: an installed task clears its note, and the file goes when nothing is left in it', () => {
  const host = tmpHost();
  try {
    noteHelperDeclined(host, 'ffsb-helper-dedup', 'a');
    noteHelperDeclined(host, 'ffsb-helper-grow', 'b');
    clearHelperAsk(host, 'ffsb-helper-dedup');
    assert.deepEqual(Object.keys(readHelperAsks(host)), ['ffsb-helper-grow']);
    clearHelperAsk(host, 'ffsb-helper-grow');
    assert.equal(fs.existsSync(helperAsksFile(host)), false);
    clearHelperAsk(host, 'ffsb-helper-grow');
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: an unreadable or odd note file asks as before (never blocks the prompt by mistake)', () => {
  const host = tmpHost();
  try {
    for (const body of ['not json', '[]', 'null', '{"ffsb-helper-dedup": 5}', '{"ffsb-helper-dedup": {"why": "no date"}}']) {
      fs.writeFileSync(helperAsksFile(host), body);
      assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false), { ask: true }, body);
    }
    fs.writeFileSync(helperAsksFile(host), `﻿${JSON.stringify({ 'ffsb-helper-dedup': { at: '2026-11-19T01:20:09Z', why: 'x' } })}`);
    assert.equal(helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false).ask, false, 'a BOM is read');
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: a note into a host folder that cannot be written does not throw', () => {
  assert.doesNotThrow(() => noteHelperDeclined(path.join(os.tmpdir(), 'ffw-w6906-no-such', 'deeper'), 'ffsb-helper-dedup', 'x'));
});

test('w6906: worker.ts asks for helper tasks with the strict launch and the person-ran gate', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
  const fn = src.slice(src.indexOf('async function ensureHelperTask('), src.indexOf('async function wantDevDriveGrow('));
  assert.match(fn, /devDriveEnsure\(host, ensureArgs, 'ensure', 'devdrive', 5 \* 60_000, true\)/, 'strict: a declined prompt is not logged as done');
  assert.match(fn, /helperAskDecision\(readHelperAsks\(host\), task, personRan \|\| elevated\(\)\)/);
  assert.match(fn, /noteHelperDeclined\(host, task, why\)/);
  for (const t of ['ffsb-helper-grow', 'ffsb-helper-dedup', 'ffsb-helper-deduprepair']) assert.match(src, new RegExp(`ensureHelperTask\\('${t}', [^\\n]*, personRan\\);`), t);
  assert.match(src, /const personRan = !o\.update \|\| !!process\.stdin\.isTTY \|\| !!o\.installHelpers;/);
});
