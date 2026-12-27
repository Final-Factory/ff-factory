/**
 * The FF Factory server as the E2E suite runs it: the real server/index.ts, against a throwaway
 * config and data folder, with a scripted fake in place of the Agent SDK (e2e/fakeAgent.ts). No
 * Unity, no Claude, no network. Playwright starts one per browser project (playwright.config.ts).
 *
 *   E2E_PORT=8791 node e2e/server.ts      (needs the web UI built: npm --prefix web run build)
 *
 * Seeded state (fixed, so screenshots are stable):
 *   machine "pc"       an in-process machine daemon (server/testMachine.ts): real git worktrees, a stand-in Unity editor,
 *                      the same fake agent; its clean-up never runs
 *   sandbox "pc/alpha"    ready, Unity stopped: tests start their own worker agents here
 *   sandbox "pc/gallery"  one idle worker with a seeded transcript, for visual snapshots; never changed
 *   review clip        <base>/review/w000-clips/clip.webm (config review.root, outside the sandboxes as on the portal), a short clip (e2e/video.spec.ts;
 *                      the portal holds no sandboxes of its own, w510, and videos from a machine are not shown yet)
 *   login              tester / e2e-password-123 (the owner)
 *   second login       teammate / e2e-teammate-456, "Team Mate", a member (e2e/identity.spec.ts), with an /mcp API
 *                      key bound to it in <data folder>/../teammate-key.txt
 *   third login        compactor / e2e-password-789, "Compact Tester", a member whose own orchestrator only
 *                      e2e/compact.spec.ts writes to: a person's message cancels its orchestrator's wake_me, so the
 *                      test that checks /compact keeps one cannot share the owner's with the other tests
 *   fourth login       asker / e2e-password-246, "Ask Tester", a member whose own orchestrator only e2e/ask.spec.ts's
 *                      answer-then-card test writes to (w1632): where the chat's view ends depends on its last message,
 *                      which another test's message would move
 *   fifth login        scroller / e2e-password-135, "Scroll Tester", a member whose own orchestrator only
 *                      e2e/scrollKeep.spec.ts's orchestrator test writes to: it checks that the chat's last message is in
 *                      view, and another test's message (a question card) landing after it moved the view (w1745)
 *   sixth login        replier / e2e-password-579, "Reply Tester", a member whose own orchestrator only e2e/replies.spec.ts
 *                      writes to: its taps land on a message's buttons, and the owner's chat, scrolling as other files'
 *                      messages come, moved them under the tap (w1758: the take-back missed, 11 CI runs)
 *   seventh login      reloader / e2e-password-680, "Reload Tester", a member whose own orchestrator only two tests of
 *                      e2e/freshness.spec.ts write to: a question answered with a tap after the reload, and a chat scrolled
 *                      up that must be at the same message after it (w1758: other files' messages and pictures moved both)
 *   eighth login       attacher / e2e-password-814, "Attach Tester", a member whose own orchestrator only
 *                      e2e/waitingAttach.spec.ts asks: other files' cards on the owner's Waiting on input tab come and go above
 *                      its card, moved the paperclip under a click, and no file chooser opened (w3945)
 *   ninth login        juggler / e2e-password-357, "Many Projects", a member of Final Factory and Wingman whose own
 *                      orchestrator only e2e/master.spec.ts writes to: the All projects view (w8925) sends to it there. No
 *                      token of its own: its work runs on attacher's pool, so the accounts list stays at eight
 *   tenth login        probe-0e2e0e2e / e2e-password-929, a probe login (w8927, server/probeChat.ts) of Final Factory and
 *                      Wingman: its own orchestrator never runs and answers with the probe's line and card; only
 *                      e2e/masterProbe.spec.ts signs in as it. No token of its own, and it needs none
 *   eleventh login     probe-0e2e0e2f / e2e-password-931, an owner probe (w8939, fffctl user probe --owner): the owner of
 *                      Final Factory and a member of Wingman, so the master view offers it the portal; only
 *                      e2e/pickerProbe.spec.ts signs in as it. Its router asks no model, and it runs no orchestrator
 *   dispatcher turns   POST <port + 200> (e2e/fixtures.ts, sendToChat): the only way a test makes the dispatcher take a turn
 *   Max                a mock Discord on <port + 100> (e2e/mockDiscord.ts) with a bot token in a scratch ffbox config, and
 *                      five seeded events from the gallery worker (e2e/max.spec.ts)
 *   provider "ffbox"   only with E2E_PROVIDER=1 (the provider projects, e2e/provider.spec.ts): switched on, with
 *                      E2E_PROVIDER_TOKEN as its connector token. Off everywhere else, so no other page changes.
 *   intake             only with E2E_INTAKE=1 (the intake projects, e2e/intake.spec.ts): the Discord intake on, reading the
 *                      mock Discord, with Discord id INTAKE_TRUSTED trusted as tester; its cursors start at the server's
 *                      start, so only what a test posts is new; "Check Discord now" polls at most every second
 *                      (30 s in production), so a test's second check need not wait. Off everywhere else.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionInfo, TranscriptEvent } from '../shared/types.ts';
import { RED_PNG, fakeQuery } from './fakeAgent.ts';
import { E2E_PROVIDER_TOKEN } from './mockConnector.ts';
import { FFBOX_HASH_FILE } from '../server/configMigration.ts';
import { fakeToken } from '../server/testVault.ts';
import { CH, SEEDED_CURSORS, snowflake, startMockDiscord, writeFfboxConfig, writeMaxEvents } from './mockDiscord.ts';

export const USER = 'tester';
export const PASSWORD = 'e2e-password-123';
export const MATE = 'teammate';
export const MATE_PASSWORD = 'e2e-teammate-456';
export const COMPACTOR = 'compactor';
export const COMPACTOR_PASSWORD = 'e2e-password-789';
export const ASKER = 'asker';
export const ASKER_PASSWORD = 'e2e-password-246';
export const SCROLLER = 'scroller';
export const SCROLLER_PASSWORD = 'e2e-password-135';
export const REPLIER = 'replier';
export const REPLIER_PASSWORD = 'e2e-password-579';
export const RELOADER = 'reloader';
/** w8913: a login of another project only (Wingman), with no Final Factory grant (e2e/projects.spec.ts). */
export const OUTSIDER = 'outsider';
export const OUTSIDER_PASSWORD = 'e2e-password-864';
/** w8944: an owner of Wingman only, without the portal grant until the admin gives it (e2e/masterSettings.spec.ts). */
export const KEEPER = 'keeper';
export const KEEPER_PASSWORD = 'e2e-password-8944';
/**
 * w8913 (S2b): the portal's admin, who holds every project (the tab bar, e2e/projects.spec.ts). No vault token, so the
 * accounts list the meters and provider screenshots count on stays as it was; nothing else signs in as it.
 */
export const ADMIN = 'boss';
export const ADMIN_PASSWORD = 'e2e-password-975';
export const RELOADER_PASSWORD = 'e2e-password-680';
/** w8925: a login of two projects on attacher's pool, for the All projects view (e2e/master.spec.ts). */
export const JUGGLER = 'juggler';
export const JUGGLER_PASSWORD = 'e2e-password-357';
export const PROBE_LOGIN = 'probe-0e2e0e2e';
export const PROBE_PASSWORD = 'e2e-password-929';
export const OWNER_PROBE = 'probe-0e2e0e2f';
export const OWNER_PROBE_PASSWORD = 'e2e-password-931';
export const ATTACHER = 'attacher';
export const ATTACHER_PASSWORD = 'e2e-password-814';
const withProvider = process.env.E2E_PROVIDER === '1';
const withIntake = process.env.E2E_INTAKE === '1';
/** The Discord user id the intake projects trust, mapped to tester (e2e/intake.spec.ts). */
export const INTAKE_TRUSTED = '444444444444444444';

const ROOT = path.resolve(import.meta.dirname, '..');
const port = Number(process.env.E2E_PORT ?? 8791);
const base = path.join(os.tmpdir(), `ffsb-e2e-${port}`);

if (!fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'))) {
  console.error('e2e: the web UI is not built. Run: npm --prefix web run build');
  process.exit(1);
}

fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
const dataDir = path.join(base, 'data');
const sandboxRoot = path.join(base, 'sandboxes');
// The review folder outside every folder an orchestrator oversees, as on the portal (/srv/fff/review, w1419): a still in a
// message is then served by /api/image from the review root, not from a copy kept with the transcript.
const reviewRoot = path.join(base, 'review');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(sandboxRoot, { recursive: true });
fs.writeFileSync(path.join(base, 'vault.key'), randomBytes(32).toString('base64'), { mode: 0o600 });
// The secrets folder (w1078): FFBox's connector hash lives here, not in config.json, and the portal reads this one.
const secretsDir = path.join(base, 'secrets');
fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
process.env.FFSB_SECRETS_DIR = secretsDir;
const providerHashFile = path.join(secretsDir, FFBOX_HASH_FILE);
if (withProvider) fs.writeFileSync(providerHashFile, createHash('sha256').update(E2E_PROVIDER_TOKEN).digest('hex') + '\n', { mode: 0o600 });

// A tiny git repo stands in for the game repo: the base clone and each sandbox folder.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
function repo(dir: string, branch: string) {
  fs.mkdirSync(path.join(dir, 'Screenshots'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Mock game repo\n');
  git(dir, 'init', '-q', '-b', branch);
  git(dir, '-c', 'user.name=E2E', '-c', 'user.email=e2e@users.noreply.github.com', 'add', '-A');
  git(dir, '-c', 'user.name=E2E', '-c', 'user.email=e2e@users.noreply.github.com', 'commit', '-q', '-m', 'Initial commit');
}
repo(path.join(base, 'base'), 'develop');
// A short clip in the review folder (review.root, outside the sandboxes), where workers publish theirs (e2e/video.spec.ts).
const clips = path.join(reviewRoot, 'w000-clips');
fs.mkdirSync(clips, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'e2e', 'fixtures', 'clip.webm'), path.join(clips, 'clip.webm'));
// The same bytes named .mp4: Playwright's Chromium has no H.264, so this one only proves the page asks for it as a video.
fs.copyFileSync(path.join(ROOT, 'e2e', 'fixtures', 'clip.webm'), path.join(clips, 'clip.mp4'));
// A 1920x1080 clip, the size of a game recording (e2e/sideways.spec.ts, w1781: its player must stay inside a phone's column), as .webm and as .mp4 bytes.
fs.copyFileSync(path.join(ROOT, 'e2e', 'fixtures', 'clip-1080.webm'), path.join(clips, 'clip-1080.webm'));
fs.copyFileSync(path.join(ROOT, 'e2e', 'fixtures', 'clip-1080.webm'), path.join(clips, 'clip-1080.mp4'));
// A still, as a worker's publish_review leaves one (e2e/images.spec.ts, w1419).
fs.writeFileSync(path.join(clips, 'option-a-1280.png'), Buffer.from(RED_PNG, 'base64'));
// Six stills in a topic of their own, as a worker's mocks are published (e2e/images.spec.ts, w1419: a long message).
const options = path.join(reviewRoot, 'w000-options');
fs.mkdirSync(options, { recursive: true });
for (const n of ['1-option-A-left-of-item-rows-1920', '2-option-A-left-of-item-rows-1280', '3-option-B-above-hint-1920', '4-option-B-above-hint-1280', '5-tried-left-of-abilities-1920', '6-tried-left-of-abilities-1280'])
  fs.writeFileSync(path.join(options, `${n}.png`), Buffer.from(RED_PNG, 'base64'));
// A clip whose web preview is already made (server/videoPreview.ts, w1248): 100 bytes of original, the fixture as its preview.
fs.writeFileSync(path.join(clips, 'previewed.mp4'), Buffer.alloc(100, 1));
fs.mkdirSync(path.join(clips, '.preview'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'e2e', 'fixtures', 'clip.webm'), path.join(clips, '.preview', 'previewed.mp4.mp4'));

// Max (docs/max.md): the token in a scratch ffbox config, a mock Discord, and what agents' ffdiscord calls wrote.
const discordPort = port + 100;
await startMockDiscord(discordPort);
writeFfboxConfig(path.join(base, 'ffbox'));
writeMaxEvents(path.join(base, 'max-events.jsonl'), 'gallery1');
fs.writeFileSync(path.join(dataDir, 'max.json'), JSON.stringify({ events: [], cursors: SEEDED_CURSORS, channels: {} }));
// The intake's first look is done: only threads and messages posted from now on are new.
if (withIntake) {
  const start = snowflake(new Date(Date.now() - 1000).toISOString());
  fs.writeFileSync(path.join(dataDir, 'intake.json'), JSON.stringify({ cursors: { [`bug:${CH.betaBugs}`]: start, [`bug:${CH.bugs}`]: start, [`req:${CH.devChat}`]: start }, recent: [], versions: {} }));
}

const configFile = path.join(base, 'config.json');
fs.writeFileSync(
  configFile,
  JSON.stringify(
    {
      port,
      host: '127.0.0.1',
      trustProxy: false,
      ownerName: 'Tester',
      // w11569: a card reaches its person at once here; the review before that has its own tests (server/cardReview.test.ts).
      cardReview: 'log',
      // The ledger cleanup links no repo's PRs here (it would ask GitHub); its quiet-request rule still runs.
      ledger: { cleanup: { repos: [] } },
      dataDir,
      sandboxRoot,
      review: { root: reviewRoot },
      // w17: E2E_PRIVACY=1 turns the worker privacy guard on (server/privacyGuard.ts); off here as for Final Factory otherwise.
      ...(process.env.E2E_PRIVACY === '1' ? { privacyGuards: true } : {}),
      // The token vault (docs/vault.md, e2e/vault.spec.ts): its key outside data/, readable by its owner only.
      // Work nobody asked for by name (intake, FFBox, the nightly run) runs on the tester's tokens: the vault holds nobody else's here.
      vault: { keyFile: path.join(base, 'vault.key'), unattributed: { intake: USER, ffbox: USER, nightly: USER } },
      repo: { url: path.join(base, 'base'), basePath: path.join(base, 'base') },
      defaultBase: 'develop',
      models: ['opus', 'sonnet'],
      defaultModel: 'opus',
      // Worker updates reach people's own orchestrators (docs/orchestrators.md; e2e/orchestrators.spec.ts).
      // Automatic compaction (w535) only when a test asks for it ("#ctx 950000"): the fake's context grows 5k a message.
      // It checks 200 ms after a turn's end, not 2 s: another test's turn ending meanwhile puts the check off again.
      orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, compactAtTokens: 900_000, compactAtTurnUsd: 0, compactSettleMs: 200, autoDispatch: 'shadow' },
      worker: { permissionMode: 'bypassPermissions', effort: 'low' },
      voice: { enabled: false, autoInstall: false, tts: false },
      // The live view (w1398, e2e/live.spec.ts): on here, with a stand-in game in the machine "pc" (server/testLiveGame.ts).
      live: { enabled: true },
      // The machine "pc" never watches this host from outside (it would ping it and alert a phone).
      outsideWatch: { enabled: false },
      // The disk-space guard's thresholds (80 GB warn, 40 critical) are for a developer's drive, and a runner with less free
      // than that shows a "disk space is low" bar on every page: 56 GB in an FFBox runner container (w911), which made
      // the page 70 px shorter in every screenshot and left a second bar after the first was dismissed. The tests are not
      // about the disk, so the thresholds are low enough that no runner trips them.
      hostGuard: { warnFreeGB: 5, criticalFreeGB: 2 },
      // A 20 MB cap: e2e/attachments.spec.ts sends a 9 MB file (two chunks) and is refused a 21 MB one.
      attachments: { maxMB: 20 },
      max: { eventsFile: path.join(base, 'max-events.jsonl'), ffboxConfigDir: path.join(base, 'ffbox'), discordApi: `http://127.0.0.1:${discordPort}/api/v10`, inbound: { pollMinutes: 60 } },
      ...(withIntake ? { intake: { discord: { enabled: true, bugChannels: ['beta_bugs', 'bug_reports'], trusted: { [INTAKE_TRUSTED]: 'tester' }, pollMinutes: 120, checkNowSeconds: 1 }, reviewers: ['tester'] } } : {}),
      // The provider projects also take FFBox's ledger check and its fix branches (docs/intake.md; e2e/provider.spec.ts).
      ...(withProvider
        ? {
            providers: { ffbox: { enabled: true, tokenSha256File: providerHashFile } },
            intake: { ffbox: { enabled: true, boardCheck: true, escalations: true, repo: 'Final-Factory/FinalFactory' } },
          }
        : {}),
    },
    null,
    2,
  ),
);

const T0 = '2026-09-24T09:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const gallery: SessionInfo = {
  id: 'gallery1',
  kind: 'worker',
  machineId: 'pc',
  machineSandbox: 'gallery',
  title: 'Seeded worker',
  status: 'idle',
  model: 'opus',
  // The model its last reply came from (w1358): what the header shows.
  activeModel: 'claude-opus-5-5',
  permissionMode: 'bypassPermissions',
  sdkSessionId: 'fake-gallery',
  createdAt: T0,
  lastActivityAt: at(4),
  turns: 1,
  costUsd: 0.42,
  pendingPermissions: [],
  lastResult: 'The belt splitter now balances all three outputs.',
};
process.env.FFSB_CONFIG = configFile;
// The machine "pc" and its sandboxes alpha and gallery, made before the portal boots so its record (with gallery1) is
// there when the portal restores its sessions; its daemon connects once the portal listens.
const { createTestMachine } = await import('../server/testMachine.ts');
const { fakeLiveGame } = await import('../server/testLiveGame.ts');
const liveGame = fakeLiveGame();
const pc = await createTestMachine({ id: 'pc', portalUrl: `http://127.0.0.1:${port}`, parent: base, prefix: 'machine-', maxSandboxes: 4, maxAgentsPerSandbox: 50, sandboxes: ['alpha', 'gallery'], liveDeps: () => liveGame.deps });
for (const id of ['alpha', 'gallery']) fs.mkdirSync(path.join(pc.path(id), 'Screenshots'), { recursive: true });
// A screenshot in a sandbox that the orchestrator mentions by path (e2e/images.spec.ts).
fs.writeFileSync(path.join(pc.path('gallery'), 'Screenshots', 'orch-proof.png'), Buffer.from(RED_PNG, 'base64'));
fs.writeFileSync(
  path.join(dataDir, 'state.json'),
  JSON.stringify({
    sandboxes: [],
    machines: [pc.record({ gallery: ['gallery1'] })],
    sessions: [gallery],
    settings: { heartbeatMinutes: null },
  }),
);
/** A transcript event before its seq is assigned (Omit over each member of the union). */
type Unnumbered = TranscriptEvent extends infer E ? (E extends TranscriptEvent ? Omit<E, 'seq'> : never) : never;
const events: Unnumbered[] = [
  { t: at(0), kind: 'user', from: 'human', text: 'Make the belt splitter balance its three outputs (zebrafish).' },
  { t: at(1), kind: 'assistant', text: 'I will look at **SplitterSystem** first, then write a test.\n\n- read the system\n- add a failing test\n- fix it' },
  { t: at(2), kind: 'tool_use', toolUseId: 'tu1', name: 'Bash', input: { command: 'git status --short', description: 'Show changed files' } },
  { t: at(2), kind: 'tool_result', toolUseId: 'tu1', isError: false, text: ' M Assets/Scripts/SplitterSystem.cs' },
  { t: at(3), kind: 'assistant', text: 'The belt splitter now balances all three outputs.' },
  { t: at(4), kind: 'result', ok: true, text: 'The belt splitter now balances all three outputs.', costUsd: 0.42, turns: 3, durationMs: 95_000 },
];
fs.mkdirSync(path.join(dataDir, 'transcripts'), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'transcripts', 'gallery1.jsonl'), events.map((e, i) => JSON.stringify({ seq: i + 1, ...e })).join('\n') + '\n');

// Two reports (w2541, e2e/reports.spec.ts): a profile with a kept still and a revision, and a design, asked by two people.
{
  const { ReportStore } = await import('../server/reports.ts');
  const media = path.join(base, 'review-media');
  fs.mkdirSync(media, { recursive: true });
  // The same three systems as the report's table, named, in a sans font like the page around it.
  const bars = (
    [
      ['BeltRenderSystem', 62],
      ['InserterSystem', 41],
      ['PowerGridSystem', 18],
    ] as const
  )
    .map(([name, v], i) => `<text x="10" y="${36 + i * 38}" font-size="13" fill="#ccc">${name}</text><rect x="140" y="${20 + i * 38}" width="${v * 3.5}" height="22" rx="3" fill="#4f8ef7"/><text x="${148 + v * 3.5}" y="${36 + i * 38}" font-size="13" fill="#ccc">${v} ms</text>`)
    .join('');
  fs.writeFileSync(path.join(media, 'frame-time.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="140" font-family="system-ui, -apple-system, Segoe UI, sans-serif"><rect width="420" height="140" fill="#1c1f26"/>${bars}</svg>`);
  let clock = Date.parse(T0);
  const reports = new ReportStore(dataDir, () => [media], () => new Date((clock += 3_600_000)));
  const tester = { userId: 'tester', displayName: 'Tester' };
  const mate = { userId: MATE, displayName: 'Team Mate' };
  const body = (n: number) =>
    `## Where the frame goes\n\nA 1000-belt save on BEAST, 60 s after load (measured):\n\n| System | ms per frame |\n|---|---|\n| BeltRenderSystem | ${n} |\n| InserterSystem | 41 |\n| PowerGridSystem | 18 |\n\n![Frame time by system (measured)](<${path.join(media, 'frame-time.svg')}>)\n\n**Next**: batch the belt meshes (a guess: about half of BeltRenderSystem).`;
  const first = reports.file({ title: 'Belt render profile on a 1000-belt save', kind: 'profile', body: body(71) }, { id: 'w9001', title: 'Profile the belt renderer', requesters: [tester] }, 'gallery1');
  reports.file({ id: first.report.id, title: 'Belt render profile on a 1000-belt save', kind: 'profile', body: body(62), note: 'measured again after the editor restart' }, { id: 'w9001', title: 'Profile the belt renderer', requesters: [tester] }, 'gallery1');
  reports.file(
    { title: 'Splitter priority: three designs', kind: 'design', body: '## The choice\n\n1. **Left first**, as Factorio does.\n2. **Round robin** per item (recommended).\n3. A filter per output.\n\nRound robin keeps the three outputs within one item of each other (measured in the test save).' },
    { id: 'w9002', title: 'Design splitter priority', requesters: [mate] },
    undefined,
  );
}

// No stored claude.ai login here, so the plan meter reports "unavailable" instead of starting a CLI;
// and no agents' token from the environment this runs in, which the meter would poll for real.
process.env.CLAUDE_CONFIG_DIR = path.join(base, 'claude');
// No GitHub login (w904): the portal probes its own gh login at start, and a developer's would show a token banner here.
process.env.GH_CONFIG_DIR = path.join(base, 'gh');
delete process.env.GH_TOKEN;
// Not "elevated" even when the runner is root, as an FFBox runner container is (a root server shows an admin-rights bar on every page).
process.env.FFSB_TEST_ELEVATED = '0';
// No video previews here (server/videoPreview.ts, w1248): whether the runner has ffmpeg or not, a clip plays its original.
process.env.FF_FFMPEG = path.join(base, 'no-ffmpeg-here');
delete process.env.GITHUB_TOKEN;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
// Nor a real Discord token: Max reads only the scratch ffbox config above.
for (const k of ['DISCORD_TOKEN', 'FFDISCORD_APP_TOKEN', 'FFDISCORD_SERVER_ID', 'FFBOX_SECRETS', 'FFBOX_CONFIG_DIR']) delete process.env[k];
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

// Every Claude process runs on a vault token (w1078): one fake Claude token for each login, so the orchestrators, the
// dispatcher and the machine's workers start. The portal's vault reads this file and key at its start.
const { Vault, VAULT_FILE } = await import('../server/vault.ts');
const vault = new Vault({ file: path.join(dataDir, VAULT_FILE), key: () => ({ file: path.join(base, 'vault.key') }) });
for (const login of [USER, MATE, COMPACTOR, ASKER, SCROLLER, REPLIER, RELOADER, ATTACHER]) vault.add({ name: `vault-${login}-1`, kind: 'claude', value: fakeToken(login), owner: login, share: 'owner' });

const { Auth } = await import('../server/auth.ts');
const auth = new Auth(dataDir, { trustProxy: false });
await auth.setUser(USER, PASSWORD);
await auth.setUser(MATE, MATE_PASSWORD, { displayName: 'Team Mate', role: 'member' });
await auth.setUser(COMPACTOR, COMPACTOR_PASSWORD, { displayName: 'Compact Tester', role: 'member' });
await auth.setUser(ASKER, ASKER_PASSWORD, { displayName: 'Ask Tester', role: 'member' });
await auth.setUser(SCROLLER, SCROLLER_PASSWORD, { displayName: 'Scroll Tester', role: 'member' });
await auth.setUser(REPLIER, REPLIER_PASSWORD, { displayName: 'Reply Tester', role: 'member' });
await auth.setUser(RELOADER, RELOADER_PASSWORD, { displayName: 'Reload Tester', role: 'member' });
await auth.setUser(ATTACHER, ATTACHER_PASSWORD, { displayName: 'Attach Tester', role: 'member' });
// w8913: a second project in the registry, and a login that holds it alone (data/people.json).
fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify({ projects: [{ id: 'wingman', name: 'Wingman' }] }));
await auth.setUser(OUTSIDER, OUTSIDER_PASSWORD, { displayName: 'Out Sider' }, { projects: { wingman: 'member' } });
await auth.setUser(JUGGLER, JUGGLER_PASSWORD, { displayName: 'Many Projects', role: 'member' }, { projects: { 'final-factory': 'member', wingman: 'member' } });
await auth.setUser(PROBE_LOGIN, PROBE_PASSWORD, { displayName: 'w8927 probe', role: 'member', probe: true }, { projects: { 'final-factory': 'member', wingman: 'member' } });
await auth.setUser(OWNER_PROBE, OWNER_PROBE_PASSWORD, { displayName: 'w8939 owner probe', probe: true }, { portal: true, projects: { 'final-factory': 'owner', wingman: 'member' } });
await auth.setUser(KEEPER, KEEPER_PASSWORD, { displayName: 'Wingman Keeper' }, { projects: { wingman: 'owner' } });
await auth.setUser(ADMIN, ADMIN_PASSWORD, { displayName: 'Project Admin' }, { admin: true });
fs.writeFileSync(path.join(base, 'teammate-key.txt'), auth.createApiKey('teammate-laptop', MATE));
// FFBox's key for Max's escalations (docs/intake.md), scoped to POST /api/intake/ffbox (e2e/provider.spec.ts).
if (withProvider) fs.writeFileSync(path.join(base, 'ffbox-key.txt'), auth.createApiKey('ffbox', undefined, 'ffbox'));

const { setQueryForTesting } = await import('../server/sessions.ts');
setQueryForTesting(fakeQuery() as never);

const { internals } = await import('../server/index.ts');
// The card critic (w9238) starts a real Claude process per ask_person, which no runner has a login for: when it hung until its 15 s
// abort, the ask outlasted the wait of e2e/fixtures.ts useTool (w11613, run 52002823693). Every card passes it here.
const { CardCritic } = await import('../server/cardCritic.ts');
internals.agents.orchestrators.cardCritic = new CardCritic(async () => '{"ok":true}');
await pc.connect(internals.machines);
// w8925: juggler's work runs on attacher's pool, so the vault keeps one token per earlier login (e2e/meters.spec.ts counts them).
internals.agents.setPool(JUGGLER, ATTACHER, { by: JUGGLER, name: JUGGLER, via: 'page' });
// A kept-alive connection is not closed under a request (w1758): Playwright's page.request and route.fetch keep their idle
// sockets with no time limit (an http.Agent with keepAlive and no timeout, playwright-core), and this server closed an idle
// one after Node's default 5 s, so a request sent on a socket just as it closed died with "read ECONNRESET" or "socket hang
// up" (5 CI failures 2026-10-20..22, freshness and scrollKeep specs). The portal itself keeps them 120 s now (w7098, the
// same race behind Tailscale serve: server/httpKeepAlive.ts), so this harness sets nothing of its own.

// The dispatcher takes no person's message any more (docs/orchestrators.md), so a test that needs its fake model to take
// a turn (call one of its tools) has this stand-in on <port + 200> (which also patches a request for e2e/ledger.spec.ts): it sends the owner's words straight to the
// session, as the owner's message used to arrive. Only this test harness has it.
const { default: http } = await import('node:http');
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        // /patch-work {id, patch}: fields set on a request, to age it or give it PRs (e2e/ledger.spec.ts).
        if (req.url === '/patch-work') {
          const { id, patch } = JSON.parse(body) as { id: string; patch: Record<string, unknown> };
          const w = internals.store.work.get(id);
          if (!w) throw new Error(`no request ${id}`);
          internals.store.putWork({ ...w, ...patch });
          res.writeHead(200).end('{}');
          return;
        }
        // /wake {id, minutes}: a real wake_me for an agent (e2e/agentState.spec.ts, w475).
        if (req.url === '/wake') {
          const { id, minutes } = JSON.parse(body) as { id: string; minutes: number };
          (internals.agents as unknown as { waker: { schedule: (id: string, m: number, n: string) => string } }).waker.schedule(id, minutes, 'e2e check-in');
          res.writeHead(200).end('{}');
          return;
        }
        // /patch-session {id, patch}: fields set on a session, e.g. backgroundTasks (e2e/agentState.spec.ts, w475).
        if (req.url === '/patch-session') {
          const { id, patch } = JSON.parse(body) as { id: string; patch: Record<string, unknown> };
          const info = internals.sessions.get(id).info;
          Object.assign(info, patch);
          internals.store.putSession(info);
          res.writeHead(200).end('{}');
          return;
        }
        const { text } = JSON.parse(body) as { text: string };
        internals.sessions.send(internals.agents.dispatcherId!, text, 'human', undefined, { requestedBy: { userId: USER, displayName: 'Tester' } });
        res.writeHead(200).end('{}');
      } catch (e) {
        res.writeHead(400).end(String((e as Error).message));
      }
    });
  })
  .listen(port + 200, '127.0.0.1');
console.log(`e2e: FF Factory test server ready on http://127.0.0.1:${port} (data in ${base})`);
