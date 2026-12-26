import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  SlotCaches,
  mergeBack,
  missingSlotCaches,
  readMarker,
  sharedLockBlockers,
  slotCacheDir,
  type SharedLockSetting,
  type SlotCachesDeps,
} from "./slotCaches.ts";
import { workerCopier, type WorkerCopy } from "./workerCopy.ts";
import { makeSharedLockDirs } from "./sharedLockPaths.ts";
import { FF_LANDLOCK, writeLockArgs } from "./writeLock.ts";

/**
 * w11605: per-slot cache clones under sharedLock "on" on a Linux disk with no block clone (biscuit's ext4: 2.4 GB for each
 * new light folder). Files a tool only reads are symlinks into the seed the lock keeps read-only; what cargo unpacks by
 * itself is left out. The disk is stood in by `blockClone: () => false`, and `symLink` by fs.symlinkSync, as `cp -Rs` does.
 */

function tmp(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w11605-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const removeTree = async (dir: string) => fs.rmSync(dir, { recursive: true, force: true });
const seedDir = (root: string, ...p: string[]) => path.join(root, "cache", ...p);
const isSym = (p: string) => fs.lstatSync(p).isSymbolicLink();

function symTree(src: string, dst: string) {
  if (fs.lstatSync(src).isDirectory()) {
    fs.mkdirSync(dst);
    for (const e of fs.readdirSync(src)) symTree(path.join(src, e), path.join(dst, e));
  } else fs.symlinkSync(src, dst);
}
const fakeCopy = (refuse?: RegExp): WorkerCopy => async (src, dst, o) => {
  assert.ok(!o.hardLink, "never a hard link under on");
  if (!o.symLink) return fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  if (refuse?.test(src)) {
    fs.mkdirSync(dst);
    throw new Error("cp: cannot create symbolic link: Operation not permitted");
  }
  symTree(src, dst);
};

const BLOB = ["npm", "_cacache", "content-v2", "sha512", "ab", "cd", "blob"];
const INDEX = ["npm", "_cacache", "index-v5", "ab", "cd", "bucket"];
const CHROME = ["ms-playwright", "chromium-1140", "chrome-linux", "chrome"];
const VALIDATED = ["ms-playwright", "chromium-1140", "DEPENDENCIES_VALIDATED"];
const CRATE = ["cargo", "registry", "cache", "idx", "serde-1.0.crate"];
const CRATE_INDEX = ["cargo", "registry", "index", "idx", "config.json"];
const SRC = ["cargo", "registry", "src", "idx", "serde-1.0", "lib.rs"];
const CHECKOUT = ["cargo", "git", "checkouts", "dep", "abc", "lib.rs"];
const GIT_DB = ["cargo", "git", "db", "dep", "HEAD"];

function seeds(root: string) {
  put(seedDir(root, ...BLOB), "z".repeat(700_000));
  put(seedDir(root, ...INDEX), "appended in place");
  put(seedDir(root, ...CHROME), "c".repeat(690_000));
  put(seedDir(root, "ms-playwright", "chromium-1140", "INSTALLATION_COMPLETE"), "");
  put(seedDir(root, ...VALIDATED), "");
  put(seedDir(root, "ms-playwright", ".links", "abc"), "/some/project");
  put(seedDir(root, ...CRATE), "k".repeat(110_000));
  put(seedDir(root, ...CRATE_INDEX), "{}");
  put(seedDir(root, ...SRC), "s".repeat(500_000));
  put(seedDir(root, ...CHECKOUT), "s");
  put(seedDir(root, ...GIT_DB), "ref");
}

function keeper(t: TestContext, o: Partial<SlotCachesDeps> & { setting?: SharedLockSetting } = {}) {
  const root = o.root ?? tmp(t);
  if (!o.root) seeds(root);
  const log: string[] = [];
  const clock = { t: Date.now() };
  const caches = new SlotCaches({
    sandboxes: async () => [{ id: "slot1", idle: true }],
    copy: fakeCopy(),
    removeTree,
    now: () => clock.t,
    symLinks: true,
    blockClone: () => false,
    ...o,
    root,
    setting: o.setting ?? "on",
    log: (l) => log.push(l),
  });
  return { root, log, clock, caches, dir: slotCacheDir(root, "slot1") };
}

/** What a folder's files and links take, a link's target never counted. */
function ownBytes(p: string): number {
  const st = fs.lstatSync(p);
  return st.isDirectory() ? fs.readdirSync(p).reduce((n, e) => n + ownBytes(path.join(p, e)), 0) : st.size;
}

const links = { skip: process.platform === "win32" && "symlinks need a privilege on Windows; its clones are block clones" };

test("under on with no block clone: files a tool only reads are symlinks, the rest is copied, what cargo unpacks is left out", links, async (t) => {
  const p = keeper(t);
  const line = (await p.caches.tick())!;
  for (const f of [BLOB, CHROME, CRATE]) {
    assert.ok(isSym(path.join(p.dir, ...f)), f.join("/"));
    assert.equal(fs.readlinkSync(path.join(p.dir, ...f)), seedDir(p.root, ...f));
    assert.ok(!isSym(path.dirname(path.join(p.dir, ...f))), "the folder is the slot's own: a tool adds files there");
  }
  for (const f of [INDEX, VALIDATED, CRATE_INDEX, GIT_DB, ["ms-playwright", ".links", "abc"]])
    assert.ok(!isSym(path.join(p.dir, ...f)), `${f.join("/")} is written in place by its tool: a copy`);
  for (const f of [SRC, CHECKOUT]) assert.ok(!fs.existsSync(path.join(p.dir, ...f)), f.join("/"));
  const m = readMarker(p.dir)!;
  assert.deepEqual(m.symlinked, ["npm", "ms-playwright", "cargo"]);
  assert.equal(m.linked, undefined);
  assert.match(line, /symlinked to the read-only seed's files of npm, ms-playwright, cargo \(no block clones on this disk, w11605\)/);
  assert.doesNotMatch(line, /hard-linked/);
});

test("such a clone costs a small part of the full copy", links, async (t) => {
  const full = keeper(t, { symLinks: false });
  await full.caches.tick();
  const linked = keeper(t);
  await linked.caches.tick();
  assert.ok(ownBytes(full.dir) > 1_900_000);
  assert.ok(ownBytes(linked.dir) < 0.01 * ownBytes(full.dir), `${ownBytes(linked.dir)} of ${ownBytes(full.dir)} bytes`);
});

test("such a clone is a whole one: not missing, no reason to hold the lock off, not made again", links, async (t) => {
  const p = keeper(t);
  await p.caches.tick();
  assert.deepEqual(missingSlotCaches(p.root, "slot1", undefined, undefined, true), []);
  assert.deepEqual(sharedLockBlockers(p.root, ["slot1"]), []);
  const made = fs.lstatSync(path.join(p.dir, ...BLOB)).ino;
  await p.caches.tick();
  assert.equal(fs.lstatSync(path.join(p.dir, ...BLOB)).ino, made);
});

test("copies as before under warn, with block clones, or with symLinks unset", async (t) => {
  for (const o of [{ setting: "warn" as const }, { blockClone: () => true }, { symLinks: false }]) {
    const p = keeper(t, o);
    await p.caches.tick();
    for (const f of [BLOB, CHROME, CRATE, SRC]) assert.ok(!isSym(path.join(p.dir, ...f)), `${JSON.stringify(o)} ${f.join("/")}`);
    assert.equal(readMarker(p.dir)!.symlinked, undefined);
  }
});

test("the daily refresh turns a full copy into links, and merges back what the slot fetched, never a link", links, async (t) => {
  const before = keeper(t, { symLinks: false });
  await before.caches.tick();
  assert.ok(!isSym(path.join(before.dir, ...BLOB)));
  const p = keeper(t, { root: before.root });
  const own = path.join(p.dir, "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "own");
  put(own, "fetched by this slot");
  p.clock.t += 25 * 3600_000;
  await p.caches.tick();
  assert.ok(isSym(path.join(p.dir, ...BLOB)));
  assert.ok(isSym(own), "back from the seed as a link");
  const seeded = seedDir(p.root, "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "own");
  assert.ok(!isSym(seeded));
  assert.equal(fs.readFileSync(seeded, "utf8"), "fetched by this slot");

  const empty = path.join(tmp(t), "npm");
  fs.mkdirSync(empty);
  await mergeBack(path.join(p.dir, "npm"), empty, { files: [/^_cacache$/] }, fakeCopy(), p.clock.t + 3600_000);
  assert.ok(!fs.existsSync(path.join(empty, ...BLOB.slice(1))), "a link never goes back to a seed");
  assert.ok(fs.existsSync(path.join(empty, ...INDEX.slice(1))));
});

test("deleting in a clone, or the clone itself, leaves the seed whole", links, async (t) => {
  const p = keeper(t);
  await p.caches.tick();
  fs.rmSync(path.join(p.dir, ...BLOB));
  put(path.join(p.dir, ...BLOB), "the slot's own");
  await removeTree(p.dir);
  for (const f of [BLOB, CHROME, CRATE]) assert.ok(fs.statSync(seedDir(p.root, ...f)).size > 100_000);
});

test("a link that fails is copied instead and named", links, async (t) => {
  const p = keeper(t, { copy: fakeCopy(/content-v2$/) });
  const line = (await p.caches.tick())!;
  assert.ok(!isSym(path.join(p.dir, ...BLOB)));
  assert.equal(fs.statSync(path.join(p.dir, ...BLOB)).size, 700_000);
  assert.deepEqual(readMarker(p.dir)!.symlinked, ["ms-playwright", "cargo"]);
  assert.match(line, /copied, their link failed: npm\/.*content-v2/);
});

test("a starting worker's symlinked clones are not counted as full copies on a short disk", links, async (t) => {
  for (const symLinks of [true, false]) {
    const asked: boolean[] = [];
    const p = keeper(t, { symLinks, idleFloorMode: "on", lowDisk: () => "short", tooFull: (copies) => (asked.push(copies), undefined) });
    await p.caches.ensureStart("agent1", 1000);
    assert.deepEqual(asked, [!symLinks]);
  }
});

test("workerCopier: symLink runs cp -Rs on Linux and is refused elsewhere", async (t) => {
  const d = tmp(t);
  const ran: string[][] = [];
  const run = async (cmd: string, argv: string[]) => (ran.push([cmd, ...argv]), { code: 0, stdout: "", stderr: "" });
  await workerCopier({ platform: "linux", run, removeTree })(d, path.join(d, "x"), { links: "keep", symLink: true });
  assert.deepEqual(ran, [["cp", "-Rs", d, path.join(d, "x")]]);
  for (const platform of ["darwin", "win32"] as const)
    await assert.rejects(workerCopier({ platform, run, removeTree })(d, path.join(d, "y"), { links: "keep", symLink: true }), /symlinked copies are made on Linux only/);
});

const landlock =
  process.platform === "linux" && spawnSync("python3", [FF_LANDLOCK, "--rw", os.tmpdir(), "--", "true"], { encoding: "utf8" }).status === 0;

test("live (Linux): the real cp -Rs under the worker's lock; a write through a link is refused, the slot's own writes work, the seed is unchanged", { skip: !landlock && "needs Landlock and python3" }, async (t) => {
  const root = tmp(t);
  seeds(root);
  for (const d of ["sandboxes", "players", "seed"]) fs.mkdirSync(path.join(root, d));
  makeSharedLockDirs(root);
  const lock = writeLockArgs({ root, sharedLock: true, extra: ["/dev/null"] });
  const copy = workerCopier({
    platform: "linux",
    linuxLock: () => lock,
    run: (cmd, argv) => new Promise((resolve) => execFile(cmd, argv, (e, stdout, stderr) => resolve({ code: e ? 1 : 0, stdout, stderr }))),
    removeTree,
  });
  const p = keeper(t, { root, copy });
  const line = (await p.caches.tick())!;
  assert.deepEqual(readMarker(p.dir)!.symlinked, ["npm", "ms-playwright", "cargo"], line);
  const at = (f: string[]) => path.join(p.dir, ...f);
  const script = [
    'try() { if sh -c "$2" 2>/dev/null; then echo "$1 ok"; else echo "$1 refused"; fi; }',
    `try read "test $(wc -c < ${at(BLOB)}) = 700000"`,
    `try append-npm "echo x >> ${at(BLOB)}"`,
    `try truncate-chrome ": > ${at(CHROME)}"`,
    `try append-crate "echo x >> ${at(CRATE)}"`,
    `try append-index "echo x >> ${at(INDEX)}"`,
    `try marker "echo x > ${at(VALIDATED)}"`,
    `try add "echo x > ${at(BLOB)}-new"`,
    `try replace "echo own > ${at(BLOB)}.tmp && mv ${at(BLOB)}.tmp ${at(BLOB)}"`,
    `try delete "rm ${at(CRATE)}"`,
  ].join("\n");
  const r = spawnSync("python3", [FF_LANDLOCK, ...lock, "--", "bash", "-c", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), [
    "read ok", "append-npm refused", "truncate-chrome refused", "append-crate refused",
    "append-index ok", "marker ok", "add ok", "replace ok", "delete ok",
  ]);
  assert.equal(fs.readFileSync(at(BLOB), "utf8"), "own\n");
  assert.equal(fs.statSync(seedDir(root, ...BLOB)).size, 700_000);
  assert.equal(fs.statSync(seedDir(root, ...CHROME)).size, 690_000);
  assert.equal(fs.statSync(seedDir(root, ...CRATE)).size, 110_000);
  assert.equal(fs.readFileSync(seedDir(root, ...INDEX), "utf8"), "appended in place");
});
