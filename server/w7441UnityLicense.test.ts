import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foundationHomeEnv } from '../machine/unitySlots.ts';
import { ensureWorkerHome, linkUnityLicenses, unityLicenseDirParts } from './workerIsolation.ts';

/**
 * w7441 (found in w7428 on m5): a batch Unity build under a worker's own HOME (<root>/home/workers/<sandbox>) found an
 * empty ~/Library/Unity/licenses, started its own licensing client there and quit "No valid Unity Editor license found"
 * (exit 198). With the person's UnityEntitlementLicense.xml linked into the worker home it licensed (exit 0), and the
 * person's file kept its inode and mtime.
 */
/** w7441 follow-up (w7448 on LothDesktop): Windows makes a symlink only with Developer Mode or admin (EPERM otherwise).
 * The product links nothing on Windows (unityLicenseDirParts('win32') is undefined); the cases that make links here
 * run only where this process may make one. */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7441-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const noLinks = !canSymlink() && 'no symlinks here (Windows without Developer Mode or admin)';

function tree(t: { after: (f: () => void) => void }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w7441-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'ffw');
  const person = path.join(dir, 'person');
  fs.mkdirSync(root);
  return { root, person };
}

function personLicense(person: string, platform: NodeJS.Platform, name = 'UnityEntitlementLicense.xml'): string {
  const d = path.join(person, ...unityLicenseDirParts(platform)!);
  fs.mkdirSync(path.join(d, 'packages'), { recursive: true });
  const f = path.join(d, name);
  fs.writeFileSync(f, '<License/>');
  return f;
}

test('w7441: where the licenses are: macOS ~/Library/Unity/licenses, Linux ~/.config/unity3d/Unity/licenses, none on Windows', () => {
  assert.deepEqual(unityLicenseDirParts('darwin'), ['Library', 'Unity', 'licenses']);
  assert.deepEqual(unityLicenseDirParts('linux'), ['.config', 'unity3d', 'Unity', 'licenses']);
  assert.equal(unityLicenseDirParts('win32'), undefined);
});

for (const platform of ['darwin', 'linux'] as const) {
  test(`w7441: ensureWorkerHome links the person's Unity license into a fresh worker home (${platform}), and repeats safely`, { skip: noLinks }, (t) => {
    const { root, person } = tree(t);
    const lic = personLicense(person, platform);
    const before = fs.statSync(lic);
    const h = ensureWorkerHome(root, 'slot1', undefined, { personHome: person, platform });
    const linked = path.join(h.dir, ...unityLicenseDirParts(platform)!, 'UnityEntitlementLicense.xml');
    assert.ok(fs.lstatSync(linked).isSymbolicLink(), 'a link, so the Hub\'s refresh reaches it');
    assert.equal(fs.readlinkSync(linked), lic);
    assert.equal(fs.readFileSync(linked, 'utf8'), '<License/>');
    ensureWorkerHome(root, 'slot1', undefined, { personHome: person, platform });
    assert.equal(fs.readlinkSync(linked), lic, 'again: the same link');
    const after = fs.statSync(lic);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs, 'the person\'s file is never written');
  });
}

test('w7441: a stale link or a file a worker\'s Unity left is replaced; a folder is left alone; nothing to link, nothing made', { skip: noLinks }, (t) => {
  const { root, person } = tree(t);
  const home = path.join(root, 'home', 'workers', 'slot2');
  fs.mkdirSync(home, { recursive: true });
  assert.deepEqual(linkUnityLicenses(root, home, person, 'darwin'), [], 'the person has no license: nothing');
  assert.equal(fs.existsSync(path.join(home, 'Library')), false);
  const lic = personLicense(person, 'darwin');
  const other = personLicense(person, 'darwin', 'Unity_lic_token.xml');
  const to = path.join(home, 'Library', 'Unity', 'licenses');
  fs.mkdirSync(to, { recursive: true });
  const elsewhere = path.join(root, 'elsewhere.xml');
  fs.writeFileSync(elsewhere, 'keep');
  fs.symlinkSync(elsewhere, path.join(to, 'UnityEntitlementLicense.xml'));
  fs.writeFileSync(path.join(to, 'Unity_lic_token.xml'), 'stale copy');
  linkUnityLicenses(root, home, person, 'darwin');
  assert.equal(fs.readlinkSync(path.join(to, 'UnityEntitlementLicense.xml')), lic);
  assert.equal(fs.readlinkSync(path.join(to, 'Unity_lic_token.xml')), other);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'keep', 'the old link\'s target untouched');
  assert.equal(linkUnityLicenses(root, home, person, 'win32').length, 0, 'Windows: nothing');
});

test('w7441: a licenses folder in the worker home that is a link stops it; ensureWorkerHome still makes the home and warns', { skip: noLinks }, (t) => {
  const { root, person } = tree(t);
  personLicense(person, 'darwin');
  const home = path.join(root, 'home', 'workers', 'slot3');
  fs.mkdirSync(path.join(home, 'Library', 'Unity'), { recursive: true });
  const outside = path.join(person, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(home, 'Library', 'Unity', 'licenses'));
  const warned: string[] = [];
  const h = ensureWorkerHome(root, 'slot3', undefined, { personHome: person, platform: 'darwin', warn: (l) => warned.push(l) });
  assert.equal(h.dir, home);
  assert.match(warned.join('\n'), /no Unity license linked .*is a link/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written through the link');
});

test('w7441: a unity-slot child on a Mac under a moved HOME gets Foundation\'s home there too; the person\'s home, a set one or Linux unchanged', () => {
  const env = { HOME: '/ffw/home/workers/slot1', KEEP: '1' };
  assert.deepEqual(foundationHomeEnv(env, '/Users/u', 'darwin'), { ...env, CFFIXED_USER_HOME: '/ffw/home/workers/slot1' });
  const own = { HOME: '/Users/u/' };
  assert.equal(foundationHomeEnv(own, '/Users/u', 'darwin'), own);
  const set = { HOME: '/ffw/home', CFFIXED_USER_HOME: '/ffw/home' };
  assert.equal(foundationHomeEnv(set, '/Users/u', 'darwin'), set);
  assert.equal(foundationHomeEnv(env, '/Users/u', 'linux'), env);
  assert.equal(foundationHomeEnv({}, '/Users/u', 'darwin').CFFIXED_USER_HOME, undefined);
});
