// w8730: the label helper (machine/winLabel.cs) against icacls, for real. A slot's plugins were labelled with one icacls
// per folder, twice (390 processes a slot); the helper sets the same labels in a few. "The same" is what this file
// measures: two copies of a tree, one walked by server/transcriptLabels.ts with icacls and one with the helper, must read
// the same label on every entry, by its security descriptor (SDDL) and by what icacls shows. Windows only.
//
// A test process on a worker runs Low and may set no Medium label, so every walk also runs one level down: on trees
// labelled "untrusted" (the level below Low) and with the walk's labels turned to Low, which raises them the way the
// daemon's walk raises Low to Medium. Where the process may set Medium (CI), the walks run as the seed runs them too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { helperBatch, helperWalk, labelHelper, labelTreeSync, type IcaclsSync, type LabelBatch } from '../server/transcriptLabels.ts';
import { tmpDir } from '../server/testTmp.ts';

const skip = process.platform !== 'win32' && 'integrity labels are a Windows thing';
const sys = process.env.SystemRoot || 'C:\\Windows';
const icaclsExe = path.win32.join(sys, 'System32', 'icacls.exe');

const icacls: IcaclsSync = (args) => {
  try {
    return { code: 0, out: execFileSync(icaclsExe, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string; message: string };
    return { code: x.status ?? 1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` || x.message };
  }
};

let built: string | undefined;
/** The helper, built once for this file into a folder of its own. */
function helper(): string {
  if (!built) {
    const logs: string[] = [];
    built = labelHelper(tmpDir('w8730-bin-'), (l) => logs.push(l));
    assert.ok(built, `the label helper builds with the in-box csc: ${logs.join('; ')}`);
  }
  return built;
}

/** The helper's answers to `lines`, one each. */
function ask(lines: string[]): string[] {
  const r = spawnSync(helper(), [], { input: lines.map((l) => `${l}\n`).join(''), encoding: 'utf8', windowsHide: true });
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

/** Every entry of `root`, itself first, as paths relative to it; a junction is listed and not entered. */
function entries(root: string): string[] {
  const out = [''];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = path.join(rel, e.name);
      out.push(r);
      if (e.isDirectory() && !e.isSymbolicLink() && !fs.lstatSync(path.join(root, r)).isSymbolicLink()) walk(r);
    }
  };
  walk('');
  return out;
}

/** The label of every entry of `root`: its SDDL, and the label line icacls shows. */
function labels(root: string): string[] {
  const rels = entries(root);
  const sddl = ask(rels.map((r) => `G\t${path.join(root, r)}`));
  assert.equal(sddl.length, rels.length, sddl.join('\n'));
  return rels.map((r, i) => {
    const shown = /Mandatory Label[^\r\n]*/.exec(icacls([path.join(root, r)]).out)?.[0] ?? '(no label shown)';
    return `${r || '.'} ${sddl[i]} ${shown}`;
  });
}

/** A small plugins-like tree: files and folders three deep, an empty folder, a dot file. */
function fill(root: string, link = false): void {
  if (link) {
    // A junction a worker could have planted, to a folder beside the tree: named and labelled around, never through.
    fs.mkdirSync(`${root}-out`);
    fs.writeFileSync(`${root}-out/theirs.txt`, 'x');
    fs.mkdirSync(path.join(root, 'cache', 'b'), { recursive: true });
    fs.symlinkSync(`${root}-out`, path.join(root, 'cache', 'b', 'link'), 'junction');
  }
  for (const d of ['cache/a/1.0', 'cache/b', 'marketplaces/m/.git', 'empty']) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const f of ['installed_plugins.json', '.hidden', 'cache/a/1.0/skill.md', 'cache/a/1.0/run.py', 'cache/b/x.txt', 'marketplaces/m/.git/HEAD', 'marketplaces/m/readme.md']) fs.writeFileSync(path.join(root, f), 'x');
}

/** Whether this process may label a folder of its own Medium (a Low process may not: no-write-up). */
function maySetMedium(dir: string): boolean {
  const probe = path.join(dir, 'probe');
  fs.mkdirSync(probe);
  return icacls([probe, '/setintegritylevel', '(OI)(CI)medium']).code === 0 && /Medium Mandatory Level/.test(icacls([probe]).out);
}

/** `label` with its level turned to `to` (the walks one level down). */
const turned = (label: string, to: string | undefined) => (to ? label.replace(/(low|medium)$/, to) : label);

interface Walk {
  level: 'low' | 'medium';
  fresh?: boolean;
  /** The level the walk's labels are turned to, when not its own. */
  to?: string;
}

/** The walk with icacls alone, as before w8730; answers the icacls processes it started. */
function classic(root: string, w: Walk): number {
  let n = 0;
  const run: IcaclsSync = (args) => (n++, icacls(args.map((a, i) => (i === 2 ? turned(a, w.to) : a))));
  labelTreeSync(root, w.level, run, undefined, undefined, undefined, { fresh: w.fresh, oneCall: true });
  return n;
}

/** The walk with the helper; answers the helper processes it started, and fails on any icacls call. */
function batched(root: string, w: Walk): number {
  let n = 0;
  const real = helperBatch(helper(), (l) => assert.fail(l));
  const batch: LabelBatch = (calls) => (n++, real(calls.map((c) => ({ target: c.target, label: turned(c.label, w.to) }))));
  labelTreeSync(root, w.level, () => assert.fail('the helper set every label: no icacls'), undefined, undefined, undefined, { fresh: w.fresh, oneCall: true, batch });
  return n;
}

/** Two copies of one tree, `prepare`d the same, walked the two ways one walk after another; their labels compared after each. */
function compare(t: { after: (fn: () => void) => void; diagnostic: (s: string) => void }, name: string, prepare: (root: string) => void, walks: Walk[]): void {
  const base = tmpDir('w8730-', t);
  const a = path.join(base, 'icacls');
  const b = path.join(base, 'helper');
  for (const r of [a, b]) {
    fs.mkdirSync(r);
    prepare(r);
  }
  const same = (what: string) => {
    assert.deepEqual(labels(b).map((l) => l.replace(b, a)), labels(a), `${name}: ${what}`);
    if (fs.existsSync(`${a}-out`)) assert.deepEqual(labels(`${b}-out`).map((l) => l.replace(`${b}-out`, `${a}-out`)), labels(`${a}-out`), `${name}: ${what}, beyond the junction`);
  };
  same('prepared alike');
  for (const w of walks) {
    const was = classic(a, w);
    const now = batched(b, w);
    same(`after the walk to ${w.level}${w.to ? ` (labels turned to ${w.to})` : ''}`);
    t.diagnostic(`${name}: walk to ${w.level}${w.to ? ` as ${w.to}` : ''}: ${was} icacls processes, ${now} helper processes, ${entries(a).length} entries, labels identical`);
    assert.ok(now < was, `${now} helper processes, ${was} icacls`);
  }
}

test('w8730: the helper builds, reads a label and refuses what it does not know', { skip }, (t) => {
  const dir = tmpDir('w8730-', t);
  // A new folder may have no label of its own (it reads empty, Medium by default) or one it inherits.
  assert.match(ask([`G\t${dir}`])[0], /^0\t(S:.*)?$/);
  assert.match(ask([`S\tlow\t${dir}`])[0], /^0\t/);
  assert.match(ask([`G\t${dir}`])[0], /^0\tS:.*\(ML;[^)]*;LW\)/);
  assert.match(ask([`S\thigh\t${dir}`])[0], /^87\t/);
  assert.match(ask([`S\tlow\t${path.join(dir, 'nope')}`])[0], /^2\t/);
  // It stops at its first failure: the label after it is not set, and helperBatch answers false.
  const said: string[] = [];
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  const before = ask([`G\t${sub}`])[0];
  assert.equal(helperBatch(helper(), (l) => said.push(l))([{ target: path.join(dir, 'nope'), label: 'low' }, { target: sub, label: 'untrusted' }]), false);
  assert.equal(ask([`G\t${sub}`])[0], before, 'nothing after the failure ran');
  assert.match(said[0], /set 0 of 2 labels .*icacls does the rest/);
});

test('w8730: walks one level down (untrusted to Low) leave the labels icacls leaves, in fewer processes', { skip }, (t) => {
  // Every entry inherits its label from the root, as a slot home's plugins inherit theirs.
  const inherited = (root: string) => {
    assert.match(ask([`S\t(OI)(CI)untrusted\t${root}`])[0], /^0\t/);
    fill(root);
  };
  // Every entry has a label of its own that nothing inherits.
  const explicit = (root: string) => {
    fill(root);
    for (const l of ask(entries(root).map((r) => `S\tuntrusted\t${path.join(root, r)}`))) assert.match(l, /^0\t/);
  };
  // As inherited, with a junction in cache/b to a folder beside the tree (labelled alike before the walks).
  const linked = (root: string) => {
    assert.match(ask([`S	(OI)(CI)untrusted	${root}`])[0], /^0	/);
    fill(root, true);
  };
  for (const [name, prepare] of [['inherited', inherited], ['explicit', explicit], ['with a junction', linked]] as const) {
    compare(t, `${name}, bottom up as the seed's walk to Low`, prepare, [{ level: 'low', fresh: true }]);
    compare(t, `${name}, top down as the walk to Medium`, prepare, [{ level: 'medium', to: 'low' }]);
    compare(t, `${name}, to Low and back as two seeds`, prepare, [{ level: 'low', fresh: true }, { level: 'medium', to: 'low' }, { level: 'low', fresh: true }]);
  }
});

test('w8730: the walks as the seed runs them (a build to Low, what it replaced to Medium) leave the labels icacls leaves', { skip }, (t) => {
  const probe = tmpDir('w8730-', t);
  if (!maySetMedium(probe)) {
    t.diagnostic('this process may not set a Medium label (it runs Low): the walks one level down cover it here, and Windows CI runs this one');
    return;
  }
  // A build in a Medium folder: nothing labelled, then Low bottom up; then, as the former plugins of the next seed, Medium top down.
  compare(t, 'a fresh build', (root) => {
    assert.equal(icacls([root, '/setintegritylevel', '(OI)(CI)medium']).code, 0);
    fill(root);
  }, [{ level: 'low', fresh: true }, { level: 'medium' }, { level: 'low', fresh: true }]);
});

test('w8730: the helper never labels through a junction, where icacls does', { skip }, (t) => {
  const base = tmpDir('w8730-', t);
  const tree = path.join(base, 'tree');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(tree, 'real'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'theirs.txt'), 'x');
  for (const l of ask([`S\t(OI)(CI)untrusted\t${outside}`, `S\tuntrusted\t${path.join(outside, 'theirs.txt')}`])) assert.match(l, /^0\t/);
  fs.symlinkSync(outside, path.join(tree, 'link'), 'junction');
  const before = labels(outside);
  // Handed the junction by `<dir>\*` or by name: a failure (ERROR_REPARSE_POINT_ENCOUNTERED), and what it leads to untouched.
  assert.match(ask([`S\t(OI)(CI)low\t${path.join(tree, '*')}`])[0], /^4390\t.*junction or link/);
  assert.match(ask([`S\t(OI)(CI)low\t${path.join(tree, 'link')}`])[0], /^4390\t/);
  assert.match(ask([`S\tlow\t${path.join(tree, 'link', 'theirs.txt')}`])[0], /^0\t/, 'a path through it is the caller\'s to refuse (the walk never hands one on)');
  assert.match(ask([`S\tuntrusted\t${path.join(outside, 'theirs.txt')}`])[0], /^0\t/);
  assert.deepEqual(labels(outside), before);
  // The walk with the helper names the link and labels around it, as the walk with icacls does.
  const found: string[] = [];
  const n = labelTreeSync(tree, 'low', () => assert.fail('no icacls'), undefined, found, undefined, { fresh: true, oneCall: true, batch: helperBatch(helper(), (l) => assert.fail(l)) });
  assert.equal(n, 1);
  assert.deepEqual(found, [path.join(tree, 'link')]);
  assert.deepEqual(labels(outside), before, 'nothing outside the tree was labelled');
});

test('w8730: a helper that stops part way through a walk to Low still has every link named (review w8730)', { skip }, (t) => {
  // root\a\b\link: the calls go a\b's file first, then a\*, which makes a\b Low; the walk after a failure skips a Low
  // folder, so only the first walk's list can name the link in it.
  for (const k of [0, 1, 2, 3, 4]) {
    const tree = path.join(tmpDir('w8730-', t), 'tree');
    fs.mkdirSync(path.join(tree, 'a', 'b'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'c'));
    fs.mkdirSync(`${tree}-out`);
    fs.writeFileSync(path.join(tree, 'a', 'b', 'z.txt'), 'x');
    fs.symlinkSync(`${tree}-out`, path.join(tree, 'a', 'b', 'link'), 'junction');
    const real = helperBatch(helper(), () => undefined);
    const partial: LabelBatch = (calls) => (real(calls.slice(0, k)), false);
    const found: string[] = [];
    const n = labelTreeSync(tree, 'low', icacls, undefined, found, undefined, { fresh: true, oneCall: true, batch: partial });
    assert.deepEqual(found, [path.join(tree, 'a', 'b', 'link')], `${k} labels set before the failure`);
    assert.equal(n, 1);
    assert.match(icacls([tree]).out, /Low Mandatory Level/, 'icacls finished the walk');
  }
});

test('w9562: helperWalk (W command) walks a tree top-down in ONE process with identical labels and skips junctions', { skip }, (t) => {
  const base = tmpDir('w9562-walk-', t);
  const a = path.join(base, 'icacls');
  const b = path.join(base, 'walk');
  for (const r of [a, b]) {
    fs.mkdirSync(r);
    assert.match(ask([`S\t(OI)(CI)untrusted\t${r}`])[0], /^0\t/);
    fill(r, true);
  }
  const icaclsFound: string[] = [];
  const icaclsCalls = classic(a, { level: 'medium', to: 'low' });
  labelTreeSync(a, 'medium', (args) => icacls(args.map((x, i) => (i === 2 ? turned(x, 'low') : x))), undefined, icaclsFound, undefined, { oneCall: true });
  const walkFound: string[] = [];
  const walk = helperWalk(helper(), (l) => assert.fail(l));
  let launches = 0;
  const n = labelTreeSync(b, 'medium', () => assert.fail('helperWalk must not fall back to icacls'), undefined, walkFound, undefined, {
    oneCall: true,
    walk: (root, _level, found, odd) => {
      launches++;
      return walk(root, 'low', found, odd);
    },
  });
  assert.equal(launches, 1, 'entire top-down walk ran in 1 helper process');
  assert.ok(icaclsCalls > 1);
  assert.equal(n, 1);
  assert.deepEqual(walkFound, [path.join(b, 'cache', 'b', 'link')]);
  assert.deepEqual(labels(b).map((l) => l.replace(b, a)), labels(a), 'W walk leaves identical labels to icacls');
  assert.deepEqual(labels(`${b}-out`).map((l) => l.replace(`${b}-out`, `${a}-out`)), labels(`${a}-out`), 'junction target untouched');
});

test('w9562: helper grants current user Full via WRITE_DAC when WRITE_OWNER is denied (BEAST Modify-only root)', { skip }, (t) => {
  const base = tmpDir('w9562-dacl-', t);
  const dir = path.join(base, 'mod-only');
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'a.txt'), 'x');
  // Strip inherited Full Control and grant only Modify (M) to Authenticated Users (S-1-5-11), matching BEAST F:\ffw (w5402).
  // Without GrantSelfFull, CreateFileW(WRITE_OWNER) returns ERROR_ACCESS_DENIED (5).
  const g = icacls([dir, '/inheritance:r', '/grant', '*S-1-5-11:(OI)(CI)M']);
  assert.equal(g.code, 0, `setup Modify-only ACL: ${g.out}`);
  try {
    const out = ask([`S\t(OI)(CI)untrusted\t${sub}`, `S\t(OI)(CI)untrusted\t${dir}`]);
    assert.equal(out.length, 2, out.join('\n'));
    assert.match(out[0], /^0\t/, `sub labelled without icacls fallback: ${out[0]}`);
    assert.match(out[1], /^0\t/, `dir labelled without icacls fallback: ${out[1]}`);
    assert.match(ask([`G\t${dir}`])[0], /^0\tS:.*\(ML;OICI;NW;;;S-1-16-0\)/);
  } finally {
    // Restore inheritance so cleanup removes the temp folder cleanly.
    icacls([dir, '/inheritance:e']);
  }
});
