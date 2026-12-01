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

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
// The shell that evals take's lines: bash on Mac and Linux, git's own Git Bash on Windows (never WSL's bash.exe in System32).
const shellFor = () => {
  if (!isWin) return spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim() || undefined;
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
  const top = git && path.resolve(git, '..', '..', '..');
  return [path.join(top, 'bin', 'bash.exe'), path.join(top, 'usr', 'bin', 'bash.exe')].find((b) => top && fs.existsSync(b));
};

test('w7476: another channel under worker isolation unsets RUSTUP_HOME, so rustup installs in the worker\'s own home, never the person\'s', () => {
  const wt = tmp();
  toml(wt, '1.95.0');
  const home = path.join(wt, 'rust', 'rustup');
  const bin = path.join(home, 'toolchains', '1.94.0-x86_64-unknown-linux-gnu', 'bin');
  const before = path.join(wt, "the person's", '.rustup');
  const off = lines({ bin, home, before }, wt);
  assert.equal(off.out.length, 3);
  assert.equal(off.out[1], 'unset RUSTUP_HOME', 'never `export RUSTUP_HOME=<the person\'s>` (w7393 did): that is outside the root');
  assert.ok(!off.out.join('\n').includes(before), 'the person\'s home is not named in the lines');
  assert.match(off.said, /WARNING: RUSTUP_HOME is unset here, so rustup installs 1\.95\.0 under your own home in the worker root \(about 600 MB, once\), not in .*the person's\/\.rustup outside it \(w7476, warn-only\)\n$/);
  assert.ok(!/taken off PATH here too/.test(off.said), 'the pinned rustup stays on PATH (#1823\'s swap is gone)');
  const fresh = lines({ bin, home }, wt);
  assert.deepEqual(fresh.out.slice(1, 2), ['unset RUSTUP_HOME'], 'none before: the same');
  assert.match(fresh.said, /not in the person's ~\/\.rustup outside it/);
  // Recovery: with worker isolation's home part off, RUSTUP_HOME is not the pinned one, and is left as it was (w7183).
  assert.equal(lines({ bin, home: path.join(wt, 'elsewhere') }, wt).out.length, 1, 'a RUSTUP_HOME of its own is left as it was');
  assert.equal(lines({ bin, home: before, before }, wt).out.length, 1, 'the person\'s, set by hand: left as it was');
  assert.equal(lines({ bin }, wt).out.length, 1, 'no isolation: as w7183');
  toml(wt, PINNED_RUST.toolchain);
  assert.deepEqual(lines({ bin, home, before }, wt).out, [], 'the pinned channel: RUSTUP_HOME stays the pinned one');
  // The lines in the shell agents eval them in: Git Bash's /c/... forms on Windows (cygpath), bash elsewhere.
  toml(wt, '1.95.0; echo $(touch pwned)');
  const odd = lines({ bin, home, before }, wt);
  const sh = shellFor();
  if (!sh) return assert.ok(!isWin, 'Git Bash is found on Windows');
  const rustupBin = path.join(wt, 'rust', 'bin');
  const withCargo = path.join(wt, 'cargo bin');
  for (const d of [rustupBin, withCargo]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(rustupBin, isWin ? 'rustup.exe' : 'rustup'), '#!/bin/sh\necho pinned\n', { mode: 0o755 });
  fs.writeFileSync(path.join(withCargo, isWin ? 'cargo.exe' : 'cargo'), '#!/bin/sh\necho cargo\n', { mode: 0o755 });
  const run = (r: typeof off, extra: string[]) => {
    const dirs = [bin, rustupBin, ...extra];
    const script = [
      `cd ${q(wt)}`,
      `_d=; for _x in ${dirs.map(q).join(' ')}; do [ -x /usr/bin/cygpath ] && _x=$(/usr/bin/cygpath -u "$_x"); _d="$_d$_x:"; done`,
      'PATH="$_d/usr/bin:/bin"; unset _d _x',
      `export RUSTUP_HOME=${q(home)}`,
      ...r.out,
      `printf '%s|%s|%s|%s' "$PATH" "\${RUSTUP_HOME-unset}" "$(command -v rustup)" "$(ls)"`,
    ].join('\n');
    const res = spawnSync(sh, ['-c', script], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return { parts: res.stdout.split('|'), err: res.stderr };
  };
  const posix = (p: string) => (isWin ? spawnSync(sh, ['-c', `/usr/bin/cygpath -u ${q(p)}`], { encoding: 'utf8' }).stdout.trim() : p);
  const got = run(off, [withCargo]);
  assert.equal(got.parts[0], [posix(rustupBin), posix(withCargo), '/usr/bin', '/bin'].join(':'), 'the toolchain bin goes, the pinned rustup stays');
  assert.equal(got.parts[1], 'unset');
  assert.match(got.parts[2], /\/rust\/bin\/rustup(\.exe)?$/, 'rustup is the pinned one');
  assert.ok(!/no cargo on PATH/.test(got.err), 'a cargo on PATH: nothing said');
  const none = run(odd, []);
  assert.equal(none.parts[1], 'unset');
  assert.ok(!none.parts[3].includes('pwned'), 'a channel with $(...) in it runs nothing (it is quoted)');
  if (!spawnSync(sh, ['-c', 'PATH=/usr/bin:/bin; command -v cargo'], { encoding: 'utf8' }).stdout.trim()) {
    assert.match(none.err, /no cargo on PATH off the pin: rustup toolchain install 1\.95\.0; echo \$\(touch pwned\), then rustup run/);
  }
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
  // Without the pinned folder of the agent that runs the test (w7476: a worker's own FF_PINNED_RUST_BIN made this fail there).
  const before = findRustc({ ...process.env, FF_PINNED_RUST_BIN: undefined }, dir)?.cmd;
  assert.equal(findRustc({ ...process.env, FF_PINNED_RUST_BIN: path.join(dir, 'nothing') }, dir)?.cmd, before);
});
