import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkedLowAgy, LOW_COPY_BASES, LOW_COPY_NAME, LowCopies, type ExecSync } from '../machine/lowIntegrity.ts';
import { AGY_PATH_ENV } from './agyQuery.ts';

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return dir;
}

function fakeIcacls(): ExecSync {
  return (cmd, args) => {
    if (cmd === 'powershell.exe') return { code: 0, stdout: 'ok\r\n', stderr: '' };
    if (cmd === 'icacls' && args.length === 1) {
      return {
        code: 0,
        stdout: `${args[0]} OWNER RIGHTS:(RX)\r\nNT AUTHORITY\\SYSTEM:(F)\r\nBUILTIN\\Administrators:(F)\r\nMandatory Label\\Low Mandatory Level:(NW)\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
        stderr: '',
      };
    }
    return { code: 0, stdout: 'Successfully processed 1 files; Failed processing 0 files\r\n', stderr: '' };
  };
}

test('w9149: agy is in LOW_COPY_BASES and LowCopies makes, checks, keeps and ages out Low agy copies', () => {
  assert.ok((LOW_COPY_BASES as readonly string[]).includes('agy'));
  assert.ok(LOW_COPY_NAME.test('agy-123456-1795577970000.exe'));
  assert.ok(!LOW_COPY_NAME.test('agy-123456-1795577970000.exe.part'));

  const root = tmpDir('w9149-lowagy-');
  try {
    const srcDir = path.join(root, 'tools', 'agy', 'bin');
    fs.mkdirSync(srcDir, { recursive: true });
    const agyExe = path.join(srcDir, 'agy.exe');
    fs.writeFileSync(agyExe, 'fake agy binary v1');
    const claudeExe = path.join(root, 'claude.exe');
    fs.writeFileSync(claudeExe, 'fake claude binary');

    const lowDir = path.join(root, 'tools', 'low');
    fs.mkdirSync(lowDir, { recursive: true });
    fs.writeFileSync(path.join(lowDir, 'agy-10-20.exe'), 'old agy from earlier run');

    const said: string[] = [];
    const copies = new LowCopies(root, (l) => void said.push(l), fakeIcacls(), 'BEAST\\rydin');
    const agyCopy = copies.make(agyExe);
    assert.ok(agyCopy && fs.existsSync(agyCopy), 'Low agy copy is created');
    assert.ok(LOW_COPY_NAME.test(path.basename(agyCopy)), `copy name ${path.basename(agyCopy)} matches LOW_COPY_NAME`);

    // Making a claude copy afterwards must NOT sweep the live agy copy as planted, and must prune the old agy copy.
    const claudeCopy = copies.make(claudeExe);
    assert.ok(claudeCopy && fs.existsSync(claudeCopy));
    assert.deepEqual(fs.readdirSync(lowDir).sort(), [path.basename(agyCopy), path.basename(claudeCopy)].sort());
    assert.ok(!said.some((l) => l.includes('not a copy the daemon made')), said.join('\n'));

    // Checking the copy returns it while intact, and remakes it if tampered with.
    assert.equal(copies.check(agyCopy), agyCopy);
    fs.writeFileSync(agyCopy, 'tampered');
    const remade = copies.check(agyCopy);
    assert.ok(remade && fs.readFileSync(remade, 'utf8') === 'fake agy binary v1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w9149: checkedLowAgy verifies an existing Low agy copy and updates low.agy when remade', () => {
  const low: { agy?: string } = { agy: 'F:\\ffw\\tools\\low\\agy-1-2.exe' };
  const got = checkedLowAgy(low, {
    check: (c) => (c === 'F:\\ffw\\tools\\low\\agy-1-2.exe' ? 'F:\\ffw\\tools\\low\\agy-1-2-1.exe' : undefined),
    source: () => {
      throw new Error('should not query source when low.agy exists');
    },
    make: () => {
      throw new Error('should not make directly when low.agy exists');
    },
    probe: () => ({ ok: true }),
  });
  assert.equal(got, 'F:\\ffw\\tools\\low\\agy-1-2-1.exe');
  assert.equal(low.agy, 'F:\\ffw\\tools\\low\\agy-1-2-1.exe');
});

test('w9149: checkedLowAgy makes and probes Low agy on demand when not prepared at lowSetup', () => {
  const low: { agy?: string } = {};
  const probed: string[] = [];
  const got = checkedLowAgy(low, {
    check: () => undefined,
    source: () => 'V:\\ffw\\tools\\agy\\bin\\agy.exe',
    make: () => 'V:\\ffw\\tools\\low\\agy-9-10.exe',
    probe: (c) => {
      probed.push(c);
      return { ok: true };
    },
  });
  assert.equal(got, 'V:\\ffw\\tools\\low\\agy-9-10.exe');
  assert.equal(low.agy, 'V:\\ffw\\tools\\low\\agy-9-10.exe');
  assert.deepEqual(probed, ['V:\\ffw\\tools\\low\\agy-9-10.exe']);
});

test('w9149: checkedLowAgy fails closed (throws instead of running agy at Medium) on missing/failed copy or probe', () => {
  assert.throws(
    () =>
      checkedLowAgy({ agy: 'F:\\ffw\\tools\\low\\agy-1-2.exe' }, {
        check: () => undefined,
        source: () => 'F:\\ffw\\tools\\agy\\bin\\agy.exe',
        make: () => undefined,
        probe: () => ({ ok: true }),
      }),
    /Low agy copy .* could not be checked/,
  );

  assert.throws(
    () =>
      checkedLowAgy({}, {
        check: () => undefined,
        source: () => undefined,
        make: () => undefined,
        probe: () => ({ ok: true }),
      }),
    /pinned agy is not placed/,
  );

  assert.throws(
    () =>
      checkedLowAgy({}, {
        check: () => undefined,
        source: () => 'F:\\ffw\\tools\\agy\\bin\\agy.exe',
        make: () => undefined,
        probe: () => ({ ok: true }),
      }),
    /could not make a Low agy copy/,
  );

  const low: { agy?: string } = {};
  assert.throws(
    () =>
      checkedLowAgy(low, {
        check: () => undefined,
        source: () => 'F:\\ffw\\tools\\agy\\bin\\agy.exe',
        make: () => 'F:\\ffw\\tools\\low\\agy-1-2.exe',
        probe: () => ({ ok: false, why: 'exit 1' }),
      }),
    /could not run \(exit 1\)/,
  );
  assert.equal(low.agy, undefined, 'failed probe must not cache broken copy');
});

test('w9149: daemon runSpec wires FF_AGY_PATH to checkedLowAgy for fenced Windows agy sandbox workers', () => {
  const daemonSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.ok(daemonSrc.includes('const agyExecutable = low && isAgyEnv(spec.env) ? this.checkedLowAgy(low) : undefined;'), 'runSpec resolves Low agy for sandbox agy runs');
  assert.ok(daemonSrc.includes('...(agyExecutable ? { [AGY_PATH_ENV]: agyExecutable } : {})'), `runSpec sets ${AGY_PATH_ENV} to the Low copy`);
  // Ensure FF_AGY_PATH is set AFTER spec.env so a Medium FF_AGY_PATH in spec.env cannot override the Low copy.
  const specEnvPos = daemonSrc.indexOf('...withoutMaxEvents(spec.env, !!spec.sandbox)');
  const agyEnvPos = daemonSrc.indexOf('...(agyExecutable ? { [AGY_PATH_ENV]: agyExecutable } : {})');
  assert.ok(specEnvPos > 0 && agyEnvPos > specEnvPos, `${AGY_PATH_ENV} must override any value in spec.env`);
});
