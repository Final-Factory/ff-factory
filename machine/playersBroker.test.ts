import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { RpcRefused, type Caller } from "./daemonRpc.ts";
import { brokerLauncher, brokerPlayerEnv } from "./playersLaunch.ts";
import {
  AUTOMATION_CONFIG,
  MAX_SHARED_PLAYERS,
  buildKey,
  bundleExe,
  logDirOf,
  playersBroker,
  playersRpcHandlers,
  processStartTimes,
  START_TIMES_TIMEOUT_MS,
  splitPlayer,
  type BrokerLaunch,
  type PlayersBrokerDeps,
  type PlayersMarker,
} from "./playersBroker.ts";
import { playerWritable, type PlayerFence } from "./playerFence.ts";
import { FENCED_LAUNCH_SCRIPT } from "./unity.ts";
import { fencedPs } from "../server/testProcs.ts";

/**
 * w5615: the players broker (machine/playersBroker.ts) and how the daemon starts a broker player (machine/playersLaunch.ts).
 * A temp worker root with one sandbox folder; copyTree is fs.cpSync, the launch a fake that records what it was asked.
 */

const ME: Caller = { session: "s1", sandbox: "slot3" };

function tmp(t: TestContext): string {
  const d = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "players-broker-"),
  );
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** A Mac build: `<dir>/Game.app/Contents/MacOS/Game` and an Info.plist. Returns the .app. */
function macBuild(dir: string, tag = "one"): string {
  const app = path.join(dir, "Game.app");
  put(path.join(app, "Contents", "MacOS", "Game"), `#!/bin/sh\n# ${tag}\n`);
  put(path.join(app, "Contents", "Info.plist"), "<plist/>");
  return app;
}
/** A Windows build: `<dir>/Game.exe` and `Game_Data/`. Returns the exe. */
function winBuild(dir: string, tag = "one"): string {
  put(path.join(dir, "Game.exe"), `MZ ${tag}`);
  put(path.join(dir, "Game_Data", "data.assets"), tag);
  return path.join(dir, "Game.exe");
}

function broker(
  t: TestContext,
  o: {
    launch?: (
      l: BrokerLaunch,
    ) => Promise<{ pid: number } | { refused: string }>;
    copy?: (s: string, d: string) => Promise<void>;
    platform?: NodeJS.Platform;
    /** w5615: more of the deps (the shared lock's stageDir and lockIn). */
    deps?: Partial<PlayersBrokerDeps>;
  } = {},
) {
  const root = tmp(t);
  const sandbox = path.join(root, "sandboxes", "slot3");
  fs.mkdirSync(sandbox, { recursive: true });
  const light = path.join(root, "sandboxes", "agent-work", "agent3");
  fs.mkdirSync(light, { recursive: true });
  const copies: [string, string][] = [];
  const launches: BrokerLaunch[] = [];
  const log: string[] = [];
  const state = { alive: true };
  let clock = 1_700_000_000_000;
  const h = playersRpcHandlers({
    root,
    host: "hostA",
    sandboxPath: (id) => (id === "slot3" ? sandbox : id === "agent3" ? light : undefined),
    ...(o.platform ? { platform: o.platform } : {}),
    copy:
      o.copy ??
      (async (s, d) => {
        copies.push([s, d]);
        fs.cpSync(s, d, { recursive: true });
      }),
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    playerCache: path.join(root, "player-cache"),
    launch:
      o.launch ??
      (async (l) => {
        launches.push(l);
        return { pid: process.pid };
      }),
    alive: () => state.alive,
    log: (l) => log.push(l),
    now: () => (clock += 1000),
    ...o.deps,
  });
  const slot = (peer = 0) => path.join(root, "players", `slot3-${peer}`);
  return { root, sandbox, light, h, copies, launches, log, state, slot };
}

/** What the handler throws, sync or async; undefined when it answers. */
async function refusal(f: () => unknown): Promise<RpcRefused | undefined> {
  try {
    await f();
  } catch (e) {
    assert.ok(e instanceof RpcRefused, `a refusal, not ${(e as Error).stack}`);
    return e;
  }
  return undefined;
}
async function refused(f: () => unknown, status: number, message: RegExp) {
  const e = await refusal(f);
  assert.ok(e, "refused");
  assert.equal(e.status, status, e.message);
  assert.match(e.message, message);
}
const marker = (slot: string) =>
  JSON.parse(
    fs.readFileSync(path.join(slot, "slot.json"), "utf8"),
  ) as PlayersMarker;

// ---------------------------------------------------------------- install

test("install copies a Mac build into the caller's own slot and writes slot.json as the broker's, ready", async (t) => {
  const b = broker(t);
  const app = macBuild(path.join(b.sandbox, "Build"));
  const r = (await b.h["players/install"](ME, {
    player: app,
    sha: "abc123",
  })) as Record<string, unknown>;
  assert.equal(r.slot, "slot3-0");
  assert.equal(r.slotDir, b.slot());
  assert.equal(r.filled, true);
  assert.equal(r.player, path.join(b.slot(), "player", "Game.app"));
  assert.equal(r.build, buildKey(app));
  assert.deepEqual(b.copies, [
    [app, path.join(b.slot(), "player", "Game.app")],
  ]);
  assert.ok(
    fs.existsSync(
      path.join(b.slot(), "player", "Game.app", "Contents", "MacOS", "Game"),
    ),
  );
  const m = marker(b.slot());
  assert.equal(m.broker, true);
  assert.equal(m.state, "ready");
  assert.equal(m.sha, "abc123");
  assert.equal(m.entry, "Game.app");
  assert.equal(m.lands, "Game.app");
  assert.equal(m.source, app);
  assert.equal(m.fingerprint, r.build);
  assert.ok(fs.statSync(path.join(b.slot(), "leases")).isDirectory());
  assert.match(
    b.log.join("\n"),
    /players broker: s1 installed .*into slot3-0 .*\(w5615\)/,
  );
});

test("install copies a Windows build's folder, the runtime files left behind, and peer 1 has its own slot", async (t) => {
  const b = broker(t);
  const exe = winBuild(path.join(b.sandbox, "win"));
  put(path.join(b.sandbox, "win", AUTOMATION_CONFIG), '{"stale":1}');
  put(path.join(b.sandbox, "win", ".ff-local-automation-status.json"), "{}");
  const r = (await b.h["players/install"](ME, {
    player: exe,
    peer: 1,
  })) as Record<string, unknown>;
  assert.equal(r.slot, "slot3-1");
  assert.equal(r.player, path.join(b.slot(1), "player", "Game.exe"));
  assert.ok(
    fs.existsSync(path.join(b.slot(1), "player", "Game_Data", "data.assets")),
  );
  assert.ok(
    !fs.existsSync(path.join(b.slot(1), "player", AUTOMATION_CONFIG)),
    "the runtime files do not travel",
  );
  assert.ok(
    !fs.existsSync(
      path.join(b.slot(1), "player", ".ff-local-automation-status.json"),
    ),
  );
  assert.equal(marker(b.slot(1)).lands, "");
  assert.equal(marker(b.slot(1)).entry, "Game.exe");
  assert.equal(
    fs.existsSync(b.slot(0)),
    false,
    "the other peer's slot is not made",
  );
  // the runtime files are not the build: changing them is the same build
  assert.equal(
    buildKey(path.join(b.sandbox, "win")),
    (r as { build: string }).build,
  );
});

test('shared lock "on": install copies into the caller\'s own stage, moves it into the slot and locks it there; a refused lock leaves nothing', async (t) => {
  const locked: string[] = [];
  let lockOk = true;
  const stage = (sb: string) => path.join(b.root, "cache", "slots", sb);
  const b = broker(t, {
    deps: {
      stageDir: (sb) => stage(sb),
      lockIn: async (dst) => {
        locked.push(dst);
        if (!lockOk) fs.rmSync(dst, { recursive: true, force: true });
        return lockOk;
      },
    },
  });
  const app = macBuild(path.join(b.sandbox, "Build"));
  const r = (await b.h["players/install"](ME, { player: app, sha: "abc" })) as Record<string, unknown>;
  assert.equal(r.filled, true);
  assert.equal(b.copies.length, 1);
  assert.ok(b.copies[0][1].startsWith(stage("slot3") + path.sep), `copied into the stage, not ${b.copies[0][1]}`);
  assert.deepEqual(locked, [path.join(b.slot(), "player")]);
  assert.ok(fs.existsSync(path.join(b.slot(), "player", "Game.app", "Contents", "MacOS", "Game")));
  assert.deepEqual(fs.readdirSync(stage("slot3")), [], "nothing is left in the stage");
  assert.equal(marker(b.slot()).state, "ready");
  // A launch re-checks the slot: a second name planted in it since is refused.
  const exe = path.join(b.slot(), "player", "Game.app", "Contents", "MacOS", "Game");
  fs.linkSync(exe, path.join(b.sandbox, "mine"));
  await refused(() => b.h["players/launch"](ME, {}), 409, /second name/);
  fs.rmSync(path.join(b.sandbox, "mine"));
  // The lock refuses the next build: 500, and the slot holds no build.
  lockOk = false;
  await refused(() => b.h["players/install"](ME, { player: app, sha: "def" }), 500, /second name; removed again/);
  assert.ok(!fs.existsSync(path.join(b.slot(), "player")));
  assert.deepEqual(fs.readdirSync(stage("slot3")), []);
});

test("install of the same build again reuses the slot (no second copy); a changed build or sha fills again", async (t) => {
  const b = broker(t);
  const app = macBuild(path.join(b.sandbox, "Build"));
  await b.h["players/install"](ME, { player: app, sha: "abc" });
  const again = (await b.h["players/install"](ME, {
    player: app,
    sha: "abc",
  })) as Record<string, unknown>;
  assert.equal(again.filled, false);
  assert.equal(again.player, path.join(b.slot(), "player", "Game.app"));
  assert.equal(b.copies.length, 1);
  // a different sha names a different build
  assert.equal(
    (
      (await b.h["players/install"](ME, { player: app, sha: "def" })) as {
        filled: boolean;
      }
    ).filled,
    true,
  );
  assert.equal(b.copies.length, 2);
  assert.equal(marker(b.slot()).sha, "def");
  // a rebuilt file (size changes) is a different build
  put(
    path.join(app, "Contents", "MacOS", "Game"),
    "a much longer rebuilt executable\n",
  );
  assert.equal(
    (
      (await b.h["players/install"](ME, { player: app, sha: "def" })) as {
        filled: boolean;
      }
    ).filled,
    true,
  );
  assert.equal(b.copies.length, 3);
  assert.equal(
    fs.readFileSync(
      path.join(b.slot(), "player", "Game.app", "Contents", "MacOS", "Game"),
      "utf8",
    ),
    "a much longer rebuilt executable\n",
  );
  assert.deepEqual(
    fs.readdirSync(b.slot()).filter((n) => n.startsWith("trash-")),
    [],
    "the old copy is removed",
  );
});

test("install takes a build from the sandbox, the caller's own temp folder or nightly; never players, the daemon's folder or the secrets", async (t) => {
  const b = broker(t);
  const outside = tmp(t);
  for (const dir of [path.join("tmp", "ffa-s1"), "nightly"]) {
    const app = macBuild(path.join(b.root, dir, "run1"));
    assert.equal(
      (
        (await b.h["players/install"](ME, { player: app })) as {
          filled: boolean;
        }
      ).filled,
      true,
      dir,
    );
  }
  for (const dir of [
    path.join(b.root, "players", "slot4-0", "player"),
    path.join(b.root, "daemon", "x"),
    path.join(b.root, "secrets"),
    // w6212 M1: another session's temp folder, and <root>/tmp itself, are not the caller's
    path.join(b.root, "tmp", "ffa-s9"),
    path.join(b.root, "tmp", "run1"),
    outside,
    b.root,
  ]) {
    const app = macBuild(dir);
    await refused(
      () => b.h["players/install"](ME, { player: app }),
      403,
      /not in your sandbox, your own temp folder, the nightly folder or a ready player-cache entry/,
    );
  }
  // a link inside the sandbox to a build in players is followed, not trusted
  const target = macBuild(
    path.join(b.root, "players", "slot4-0", "link-target"),
  );
  const link = path.join(b.sandbox, "Linked.app");
  fs.symlinkSync(target, link, "junction");
  await refused(
    () => b.h["players/install"](ME, { player: link }),
    403,
    /not in your sandbox/,
  );
});

test("w6286: install takes a build from a ready entry of the machine's player cache, and nothing else there", async (t) => {
  const b = broker(t);
  const cache = path.join(b.root, "player-cache");
  const sha = "b8ca4cbc429c97e5753409e0296ea2ad10248c4b";
  const entry = (key: string, status: unknown) => {
    const dir = path.join(cache, key);
    put(path.join(dir, "build-manifest.json"), JSON.stringify({ status, sha, target: "win" }));
    return dir;
  };
  // the usual cached build (w6213's refused launch): <cache>/<sha>-win/player/finalfactory.exe
  const ok = winBuild(path.join(entry(`${sha}-win`, "ok"), "player"));
  const got = (await b.h["players/install"](ME, { player: ok, sha })) as { filled: boolean; player: string };
  assert.equal(got.filled, true);
  assert.ok(fs.existsSync(got.player), got.player);
  assert.ok(b.log.some((l) => l.includes(`installed ${path.dirname(ok)} into slot3-0`)), b.log.join("\n"));
  // w11176: the fill is a use of the cached build, and so is a launch of the slot already filled from it
  const lastUsed = path.join(cache, `${sha}-win`, "last-used");
  assert.ok(fs.existsSync(lastUsed), b.log.join("\n"));
  assert.ok(Date.parse(fs.readFileSync(lastUsed, "utf8").trim()) > 0);
  fs.rmSync(lastUsed);
  assert.equal(((await b.h["players/install"](ME, { player: ok, sha })) as { filled: boolean }).filled, false);
  assert.ok(fs.existsSync(lastUsed), "last-used is written when the slot was filled already");
  // a junction planted at the name leads nowhere: nothing is written behind it, and the launch goes on
  const elsewhere = path.join(b.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.rmSync(lastUsed);
  fs.symlinkSync(elsewhere, lastUsed, "junction");
  assert.equal(((await b.h["players/install"](ME, { player: ok, sha })) as { filled: boolean }).filled, false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  // a build of the sandbox's own gets no such file
  const own = winBuild(path.join(b.sandbox, "OwnBuild"));
  await b.h["players/install"](ME, { player: own });
  assert.equal(fs.existsSync(path.join(path.dirname(own), "last-used")) || fs.existsSync(path.join(b.sandbox, "last-used")), false);
  // a Mac entry and a burst variant are entries too
  const mac = macBuild(path.join(entry(`${sha}-mac-burst2`, "ok"), "player"));
  assert.equal(((await b.h["players/install"](ME, { player: mac, peer: 1 })) as { filled: boolean }).filled, true);
  // not ready, no manifest, a folder that is not an entry, outside player/, or a link out of the cache: refused
  const bad = [
    winBuild(path.join(entry(`${"1".repeat(40)}-win`, "building"), "player")),
    winBuild(path.join(cache, `${"2".repeat(40)}-win`, "player")),
    winBuild(path.join(cache, ".fetch-x", "player")),
    winBuild(path.join(cache, "planted", "player")),
    winBuild(path.join(entry(`${"3".repeat(40)}-win`, "ok"), "other")),
  ];
  const outside = winBuild(path.join(tmp(t), "elsewhere"));
  const linkEntry = path.join(cache, `${"4".repeat(40)}-win`);
  put(path.join(linkEntry, "build-manifest.json"), JSON.stringify({ status: "ok" }));
  fs.symlinkSync(path.dirname(outside), path.join(linkEntry, "player"), "junction");
  bad.push(path.join(linkEntry, "player", path.basename(outside)));
  // w6293 review: a manifest that is a link (to an ok manifest elsewhere) is not read through
  const linkManifest = path.join(cache, `${"5".repeat(40)}-win`);
  const okManifest = path.join(tmp(t), "build-manifest.json");
  put(okManifest, JSON.stringify({ status: "ok" }));
  fs.mkdirSync(linkManifest, { recursive: true });
  try {
    fs.symlinkSync(okManifest, path.join(linkManifest, "build-manifest.json"), "file");
    bad.push(winBuild(path.join(linkManifest, "player")));
  } catch (e) {
    // Windows without Developer Mode makes no file symlink (EPERM); Linux and macOS CI run this case.
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
  }
  for (const exe of bad)
    await refused(() => b.h["players/install"](ME, { player: exe }), 403, /a ready player-cache entry/);
});

test("install refuses a caller with no sandbox (403), a bad peer or player (400) and a missing build (404)", async (t) => {
  const b = broker(t);
  const app = macBuild(path.join(b.sandbox, "Build"));
  await refused(
    () => b.h["players/install"]({ session: "s9" }, { player: app }),
    403,
    /only a sandbox worker/,
  );
  await refused(
    () =>
      b.h["players/install"](
        { session: "s9", sandbox: "../slot3" },
        { player: app },
      ),
    403,
    /only a sandbox worker/,
  );
  await refused(
    () => b.h["players/install"](ME, { player: app, peer: 2 }),
    400,
    /peer is 0 or 1/,
  );
  await refused(
    () => b.h["players/install"](ME, { player: app, peer: "0" }),
    400,
    /peer is 0 or 1/,
  );
  await refused(() => b.h["players/install"](ME, {}), 400, /absolute path/);
  await refused(
    () => b.h["players/install"](ME, { player: "Build/Game.app" }),
    400,
    /absolute path/,
  );
  await refused(
    () =>
      b.h["players/install"](ME, {
        player: path.join(b.sandbox, "Build", "notes.txt"),
      }),
    400,
    /\.exe, \.x86_64 or \.app/,
  );
  await refused(
    () =>
      b.h["players/install"](ME, {
        player: path.join(b.sandbox, "Build", "Gone.app"),
      }),
    404,
    /no player at/,
  );
  await refused(
    () =>
      b.h["players/install"](ME, {
        player: path.join(b.sandbox, "Build", "Gone.exe"),
      }),
    404,
    /no player at/,
  );
  assert.equal(b.copies.length, 0);
  assert.equal(fs.existsSync(path.join(b.root, "players")), false);
});

test("w6348: on Windows a light folder's install and launch are refused up front, saying to use a game sandbox; elsewhere they go on", async (t) => {
  const LIGHT: Caller = { session: "s1", sandbox: "agent3" };
  const w = broker(t, { platform: "win32" });
  const exe = winBuild(path.join(w.light, "build"));
  for (const peer of [0, 1]) {
    await refused(
      () => w.h["players/install"](LIGHT, { player: exe, peer }),
      409,
      new RegExp(`agent3 is a light agent folder, and on Windows its slot agent3-${peer} can start no player: .*slotK-0/-1.*from a game sandbox.*w6348`),
    );
    await refused(() => w.h["players/launch"](LIGHT, { peer }), 409, /light agent folder.*game sandbox/);
  }
  assert.equal(w.copies.length, 0);
  assert.equal(w.launches.length, 0);
  assert.ok(!fs.existsSync(path.join(w.root, "players", "agent3-0")), "no slot folder made");
  // status still answers (a slot an earlier daemon filled stays visible), and a game sandbox on Windows goes on
  const st = (await w.h["players/status"](LIGHT, {})) as { slots: { slot: string }[] };
  assert.deepEqual(st.slots.map((x) => x.slot), ["agent3-0", "agent3-1"]);
  const g = (await w.h["players/install"](ME, { player: winBuild(path.join(w.sandbox, "build")) })) as { slot: string };
  assert.equal(g.slot, "slot3-0");
  for (const platform of ["linux", "darwin"] as const) {
    const l = broker(t, { platform });
    const r = (await l.h["players/install"](LIGHT, { player: winBuild(path.join(l.light, "build")) })) as { slot: string };
    assert.equal(r.slot, "agent3-0", platform);
  }
});

test("w6549: a lease whose pid answers as alive (EPERM) but now names a process started after the lease is dead", async (t) => {
  const asked: number[][] = [];
  const born = new Map<number, number>();
  const answer = { fail: false };
  const b = broker(t, {
    deps: {
      startedAt: async (pids) => {
        asked.push(pids);
        if (answer.fail) throw new Error("powershell failed");
        return born;
      },
    },
  });
  const first = macBuild(path.join(b.sandbox, "A"));
  const second = macBuild(path.join(b.sandbox, "B"), "a different build");
  await b.h["players/install"](ME, { player: first });
  // lothdesktop/slot3-0 (w6536): the lease's pid 117496 answered EPERM (alive) but was a conhost started an hour later
  const written = 1_700_000_500_000;
  const lease = path.join(b.slot(), "leases", "hostA-117496-800d3f6a.json");
  put(lease, JSON.stringify({ pid: 117496, host: "hostA", time: written / 1000, session: "s0", broker: true }));
  fs.utimesSync(lease, written / 1000, written / 1000); // the file was written then too
  // the elsewhere lease is never asked about: another computer's pid means nothing here
  put(path.join(b.slot(), "leases", "elsewhere.json"), JSON.stringify({ pid: 4242, host: "hostB", session: "sx" }));
  const blocked = /holds a running player \(pid (117496, 4242|4242, 117496)\)/;
  // the OS does not name its start time: it counts as live, as before
  await refused(() => b.h["players/install"](ME, { player: second }), 409, blocked);
  assert.deepEqual(asked.at(-1), [117496]);
  // started before the lease (or within the slack): the lease's own player, still live
  born.set(117496, written - 60_000);
  await refused(() => b.h["players/install"](ME, { player: second }), 409, blocked);
  born.set(117496, written + 1000);
  await refused(() => b.h["players/install"](ME, { player: second }), 409, blocked);
  // the query fails: nothing is dropped
  born.set(117496, written + 3_600_000);
  answer.fail = true;
  await refused(() => b.h["players/install"](ME, { player: second }), 409, blocked);
  // w7716: the failed query is in the daemon's log, once per 10 minutes, however often it fails
  await refused(() => b.h["players/install"](ME, { player: second }), 409, blocked);
  assert.equal(b.log.filter((l) => /the start-time query failed, so every lease with a live pid counts.*powershell failed/.test(l)).length, 1);
  answer.fail = false;
  // started an hour after the lease was written: a reused pid, so the lease is dead; only the other computer's holds
  await refused(() => b.h["players/install"](ME, { player: second }), 409, /\(pid 4242\)/);
  const st = (await b.h["players/status"](ME, {})) as { slots: { leases: { pid: number }[] }[] };
  assert.deepEqual(st.slots[0].leases.map((l) => l.pid), [4242]);
  fs.rmSync(path.join(b.slot(), "leases", "elsewhere.json"));
  assert.equal(((await b.h["players/install"](ME, { player: second })) as { filled: boolean }).filled, true);
  assert.equal(b.log.filter((l) => /lease hostA-117496-800d3f6a\.json is dead: pid 117496 now names a process started .* \(w6549\)/.test(l)).length, 1, "logged once");
  // a lease with no time is judged by when its file was written
  const old = path.join(b.slot(), "leases", "py-555.json");
  put(old, JSON.stringify({ pid: 555 }));
  const mtime = fs.statSync(old).mtimeMs;
  born.set(555, mtime - 5000);
  await refused(() => b.h["players/install"](ME, { player: first }), 409, /\(pid 555\)/);
  born.set(555, mtime + 60_000);
  assert.equal(((await b.h["players/install"](ME, { player: first })) as { filled: boolean }).filled, true);
});

test("w6549 (w6561's review): a player_slots.py lease is judged by its holder's pid_created, else by its held", async (t) => {
  const born = new Map<number, number>();
  const b = broker(t, { deps: { startedAt: async () => born } });
  const first = macBuild(path.join(b.sandbox, "A"));
  const second = macBuild(path.join(b.sandbox, "B"), "a different build");
  await b.h["players/install"](ME, { player: first });
  // player_slots.py takes the slot (time), waits, starts the player and hold() adds pid, pid_created and held
  const taken = 1_700_000_500;
  const lease = path.join(b.slot(), "leases", "py-777.json");
  put(lease, JSON.stringify({ pid: 777, time: taken, pid_created: taken + 30, held: taken + 31 }));
  born.set(777, (taken + 30) * 1000);
  await refused(() => b.h["players/install"](ME, { player: second }), 409, /\(pid 777\)/);
  born.set(777, (taken + 31.5) * 1000); // within the slack of its recorded start
  await refused(() => b.h["players/install"](ME, { player: second }), 409, /\(pid 777\)/);
  born.set(777, (taken + 3600) * 1000); // a later process took the pid
  assert.equal(((await b.h["players/install"](ME, { player: second })) as { filled: boolean }).filled, true);
  born.set(777, (taken + 10) * 1000); // an earlier one is not the holder either
  assert.equal(((await b.h["players/install"](ME, { player: first })) as { filled: boolean }).filled, true);
  // no pid_created: the latest of time and held (and the file's own time) is when it was written
  put(lease, JSON.stringify({ pid: 777, time: taken, held: taken + 30 }));
  fs.utimesSync(lease, taken, taken);
  born.set(777, (taken + 20) * 1000);
  await refused(() => b.h["players/install"](ME, { player: second }), 409, /\(pid 777\)/);
  born.set(777, (taken + 40) * 1000);
  assert.equal(((await b.h["players/install"](ME, { player: second })) as { filled: boolean }).filled, true);
});

// w7716: this checks the real query's answer, not how fast the OS gives it. On a loaded windows-latest runner WMI once did
// not answer the daemon's 30 s bound (run 46894100435, shard 4/4: 30063 ms; 0.8 to 6.8 s in 28 other runs), and the same
// stall held scripts/test-watchdog.test.ts's process list. So the query gets 120 s here (inside the 180 s Windows file
// cap); the daemon's bound, and what a query that does not answer in it means (every lease counts, and the daemon's log
// say so), are the startedAt tests above and the w7716 test below. A query slower than the daemon's bound is still noted
// here, as a diagnostic in the test's output.
test("w6549: processStartTimes names this process's start, before now, and leaves a gone pid out", { timeout: 140_000 }, async (t) => {
  fencedPs(t);
  const before = Date.now() - process.uptime() * 1000;
  const t0 = Date.now();
  const m = await processStartTimes([process.pid, 2_000_000_000], process.platform, 120_000);
  const took = Date.now() - t0;
  if (took > START_TIMES_TIMEOUT_MS) t.diagnostic(`w7716: the start-time query took ${took} ms, past the daemon's ${START_TIMES_TIMEOUT_MS} ms bound`);
  const mine = m.get(process.pid);
  assert.ok(mine !== undefined, `a start time for ${process.pid}`);
  // ps lstart has whole seconds; the clock and the OS's view may differ a little
  assert.ok(Math.abs(mine - before) < 5000, `${mine} near ${before}`);
  assert.ok(mine <= Date.now());
  assert.equal(m.has(2_000_000_000), false);
  assert.equal((await processStartTimes([])).size, 0);
});

test("w7716: a start-time query that does not answer in its time throws, not an empty answer like one that names none of the pids", { skip: process.platform !== "win32" && "PowerShell's start is what is cut off" }, async () => {
  // PowerShell takes hundreds of ms to start, so 1 ms always cuts it off.
  await assert.rejects(processStartTimes([process.pid], "win32", 1), /did not answer in 0 s/);
});

test("install while a live lease holds the slot is refused (409); once its process is gone it goes through", async (t) => {
  const b = broker(t);
  const first = macBuild(path.join(b.sandbox, "A"));
  const second = macBuild(path.join(b.sandbox, "B"), "a different build");
  await b.h["players/install"](ME, { player: first });
  await b.h["players/launch"](ME, {});
  await refused(
    () => b.h["players/install"](ME, { player: second }),
    409,
    new RegExp(`holds a running player \\(pid ${process.pid}\\)`),
  );
  assert.equal(b.copies.length, 1);
  // the same build is still reused while it runs: nothing to replace
  assert.equal(
    (
      (await b.h["players/install"](ME, { player: first })) as {
        filled: boolean;
      }
    ).filled,
    false,
  );
  // a lease from another computer cannot be checked here and counts as live
  put(
    path.join(b.slot(), "leases", "elsewhere.json"),
    JSON.stringify({ pid: 4242, host: "hostB", session: "sx" }),
  );
  b.state.alive = false;
  await refused(
    () => b.h["players/install"](ME, { player: second }),
    409,
    /pid 4242/,
  );
  fs.rmSync(path.join(b.slot(), "leases", "elsewhere.json"));
  assert.equal(
    (
      (await b.h["players/install"](ME, { player: second })) as {
        filled: boolean;
      }
    ).filled,
    true,
  );
  // the other peer's slot was never in the way
  b.state.alive = true;
  assert.equal(
    (
      (await b.h["players/install"](ME, { player: second, peer: 1 })) as {
        filled: boolean;
      }
    ).filled,
    true,
  );
});

test("install whose copy fails answers 500 and leaves no half-filled slot behind", async (t) => {
  const b = broker(t, {
    copy: async (_s, d) => {
      fs.mkdirSync(d, { recursive: true });
      put(path.join(d, "half"));
      throw new Error("disk full\nmore");
    },
  });
  const app = macBuild(path.join(b.sandbox, "Build"));
  await refused(
    () => b.h["players/install"](ME, { player: app }),
    500,
    /copying .* into slot3-0 failed: disk full$/,
  );
  assert.equal(fs.existsSync(path.join(b.slot(), "slot.json")), false);
  assert.equal(fs.existsSync(path.join(b.slot(), "player")), false);
  await refused(
    () => b.h["players/launch"](ME, {}),
    409,
    /players\/install first/,
  );
});

// ---------------------------------------------------------------- launch

test("launch before install is refused (409), and one onto a slot the broker did not fill", async (t) => {
  const b = broker(t);
  await refused(
    () => b.h["players/launch"](ME, {}),
    409,
    /holds no build the broker installed; players\/install first/,
  );
  put(
    path.join(b.slot(), "slot.json"),
    JSON.stringify({ sha: "x", state: "ready", entry: "Game.app" }),
  ); // player_slots.py's own
  await refused(
    () => b.h["players/launch"](ME, {}),
    409,
    /holds no build the broker installed/,
  );
  await refused(
    () => b.h["players/launch"]({ session: "s9" }, {}),
    403,
    /only a sandbox worker/,
  );
  await refused(
    () => b.h["players/launch"](ME, { peer: 3 }),
    400,
    /peer is 0 or 1/,
  );
  assert.equal(b.launches.length, 0);
});

test("launch refuses bad args and a bad config (400) without starting anything", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
  });
  const bad: unknown[] = [
    "-x",
    [1],
    [null],
    [["a"]],
    ["ok", "a\0b"],
    ["x".repeat(4097)],
    Array.from({ length: 201 }, () => "a"),
    {},
  ];
  for (const args of bad)
    await refused(
      () => b.h["players/launch"](ME, { args }),
      400,
      /args is a list of at most 200 strings/,
    );
  for (const config of [5, {}, "not json", "{", "x".repeat(256 * 1024 + 1)])
    await refused(
      () => b.h["players/launch"](ME, { config }),
      400,
      /config is/,
    );
  assert.equal(b.launches.length, 0);
  assert.equal(
    fs.existsSync(path.join(b.slot(), "player", "Game.app", AUTOMATION_CONFIG)),
    false,
  );
  // the limits themselves are fine
  await b.h["players/launch"](ME, {
    args: Array.from({ length: 200 }, () => "x".repeat(4096)),
  });
  assert.equal(b.launches.length, 1);
});

test("launch refuses arguments that ask for Steam (403), and starts every player with -ffNoSteam (w11878)", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
  });
  for (const args of [
    ["-ffAutomationSteam", "true"],
    ["-ffNoSteam", "-ffAutomationSteamLobby", "5"],
    ["+connect_lobby", "5"],
    ["steam://rungameid/1383150"],
  ])
    await refused(() => b.h["players/launch"](ME, { args }), 403, /asks for Steam.*w11878/);
  assert.equal(b.launches.length, 0);
  await b.h["players/launch"](ME, { args: ["-ffAutomationSteam", "false", "-logFile"] });
  assert.deepEqual(b.launches[0].args, ["-ffNoSteam", "-ffAutomationSteam", "false", "-logFile"]);
});

test("launch passes the caller's mute: false on, refuses a mute that is not true or false (w9351)", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
  });
  for (const mute of ["0", 0, null])
    await refused(() => b.h["players/launch"](ME, { mute }), 400, /mute is true or false/);
  assert.equal(b.launches.length, 0);
  await b.h["players/launch"](ME, { mute: false });
  assert.equal(b.launches[0].mute, false, "the caller's FF_MUTE=0 reaches brokerPlayerEnv");
  await b.h["players/launch"](ME, { mute: true, share: true });
  assert.equal(b.launches[1].mute, undefined, "muted, the default (w9328)");
});

test("launch of a Mac build starts the bundle's executable and writes the automation config beside the .app; none removes it", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
    sha: "s",
  });
  const cfgFile = path.join(b.slot(), "player", "Game.app", AUTOMATION_CONFIG);
  const r = (await b.h["players/launch"](ME, {
    args: ["-batchmode", "-x"],
    config: '{"role":"host"}',
  })) as Record<string, unknown>;
  const exe = path.join(
    b.slot(),
    "player",
    "Game.app",
    "Contents",
    "MacOS",
    "Game",
  );
  assert.deepEqual(b.launches, [
    {
      exe,
      args: ["-ffNoSteam", "-batchmode", "-x"],
      cwd: path.dirname(exe),
      slotDir: b.slot(),
      sandbox: "slot3",
      session: "s1",
    },
  ]);
  assert.equal(fs.readFileSync(cfgFile, "utf8"), '{"role":"host"}');
  assert.equal(r.pid, process.pid);
  assert.equal(r.exe, exe);
  assert.equal(r.slot, "slot3-0");
  assert.equal(r.build, marker(b.slot()).fingerprint);
  // a launch without a config takes the stale one away, so the player does not start as the last run's role
  b.state.alive = false; // the first player has ended (w6212 L1: one live player per slot)
  await b.h["players/launch"](ME, {});
  assert.equal(fs.existsSync(cfgFile), false);
  assert.deepEqual(b.launches[1].args, ["-ffNoSteam"]);
});

test("launch of a Windows build puts the config beside the exe", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: winBuild(path.join(b.sandbox, "win")),
  });
  await b.h["players/launch"](ME, {
    config: '{"a":1}',
    args: ["-popupwindow"],
  });
  const exe = path.join(b.slot(), "player", "Game.exe");
  assert.equal(b.launches[0].exe, exe);
  assert.equal(b.launches[0].cwd, path.dirname(exe));
  assert.equal(
    fs.readFileSync(path.join(b.slot(), "player", AUTOMATION_CONFIG), "utf8"),
    '{"a":1}',
  );
  b.state.alive = false; // the first player has ended (w6212 L1: one live player per slot)
  await b.h["players/launch"](ME, {});
  assert.equal(
    fs.existsSync(path.join(b.slot(), "player", AUTOMATION_CONFIG)),
    false,
  );
});

test("launch writes a lease with the session and pid under the slot's leases and answers its path; status shows it", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
    sha: "cafe",
  });
  const r = (await b.h["players/launch"](ME, {})) as {
    lease: string;
    pid: number;
  };
  assert.equal(path.dirname(r.lease), path.join(b.slot(), "leases"));
  assert.match(
    path.basename(r.lease),
    new RegExp(`^hostA-${process.pid}-[0-9a-f]{8}\\.json$`),
  );
  const lease = JSON.parse(fs.readFileSync(r.lease, "utf8"));
  assert.equal(lease.pid, process.pid);
  assert.equal(lease.session, "s1");
  assert.equal(lease.host, "hostA");
  assert.equal(lease.sandbox, b.sandbox);
  assert.equal(lease.sha, "cafe");
  assert.equal(lease.broker, true);
  const st = (await b.h["players/status"](ME, {})) as {
    slots: {
      slot: string;
      dir: string;
      marker: PlayersMarker | null;
      leases: { pid: number; session?: string; host?: string; file: string }[];
    }[];
  };
  assert.deepEqual(
    st.slots.map((s) => s.slot),
    ["slot3-0", "slot3-1"],
  );
  assert.equal(st.slots[0].dir, b.slot());
  assert.equal(st.slots[0].marker?.state, "ready");
  assert.deepEqual(st.slots[0].leases, [
    {
      file: path.basename(r.lease),
      pid: process.pid,
      session: "s1",
      host: "hostA",
    },
  ]);
  assert.equal(st.slots[1].marker, null);
  assert.deepEqual(st.slots[1].leases, []);
  // a lease whose process is gone is dead and not listed
  b.state.alive = false;
  const dead = (await b.h["players/status"](ME, {})) as {
    slots: { leases: unknown[] }[];
  };
  assert.deepEqual(dead.slots[0].leases, []);
  await refused(
    () => b.h["players/status"]({ session: "s9" }, {}),
    403,
    /only a sandbox worker/,
  );
  assert.match(
    b.log.join("\n"),
    /players broker: s1 started .*Game in slot3-0 as pid \d+ \(w5615\)/,
  );
});

test("a launch the fence refuses is answered 503 with its reason, and leaves no lease", async (t) => {
  const b = broker(t, {
    launch: async () => ({ refused: "the player fence cannot run here (x)" }),
  });
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
  });
  await refused(
    () => b.h["players/launch"](ME, {}),
    503,
    /^players\/launch: the player fence cannot run here \(x\)$/,
  );
  assert.deepEqual(fs.readdirSync(path.join(b.slot(), "leases")), []);
});

test("launch says to install again when the player folder is gone, and a bundle with no single executable is refused", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
  });
  put(path.join(b.slot(), "player", "Game.app", "Contents", "MacOS", "Second"));
  await refused(
    () => b.h["players/launch"](ME, {}),
    409,
    /holds 2 files, not one executable/,
  );
  fs.rmSync(path.join(b.slot(), "player"), { recursive: true });
  await refused(
    () => b.h["players/launch"](ME, {}),
    409,
    /is gone; players\/install again/,
  );
  assert.equal(b.launches.length, 0);
});

// ---------------------------------------------------------------- release

test("release: the caller's own lease goes; another session's is refused (403); an unknown one is no lease", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, {
    player: macBuild(path.join(b.sandbox, "Build")),
  });
  const { lease } = (await b.h["players/launch"](ME, {})) as { lease: string };
  await refused(
    () =>
      b.h["players/release"]({ session: "s2", sandbox: "slot3" }, { lease }),
    403,
    /another session holds that lease/,
  );
  assert.ok(fs.existsSync(lease));
  // another sandbox reaches only its own slots, so this lease is not found there
  assert.deepEqual(
    await b.h["players/release"](
      { session: "s1", sandbox: "slot4" },
      { lease },
    ),
    { had: false },
  );
  assert.ok(fs.existsSync(lease));
  await refused(
    () => b.h["players/release"]({ session: "s1" }, { lease }),
    403,
    /only a sandbox worker/,
  );
  await refused(() => b.h["players/release"](ME, {}), 400, /lease is the path/);
  await refused(
    () => b.h["players/release"](ME, { lease: 7 }),
    400,
    /lease is the path/,
  );
  // a path that only ends in the same file name is not that lease
  assert.deepEqual(
    await b.h["players/release"](ME, {
      lease: path.join(b.sandbox, path.basename(lease)),
    }),
    { had: false },
  );
  assert.ok(fs.existsSync(lease));
  assert.deepEqual(await b.h["players/release"](ME, { lease }), { had: true });
  assert.equal(fs.existsSync(lease), false);
  assert.deepEqual(await b.h["players/release"](ME, { lease }), { had: false });
  // with the lease gone the slot can be refilled
  assert.equal(
    (
      (await b.h["players/install"](ME, {
        player: macBuild(path.join(b.sandbox, "B"), "other"),
      })) as { filled: boolean }
    ).filled,
    true,
  );
});

// ---------------------------------------------------------------- helpers

test("splitPlayer and bundleExe: what a player path means", (t) => {
  assert.deepEqual(splitPlayer("/b/Game.app/"), {
    src: path.resolve("/b/Game.app"), // resolved: a drive letter on Windows
    lands: "Game.app",
    entry: "Game.app",
  });
  assert.deepEqual(splitPlayer("/b/win/Game.EXE"), {
    src: path.resolve("/b/win"),
    lands: "",
    entry: "Game.EXE",
  });
  assert.deepEqual(splitPlayer("/b/lin/Game.x86_64"), {
    src: path.resolve("/b/lin"),
    lands: "",
    entry: "Game.x86_64",
  });
  assert.throws(
    () => splitPlayer("/b/Game"),
    (e: unknown) => e instanceof RpcRefused && e.status === 400,
  );
  const app = macBuild(tmp(t));
  assert.equal(bundleExe(app), path.join(app, "Contents", "MacOS", "Game"));
  put(path.join(app, "Contents", "MacOS", ".DS_Store"));
  assert.equal(
    bundleExe(app),
    path.join(app, "Contents", "MacOS", "Game"),
    "a dot file is not the executable",
  );
});

// ---------------------------------------------------------------- playersLaunch.ts: the daemon starts the player

const ghToken = "ghp_" + "a1B2c3D4e5".repeat(3) + "a1B2c3";
const launchOf = (
  root: string,
  over: Partial<BrokerLaunch> = {},
): BrokerLaunch => {
  const slotDir = path.join(root, "players", "slot3-0");
  const cwd = path.join(slotDir, "player");
  return {
    exe: path.join(cwd, "Game.exe"),
    args: ["-a", "b c"],
    cwd,
    slotDir,
    sandbox: "slot3",
    session: "s1",
    ...over,
  };
};

test("brokerPlayerEnv drops credentials and names the session, the sandbox and the broker", () => {
  assert.equal(ghToken.length, 40);
  const env = brokerPlayerEnv(
    {
      PATH: "/bin",
      HOME: "/h",
      DISPLAY: ":0",
      GH_TOKEN: ghToken,
      ANTHROPIC_API_KEY: "sk-ant-api03-whatever",
      AWS_SECRET: "x",
      UNRELATED: "y",
      FF_GAME_DATA_DIR: "/w/gamedata",
    },
    launchOf("/w"),
    undefined,
    "linux",
  );
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.AWS_SECRET, undefined);
  assert.equal(env.UNRELATED, undefined, "only what a player needs is kept");
  assert.equal(env.FF_SESSION_ID, "s1");
  assert.equal(env.FF_SANDBOX_ID, "slot3");
  assert.equal(env.FF_PLAYER_BROKER, "1");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.HOME, "/h");
  assert.equal(env.DISPLAY, ":0");
  assert.equal(
    env.FF_GAME_DATA_DIR,
    path.join("/w/gamedata", "sandboxes", "slot3"),
    "the sandbox's own data root",
  );
  assert.ok(!Object.values(env).some((v) => v.includes("ghp_")));
});

test("brokerPlayerEnv: the sandbox's own audit folder replaces the daemon's machine-wide one (w8295)", () => {
  const base = { PATH: "/bin", FF_DETERMINISM_AUDIT_DIR: "/w/cache/determinism-audit" };
  const own = path.join("/w/cache/slots/slot3/determinism-audit");
  assert.equal(brokerPlayerEnv(base, launchOf("/w"), undefined, "linux", own).FF_DETERMINISM_AUDIT_DIR, own,
    "the player writes its reports where the sandbox's audit scripts read them");
  assert.equal(brokerPlayerEnv(base, launchOf("/w"), undefined, "linux").FF_DETERMINISM_AUDIT_DIR, "/w/cache/determinism-audit",
    "no sandbox folder (sharedLock off): the daemon's, as the sandbox's shell has too");
});

test("brokerPlayerEnv: a broker player starts silent, FF_MUTE=1 (w9328)", () => {
  assert.equal(brokerPlayerEnv({ PATH: "/bin" }, launchOf("/w"), undefined, "linux").FF_MUTE, "1",
    "the game's AudioController mutes under FF_MUTE, as a worker's own launches are");
  assert.equal(brokerPlayerEnv({ PATH: "/bin" }, { ...launchOf("/w"), mute: true }, undefined, "linux").FF_MUTE, "1");
  assert.equal(brokerPlayerEnv({ PATH: "/bin", FF_MUTE: "0" }, launchOf("/w"), undefined, "linux").FF_MUTE, "1",
    "the daemon's own FF_MUTE never decides it; only the caller's mute does");
});

test("brokerPlayerEnv: mute: false (the caller's FF_MUTE=0) starts the player with FF_MUTE=0, so it plays (w9351)", () => {
  assert.equal(brokerPlayerEnv({ PATH: "/bin" }, { ...launchOf("/w"), mute: false }, undefined, "linux").FF_MUTE, "0",
    "AudioController.MutedByEnvironment reads \"0\" as not muted");
});

test("playerWritable opens the player's audit folder inside the root (w8295)", () => {
  const root = path.resolve("/w");
  const audit = path.join(root, "cache", "slots", "slot3", "determinism-audit");
  const open = playerWritable({ root, runDir: path.join(root, "players", "slot3-1"), buildDir: path.join(root, "sandboxes", "slot3", "b"), env: { FF_DETERMINISM_AUDIT_DIR: audit } });
  assert.ok(open.includes(audit), open.join(", "));
  const outside = playerWritable({ root, runDir: path.join(root, "players", "slot3-1"), buildDir: path.join(root, "b"), env: { FF_DETERMINISM_AUDIT_DIR: path.resolve("/elsewhere/audit") } });
  assert.ok(!outside.includes(path.resolve("/elsewhere/audit")), "a folder outside the root stays closed");
});

test("brokerPlayerEnv: a token-shaped value under a kept name is dropped too", () => {
  const env = brokerPlayerEnv(
    { PATH: "/bin", DISPLAY: ghToken },
    launchOf("/w"),
    undefined,
    "linux",
  );
  assert.equal(env.DISPLAY, undefined);
  assert.equal(env.PATH, "/bin");
});

test("brokerLauncher on Windows with no Low node copy refuses and starts nothing", async (t) => {
  const root = tmp(t);
  let started = 0;
  const go = brokerLauncher({
    root,
    platform: "win32",
    playerFence: () => ({ kind: "none" }),
    lowNode: () => undefined,
    base: { PATH: "p" },
    start: async () => ++started,
  });
  const r = await go(launchOf(root));
  assert.ok("refused" in r);
  assert.match(r.refused, /no Low node copy to start it with/);
  assert.equal(started, 0);
});

test("brokerLauncher on Windows starts the Low node with -e, the fenced launch script, the exe, cwd and args", async (t) => {
  const root = tmp(t);
  const calls: {
    cmd: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
  }[] = [];
  const go = brokerLauncher({
    root,
    platform: "win32",
    playerFence: () => ({ kind: "none" }),
    lowNode: () => "C:\\low\\node.exe",
    base: { PATH: "p", GH_TOKEN: ghToken },
    start: async (cmd, args, cwd, env) => (
      calls.push({ cmd, args, cwd, env }),
      4321
    ),
  });
  const l = launchOf(root);
  assert.deepEqual(await go(l), { pid: 4321 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "C:\\low\\node.exe");
  assert.deepEqual(calls[0].args, [
    "-e",
    FENCED_LAUNCH_SCRIPT,
    l.exe,
    l.cwd,
    JSON.stringify(l.args),
  ]);
  assert.equal(calls[0].cwd, l.cwd);
  assert.equal(calls[0].env.FF_PLAYER_BROKER, "1");
  assert.equal(calls[0].env.GH_TOKEN, undefined);
});

test("brokerLauncher on Linux with the player fence unavailable refuses with its reason", async (t) => {
  const root = tmp(t);
  let started = 0;
  const fence: PlayerFence = { kind: "unavailable", why: "x" };
  const go = brokerLauncher({
    root,
    platform: "linux",
    playerFence: () => fence,
    base: { PATH: "p" },
    start: async () => ++started,
  });
  const r = await go(launchOf(root));
  assert.ok("refused" in r);
  assert.match(
    r.refused,
    /the player fence cannot run here \(x\); a daemon-started player never runs unfenced/,
  );
  assert.equal(started, 0);
});

test("brokerLauncher with no fence (kind none) starts the exe itself, in the slot, with the player env", async (t) => {
  const root = tmp(t);
  const calls: {
    cmd: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
  }[] = [];
  const go = brokerLauncher({
    root,
    platform: "darwin",
    playerFence: () => ({ kind: "none" }),
    base: { PATH: "p", HOME: "/h", GH_TOKEN: ghToken },
    start: async (cmd, args, cwd, env) => (
      calls.push({ cmd, args, cwd, env }),
      77
    ),
  });
  const l = launchOf(root, {
    exe: path.join(
      root,
      "players",
      "slot3-0",
      "player",
      "Game.app",
      "Contents",
      "MacOS",
      "Game",
    ),
  });
  assert.deepEqual(await go(l), { pid: 77 });
  assert.equal(calls[0].cmd, l.exe);
  assert.deepEqual(calls[0].args, l.args);
  assert.equal(calls[0].cwd, l.cwd);
  assert.equal(calls[0].env.FF_SESSION_ID, "s1");
  assert.equal(calls[0].env.GH_TOKEN, undefined);
});

test("brokerLauncher under a Landlock fence runs the exe through the wrapper writing only the slot and build folders", async (t) => {
  const root = fs.realpathSync(tmp(t));
  const calls: { cmd: string; args: string[] }[] = [];
  const go = brokerLauncher({
    root,
    platform: "linux",
    playerFence: () => ({
      kind: "landlock",
      python: "/usr/bin/python3",
      script: "/w/ff-landlock.py",
    }),
    base: { PATH: "p" },
    start: async (cmd, args) => (calls.push({ cmd, args }), 9),
  });
  const l = launchOf(root);
  assert.deepEqual(await go(l), { pid: 9 });
  assert.equal(calls[0].cmd, "/usr/bin/python3");
  const a = calls[0].args;
  assert.equal(a[0], "/w/ff-landlock.py");
  const rw = a.flatMap((x, i) => (x === "--rw" ? [a[i + 1]] : []));
  assert.ok(rw.includes(l.slotDir));
  assert.ok(rw.includes(l.cwd));
  assert.ok(!rw.includes(root), "never the worker root itself");
  assert.deepEqual(a.slice(a.indexOf("--")), ["--", l.exe, ...l.args]);
});

test("brokerLauncher: a start that throws is a refusal with the reason", async (t) => {
  const root = tmp(t);
  const go = brokerLauncher({
    root,
    platform: "darwin",
    playerFence: () => ({ kind: "none" }),
    base: { PATH: "p" },
    start: async () => {
      throw new Error("spawn ENOEXEC");
    },
  });
  assert.deepEqual(await go(launchOf(root)), {
    refused: "could not start it: spawn ENOEXEC",
  });
});

test("w5615: logDirOf opens a -logFile folder only inside the caller's own temp folder (w6212 M1)", () => {
  // .native, as the broker's real(): it expands an 8.3 short name (RUNNER~1 in the CI runner's temp path); JS realpathSync does not
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "logdir-")),
  );
  fs.mkdirSync(path.join(root, "tmp", "ffa-1"), { recursive: true });
  const own = path.join(root, "tmp", "ffa-1");
  assert.deepEqual(
    logDirOf(["-logFile", path.join(root, "tmp", "ffa-1", "p.log")], own),
    { logDir: path.join(root, "tmp", "ffa-1") },
  );
  fs.mkdirSync(path.join(root, "tmp", "ffa-2"), { recursive: true });
  assert.deepEqual(
    logDirOf(["-logFile", path.join(root, "tmp", "ffa-2", "p.log")], own),
    {},
  );
  assert.deepEqual(
    logDirOf(["-logFile", path.join(root, "tmp", "p.log")], own),
    {},
  );
  assert.deepEqual(
    logDirOf(["-logFile", path.join(root, "daemon", "p.log")], own),
    {},
  );
  assert.deepEqual(logDirOf(["-logFile", "rel.log"], own), {});
  assert.deepEqual(logDirOf([], own), {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("w6212 L1: a launch onto a slot whose player still runs is refused (409); once it ends the slot launches", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, { player: macBuild(path.join(b.sandbox, "Build")) });
  await b.h["players/launch"](ME, {});
  await refused(() => b.h["players/launch"](ME, {}), 409, /already runs a player/);
  b.state.alive = false;
  await b.h["players/launch"](ME, {});
  assert.equal(b.launches.length, 2);
});

test("w7116: share: true starts a second player of the caller's own session in a running slot, at most MAX_SHARED_PLAYERS", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, { player: macBuild(path.join(b.sandbox, "Build")) });
  await b.h["players/launch"](ME, { args: ["-ffAutomationRole", "Client"] });
  // without share, L1 refuses as before (an older lab.py sends none)
  await refused(() => b.h["players/launch"](ME, {}), 409, /already runs a player \(pid \d+\); end it/);
  await refused(() => b.h["players/launch"](ME, { share: "yes" }), 400, /share is true or false/);
  const r = (await b.h["players/launch"](ME, { share: true, args: ["-ffAutomationRole", "Client"] })) as Record<string, unknown>;
  assert.equal(b.launches.length, 2);
  assert.equal(fs.readdirSync(path.join(b.slot(), "leases")).length, 2);
  assert.ok(String(r.lease).startsWith(path.join(b.slot(), "leases")));
  assert.ok(b.log.some((l) => /s1 shares slot3-0 with pid \d+ \(w7116\)/.test(l)), b.log.join("\n"));
  await refused(() => b.h["players/launch"](ME, { share: true }), 409, new RegExp(`at most ${MAX_SHARED_PLAYERS} players`));
  assert.equal(b.launches.length, 2);
  // a share into a slot with nothing running is a plain launch
  b.state.alive = false;
  await b.h["players/launch"](ME, { share: true });
  assert.equal(b.launches.length, 3);
});

test("w7116: a shared launch is refused beside another session's player, with a config, or beside a player started with one", async (t) => {
  const b = broker(t);
  await b.h["players/install"](ME, { player: macBuild(path.join(b.sandbox, "Build")) });
  const other: Caller = { session: "s2", sandbox: "slot3" };
  await b.h["players/launch"](other, {});
  await refused(() => b.h["players/launch"](ME, { share: true }), 409, /cannot share it: only beside players this session started \(w7116\)/);
  // that player ends (its lease goes), and one of ours starts with a config
  for (const n of fs.readdirSync(path.join(b.slot(), "leases"))) fs.rmSync(path.join(b.slot(), "leases", n));
  await b.h["players/launch"](ME, { config: '{"role":"host"}' });
  await refused(() => b.h["players/launch"](ME, { share: true }), 409, /started with an automation config/);
  await refused(() => b.h["players/launch"](ME, { share: true, config: "{}" }), 409, /a shared launch takes no config/);
  assert.equal(b.launches.length, 2);
  // the running player's config stays where it is
  assert.ok(fs.existsSync(path.join(b.slot(), "player", "Game.app", AUTOMATION_CONFIG)));
});

test("w6212 B2: a slot that is a link and a players folder that is a link are refused", async (t) => {
  const b = broker(t);
  // the slot swapped for a link to somewhere else: nothing is written or removed through it
  const good = macBuild(path.join(b.sandbox, "Good"));
  await b.h["players/install"](ME, { player: good });
  const elsewhere = path.join(b.root, "elsewhere");
  fs.mkdirSync(path.join(elsewhere, "player"), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "keep.txt"), "mine");
  fs.renameSync(b.slot(), path.join(b.root, "players", "moved"));
  fs.symlinkSync(elsewhere, b.slot(), "junction");
  await refused(() => b.h["players/install"](ME, { player: good }), 409, /link or junction/);
  await refused(() => b.h["players/launch"](ME, { config: "{}" }), 409, /link or junction/);
  assert.equal(fs.readFileSync(path.join(elsewhere, "keep.txt"), "utf8"), "mine");
  assert.equal(fs.existsSync(path.join(elsewhere, "player", AUTOMATION_CONFIG)), false);
  // the players folder itself a link
  // the link only: on Windows a junction goes with rmdir (rmSync says EISDIR, unlink EPERM) and its target stays
  if (process.platform === "win32") fs.rmdirSync(b.slot());
  else fs.unlinkSync(b.slot());
  assert.equal(fs.readFileSync(path.join(elsewhere, "keep.txt"), "utf8"), "mine");
  fs.renameSync(path.join(b.root, "players"), path.join(b.root, "players-real"));
  fs.symlinkSync(path.join(b.root, "players-real"), path.join(b.root, "players"), "junction");
  await refused(() => b.h["players/install"](ME, { player: good }), 409, /players folder that is a link/);
});

// w9939: lothdesktop/slot2-0 on 2026-12-19 (w9938). 55 broker leases from 2026-12-14..18 whose players were long gone, and
// at 11:18Z loth2800-40792-17c16724.json (session 40b355dd, written 2026-12-14T12:56Z) made players/install refuse with 409
// "holds a running player (pid 40792)": Windows had given pid 40792 to a process WMI names no CreationDate for, and
// process.kill answered EPERM for it. The same leases here, in this test root's slot3-0.
const LOTH = "loth2800";
const AT_1118 = Date.parse("2026-12-19T11:18:00Z");
function lothLease(slot: string, name: string, pid: number, when: string, session: string): string {
  const f = path.join(slot, "leases", name);
  const t = Date.parse(when);
  put(f, JSON.stringify({ pid, host: LOTH, sandbox: "V:/ffw/sandboxes/slot2", time: t / 1000, when: when.slice(0, 19), session, broker: true }));
  fs.utimesSync(f, t / 1000, t / 1000);
  return f;
}
const leaseNames = (slot: string) => fs.readdirSync(path.join(slot, "leases")).sort();

test("w9939: a 5-day-old lease whose reused pid's start time cannot be read no longer blocks install, and every dead local lease is removed", async (t) => {
  const pids = new Map<number, boolean | "eperm">();
  const b = broker(t, {
    deps: {
      host: LOTH,
      now: () => AT_1118,
      alive: (pid) => pids.get(pid) ?? false,
      startedAt: async () => new Map(), // WMI's Where-Object { $_.CreationDate } left pid 40792 out
    },
  });
  const first = macBuild(path.join(b.sandbox, "A"));
  const second = macBuild(path.join(b.sandbox, "B"), "a different build");
  await b.h["players/install"](ME, { player: first });
  const reused = lothLease(b.slot(), "loth2800-40792-17c16724.json", 40792, "2026-12-14T12:56:00Z", "40b355dd");
  pids.set(40792, true);
  // the other leases' players are gone (their pids name nothing now)
  const gone = [
    lothLease(b.slot(), "loth2800-11872-0a1b2c3d.json", 11872, "2026-12-14T09:02:00Z", "8b595652"),
    lothLease(b.slot(), "loth2800-27340-4e5f6a7b.json", 27340, "2026-12-16T21:40:00Z", "9075c7c5"),
    lothLease(b.slot(), "loth2800-6012-8c9d0e1f.json", 6012, "2026-12-18T03:15:00Z", "6ca421dd"),
  ];
  // another computer's lease is never judged here, nor removed
  const elsewhere = path.join(b.slot(), "leases", "elsewhere.json");
  put(elsewhere, JSON.stringify({ pid: 4242, host: "hostB", session: "sx" }));
  await refused(() => b.h["players/install"](ME, { player: second }), 409, /holds a running player \(pid 4242\)/);
  assert.ok(!fs.existsSync(reused), "the reused pid's lease is removed");
  for (const f of gone) assert.ok(!fs.existsSync(f), `${path.basename(f)} is removed`);
  assert.deepEqual(leaseNames(b.slot()), ["elsewhere.json"]);
  assert.ok(b.log.some((l) => /slot3-0's lease loth2800-40792-17c16724\.json is dead: pid 40792's start time cannot be read and the lease is 118 h old; removed it \(w9939\)/.test(l)), b.log.join("\n"));
  assert.ok(b.log.some((l) => /lease loth2800-11872-0a1b2c3d\.json is dead: pid 11872 is gone; removed it/.test(l)));
  fs.rmSync(elsewhere);
  assert.equal(((await b.h["players/install"](ME, { player: second })) as { filled: boolean }).filled, true);
  // a lease within the bound whose start cannot be read still counts (a player started an hour ago, the OS not saying)
  const fresh = lothLease(b.slot(), "loth2800-5150-aa00bb11.json", 5150, "2026-12-19T10:18:00Z", "s0");
  pids.set(5150, true);
  await refused(() => b.h["players/install"](ME, { player: first }), 409, /\(pid 5150\)/);
  assert.ok(fs.existsSync(fresh));
});

test("w9939: a lease whose pid answers only EPERM counts only when its start time is read and fits", async (t) => {
  const born = new Map<number, number>();
  const answer = { fail: false };
  const b = broker(t, {
    deps: {
      host: LOTH,
      now: () => AT_1118,
      alive: (pid) => (pid === 40792 ? "eperm" : false),
      startedAt: async () => {
        if (answer.fail) throw new Error("WMI stalled");
        return born;
      },
    },
  });
  const first = macBuild(path.join(b.sandbox, "A"));
  const second = macBuild(path.join(b.sandbox, "B"), "a different build");
  await b.h["players/install"](ME, { player: first });
  const written = "2026-12-19T10:18:00Z"; // an hour old: inside the age bound, so only EPERM decides
  // its start is read and is the lease's own player's: it counts, and stays
  let f = lothLease(b.slot(), "loth2800-40792-17c16724.json", 40792, written, "40b355dd");
  born.set(40792, Date.parse(written) - 5000);
  await refused(() => b.h["players/install"](ME, { player: second }), 409, /\(pid 40792\)/);
  assert.ok(fs.existsSync(f));
  // the query leaves it out: EPERM alone is no live player
  born.clear();
  assert.equal(((await b.h["players/install"](ME, { player: second })) as { filled: boolean }).filled, true);
  assert.ok(!fs.existsSync(f));
  assert.ok(b.log.some((l) => /pid 40792 answers only EPERM and its start time cannot be read; removed it \(w9939\)/.test(l)), b.log.join("\n"));
  // the query fails: EPERM alone still is none
  f = lothLease(b.slot(), "loth2800-40792-17c16724.json", 40792, written, "40b355dd");
  answer.fail = true;
  assert.equal(((await b.h["players/install"](ME, { player: first })) as { filled: boolean }).filled, true);
  assert.ok(!fs.existsSync(f));
});

test("w9939: the lease sweep removes dead local leases in every slot, even one nobody calls about", async (t) => {
  const root = tmp(t);
  const pids = new Map<number, boolean | "eperm">([[7001, true]]);
  const log: string[] = [];
  const now = Date.parse("2026-12-19T11:18:00Z");
  const broker2 = playersBroker({
    root,
    host: LOTH,
    sandboxPath: () => undefined,
    copy: async () => undefined,
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    launch: async () => ({ refused: "not in this test" }),
    alive: (pid) => pids.get(pid) ?? false,
    startedAt: async () => new Map([[7001, Date.parse("2026-12-19T11:00:00Z")]]),
    log: (l) => log.push(l),
    now: () => now,
  });
  const s20 = path.join(root, "players", "slot2-0");
  const s21 = path.join(root, "players", "slot2-1");
  fs.mkdirSync(path.join(root, "players", "slot4-0"), { recursive: true }); // no leases/ at all
  lothLease(s20, "loth2800-40792-17c16724.json", 40792, "2026-12-14T12:56:00Z", "40b355dd");
  lothLease(s20, "loth2800-11872-0a1b2c3d.json", 11872, "2026-12-14T09:02:00Z", "8b595652");
  lothLease(s20, "loth2800-7001-99887766.json", 7001, "2026-12-19T11:00:05Z", "live0001"); // a running player's own
  put(path.join(s20, "leases", "elsewhere.json"), JSON.stringify({ pid: 4242, host: "hostB", session: "sx" }));
  put(path.join(s20, "leases", "half.json"), "{ not json"); // half-written: left for its writer
  lothLease(s21, "loth2800-27340-4e5f6a7b.json", 27340, "2026-12-16T21:40:00Z", "9075c7c5");
  assert.equal(await broker2.sweepLeases(), 3);
  assert.deepEqual(leaseNames(s20), ["elsewhere.json", "half.json", "loth2800-7001-99887766.json"]);
  assert.deepEqual(leaseNames(s21), []);
  assert.equal(await broker2.sweepLeases(), 0, "nothing left to remove");
  assert.equal(log.filter((l) => /removed it \(w9939\)/.test(l)).length, 3);
});
