import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isOwnTempCommand, isOwnTempDir, isOwnTempLauncher, ownTempLine, ownTempMode } from './ownTemp.ts';
import { TEMP_AUDIT_MS, expectedInRoot, nameShape, systemShape, tempAudit } from './tempAudit.ts';
import { ownLeftovers } from './leftovers.ts';

test('w11505: only warn and on are modes; a typo is off', () => {
  assert.deepEqual(['warn', 'on', 'ON', true, undefined].map(ownTempMode), ['warn', 'on', 'off', 'off', 'off']);
  assert.equal(ownTempLine('off'), undefined);
});

test("w11505: the fences narrow only to a session's folder right in the temp root", () => {
  assert.equal(isOwnTempDir('/r/tmp/ffa-1', '/r/tmp'), true);
  assert.equal(isOwnTempDir('V:\\ffw\\tmp\\ffa-1', 'v:/ffw/tmp/'), true);
  for (const d of ['/tmp', '/r/tmp', '/r/tmp/x/ffa-1', '/r/tmp/p5', undefined]) assert.equal(isOwnTempDir(d, '/r/tmp'), false, String(d));
  assert.equal(isOwnTempDir('/r/tmp/ffa-1', undefined), false);
});

test('w11505: the launcher is known by its name and by its command line', () => {
  assert.equal(isOwnTempLauncher('ffowntemp-ab12'), true);
  assert.equal(isOwnTempLauncher('ffowntemp-ab12.exe'), true);
  assert.equal(isOwnTempLauncher('claude'), false);
  assert.equal(isOwnTempCommand('"C:\\Program Files\\d\\bin\\ffowntemp-ab12.exe" D:\\ffw\\tmp x -- claude.exe'), true);
  assert.equal(isOwnTempCommand('D:\\d\\bin\\ffowntemp-ab12.exe D:\\ffw\\tmp'), true);
  assert.equal(isOwnTempCommand('type D:\\d\\bin\\ffowntemp-ab12.exe'), false);
});

test("w11505: ff-leftovers on Windows, its walk up cut short: the claude behind the launcher is the agent, its background job is listed", () => {
  const p = (pid: number, ppid: number, name: string, cmd = name) => ({ pid, ppid, name, cmd });
  // host 10 (no session) > launcher 11 > claude 12 > a background shell 13 > a build 14, an MCP server 15; the command 20 with a dead parent
  const procs = [p(1, 0, 'services.exe'), p(10, 1, 'node.exe'), p(11, 10, 'ffowntemp-ab.exe'), p(12, 11, 'claude.exe'), p(13, 12, 'bash.exe'), p(14, 13, 'cargo.exe'), p(15, 12, 'uvx.exe'), p(20, 999, 'node.exe')];
  const env = new Map([11, 12, 13, 14, 15, 20].map((n) => [n, { session: 's' }]));
  const got = ownLeftovers('s', procs as never, env as never, 20, 'win32').map((x) => (typeof x === 'number' ? x : (x as { pid: number }).pid)).sort((a, b) => a - b);
  assert.deepEqual(got, [13, 14]);
});

test("w11505: a person's own file in a system temp folder is counted, never named", () => {
  assert.equal(systemShape('Smith contract draft.docx'), '<other>');
  assert.equal(systemShape('ghost-story.txt'), '<other>');
  assert.equal(systemShape('zeb_def_ipc_48213'), 'zeb_def_ipc*', "Zoom's updater, hourly on the Macs");
  assert.equal(systemShape('claude-501'), 'claude*');
  assert.equal(systemShape('node-compile-cache'), 'node*');
  assert.equal(systemShape('1b2c3d4e.x1z'), '<rand>.<rand>');
  assert.equal(systemShape('tmpab12cd_9'), 'tmp<rand>');
});

test('w11505: names are reported by shape', () => {
  assert.equal(nameShape('com.apple.dt.xcodebuild.1234'), 'com.apple.*');
  assert.equal(nameShape('tmp.tUCBFf73Us'), 'tmp.<rand>');
  assert.equal(nameShape('tmpab12cd_9.json'), 'tmp<rand>.json');
  assert.equal(nameShape('1b2c3d4e.x1z'), '<rand>.<rand>');
  assert.equal(nameShape('ff-w12-34'), 'ff-w#-#');
  assert.deepEqual(['ffa-1', 'editor-slot1', 'unity', 'bench.queue', 'agent15', 'p5'].map(expectedInRoot), [true, true, true, true, false, false]);
});

test('w11505: the audit: a baseline, then what is new by folder, kept across restarts, said again when quiet for six hours', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-'));
  const there: Record<string, string[]> = { '/r/tmp': ['ffa-1', 'old'], '/t': ['a'] };
  const sent: string[] = [];
  const logs: string[] = [];
  let now = Date.parse('2026-12-25T00:00:00Z');
  const look = () => {
    now += TEMP_AUDIT_MS;
    return tempAudit({ mode: 'warn', file: path.join(dir, 'a.json'), places: async () => [{ dir: '/r/tmp', root: true }, { dir: '/t' }], log: (l) => void logs.push(l), send: (l) => void sent.push(l), now: () => now, list: async (d) => { if (!there[d]) throw Object.assign(new Error('x'), { code: 'EACCES' }); return there[d]!; } });
  };
  assert.equal(await look(), undefined);
  assert.match(sent[0]!, /\(baseline\): \/r\/tmp: 1 there at the first look; \/t: 1 there/);
  there['/r/tmp']!.push('ffa-2', 'p5');
  there['/t']!.push('tmp.abcdefgh', 'tmp.ijklmnop');
  assert.match((await look())!, /\/r\/tmp: 1 new \(p# x1\); \/t: 2 new \(tmp\.<rand> x2\)/);
  assert.equal(sent.length, 2);
  for (let i = 0; i < 5; i++) assert.match((await look())!, /\/r\/tmp: 0 new; \/t: 0 new/);
  assert.equal(sent.length, 2, 'quiet hours are logged only');
  await look();
  assert.equal(sent.length, 3, 'and said every six hours');
  const t = there['/t']!;
  delete there['/t'];
  assert.match((await look())!, /\/t: not read \(EACCES\)/);
  there['/t'] = [...t, 'z'];
  assert.match((await look())!, /\/t: 1 new \(<other> x1\)/, 'compared with its last list');
  assert.equal(await tempAudit({ mode: 'off', file: '', places: async () => [], log: () => {}, send: () => {} }), undefined);
});
