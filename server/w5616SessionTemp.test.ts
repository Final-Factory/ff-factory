import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { sessionTempDir, sessionTempEnv } from './cleanup.ts';
import { fenceEnv, fenceSpawner, type WorkerFence } from './workerFence.ts';
import { slotOwnedTop } from '../machine/slotFence.ts';
import { tmpDir } from './testTmp.ts';

// w5616 (m5's warn day, 2026-11-29): 258 lines were zsh's here-documents at <root>/tmp/zshXXXXXX and 20 Claude Code's
// <root>/tmp/claude-code, one folder for every slot, since only the macOS fence's env set them (workerFence.ts fenceEnv).
// They now go to each agent's own temp folder, on every OS.

test('w5616: a session temp folder holds its zsh here-documents and Claude Code temp, a folder its slot owns', () => {
  const root = tmpDir('w5616-sessiontemp');
  const tmp = path.join(root, 'tmp');
  const env = sessionTempEnv(tmp, 'abc-123');
  const d = sessionTempDir(tmp, 'abc-123');
  assert.deepEqual(env, { TMP: d, TEMP: d, TMPDIR: d, TMPPREFIX: path.join(d, 'zsh'), CLAUDE_CODE_TMPDIR: d });
  assert.ok(fs.statSync(d).isDirectory());
  // The warn watch and the per-slot fence count it the slot's own; the shared names fenceEnv falls back to are not.
  const own = slotOwnedTop({ root });
  assert.ok(own(tmp, path.basename(d)), `${d} is a slot's own`);
  for (const shared of ['zsh', 'claude-code']) assert.ok(!own(tmp, shared), `${shared} is shared`);
});

test('w5616: the daemon spreads fenceEnv before the agent temp env, so a fenced agent keeps its own TMPPREFIX and CLAUDE_CODE_TMPDIR', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  assert.match(src, /const tempEnv = this\.agentTempEnv\(info\.id/, 'tempEnv is the agent temp env');
  const line = src.split('\n').find((l) => l.includes('...tempEnv'));
  assert.ok(line, 'the agent launch env line');
  const fence = line.indexOf('fenceEnv(fence)');
  assert.ok(fence >= 0, 'it spreads fenceEnv');
  assert.ok(fence < line.indexOf('...tempEnv'), 'fenceEnv comes first, so the session temp wins');
});

test('w5616: Claude Code keeps its messaging socket in the session temp for a long id under each OS\'s worker root', () => {
  // Claude Code (2.1.299, measured in its bundle) uses <CLAUDE_CODE_TMPDIR>/cc-socks/<pid>.sock up to 103 bytes, else /tmp.
  for (const root of ['/Users/benryding/ffw/tmp', '/home/ben-ryding/ffw/tmp', 'D:/work/ffw/tmp']) {
    const d = sessionTempDir(root, 'x'.repeat(40));
    assert.ok(Buffer.byteLength(path.posix.join(d, 'cc-socks', '4194304.sock')) <= 103, d);
  }
});

test('w5616: fenceSpawner makes the agent\'s own CLAUDE_CODE_TMPDIR, and the root one only when the env has none', () => {
  const root = tmpDir('w5616-spawner');
  const f: WorkerFence = { kind: 'seatbelt', root, home: root, darwinTemp: '/t', darwinCache: '/c' };
  const own = path.join(root, 'tmp', 'ffa-s1');
  const run = (() => Object.assign(new EventEmitter(), { stderr: new EventEmitter() })) as unknown as typeof spawn;
  const go = fenceSpawner(f, run, () => {});
  go({ command: '/bin/true', args: [], env: { CLAUDE_CODE_TMPDIR: own }, signal: new AbortController().signal } as Parameters<typeof go>[0]);
  assert.ok(fs.existsSync(own), 'its own is made');
  assert.ok(!fs.existsSync(fenceEnv(f).CLAUDE_CODE_TMPDIR), 'the shared one is not');
  go({ command: '/bin/true', args: [], env: {}, signal: new AbortController().signal } as Parameters<typeof go>[0]);
  assert.ok(fs.existsSync(fenceEnv(f).CLAUDE_CODE_TMPDIR), 'the fallback is made when the env names none');
});
