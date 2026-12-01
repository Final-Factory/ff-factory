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

test('w7183: a checkout whose rust-toolchain.toml asks for another channel takes the pinned folder off PATH, with a WARNING', { skip: isWin && 'bash: Mac and Linux, and by hand in Git Bash on BEAST' }, () => {
  const wt = tmp();
  const bin = path.join(wt, 'pin ned', '1.94.0-x86_64-unknown-linux-gnu', 'bin');
  toml(wt, '1.95.0');
  const r = lines({ bin }, wt);
  assert.match(r.said, /WARNING: this checkout's rust-toolchain\.toml asks for 1\.95\.0, not the pinned 1\.94\.0/);
  assert.equal(r.out.length, 1);
  // The shell by its full path: spawnSync looks a bare name up in the PATH it is given, which here may be only the folder.
  const at = (shell: string) => spawnSync('sh', ['-c', `command -v ${shell}`], { encoding: 'utf8' }).stdout.trim();
  const run = (PATH: string, shell = 'bash') => spawnSync(at(shell), [...(shell === 'zsh' ? ['-f'] : []), '-c', `${r.out[0]}\nprintf '%s|%s' "$PATH" "\${_ffb-}\${_ffp-}\${_ffr-}"`], { env: { ...process.env, PATH }, encoding: 'utf8' });
  const off = (PATH: string, shell = 'bash') => {
    const sh = run(PATH, shell);
    assert.equal(sh.status, 0, sh.stderr);
    const [got, left] = sh.stdout.split('|');
    assert.equal(left, '', 'no variable of its own is left behind');
    return got;
  };
  assert.equal(off([bin, '/usr/local/bin', bin, '/usr/bin:/bin'].join(':')), '/usr/local/bin:/usr/bin:/bin', 'every entry that is the folder goes, the rest stay in order');
  assert.equal(off([bin, bin, '/usr/bin'].join(':')), '/usr/bin', 'two copies side by side both go (w7184)');
  assert.equal(off(`${bin}/:/usr/bin`), '/usr/bin', 'and one with a trailing / (w7184)');
  assert.equal(off('/usr/bin:/bin'), '/usr/bin:/bin', 'a PATH without it is left as it was');
  assert.match(run('/usr/bin:/bin').stderr, /not found on PATH .*: PATH is as it was/, 'and says so, after the WARNING that it is taken off (w7190)');
  const sh = run(bin);
  assert.equal(sh.stdout.split('|')[0], bin, 'a PATH that would end up empty is kept as it was (w7184)');
  assert.match(sh.stderr, /PATH is left as it was/);
  // A regex character or a # in the folder is a plain string here (w7184: sed took . as any character, and # broke it).
  const odd = path.join(wt, 'a#b', '1.94.0', 'bin');
  const r2 = lines({ bin: odd }, wt);
  const lookalike = path.join(wt, 'a#b', '1x94y0', 'bin');
  const sh2 = spawnSync(at('bash'), ['-c', `${r2.out[0]}\nprintf '%s' "$PATH"`], { env: { ...process.env, PATH: [odd, lookalike, '/usr/bin'].join(':') }, encoding: 'utf8' });
  assert.equal(sh2.status, 0, sh2.stderr);
  assert.equal(sh2.stdout, `${lookalike}:/usr/bin`);
  // A Mac's agents' shell is zsh: the same line there, where zsh is installed (-f: no ~/.zshenv, whose rustup line would put
  // ~/.cargo/bin ahead of the PATH made up here, w7190).
  if (at('zsh')) assert.equal(off([bin, bin, '/usr/bin'].join(':'), 'zsh'), '/usr/bin', 'zsh too');
  if (at('sh')) assert.equal(off([bin, '/usr/bin'].join(':'), 'sh'), '/usr/bin', 'and plain sh');
});

test('w7393: another channel under worker isolation gives the computer\'s rustup its RUSTUP_HOME back, or its own default', () => {
  const wt = tmp();
  toml(wt, '1.95.0');
  const home = path.join(wt, 'rust', 'rustup');
  const bin = path.join(home, 'toolchains', '1.94.0-x86_64-unknown-linux-gnu', 'bin');
  const before = path.join(wt, "the person's", '.rustup');
  const back = lines({ bin, home, before }, wt);
  assert.equal(back.out.length, 2);
  assert.equal(back.out[1], `export RUSTUP_HOME='${before.replace(/'/g, `'\\''`)}'`);
  assert.match(back.said, /WARNING: RUSTUP_HOME is .*\.rustup again here, the computer's rustup's own, outside the worker root \(w7393, warn-only\)\n$/);
  const own = lines({ bin, home }, wt);
  assert.deepEqual(own.out.slice(1), ['unset RUSTUP_HOME'], 'the pinned home, none before: rustup\'s default under the worker\'s own home');
  assert.match(own.said, /RUSTUP_HOME is unset here, so the computer's rustup keeps 1\.95\.0 under your own home \(w7393\)/);
  assert.equal(lines({ bin, home: path.join(wt, 'elsewhere') }, wt).out.length, 1, 'a RUSTUP_HOME of its own is left as it was');
  assert.equal(lines({ bin }, wt).out.length, 1, 'no isolation: as w7183');
  toml(wt, PINNED_RUST.toolchain);
  assert.deepEqual(lines({ bin, home, before }, wt).out, [], 'the pinned channel: RUSTUP_HOME stays the pinned one');
  if (isWin) return;
  const sh = spawnSync('bash', ['-c', `${back.out.join('\n')}\nprintf '%s' "$RUSTUP_HOME"`], { env: { ...process.env, RUSTUP_HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr);
  assert.equal(sh.stdout, before);
});

test('w7464: another channel with the person\'s RUSTUP_HOME back takes the pinned rustup off PATH too, unless the computer has no rustup of its own', () => {
  const wt = tmp();
  toml(wt, '1.95.0');
  const home = path.join(wt, 'rust', 'rustup');
  const bin = path.join(home, 'toolchains', '1.94.0-x86_64-unknown-linux-gnu', 'bin');
  const before = path.join(wt, 'person', '.rustup');
  const rustupBin = path.join(wt, 'rust', 'bin');
  assert.equal(lines({ bin, home, before }, wt).out.length, 2, 'no pinned rustup beside the home: nothing more (as w7393)');
  const exe = isWin ? 'rustup.exe' : 'rustup';
  fs.mkdirSync(rustupBin, { recursive: true });
  fs.writeFileSync(path.join(rustupBin, exe), '#!/bin/sh\necho pinned\n', { mode: 0o755 });
  const back = lines({ bin, home, before }, wt);
  assert.equal(back.out.length, 3);
  assert.match(back.said, /WARNING: the pinned rustup \(.*\/rust\/bin\) is taken off PATH here too, so that home is run by the computer's own rustup \(w7464, warn-only\)\n$/);
  assert.equal(lines({ bin, home }, wt).out.length, 2, 'none before: RUSTUP_HOME unset, the pinned rustup stays (w7393)');
  toml(wt, PINNED_RUST.toolchain);
  assert.deepEqual(lines({ bin, home, before }, wt).out, [], 'the pinned channel: nothing moves');
  if (isWin) return;
  const own = path.join(wt, 'person', '.cargo', 'bin');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'rustup'), '#!/bin/sh\necho own\n', { mode: 0o755 });
  const run = (PATH: string) => spawnSync('/bin/sh', ['-c', `${back.out.join('\n')}\nprintf '%s|%s|%s' "$(rustup)" "$PATH" "\${_ffo-}"`], { env: { ...process.env, RUSTUP_HOME: home, PATH }, encoding: 'utf8' });
  const withOwn = run([bin, rustupBin, '/usr/bin', '/bin', own].join(':'));
  assert.equal(withOwn.status, 0, withOwn.stderr);
  assert.equal(withOwn.stdout, `own|${['/usr/bin', '/bin', own].join(':')}|`, 'the person\'s own rustup runs its own home');
  const noOwn = run([bin, rustupBin, '/usr/bin', '/bin'].join(':'));
  assert.equal(noOwn.status, 0, noOwn.stderr);
  assert.equal(noOwn.stdout, `pinned|${[rustupBin, '/usr/bin', '/bin'].join(':')}|`, 'no rustup of its own (LothDesktop): the pinned one stays');
  assert.match(noOwn.stderr, /no rustup of its own on PATH, so the pinned rustup stays \(w7464\)/);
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
