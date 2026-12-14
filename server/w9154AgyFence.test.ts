import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Options, SDKMessage, SDKUserMessage, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { agyQuery, isFencedSpawner } from './agyQuery.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { fenceFor, fenceSpawner, SANDBOX_EXEC, slotFenceFor, type WorkerFence } from './workerFence.ts';
import { lowTranscriptSpawner } from './transcriptLabels.ts';
import { tokenPipeSpawner } from './tokenPipe.ts';
import { agentSpawner } from './agentAccount.ts';
import { opsSpawner } from './opsWorker.ts';
import { FF_LANDLOCK, writeLockArgs, writeLockSpawner } from '../machine/writeLock.ts';
import { slotScope } from '../machine/slotFence.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w9154: Gemini (`agy acp`) worker sessions on Linux and macOS must launch through the same OS-fenced launcher
 * (`writeLockSpawner` / `fenceSpawner`) as Claude worker sessions, honouring `slot_fence` / `slot_claude_home` /
 * `path_fence`, while leaving Claude-only spawners (Windows `lowTranscriptSpawner`, hub `agentSpawner`/`opsSpawner`/
 * `tokenPipeSpawner`) untouched so Windows PR #2252 (`FF_AGY_PATH`) and hub Gemini coordinators do not regress.
 */

const FAKE_ACP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fakeAcpAgent.mjs');
const BUNDLE = JSON.stringify({
  v: 1,
  files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"t":"x"}').toString('base64') },
});

function inputQueue() {
  const items: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    push(text: string) {
      items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', uuid: `u-${text}` } as SDKUserMessage);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!items.length && !ended) await new Promise<void>((r) => (wake = r));
        if (!items.length) return;
        yield items.shift()!;
      }
    },
  };
}

function makeSession(options: Partial<Options>) {
  const input = inputQueue();
  const q = agyQuery()({ prompt: input, options: options as Options });
  const it = q[Symbol.asyncIterator]();
  const until = async (pred: (m: SDKMessage) => boolean) => {
    for (;;) {
      const r = await it.next();
      if (r.done) throw new Error('the stream ended');
      if (pred(r.value)) return r.value;
    }
  };
  return { q, input, until };
}

const isResult = (m: SDKMessage) => m.type === 'result';
const textOf = (m: SDKMessage) => (m as { result?: string }).result;

function minimalSpec(cwd: string, extra: Partial<LaunchSpec> = {}): LaunchSpec {
  return {
    cwd,
    sandbox: 'slot1',
    settingSources: [],
    append: '',
    strictMcp: true,
    guard: { id: 'slot1', ownPath: cwd, protectedPaths: [], gameRepos: [] },
    ...extra,
  };
}

test('w9154: only OS-fenced command spawners (fenceSpawner, writeLockSpawner) carry the fenced-spawner mark', () => {
  const f: WorkerFence = { kind: 'seatbelt', root: '/w', home: '/h', darwinTemp: '/t', darwinCache: '/c' };
  assert.equal(isFencedSpawner(fenceSpawner(f)), true);
  assert.equal(isFencedSpawner(writeLockSpawner(['--rw', '/w'])), true);

  // Claude-only spawners must NOT be marked: Windows agy uses Low FF_AGY_PATH (w9149), and hub sockets launch claude.
  assert.equal(isFencedSpawner(lowTranscriptSpawner()), false);
  assert.equal(isFencedSpawner(tokenPipeSpawner()), false);
  assert.equal(isFencedSpawner(agentSpawner('/nonexistent/claude.sock')), false);
  assert.equal(isFencedSpawner(opsSpawner('/nonexistent/ops.sock')), false);
  assert.equal(isFencedSpawner(undefined), false);
});

test('w9154: buildOptions produces a fenced spawner for macOS fence and Linux writeLock, and a non-fenced spawner for Windows transcriptLabels', () => {
  const dir = tmpDir('w9154-opts-');
  const f: WorkerFence = { kind: 'seatbelt', root: '/w', home: '/h', darwinTemp: '/t', darwinCache: '/c' };
  assert.equal(isFencedSpawner(buildOptions(minimalSpec(dir, { fence: f }), {}, {}).spawnClaudeCodeProcess), true);
  if (process.platform === 'linux') {
    assert.equal(isFencedSpawner(buildOptions(minimalSpec(dir, { writeLock: ['--rw', dir] }), {}, {}).spawnClaudeCodeProcess), true);
  }
  if (process.platform === 'win32') {
    const winSp = buildOptions(minimalSpec(dir, { transcriptLabels: true }), {}, {}).spawnClaudeCodeProcess;
    assert.equal(typeof winSp, 'function');
    assert.equal(isFencedSpawner(winSp), false, 'Windows lowTranscriptSpawner must not intercept agyQuery');
  }
});

test('w9154: agyQuery routes agy acp through macOS fenceSpawner with slot_fence profile (cross-platform wiring)', async () => {
  const root = tmpDir('w9154-mac-');
  const slot1 = path.join(root, 'sandboxes', 'slot1');
  const tmp1 = path.join(root, 'tmp', 'ffa-sess1');
  const claudeHome = path.join(root, 'claude', 'ff-slots', 'slot1');
  fs.mkdirSync(slot1, { recursive: true });
  fs.mkdirSync(tmp1, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });

  const scope = slotScope({ root: '/ffw', sandbox: 'slot1', sessions: ['sess1'] })!;
  const posixOf = (p: string) => p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
  const at = Object.fromEntries([...scope.own, scope.claudeHome, scope.projects, ...scope.shut].map((p) => [p, posixOf(p)]));
  const baseFence: WorkerFence = { kind: 'seatbelt', root: '/ffw', home: '/Users/dev', darwinTemp: '/private/var/t', darwinCache: '/private/var/c' };
  const slotted = slotFenceFor(baseFence, { ...scope, at });

  const seen: { cmd: string; args: string[]; cwd?: string }[] = [];
  const fakeRun = ((cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
    seen.push({ cmd, args, cwd: opts.cwd });
    // Strip `sandbox-exec -p <profile> <agy> ...` and run our fake ACP agent with the forwarded agy args.
    const agyArgs = args.slice(3);
    return spawn(process.execPath, [FAKE_ACP, ...agyArgs], { cwd: opts.cwd, env: opts.env, stdio: 'pipe' });
  }) as unknown as typeof spawn;

  const s = makeSession({
    cwd: slot1,
    env: {
      FF_AGY_BUNDLE: BUNDLE,
      FF_AGY_PATH: '/opt/agy/bin/agy',
      TMPDIR: tmp1,
      CLAUDE_CODE_TMPDIR: path.join(tmp1, 'claude-code'),
      CLAUDE_CONFIG_DIR: '/ffw/claude/ff-slots/slot1',
      PATH: process.env.PATH ?? '',
    },
    spawnClaudeCodeProcess: fenceSpawner(slotted, fakeRun, () => {}),
  });
  try {
    await s.until((m) => m.type === 'system');
    s.input.push('hello');
    assert.equal(textOf(await s.until(isResult)), 'Hi there');
  } finally {
    s.q.close();
  }

  assert.equal(seen.length, 1);
  assert.equal(seen[0].cmd, SANDBOX_EXEC);
  assert.equal(seen[0].args[0], '-p');
  const profile = seen[0].args[1];
  assert.ok(profile.includes('(subpath "/ffw/sandboxes/slot1")'), 'slot1 sandbox is writable');
  assert.ok(profile.includes('(subpath "/ffw/tmp/ffa-sess1")'), 'slot1 session temp is writable');
  assert.ok(!profile.includes('(subpath "/ffw/sandboxes")'), 'shared sandboxes folder is closed');
  assert.ok(!profile.includes('(subpath "/ffw/sandboxes/slot2")'), 'peer slot2 is not granted');
  assert.equal(seen[0].args[2], '/opt/agy/bin/agy');
  assert.equal(seen[0].args[3], 'acp');
  assert.equal(seen[0].args[4], '--gemini-dir');
});

test('w9154: agyQuery routes agy acp through Linux writeLockSpawner with slot_fence rules (cross-platform wiring)', async () => {
  const root = tmpDir('w9154-lin-');
  const slot1 = path.join(root, 'sandboxes', 'slot1');
  const tmp1 = path.join(root, 'tmp', 'ffa-sess1');
  const claudeHome = path.join(root, 'claude', 'ff-slots', 'slot1');
  fs.mkdirSync(slot1, { recursive: true });
  fs.mkdirSync(tmp1, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });

  const scope = slotScope({ root, sandbox: 'slot1', sessions: ['sess1'] })!;
  const lockArgs = writeLockArgs({ root, slot: scope });

  // A tiny JS stand-in for ff-landlock.py that records its argv and execs fakeAcpAgent.mjs.
  const recorded = path.join(root, 'landlock-argv.json');
  const fakeLandlock = path.join(root, 'fake-landlock.mjs');
  fs.writeFileSync(
    fakeLandlock,
    [
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      `fs.writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));`,
      "const sep = process.argv.indexOf('--');",
      'const agyArgs = process.argv.slice(sep + 2);',
      `const c = spawn(process.execPath, [${JSON.stringify(FAKE_ACP)}, ...agyArgs], { stdio: 'inherit' });`,
      "c.on('exit', (code) => process.exit(code ?? 0));",
    ].join('\n'),
  );

  const s = makeSession({
    cwd: slot1,
    env: {
      FF_AGY_BUNDLE: BUNDLE,
      FF_AGY_PATH: '/opt/agy/bin/agy',
      TMPDIR: tmp1,
      CLAUDE_CONFIG_DIR: claudeHome,
      PATH: process.env.PATH ?? '',
    },
    spawnClaudeCodeProcess: writeLockSpawner(lockArgs, {
      python: process.execPath,
      script: fakeLandlock,
      slotClaude: { sandbox: 'slot1', claudeHome, claudeDir: path.join(root, 'claude') },
      log: () => {},
    }),
  });
  try {
    await s.until((m) => m.type === 'system');
    s.input.push('hello');
    assert.equal(textOf(await s.until(isResult)), 'Hi there');
  } finally {
    s.q.close();
  }

  const argv = JSON.parse(fs.readFileSync(recorded, 'utf8')) as string[];
  const sep = argv.indexOf('--');
  assert.ok(sep > 0, 'ff-landlock.py received -- separator');
  const opts = argv.slice(0, sep);
  const cmd = argv.slice(sep + 1);
  assert.ok(opts.includes(slot1), 'slot1 sandbox is granted');
  assert.ok(opts.includes(tmp1), 'slot1 session temp is granted');
  assert.ok(opts.includes(claudeHome), 'slot1 Claude home is granted');
  assert.ok(!opts.includes(path.join(root, 'sandboxes')), 'shared sandboxes folder is closed');
  assert.ok(!opts.includes(path.join(root, 'sandboxes', 'slot2')), 'peer slot2 is not granted');
  assert.equal(cmd[0], '/opt/agy/bin/agy');
  assert.equal(cmd[1], 'acp');
  assert.equal(cmd[2], '--gemini-dir');
});

test('w9154: agyQuery ignores unmarked Claude-only spawners (Windows lowTranscriptSpawner / hub sockets)', async () => {
  const dir = tmpDir('w9154-unmarked-');
  // Create a tiny runnable wrapper so nodeSpawn can execute it on every OS (cmd on Windows, sh on POSIX).
  const wrapper = process.platform === 'win32' ? path.join(dir, 'agy-fake.cmd') : path.join(dir, 'agy-fake.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${FAKE_ACP}" %*\r\n`);
  } else {
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP}" "$@"\n`, { mode: 0o755 });
  }
  let called = false;
  const unmarked = (_o: SpawnOptions): SpawnedProcess => {
    called = true;
    throw new Error('unmarked Claude-only spawner must not be called by agyQuery');
  };
  // On Windows, nodeSpawn without shell cannot run .cmd directly; test with process.execPath + deps? No, test with nodeSpawn!
  // On Windows we test that unmarked is not called even when nodeSpawn runs (or fails on missing exe), and on POSIX we run the wrapper end-to-end.
  if (process.platform === 'win32') {
    const s = makeSession({
      cwd: dir,
      env: { FF_AGY_BUNDLE: BUNDLE, FF_AGY_PATH: path.join(dir, 'nonexistent-agy.exe'), TMPDIR: dir, PATH: process.env.PATH ?? '' },
      spawnClaudeCodeProcess: unmarked,
    });
    await assert.rejects(() => s.until((m) => m.type === 'system'));
    s.q.close();
    assert.equal(called, false, 'unmarked spawner was bypassed');
  } else {
    const s = makeSession({
      cwd: dir,
      env: { FF_AGY_BUNDLE: BUNDLE, FF_AGY_PATH: wrapper, TMPDIR: dir, PATH: process.env.PATH ?? '' },
      spawnClaudeCodeProcess: unmarked,
    });
    try {
      await s.until((m) => m.type === 'system');
      s.input.push('hello');
      assert.equal(textOf(await s.until(isResult)), 'Hi there');
    } finally {
      s.q.close();
    }
    assert.equal(called, false, 'unmarked spawner was bypassed');
  }
});

test('w9154 (live OS fence): fenced Gemini session can write its own slot but is refused writing a peer slot', async (t) => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return t.skip('live Landlock/Seatbelt fence test runs on Linux and macOS (Windows uses Low integrity, covered by w9149LowAgy.test.ts)');
  }
  if (process.platform === 'linux') {
    const abi = spawnSync('python3', [FF_LANDLOCK, '--abi'], { encoding: 'utf8' });
    if (abi.status !== 0 || Number(abi.stdout.trim()) < 1) {
      return t.skip(`Landlock unavailable here (status=${abi.status}, out=${abi.stdout.trim()})`);
    }
  } else if (!fs.existsSync(SANDBOX_EXEC)) {
    return t.skip('sandbox-exec unavailable here');
  }

  const root = fs.realpathSync(tmpDir('w9154-live-'));
  const slot1 = path.join(root, 'sandboxes', 'slot1');
  const slot2 = path.join(root, 'sandboxes', 'slot2');
  const tmp1 = path.join(root, 'tmp', 'ffa-sess1');
  const claudeHome = path.join(root, 'claude', 'ff-slots', 'slot1');
  const projects = path.join(root, 'claude', 'projects');
  fs.mkdirSync(slot1, { recursive: true });
  fs.mkdirSync(slot2, { recursive: true });
  fs.mkdirSync(tmp1, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(projects, { recursive: true });

  // Executable fake `agy` binary (invoked as `agy acp --gemini-dir ...` inside the real OS fence).
  const fakeAgy = path.join(root, 'fake-agy');
  fs.writeFileSync(fakeAgy, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP}" "$@"\n`, { mode: 0o755 });

  const scope = slotScope({ root, sandbox: 'slot1', sessions: ['sess1'] })!;
  let spawner: (o: SpawnOptions) => SpawnedProcess;
  if (process.platform === 'linux') {
    spawner = writeLockSpawner(writeLockArgs({ root, slot: scope }), {
      slotClaude: { sandbox: 'slot1', claudeHome, claudeDir: path.join(root, 'claude') },
      log: () => {},
    });
  } else {
    const base = fenceFor({ setting: 'seatbelt', root, home: os.homedir() })!;
    spawner = fenceSpawner(slotFenceFor(base, scope), spawn, () => {});
  }

  const s = makeSession({
    cwd: slot1,
    env: {
      FF_AGY_BUNDLE: BUNDLE,
      FF_AGY_PATH: fakeAgy,
      TMPDIR: tmp1,
      CLAUDE_CODE_TMPDIR: path.join(tmp1, 'claude-code'),
      CLAUDE_CONFIG_DIR: claudeHome,
      PATH: process.env.PATH ?? '',
    },
    spawnClaudeCodeProcess: spawner,
  });

  const ownFile = path.join(slot1, 'allowed.txt');
  const peerFile = path.join(slot2, 'blocked.txt');
  try {
    await s.until((m) => m.type === 'system');
    if (process.platform === 'linux') {
      s.input.push('nnp');
      assert.equal(textOf(await s.until(isResult)), 'NoNewPrivs:1', 'fenced Linux Gemini worker must have NoNewPrivs: 1');
    }
    s.input.push(`write:${ownFile}`);
    assert.equal(textOf(await s.until(isResult)), 'ok', 'write inside own slot succeeds');
    assert.equal(fs.readFileSync(ownFile, 'utf8'), 'probe');

    s.input.push(`write:${peerFile}`);
    const peerRes = textOf(await s.until(isResult));
    assert.match(peerRes ?? '', /^err:(EACCES|EPERM)$/, `write into peer slot must be refused by OS fence, got: ${peerRes}`);
    assert.equal(fs.existsSync(peerFile), false, 'peer slot file must not exist');
  } finally {
    s.q.close();
  }
});
