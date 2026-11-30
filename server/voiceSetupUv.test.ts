import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findUv, uvTar } from './voiceSetup.ts';
import { PINNED_UV } from './uvGhPin.ts';
import { tmpDir } from './testTmp.ts';

// w7004: the voice setup runs FF Factory's pinned uv, never the PATH's uv or uv's latest release.
test('w7004: the voice setup downloads the pinned uv, checks its SHA-256, and keeps a copy only on the pinned version', async () => {
  const toolsDir = tmpDir('voiceuv-');
  const local = path.join(toolsDir, 'uv', 'uv');
  const bytes = Buffer.from('a uv release');
  const asset = PINNED_UV.assets['linux-x64'];
  const urls: string[] = [];
  const runs: string[] = [];
  let version = PINNED_UV.version;
  const okFetch = (async (u: string) => {
    urls.push(String(u));
    return new Response(bytes);
  }) as typeof fetch;
  const d = {
    platform: 'linux' as const,
    arch: 'x64',
    run: (async (cmd: string) => {
      runs.push(cmd);
      return { code: 0, stdout: `uv ${version} (abc 2026-01-01)\n`, stderr: '' };
    }) as never,
    extract: async (archive: string, dir: string) => {
      assert.deepEqual(fs.readFileSync(archive), bytes, 'the checked bytes are what is unpacked');
      fs.writeFileSync(path.join(dir, 'uv'), '#!/bin/sh\n');
    },
  };
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);

  // A wrong SHA-256: refused, nothing placed.
  await assert.rejects(findUv({ toolsDir }, log, { ...d, fetch: okFetch }), /SHA-256 .* not the pinned/);
  assert.equal(urls[0], `${PINNED_UV.base}/${asset.file}`, 'the pinned release, not latest');
  assert.ok(!/latest/.test(urls[0]));
  assert.ok(!fs.existsSync(local));

  // The right SHA-256 (the pin's own value stood in for by these bytes): placed; the PATH's uv is never asked.
  const pinned = { ...asset, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  const saved = PINNED_UV.assets['linux-x64'];
  PINNED_UV.assets['linux-x64'] = pinned;
  try {
    assert.equal(await findUv({ toolsDir }, log, { ...d, fetch: okFetch }), local);
    assert.ok(fs.existsSync(local));
    assert.ok(!fs.existsSync(path.join(toolsDir, 'uv', asset.file)), 'the archive is removed');
    assert.ok(!runs.includes('uv'), 'the PATH uv is never run');

    // A copy on the pinned version: used, no download.
    const n = urls.length;
    assert.equal(await findUv({ toolsDir }, log, { ...d, fetch: okFetch }), local);
    assert.equal(urls.length, n);
    assert.deepEqual(runs.at(-1), local);

    // A copy on another version (an older setup's latest): replaced by the pinned one.
    version = '0.4.0';
    assert.equal(await findUv({ toolsDir }, log, { ...d, fetch: okFetch }), local);
    assert.equal(urls.length, n + 1);
    assert.ok(logs.some((l) => /is 0\.4\.0, not the pinned/.test(l)), logs.join('\n'));

    // A copy that cannot start (a corrupt uv.exe: spawn UNKNOWN): replaced, never a setup that fails for good.
    const broken = { ...d, run: (async () => { throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }); }) as never };
    assert.equal(await findUv({ toolsDir }, log, { ...broken, fetch: okFetch }), local);
    assert.equal(urls.length, n + 2);
    assert.ok(logs.some((l) => /is not runnable, not the pinned/.test(l)), logs.join('\n'));
  } finally {
    PINNED_UV.assets['linux-x64'] = saved;
  }

  // voice.uvPath set: that one, nothing else.
  assert.equal(await findUv({ toolsDir, uvPath: '/opt/uv' }, log, { ...d, fetch: (() => assert.fail('no download')) as never }), '/opt/uv');
  // A computer with no pinned build: refused plainly.
  await assert.rejects(findUv({ toolsDir: tmpDir('voiceuv2-') }, log, { ...d, arch: 'ia32', fetch: okFetch }), /no pinned uv for linux-ia32/);
});

test('w7004: the voice setup unpacks uv with System32\'s tar on Windows, never the PATH\'s (GNU tar from Git for Windows)', () => {
  assert.equal(uvTar('win32', { SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(uvTar('win32', { SystemRoot: 'D:\\WINNT' }), 'D:\\WINNT\\System32\\tar.exe');
  assert.equal(uvTar('win32', {}), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(uvTar('linux', {}), 'tar');
  assert.equal(uvTar('darwin', {}), 'tar');
});
