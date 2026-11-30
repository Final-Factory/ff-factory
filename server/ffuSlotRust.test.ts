import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findRustc, pinnedRustLines } from '../machine/ffuSlots.ts';
import { PINNED_RUST } from './rustPin.ts';

const isWin = process.platform === 'win32';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffuslotrust-'));
const lines = (rust: Parameters<typeof pinnedRustLines>[0], wt: string) => {
  const said: string[] = [];
  const out = pinnedRustLines(rust, wt, (s) => void said.push(s));
  return { out, said: said.join('') };
};
const toml = (wt: string, channel: string) => fs.writeFileSync(path.join(wt, 'rust-toolchain.toml'), `# pinned\n[toolchain]\nchannel = "${channel}"\ncomponents = ["clippy", "rustfmt"]\n`);

test('w7183: with no pinned Rust on PATH, take says why and the computer\'s Rust stays', () => {
  const wt = tmp();
  const a = lines({ why: 'no file at /ffw/daemon/rust-1.94.0/rustup/toolchains/x/bin/rustc' }, wt);
  assert.deepEqual(a.out, []);
  assert.match(a.said, /pinned Rust 1\.94\.0 is not on your PATH \(no file at .*\): cargo is the computer's \(w7183, warn-only\)\n$/);
  const b = lines(undefined, wt);
  assert.deepEqual(b.out, []);
  assert.match(b.said, /your agent started before its daemon put it there/, 'an agent of an older daemon names no reason');
  assert.match(lines({ why: '' }, wt).said, /before its daemon/);
});

test('w7183: a checkout that asks for the pinned channel, or for none, keeps the pinned Rust first and says so', () => {
  const wt = tmp();
  const bin = path.join(wt, 'pinned', 'bin');
  const none = lines({ bin }, wt);
  assert.deepEqual(none.out, []);
  assert.match(none.said, /cargo and rustc are the pinned Rust 1\.94\.0 \(.*pinned\/bin; w7183\)\n$/);
  toml(wt, PINNED_RUST.toolchain);
  const same = lines({ bin }, wt);
  assert.deepEqual(same.out, []);
  assert.match(same.said, /as rust-toolchain\.toml asks; w7183/);
  assert.ok(!same.said.includes('WARNING'));
});

test('w7183: a checkout whose rust-toolchain.toml asks for another channel takes the pinned folder off PATH, with a WARNING', { skip: isWin && 'bash: Mac and Linux (measured by hand in Git Bash on BEAST)' }, () => {
  const wt = tmp();
  const bin = path.join(wt, 'pin ned', '1.94.0-x86_64-unknown-linux-gnu', 'bin');
  toml(wt, '1.95.0');
  const r = lines({ bin }, wt);
  assert.match(r.said, /WARNING: this checkout's rust-toolchain\.toml asks for 1\.95\.0, not the pinned 1\.94\.0/);
  assert.equal(r.out.length, 1);
  const PATH = [bin, '/usr/local/bin', bin, '/usr/bin:/bin'].join(':');
  const sh = spawnSync('bash', ['-c', `${r.out[0]}\nprintf '%s' "$PATH"`], { env: { ...process.env, PATH }, encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr);
  assert.equal(sh.stdout, '/usr/local/bin:/usr/bin:/bin', 'every entry that is the folder goes, the rest stay in order');
  const other = spawnSync('bash', ['-c', `${r.out[0]}\nprintf '%s' "$PATH"`], { env: { ...process.env, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(other.stdout, '/usr/bin:/bin', 'a PATH without it is left as it was');
});

test('w7183: findRustc takes the pinned rustc first, and a missing or broken one falls back to the PATH as before', { skip: isWin && 'a fake rustc is a shell script: Mac and Linux' }, () => {
  const dir = tmp();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const rustc = path.join(bin, 'rustc');
  fs.writeFileSync(rustc, '#!/bin/sh\necho "rustc 1.94.0"\n', { mode: 0o755 });
  const env = { ...process.env, FF_PINNED_RUST_BIN: bin };
  assert.equal(findRustc(env, dir)?.cmd, rustc);
  fs.writeFileSync(rustc, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.notEqual(findRustc(env, dir)?.cmd, rustc, 'a pinned rustc that fails is not used');
  fs.rmSync(rustc);
  assert.notEqual(findRustc(env, dir)?.cmd, rustc, 'nor one that is not there');
});

test('w7183: findRustc with a pinned folder that has no rustc in it gives what it gave before', () => {
  const dir = tmp();
  const before = findRustc({ ...process.env }, dir)?.cmd;
  assert.equal(findRustc({ ...process.env, FF_PINNED_RUST_BIN: path.join(dir, 'nothing') }, dir)?.cmd, before);
});
