import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildsOutsideSlots, ffuSlotBuildHook, FFU_SLOT_BUILD_NOTE, FFU_SLOT_BUILD_NOTE_EVERY_MS } from './ffuSlotBuildHook.ts';
import { checkFfuBuildOutsideSlot, ffuBuildsOutsideSlots, ffuSlotFenced } from './ffuSlotBuildGuard.ts';
import { sandboxGuard, withoutTextArgs } from './guard.ts';
import { MEDIUM_AGENT_VAR } from '../machine/mediumFolders.ts';
import { failedSetupStdout } from '../machine/ffuSlots.ts';

function root(t: { after: (f: () => void) => void }, slots?: object) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'ffu-build-hook-'));
  t.after(() => fs.rmSync(r, { recursive: true, force: true }));
  if (slots) {
    fs.mkdirSync(path.join(r, 'ffu-sandboxes'));
    fs.writeFileSync(path.join(r, 'ffu-sandboxes', 'slots.json'), JSON.stringify(slots));
  }
  return r;
}
const call = (command: string, cwd = 'F:/ffw/tmp/ffa-1/ffu') =>
  ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, cwd, session_id: 's', transcript_path: '', tool_response: {}, tool_use_id: 'u' }) as never;
const note = (out: unknown) => (out as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
const signal = { signal: new AbortController().signal };
/** ffu's root Cargo.toml as the guard reads it (review w7891: a build is ffu by its Cargo.toml, not by a folder's name). */
const FFU_TOML = '[workspace]\nmembers = ["crates/*"]\n[workspace.dependencies]\nffu-sim = { path = "crates/ffu-sim" }\n';
const fakeClone = (p: string) => (p.replace(/\\/g, '/') === 'F:/ffw/tmp/ffa-1/ffu/Cargo.toml' ? FFU_TOML : undefined);
/** A worker's own ffu clone on disk, for the hook (which reads the real Cargo.toml). */
function ffuClone(r: string): string {
  const d = path.join(r, 'tmp', 'ffa-1', 'ffu');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'Cargo.toml'), FFU_TOML);
  return d;
}

test('w5885: a cargo build outside the ffu slots is told apart from one in a slot, and from no build', () => {
  const slots = 'F:/ffw/ffu-sandboxes';
  assert.equal(buildsOutsideSlots('CARGO_TARGET_DIR="$TMPDIR/ffu-target" cargo test --workspace', 'F:/ffw/tmp/ffa-1/ffu', slots, undefined, fakeClone), true);
  assert.equal(buildsOutsideSlots('cd "$TMPDIR/ffu" && cargo +1.94.0 clippy --all-targets', undefined, slots, { TMPDIR: 'F:/ffw/tmp/ffa-1' }, fakeClone), true);
  assert.equal(buildsOutsideSlots('cargo build', 'F:\\ffw\\ffu-sandboxes\\slot2\\ffu', slots), false, 'cwd in a slot');
  assert.equal(buildsOutsideSlots('cd F:/ffw/ffu-sandboxes/slot1/ffu && cargo test', 'F:/ffw/sandboxes/slot4', slots), false, 'cd into a slot');
  assert.equal(buildsOutsideSlots('eval "$(ffu-slot where)" && cargo test', 'F:/x', slots), false, 'the slot set up in the command');
  assert.equal(buildsOutsideSlots('git -C "$TMPDIR/ffu" merge origin/main', 'F:/x', slots), false, 'a light clone with no build');
  assert.equal(buildsOutsideSlots('cargo --version', 'F:/x', slots), false);
});

test('w5885: a worker holding no slot that builds ffu elsewhere is told to wait for one, once per stretch; a holder is not', async (t) => {
  const r = root(t, { slots: [{ id: 'slot1', holder: 'other', takenAt: 0 }] });
  let clock = 1_000_000;
  const h = ffuSlotBuildHook({ root: r, session: 'me', now: () => clock });
  const cwd = ffuClone(r);
  const first = note(await h(call('CARGO_TARGET_DIR="$TMPDIR/ffu-target" cargo test', cwd), undefined, signal));
  assert.equal(first, FFU_SLOT_BUILD_NOTE);
  assert.match(first!, /ffu-slot take --wait 9/);
  assert.match(first!, /never build ffu in your temp folder/);
  clock += 60_000;
  assert.equal(note(await h(call('cargo test', cwd), undefined, signal)), undefined, 'not again at once');
  clock += FFU_SLOT_BUILD_NOTE_EVERY_MS;
  assert.equal(note(await h(call('cargo test', cwd), undefined, signal)), FFU_SLOT_BUILD_NOTE, 'again after the interval');
  const holder = ffuSlotBuildHook({ root: r, session: 'other', now: () => clock });
  assert.equal(note(await holder(call('cargo test', cwd), undefined, signal)), undefined, 'the slot holder builds where it likes; ffuTargetGuard covers a temp target');
});

test('w5885: a machine with no ffu-sandboxes folder (no ffu-slot) is left alone', async (t) => {
  const r = root(t);
  const h = ffuSlotBuildHook({ root: r, session: 'me' });
  assert.equal(note(await h(call('cargo test'), undefined, signal)), undefined);
});

test('w5920: a command that releases its slot is not noted (it held one while cargo ran; slots.json is read after)', async (t) => {
  const r = root(t, { slots: [] });
  const h = ffuSlotBuildHook({ root: r, session: 'me' });
  const cwd = ffuClone(r);
  assert.equal(note(await h(call('cargo test -p ffu-sim && ffu-slot release', cwd), undefined, signal)), undefined);
  assert.equal(note(await h(call('cargo test -p ffu-sim', cwd), undefined, signal)), FFU_SLOT_BUILD_NOTE);
});

test('w5920 review (w7886): every cargo build with the measurement opt-out is logged', async (t) => {
  const r = root(t, { slots: [] });
  const lines: string[] = [];
  const h = ffuSlotBuildHook({ root: r, session: 'me', log: (l) => lines.push(l) });
  assert.equal(note(await h(call('FF_FFU_SLOT_FENCE=off cargo build -p ffu-client'), undefined, signal)), undefined);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /me ran a cargo build with FF_FFU_SLOT_FENCE=off/);
});

// w5920: the guard (server/ffuSlotBuildGuard.ts) is tested here, in the note's file, so the suite keeps its file count
// and node --test-shard deals the CI shards as before (a new file shifted heavy files into shard 1 past its 10 min watchdog).

/** w5920: a worker holding no ffu slot is refused a cargo build of ffu outside the slots (server/ffuSlotBuildGuard.ts). */

function machine(t: { after: (f: () => void) => void }, o: { slots?: boolean; shim?: boolean; holder?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w5920-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tmp = path.join(root, 'tmp', 'ffa-aaaa1111');
  const bin = path.join(root, 'bin');
  // a worker's own ffu clone (the w5885 temp builds), a crate inside it, and another Rust project
  fs.mkdirSync(path.join(tmp, 'ffu', 'crates', 'ffu-sim'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ffu', 'Cargo.toml'), '[workspace]\nmembers = ["crates/ffu-sim", "crates/ffu-client"]\n');
  fs.writeFileSync(path.join(tmp, 'ffu', 'crates', 'ffu-sim', 'Cargo.toml'), '[package]\nname = "ffu-sim"\n');
  fs.mkdirSync(path.join(tmp, 'other'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'other', 'Cargo.toml'), '[package]\nname = "sccache-probe"\n');
  // review w7886: single crates that are not ffu, in folders whose names hold "ffu"
  for (const [d, n] of [['probe-ffu', 'probe'], ['diffusion', 'diffusion'], ['ffu-notes', 'notes # not ffu-sim']] as const) {
    fs.mkdirSync(path.join(tmp, d), { recursive: true });
    fs.writeFileSync(path.join(tmp, d, 'Cargo.toml'), `[package]\nname = "${n.split(' ')[0]}"\n# ${n}\n`);
  }
  if (o.slots !== false) {
    fs.mkdirSync(path.join(root, 'ffu-sandboxes', 'slot1', 'ffu'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: o.holder ?? 'other', takenAt: 0 }] }));
  }
  fs.mkdirSync(bin, { recursive: true });
  if (o.shim !== false) fs.writeFileSync(path.join(bin, 'ffu-slot'), '#!/bin/sh\n');
  const env = { TMPDIR: tmp, HOME: path.join(root, 'home'), PATH: [bin, '/usr/bin'].join(path.delimiter) };
  return { root, tmp, env, slots: path.join(root, 'ffu-sandboxes'), ctx: { env, root, session: 'aaaa1111' } };
}

test('w5920: real ffu builds outside a slot are found, wherever the text says they run', (t) => {
  const m = machine(t);
  const sb = path.join(m.root, 'sandboxes', 'agent-work', 'agent3');
  for (const [cmd, cwd] of [
    ['cd "$TMPDIR/ffu" && cargo test --workspace --all-features --locked', sb],
    ['cd $TMPDIR/ffu/crates/ffu-sim && cargo +1.94.0 clippy --all-targets -- -D warnings', sb],
    ['CARGO_TARGET_DIR="$TMPDIR/ffu-target" cargo build --release -p ffu-client', path.join(m.tmp, 'ffu')],
    ['cargo nextest run -p ffu-sim', path.join(m.tmp, 'ffu', 'crates', 'ffu-sim')],
    ['git -C "$TMPDIR/ffu" fetch -q && cargo check --manifest-path "$TMPDIR/ffu/Cargo.toml"', sb],
    ['timeout 600 cargo test -p ffu-sim 2>&1 | tail -40', path.join(m.tmp, 'ffu')],
    ['export PATH=$HOME/.cargo/bin:$PATH; cd "$WORK/ffu" && cargo build -p ffu-client', sb],
    ['cd "$WORK" && cargo test --package=ffu-sim', sb],
    ['cargo build --manifest-path "$WORK/ffu/Cargo.toml"', sb],
    [`git clone -q x "$TMPDIR/ffu2" && cd "$TMPDIR/ffu2" && cargo build`, sb],
    [`bash <<'EOF'\ncd "$TMPDIR/ffu"\ncargo test -p ffu-sim\nEOF`, sb],
    ['(cd "$TMPDIR/ffu" && cargo run --bin ffu -- --frames 10)', sb],
    // review w7886's misses
    ['(cd "$TMPDIR/ffu" && cargo build)', sb],
    ['D=$TMPDIR/ffu; cd $D && cargo test', sb],
    ['Push-Location "$TMPDIR/ffu"; cargo b', sb],
    ['cd "$TMPDIR/ffu" && echo "ffu-slot take later"; cargo build', sb],
    ['cd "$TMPDIR/ffu" && echo "FF_FFU_SLOT_FENCE=off"; cargo build', sb],
  ] as const)
    assert.equal(ffuBuildsOutsideSlots(cmd, cwd, m.slots, m.env).length, 1, cmd);
});

test('w5920: no false positive for cargo as data, in a slot, set up in the command, or another Rust project', (t) => {
  const m = machine(t);
  const sb = path.join(m.root, 'sandboxes', 'agent-work', 'agent3');
  const ffuClone = path.join(m.tmp, 'ffu');
  for (const [cmd, cwd, why] of [
    [`grep -n "cargo test" .github/workflows/ci.yml`, ffuClone, 'a grep pattern'],
    [`rg 'cargo build --release' docs | head`, ffuClone, 'an rg pattern'],
    [`echo "run cargo test -p ffu-sim next"`, ffuClone, 'an echo'],
    [`git commit -qm "w1: cargo test -p ffu-sim passes"`, ffuClone, 'a commit message'],
    [`gh pr create --title "x" --body "Ran cargo clippy on ffu"`, ffuClone, 'a PR body'],
    [`python3 - <<'EOF'\ns = "cargo build of ffu outside an ffu slot"\nprint(s)\nEOF`, ffuClone, 'a heredoc read by python (the w5920 worker\'s own edit)'],
    [`cat > "$TMPDIR/leg.sh" <<'EOF'\ncargo test -p ffu-sim\nEOF`, sb, 'a script written, not run'],
    [`gh run view 1 --log-failed | grep "cargo test"`, sb, 'a CI log read'],
    ['cargo --version && cargo fmt --check', ffuClone, 'no build subcommand'],
    ['cargo build', path.join(m.slots, 'slot1', 'ffu'), 'cwd in a slot'],
    [`cd ${m.slots}/slot1/ffu && cargo test -p ffu-sim`, sb, 'cd into a slot'],
    ['eval "$(ffu-slot take --branch w1)" && cargo test -p ffu-sim', sb, 'the slot set up in the command'],
    ['eval "$(ffu-slot where)"; cargo build -p ffu-client', sb, 'back to the slot in the command'],
    ['cd "$TMPDIR/other" && cargo build --release', sb, 'another Rust project (no ffu- crate)'],
    ['cargo test', path.join(m.tmp, 'other'), 'another Rust project, by cwd'],
    ['cd "$SOMEWHERE" && cargo build', sb, 'an unknown folder and no word of ffu'],
    ['git -C "$TMPDIR/ffu" merge origin/main', sb, 'a light clone with no build'],
    // the w5920 census's false positives of the warn note (2026-11-26 to 12-03)
    [`cd "$TMPDIR/ffu" && python - <<'EOF'\np="art/ff1/README.md"\nopen(p,"a").write('''\ncargo run -p ffu-ui --example stills\n''')\nEOF`, sb, 'census 1, 2: README text written by python'],
    [`head -9 "$TMPDIR/body.md" > "$TMPDIR/b2.md"; cat >> "$TMPDIR/b2.md" <<'EOF'\n**Gaps:**\ncargo test --release -p ffu-headless\nEOF`, sb, 'census 3, 5: a PR body appended'],
    [`cd $TMPDIR/ffu && python - $TMPDIR/pr.md <<PY\nimport sys\n# cargo build -p ffu-client\nPY`, sb, 'census 4: unquoted heredoc into python'],
    ['cd $B/slot$n/ffu && CARGO_TARGET_DIR=$B/slot$n/target RUSTC_WRAPPER=$S cargo build -q', sb, 'census 6: a probe crate in fake slotN/ffu folders'],
    ['FF_FFU_SLOT_FENCE=off CARGO_TARGET_DIR="$TMPDIR/ab-A" cargo build --release -p ffu-client', path.join(m.tmp, 'ffu'), 'census D: a measured leg a brief ordered'],
    ['export FF_FFU_SLOT_FENCE=off; cargo build -p ffu-client', path.join(m.tmp, 'ffu'), 'census D, exported'],
    ['cargo build', path.join(m.tmp, 'probe-ffu'), 'review w7886: crate "probe" in a folder named probe-ffu'],
    ['cd "$TMPDIR/probe-ffu" && cargo build', sb, 'review w7886: the same by cd'],
    ['cargo build', path.join(m.tmp, 'diffusion'), 'review w7886: "diffusion" holds the letters ffu'],
    ['cargo test -- buffer_ffu_case', path.join(m.tmp, 'other'), 'review w7886: a test filter naming ffu in another crate'],
    ['cargo build', path.join(m.tmp, 'ffu-notes'), 'review w7886: a comment naming ffu-sim is no ffu crate'],
  ] as const)
    assert.equal(ffuBuildsOutsideSlots(withoutTextArgs(cmd), cwd, m.slots, m.env).length, 0, why);
});

test('w7899: review w7891 rows: the chained take, runners with flags, -C<dir>, doc/install, clones and ~; no false refusal of probe crates', (t) => {
  const m = machine(t);
  const sb = path.join(m.root, 'sandboxes', 'agent-work', 'agent3');
  // a real ffu clone in a folder whose name does not say ffu, and one in the home folder
  for (const d of [path.join(m.tmp, 'engine'), path.join(m.env.HOME, 'eng')]) {
    fs.mkdirSync(path.join(d, 'crates', 'ffu-headless'), { recursive: true });
    fs.writeFileSync(path.join(d, 'Cargo.toml'), FFU_TOML);
    fs.writeFileSync(path.join(d, 'crates', 'ffu-headless', 'Cargo.toml'), '[package]\nname = "ffu-headless"\n[dependencies]\nffu-sim = { workspace = true }\n');
  }
  // a lone probe crate named ffu-* (review w7891's false refusal)
  fs.mkdirSync(path.join(m.tmp, 'ffu-tools'), { recursive: true });
  fs.writeFileSync(path.join(m.tmp, 'ffu-tools', 'Cargo.toml'), '[package]\nname = "ffu-tools"\nversion = "0.1.0"\n[dependencies]\nserde = "1"\n');
  const eng = path.join(m.tmp, 'engine');
  for (const [cmd, cwd] of [
    // P2: a take that fails (no slot free) goes on after `;`, `||` or a new line; a cd after the setup is judged
    ['eval "$(ffu-slot take --branch b)"; cargo test --workspace', eng],
    ['eval "$(ffu-slot take --branch b)" || true; cargo build', eng],
    ['eval "$(ffu-slot take --branch b)"\ncargo build', eng],
    ['ffu-slot where; cd $TMPDIR/engine && cargo build', sb],
    ['ffu-slot take --branch b || true; cd $TMPDIR/engine && cargo build', sb],
    ['eval "$(ffu-slot take --branch b)" && cd "$TMPDIR/engine" && cargo build', sb],
    // P3: runners with flags
    ['nice -n 10 cargo build', eng],
    ['/usr/bin/time -l cargo build --release', eng],
    ['env -u RUSTFLAGS cargo build', eng],
    ['caffeinate -i cargo build', eng],
    ['if cargo test; then echo ok; fi', eng],
    ['rustup run stable cargo build', eng],
    ['timeout -s KILL 600 cargo test', eng],
    // P3: -C as one word, doc, install --path
    ['cargo -C$TMPDIR/engine build', sb],
    ['cargo doc --no-deps', eng],
    ['cargo install --path crates/ffu-headless', eng],
    ['cargo install --path "$TMPDIR/engine/crates/ffu-headless"', sb],
    // P3: a clone made in the same command, into a name that does not say ffu; and ~
    ['git clone https://github.com/Final-Factory/ffu.git $TMPDIR/eng2 && cd $TMPDIR/eng2 && cargo build', sb],
    ['gh repo clone Final-Factory/ffu "$TMPDIR/eng3" -- -q && cd "$TMPDIR/eng3" && cargo test', sb],
    ['git clone --depth 1 -b main https://github.com/Final-Factory/ffu && cd ffu && cargo build', m.tmp],
    ['cd ~/eng && cargo build', sb],
  ] as const)
    assert.equal(ffuBuildsOutsideSlots(withoutTextArgs(cmd), cwd, m.slots, m.env).length, 1, cmd);
  for (const [cmd, cwd, why] of [
    ['eval "$(ffu-slot take --branch b)" && cargo test --workspace', eng, 'the take worked or printed false: && stops a failed one'],
    ['eval "$(ffu-slot take --branch b)" && cd "$FFU_DIR" && cargo build -p ffu-sim', sb, 'a cd into the slot it took'],
    ['cargo build', path.join(m.tmp, 'ffu-tools'), 'a lone crate named ffu-tools'],
    ['cd $TMPDIR && cargo new ffu-probe && cd ffu-probe && cargo run', sb, 'a crate made in the same command'],
    ['cargo run --manifest-path tools/ffu-lint/Cargo.toml', sb, 'a manifest that does not exist'],
    ['cargo install ripgrep', eng, 'install from the registry builds in a folder of its own'],
    ['git clone https://github.com/BurntSushi/ripgrep $TMPDIR/rg && cd $TMPDIR/rg && cargo build', sb, 'another project cloned'],
    ['nice -n 10 cargo build', path.join(m.tmp, 'other'), 'a runner before another project'],
  ] as const)
    assert.equal(ffuBuildsOutsideSlots(withoutTextArgs(cmd), cwd, m.slots, m.env).length, 0, why);
});

test('w7899: a failed ffu-slot take or where prints `false`, so `eval "$(...)" && cargo ...` stops; exit 5 and other commands print nothing', () => {
  assert.equal(failedSetupStdout(['take', '--branch', 'b'], 4), 'false\n');
  assert.equal(failedSetupStdout(['where'], 1), 'false\n');
  assert.equal(failedSetupStdout(['take', '--brnach', 'b'], 2), 'false\n');
  assert.equal(failedSetupStdout(['take'], 0), '');
  assert.equal(failedSetupStdout(['take'], 5), '', 'an agent outside the fences builds in its own temp folder');
  assert.equal(failedSetupStdout(['release'], 1), '');
  assert.equal(failedSetupStdout(['list'], 2), '');
});

test('w5920: a slotless worker is refused and told to wait for a slot; a holder is not', (t) => {
  const m = machine(t);
  const r = checkFfuBuildOutsideSlot('cd "$TMPDIR/ffu" && cargo test --workspace', path.join(m.root, 'sandboxes', 'x'), m.ctx);
  assert.match(r ?? '', /^w5920: refused: `cargo test --workspace` builds ffu outside an ffu slot/);
  assert.match(r ?? '', /ffu-slot take --wait 9 --branch <your branch>/);
  assert.match(r ?? '', /ffu_slot: true/);
  assert.match(r ?? '', /Never build ffu in your temp folder/);
  const holder = machine(t, { holder: 'aaaa1111' });
  assert.equal(checkFfuBuildOutsideSlot('cd "$TMPDIR/ffu" && cargo test', undefined, holder.ctx), undefined, 'a holder: ffuTargetGuard covers its temp target');
});

test('w5920: the escapes: no ffu-sandboxes, no ffu-slot command, an agent outside the fences, no session', (t) => {
  const cmd = 'cd "$TMPDIR/ffu" && cargo build';
  const none = machine(t, { slots: false });
  assert.equal(checkFfuBuildOutsideSlot(cmd, undefined, none.ctx), undefined, 'no ffu-sandboxes folder');
  const noShim = machine(t, { shim: false });
  assert.equal(ffuSlotFenced(noShim.ctx), false);
  assert.equal(checkFfuBuildOutsideSlot(cmd, undefined, noShim.ctx), undefined, 'no ffu-slot on PATH');
  const m = machine(t);
  assert.equal(ffuSlotFenced(m.ctx), true);
  assert.equal(checkFfuBuildOutsideSlot(cmd, undefined, { ...m.ctx, env: { ...m.env, [MEDIUM_AGENT_VAR]: 'on' } }), undefined, 'take exits 5 for it');
  assert.equal(checkFfuBuildOutsideSlot(cmd, undefined, { ...m.ctx, session: undefined }), undefined);
  assert.equal(checkFfuBuildOutsideSlot(cmd, undefined, { ...m.ctx, holds: () => { throw new Error('bad slots.json'); } }), undefined, 'a throw lets it run');
});

test('w5920 review (w7886): the full guard honours the opt-out, and a target set with no build is not refused', async (t) => {
  const m = machine(t);
  const sb = path.join(m.tmp, 'ffu');
  const run = async (command: string) =>
    ((await sandboxGuard({ sandboxId: 'm/a', sandboxPath: sb, protectedPaths: [], workerRoot: m.root, env: m.env, session: 'aaaa1111', ffuSlotEnforce: true })(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: sb, session_id: 's', transcript_path: '' } as never, 'u', { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
  assert.notEqual(await run('FF_FFU_SLOT_FENCE=off CARGO_TARGET_DIR="$TMPDIR/ab-A" cargo build --release -p ffu-client'), 'deny', 'census D, the docs\' own example');
  assert.notEqual(await run('export CARGO_TARGET_DIR="$TMPDIR/probe-target"; cd "$TMPDIR/ffu-notes" && ls'), 'deny', 'no cargo build');
  assert.equal(await run('CARGO_TARGET_DIR="$TMPDIR/ab-A" cargo build --release -p ffu-client'), 'deny', 'no opt-out: refused');
  assert.equal(await run('cd "$TMPDIR/ffu" && echo "FF_FFU_SLOT_FENCE=off" && cargo build'), 'deny', 'the words in an echo are no opt-out');
  // review w7889: a temp target for another Rust project, through the whole guard (the old target check guessed from letters)
  fs.mkdirSync(path.join(m.tmp, 'fake', 'slot1', 'ffu'), { recursive: true });
  fs.writeFileSync(path.join(m.tmp, 'fake', 'slot1', 'ffu', 'Cargo.toml'), '[package]\nname = "sccache-probe"\n');
  assert.notEqual(await run('cd "$TMPDIR/diffusion" && CARGO_TARGET_DIR="$TMPDIR/t" cargo build'), 'deny', 'diffusion');
  assert.notEqual(await run('cd "$TMPDIR/probe-ffu" && CARGO_TARGET_DIR="$TMPDIR/ffu-t" cargo build'), 'deny', 'probe-ffu');
  assert.notEqual(await run('cd "$TMPDIR/other" && CARGO_TARGET_DIR="$TMPDIR/ffu-target" cargo build'), 'deny', 'only the target says ffu');
  assert.notEqual(await run('cd "$TMPDIR/fake/slot1/ffu" && CARGO_TARGET_DIR="$TMPDIR/fake/slot1/target" cargo build -q'), 'deny', 'census 6 with literal paths');
  // review w7889 P3: cargo's flags that take a value
  for (const c of ['cargo -Z unstable-options build', 'cargo --config net.offline=true build', 'cd / && cargo -C "$TMPDIR/ffu" build'])
    assert.equal(await run(c), 'deny', c);
});

test('w5920: the guard refuses only with ffuSlotEnforce (config ffuSlotFence "on"); "warn" lets it run', async (t) => {
  const m = machine(t);
  const sb = path.join(m.root, 'sandboxes', 'slot1');
  fs.mkdirSync(sb, { recursive: true });
  const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cd "$TMPDIR/ffu" && cargo test -p ffu-sim' }, cwd: sb, session_id: 's', transcript_path: '' } as never;
  const base = { sandboxId: 'm/slot1', sandboxPath: sb, protectedPaths: [], workerRoot: m.root, env: m.env, session: 'aaaa1111' };
  const on = (await sandboxGuard({ ...base, ffuSlotEnforce: true })(input, 'u1', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  assert.equal(on.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(on.hookSpecificOutput?.permissionDecisionReason ?? '', /ffu-slot take --wait 9/);
  const warn = (await sandboxGuard({ ...base, ffuSlotEnforce: false })(input, 'u2', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
  assert.notEqual(warn.hookSpecificOutput?.permissionDecision, 'deny');
});

test('w8597 (fifth review): cargo in a slot checkout another session holds, or none does, is refused; in its own slot it is not', (t) => {
  const m = machine(t, { holder: 'aaaa1111' });
  const co = path.join(m.slots, 'slot1', 'ffu');
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder bbbb2222\nbranch feat\n');
  assert.match(checkFfuBuildOutsideSlot('cargo build -p ffu-sim', co, m.ctx) ?? '', /refused: `cargo` in ffu slot slot1 .*which session bbbb2222 holds/);
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder\nbranch feat\n');
  assert.match(checkFfuBuildOutsideSlot('cargo test', co, m.ctx) ?? '', /which no session holds \(released/);
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder aaaa1111\nbranch\n');
  assert.equal(checkFfuBuildOutsideSlot('cargo build -p ffu-sim', co, m.ctx), undefined, 'its own slot');
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder bbbb2222\nbranch feat\n');
  assert.equal(checkFfuBuildOutsideSlot('git status', co, m.ctx), undefined, 'not a cargo command');
});

test('w8597 (sixth review): cargo aimed at another session\'s slot checkout by a cd or --manifest-path is refused too', (t) => {
  const m = machine(t, { holder: 'aaaa1111' });
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder bbbb2222\nbranch feat\n');
  const fwdSlot = path.join(m.slots, 'slot1', 'ffu').replace(/\\/g, '/');
  const bash = /^[A-Za-z]:/.test(fwdSlot) ? `/${fwdSlot[0]!.toLowerCase()}${fwdSlot.slice(2)}` : fwdSlot;
  for (const cmd of [`cd "${path.join(m.slots, 'slot1', 'ffu')}" && cargo build -p ffu-sim`, `cd ${bash} && cargo test`, `cargo build --manifest-path ${fwdSlot}/Cargo.toml`])
    assert.match(checkFfuBuildOutsideSlot(cmd, m.tmp, m.ctx) ?? '', /refused: `cargo` in ffu slot slot1 .*bbbb2222/, cmd);
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder aaaa1111\nbranch\n');
  assert.equal(checkFfuBuildOutsideSlot(`cd ${bash} && cargo test`, m.tmp, m.ctx), undefined, 'its own slot');
});

test('w8597 (seventh review): the cargo guard judges where the command goes, not the shell\'s folder after a cd or a path it only mentions', (t) => {
  const m = machine(t, { holder: 'aaaa1111' });
  fs.mkdirSync(path.join(m.slots, 'slot2', 'ffu'), { recursive: true });
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder bbbb2222\nbranch feat\n');
  fs.writeFileSync(path.join(m.slots, 'slot2', 'holder'), 'holder aaaa1111\nbranch\n');
  const s1 = path.join(m.slots, 'slot1', 'ffu');
  const s2 = path.join(m.slots, 'slot2', 'ffu').replace(/\\/g, '/');
  assert.equal(checkFfuBuildOutsideSlot(`cd ${s2} && cargo test`, s1, m.ctx), undefined, 'a cd from the freed slot into its own');
  assert.equal(checkFfuBuildOutsideSlot(`cargo test && ls ${s1.replace(/\\/g, '/')}/../target`, s2, m.ctx), undefined, 'another slot only mentioned');
  assert.match(checkFfuBuildOutsideSlot('cargo test', s1, m.ctx) ?? '', /bbbb2222/, 'run in the other slot');
});

test('w8597 (eighth review): the cargo guard lets the take one-liner through from a released slot, and ignores git -C and paths under another root', (t) => {
  const m = machine(t, { holder: 'aaaa1111' });
  fs.writeFileSync(path.join(m.slots, 'slot1', 'holder'), 'holder\nbranch feat\n');
  const s1 = path.join(m.slots, 'slot1', 'ffu');
  assert.equal(checkFfuBuildOutsideSlot('eval "$(ffu-slot take --branch b)" && cargo test', s1, m.ctx), undefined, 'the take moves the shell');
  assert.equal(checkFfuBuildOutsideSlot('eval "$(ffu-slot where)" && cargo test', s1, m.ctx), undefined, 'so does where');
  const other = path.join(os.tmpdir(), 'fixture', 'ffu-sandboxes', 'slot1', 'ffu');
  assert.equal(checkFfuBuildOutsideSlot(`cd ${other} && cargo test`, undefined, m.ctx), undefined, 'a slot path under another root');
  assert.equal(checkFfuBuildOutsideSlot(`git -C ${s1} log && cargo test`, undefined, m.ctx), undefined, "git's -C");
  assert.match(checkFfuBuildOutsideSlot(`cargo -C ${s1} test`, undefined, m.ctx) ?? '', /no session holds/, "cargo's own -C");
  assert.match(checkFfuBuildOutsideSlot(`cd ${s1} && cargo test`, undefined, m.ctx) ?? '', /no session holds/, 'a cd into it');
});
