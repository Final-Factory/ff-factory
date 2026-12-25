import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installMktempShim, mktempShimText } from './mktempShim.ts';

const dir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-mktemp-')));

test('w11505: the shim is written on macOS over the system mktemp only, and never over a file that is not ours', () => {
  const bin = dir();
  const sys = (p: string) => p === '/usr/bin/mktemp';
  assert.equal(installMktempShim(bin, '/usr/bin:/bin', 'linux', sys), 'none');
  assert.equal(installMktempShim(bin, '/usr/bin:/bin', 'win32', sys), 'none');
  assert.equal(installMktempShim(bin, `${bin}:/usr/bin`, 'darwin', sys), 'written');
  assert.equal(installMktempShim(bin, `${bin}:/usr/bin`, 'darwin', sys), 'written');
  assert.equal(installMktempShim(bin, '/opt/gnubin:/usr/bin', 'darwin', () => true), 'removed', 'a GNU mktemp first on the PATH follows TMPDIR itself');
  fs.writeFileSync(path.join(bin, 'mktemp'), 'mine');
  assert.equal(installMktempShim(bin, '/usr/bin', 'darwin', sys), 'none');
  assert.equal(fs.readFileSync(path.join(bin, 'mktemp'), 'utf8'), 'mine');
});

test('w11505: what the shim hands the real mktemp', { skip: process.platform === 'win32' }, () => {
  const d = dir();
  const own = path.join(d, 'own folder');
  fs.mkdirSync(own);
  const real = path.join(d, 'real');
  fs.writeFileSync(real, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
  const shim = path.join(d, 'mktemp');
  fs.writeFileSync(shim, mktempShimText(real), { mode: 0o755 });
  const ask = (args: string[], tmp: string | undefined = own) => spawnSync(shim, args, { encoding: 'utf8', env: { FF_OWN_TEMP: 'on', PATH: '/usr/bin:/bin', ...(tmp ? { TMPDIR: tmp } : {}) } }).stdout.split('\n').slice(0, -1);
  const X = 'XXXXXXXXXX';
  assert.deepEqual(ask([]), [`${own}/tmp.${X}`]);
  assert.deepEqual(ask(['-d'], `${own}/`), ['-d', `${own}/tmp.${X}`]);
  assert.deepEqual(ask(['-d', '-t', 'foo']), ['-d', `${own}/foo.${X}`]);
  assert.deepEqual(ask(['-dt', 'foo bar']), ['-d', `${own}/foo bar.${X}`]);
  assert.deepEqual(ask(['-qd', '-tfoo']), ['-q', '-d', `${own}/foo.${X}`]);
  assert.deepEqual(ask(['-p', '/x', '-t', 'foo']), [`/x/foo.${X}`]);
  assert.deepEqual(ask(['-d', '/x/a.XXXX']), ['-d', '/x/a.XXXX'], 'its own template');
  assert.deepEqual(ask(['-d', '-p', '/x', 'a.XXXX']), ['-d', '-p', '/x', 'a.XXXX']);
  assert.deepEqual(ask(['-t', 'foo', '/x/b.XX']), [`${own}/foo.${X}`, '/x/b.XX']);
  assert.deepEqual(ask(['--tmpdir', '-d']), ['--tmpdir', '-d']);
  assert.deepEqual(ask(['-z']), ['-z']);
  assert.deepEqual(ask(['-d'], path.join(d, 'gone')), ['-d'], 'no such TMPDIR: the real one as called');
});

test('w11505: the real macOS mktemp through the shim makes its files in TMPDIR', { skip: process.platform !== 'darwin' }, () => {
  const d = dir();
  assert.equal(installMktempShim(d, '/usr/bin'), 'written');
  for (const args of [[], ['-d'], ['-d', '-t', 'foo'], ['-t', 'foo'], ['-qd']]) {
    const r = spawnSync(path.join(d, 'mktemp'), args, { encoding: 'utf8', env: { ...process.env, FF_OWN_TEMP: 'warn', TMPDIR: d } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(path.dirname(r.stdout.trim()), d, args.join(' '));
    assert.equal(fs.statSync(r.stdout.trim()).isDirectory(), args.some((a) => a.includes('d')));
  }
});
