import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { z } from 'zod';
import { createSdkMcpServer, tool as sdkTool } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { withCoordinators } from '../scripts/coordinatorContext.ts';
import { updateFlagsOf } from '../scripts/worker/linkJob.ts';
import { inputSchemaOf, STRICT_TOOLS } from './belts.ts';
import path from 'node:path';
import { machineUpdateLinkFlags, machineUpdateSshFlags, OpsWorker, sshMachineConfig, type MachineUpdateSettings } from './opsWorker.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';
import type { Config } from './config.ts';
import type { SessionInfo } from '../shared/types.ts';
import type { ToolSpec } from './agents.ts';

/**
 * w7007: ops_worker machine_update carries every daemon.json switch the installer's update command takes, on Windows
 * (install.ps1 -Update), macOS and Linux (install.sh --update), and passes each on by both routes (the daemon link and
 * ssh). machine_config was in the schema but a portal that predated it dropped it without a word, and install.sh
 * refused it; a new installer switch now fails here until the tool carries it. And the tool refuses a parameter it does
 * not know, by name.
 */

const ps1 = fs.readFileSync(new URL('../scripts/worker/install.ps1', import.meta.url), 'utf8');
const sh = fs.readFileSync(new URL('../scripts/worker/install.sh', import.meta.url), 'utf8');

/** install.ps1's parameters: name -> its ValidateSet values, or its type (int, switch, string). */
const winParams = (() => {
  const block = ps1.slice(ps1.indexOf('\nparam('), ps1.indexOf('\n)', ps1.indexOf('\nparam(')));
  return new Map([...block.matchAll(/^\s*(?:\[ValidateSet\(([^)]*)\)\])?\[(\w+)\]\$(\w+)/gm)].map((m) => [m[3], m[1] ? [...m[1].matchAll(/'([^']*)'/g)].map((v) => v[1]) : m[2]] as const));
})();
/** install.sh's options: name -> the values its case takes, or 'other'. */
const shOptions = new Map([...sh.matchAll(/^\s+(--[a-z0-9-]+)\)\s*(?:case "\$\{2:-\}" in ([a-z|+]+)\))?/gm)].map((m) => [m[1], m[2] ? m[2].split('|') : 'other'] as const));

/** Installer parameters that are not a setting of a machine update (where to install, what to run, one-off install choices). */
const WIN_NOT_SETTINGS = ['Root', 'PortalUrl', 'Slots', 'Service', 'Instance', 'ClaudeConfigDir', 'FirewallSuffix', 'Source', 'Ref', 'RepoUrl', 'CredentialFile', 'NoFirewall', 'NoCleanup', 'AbsoluteWorktrees', 'UnitySlotsDir', 'SshHost', 'NoSsh', 'Update', 'Tools', 'DaemonRef', 'Owner', 'VoiceWhisper', 'NoDevDrive', 'PlayOnly', 'NoUnity', 'DevDriveSkip', 'Reinstall', 'Anchor'];
// --machine-config-file (w7001) is a fresh install's own machine config file path, passed to worker.ts install only.
const SH_NOT_SETTINGS = ['--root', '--portal-url', '--slots', '--service', '--instance', '--claude-config-dir', '--unity-slots-dir', '--firewall-suffix', '--source', '--ref', '--machine-config-file', '--repo-url', '--absolute-worktrees', '--no-cleanup', '--no-ssh', '--no-unity', '--ssh-host', '--voice-whisper', '--credential-file', '--update', '--tools', '--reinstall', '--daemon-ref'];
/** The settings that are not an on/off/warn switch: the limits, the Dev Drive and the Windows helpers. */
const WIN_OTHER_SETTINGS = ['MaxSandboxes', 'MaxAgentsPerSandbox', 'MaxUnity', 'DevDrive', 'MoveToDevDrive', 'DevDriveMaxGB', 'InstallHelpers', 'RustBuildJobs', 'ProjectRules'];
const SH_OTHER_SETTINGS = ['--max-sandboxes', '--max-agents-per-sandbox', '--max-unity', '--rust-build-jobs', '--project-rules'];

const snakeOfWin = (p: string) => p.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const snakeOfSh = (o: string) => o.slice(2).replace(/-/g, '_');
const camel = (s: string) => (s === 'dev_drive_max_gb' ? 'devDriveMaxGB' : s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()));

/** Each OS's update settings: the tool's parameter name -> the values the installer takes, or its kind. */
function settings(): Record<'win32' | 'posix', Map<string, readonly string[] | string>> {
  const win = new Map<string, readonly string[] | string>();
  for (const [p, v] of winParams) {
    if (WIN_NOT_SETTINGS.includes(p)) continue;
    assert.ok(Array.isArray(v) || WIN_OTHER_SETTINGS.includes(p), `install.ps1 -${p}: a new installer parameter: give ops_worker machine_update a parameter for it (server/agents.ts, server/opsWorker.ts), or list it in WIN_NOT_SETTINGS here when it is no daemon.json setting`);
    win.set(snakeOfWin(p), v);
  }
  const posix = new Map<string, readonly string[] | string>();
  for (const [o, v] of shOptions) {
    if (SH_NOT_SETTINGS.includes(o)) continue;
    assert.ok(Array.isArray(v) || SH_OTHER_SETTINGS.includes(o), `install.sh ${o}: a new installer option: give ops_worker machine_update a parameter for it, or list it in SH_NOT_SETTINGS here when it is no daemon.json setting`);
    posix.set(snakeOfSh(o), v);
  }
  return { win32: win, posix };
}

test('w7007: the installers parse as this test reads them, and machine_config is a switch of both', () => {
  const s = settings();
  assert.ok(s.win32.size >= 20 && s.posix.size >= 15, `read ${s.win32.size} Windows and ${s.posix.size} macOS/Linux settings`);
  assert.deepEqual(s.win32.get('machine_config'), ['warn', 'enforce']);
  assert.deepEqual(s.posix.get('machine_config'), ['warn', 'enforce'], 'install.sh --update takes --machine-config (it refused it as an unknown option before w7007)');
});

test('w7007 review: each update setting the installers take, they pass on to worker.ts update, which reads it', () => {
  const s = settings();
  const worker = fs.readFileSync(new URL('../scripts/worker/worker.ts', import.meta.url), 'utf8');
  const kebab = (k: string) => k.replace(/_/g, '-');
  // install.ps1 -Update: its update block, from the worker.ts update command line to the node call.
  const upd = ps1.slice(ps1.indexOf("'update', '--root'"), ps1.indexOf('& $node.Path @argv', ps1.indexOf("'update', '--root'")));
  for (const [k, v] of s.win32) {
    const p = [...winParams.keys()].find((n) => snakeOfWin(n) === k)!;
    const passed = v === 'switch' ? `if ($${p}) { $argv += '--${kebab(k)}' }` : `if ($${p}) { $argv += @('--${kebab(k)}', $${p}) }`;
    assert.ok(upd.includes(passed), `install.ps1 -Update passes -${p} on: ${passed}`);
    assert.ok(worker.includes(`'${kebab(k)}'`), `worker.ts update reads --${kebab(k)}`);
  }
  // install.sh --update: each option's arm sets a variable, and the update's command line carries it.
  const updSh = sh.slice(sh.indexOf('UARGS=(update'), sh.indexOf('worker.ts" "${UARGS[@]}"'));
  for (const k of s.posix.keys()) {
    const arm = new RegExp(`^\\s+--${kebab(k)}\\)[^\\n]*?\\b([A-Z]+)=\\$2`, 'm').exec(sh);
    assert.ok(arm, `install.sh --${kebab(k)}: its arm sets a variable`);
    assert.match(updSh, new RegExp(`UARGS\\+=\\(--${kebab(k)} "\\$\\{?${arm[1]}(:-)?\\}?"\\)`), `install.sh --update passes --${kebab(k)} on as "$${arm[1]}"`);
    assert.ok(worker.includes(`'${kebab(k)}'`), `worker.ts update reads --${kebab(k)}`);
  }
});

test('w7007: ops_worker machine_update carries every daemon.json switch the update command takes, on Windows, macOS and Linux, and passes each on by the link and by ssh', async () => {
  const s = settings();
  await withCoordinators(async (agents, kinds) => {
    const info = kinds.find(([k]) => k === 'owner (Lothsahn)')![1];
    const ops = agents.orchestratorBelt(info).find((t) => t.name === 'ops_worker')!;
    const shape = ops.schema;
    const inner = (k: string) => (shape[k] as unknown as z.ZodOptional<z.ZodType>).unwrap();

    // The schema: one parameter per setting, taking the very values the installer takes.
    const all = new Map<string, unknown>();
    for (const [os, m] of Object.entries(s)) {
      for (const [k, v] of m) {
        assert.ok(Object.hasOwn(shape, k), `${os}: the installer's update takes ${k} but ops_worker has no ${k} parameter`);
        const t = inner(k);
        if (Array.isArray(v)) {
          assert.ok(t instanceof z.ZodEnum, `${k}: an enum`);
          assert.deepEqual([...(t as z.ZodEnum).options].sort(), [...v].sort(), `${os} ${k}: the values the installer takes`);
          all.set(k, v.at(-1));
        } else all.set(k, t instanceof z.ZodBoolean ? true : t instanceof z.ZodString ? 'demo:fence=on+github=warn' : 3);
      }
    }

    // The handler: every parameter reaches machineInstall, under its own name (none dropped on the way).
    let got: (MachineUpdateSettings & { machine: string; workId: string }) | undefined;
    (agents.ops as unknown as { machineInstall: (c: unknown, o: typeof got) => string }).machineInstall = (_c, o) => ((got = o), 'ok');
    const r = await ops.handler({ action: 'machine_update', machine: 'lothdesktop', work_ids: ['w7007'], ...Object.fromEntries(all) });
    assert.equal(r.isError, undefined, JSON.stringify(r));
    for (const [k, v] of all) assert.equal((got as Record<string, unknown>)[camel(k)], v, `${k} reaches machineInstall as ${camel(k)}`);
    const o = got!;

    // The daemon link (w1596; every OS runs worker.ts update with these): each one arrives.
    const link = updateFlagsOf('src', machineUpdateLinkFlags(o)) as Record<string, unknown>;
    for (const k of all.keys()) {
      const c = camel(k);
      // w7745: the integrity lock's wire value is on/off and worker.ts's flag is daemon.json's own key, a boolean.
      if (c === 'integrityLockGameData') assert.equal(link.workerIntegrityLockGameData, o.integrityLockGameData === 'on', `link: ${c}`);
      else if (c === 'transcriptLabels') assert.equal(link.workerTranscriptLabels, o.transcriptLabels === 'on', `link: ${c}`);
      // w6340: true or false on the wire, daemon.json's own boolean in worker.ts.
      else if (c === 'editorFence' || c === 'workerPrefFence') assert.equal(link[c], (o as Record<string, unknown>)[c] === 'true', `link: ${c}`);
      else assert.equal(link[c], c === 'devDrive' ? 'on' : (o as Record<string, unknown>)[c], `link: ${c}`);
    }

    // ssh: install.ps1 -Update on Windows, install.sh --update on macOS and Linux get each one, and nothing they do not take.
    const winFlags = [...machineUpdateSshFlags('win32', o), ...machineUpdateSshFlags('win32', { ...o, moveToDevDrive: false })].join(' ');
    for (const [k, v] of s.win32) {
      const p = [...winParams.keys()].find((n) => snakeOfWin(n) === k)!;
      const want = Array.isArray(v) || v === 'int' || v === 'string' ? `-${p} ${o[camel(k) as keyof MachineUpdateSettings]}` : `-${p}`;
      assert.ok(new RegExp(`(^| )${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`).test(winFlags), `Windows: ${want} in "${winFlags}"`);
    }
    for (const f of winFlags.match(/(?<=(^| )-)[A-Za-z]+/g)!) assert.ok(winParams.has(f), `Windows: install.ps1 takes -${f}`);
    for (const platform of ['darwin', 'linux']) {
      const flags = machineUpdateSshFlags(platform, o).join(' ');
      for (const k of s.posix.keys()) assert.ok(flags.includes(`--${k.replace(/_/g, '-')} ${o[camel(k) as keyof MachineUpdateSettings]}`), `${platform}: --${k.replace(/_/g, '-')} in "${flags}"`);
      for (const f of flags.match(/--[a-z0-9-]+/g)!) assert.ok(shOptions.has(f), `${platform}: install.sh takes ${f}`);
    }
  });
});

test('w7745: runner_place and integrity_lock_game_data lowerings reach worker.ts argv on each route, on and off alike', () => {
  const lowered = { runnerPlace: 'warn', integrityLockGameData: 'off' } as const;
  // The daemon link: off is the setting false, not an unset flag, so healKeep sees the lowering.
  assert.deepEqual(updateFlagsOf('src', machineUpdateLinkFlags(lowered)), { source: 'src', runnerPlace: 'warn', workerIntegrityLockGameData: false });
  assert.deepEqual(updateFlagsOf('src', machineUpdateLinkFlags({ runnerPlace: 'move', integrityLockGameData: 'on' })), { source: 'src', runnerPlace: 'move', workerIntegrityLockGameData: true });
  assert.deepEqual(updateFlagsOf('src', { runnerPlace: 'bogus', integrityLockGameData: 'maybe' } as never), { source: 'src' }, 'a wire value it does not know is dropped');
  // ssh: Windows' install.ps1 -Update and macOS and Linux's install.sh --update.
  assert.deepEqual(machineUpdateSshFlags('win32', lowered), ['-RunnerPlace warn', '-IntegrityLockGameData off']);
  for (const platform of ['darwin', 'linux']) assert.deepEqual(machineUpdateSshFlags(platform, lowered), ['--runner-place warn', '--integrity-lock-game-data off'], platform);
  assert.deepEqual(machineUpdateSshFlags('linux', {}), [], 'left out: nothing passed');
  // w5703, w7745: transcript_labels goes the same way.
  assert.deepEqual(updateFlagsOf('src', machineUpdateLinkFlags({ transcriptLabels: 'off' })), { source: 'src', workerTranscriptLabels: false });
  assert.deepEqual(updateFlagsOf('src', machineUpdateLinkFlags({ transcriptLabels: 'on' })), { source: 'src', workerTranscriptLabels: true });
  assert.deepEqual(machineUpdateSshFlags('win32', { transcriptLabels: 'off' }), ['-TranscriptLabels off']);
  for (const platform of ['darwin', 'linux']) assert.deepEqual(machineUpdateSshFlags(platform, { transcriptLabels: 'on' }), ['--transcript-labels on'], platform);
});

test('w6340: editor_fence and worker_pref_fence reach worker.ts argv on each route, false as well as true', () => {
  assert.deepEqual(updateFlagsOf('src', machineUpdateLinkFlags({ editorFence: 'false', workerPrefFence: 'false' })), { source: 'src', editorFence: false, workerPrefFence: false });
  assert.deepEqual(updateFlagsOf('src', machineUpdateLinkFlags({ editorFence: 'true', workerPrefFence: 'true' })), { source: 'src', editorFence: true, workerPrefFence: true });
  assert.deepEqual(updateFlagsOf('src', { editorFence: 'bogus', workerPrefFence: 'maybe' } as never), { source: 'src' }, 'a wire value it does not know is dropped');
  assert.deepEqual(machineUpdateSshFlags('win32', { editorFence: 'false', workerPrefFence: 'true' }), ['-EditorFence false'], 'install.ps1 has no pref fence: it is macOS only');
  assert.deepEqual(machineUpdateSshFlags('darwin', { editorFence: 'false', workerPrefFence: 'true' }), ['--editor-fence false', '--worker-pref-fence true']);
});

/** A client connected to a server that registers these tools as FF Factory does (the in-process SDK server, or /mcp's). */
async function connect(tools: ToolSpec[], how: 'sdk' | 'mcp') {
  let server: McpServer;
  if (how === 'sdk') server = createSdkMcpServer({ name: 't', version: '1', tools: tools.map((t) => sdkTool(t.name, t.description, inputSchemaOf(t), t.handler)) }).instance as McpServer;
  else {
    server = new McpServer({ name: 't', version: '1' });
    for (const t of tools) server.registerTool(t.name, { description: t.description, inputSchema: inputSchemaOf(t) }, t.handler as never);
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'c', version: '1' });
  await client.connect(b);
  return client;
}

test('w7007: ops_worker refuses a parameter it does not know, by name, in the SDK server and /mcp; a call without one runs; other tools are as before', async () => {
  assert.ok(STRICT_TOOLS.has('ops_worker'));
  const seen: Record<string, unknown>[] = [];
  const handler = async (a: Record<string, unknown>) => (seen.push(a), { content: [{ type: 'text' as const, text: 'ran' }] });
  const shape = { action: z.enum(['status', 'machine_update']), machine: z.string().optional() };
  const tools: ToolSpec[] = [
    { name: 'ops_worker', description: '', schema: shape, handler },
    { name: 'list_work', description: '', schema: shape, handler },
  ];
  for (const how of ['sdk', 'mcp'] as const) {
    seen.length = 0;
    const client = await connect(tools, how);
    const bad = (await client.callTool({ name: 'ops_worker', arguments: { action: 'machine_update', machine: 'lothdesktop', machine_confg: 'enforce' } })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(bad.isError, true, `${how}: refused`);
    assert.match(bad.content[0].text, /machine_confg/, `${how}: the refusal names the parameter`);
    assert.equal(seen.length, 0, `${how}: the handler never ran`);
    const good = (await client.callTool({ name: 'ops_worker', arguments: { action: 'machine_update', machine: 'lothdesktop' } })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(good.content[0].text, 'ran', `${how}: a known call runs`);
    const other = (await client.callTool({ name: 'list_work', arguments: { action: 'status', extra: 1 } })) as { content: { text: string }[] };
    assert.equal(other.content[0].text, 'ran', `${how}: a tool that is not strict still strips an unknown key`);
    const listed = await client.listTools();
    assert.equal((listed.tools.find((t) => t.name === 'ops_worker')!.inputSchema as { additionalProperties?: unknown }).additionalProperties, false, `${how}: the listed schema says so too`);
    await client.close();
  }
});

test('w7007 review: the orchestrator\'s own ops_worker, as the portal registers it, refuses an unknown key by name and runs nothing', async () => {
  await withCoordinators(async (agents, kinds) => {
    const info = kinds.find(([k]) => k === 'owner (Lothsahn)')![1];
    let ran = 0;
    (agents.ops as unknown as { machineInstall: () => string }).machineInstall = () => (ran++, 'ok');
    const server = (agents as unknown as { orchestratorTools: (i: typeof info) => { instance: McpServer } }).orchestratorTools(info).instance;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'c', version: '1' });
    await client.connect(b);
    const bad = (await client.callTool({ name: 'ops_worker', arguments: { action: 'machine_update', machine: 'lothdesktop', work_ids: ['w7007'], machine_confg: 'enforce' } })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /machine_confg/);
    assert.equal(ran, 0, 'machineInstall never ran');
    const good = (await client.callTool({ name: 'ops_worker', arguments: { action: 'machine_update', machine: 'lothdesktop', work_ids: ['w7007'], machine_config: 'enforce' } })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(good.content[0].text, 'ok', JSON.stringify(good));
    assert.equal(ran, 1);
    const listed = await client.listTools();
    assert.equal((listed.tools.find((t) => t.name === 'ops_worker')!.inputSchema as { additionalProperties?: unknown }).additionalProperties, false);
    await client.close();
  });
});

test('w7007 review: machine_config enforce goes only over the daemon link, whose job puts daemon.json back; by ssh it is refused on every OS, and warn goes either way', () => {
  const store = new Store(tmpDir('ffsb-w7007-'));
  const asked: unknown[] = [];
  const mk = (link: boolean) =>
    new OpsWorker({
      sessions: new SessionManager({} as Config, store),
      store,
      options: () => ({}),
      tellOrchestrator: () => {},
      personTurn: () => false,
      file: path.join(tmpDir('ffsb-w7007-ops-'), 'ops-worker.json'),
      workProblem: () => undefined,
      machine: (id) => ({ win: { id, root: 'D:\\ffw', platform: 'win32', target: 'win' }, mac: { id, root: '/Users/p/ffw', platform: 'darwin', target: 'mac' }, lin: { id, root: '/home/p/ffw', platform: 'linux', target: 'lin' } })[id],
      ownRequestProblem: () => undefined,
      ...(link ? { linkUpdate: (_id: string, flags: unknown) => (asked.push(flags), new Promise<never>(() => {})) } : {}),
    });
  const ben = { id: 'be', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: { userId: 'ben', displayName: 'Ben' } } as SessionInfo;
  const ssh = mk(false);
  for (const m of ['win', 'mac', 'lin']) assert.throws(() => ssh.machineInstall(ben, { machine: m, workId: 'w7007', machineConfig: 'enforce' }), /machine_config enforce: only over .*daemon link.*nothing was run/, m);
  ssh.close();
  const viaLink = mk(true);
  for (const m of ['win', 'mac', 'lin']) {
    assert.match(viaLink.machineInstall(ben, { machine: m, workId: 'w7007', machineConfig: 'enforce' }), /over its daemon's own link.*machineConfig enforce/, m);
    assert.match(viaLink.machineInstall(ben, { machine: m, workId: 'w7007', machineConfig: 'warn' }), /machineConfig warn/, m);
  }
  assert.equal(asked.length, 6);
  viaLink.close();
});

test('w7076: machine_config_writers goes by the daemon link and by ssh as the installers take it; enforce only over the link, warn either way', () => {
  for (const v of ['warn', 'enforce'] as const) {
    assert.deepEqual(machineUpdateLinkFlags({ machineConfigWriters: v }), { machineConfigWriters: v });
    assert.equal((updateFlagsOf('src', { machineConfigWriters: v }) as Record<string, unknown>).machineConfigWriters, v);
    assert.deepEqual(machineUpdateSshFlags('win32', { machineConfigWriters: v }), [`-MachineConfigWriters ${v}`]);
    assert.deepEqual(machineUpdateSshFlags('linux', { machineConfigWriters: v }), [`--machine-config-writers ${v}`]);
  }
  // The ssh update's own machine_config warn is still added: the writers switch is not machine_config.
  assert.equal(sshMachineConfig('win32', '-MachineConfigWriters warn'), '-MachineConfigWriters warn -MachineConfig warn');
  assert.equal(sshMachineConfig('linux', '--machine-config-writers warn'), '--machine-config-writers warn --machine-config warn');
  assert.ok(/\[ValidateSet\('warn', 'enforce'\)\]\[string\]\$MachineConfigWriters,/.test(ps1));
  assert.ok(ps1.includes("if ($MachineConfigWriters) { $argv += @('--machine-config-writers', $MachineConfigWriters) }"));
  assert.ok(/--machine-config-writers\) case "\$\{2:-\}" in warn\|enforce\)/.test(sh));
  // w7745: machine_standard mirrors it, warn or heal, either route.
  for (const v of ['warn', 'heal'] as const) {
    assert.deepEqual(machineUpdateLinkFlags({ machineStandard: v }), { machineStandard: v });
    assert.equal((updateFlagsOf('src', { machineStandard: v }) as Record<string, unknown>).machineStandard, v);
    assert.deepEqual(machineUpdateSshFlags('win32', { machineStandard: v }), [`-MachineStandard ${v}`]);
    assert.deepEqual(machineUpdateSshFlags('linux', { machineStandard: v }), [`--machine-standard ${v}`]);
  }
  assert.ok(/\[ValidateSet\('warn', 'heal'\)\]\[string\]\$MachineStandard,/.test(ps1));
  assert.ok(ps1.includes("if ($MachineStandard) { $argv += @('--machine-standard', $MachineStandard) }"));
  assert.ok(/--machine-standard\) case "\$\{2:-\}" in warn\|heal\)/.test(sh));
  const store = new Store(tmpDir('ffsb-w7076-'));
  const asked: unknown[] = [];
  const mk = (link: boolean) =>
    new OpsWorker({
      sessions: new SessionManager({} as Config, store),
      store,
      options: () => ({}),
      tellOrchestrator: () => {},
      personTurn: () => false,
      file: path.join(tmpDir('ffsb-w7076-ops-'), 'ops-worker.json'),
      workProblem: () => undefined,
      machine: (id) => ({ win: { id, root: 'D:\\ffw', platform: 'win32', target: 'win' }, lin: { id, root: '/home/p/ffw', platform: 'linux', target: 'lin' } })[id],
      ownRequestProblem: () => undefined,
      ...(link ? { linkUpdate: (_id: string, flags: unknown) => (asked.push(flags), new Promise<never>(() => {})) } : {}),
    });
  const ben = { id: 'be', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: { userId: 'ben', displayName: 'Ben' } } as SessionInfo;
  const ssh = mk(false);
  for (const m of ['win', 'lin']) assert.throws(() => ssh.machineInstall(ben, { machine: m, workId: 'w7076', machineConfigWriters: 'enforce' }), /machine_config_writers enforce: only over .*daemon link.*nothing was run/, m);
  assert.throws(() => ssh.machineInstall(ben, { machine: 'lin', workId: 'w7076', machineConfigWriters: 'on' as 'warn' }), /machine_config_writers: warn or enforce/);
  assert.throws(() => ssh.machineInstall(ben, { machine: 'lin', workId: 'w7745', machineStandard: 'on' as 'warn' }), /machine_standard: warn or heal/);
  ssh.close();
  const viaLink = mk(true);
  for (const m of ['win', 'lin']) assert.match(viaLink.machineInstall(ben, { machine: m, workId: 'w7076', machineConfigWriters: 'warn' }), /machineConfigWriters warn/, m);
  assert.deepEqual(asked, [{ machineConfigWriters: 'warn' }, { machineConfigWriters: 'warn' }]);
  asked.length = 0;
  for (const m of ['win', 'lin']) assert.match(viaLink.machineInstall(ben, { machine: m, workId: 'w7745', machineStandard: 'warn' }), /machineStandard warn/, m);
  assert.deepEqual(asked, [{ machineStandard: 'warn' }, { machineStandard: 'warn' }]);
  viaLink.close();
});
