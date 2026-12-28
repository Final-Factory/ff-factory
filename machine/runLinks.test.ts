/** w11777: the daemon's one look a start at the links of its install. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startCheck } from '../server/startChecks.ts';
import { tmpDir } from '../server/testTmp.ts';
import { runLinks, runLinksLines } from './runLinks.ts';

const link = (to: string, at: string): void => fs.symlinkSync(to, at, 'junction');
function install(t: TestContext) {
  const dir = fs.realpathSync.native(tmpDir('w11777-links-', t));
  const root = path.join(dir, 'root');
  const [own, run] = [path.join(root, 'daemon'), path.join(root, 'sandboxes', 'a')];
  for (const d of [path.join(own, 'logs'), path.join(own, 'node_modules', 'x'), path.join(root, 'secrets'), path.join(root, 'tmp'), run, path.join(dir, 'disk2')]) fs.mkdirSync(d, { recursive: true });
  return { dir, root, own, run, input: { root, appDir: own, work: [path.join(root, 'tmp'), path.join(root, 'sandboxes')] } };
}

test('links to where runs write are found, and no others', async (t) => {
  const { dir, root, own, run, input } = install(t);
  link(path.join(own, 'logs'), path.join(own, 'latest'));
  link(path.join(dir, 'gone'), path.join(own, 'gone'));
  link(path.join(dir, 'disk2'), path.join(root, 'voice')); // an open folder kept elsewhere
  link(own, path.join(run, 'inside')); // a run's own link is not looked at
  const none = await startCheck('sweep', 'runLinks', input);
  assert.deepEqual({ ...none, folders: 0 }, { folders: 0, links: 2, gone: 1, unread: 0, found: 0, first: [], cut: false });
  assert.ok(none.folders >= 4, `${none.folders}`);

  link(run, path.join(own, 'a'));
  link(path.join(own, 'a'), path.join(root, 'secrets', 'b'));
  link(path.join(root, 'tmp', 'later'), path.join(own, 'c')); // its end is not there yet
  link(path.join(dir, 'disk2'), path.join(own, 'd')); // where `voice` really is
  const before = fs.readdirSync(run);
  const got = runLinks(input);
  assert.deepEqual(got.first.map((f) => path.relative(root, f.at)).sort(), ['a', 'c', 'd'].map((n) => path.join('daemon', n)).concat(path.join('secrets', 'b')));
  assert.deepEqual([got.found, got.links, got.gone], [4, 6, 2]);
  assert.deepEqual(fs.readdirSync(run), before);
  const lines = runLinksLines(got);
  assert.match(lines[0]!, /^run links: 4 found .* 6 links \(2 with no end\)/);
  assert.equal(lines.length, 5);
});

test('it ends when its time is up, and says so', (t) => {
  const got = runLinks(install(t).input, 0);
  assert.deepEqual([got.cut, got.folders], [true, 0]);
  assert.match(runLinksLines(got)[0]!, /NOT all looked at/);
});

test('many found are counted, and the first told', (t) => {
  const { own, run, input } = install(t);
  for (let i = 0; i < 25; i++) link(run, path.join(own, `l${i}`));
  const lines = runLinksLines(runLinks(input));
  assert.match(lines[0]!, /^run links: 25 found/);
  assert.equal(lines.at(-1), 'run links: and 5 more (w11777)');
});

test('Windows: a junction listed as a plain folder is found', { skip: process.platform === 'win32' ? false : 'Windows only' }, (t) => {
  const { own, run, input } = install(t);
  link(`\\\\?\\Global\\${run}`, path.join(own, 'hidden'));
  assert.deepEqual(runLinks(input).first.map((f) => f.at), [path.join(own, 'hidden')]);
});
