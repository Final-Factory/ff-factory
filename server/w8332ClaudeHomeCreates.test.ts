// w8332: claudeHome's writers in a worker-writable home (the settings-carried marker, writeBeside's temp) never make a file
// through a link a worker planted: on Windows an exclusive create ('wx') at a junction or a dangling file symlink to a missing
// X makes X (measured in CI for w8299 and w8312). Each test plants such a link to a missing X at the fixed name, at the old
// guessable temp name and after every remove, then checks that X was never made.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CARRIED_MARKER, LEGACY_VAR, carrySettings, carryTranscript, writeBeside } from './claudeHome.ts';
import { createOnly, isLink } from './fsLink.ts';

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8332-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const links = { skip: canSymlink() ? false : 'no file symlinks here (Windows without Developer Mode or admin)' };
type Kind = 'junction' | 'file';
const kinds: [Kind, { skip: string | boolean }][] = [['junction', { skip: false }], ['file', links]];

/** Runs `fn` with a link of `kind` to `x` planted right after every unlink, rm and rmdir; answers what it threw and the plants. */
function raced(kind: Kind, x: string, fn: (plant: (p: string) => void) => void): { threw: string; planted: number } {
  let planted = 0;
  const plant = (p: string) => {
    try {
      fs.symlinkSync(x, p, kind);
      planted++;
    } catch {
      // a name there already
    }
  };
  const unlink = fs.unlinkSync;
  const rm = fs.rmSync;
  const rmdir = fs.rmdirSync;
  const after = <A extends unknown[]>(f: (p: fs.PathLike, ...a: A) => void) => (p: fs.PathLike, ...a: A) => {
    try {
      f(p, ...a);
    } finally {
      plant(String(p));
    }
  };
  fs.unlinkSync = after(unlink);
  fs.rmSync = after(rm);
  fs.rmdirSync = after(rmdir);
  let threw = 'nothing';
  try {
    fn(plant);
  } catch (e) {
    threw = (e as NodeJS.ErrnoException).code ?? String(e);
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync = rm;
    fs.rmdirSync = rmdir;
  }
  return { threw, planted };
}

function scratch(): { dir: string; x: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8332-'));
  return { dir, x: path.join(dir, 'X'), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

for (const [kind, gate] of kinds) {
  test(`carrySettings: a ${kind} to a missing X at the marker's name makes no X (legacy settings carried or not)`, gate, (t: TestContext) => {
    for (const legacyJson of [undefined, '{"theme":"dark"}']) {
      const s = scratch();
      try {
        const legacy = path.join(s.dir, 'legacy');
        const home = path.join(s.dir, 'home');
        fs.mkdirSync(legacy);
        fs.mkdirSync(home);
        if (legacyJson) fs.writeFileSync(path.join(legacy, 'settings.json'), legacyJson);
        fs.symlinkSync(s.x, path.join(home, CARRIED_MARKER), kind);
        const out = carrySettings(legacy, home);
        t.diagnostic(`${process.platform} ${kind} legacy ${legacyJson ? 'JSON' : 'none'}: ${out}; X made: ${fs.existsSync(s.x)}`);
        assert.equal(fs.existsSync(s.x), false, `carrySettings made X through a ${kind} at ${CARRIED_MARKER}`);
        assert.ok(isLink(path.join(home, CARRIED_MARKER)), 'the planted link is left alone');
        if (legacyJson) {
          assert.match(out, /not carried \(EEXIST/);
          assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).theme, 'dark', 'settings.json written beside it');
        } else {
          assert.throws(() => fs.readFileSync(path.join(home, CARRIED_MARKER)), 'the marker stays the dangling link');
        }
      } finally {
        s.done();
      }
    }
  });

  test(`writeBeside: a ${kind} to a missing X at the old guessable temp name and after every remove makes no X`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const file = path.join(s.dir, 'settings.json');
      fs.writeFileSync(file, '{}');
      const r = raced(kind, s.x, (plant) => {
        plant(`${file}.writing-${process.pid}-S`); // the name before w8332: the pid and the stamp
        writeBeside(file, '{"a":1}', 'S');
      });
      t.diagnostic(`${process.platform} ${kind}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
      assert.ok(r.planted > 0, 'the guessable name was planted');
      assert.equal(fs.existsSync(s.x), false, `writeBeside made X through a planted ${kind}`);
      assert.equal(r.threw, 'nothing');
      assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
      assert.ok(fs.readdirSync(s.dir).every((n) => !/\.writing-S-[0-9a-f]{24}$/.test(n)), 'no temp left behind');
    } finally {
      s.done();
    }
  });

  test(`writeBeside: a ${kind} at the file's own name is replaced or refused, never followed; its temp is its own`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const file = path.join(s.dir, 'settings.json');
      fs.symlinkSync(s.x, file, kind);
      const r = raced(kind, s.x, () => writeBeside(file, '{"a":1}', 'S'));
      t.diagnostic(`${process.platform} ${kind} at the name: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
      assert.equal(fs.existsSync(s.x), false, `writeBeside made X through a ${kind} at its name`);
      if (r.threw === 'nothing') assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
      else assert.ok(isLink(file), 'a refused write leaves the link as it was');
      const left = fs.readdirSync(s.dir).filter((n) => n.includes('.writing-') && !isLink(path.join(s.dir, n)));
      assert.deepEqual(left, [], 'no temp of its own left behind');
    } finally {
      s.done();
    }
  });

  test(`createOnly: a ${kind} to a missing X at the name answers EEXIST and makes no X; raced after removes too`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const f = path.join(s.dir, 'marker');
      fs.symlinkSync(s.x, f, kind);
      const r = raced(kind, s.x, () => createOnly(f, 'm\n'));
      t.diagnostic(`${process.platform} ${kind}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
      assert.equal(fs.existsSync(s.x), false, `createOnly made X through a ${kind}`);
      assert.equal(r.threw, 'EEXIST');
      // a link at a temp's name is the race's own plant after createOnly removed its temp, not a temp left behind
      const left = fs.readdirSync(s.dir).filter((n) => n.endsWith('.new') && !fs.lstatSync(path.join(s.dir, n)).isSymbolicLink());
      assert.deepEqual(left, [], 'no temp left behind');
    } finally {
      s.done();
    }
  });
}

test('writeBeside: each call makes its temp under its own random name (24 hex) with wx', () => {
  const s = scratch();
  const open = fs.openSync;
  const names: string[] = [];
  try {
    const file = path.join(s.dir, 'settings.json');
    fs.openSync = ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      names.push(`${path.basename(String(p))} ${String(flags)}`);
      return open(p, flags ?? "r", mode);
    }) as typeof fs.openSync;
    writeBeside(file, 'a', 'S');
    writeBeside(file, 'b', 'S');
    fs.openSync = open;
    assert.equal(names.length, 2, names.join('; '));
    for (const n of names) assert.match(n, /^settings\.json\.writing-S-[0-9a-f]{24} wx$/);
    assert.notEqual(names[0], names[1]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'b');
  } finally {
    fs.openSync = open;
    s.done();
  }
});

/** A home with a legacy folder holding one conversation's transcript and side folder, as carryTranscript reads them. */
function transcriptHomes(dir: string) {
  const sid = 'aaaaaaaa-1111';
  const cwd = path.join(dir, 'work');
  const own = path.join(dir, 'own');
  const legacy = path.join(dir, 'legacy');
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  fs.mkdirSync(path.join(legacy, 'projects', slug, sid), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'projects', slug, `${sid}.jsonl`), '{"a":1}\n');
  fs.writeFileSync(path.join(legacy, 'projects', slug, sid, 'tool.txt'), 't');
  fs.mkdirSync(path.join(own, 'projects'), { recursive: true });
  return { sid, cwd, own, slug, env: { CLAUDE_CONFIG_DIR: own, [LEGACY_VAR]: legacy } };
}

for (const [kind, gate] of kinds) {
  test(`carryTranscript: a ${kind} at the old fixed temp name, at the side folder or after every remove makes no X`, gate, (t: TestContext) => {
    const s = scratch();
    try {
      const h = transcriptHomes(s.dir);
      const dest = path.join(h.own, 'projects', h.slug);
      fs.mkdirSync(dest);
      const r = raced(kind, s.x, (plant) => {
        plant(path.join(dest, `.${h.sid}.jsonl.carry`)); // the name before w8332
        carryTranscript(h.cwd, h.sid, h.env, s.dir);
      });
      t.diagnostic(`${process.platform} ${kind}: threw ${r.threw}, planted ${r.planted}, X made: ${fs.existsSync(s.x)}`);
      assert.ok(r.planted > 0, 'the old name was planted');
      assert.equal(fs.existsSync(s.x), false, `carryTranscript made X through a planted ${kind}`);
      assert.equal(r.threw, 'nothing');
      assert.equal(fs.readFileSync(path.join(dest, `${h.sid}.jsonl`), 'utf8'), '{"a":1}\n');
      assert.equal(fs.readFileSync(path.join(dest, h.sid, 'tool.txt'), 'utf8'), 't');
      assert.deepEqual(fs.readdirSync(dest).filter((n) => n.endsWith('.carry') && !isLink(path.join(dest, n))), [], 'no temp left behind');
      // a link at the side folder's name: refused, nothing written through it
      fs.rmSync(path.join(dest, `${h.sid}.jsonl`));
      fs.rmSync(path.join(dest, h.sid), { recursive: true });
      fs.symlinkSync(s.x, path.join(dest, h.sid), 'junction');
      assert.throws(() => carryTranscript(h.cwd, h.sid, h.env, s.dir), /is a link or a junction/);
      assert.equal(fs.existsSync(s.x), false, 'X made through a junction at the side folder');
    } finally {
      s.done();
    }
  });
}

test('carryTranscript: a junction planted at the project folder takes no copy elsewhere', (t: TestContext) => {
  const s = scratch();
  try {
    const h = transcriptHomes(s.dir);
    const elsewhere = path.join(s.dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(h.own, 'projects', h.slug), 'junction');
    const threw = (() => {
      try {
        carryTranscript(h.cwd, h.sid, h.env, s.dir);
        return 'nothing';
      } catch (e) {
        return (e as Error).message;
      }
    })();
    t.diagnostic(`${process.platform}: threw ${threw}; elsewhere has ${JSON.stringify(fs.readdirSync(elsewhere))}`);
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'a copy went through the junction');
    assert.notEqual(threw, 'nothing');
  } finally {
    s.done();
  }
});

test('carrySettings and createOnly: with nothing planted, the marker is made once and settings carried', () => {
  const s = scratch();
  try {
    const legacy = path.join(s.dir, 'legacy');
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(legacy);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(legacy, 'settings.json'), '{"theme":"dark"}');
    assert.equal(carrySettings(legacy, home), 'carried (theme)');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).theme, 'dark');
    assert.match(fs.readFileSync(path.join(home, CARRIED_MARKER), 'utf8'), /carried from/);
    assert.equal(carrySettings(legacy, home), 'carried before');
    assert.deepEqual(fs.readdirSync(home).sort(), [CARRIED_MARKER, 'settings.json'].sort(), 'no temp left behind');
    assert.throws(() => createOnly(path.join(home, CARRIED_MARKER), 'again'), /EEXIST/);
  } finally {
    s.done();
  }
});
