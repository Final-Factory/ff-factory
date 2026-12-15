// w8913 (S2b, docs/multi-project.md §8): every URL the page builds goes through web/src/base.ts, so the same app works at
// `/` (Final Factory's page) and at `/p/<id>/` (a cell's, whose routes the hub proxies). A new absolute `/api`, `/ws`,
// `/live` or `/mcp` string anywhere else in web/src would call the hub from a cell's page: this test names it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as base from '../web/src/base.ts';
import { HUB_PATHS, SCOPED_NAMES, SHARED_PATHS, baseOf, isHubPath, keyProject, onBaseChange, setBase, storeKey } from '../web/src/base.ts';

const SRC = path.join(import.meta.dirname, '..', 'web', 'src');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** A string or template that starts an absolute URL of a project's route. */
const ABSOLUTE = /(['"`])\/(api|ws|live|mcp)\b/g;
/** Written right inside at( or hub(: the base is added, or the call is one of the hub's own. */
const WRAPPED = /\b(at\(|hub\(|socketUrl\(|atOrHub\(where,)\s*$/;

test('w8913: every absolute /api, /ws, /live and /mcp URL in web/src goes through base.ts (at, hub or socketUrl)', () => {
  const bad: string[] = [];
  const hubCalls: string[] = [];
  const sharedCalls: string[] = [];
  for (const file of sources(SRC)) {
    const rel = path.relative(SRC, file).replaceAll('\\', '/');
    if (rel === 'base.ts') continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      // A comment names routes freely.
      const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '').replace(/\s\/\/\s.*$/, '');
      for (const m of code.matchAll(ABSOLUTE)) {
        const before = code.slice(0, m.index);
        const wrapped = WRAPPED.exec(before);
        if (!wrapped) bad.push(`${rel}:${i + 1}: ${line.trim()}`);
        else if (wrapped[1] === 'hub(') hubCalls.push(`${rel}:${i + 1}: ${code.slice(m.index + 1)}`);
        else if (wrapped[1].startsWith('atOrHub')) sharedCalls.push(`${rel}:${i + 1}: ${code.slice(m.index + 1)}`);
      }
      if (/location\.host\}\//.test(code)) bad.push(`${rel}:${i + 1}: a socket URL outside base.ts socketUrl: ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], 'wrap these in at() (this page\'s project) or hub() (the hub\'s own routes, HUB_PATHS)');
  const offList = hubCalls.filter((c) => !HUB_PATHS.some((p) => c.slice(c.indexOf(': ') + 2).startsWith(p)));
  assert.deepEqual(offList, [], 'hub() takes only the hub\'s own routes (web/src/base.ts HUB_PATHS)');
  // w8937: atOrHub() takes only the routes the hub and every cell serve for themselves (the vault's).
  const sharedOff = sharedCalls.filter((c) => !SHARED_PATHS.some((p) => c.slice(c.indexOf(': ') + 2).startsWith(p)));
  assert.deepEqual(sharedOff, [], "atOrHub() takes only the vault's routes (web/src/base.ts SHARED_PATHS)");
  assert.ok(sharedCalls.length >= 10, `the vault's routes are found (${sharedCalls.length})`);
  assert.ok(hubCalls.length >= 10, `the hub's routes are found (${hubCalls.length})`);
});

test('w8913: a page\'s base is /p/<id> on a cell\'s page and nothing on the hub\'s', () => {
  assert.equal(baseOf('/'), '');
  assert.equal(baseOf('/index.html'), '');
  assert.equal(baseOf('/p/wingman/'), '/p/wingman');
  assert.equal(baseOf('/p/final-factory/'), '/p/final-factory');
  assert.equal(baseOf('/p/wingman/anything'), '/p/wingman');
  assert.equal(baseOf('/p/wingman'), '', 'the hub redirects it to /p/wingman/ first');
  assert.equal(baseOf('/p/Wingman/'), '', 'not a project id');
  assert.equal(baseOf('/p/w/'), '', 'too short for a project id');
  assert.equal(baseOf('/x/p/wingman/'), '');
});

test('w8913 (F9): the hub\'s stored keys are unscoped; a cell\'s carry its id (including final-factory), and the id is read back', () => {
  for (const n of ['last', 'ffsb.kept', 'ffsb.draft', 'ffsb.meters']) assert.equal(storeKey(n, ''), n);
  assert.equal(storeKey('last', 'wingman'), 'last@wingman');
  assert.equal(storeKey('last', 'final-factory'), 'last@final-factory');
  assert.equal(`${storeKey('ffsb.kept', 'wingman')}.composer`, 'ffsb.kept@wingman.composer');
  assert.equal(keyProject('ffsb.kept@wingman.composer', SCOPED_NAMES), 'wingman');
  assert.equal(keyProject('ffsb.kept@final-factory.composer', SCOPED_NAMES), 'final-factory');
  assert.equal(keyProject('ffsb.draft@lens-scout.orch-1', SCOPED_NAMES), 'lens-scout');
  assert.equal(keyProject('ffsb.meters@wingman', SCOPED_NAMES), 'wingman');
  assert.equal(keyProject('last@wingman', ['last']), 'wingman');
  // Final Factory's own keys and others' never read as a project's: nothing removes them.
  for (const k of ['ffsb.kept.composer', 'ffsb.draft.orch-1', 'ffsb.meters', 'last', 'ffsb.notify.prefs', 'ffsb.kept@', 'ffsb.kept@Wingman.x', 'ffsb.keptx@wingman'])
    assert.equal(keyProject(k, [...SCOPED_NAMES, 'last']), undefined, k);
});

test('w8913: a tab switch moves the page to another project: BASE, PROJECT, PAGE_PATH and stored keys follow, listeners hear it once', () => {
  const heard: string[] = [];
  const off = onBaseChange(() => heard.push(base.PROJECT));
  try {
    assert.equal(base.BASE, '');
    assert.equal(setBase('/'), false, 'already there');
    assert.equal(setBase('/p/wingman/'), true);
    assert.equal(base.BASE, '/p/wingman');
    assert.equal(base.PROJECT, 'wingman');
    assert.equal(base.PAGE_PATH, '/p/wingman/');
    assert.equal(base.at('/api/state'), '/p/wingman/api/state');
    assert.equal(storeKey('last'), 'last@wingman');
    assert.equal(setBase('/p/wingman/#/requests'), false, 'a route inside the project is no switch');
    assert.equal(setBase('/'), true);
    assert.equal(base.PAGE_PATH, '/');
    assert.equal(storeKey('last'), 'last');
    assert.deepEqual(heard, ['wingman', '']);
  } finally {
    off();
    setBase('/');
  }
});

test("w8913: the hub's own paths are told from a project's, query and all", () => {
  for (const p of ['/api/me', '/api/projects', '/api/admin/people', '/api/devices/abc', '/api/push/subscribe', '/api/health?x=1']) assert.ok(isHubPath(p), p);
  for (const p of ['/api/state', '/api/meters', '/api/mean', '/api/projectsx', '/p/wingman/api/me', '/ws']) assert.ok(!isHubPath(p), p);
});

// A switch changes the base at run time: a module-level constant made from it keeps the first project's (a key, a URL).
test('w8913: nothing in web/src copies the base into a module-level constant (a tab switch would leave it behind)', () => {
  const bad: string[] = [];
  for (const file of sources(SRC)) {
    const rel = path.relative(SRC, file).replaceAll('\\', '/');
    if (rel === 'base.ts') continue;
    fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .forEach((line, i) => {
        const m = /^(?:export )?(?:const|let) \w+(?:: [^=]+)? = (.*)$/.exec(line);
        // A function reads the base when it is called: that is the way.
        if (!m || (/^(async )?(\(|\w+ =>)/.test(m[1]) && m[1].includes('=>'))) return;
        if (/\b(storeKey|at|socketUrl)\(|\b(BASE|PROJECT|PAGE_PATH)\b/.test(m[1])) bad.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(bad, [], 'read the base at each call (a function), as pageCache.ts key() and keep.ts prefix() do');
});

// w8993: a project tab's voice is the hub's. A cell has no Whisper (voice.enabled off), so a voice call that went to
// /p/<id>/api/voice answered "unavailable" and the mic fell back to the browser's recognition.
test("w8993: a cell's voice status follows the hub's: every voice call in web/src goes to the hub, on every tab", () => {
  for (const p of ['/api/voice', '/api/voice/warm', '/api/voice/transcribe', '/api/voice/tts', '/api/voice/install']) assert.ok(isHubPath(p), p);
  assert.ok(!isHubPath('/api/voices'));
  const calls: string[] = [];
  // base.ts holds the HUB_PATHS list itself.
  for (const f of sources(SRC).filter((f) => path.basename(f) !== 'base.ts')) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/(\w*\(?)\s*['"`]\/api\/voice\b/g)) calls.push(`${path.relative(SRC, f)}:${i + 1}: ${m[1]}`);
    });
  }
  assert.ok(calls.length >= 5, `the voice calls were found: ${calls.join(', ')}`);
  assert.deepEqual(calls.filter((c) => !c.endsWith(': hub(')), [], "voice calls take hub(), never at(): a cell's own voice is off");
  setBase('/p/wingman/');
  try {
    assert.equal(base.hub('/api/voice/transcribe'), '/api/voice/transcribe');
  } finally {
    setBase('/');
  }
});

test('w8993: the hub lets anyone signed in use its voice, with no Final Factory grant; a cell never opens its own', async () => {
  const { voiceOpenWithoutProject } = await import('./hubVoice.ts');
  for (const p of ['/api/voice', '/api/voice/warm', '/api/voice/transcribe', '/api/voice/tts', '/api/voice/install']) {
    assert.ok(voiceOpenWithoutProject(p, false), p);
    assert.ok(!voiceOpenWithoutProject(p, true), `cell: ${p}`);
  }
  for (const p of ['/api/voices', '/api/voice/other', '/api/state']) assert.ok(!voiceOpenWithoutProject(p, false), p);
});

test('w9241: attachment download and metadata URLs carry the project cell prefix on cell tabs and in All projects chat', () => {
  setBase('/');
  assert.equal(base.at('/api/attachments/att_4jzi7uujice4/download'), '/api/attachments/att_4jzi7uujice4/download');
  assert.equal(base.projectApi('', '/attachments/att_4jzi7uujice4/download'), '/api/attachments/att_4jzi7uujice4/download');
  assert.equal(base.projectApi('/p/wingman', '/attachments/att_4jzi7uujice4/download'), '/p/wingman/api/attachments/att_4jzi7uujice4/download');
  setBase('/p/wingman/');
  try {
    assert.equal(base.at('/api/attachments/att_4jzi7uujice4/download'), '/p/wingman/api/attachments/att_4jzi7uujice4/download');
    assert.equal(base.at('/api/attachments/att_4jzi7uujice4'), '/p/wingman/api/attachments/att_4jzi7uujice4');
  } finally {
    setBase('/');
  }
});
