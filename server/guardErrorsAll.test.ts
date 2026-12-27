import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookCallback, HookCallbackMatcher, Options } from '@anthropic-ai/claude-agent-sdk';
import { withCoordinators } from '../scripts/coordinatorContext.ts';
import { editorBenchGateFor, GATE_HOOK_TIMEOUT_S } from '../machine/editorBenchGate.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { failClosed } from './failClosed.ts';
import { OPS_PATHS } from './opsWorker.ts';
import type { Agents } from './agents.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo } from '../shared/types.ts';

/**
 * w11670: every PreToolUse hook of a session refuses a call it breaks on, and guardErrors "warn" lets it through. Each is
 * run from the options its session really starts with, so a hook added there without failClosed fails here.
 */

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
const call = (hook: HookCallback, tool_name: string, tool_input: unknown = {}) =>
  hook({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, 'id', { signal: new AbortController().signal }) as Promise<Out>;
const reason = (o: Out) => (o.hookSpecificOutput?.permissionDecision === 'deny' ? o.hookSpecificOutput.permissionDecisionReason ?? '' : undefined);
const matchers = (o: Options) => o.hooks!.PreToolUse as HookCallbackMatcher[];
/** An input whose every field breaks the hook that reads it. */
const broken = () =>
  new Proxy({}, {
    get() {
      throw new Error('boom');
    },
  });
const quiet = (t: { mock: { method: (o: Console, m: 'log', f: () => void) => unknown } }) => t.mock.method(console, 'log', () => {});

/** The portal with its config and a chat of each kind. */
const portal = (run: (agents: Agents, cfg: Config, info: (kind: string) => SessionInfo) => Promise<void>) =>
  withCoordinators(async (agents, kinds) => {
    const { cfg } = agents as unknown as { cfg: Config };
    const had = cfg.guardErrors;
    try {
      await run(agents, cfg, (k) => kinds.find(([name]) => name.startsWith(k))![1]);
    } finally {
      cfg.guardErrors = had;
    }
  });

test('w11670: each orchestrator hook refuses a call it breaks on, and hears guardErrors at its next call', async (t) => {
  quiet(t);
  await portal(async (agents, cfg, info) => {
    for (const kind of ['dispatcher', 'owner (Ben)']) {
      const o = agents.orchestratorOptions(info(kind));
      const hooks = matchers(o).flatMap((m) => m.hooks);
      const memory = (o.settings as { autoMemoryDirectory: string }).autoMemoryDirectory;
      const [secret, review, write] = hooks;
      assert.equal(hooks.length, 3, 'a new hook here is wrapped, and tested below');

      // Each hook, the call it judges (broken), and how it judges a working one.
      const turns = agents as unknown as { personStartedTurn: () => boolean };
      const had = turns.personStartedTurn;
      turns.personStartedTurn = () => true;
      try {
        for (const [name, hook, tool] of [['secret read', secret, 'Read'], ['review path', review, 'Read'], ['memory write', write, 'Write']] as const) {
          cfg.guardErrors = undefined;
          const why = reason(await call(hook, tool, broken())) ?? '';
          assert.match(why, new RegExp(`${name} check hit an error of its own.*boom.*tell your person.*guardErrors.*next call.*docs/worker-fence\\.md`, 's'));
          cfg.guardErrors = 'warn';
          assert.deepEqual(await call(hook, tool, broken()), {}, `${name}: warn, on the same process`);
          cfg.guardErrors = 'on';
          assert.ok(reason(await call(hook, tool, broken())), `${name}: on again`);
        }
        for (const mode of ['on', 'warn'] as const) {
          cfg.guardErrors = mode;
          const key = path.join(os.homedir(), '.ssh', 'id_ed25519');
          assert.match(reason(await call(secret, 'Read', { file_path: key })) ?? '', /\S/, 'its own refusal, in either mode');
          assert.doesNotMatch(reason(await call(secret, 'Read', { file_path: key })) ?? '', /error of its own/);
          assert.match(reason(await call(write, 'Write', { file_path: path.join(os.tmpdir(), 'x.md'), content: 'a' })) ?? '', /memory/);
          for (const h of hooks) {
            assert.deepEqual(await call(h, 'Read', { file_path: path.join(memory, 'MEMORY.md') }), {}, 'a plain read');
            assert.deepEqual(await call(h, 'mcp__sandboxes__list_work', {}), {});
          }
          assert.equal((await call(write, 'Write', { file_path: path.join(memory, 'w11670.md'), content: 'a' })).hookSpecificOutput?.permissionDecision, 'allow');
        }
      } finally {
        turns.personStartedTurn = had;
      }
    }
  });
});

test('w11670: a broken orchestrator check cannot stop the change of guardErrors, and stops everything else', async () => {
  const lines: string[] = [];
  const breaks: HookCallback = async () => {
    throw new Error('boom');
  };
  const hook = failClosed('secret read', breaks, 'on', (l) => lines.push(l), 'orchestrator');
  const set = (key: string) => call(hook, 'mcp__sandboxes__set_app_config', { key, value: 'warn', user_asked: true });
  assert.deepEqual(await set('guardErrors'), {});
  assert.deepEqual(await call(hook, 'ToolSearch', { query: 'select:mcp__sandboxes__set_app_config' }), {}, 'which loads that tool');
  assert.equal(lines.length, 2, 'both logged');
  for (const other of [set('opsReadOnlyGuard'), call(hook, 'mcp__sandboxes__set_app_config', undefined), call(hook, 'mcp__other__set_app_config', { key: 'guardErrors' }), call(hook, 'mcp__sandboxes__list_work'), call(hook, 'Read')])
    assert.ok(reason(await other));
  // Only an orchestrator has the tool; a refusal of a check that works stays one.
  assert.ok(reason(await call(failClosed('command', breaks, 'on', () => {}), 'ToolSearch')));
  const no: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'no' } });
  assert.equal(reason(await call(failClosed('secret read', no, 'on', () => {}, 'orchestrator'), 'mcp__sandboxes__set_app_config', { key: 'guardErrors' })), 'no');
});

test('w11670: an error while the refusal is made is a refusal too', async () => {
  const boom = () => {
    throw new Error('boom');
  };
  const breaks = (e: unknown): HookCallback => async () => {
    throw e;
  };
  const plain = new Error('boom');
  for (const who of ['worker', 'editor', 'orchestrator', 'ops'] as const) {
    const cases = {
      'the log': failClosed('x', breaks(plain), 'on', boom, who),
      'the setting': failClosed('x', breaks(plain), boom, () => {}, who),
      'an error with no text': failClosed('x', breaks(Object.create(null)), 'on', () => {}, who),
      "an error's own fields": failClosed('x', breaks(Object.defineProperties(new Error('x'), { message: { get: boom }, stack: { get: boom }, name: { get: boom } })), 'on', () => {}, who),
    };
    for (const [what, hook] of Object.entries(cases)) assert.match(reason(await call(hook, 'Read')) ?? '', /error of its own.*guardErrors/s, `${who}: ${what}`);
    for (const input of [undefined, null, broken()]) assert.ok(reason((await failClosed('x', breaks(plain), 'on', () => {}, who)(input as never, 'id', { signal: new AbortController().signal })) as Out));
  }
  assert.deepEqual(await call(failClosed('x', breaks(plain), 'warn', boom), 'Read'), {}, 'warn, with a log that breaks');
  assert.deepEqual(await call(failClosed('x', breaks(plain), boom, () => {}, 'orchestrator'), 'mcp__sandboxes__set_app_config', { key: 'guardErrors' }), {}, 'the way back, with a setting that cannot be read');
});

test("w11670: each of a worker's and a standing worker's hooks refuses a call it breaks on", async (t) => {
  quiet(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11670-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const guardErrors of [undefined, 'on', 'warn'] as const) {
    const guard = { id: 'sb', ownPath: root, protectedPaths: [], gameRepos: [], guardErrors, standing: { folder: root, groups: [], offLimits: [] } };
    const spec = { cwd: root, settingSources: [], append: '', strictMcp: false, env: { GH_TOKEN: 'not-a-token' }, guard } as never as LaunchSpec;
    const groups = matchers(buildOptions(spec, {}, process.env));
    assert.equal(groups.length, 1);
    const names = ['command', 'standing-worker', 'GitHub spend'];
    assert.equal(groups[0].hooks.length, names.length, 'a new hook here is wrapped, and named above');
    for (const [i, hook] of groups[0].hooks.entries()) {
      const out = await call(hook, 'Bash', broken());
      if (guardErrors === 'warn') assert.deepEqual(out, {}, names[i]);
      else assert.match(reason(out) ?? '', new RegExp(`${names[i]} check hit an error of its own.*boom.*guardErrors`, 's'));
    }
  }
});

test("w11670: the operations worker's hook refuses a call it breaks on, and hears guardErrors at its next call", async (t) => {
  quiet(t);
  await portal(async (agents, cfg, info) => {
    const hooks = matchers(agents.opsOptions({ ...info('dispatcher'), requestedBy: BEN })).flatMap((m) => m.hooks);
    assert.equal(hooks.length, 1);
    const [hook] = hooks;
    const { ops } = agents as unknown as { ops: { readOnlyGate: () => { readOnly: boolean } } };
    const gate = ops.readOnlyGate;
    try {
      ops.readOnlyGate = () => ({ readOnly: false });
      for (const mode of ['on', 'warn'] as const) {
        cfg.guardErrors = mode;
        assert.deepEqual(await call(hook, 'Bash', { command: 'pwd' }), {}, 'a plain command');
        assert.match(reason(await call(hook, 'Write', { file_path: '/etc/x', content: '' })) ?? '', new RegExp(`write only in your scratch folder ${OPS_PATHS.scratch}`));
      }
      ops.readOnlyGate = () => {
        throw new Error('boom');
      };
      cfg.guardErrors = undefined;
      assert.match(reason(await call(hook, 'Bash', { command: 'pwd' })) ?? '', /operations worker check hit an error of its own.*boom.*end your job.*guardErrors.*next call/s);
      cfg.guardErrors = 'warn';
      assert.deepEqual(await call(hook, 'Bash', { command: 'pwd' }), {});
    } finally {
      ops.readOnlyGate = gate;
    }
  });
});

test("w11670: the editor's gate refuses a call it breaks on; its queue, its time limit and its own answers stay", async (t) => {
  quiet(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11670-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let ticket: 'granted' | 'waiting' | 'throws' = 'waiting';
  const state = () => {
    if (ticket === 'throws') throw new Error('boom');
    return { kind: ticket, ticket: 't1', line: 'second in line' } as never;
  };
  const optionsFor = (id: string, guardErrors?: 'warn' | 'on') => {
    const ownPath = path.join(root, id);
    // The gate buildOptions finds for this sandbox and session: a queue of this test's own.
    const gate = editorBenchGateFor({ sandboxId: id, sandboxPath: ownPath, root, env: { FF_SESSION_ID: id }, waitMs: 1, ownHold: () => undefined, log: () => {}, ticketFor: () => ({ ticket: { wait: async () => state(), state, release: () => {} } }) });
    t.after(() => gate.close());
    const spec: LaunchSpec = { cwd: root, settingSources: [], append: '', strictMcp: false, env: { FF_SESSION_ID: id }, guard: { id, ownPath, workerRoot: root, protectedPaths: [], gameRepos: [], guardErrors } } as never;
    const [, editor, ...more] = matchers(buildOptions(spec, {}, process.env, () => true));
    assert.equal(more.length, 0);
    assert.equal(editor.timeout, GATE_HOOK_TIMEOUT_S);
    assert.equal(editor.matcher, 'mcp__UnityMCP__.*');
    return editor.hooks[0];
  };
  for (const mode of [undefined, 'warn'] as const) {
    const hook = optionsFor(`sb-${mode}`, mode);
    ticket = 'waiting';
    assert.match(reason(await call(hook, 'mcp__UnityMCP__run_tests')) ?? '', /^Queued \(w1628\).*second in line/s, 'a wait is no error');
    assert.deepEqual(await call(hook, 'mcp__UnityMCP__read_console'), {});
    ticket = 'throws';
    const out = await call(hook, 'mcp__UnityMCP__run_tests');
    if (mode === 'warn') assert.deepEqual(out, {});
    else assert.match(reason(out) ?? '', /editor queue check hit an error of its own.*boom.*needs no editor.*guardErrors/s);
    ticket = 'granted';
    assert.deepEqual(await call(hook, 'mcp__UnityMCP__run_tests'), {}, 'its turn came: an error leaves the gate usable');
  }
});
