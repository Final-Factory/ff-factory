import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isDeadWatchName } from "../server/fsLink.ts";
import {
  MARKER,
  QUIET_MS,
  REFRESH_MS,
  SLOT_CACHE_TOOLS,
  SlotCaches,
  idleForRefresh,
  mergeBack,
  missingSlotCaches,
  RETRY_MS,
  mergeEntries,
  okSandboxId,
  readMarker,
  sharedLockBlockers,
  sharedLockLine,
  sharedLockedFolders,
  sharedLockSetting,
  slotAuditDir,
  slotCacheDir,
  slotCacheEnv,
  watchShared,
  inSharedLocked,
  DaemonWrites,
  asDaemonWrite,
  inFolder,
  sharedEventHandler,
  DAEMON_GRACE_MS,
  DAEMON_GONE_GRACE_MS,
  DAEMON_MTIME_SLACK_MS,
  DAEMON_WINDOW_KEEP_MS,
  DAEMON_WINDOWS_MAX,
  STALE_MS,
  placesIn,
  holderList,
  busyRename,
  openHoldersAnswer,
  type SharedLockSetting,
} from "./slotCaches.ts";
import { UvCachePruner } from "./sharedCaches.ts";
import { dropOldToolsShims, lowToolsDir } from "./lowIntegrity.ts";

/**
 * w5615: per-slot tool caches and the shared-cache lock (machine/slotCaches.ts). Real folders under a temp root; copyTree and
 * removeTree are fs.cpSync and fs.rmSync, as server/proc.ts's are on a disk without block clones.
 */

function tmp(t: TestContext): string {
  const d = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "slot-caches-"),
  );
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** w10379: the pointer uv writes for an unpacked wheel; an archive none names is garbage and never goes back to the seed. */
const pointer = (uv: string, id: string) => put(path.join(uv, "wheels-v1", "pypi", id, "1.0-py3-none-any"), `archive-v0/${id}`);
const copyTree = async (src: string, dst: string) =>
  fs.cpSync(src, dst, { recursive: true });
const removeTree = async (dir: string) =>
  fs.rmSync(dir, { recursive: true, force: true });
const seedDir = (root: string, ...p: string[]) =>
  path.join(root, "cache", ...p);
const writeMarker = (
  root: string,
  sandbox: string,
  tools: string[],
  made = 1,
) => {
  const dir = slotCacheDir(root, sandbox);
  put(path.join(dir, MARKER), JSON.stringify({ v: 1, made, tools }));
  return dir;
};

// ---------------------------------------------------------------- the setting and the environment

test("sharedLockSetting passes warn, on and off, and reads anything else as off", () => {
  assert.equal(sharedLockSetting("warn"), "warn");
  assert.equal(sharedLockSetting("on"), "on");
  assert.equal(sharedLockSetting("off"), "off");
  for (const junk of [undefined, null, "", "ON", "true", 1, true, {}, ["on"]])
    assert.equal(sharedLockSetting(junk), "off");
});

test("okSandboxId takes one plain path segment and nothing that climbs", () => {
  for (const ok of ["slot3", "a", "Slot_1", "w5615.x-2"])
    assert.ok(okSandboxId(ok), ok);
  for (const bad of [
    undefined,
    "",
    ".",
    "..",
    "../x",
    "a/b",
    "a\\b",
    "a..b",
    ".hidden",
    "-x",
    "a b",
    "x".repeat(65),
  ])
    assert.ok(!okSandboxId(bad), String(bad));
});

test("slotCacheEnv: off, no root or a bad sandbox id name nothing", (t) => {
  const root = tmp(t);
  writeMarker(root, "slot3", ["uv"]);
  assert.deepEqual(slotCacheEnv(root, "slot3", "off", "linux"), {});
  assert.deepEqual(slotCacheEnv(undefined, "slot3", "warn", "linux"), {});
  for (const bad of [undefined, "", "..", "../slot3", "a..b", "a/b"]) {
    assert.deepEqual(slotCacheEnv(root, bad, "warn", "linux"), {}, String(bad));
    assert.deepEqual(slotCacheEnv(root, bad, "on", "linux"), {}, String(bad));
  }
});

test("slotCacheEnv warn: no marker names only the slot's audit folder; the shared seeds stay", (t) => {
  const root = tmp(t);
  assert.deepEqual(slotCacheEnv(root, "slot3", "warn", "linux"), {
    FF_DETERMINISM_AUDIT_DIR: slotAuditDir(root, "slot3"),
  });
  assert.equal(
    slotAuditDir(root, "slot3"),
    path.join(root, "cache", "slots", "slot3", "determinism-audit"),
  );
});

test("slotCacheEnv warn: a marked tool whose folder exists points at the clone; an unmarked or missing one does not", (t) => {
  const root = tmp(t);
  const dir = writeMarker(root, "slot3", [
    "uv",
    "pip",
    path.join("nuget", "packages"),
  ]);
  fs.mkdirSync(path.join(dir, "uv"), { recursive: true });
  fs.mkdirSync(path.join(dir, "npm"), { recursive: true }); // there, but not in the marker
  fs.mkdirSync(path.join(dir, "nuget", "packages"), { recursive: true });
  // pip is in the marker but its folder is gone
  assert.deepEqual(slotCacheEnv(root, "slot3", "warn", "linux"), {
    FF_DETERMINISM_AUDIT_DIR: slotAuditDir(root, "slot3"),
    UV_CACHE_DIR: path.join(root, "cache", "slots", "slot3", "uv"),
    NUGET_PACKAGES: path.join(
      root,
      "cache",
      "slots",
      "slot3",
      "nuget",
      "packages",
    ),
  });
  // another sandbox's marker does not count
  assert.deepEqual(Object.keys(slotCacheEnv(root, "slot4", "warn", "linux")), [
    "FF_DETERMINISM_AUDIT_DIR",
  ]);
});

test("slotCacheEnv on: every tool of the platform is named, with or without a marker", (t) => {
  const root = tmp(t);
  const want = Object.fromEntries(
    SLOT_CACHE_TOOLS.map((x) => [
      x.env,
      path.join(root, "cache", "slots", "slot3", x.dir),
    ]),
  );
  assert.deepEqual(slotCacheEnv(root, "slot3", "on", "linux"), {
    FF_DETERMINISM_AUDIT_DIR: slotAuditDir(root, "slot3"),
    ...want,
  });
  assert.equal(
    slotCacheEnv(root, "slot3", "on", "linux").UV_CACHE_DIR,
    path.join(root, "cache", "slots", "slot3", "uv"),
  );
});

test("slotCacheEnv skips a tool that is not on the platform (the tool's `platforms`)", (t) => {
  const root = tmp(t);
  const tool = SLOT_CACHE_TOOLS.find((x) => x.dir === "dotnet")!;
  const was = tool.platforms;
  tool.platforms = ["win32"];
  try {
    const dir = writeMarker(root, "slot3", ["dotnet", "uv"]);
    fs.mkdirSync(path.join(dir, "dotnet"));
    fs.mkdirSync(path.join(dir, "uv"));
    assert.equal(
      slotCacheEnv(root, "slot3", "on", "linux").DOTNET_CLI_HOME,
      undefined,
    );
    assert.equal(
      slotCacheEnv(root, "slot3", "warn", "linux").DOTNET_CLI_HOME,
      undefined,
    );
    assert.equal(
      slotCacheEnv(root, "slot3", "on", "win32").DOTNET_CLI_HOME,
      path.join(dir, "dotnet"),
    );
    assert.equal(
      slotCacheEnv(root, "slot3", "warn", "win32").DOTNET_CLI_HOME,
      path.join(dir, "dotnet"),
    );
    assert.ok(slotCacheEnv(root, "slot3", "on", "linux").UV_CACHE_DIR);
  } finally {
    tool.platforms = was;
  }
});

test("readMarker reads a whole marker and nothing half-made or foreign", (t) => {
  const dir = path.join(tmp(t), "slot");
  assert.equal(readMarker(dir), undefined);
  put(path.join(dir, MARKER), '{"v":1,"made":5,"tools":["uv"]}');
  assert.deepEqual(readMarker(dir), { v: 1, made: 5, tools: ["uv"] });
  for (const bad of [
    "",
    "{",
    '{"v":2,"made":5,"tools":[]}',
    '{"v":1,"made":"x","tools":[]}',
    '{"v":1,"made":5}',
  ]) {
    fs.writeFileSync(path.join(dir, MARKER), bad);
    assert.equal(readMarker(dir), undefined, bad);
  }
});

/** A whole clone: a marker that lists every cache, and each cache's folder. */
const wholeClone = (root: string, sandbox: string) => {
  const dir = writeMarker(root, sandbox, SLOT_CACHE_TOOLS.map((x) => x.dir));
  for (const x of SLOT_CACHE_TOOLS)
    fs.mkdirSync(path.join(dir, x.dir), { recursive: true });
  return dir;
};

// ---------------------------------------------------------------- SlotCaches: make, tick, refresh

/** A root with a seed `uv` cache (one wheel archive and one pointer) and a SlotCaches over `sandboxes`. */
function pool(
  t: TestContext,
  sandboxes: { id: string; idle: boolean }[],
  o: {
    copy?: typeof copyTree;
    refreshMs?: number;
    setting?: SharedLockSetting;
    sandboxes?: () => Promise<{ id: string; idle: boolean }[]>;
    sandboxesMs?: number;
    places?: () => Promise<{ pid: number; exe?: string; cwd?: string }[] | undefined>;
    openHolders?: (dir: string) => Promise<{ holders: string[]; unread: number } | { error: string }>;
    platform?: NodeJS.Platform;
    rename?: (from: string, to: string) => void;
  } = {},
) {
  const root = tmp(t);
  put(seedDir(root, "uv", "archive-v0", "seed1", "file"), "seed one");
  put(seedDir(root, "uv", "wheels-v1", "seedptr.json"), "{}");
  const log: string[] = [];
  const clock = { t: Date.now() };
  const caches = new SlotCaches({
    root,
    setting: o.setting ?? "warn",
    // Async, as the daemon's is (it asks switchHold per sandbox: review w6212 L4).
    sandboxes: o.sandboxes ?? (async () => sandboxes),
    sandboxesMs: o.sandboxesMs,
    copy: o.copy ?? copyTree,
    removeTree,
    log: (l) => log.push(l),
    now: () => clock.t,
    refreshMs: o.refreshMs,
    places: o.places,
    openHolders: o.openHolders,
    platform: o.platform,
    rename: o.rename,
  });
  return { root, log, clock, caches, sandboxes };
}

test("tick: an idle sandbox with no clone gets its clones from the seed and a marker", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }]);
  const line = await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  const m = readMarker(dir)!;
  assert.equal(m.made, p.clock.t);
  assert.deepEqual(
    m.tools,
    SLOT_CACHE_TOOLS.map((x) => x.dir),
    "every tool has a folder, an empty one where no seed exists",
  );
  assert.equal(
    fs.readFileSync(
      path.join(dir, "uv", "archive-v0", "seed1", "file"),
      "utf8",
    ),
    "seed one",
  );
  assert.ok(fs.existsSync(path.join(dir, "uv", "wheels-v1", "seedptr.json")));
  assert.ok(
    fs.statSync(path.join(dir, "pip")).isDirectory(),
    "no seed: an empty folder",
  );
  assert.ok(fs.statSync(path.join(dir, "nuget", "packages")).isDirectory());
  assert.ok(fs.statSync(slotAuditDir(p.root, "slot1")).isDirectory());
  assert.match(line!, /slot caches: slot1: made from the shared seed/);
  assert.match(line!, /\(w5615\)$/);
  assert.deepEqual(p.log, [line]);
  assert.deepEqual(
    fs.readdirSync(path.join(dir, "uv")).sort(),
    ["archive-v0", "wheels-v1"],
    "no .ff-new- leftovers",
  );
  // the seed is untouched, and now the environment names the clone
  assert.ok(
    fs.existsSync(seedDir(p.root, "uv", "archive-v0", "seed1", "file")),
  );
  assert.equal(
    slotCacheEnv(p.root, "slot1", "warn", "linux").UV_CACHE_DIR,
    path.join(dir, "uv"),
  );
  // nothing more to do: a second tick answers nothing
  assert.equal(await p.caches.tick(), undefined);
});

test("tick: setting off does nothing", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }], { setting: "off" });
  assert.equal(await p.caches.tick(), undefined);
  assert.equal(fs.existsSync(path.join(p.root, "cache", "slots")), false);
});

test("tick: at most one sandbox per tick, in the pool's order; a bad id is passed over", async (t) => {
  const p = pool(t, [
    { id: "../evil", idle: true },
    { id: "slot1", idle: true },
    { id: "slot2", idle: true },
  ]);
  await p.caches.tick();
  assert.ok(readMarker(slotCacheDir(p.root, "slot1")));
  assert.equal(readMarker(slotCacheDir(p.root, "slot2")), undefined);
  await p.caches.tick();
  assert.ok(readMarker(slotCacheDir(p.root, "slot2")));
  assert.deepEqual(fs.readdirSync(path.join(p.root, "cache", "slots")).sort(), [
    "slot1",
    "slot2",
  ]);
  assert.equal(p.log.length, 2);
});

test("tick: a busy sandbox is not refreshed; one with no clone yet is cloned busy or not", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: false }], { refreshMs: 1_000 });
  // No clone yet: made though busy (the seed is not written by anyone else; its clone is named from its next run on).
  await p.caches.tick();
  const first = readMarker(slotCacheDir(p.root, "slot1"))!;
  assert.ok(first);
  // Old, but busy: left alone.
  p.clock.t += 10 * REFRESH_MS;
  assert.equal(await p.caches.tick(), undefined);
  assert.equal(readMarker(slotCacheDir(p.root, "slot1"))!.made, first.made);
  // Idle at last: made again.
  p.sandboxes[0].idle = true;
  assert.match((await p.caches.tick())!, /made again/);
  assert.equal(readMarker(slotCacheDir(p.root, "slot1"))!.made, p.clock.t);
});

test("w11580: a worker that starts while a refresh copies keeps its clones; the fresh copy is dropped", async (t) => {
  for (const how of ["busy", "gone from the list", "no answer"]) {
    const list = [{ id: "slot1", idle: true }];
    let started = false;
    let copies = 0;
    const p = pool(t, list, {
      sandboxes: async () => {
        if (!started) return list;
        if (how === "no answer") throw new Error("no pool");
        return how === "busy" ? [{ id: "slot1", idle: false }] : [];
      },
      copy: async (src, dst) => {
        copies++;
        await copyTree(src, dst);
        if (refreshing) started = true;
      },
    });
    let refreshing = false;
    put(seedDir(p.root, "npm", "_cacache", "index-v5", "a"), "npm seed");
    await p.caches.tick();
    const dir = slotCacheDir(p.root, "slot1");
    for (const tool of ["uv", "npm"]) put(path.join(dir, tool, "worker"), "in use");
    p.clock.t += 2 * REFRESH_MS;
    refreshing = true;
    copies = 0;
    const line = (await p.caches.tick())!;
    for (const tool of ["uv", "npm"]) assert.ok(fs.existsSync(path.join(dir, tool, "worker")), `${how}: ${tool} was replaced under a worker`);
    assert.equal(copies, 1, `${how}: nothing more is copied once a worker is there`);
    assert.match(line, /nothing made again .*kept as it was, its sandbox is no longer idle: .*uv.*\(w11580\)/, how);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => /^\.ff-(new|old)-/.test(n)), [], how);
    // Idle again: the next daily refresh replaces them.
    started = refreshing = false;
    p.clock.t += 2 * REFRESH_MS;
    assert.match((await p.caches.tick())!, /made again/);
    assert.ok(!fs.existsSync(path.join(dir, "npm", "worker")), how);
  }
});

test("idleForRefresh: holds read once; a rejecting or never-answering holds() counts every sandbox busy (review w6281)", async () => {
  const list = [{ id: "slot1" }, { id: "slot2" }];
  let reads = 0;
  const quiet = (s: { id: string }, h: string[]) => !h.includes(s.id);
  assert.deepEqual(
    await idleForRefresh(list, async () => (reads++, ["slot2"]), quiet),
    [
      { id: "slot1", idle: true },
      { id: "slot2", idle: false },
    ],
  );
  assert.equal(reads, 1);
  // Windows' process listing throws on a non-zero exit or its 60 s timeout (machine/unity.ts): busy, not idle.
  const busy = [
    { id: "slot1", idle: false },
    { id: "slot2", idle: false },
  ];
  assert.deepEqual(await idleForRefresh(list, () => Promise.reject(new Error("listing timed out")), quiet), busy);
  assert.deepEqual(await idleForRefresh(list, () => new Promise<string[]>(() => {}), quiet, 20), busy);
});

test("tick: a sandboxes() that never answers gives up, clears busy, and the next tick runs (review w6281)", async (t) => {
  let hang = true;
  const list = [{ id: "slot1", idle: true }];
  const p = pool(t, list, {
    sandboxesMs: 20,
    sandboxes: () => (hang ? new Promise(() => {}) : Promise.resolve(list)),
  });
  assert.match((await p.caches.tick())!, /did not answer/);
  assert.equal(readMarker(slotCacheDir(p.root, "slot1")), undefined);
  hang = false;
  assert.ok(await p.caches.tick());
  assert.ok(readMarker(slotCacheDir(p.root, "slot1")));
});

test("tick: a clone younger than refreshMs is left, an older idle one is made again", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }]);
  await p.caches.tick();
  p.clock.t += REFRESH_MS - 1_000;
  assert.equal(await p.caches.tick(), undefined);
  p.clock.t += 2_000;
  assert.match(
    (await p.caches.tick())!,
    /slot1: made again from the shared seed/,
  );
});

test("w8448: a refresh leaves a clone a process runs from as it was, names the process, and is no failure", async (t) => {
  let held = true;
  let reads = 0;
  const p = pool(t, [{ id: "slot1", idle: true }], {
    places: async () => {
      reads++;
      const uv = path.join(slotCacheDir(p.root, "slot1"), "uv");
      return held ? [{ pid: 42, exe: path.join(uv, "bin", "cargo") }, { pid: 7, exe: "/usr/bin/node" }] : [];
    },
  });
  await p.caches.tick();
  const mine = path.join(slotCacheDir(p.root, "slot1"), "uv", "mine");
  put(mine, "in use");
  p.clock.t += REFRESH_MS + 1_000;
  reads = 0;
  const line = (await p.caches.tick())!;
  assert.equal(reads, 1, "the process list is read once per refresh");
  assert.match(line, /made again from the shared seed in [\d.]+ s \((?!uv)/, "the kept clone is not listed as made again");
  assert.match(line, /kept as it was, in use: uv \(in use by pid 42 [^)]*cargo\); tried again at the next daily refresh \(w8448\)/);
  assert.doesNotMatch(line, /pid 7|failed|60 min/);
  assert.equal(fs.readFileSync(mine, "utf8"), "in use", "the clone in use is not replaced");
  assert.ok(readMarker(slotCacheDir(p.root, "slot1"))!.tools.includes("uv"));
  held = false;
  p.clock.t += REFRESH_MS + 1_000;
  assert.doesNotMatch((await p.caches.tick())!, /in use/);
  assert.equal(fs.existsSync(mine), false, "replaced once nothing runs from it");
});

/** A rename that refuses with `code` the move of slot1's uv clone aside (`which` "old") or of the fresh copy in ("new"). */
const refuse = (code: string, which: "old" | "new" = "old") => (from: string, to: string) => {
  const hit = which === "old" ? path.basename(to) === ".ff-old-uv" : path.basename(from) === ".ff-new-uv";
  if (hit) throw Object.assign(new Error(`${code}: operation not permitted, rename '${from}' -> '${to}'`), { code });
  fs.renameSync(from, to);
};

test("w8448: on Windows a rename refused with EPERM keeps the clone, says what was looked at, and is no failure", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }], {
    platform: "win32",
    rename: refuse("EPERM"),
    places: async () => [{ pid: 9, exe: "C:/rust/cargo.exe" }],
    openHolders: async () => ({ holders: [], unread: 0 }),
  });
  await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  put(path.join(dir, "uv", "mine"), "in use");
  p.clock.t += REFRESH_MS + 1_000;
  const line = (await p.caches.tick())!;
  assert.match(line, /kept as it was, the OS refused to move it aside: uv \(EPERM renaming it; no process found running its program in it, and no process below Medium integrity found holding a file in it open; a process not looked at \(antivirus, an indexer, one at Medium integrity or above\) may hold a file in it open, or its permissions refuse the rename\); tried again at the next daily refresh/);
  assert.doesNotMatch(line, /failed|60 min|in use/, "nothing was found holding it: it is not said to be in use");
  assert.equal(fs.readFileSync(path.join(dir, "uv", "mine"), "utf8"), "in use");
  assert.equal(fs.existsSync(path.join(dir, ".ff-new-uv")), false, "the fresh copy is dropped");
  assert.equal(fs.existsSync(path.join(dir, ".ff-old-uv")), false);
  p.clock.t += RETRY_MS + 1_000;
  assert.equal(await p.caches.tick(), undefined, "not tried again before the next daily refresh");
});

test("w8448: on Windows the open-file finder names who holds a refused clone (EPERM or EBUSY), and says what it could not read", async (t) => {
  for (const code of ["EPERM", "EBUSY"]) {
    // pid 6 shows in the process list only once the rename was refused (it started after the check before the copy), and
    // the finder names it too: it is named once, by its program's path.
    let refusedYet = false;
    const refusing = refuse(code);
    const p = pool(t, [{ id: "slot1", idle: true }], {
      platform: "win32",
      rename: (from, to) => {
        try {
          refusing(from, to);
        } catch (e) {
          refusedYet = true;
          throw e;
        }
      },
      places: async () => (refusedYet ? [{ pid: 6, exe: path.join(slotCacheDir(p.root, "slot1"), "uv", "bin", "cargo.exe") }] : []),
      openHolders: async () => ({ holders: ["pid 5 rust-analyzer", "pid 6 cargo"], unread: 2 }),
    });
    await p.caches.tick();
    p.clock.t += REFRESH_MS + 1_000;
    assert.match((await p.caches.tick())!, new RegExp(`in use: uv \\(${code} renaming it; in use by pid 6 [^,]*cargo\\.exe, pid 5 rust-analyzer; 2 processes below Medium integrity could not be read\\)`));
  }
  const q = pool(t, [{ id: "slot1", idle: true }], {
    platform: "win32",
    rename: refuse("EPERM"),
    places: async () => undefined,
    openHolders: async () => ({ error: "1: Add-Type failed" }),
  });
  await q.caches.tick();
  q.clock.t += REFRESH_MS + 1_000;
  assert.match((await q.caches.tick())!, /the OS refused to move it aside: uv \(EPERM renaming it; the process list could not be read, and the open files could not be read \(1: Add-Type failed\); a process not looked at/);
});

test("w8448: on Windows a fresh copy whose rename in is refused puts the old clone back and drops the copy", async (t) => {
  let on = false;
  const refusing = refuse("EPERM", "new");
  const p = pool(t, [{ id: "slot1", idle: true }], {
    platform: "win32",
    rename: (from, to) => (on ? refusing(from, to) : fs.renameSync(from, to)),
    places: async () => [],
  });
  await p.caches.tick();
  on = true;
  const dir = slotCacheDir(p.root, "slot1");
  put(path.join(dir, "uv", "mine"), "old clone");
  p.clock.t += REFRESH_MS + 1_000;
  const line = (await p.caches.tick())!;
  assert.match(line, /kept as it was, its fresh copy could not be renamed in: uv \(EPERM renaming it/);
  assert.doesNotMatch(line, /failed/);
  assert.equal(fs.readFileSync(path.join(dir, "uv", "mine"), "utf8"), "old clone");
  assert.deepEqual(fs.readdirSync(dir).filter((n) => /^\.ff-(new|old)-/.test(n)), []);
});

test("w8448: on macOS and Linux EPERM is a real failure, not a clone in use; any other error fails as before", async (t) => {
  for (const [platform, code] of [["linux", "EPERM"], ["darwin", "EACCES"], ["win32", "EACCES"], ["win32", "ENOSPC"]] as const) {
    const p = pool(t, [{ id: "slot1", idle: true }], { platform, rename: refuse(code), places: async () => [] });
    await p.caches.tick();
    p.clock.t += REFRESH_MS + 1_000;
    const line = (await p.caches.tick())!;
    assert.match(line, new RegExp(`failed: uv \\(${code}`), `${platform} ${code}`);
    assert.doesNotMatch(line, /in use/);
  }
});

test("w8448: a held clone still gives its new entries to the seed, and what an earlier pass left is removed", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }], {
    places: async () => [{ pid: 42, exe: path.join(slotCacheDir(p.root, "slot1"), "uv", "bin", "cargo") }],
  });
  await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  put(path.join(dir, "uv", "archive-v0", "shared", "f"), "from slot1");
  pointer(path.join(dir, "uv"), "shared");
  put(path.join(dir, ".ff-new-uv", "x"));
  put(path.join(dir, ".ff-old-uv", "x"));
  p.clock.t += REFRESH_MS + QUIET_MS + 1_000;
  const line = (await p.caches.tick())!;
  assert.match(line, /kept as it was, in use: uv \(in use by pid 42 /);
  assert.match(line, /[1-9]\d* new entr(y|ies) merged back first/);
  assert.equal(fs.readFileSync(seedDir(p.root, "uv", "archive-v0", "shared", "f"), "utf8"), "from slot1");
  assert.deepEqual(fs.readdirSync(dir).filter((n) => /^\.ff-(new|old)-/.test(n)), []);
});

test("w8448: a leftover .ff-old- folder that could not be removed is a failure, never a clone in use", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }], {
    platform: "win32",
    places: async () => [],
    // Windows refuses a rename onto an existing folder with EPERM
    rename: (from, to) => {
      if (fs.existsSync(to)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
      fs.renameSync(from, to);
    },
  });
  await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  put(path.join(dir, ".ff-old-uv", "x"));
  (p.caches as unknown as { d: { removeTree: (d: string) => Promise<void> } }).d.removeTree = async (d) => {
    if (path.basename(d) !== ".ff-old-uv") fs.rmSync(d, { recursive: true, force: true });
  };
  p.clock.t += REFRESH_MS + 1_000;
  const line = (await p.caches.tick())!;
  assert.match(line, /failed: uv \(\.ff-old-uv, left by an earlier pass, could not be removed\)/);
  assert.doesNotMatch(line, /refused|in use/);
  assert.ok(fs.existsSync(path.join(dir, "uv")), "the clone stays");
});

test("w8448: a stuck .ff-old- folder does not stop a missing clone being made", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }], { platform: "win32", places: async () => [] });
  await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  fs.rmSync(path.join(dir, "uv"), { recursive: true, force: true });
  put(path.join(dir, ".ff-old-uv", "x"));
  (p.caches as unknown as { d: { removeTree: (d: string) => Promise<void> } }).d.removeTree = async (d) => {
    if (path.basename(d) !== ".ff-old-uv") fs.rmSync(d, { recursive: true, force: true });
  };
  p.clock.t += 60_000;
  const line = (await p.caches.tick())!;
  assert.doesNotMatch(line, /failed/);
  assert.ok(fs.existsSync(path.join(dir, "uv")), "the clone is made");
});

test("w8448: off Windows, a process found in a clone whose rename got EBUSY is named but not called the cause", async (t) => {
  let refusedYet = false;
  const refusing = refuse("EBUSY");
  const p = pool(t, [{ id: "slot1", idle: true }], {
    platform: "linux",
    rename: (from, to) => {
      try {
        refusing(from, to);
      } catch (e) {
        refusedYet = true;
        throw e;
      }
    },
    places: async () => (refusedYet ? [{ pid: 8, exe: "/bin/sh", cwd: path.join(slotCacheDir(p.root, "slot1"), "uv") }] : []),
  });
  await p.caches.tick();
  p.clock.t += REFRESH_MS + 1_000;
  const line = (await p.caches.tick())!;
  assert.match(line, /the OS refused to move it aside: uv \(EBUSY renaming it; a process runs from it \(pid 8 \/bin\/sh \(working in [^)]*\)\); it or a folder in it may be a mount point\)/);
  assert.doesNotMatch(line, /in use/);
});

test("w8448: openHoldersAnswer reads the finder's holders and unread count, and says why a read failed", () => {
  const parse = (out: string) => (/^read /m.test(out) ? [{ pid: 3, name: "cargo" }, { pid: 3, name: "cargo" }, { pid: 4, name: "rustc" }] : undefined);
  assert.deepEqual(openHoldersAnswer({ code: 0, stdout: "read low=4 handles=900 unread=1\n", stderr: "" }, parse), {
    holders: ["pid 3 cargo", "pid 4 rustc"],
    unread: 1,
  });
  assert.deepEqual(openHoldersAnswer({ code: 0, stdout: "half an answer", stderr: "" }, parse), { error: "0: half an answer" });
  assert.deepEqual(openHoldersAnswer({ code: 1, stdout: "", stderr: "Add-Type:\n  failed" }, parse), { error: "1: Add-Type: failed" });
  assert.deepEqual(openHoldersAnswer({ code: -1, stdout: "", stderr: "Command failed: powershell.exe AAAA=", timedOut: true }, parse), {
    error: "it did not answer in time",
  });
});

test("w8448: on macOS and Linux EBUSY keeps the clone and names a mount point, not an open file", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }], { platform: "linux", rename: refuse("EBUSY"), places: async () => [] });
  await p.caches.tick();
  p.clock.t += REFRESH_MS + 1_000;
  assert.match((await p.caches.tick())!, /the OS refused to move it aside: uv \(EBUSY renaming it; no process of this user found running its program or working in it; it or a folder in it may be a mount point\)/);
});

test("w8448: placesIn names the processes whose executable or working folder is in the folder, and no look-alike", () => {
  const d = path.resolve("/r/slots/a1/cargo");
  const exe = path.join(d, "bin", "cargo");
  const cwd = path.join(d, "registry");
  assert.deepEqual(
    placesIn(d, [
      { pid: 1, exe },
      { pid: 2, exe: "/usr/bin/x", cwd },
      { pid: 3, exe: `${d}-other/bin/cargo` },
      { pid: 4, exe: "/usr/bin/y", cwd: "/r" },
    ]),
    [`pid 1 ${exe}`, `pid 2 /usr/bin/x (working in ${cwd})`],
  );
  assert.equal(holderList(["a", "b", "c", "d", "e", "f", "g"]), "a, b, c, d, e and 2 more");
  assert.equal(busyRename("EPERM", "win32"), true);
  assert.equal(busyRename("EPERM", "linux"), false);
  assert.equal(busyRename("EACCES", "win32"), false);
  assert.equal(busyRename("EBUSY", "darwin"), true);
});

test("refresh: the new archive and pointer go back to the seed first; an existing seed entry is never overwritten", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }]);
  await p.caches.tick();
  const clone = path.join(slotCacheDir(p.root, "slot1"), "uv");
  put(path.join(clone, "archive-v0", "newhash", "wheel.bin"), "new wheel");
  pointer(clone, "newhash");
  put(path.join(clone, "wheels-v1", "new.json"), '{"new":1}');
  put(path.join(clone, "archive-v0", "seed1", "file"), "the slot changed it"); // the seed has seed1: kept as it is
  put(path.join(clone, "wheels-v1", "seedptr.json"), '{"changed":1}');
  put(path.join(clone, "environments-v1", "venv", "bin"), "in place"); // not content-addressed: stays in the clone
  put(path.join(clone, "simple-v1", "idx"), "index");
  p.clock.t += REFRESH_MS + QUIET_MS + 1_000; // the real mtimes are long past the quiet time
  const line = (await p.caches.tick())!;
  assert.match(line, /slot1: made again from the shared seed/);
  assert.match(line, /3 new entries merged back first/);
  const seed = seedDir(p.root, "uv");
  assert.equal(
    fs.readFileSync(
      path.join(seed, "archive-v0", "newhash", "wheel.bin"),
      "utf8",
    ),
    "new wheel",
  );
  assert.equal(
    fs.readFileSync(path.join(seed, "wheels-v1", "new.json"), "utf8"),
    '{"new":1}',
  );
  assert.equal(
    fs.readFileSync(path.join(seed, "archive-v0", "seed1", "file"), "utf8"),
    "seed one",
    "never overwritten",
  );
  assert.equal(
    fs.readFileSync(path.join(seed, "wheels-v1", "seedptr.json"), "utf8"),
    "{}",
    "never overwritten",
  );
  assert.ok(!fs.existsSync(path.join(seed, "environments-v1")));
  assert.ok(!fs.existsSync(path.join(seed, "simple-v1")));
  assert.deepEqual(
    fs.readdirSync(path.join(seed, "archive-v0")).sort(),
    ["newhash", "seed1"],
    "no .ff-merge- leftovers",
  );
  // The clone is made again from the seed: it has what any slot downloaded, and not its own in-place files.
  assert.equal(
    fs.readFileSync(
      path.join(clone, "archive-v0", "newhash", "wheel.bin"),
      "utf8",
    ),
    "new wheel",
  );
  assert.equal(
    fs.readFileSync(path.join(clone, "archive-v0", "seed1", "file"), "utf8"),
    "seed one",
  );
  assert.ok(!fs.existsSync(path.join(clone, "environments-v1")));
  assert.equal(readMarker(slotCacheDir(p.root, "slot1"))!.made, p.clock.t);
  assert.deepEqual(
    fs
      .readdirSync(slotCacheDir(p.root, "slot1"))
      .filter((n) => /^\.ff-(old|new)-/.test(n)),
    [],
    "no .ff-old- or .ff-new- leftovers",
  );
});

test("refresh: what a slot downloaded reaches the next slot made from the seed", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }]);
  await p.caches.tick();
  put(
    path.join(slotCacheDir(p.root, "slot1"), "uv", "archive-v0", "shared", "f"),
    "from slot1",
  );
  pointer(path.join(slotCacheDir(p.root, "slot1"), "uv"), "shared");
  p.clock.t += REFRESH_MS + QUIET_MS + 1_000;
  await p.caches.tick();
  p.sandboxes.push({ id: "slot2", idle: true });
  await p.caches.tick();
  assert.equal(
    fs.readFileSync(
      path.join(
        slotCacheDir(p.root, "slot2"),
        "uv",
        "archive-v0",
        "shared",
        "f",
      ),
      "utf8",
    ),
    "from slot1",
  );
});

test("refresh: an entry touched within the quiet time is left in the clone, one older goes back", async (t) => {
  // refreshMs 1 s so the refresh runs at once; `now` is real time, so the files written now are inside QUIET_MS.
  const p = pool(t, [{ id: "slot1", idle: true }], { refreshMs: 1_000 });
  p.clock.t = Date.now() - 10_000;
  await p.caches.tick();
  const clone = path.join(slotCacheDir(p.root, "slot1"), "uv");
  put(path.join(clone, "archive-v0", "fresh", "f"), "being written");
  put(path.join(clone, "archive-v0", "settled", "f"), "done");
  const long = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(clone, "archive-v0", "settled"), long, long);
  for (const id of ["fresh", "settled"]) {
    pointer(clone, id);
    fs.utimesSync(path.join(clone, "wheels-v1", "pypi", id, "1.0-py3-none-any"), long, long);
  }
  p.clock.t = Date.now();
  const line = (await p.caches.tick())!;
  assert.match(line, /2 new entries merged back first/);
  const seed = seedDir(p.root, "uv", "archive-v0");
  assert.ok(fs.existsSync(path.join(seed, "settled", "f")));
  assert.ok(!fs.existsSync(path.join(seed, "fresh")));
});

test("refresh: NuGet merges a package version only once .nupkg.metadata is there, and Playwright a revision with INSTALLATION_COMPLETE", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }]);
  await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  put(
    path.join(dir, "nuget", "packages", "pkg.a", "1.0.0", ".nupkg.metadata"),
    "{}",
  );
  put(path.join(dir, "nuget", "packages", "pkg.a", "1.0.0", "lib.dll"), "dll");
  put(path.join(dir, "nuget", "packages", "pkg.a", "2.0.0", "lib.dll"), "half"); // no metadata yet
  put(
    path.join(dir, "nuget", "packages", ".tools", "1.0.0", ".nupkg.metadata"),
    "{}",
  ); // a dot folder: not a package id
  put(
    path.join(dir, "ms-playwright", "chromium-1200", "INSTALLATION_COMPLETE"),
    "",
  );
  put(path.join(dir, "ms-playwright", "chromium-1200", "chrome"), "bin");
  put(path.join(dir, "ms-playwright", "firefox-9", "chrome"), "half");
  put(path.join(dir, "dotnet", "sentinel"), "the slot's own"); // a tool home: never merged
  put(path.join(dir, "pip", "http-v2", "a", "b"), "cached");
  put(path.join(dir, "pip", "selfcheck", "x"), "not named by a hash");
  put(
    path.join(dir, "npm", "_cacache", "content-v2", "sha512", "ab", "cd"),
    "blob",
  );
  put(path.join(dir, "npm", "_cacache", "tmp", "part.tmp"), "half");
  p.clock.t += REFRESH_MS + QUIET_MS + 1_000;
  await p.caches.tick();
  const c = (...x: string[]) => seedDir(p.root, ...x);
  assert.equal(
    fs.readFileSync(
      c("nuget", "packages", "pkg.a", "1.0.0", "lib.dll"),
      "utf8",
    ),
    "dll",
  );
  assert.ok(!fs.existsSync(c("nuget", "packages", "pkg.a", "2.0.0")));
  assert.ok(!fs.existsSync(c("nuget", "packages", ".tools")));
  assert.equal(
    fs.readFileSync(c("ms-playwright", "chromium-1200", "chrome"), "utf8"),
    "bin",
  );
  assert.ok(!fs.existsSync(c("ms-playwright", "firefox-9")));
  assert.ok(!fs.existsSync(c("dotnet", "sentinel")));
  assert.equal(
    fs.readFileSync(c("pip", "http-v2", "a", "b"), "utf8"),
    "cached",
  );
  assert.ok(!fs.existsSync(c("pip", "selfcheck")));
  assert.equal(
    fs.readFileSync(
      c("npm", "_cacache", "content-v2", "sha512", "ab", "cd"),
      "utf8",
    ),
    "blob",
  );
  assert.ok(
    !fs.existsSync(c("npm", "_cacache", "tmp", "part.tmp")),
    "a .tmp file is never an entry",
  );
});

test("make: a tool whose copy fails is named in the line and left out of the marker; the others are made", async (t) => {
  const failing: typeof copyTree = async (src, dst) => {
    if (src.endsWith(path.join("cache", "uv")))
      throw new Error("disk full\nmore");
    fs.cpSync(src, dst, { recursive: true });
  };
  const p = pool(t, [{ id: "slot1", idle: true }], { copy: failing });
  const line = (await p.caches.tick())!;
  assert.match(line, /failed: uv \(disk full\)/);
  const m = readMarker(slotCacheDir(p.root, "slot1"))!;
  assert.ok(!m.tools.includes("uv"));
  assert.ok(m.tools.includes("pip"));
  assert.ok(!fs.existsSync(path.join(slotCacheDir(p.root, "slot1"), "uv")));
  assert.deepEqual(
    fs
      .readdirSync(slotCacheDir(p.root, "slot1"))
      .filter((n) => n.startsWith(".ff-new")),
    [],
  );
  // not in the marker: warn keeps naming the shared seed for uv
  assert.equal(
    slotCacheEnv(p.root, "slot1", "warn", "linux").UV_CACHE_DIR,
    undefined,
  );
});

test("mergeEntries and mergeBack: the rule picks the entries, and a copy that throws is not renamed in", async (t) => {
  const root = tmp(t);
  const clone = path.join(root, "clone");
  const seed = path.join(root, "seed");
  fs.mkdirSync(seed); // make() makes the seed folder and checks it before it merges
  put(path.join(clone, "archive-v0", "h1", "f"));
  put(path.join(clone, "archive-v0", "h2", "f"));
  put(path.join(clone, "archive-v0", ".ff-merge-1-h3", "f"));
  put(path.join(clone, "archive-v0", "loose-file"));
  put(path.join(clone, MARKER), "{}");
  const rule = { dirs: [{ top: /^archive-v\d+$/, depth: 1 }] };
  const now = Date.now() + 3600_000;
  assert.deepEqual(
    mergeEntries(clone, rule, now)
      .map((e) => e.rel)
      .sort(),
    [path.join("archive-v0", "h1"), path.join("archive-v0", "h2")],
  );
  assert.deepEqual(
    mergeEntries(clone, rule, Date.now()),
    [],
    "all inside the quiet time",
  );
  let calls = 0;
  const flaky: typeof copyTree = async (s, d) => {
    if (++calls === 1) {
      fs.mkdirSync(d);
      throw new Error("boom");
    }
    fs.cpSync(s, d, { recursive: true });
  };
  assert.equal(await mergeBack(clone, seed, rule, flaky, now), 1);
  assert.deepEqual(
    fs.readdirSync(path.join(seed, "archive-v0")),
    ["h2"],
    "the failed copy left nothing, not even its temp folder",
  );
});

test("w6212 L3/B2: merge-back never replaces a seed file and writes nothing through a link in the seed", async (t) => {
  const root = tmp(t);
  const clone = path.join(root, "clone");
  const seed = path.join(root, "seed");
  const rule = { dirs: [{ top: /^archive-v\d+$/, depth: 1 }], files: [/^wheels-v\d+\/[^/]+\.whl$/] };
  put(path.join(clone, "archive-v0", "h1", "f"), "new");
  put(path.join(clone, "wheels-v0", "a.whl"), "new");
  put(path.join(seed, "wheels-v0", "a.whl"), "old");
  // the seed's archive-v0 is a link to a folder elsewhere: nothing lands there
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(seed, "archive-v0"), "junction");
  const now = Date.now() + 3600_000;
  await mergeBack(clone, seed, rule as never, copyTree, now);
  assert.equal(fs.readFileSync(path.join(seed, "wheels-v0", "a.whl"), "utf8"), "old");
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

// ---------------------------------------------------------------- the lock: folders, blockers, line

test("sharedLockedFolders: the cache seeds (cargo too since w5616), players, seed and tools; never the slots or tool homes", () => {
  const root = path.join(path.sep, "w");
  const f = sharedLockedFolders(root);
  for (const x of SLOT_CACHE_TOOLS)
    assert.ok(f.includes(path.join(root, "cache", x.dir)), x.dir);
  for (const x of ["players", "seed", "tools"])
    assert.ok(f.includes(path.join(root, x)), x);
  assert.ok(f.includes(path.join(root, "cache", "nuget", "packages")));
  assert.ok(!f.some((x) => x.split(path.sep).includes("slots")));
  assert.ok(f.includes(path.join(root, "cache", "cargo")), "cargo is a seed (w5616)");
  for (const x of ["uv-tools", "uv-bin", "xdg"])
    assert.ok(!f.includes(path.join(root, "cache", x)), x);
  assert.ok(!f.includes(path.join(root, "cache")));
});

test("sharedLockBlockers: no root is one blocker; a sandbox with no marker is named; all marked is none", (t) => {
  assert.deepEqual(sharedLockBlockers(undefined, ["slot1"]), [
    "this install has no worker root",
  ]);
  const root = tmp(t);
  assert.deepEqual(sharedLockBlockers(root, []), []);
  const two = sharedLockBlockers(root, ["slot1", "slot2"]);
  assert.equal(two.length, 1);
  assert.match(
    two[0],
    /^sandboxes slot1, slot2 without their own cache clones/,
  );
  wholeClone(root, "slot1");
  const one = sharedLockBlockers(root, ["slot1", "slot2"]);
  assert.equal(one.length, 1);
  assert.match(one[0], /^sandbox slot2 without their own cache clones/);
  assert.ok(!one[0].includes("slot1"));
  wholeClone(root, "slot2");
  assert.deepEqual(sharedLockBlockers(root, ["slot1", "slot2"]), []);
  assert.deepEqual(
    sharedLockBlockers(root, ["slot1", "../x"]),
    [],
    "a bad id is not a sandbox",
  );
});

test("review w6374: a seed or a folder on the way that is a link holds \"on\" off, and a slot never clones through it", async (t) => {
  const kind = process.platform === "win32" ? "junction" : "dir";
  const root = tmp(t);
  const outside = path.join(root, "daemon");
  put(path.join(outside, "secret"), "daemon's");
  fs.mkdirSync(path.join(root, "cache"), { recursive: true });
  fs.symlinkSync(outside, path.join(root, "cache", "pip"), kind);
  const b = sharedLockBlockers(root, []);
  assert.equal(b.length, 1, JSON.stringify(b));
  assert.ok(b[0].startsWith(path.join(root, "cache", "pip") + " is a junction or symlink"), b[0]);
  const p = pool(t, [{ id: "slot1", idle: true }]);
  fs.symlinkSync(outside, seedDir(p.root, "pip"), kind);
  await p.caches.tick();
  const own = path.join(slotCacheDir(p.root, "slot1"), "pip");
  assert.ok(!fs.existsSync(path.join(own, "secret")), "nothing copied from where the link leads");
  assert.ok(p.log.some((l) => l.includes("not cloned from (w6374)")), JSON.stringify(p.log));
  assert.ok(fs.existsSync(path.join(slotCacheDir(p.root, "slot1"), "uv", "archive-v0", "seed1", "file")), "the other caches still cloned");
});

test('sharedLockLine: nothing for off; warn and on say w5615, and blockers hold "on" off', () => {
  assert.equal(sharedLockLine("off"), undefined);
  assert.equal(sharedLockLine("off", ["x"]), undefined);
  const warn = sharedLockLine("warn")!;
  assert.match(warn, /^shared lock: warn only \(w5615\)/);
  assert.ok(!warn.includes("would stay off"));
  assert.match(
    sharedLockLine("warn", ["slot2 has no clones"])!,
    /With "on" it would stay off: slot2 has no clones/,
  );
  assert.match(
    sharedLockLine("on")!,
    /^shared lock: on \(w5615\); the shared cache seeds, players, seed .* are read-only to sandbox workers.*Undo: shared_lock off/,
  );
  const held = sharedLockLine("on", ["slot2 has no clones"])!;
  assert.match(held, /on asked, but held off .*: slot2 has no clones/);
  assert.ok(!held.includes("read-only"));
});

// ---------------------------------------------------------------- watchShared

const until = async (ok: () => boolean, ms = 2_000) => {
  for (let t = 0; t < ms && !ok(); t += 25)
    await new Promise((r) => setTimeout(r, 25));
  return ok();
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("watchShared logs a write the daemon did not make, once, and skips .ff- names, temp files and the daemon's own writes", async (t) => {
  const folder = path.join(tmp(t), "players");
  fs.mkdirSync(path.join(folder, "sub"), { recursive: true });
  await wait(300); // macOS reports the folders' own creation to a watch started right after it
  const lines: string[] = [];
  let busy = true;
  const stop = watchShared(
    [folder, path.join(folder, "missing")],
    (l) => lines.push(l),
    { daemonBusy: () => busy },
  );
  t.after(stop);
  // The daemon's own write, a .ff- name, a temp file and a lock: no line.
  put(path.join(folder, "while-busy.txt"));
  await wait(350); // the events of the busy write arrive while it is busy and are dropped
  busy = false;
  put(path.join(folder, ".ff-thing"));
  put(path.join(folder, "x.tmp"));
  put(path.join(folder, "x.lock"));
  put(path.join(folder, "pool.lock"));
  await wait(350);
  assert.equal(lines.length, 0, lines.join("\n"));
  // A worker's write: one line naming it, once however many events it makes.
  put(path.join(folder, "planted.txt"), "a");
  assert.ok(
    await until(() => lines.some((l) => l.includes("planted.txt"))),
    "a line within 2 s",
  );
  fs.appendFileSync(path.join(folder, "planted.txt"), "b");
  put(path.join(folder, "other.txt"));
  assert.ok(await until(() => lines.some((l) => l.includes("other.txt"))));
  assert.equal(lines.filter((l) => l.includes("planted.txt")).length, 1);
  assert.match(
    lines.find((l) => l.includes("planted.txt"))!,
    /^shared lock \(warn\): .*planted\.txt changed and the daemon did not write it; .*\(w5615\)$/,
  );
  // The first level below it is watched too.
  put(path.join(folder, "sub", "inner.txt"));
  assert.ok(
    await until(() =>
      lines.some((l) => l.includes(path.join("sub", "inner.txt"))),
    ),
  );
});

test("watchShared: stop closes the watchers", async (t) => {
  const folder = tmp(t);
  const lines: string[] = [];
  const stop = watchShared([folder], (l) => lines.push(l));
  stop();
  put(path.join(folder, "after-stop.txt"));
  await wait(350);
  assert.deepEqual(lines, []);
});

// w6274: macOS delivers the daemon's own events after daemonBusy() went false (m5: slot.json 28 ms after an install).
test("sharedEventHandler: a late event just after the daemon's write is its own; a worker's write after the grace is logged", (t) => {
  const dir = tmp(t);
  put(path.join(dir, "slot.json"));
  put(path.join(dir, "planted.txt"));
  let clock = Date.now();
  const lines: string[] = [];
  const ended = clock; // the install ended now; daemonBusy() is already false
  const on = sharedEventHandler((l) => lines.push(l), {
    daemonBusy: () => false,
    lastDaemonWrite: () => ended,
    now: () => clock,
  });
  clock = ended + 28;
  on(dir, dir, "slot.json");
  clock = ended + DAEMON_GRACE_MS - 1;
  on(dir, dir, "slot.json");
  assert.deepEqual(lines, []);
  clock = ended + DAEMON_GRACE_MS + 1;
  fs.appendFileSync(path.join(dir, "planted.txt"), "y"); // a worker's write: mtime and ctime are now
  on(dir, dir, "planted.txt");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /planted\.txt changed and the daemon did not write it/);
  // A delete after the grace counts too (nothing to stat).
  on(dir, dir, "gone.txt");
  assert.equal(lines.length, 2);
});

test("sharedEventHandler: an event on an entry whose mtime and ctime predate it is no write (a clone's read)", (t) => {
  const dir = tmp(t);
  put(path.join(dir, "INSTALLATION_COMPLETE"));
  const st = fs.statSync(path.join(dir, "INSTALLATION_COMPLETE"));
  let clock = Math.max(st.mtimeMs, st.ctimeMs) + STALE_MS + 1_000;
  const lines: string[] = [];
  const on = sharedEventHandler((l) => lines.push(l), { now: () => clock });
  on(dir, dir, "INSTALLATION_COMPLETE");
  assert.deepEqual(lines, []);
  clock = Math.max(st.mtimeMs, st.ctimeMs) + 50; // just written: logged
  on(dir, dir, "INSTALLATION_COMPLETE");
  assert.equal(lines.length, 1);
});

test("sharedEventHandler: uv's random .tmp names make one line per folder an hour", (t) => {
  const root = tmp(t);
  const builds = path.join(root, "builds-v0");
  const other = path.join(root, "archive-v0");
  let clock = Date.now();
  const lines: string[] = [];
  const on = sharedEventHandler((l) => lines.push(l), { now: () => clock });
  for (const n of [".tmpAbC123", ".tmpZz9_x0", ".tmpQ7w-e1"]) on(builds, root, n);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /\.tmpAbC123 changed .*random \.tmp names in .*builds-v0 make one line an hour/);
  on(other, root, ".tmpLmN456"); // another folder: its own line
  assert.equal(lines.length, 2);
  on(builds, root, "wheel.whl"); // a plain name keeps its own key
  assert.equal(lines.length, 3);
  clock += 3600_001;
  on(builds, root, ".tmpNew999");
  assert.equal(lines.length, 4);
});

test("watchShared: the events of a daemon write that arrive after it ended are not logged; a later worker write is", async (t) => {
  const folder = path.join(tmp(t), "players");
  fs.mkdirSync(folder, { recursive: true });
  await wait(300);
  const lines: string[] = [];
  let busy = false;
  let ended = -Infinity;
  const stop = watchShared([folder], (l) => lines.push(l), {
    daemonBusy: () => busy,
    lastDaemonWrite: () => ended,
    graceMs: 600,
  });
  t.after(stop);
  busy = true;
  put(path.join(folder, "slot.json"));
  busy = false; // ends before its event is delivered, as FSEvents does on macOS
  ended = Date.now();
  await wait(350);
  assert.equal(lines.length, 0, lines.join("\n"));
  await wait(400); // past the grace
  put(path.join(folder, "planted.txt"));
  assert.ok(await until(() => lines.some((l) => l.includes("planted.txt"))));
  assert.ok(!lines.some((l) => l.includes("slot.json")), lines.join("\n"));
});

// ---------------------------------------------------------------- w6284: a half-made clone is completed

test("w6284: a clone whose copies failed is completed cache by cache, after RETRY_MS or retryNow, and says what it made", async (t) => {
  // As on LothDesktop at 02:56Z: the first tick ran before the Low node copies, so every real copy failed.
  let lowReady = false;
  const p = pool(t, [{ id: "slot1", idle: false }, { id: "slot2", idle: false }], {
    copy: async (src, dst) => {
      if (!lowReady)
        throw new Error(
          "no Low node copy to copy with; a worker's files are never copied with the daemon's rights",
        );
      await copyTree(src, dst);
    },
  });
  put(seedDir(p.root, "npm", "_cacache", "content-v2", "blob"), "npm blob");
  const dir = slotCacheDir(p.root, "slot1");
  const first = await p.caches.tick();
  assert.match(first!, /^slot caches: slot1: made from the shared seed/);
  assert.match(first!, /failed: uv \(no Low node copy.*; npm \(no Low node copy/);
  assert.match(first!, /the missing ones are tried again in 60 min/);
  const made = p.clock.t;
  assert.deepEqual(readMarker(dir)!.tools.sort(), SLOT_CACHE_TOOLS.map((x) => x.dir).filter((x) => x !== "uv" && x !== "npm").sort());
  assert.deepEqual(missingSlotCaches(p.root, "slot1").sort(), ["npm", "uv"]);

  // The start line counts it per cache: a marker is not a whole clone.
  const half = sharedLockBlockers(p.root, ["slot1"]);
  assert.deepEqual(half, [
    `sandbox slot1 lacks 2 of its ${SLOT_CACHE_TOOLS.length} cache clones (uv, npm; tried again by the daemon)`,
  ]);
  assert.match(sharedLockLine("warn", half)!, new RegExp(`With "on" it would stay off: sandbox slot1 lacks 2 of its ${SLOT_CACHE_TOOLS.length} cache clones`));

  // One failing sandbox holds back no other: the next tick goes to slot2 (it fails too, Low copies are not there yet).
  p.clock.t += 600_000;
  assert.match((await p.caches.tick())!, /^slot caches: slot2: made/);
  // Within RETRY_MS nothing is tried again.
  p.clock.t += 600_000;
  assert.equal(await p.caches.tick(), undefined);

  // The daemon makes its Low node copies and calls retryNow: slot1 is completed at once.
  lowReady = true;
  p.caches.retryNow();
  p.clock.t += 1_000;
  const done = await p.caches.tick();
  assert.match(done!, /^slot caches: slot1: completed from the shared seed in [\d.]+ s: made uv, npm; already there: pip, nuget.packages, upm, dotnet, ms-playwright, cargo \(8 of 8 caches now, w6284\) \(w5615\)$/);
  assert.equal(fs.readFileSync(path.join(dir, "npm", "_cacache", "content-v2", "blob"), "utf8"), "npm blob");
  assert.ok(fs.existsSync(path.join(dir, "uv", "archive-v0", "seed1", "file")));
  assert.deepEqual(missingSlotCaches(p.root, "slot1"), []);
  assert.equal(readMarker(dir)!.made, made, "completing keeps the first made, so the daily refresh is not put off");
  assert.equal(slotCacheEnv(p.root, "slot1", "warn", "linux").UV_CACHE_DIR, path.join(dir, "uv"));
  assert.deepEqual(sharedLockBlockers(p.root, ["slot1"]), []);

  // slot2, not cleared by retryNow's tick, is due again: it is completed at the next one.
  assert.match((await p.caches.tick())!, /^slot caches: slot2: completed .*made uv, npm/);
  assert.equal(await p.caches.tick(), undefined);
});

test("w6284: without retryNow a failed sandbox is tried again after RETRY_MS; a cache whose folder went is made again", async (t) => {
  let fail = true;
  const p = pool(t, [{ id: "slot1", idle: false }], {
    copy: async (src, dst) => {
      if (fail) throw new Error("boom");
      await copyTree(src, dst);
    },
  });
  await p.caches.tick();
  fail = false;
  p.clock.t += RETRY_MS - 1;
  assert.equal(await p.caches.tick(), undefined);
  p.clock.t += 1;
  assert.match((await p.caches.tick())!, /completed .*made uv;/);
  assert.equal(await p.caches.tick(), undefined);
  // a cache the marker lists but whose folder is gone counts as missing, and is made at the next tick
  const dir = slotCacheDir(p.root, "slot1");
  fs.rmSync(path.join(dir, "pip"), { recursive: true });
  assert.deepEqual(missingSlotCaches(p.root, "slot1"), ["pip"]);
  assert.match(sharedLockBlockers(p.root, ["slot1"])[0], new RegExp(`lacks 1 of its ${SLOT_CACHE_TOOLS.length} cache clones \\(pip;`));
  assert.match((await p.caches.tick())!, /completed .*made pip; already there: uv, npm/);
});

test("w6292 review: a sandbox whose make throws (a junction at its folder) waits RETRY_MS and holds back no other", async (t) => {
  const p = pool(t, [{ id: "slot1", idle: true }, { id: "slot2", idle: true }]);
  const elsewhere = path.join(p.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(p.root, "cache", "slots"), { recursive: true });
  fs.symlinkSync(elsewhere, slotCacheDir(p.root, "slot1"), "junction");
  const first = await p.caches.tick();
  assert.match(first!, /^slot caches: slot1: .*link or junction.*; tried again in 60 min \(w6284\)$/);
  for (let i = 0; i < 3; i++) {
    p.clock.t += 600_000;
    await p.caches.tick();
  }
  assert.ok(readMarker(slotCacheDir(p.root, "slot2")), "slot2 got its clone");
  assert.equal(p.log.filter((l) => l.startsWith("slot caches: slot1:")).length, 1, "slot1 logged once, not every tick");
  assert.deepEqual(fs.readdirSync(elsewhere), [], "nothing written through the junction");
});

test("w6292 review: retryNow while a tick runs is kept: that tick makes one more pass once it ends", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const p = pool(t, [{ id: "slot1", idle: false }], {
    copy: async (src, dst) => {
      if (calls++ === 0) {
        await gate;
        throw new Error("no Low node copy to copy with");
      }
      await copyTree(src, dst);
    },
  });
  const running = p.caches.tick();
  await new Promise((r) => setImmediate(r));
  p.caches.retryNow(); // the daemon's Low copies came while the first pass was copying
  release();
  const line = await running;
  assert.match(line!, /^slot caches: slot1: completed .*made uv;/);
  assert.deepEqual(missingSlotCaches(p.root, "slot1"), []);
  assert.equal(p.log.length, 2, "the failed pass, then the completing one");
});

// w6314: m5's hourly `uv cache prune` of the shared uv seed was logged as a worker's write (+34 ms into it, +44 ms after).
test("a uv cache prune run through `around` is the daemon's write: its events during and just after are not logged; a worker's after the grace is", async (t) => {
  const root = tmp(t);
  const uvDir = path.join(root, "cache", "uv");
  fs.mkdirSync(path.join(uvDir, "archive-v0"), { recursive: true });
  // The daemon's sharedWrite, as machine/daemon.ts has it.
  let busy = 0;
  let doneAt = -Infinity;
  const sharedWrite = async <T>(f: () => Promise<T>): Promise<T> => {
    busy++;
    try {
      return await f();
    } finally {
      busy--;
      doneAt = Date.now();
    }
  };
  let clock = Date.now();
  const lines: string[] = [];
  const on = sharedEventHandler((l) => lines.push(l), { daemonBusy: () => busy > 0, lastDaemonWrite: () => doneAt, now: () => clock });
  const gone = path.join(uvDir, "archive-v0", "aHHohnc-NRDz7QxD");
  let seenBusy = false;
  const pruner = new UvCachePruner({
    dir: uvDir,
    uv: () => "uv",
    log: () => undefined,
    around: (f) => sharedWrite(f),
    run: async (_uv, args) => {
      assert.deepEqual(args.slice(0, 3), ["--no-config", "cache", "prune"]);
      seenBusy = busy > 0;
      clock = Date.now();
      on(path.join(uvDir, "archive-v0"), uvDir, path.basename(gone)); // a delete while it runs
      return { out: "Removed 3 files (70.0MiB)" };
    },
  });
  assert.ok(inSharedLocked(root, uvDir), "the shared uv seed is a shared-lock folder");
  await pruner.maybe(false);
  assert.ok(seenBusy, "the prune ran inside sharedWrite");
  assert.equal(busy, 0);
  clock = doneAt + 44; // FSEvents' late event after the prune's own line
  on(path.join(uvDir, "archive-v0"), uvDir, "-2LDG6dWqxIVVpy0");
  assert.deepEqual(lines, []);
  clock = doneAt + DAEMON_GRACE_MS + 1; // a worker's delete after the grace still counts
  on(path.join(uvDir, "archive-v0"), uvDir, "worker-removed");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /worker-removed changed and the daemon did not write it/);
});

test("inSharedLocked: the cache seeds, players, seed and tools and what is in them; not cache/slots, the medium uv cache or a look-alike", (t) => {
  const root = tmp(t);
  assert.ok(inSharedLocked(root, path.join(root, "players")));
  assert.ok(inSharedLocked(root, path.join(root, "players", "slot2-0", "slot.json")));
  assert.ok(inSharedLocked(root, path.join(root, "cache", "uv", "archive-v0", "x")));
  assert.ok(inSharedLocked(root, path.join(root, "tools", "uv")));
  assert.ok(!inSharedLocked(root, path.join(root, "cache", "slots", "slot1", "uv")));
  assert.ok(!inSharedLocked(root, path.join(root, "players-old")));
  assert.ok(!inSharedLocked(root, path.join(root, "tmp", "x")));
});

// w6314, review w6316 finding 3: a daemon write marks only the folder it writes, so a worker's write elsewhere still counts.
test("DaemonWrites: a mark covers its folder and what is in it, during the write and the grace, and nothing else", async () => {
  let clock = 1000;
  const w = new DaemonWrites({ graceMs: DAEMON_GRACE_MS, now: () => clock });
  const root = path.resolve("/ffw");
  const uv = path.join(root, "cache", "uv");
  const end = w.begin([uv]);
  assert.ok(w.owns(path.join(uv, "archive-v0", "x")), "inside the folder, during the write");
  assert.ok(w.owns(uv));
  assert.ok(w.owns(path.join(root, "cache")), "an ancestor's event (the folder itself went) is the daemon's too");
  assert.ok(!w.owns(path.join(root, "players", "slot1", "a.txt")), "another locked folder is not covered");
  assert.ok(!w.owns(path.join(root, "cache", "uv-old", "x")), "a look-alike is not covered");
  // Nested marks of the same folder: it stays the daemon's until the last one ends.
  const end2 = w.begin([uv, uv]);
  end();
  end(); // ending twice is harmless
  assert.ok(w.owns(path.join(uv, "y")));
  end2();
  clock += DAEMON_GRACE_MS - 1;
  assert.ok(w.owns(path.join(uv, "late")), "a late event within the grace");
  clock += 1;
  assert.ok(!w.owns(path.join(uv, "late")), "after the grace a write there is a worker's");
  assert.ok(inFolder(uv, path.join(uv, "a")) && !inFolder(uv, path.join(root, "cache")) && !inFolder(uv, path.join(root, "cache", "uvx")));
});

test("sharedEventHandler with daemonOwns: a daemon write to players hides only players; a worker write to cache/uv at the same time is logged", async () => {
  let clock = 5000;
  const w = new DaemonWrites({ now: () => clock });
  const root = path.resolve("/ffw");
  const players = path.join(root, "players");
  const uv = path.join(root, "cache", "uv");
  const lines: string[] = [];
  const on = sharedEventHandler((l) => lines.push(l), { daemonOwns: (f, t) => w.owns(f, t), now: () => clock });
  await w.run([players], async () => {
    on(path.join(players, "slot1"), players, "slot.json");
    on(path.join(uv, "archive-v0"), uv, "worker-wrote");
  });
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /worker-wrote/);
});

// w5616: m5's ffu-sandboxes warn lines (2026-12-06/07) were the daemon's own takes and releases, reported 2 to 10 s after the
// run ended (past the grace), and a lock ticket's twice 16 min and over 2 h after. A change is dated by its entry, not its event.
test("DaemonWrites (w5616): an event past the grace is the daemon's when its entry changed inside the write; a gone entry's for 30 s", () => {
  let clock = 100_000;
  const w = new DaemonWrites({ now: () => clock });
  const base = path.resolve("/ffw/ffu-sandboxes");
  const state = path.join(base, "slots.json");
  const end = w.begin([state, path.join(base, ".lock-line")]);
  clock += 4_000; // the run: 100 000 to 104 000
  end();
  clock += 7_600; // m5, 03:17:53Z: slots.json logged 7.6 s after its take ended
  assert.ok(!w.owns(state, clock), "by arrival alone it is past the grace, as before");
  assert.ok(w.owns(state, clock, 103_900), "changed inside the run: the daemon's");
  assert.ok(w.owns(state, clock, 104_000 + DAEMON_GRACE_MS - 1), "changed within the grace after it");
  assert.ok(w.owns(state, clock, 100_000 - DAEMON_MTIME_SLACK_MS + 1), "a whole-second file time just before the start");
  assert.ok(!w.owns(state, clock, 104_000 + DAEMON_GRACE_MS), "changed after the grace: a worker's");
  assert.ok(!w.owns(state, clock, 100_000 - DAEMON_MTIME_SLACK_MS), "changed before the run: a worker's");
  assert.ok(!w.owns(path.join(base, "repo", "config"), clock, 103_900), "another entry of that folder is not covered");
  const ticket = path.join(base, ".lock-line", "000000000100050-0000006861-325ljr");
  assert.ok(w.owns(ticket, clock, null), "a gone ticket 7.6 s after the run");
  clock = 104_000 + DAEMON_GONE_GRACE_MS;
  assert.ok(!w.owns(ticket, clock, null), "a gone entry after the gone grace is logged");
  assert.ok(w.owns(state, clock, 103_900), "a dated one is still the daemon's");
  clock = 104_000 + DAEMON_WINDOW_KEEP_MS + 1;
  w.begin([path.join(base, "repo")])();
  assert.ok(!w.owns(state, clock + DAEMON_GRACE_MS, 103_900), "a write older than the hour kept is forgotten");
});

test("DaemonWrites (w5616): at most DAEMON_WINDOWS_MAX finished writes are remembered, the newest", () => {
  let clock = 1_000_000;
  const w = new DaemonWrites({ now: () => clock });
  const f = (i: number) => path.resolve(`/ffw/players/slot${i}`);
  for (let i = 0; i <= DAEMON_WINDOWS_MAX; i++) {
    w.begin([f(i)])();
    clock += 10;
  }
  clock += DAEMON_GRACE_MS;
  assert.ok(!w.owns(path.join(f(0), "x"), clock, 1_000_000), "the oldest was dropped");
  assert.ok(w.owns(path.join(f(1), "x"), clock, 1_000_010));
  assert.ok(w.owns(path.join(f(DAEMON_WINDOWS_MAX), "x"), clock, 1_000_000 + 10 * DAEMON_WINDOWS_MAX));
});

test("sharedEventHandler (w5616): a daemon write's event that arrives late is not logged; a worker's write after it is", async (t) => {
  const root = tmp(t);
  const base = path.join(root, "ffu-sandboxes");
  fs.mkdirSync(path.join(base, ".lock-line"), { recursive: true });
  const state = path.join(base, "slots.json");
  let clock = Date.now();
  const w = new DaemonWrites({ now: () => clock });
  const lines: string[] = [];
  const on = sharedEventHandler((l) => lines.push(l), { daemonOwns: (f, tt, changed) => w.owns(f, tt, changed), now: () => clock });
  await w.run([state, path.join(base, ".lock-line")], () => {
    fs.writeFileSync(state, "{}");
    fs.utimesSync(state, new Date(clock), new Date(clock));
  });
  clock += 7_600;
  on(base, base, "slots.json");
  on(path.join(base, ".lock-line"), base, "000000000100050-0000006861-325ljr");
  assert.deepEqual(lines, [], "the take's own slots.json and its removed ticket, 7.6 s late");
  // A worker rewrites the file after the run: its time is past the run's, so it is logged though a daemon write is recent.
  fs.utimesSync(state, new Date(clock - 500), new Date(clock - 500));
  on(base, base, "slots.json");
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /slots\.json/);
  // And a ticket gone after the gone grace is logged (its key differs from slots.json's).
  clock += DAEMON_GONE_GRACE_MS;
  on(path.join(base, ".lock-line"), base, "000000000100050-0000006861-325ljr");
  assert.equal(lines.length, 2, lines.join("\n"));
});

// w6316 finding 1: the uv warm of the shared seed writes cache/uv; run as the daemon's write, its events are not logged.
test("a uv warm of the shared seed run through asDaemonWrite is the daemon's; a warm of a folder outside the locked set is not marked", async (t) => {
  const root = tmp(t);
  let clock = Date.now();
  const w = new DaemonWrites({ now: () => clock });
  const uv = path.join(root, "cache", "uv");
  const lines: string[] = [];
  const on = sharedEventHandler((l) => lines.push(l), { daemonOwns: (f, tt) => w.owns(f, tt), now: () => clock });
  const warm = async () => {
    on(path.join(uv, "wheels-v5"), uv, "numpy.whl");
    return "warmed";
  };
  assert.equal(await asDaemonWrite(w, root, [uv], warm), "warmed");
  clock += 44;
  on(path.join(uv, "wheels-v5"), uv, "late.whl");
  assert.deepEqual(lines, []);
  let marked = false;
  await asDaemonWrite(w, root, [path.join(root, "cache", "slots", "slot1", "uv")], async () => {
    marked = w.owns(path.join(root, "cache", "slots", "slot1", "uv", "x"));
  });
  assert.ok(!marked, "a slot's own uv cache is not a shared-lock folder");
});

// w6316 finding 3: a clean-up batch marks only its locked items, not the batch's other paths or the other locked folders.
test("asDaemonWrite for a clean-up batch marks only the batch's items inside the shared-lock folders", async (t) => {
  const root = tmp(t);
  const w = new DaemonWrites();
  const slot = path.join(root, "players", "slot9-0");
  const build = path.join(root, "sandboxes", "s1", "Builds", "old");
  let seen: Record<string, boolean> = {};
  await asDaemonWrite(w, root, [slot, build], async () => {
    seen = {
      slot: w.owns(path.join(slot, "Player.exe")),
      otherSlot: w.owns(path.join(root, "players", "slot1-0", "x")),
      uv: w.owns(path.join(root, "cache", "uv", "x")),
      build: w.owns(path.join(build, "x")),
    };
  });
  assert.deepEqual(seen, { slot: true, otherSlot: false, uv: false, build: false });
  let ran = false;
  await asDaemonWrite(w, root, [build], async () => {
    ran = true;
    assert.ok(!w.owns(path.join(root, "players", "x")));
  });
  assert.ok(ran);
});

// w6322: on Windows the daemon writes under <root>/tools (the Low copies in tools/low, the drop of tools/shims); marked,
// those events are its own, and a worker's write to another tools child at the same time is still logged.
test("a daemon write under tools marks only that child: the old shims' drop and a Low copy, not tools/node", async (t) => {
  const root = tmp(t);
  const w = new DaemonWrites();
  const lines: string[] = [];
  const tools = path.join(root, "tools");
  const on = sharedEventHandler((l) => lines.push(l), { daemonOwns: (f, tt) => w.owns(f, tt) });
  const shims = path.join(tools, "shims");
  fs.mkdirSync(shims, { recursive: true });
  const removed: string[] = [];
  const timer = dropOldToolsShims(root, {
    waits: () => [],
    log: () => undefined,
    remove: (p) => {
      const end = w.begin([p]);
      try {
        on(tools, tools, "shims");
        on(path.join(tools, "node"), tools, "node.exe");
        removed.push(p);
      } finally {
        end();
      }
    },
  });
  if (timer) clearInterval(timer);
  assert.deepEqual(removed, [shims]);
  const end = w.begin([lowToolsDir(root)]);
  on(lowToolsDir(root), tools, "claude-1.exe");
  end();
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /node\.exe/);
});

test("ensure (w6393): a new light folder gets its clones at once; nothing to do answers undefined; off does nothing", async (t) => {
  const p = pool(t, []);
  const line = await p.caches.ensure("agent5");
  assert.match(line!, /slot caches: agent5: made from the shared seed/);
  const dir = slotCacheDir(p.root, "agent5");
  assert.equal(fs.readFileSync(path.join(dir, "uv", "archive-v0", "seed1", "file"), "utf8"), "seed one");
  assert.equal(await p.caches.ensure("agent5"), undefined, "a young, whole clone is left");
  assert.equal(await p.caches.ensure("../evil"), undefined);
  const off = pool(t, [], { setting: "off" });
  assert.equal(await off.caches.ensure("agent5"), undefined);
  assert.equal(fs.existsSync(path.join(off.root, "cache", "slots")), false);
});

test("ensure (w6393): a cold cache a worker filled before any clone is merged back and replaced by the seed's clone", async (t) => {
  const p = pool(t, []);
  const dir = slotCacheDir(p.root, "agent5");
  put(path.join(dir, "uv", "archive-v0", "cold1", "file"), "cold");
  pointer(path.join(dir, "uv"), "cold1");
  p.clock.t += 10 * 60_000; // past the quiet time, so the worker's entry goes back to the seed
  const line = await p.caches.ensure("agent5");
  assert.match(line!, /agent5: made again from the shared seed/);
  assert.equal(fs.readFileSync(path.join(dir, "uv", "archive-v0", "seed1", "file"), "utf8"), "seed one");
  assert.ok(fs.existsSync(seedDir(p.root, "uv", "archive-v0", "cold1", "file")), "the cold entry reached the seed");
});

test("ensure (w6393): an old clone (a deleted folder's id made again) is made again; it waits for a tick in progress", async (t) => {
  const p = pool(t, [{ id: "agent5", idle: true }]);
  await p.caches.ensure("agent5");
  p.clock.t += REFRESH_MS + 1_000;
  assert.match((await p.caches.ensure("agent5"))!, /made again/);
  // A tick and an ensure at once: the ensure waits, and the two never clone at the same time.
  const q = pool(t, [{ id: "slot1", idle: true }]);
  const [a, b] = await Promise.all([q.caches.tick(), q.caches.ensure("agent6")]);
  assert.match(a!, /slot1: made/);
  assert.match(b!, /agent6: made/);
});

test("review w6394: a folder a worker made while a first clone copied is kept, the copy dropped", async (t) => {
  const box: { root?: string } = {};
  const copy: typeof copyTree = async (src, dst) => {
    if (path.basename(dst) === ".ff-new-uv") put(path.join(slotCacheDir(box.root!, "agent5"), "uv", "mine"), "worker");
    return copyTree(src, dst);
  };
  const p = pool(t, [], { copy });
  box.root = p.root;
  const line = await p.caches.ensure("agent5");
  const uv = path.join(slotCacheDir(p.root, "agent5"), "uv");
  assert.equal(fs.readFileSync(path.join(uv, "mine"), "utf8"), "worker");
  assert.equal(fs.existsSync(path.join(uv, "archive-v0")), false, "the seed's copy did not go in over it");
  assert.match(line!, /kept the folder a worker may be using, not replaced: uv \(review w6394\)/);
  assert.ok(!fs.readdirSync(path.dirname(uv)).some((n) => /^.ff-(new|old)-/.test(n)), "no .ff-new- or .ff-old- left");
});

test("review w6394: ensure past its deadline (the create answered) replaces no folder that is there", async (t) => {
  const box: { clock?: { t: number } } = {};
  const copy: typeof copyTree = async (src, dst) => {
    box.clock!.t += 60_000; // the copy outlasts the wait
    return copyTree(src, dst);
  };
  const p = pool(t, [], { copy });
  box.clock = p.clock;
  const uv = path.join(slotCacheDir(p.root, "agent6"), "uv");
  put(path.join(uv, "cold"), "cold");
  const line = await p.caches.ensure("agent6", 30_000);
  assert.equal(fs.readFileSync(path.join(uv, "cold"), "utf8"), "cold");
  assert.match(line!, /not replaced: [^(]*uv/);
});

test("w5616 (review w7445): cargo has no merge rule, and a crate a slot downloaded never reaches the seed on a refresh", async (t) => {
  assert.equal(SLOT_CACHE_TOOLS.find((x) => x.dir === "cargo")?.merge, undefined, "cargo trusts its home: never merged back");
  const p = pool(t, [{ id: "slot1", idle: true }]);
  put(seedDir(p.root, "cargo", "registry", "cache", "seed.crate"), "seed");
  await p.caches.tick();
  const own = path.join(slotCacheDir(p.root, "slot1"), "cargo", "registry", "cache");
  assert.equal(fs.readFileSync(path.join(own, "seed.crate"), "utf8"), "seed");
  put(path.join(own, "x.crate"), "planted");
  p.clock.t += REFRESH_MS + QUIET_MS + 1_000;
  await p.caches.tick();
  assert.ok(!fs.existsSync(seedDir(p.root, "cargo", "registry", "cache", "x.crate")), "the seed never takes a slot's crate");
  assert.ok(!fs.existsSync(path.join(own, "x.crate")), "the refresh makes the clone from the seed again");
  assert.equal(fs.readFileSync(path.join(own, "seed.crate"), "utf8"), "seed");
});

test("w5616 (review w7445): a clone made before cargo joined the list does not hold \"on\" off; one lacking a merged cache still does", (t) => {
  const root = tmp(t);
  const before = SLOT_CACHE_TOOLS.map((x) => x.dir).filter((d) => d !== "cargo");
  const dir = writeMarker(root, "slot1", before);
  for (const d of before) fs.mkdirSync(path.join(dir, d), { recursive: true });
  assert.deepEqual(missingSlotCaches(root, "slot1"), ["cargo"], "cargo is still made by the next pass");
  assert.deepEqual(sharedLockBlockers(root, ["slot1"]), [], "but under on its env names the slot's own folder already");
  fs.rmSync(path.join(dir, "uv"), { recursive: true });
  const held = sharedLockBlockers(root, ["slot1"]);
  assert.equal(held.length, 1);
  assert.match(held[0], /^sandbox slot1 lacks 1 of its \d+ cache clones \(uv;/, "uv merges back: its seed is still in use");
});

test("w5616 (review w7454): only a tool with no merge rule may be a lateClone, and today those are cargo and dotnet", () => {
  for (const x of SLOT_CACHE_TOOLS) if (x.lateClone) assert.equal(x.merge, undefined, `${x.dir}: a merged cache's missing clone must hold "on" off`);
  assert.deepEqual(SLOT_CACHE_TOOLS.filter((x) => x.lateClone).map((x) => x.dir).sort(), ["cargo", "dotnet"]);
});

test("w8101: exclusive runs after the clone in progress ends, and no clone runs while it does", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const order: string[] = [];
  let begun!: () => void;
  const started = new Promise<void>((r) => (begun = r));
  const copy: typeof copyTree = async (src, dst) => {
    order.push(`copy ${path.basename(dst)} starts`);
    begun();
    await gate;
    order.push(`copy ${path.basename(dst)} ends`);
    return copyTree(src, dst);
  };
  const p = pool(t, [], { copy });
  const first = p.caches.ensure("agent5");
  // The start itself, not a fixed sleep: a busy Windows runner took over 50 ms to reach it (w11640).
  await Promise.race([started, first]);
  assert.ok(order.length > 0, "the clone started");
  const excl = p.caches.exclusive("making cache/uv anew", 60_000, async () => {
    order.push("exclusive");
    const during = p.caches.ensure("agent6", 60_000);
    await new Promise((r) => setTimeout(r, 400));
    order.push("exclusive ends");
    return { during };
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!order.includes("exclusive"), "it waits for the clone");
  release();
  await first;
  const { during } = await excl;
  assert.match((await during)!, /agent6: made/);
  assert.deepEqual(order, [
    "copy .ff-new-uv starts",
    "copy .ff-new-uv ends",
    "exclusive",
    "exclusive ends",
    "copy .ff-new-uv starts",
    "copy .ff-new-uv ends",
  ], "it waits for agent5's clone, and agent6's waits for it");
});

test("w8101: exclusive gives up after its wait while the clones' lane is still taken", async (t) => {
  let begun!: () => void;
  const started = new Promise<void>((r) => (begun = r));
  const copy: typeof copyTree = () => {
    begun();
    return new Promise(() => undefined);
  };
  const p = pool(t, [], { copy });
  await Promise.race([started, p.caches.ensure("agent5")]);
  p.clock.t += 1_000;
  let ran = false;
  const r = p.caches.exclusive("x", 500, async () => {
    ran = true;
  });
  p.clock.t += 2_000;
  await assert.rejects(r, /clones lane was still taken \(agent5: copying the uv seed\) after 1 s/);
  assert.equal(ran, false);
});

test("w8101 (Windows): the shared watch's handle on a top folder blocks renaming the locked folder until it stops", { skip: process.platform !== "win32" }, (t) => {
  const root = tmp(t);
  const uv = path.join(root, "uv");
  fs.mkdirSync(path.join(uv, "archive-v0"), { recursive: true });
  const stop = watchShared([uv], () => undefined);
  assert.throws(() => fs.renameSync(uv, `${uv}-old-1`), /EPERM/, "NTFS refuses the rename while a folder under it is open");
  stop();
  fs.renameSync(uv, `${uv}-old-1`);
  assert.ok(fs.existsSync(path.join(`${uv}-old-1`, "archive-v0")));
});

test("w8101 (w8271, m3): eachUvClone runs on each made clone's uv folder, one at a time, and on none under off", async (t) => {
  const { root, caches } = pool(t, []);
  wholeClone(root, "agent1");
  wholeClone(root, "agent2");
  // A slot folder with no marker is a clone not yet made: left alone.
  fs.mkdirSync(path.join(slotCacheDir(root, "agent3"), "uv"), { recursive: true });
  // A marked slot with no uv folder: nothing to fill.
  writeMarker(root, "agent4", ["npm"]);
  let running = 0;
  let most = 0;
  const seen: string[] = [];
  const lines = await caches.eachUvClone(async (dir, id) => {
    running++;
    most = Math.max(most, running);
    await wait(20);
    running--;
    seen.push(path.relative(root, dir));
    if (id === "agent2") throw new Error("refused");
    return `filled ${id}`;
  });
  assert.deepEqual(seen, [path.join("cache", "slots", "agent1", "uv"), path.join("cache", "slots", "agent2", "uv")]);
  assert.equal(most, 1, "one clone at a time");
  assert.equal(lines[0], "filled agent1");
  assert.match(lines[1], /^slot caches: agent2: its uv clone was not filled: refused \(w8101\)$/);
  assert.equal(lines.length, 2);

  const off = pool(t, [], { setting: "off" });
  wholeClone(off.root, "agent1");
  assert.deepEqual(await off.caches.eachUvClone(async () => "x"), []);
});

test("review w8278 3: eachUvClone says when it leaves a clone alone: cache/slots or a clone a link, a clone being pruned", async (t) => {
  const kind = process.platform === "win32" ? "junction" : "dir";
  const { root, caches } = pool(t, []);
  wholeClone(root, "agent1");
  wholeClone(root, "agent2");
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  writeMarker(root, "agent3", ["uv"]);
  fs.symlinkSync(elsewhere, path.join(slotCacheDir(root, "agent3"), "uv"), kind);
  (caches as unknown as { uvPruning?: string }).uvPruning = "agent2";
  const seen: string[] = [];
  const lines = await caches.eachUvClone(async (_dir, id) => {
    seen.push(id);
    return `filled ${id}`;
  });
  assert.deepEqual(seen, ["agent1"], "only the plain clone whose prune does not run");
  assert.equal(lines[0], "filled agent1");
  assert.match(lines[1], /^slot caches: agent2: its uv clone is being pruned, so it was not filled; .* \(w8101\)$/);
  assert.match(lines[2], /^slot caches: agent3: its uv clone .* is a link or not a plain folder from .*, so it was not filled \(w8101\)$/);
  assert.equal(lines.length, 3);

  const linked = pool(t, []);
  fs.mkdirSync(path.join(linked.root, "cache"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linked.root, "cache", "slots"), kind);
  const none: string[] = [];
  const out = await linked.caches.eachUvClone(async (_dir, id) => {
    none.push(id);
    return "x";
  });
  assert.deepEqual(none, []);
  assert.equal(out.length, 1);
  assert.match(out[0], /^slot caches: .* is a link or not a plain folder from .*, so no sandbox's uv clone was filled \(w8101\)$/);
  // No cache/slots yet: nothing to fill, nothing to say.
  assert.deepEqual(await pool(t, []).caches.eachUvClone(async () => "x"), []);
});

test("review w8278 1, 2: eachUvClone lets a waiting ensure in between clones, and takes `around` before the lane", async (t) => {
  const { root, caches } = pool(t, []);
  for (const id of ["agent1", "agent2", "agent3"]) wholeClone(root, id);
  const order: string[] = [];
  let arounds = 0;
  const sweep = caches.eachUvClone(
    async (_dir, id) => {
      order.push(id);
      await wait(400);
      return id;
    },
    undefined,
    async (g) => {
      // taken before the lane: the lane is free when `around` runs (the sweep holds no lane between clones)
      assert.equal((caches as unknown as { busy: boolean }).busy, false);
      arounds++;
      return g();
    },
  );
  await wait(100);
  const ensured = caches.ensure("agent9").then(() => order.push("ensure"));
  assert.deepEqual(await sweep, ["agent1", "agent2", "agent3"]);
  await ensured;
  assert.equal(arounds, 3);
  assert.ok(order.indexOf("ensure") < order.indexOf("agent3"), `ensure got the lane before the sweep ended: ${order.join(", ")}`);
});

test("w9694: isDeadWatchName matches Windows \\\\?\\ deleted-directory sentinel only", () => {
  assert.equal(isDeadWatchName("\\\\?\\F:\\ffw\\tools\\gh"), true);
  assert.equal(isDeadWatchName("gh"), false);
  assert.equal(isDeadWatchName("sub\\file.txt"), false);
  assert.equal(isDeadWatchName(""), false);
  assert.equal(isDeadWatchName(null), false);
  assert.equal(isDeadWatchName(undefined), false);
});

test("w9694: watchShared closes a watched subdir when it is renamed and deleted without spinning or logging \\\\?\\ paths", async (t) => {
  const folder = path.join(tmp(t), "tools");
  const sub = path.join(folder, "gh");
  const old = path.join(folder, "gh.old-1");
  fs.mkdirSync(sub, { recursive: true });
  await wait(300);
  const lines: string[] = [];
  let ownsCalls = 0;
  const stop = watchShared([folder], (l) => lines.push(l), {
    daemonOwns: () => {
      ownsCalls++;
      return false;
    },
  });
  t.after(stop);
  fs.renameSync(sub, old);
  fs.rmSync(old, { recursive: true, force: true });
  await wait(400);
  assert.equal(
    lines.some((l) => l.includes("\\?\\")),
    false,
    `must not log dead-watcher \\\\?\\ paths: ${lines.join("\n")}`,
  );
  // Before w9694 on Windows ReFS, deleting a watched subdir spun ~130k events/s forever.
  assert.ok(ownsCalls < 200, `expected watcher to stop cleanly, saw ${ownsCalls} daemonOwns calls`);
});

test("w9694: sharedEventHandler skips daemonOwns after hourly dedup hit and skips second call on active write", () => {
  let clock = 10_000;
  const lines: string[] = [];
  let ownsCalls = 0;
  let active = false;
  const on = sharedEventHandler((l) => lines.push(l), {
    now: () => clock,
    daemonOwns: (_f, _t, changed) => {
      ownsCalls++;
      return active && changed === undefined;
    },
  });
  const top = path.resolve("/ffw/tools");
  // First event for a missing file: calls daemonOwns(written, t) then daemonOwns(written, t, null), then logs.
  on(top, top, "foo.txt");
  assert.equal(lines.length, 1);
  const afterFirst = ownsCalls;
  // Repeated events for the same key within the hour must return before lstatSync + daemonOwns.
  for (let i = 0; i < 100; i++) on(top, top, "foo.txt");
  assert.equal(ownsCalls, afterFirst, "already-logged key should not call daemonOwns again");
  // Active daemon write: returns on the first (pre-lstat) daemonOwns check.
  active = true;
  const beforeActive = ownsCalls;
  on(top, top, "bar.txt");
  assert.equal(ownsCalls, beforeActive + 1, "active daemon write should return before lstatSync");
  assert.equal(lines.length, 1);
});
