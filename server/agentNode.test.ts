import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { tmpDir } from './testTmp.ts';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseHolders, holdersScript, type Holder } from './agentNodeHolders.ts';
import { AGENT_NODE, HOME_FORMS, TAILNET_FORMS, agentNodeDir, agentNodeExe, agentNodeHome, agentNodePathDir, agentNodeStamp, daemonNodeDir, daemonNodeExe, ensureAgentNode, ensureDaemonNode, handedDown, labelProblem, labelProblemOf, readProblem, agentsCannotRun, treeDiff, treeDigest, firewallCheckScript, parseFirewallCheck, type AgentNodeDeps } from './agentNode.ts';

/**
 * w1742: the agents' node lives at one fixed path per Windows worker root, so no worker unpacks its own into a session temp
 * folder (a new program path, and a Windows Firewall prompt, every session). These hold the swap with a fake download
 * and a fake tar: the folder's path never changes, a wrong download is refused, a busy folder is left alone.
 * w5839: whether the node there is the pinned one comes from its record (daemon\agent-node\record.json), checked by hashing, never by
 * running the installed node.exe.
 */

const tmp = () => tmpDir('agent-node-');
const unpackedName = AGENT_NODE.zip.replace(/\.zip$/, '');
const shaOf = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Deps whose "node.exe" is a text file holding its version, and whose tar makes the unpacked folder (node.exe, npm.cmd). */
/** The pin of the fake download's tree: what the fake tar unpacks when its node.exe says `version`. */
const pinOf = (version: string) => {
  const files = { 'node.exe': shaOf(version), 'node_modules/npm/index.js': shaOf('npm'), 'npm.cmd': shaOf('@echo npm') };
  return { exeSha256: files['node.exe'], treeSha256: treeDigest(files) };
};

/**
 * `icacls <dir> /T /C` as Windows prints it (the layout of BEAST's live tools\node, w5839): each entry's path, its first
 * access entry on the same line and the rest indented under it, a blank line between entries. Every entry inherits, save
 * the folder's own Medium label; `own` adds a line to the entries it names (a path relative to the folder, '' for it).
 */
function icaclsTree(dir: string, own: Record<string, string> = {}): string {
  const walk = (rel: string): string[] => [rel, ...(fs.statSync(path.join(dir, rel)).isDirectory() ? fs.readdirSync(path.join(dir, rel)).sort().flatMap((n) => walk(rel ? `${rel}/${n}` : n)) : [])];
  const out: string[] = [];
  for (const rel of walk('')) {
    const p = rel ? `${dir}\\${rel.replaceAll('/', '\\')}` : dir;
    const aces = ['BEAST\\rydin:(I)(F)', 'BUILTIN\\Administrators:(I)(F)', 'NT AUTHORITY\\Authenticated Users:(I)(M)', 'BUILTIN\\Users:(I)(RX)'];
    aces.push(rel ? 'Mandatory Label\\Medium Mandatory Level:(I)(NW)' : 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)');
    if (own[rel]) aces.push(own[rel]);
    out.push(`${p} ${aces[0]}`, ...aces.slice(1).map((a) => `${' '.repeat(p.length + 1)}${a}`), '');
  }
  return `${out.join('\r\n')}\r\nSuccessfully processed ${out.filter((l) => l === '').length} files; Failed processing 0 files\r\n`;
}

function fake(zipBytes: Buffer, o: { tarFails?: boolean; version?: string; pinVersion?: string; icaclsFails?: boolean; own?: Record<string, string>; homeOwn?: Record<string, string>; readOut?: string; nr?: number; lowFails?: string; held?: (Holder[] | Error)[] } = {}) {
  const said: string[] = [];
  const reads: string[][] = [];
  // Per read: whether only write access counted (the check before trust) or any handle (a refused swap).
  const modes: boolean[] = [];
  const ran: string[] = [];
  const tarInto: string[] = [];
  const d: AgentNodeDeps = {
    platform: 'win32',
    say: (l) => void said.push(l),
    download: async () => zipBytes,
    tar: 'tar',
    pin: pinOf(o.pinVersion ?? AGENT_NODE.version),
    retryMs: 0,
    account: 'TEST\\worker',
    // The Low holders: the next of `held` per read, none once it is used up.
    holders: async (dirs, m) => {
      reads.push(dirs);
      modes.push(m.writesOnly);
      const next = o.held?.shift();
      if (next instanceof Error) throw next;
      return next ?? [];
    },
    // w6865: the node run with a Low token: what failed, or nothing when it printed its version.
    lowRun: async (exe) => o.lowFails ?? (fs.existsSync(exe) ? undefined : 'no node.exe'),
    exec: async (cmd, args) => {
      ran.push(cmd);
      if (cmd === 'icacls' && args.includes('/T')) {
        // The labels `own` names are on the node there, `homeOwn` on the record's folder; what replaces them inherits alone.
        const key = path.basename(args[0]) === 'node' ? 'own' : 'homeOwn';
        const own = o[key];
        o[key] = undefined;
        let out = key === 'own' && o.readOut !== undefined ? o.readOut : icaclsTree(args[0], own);
        // w6865: the next `nr` reads of the node find the No-Read-Up the daemon's walk left on BEAST's tools\node.
        if (key === 'own' && o.nr) {
          o.nr--;
          out = out.replace('(OI)(CI)(NW)', '(OI)(CI)(NW,NR)');
        }
        return { code: 0, stdout: out, stderr: '' };
      }
      if (cmd === 'icacls') return o.icaclsFails && args[1] === '/setintegritylevel' ? { code: 5, stdout: '', stderr: 'Access is denied.' } : { code: 0, stdout: '', stderr: '' };
      if (cmd === 'tar') {
        tarInto.push(args[args.indexOf('-C') + 1]);
        if (o.tarFails) return { code: 1, stdout: '', stderr: 'bad zip' };
        const into = path.join(args[args.indexOf('-C') + 1], unpackedName);
        fs.mkdirSync(path.join(into, 'node_modules', 'npm'), { recursive: true });
        fs.writeFileSync(path.join(into, 'node.exe'), o.version ?? AGENT_NODE.version);
        fs.writeFileSync(path.join(into, 'npm.cmd'), '@echo npm');
        fs.writeFileSync(path.join(into, 'node_modules', 'npm', 'index.js'), 'npm');
        return { code: 0, stdout: '', stderr: '' };
      }
      // "<exe> --version": the fake exe's text
      return fs.existsSync(cmd) ? { code: 0, stdout: `${fs.readFileSync(cmd, 'utf8')}\n`, stderr: '' } : { code: 1, stdout: '', stderr: 'no such file' };
    },
  };
  return { d, said, ran, tarInto, o, reads, modes };
}

/** A download whose SHA-256 is the pinned one, as far as the code can tell: the pin replaced for the test. */
function pinned(bytes: Buffer, fn: () => Promise<void>) {
  const real = AGENT_NODE.sha256;
  (AGENT_NODE as { sha256: string }).sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return fn().finally(() => ((AGENT_NODE as { sha256: string }).sha256 = real));
}

test('the agent node goes to <root>/tools/node with its record, is verified on the next run, and the path stays when the version changes (w1742, w5839)', async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['node'], 'nothing left beside it but the record');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(no node\.exe there\)/);
    const rec = JSON.parse(fs.readFileSync(agentNodeStamp(root), 'utf8')) as { version: string; files: Record<string, string> };
    assert.equal(rec.version, AGENT_NODE.version);
    assert.deepEqual(Object.keys(rec.files).sort(), ['node.exe', 'node_modules/npm/index.js', 'npm.cmd']);
    assert.equal(await ensureAgentNode(root, f.d), 'current');
    assert.match(f.said.at(-1)!, /^Agent node: node verified, not swapped: .*3 files match the record/);
    // An older node there, its record of the older one: replaced in place, the same folder.
    fs.writeFileSync(agentNodeExe(root), 'v22.0.0');
    fs.writeFileSync(agentNodeStamp(root), JSON.stringify({ version: 'v22.0.0', files: { ...rec.files, 'node.exe': shaOf('v22.0.0') } }));
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['node']);
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(its record is not of the pinned v/);
  });
});

test("w7898: a node that verifies is not swapped: nothing is unpacked, renamed or read for holders after the check, and no holder is warned of", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    // A Low agent running npm holds the folder open (bash keeps the npm script open while node runs), which refuses a
    // rename: with the node verified there is no rename, so no read of what holds it open and no WARNING naming the agent
    // (w5952: the swap on every rollout warned of live agents' npm and npx on every rollout they overlapped).
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(f.tarInto.length, 1);
    const id = fs.statSync(agentNodeExe(root)).ino;
    const said = f.said.length;
    const reads = f.modes.length;
    assert.equal(await ensureAgentNode(root, f.d), 'current');
    assert.equal(f.tarInto.length, 1, 'nothing was unpacked');
    assert.equal(fs.statSync(agentNodeExe(root)).ino, id, 'node.exe is the same file: the folder was not swapped');
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['node'], 'no node.old-* beside it');
    assert.deepEqual(f.modes.slice(reads), [true], 'only the read before trust (write access) ran, never the rename retry\'s');
    assert.equal(f.said.length, said + 1);
    assert.match(f.said.at(-1)!, /^Agent node: node verified, not swapped: v[\d.]+ at .*; Low agents run it\.$/);
    assert.ok(!f.said.some((l) => /WARNING/.test(l)), f.said.join('\n'));
    assert.deepEqual(fs.readdirSync(agentNodeHome(root)).filter((n) => n.endsWith('.part')), [], 'the Low run\'s folder is gone');
  });
});

test("w7898: a node that fails its check is swapped, from the zip kept in the record's folder; a kept zip that is not the pinned one is downloaded again", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    let downloads = 0;
    f.d.download = async () => (downloads++, zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(f.tarInto.length, 1);
    const id = fs.statSync(agentNodeExe(root)).ino;
    fs.appendFileSync(path.join(agentNodeDir(root), 'npm.cmd'), ' planted');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(its files are not the recorded ones: 1 differ \(npm\.cmd\)\)/);
    assert.equal(f.tarInto.length, 2, 'a fresh copy was unpacked and put there');
    assert.notEqual(fs.statSync(agentNodeExe(root)).ino, id, 'node.exe is a new file');
    assert.equal(fs.readFileSync(path.join(agentNodeDir(root), 'npm.cmd'), 'utf8'), '@echo npm');
    assert.equal(downloads, 1, 'the kept zip was used');
    const kept = path.join(agentNodeHome(root), AGENT_NODE.zip);
    fs.writeFileSync(kept, 'a planted zip');
    fs.writeFileSync(agentNodeExe(root), 'a planted node');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(downloads, 2, 'a kept zip that is not the pinned one is not unpacked');
    assert.deepEqual(fs.readFileSync(kept), zip);
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
  });
});

test('w7898: a node that verifies against the old pin is swapped once the pin changes, then verified and kept', async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  const pin = AGENT_NODE as { version: string; exeSha256: string; treeSha256: string };
  const real = { version: pin.version, exeSha256: pin.exeSha256, treeSha256: pin.treeSha256 };
  await pinned(zip, async () => {
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(await ensureAgentNode(root, f.d), 'current', 'the old pin verifies');
    // A new daemon pins another node: the same folder, record and labels, which verified a moment ago.
    try {
      Object.assign(pin, { version: 'v99.1.0' }, pinOf('v99.1.0'));
      f.d.pin = pinOf('v99.1.0');
      assert.equal(await ensureAgentNode(root, f.d), 'installed');
      assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(its record is not of the pinned v99\.1\.0\): v99\.1\.0 at /);
      assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), 'v99.1.0');
      assert.equal(f.tarInto.length, 2);
      assert.equal(await ensureAgentNode(root, f.d), 'current', 'the new pin verifies');
      assert.equal(f.tarInto.length, 2);
    } finally {
      Object.assign(pin, real);
    }
  });
});

test('w5839: a node.exe replaced, a file added beside it or a file removed is reinstalled from the pinned download, and the installed node is never run', async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    fs.writeFileSync(agentNodeExe(root), 'a planted node');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(its files are not the recorded ones: 1 differ \(node\.exe\)\)/);
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
    fs.writeFileSync(path.join(agentNodeDir(root), 'version.dll'), 'a planted DLL');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /1 added \(version\.dll\)/);
    assert.ok(!fs.existsSync(path.join(agentNodeDir(root), 'version.dll')));
    fs.rmSync(path.join(agentNodeDir(root), 'npm.cmd'));
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /1 missing \(npm\.cmd\)/);
    assert.equal(await ensureAgentNode(root, f.d), 'current');
    assert.ok(!f.ran.includes(agentNodeExe(root)), `ran the installed node: ${f.ran.join(', ')}`);
  });
});

test('w5839: a node from before the record is always swapped, even one whose files match; a planted one, or one a planted record vouches for, is reinstalled', async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    fs.rmSync(agentNodeStamp(root));
    // The old folder carries a mark of its own: gone after the run, so the folder was swapped, not kept.
    const before = fs.readdirSync(agentNodeDir(root)).sort();
    fs.writeFileSync(path.join(agentNodeDir(root), 'mark'), '');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(no record of its install/);
    assert.deepEqual(fs.readdirSync(agentNodeDir(root)).sort(), before, 'the folder there was swapped, not kept');
    assert.ok(fs.existsSync(agentNodeStamp(root)));
    // A planted node.exe with no record.
    fs.rmSync(agentNodeStamp(root));
    fs.writeFileSync(agentNodeExe(root), 'a planted node');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(no record of its install/);
    // A planted node.exe with a planted record that names it.
    const rec = JSON.parse(fs.readFileSync(agentNodeStamp(root), 'utf8')) as { version: string; files: Record<string, string> };
    fs.writeFileSync(agentNodeExe(root), 'a planted node');
    fs.writeFileSync(agentNodeStamp(root), JSON.stringify({ ...rec, files: { ...rec.files, 'node.exe': shaOf('a planted node') } }));
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /its record is not of the pinned/);
    // The genuine node.exe, a planted DLL beside it, and a record forged to list the DLL too (w5854's first hole).
    fs.writeFileSync(path.join(agentNodeDir(root), 'version.dll'), 'a planted DLL');
    fs.writeFileSync(agentNodeStamp(root), JSON.stringify({ ...rec, files: { ...rec.files, 'version.dll': shaOf('a planted DLL') } }));
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /its record is not of the pinned/);
    assert.ok(!fs.existsSync(path.join(agentNodeDir(root), 'version.dll')));
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
    assert.equal(await ensureAgentNode(root, f.d), 'current');
    assert.ok(!f.ran.includes(agentNodeExe(root)));
  });
});

test("w5839: a junction at tools\\node is refused and a real folder put there; the folder it pointed at is left alone (w5854's second hole)", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    // A copy of the genuine folder elsewhere, and tools\node a junction to it: its record and its files match.
    const elsewhere = path.join(root, 'elsewhere');
    fs.cpSync(agentNodeDir(root), elsewhere, { recursive: true });
    fs.rmSync(agentNodeDir(root), { recursive: true });
    fs.symlinkSync(elsewhere, agentNodeDir(root), 'junction');
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(.* is a link or a file, not a folder\)/);
    const st = fs.lstatSync(agentNodeDir(root));
    assert.ok(st.isDirectory() && !st.isSymbolicLink());
    assert.ok(fs.existsSync(path.join(elsewhere, 'node.exe')), 'nothing was deleted through the junction');
    assert.equal(await ensureAgentNode(root, f.d), 'current');
  });
});

test('w5839: a staging folder a run left behind is swept, and never stops the next run', async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    fs.mkdirSync(path.join(root, 'tools', `node-${AGENT_NODE.version}.part`, 'x'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tools', `node-${AGENT_NODE.version}-123.part`), { recursive: true });
    // Another rollout's stage of the last minute is left to it (w5866's review), and goes once it is an hour old.
    const now = Date.now();
    const theirs = `node-${AGENT_NODE.version}-${now - 60_000}.part`;
    fs.mkdirSync(path.join(root, 'tools', theirs));
    assert.equal(await ensureAgentNode(root, { ...f.d, now: () => now }), 'installed');
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['node', theirs].sort());
    assert.equal(await ensureAgentNode(root, { ...f.d, now: () => now + 2 * 60 * 60_000 }), 'current', 'a node that verifies is not swapped, and the stages go all the same');
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['node']);
  });
});

test('w5839: a fresh folder that cannot be labelled Medium is not put in place, and the node there stays', async () => {
  const root = tmp();
  fs.mkdirSync(agentNodeDir(root), { recursive: true });
  fs.writeFileSync(agentNodeExe(root), 'v22.0.0');
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip, { icaclsFails: true });
    assert.equal(await ensureAgentNode(root, f.d), 'failed');
    assert.match(f.said.at(-1)!, /^WARNING: Agent node: node not reinstalled .*could not label .* Medium.*the node there stays; Low agents run it.$/);
  });
  assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), 'v22.0.0');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), ['node']);
});

test("w6068: where the account writes only through a group's Modify (BEAST's F:), it gets Full on the stage before the unpack, so the Medium label is set and every entry of the node holds it inherited", async () => {
  const root = tmp();
  fs.mkdirSync(agentNodeDir(root), { recursive: true });
  fs.writeFileSync(agentNodeExe(root), 'v22.0.0');
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    const exec = f.d.exec;
    // BEAST's ACL: icacls /setintegritylevel answers "Access is denied" (WRITE_OWNER) unless the account was given Full on
    // a folder above the path before the path was made, so the path holds it inherited (measured on BEAST, w6068).
    const granted: string[] = [];
    const own: string[] = [];
    f.d.account = 'BEAST\\rydin';
    f.d.exec = async (cmd, args, o) => {
      if (cmd === 'icacls' && args[1] === '/grant') {
        assert.equal(args[2], 'BEAST\\rydin:(OI)(CI)F');
        (fs.existsSync(path.join(args[0], unpackedName)) ? own : granted).push(args[0]);
        return { code: 0, stdout: 'processed file: ' + args[0], stderr: '' };
      }
      if (cmd === 'icacls' && args[1] === '/setintegritylevel') {
        const ok = granted.some((g) => args[0].toLowerCase().startsWith(g.toLowerCase() + path.sep));
        return ok ? { code: 0, stdout: '', stderr: '' } : { code: 5, stdout: '', stderr: args[0] + ': Access is denied.' };
      }
      return exec(cmd, args, o);
    };
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(no record of its install/);
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
    assert.equal(granted.length, 1);
    assert.match(path.basename(granted[0]), /^node-v[\d.]+-\d+\.part$/, 'the grant is on the stage, not on the node itself');
    assert.deepEqual(own, [], 'no grant after the unpack, which would leave the node an access entry of its own');
  });
});

test("w6068: a stage the account cannot be given Full on is not unpacked, and the node there stays", async () => {
  const root = tmp();
  fs.mkdirSync(agentNodeDir(root), { recursive: true });
  fs.writeFileSync(agentNodeExe(root), 'v22.0.0');
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    const exec = f.d.exec;
    f.d.account = 'BEAST\\rydin';
    f.d.exec = async (cmd, args, o) => (cmd === 'icacls' && args[1] === '/grant' ? { code: 5, stdout: '', stderr: 'Access is denied.' } : exec(cmd, args, o));
    assert.equal(await ensureAgentNode(root, f.d), 'failed');
    assert.match(f.said.at(-1)!, /^WARNING: Agent node: node not reinstalled .*could not give BEAST\\rydin Full on .*\.part, which labelling it Medium needs: Access is denied\.; the node there stays; Low agents run it.$/);
    assert.deepEqual(f.tarInto, []);
  });
  assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), 'v22.0.0');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), ['node']);
});

test('a download with the wrong SHA-256, a failed unpack or a wrong node.exe leaves the old node and no part folder (w1742, w5839)', async () => {
  const root = tmp();
  fs.mkdirSync(agentNodeDir(root), { recursive: true });
  fs.writeFileSync(agentNodeExe(root), 'v22.0.0');
  const bad = fake(Buffer.from('not the pinned zip'));
  assert.equal(await ensureAgentNode(root, bad.d), 'failed');
  assert.match(bad.said.at(-1)!, /^WARNING: Agent node: node not reinstalled \(no record of its install .*SHA-256.*the node there stays; Low agents run it.$/);
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    assert.equal(await ensureAgentNode(root, fake(zip, { tarFails: true }).d), 'failed');
    // The unpacked node.exe is not the pinned one.
    const wrong = fake(zip, { version: 'v1.0.0' });
    assert.equal(await ensureAgentNode(root, wrong.d), 'failed');
    assert.match(wrong.said.at(-1)!, /the unpacked node\.exe has SHA-256/);
    // Its hash is right but it says another version.
    assert.equal(await ensureAgentNode(root, fake(zip, { version: 'v1.0.0', pinVersion: 'v1.0.0' }).d), 'failed');
  });
  assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), 'v22.0.0');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), ['node']);
});

test('w5839: an old node folder a swap could not delete (a node still ran from it) goes on a later run', async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    fs.mkdirSync(path.join(root, 'tools', 'node.old-1795650065661'));
    assert.equal(await ensureAgentNode(root, f.d), 'current', 'swept on a run that swaps nothing too');
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['node']);
  });
});

test('w5839: treeDiff names what differs, what is missing and what was added', () => {
  assert.equal(treeDiff({ a: '1', b: '2' }, { b: '2', a: '1' }), undefined);
  assert.equal(treeDiff({ a: '1', b: '2', c: '3' }, { a: 'x', c: '3', d: '4' }), '1 differ (a); 1 missing (b); 1 added (d)');
  assert.equal(treeDiff({}, { a: '1', b: '1', c: '1', d: '1' }), '4 added (a, b, c, ...)');
});

test('w5839: treeDigest does not depend on the order of the record, and changes with any file', () => {
  assert.equal(treeDigest({ a: '1', b: '2' }), treeDigest({ b: '2', a: '1' }));
  assert.notEqual(treeDigest({ a: '1', b: '2' }), treeDigest({ a: '1', b: '2', c: '3' }));
  assert.notEqual(treeDigest({ a: '1', b: '2' }), treeDigest({ a: '1', b: '3' }));
});

test("w5839: a pinned copy whose files carry a Low label or an access entry of their own is put there again (w5866's review)", async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    for (const own of [
      { 'node_modules/npm/index.js': 'Mandatory Label\\Low Mandatory Level:(NW)' },
      { 'node.exe': 'Mandatory Label\\Untrusted Mandatory Level:(NW)' },
      { 'node_modules/npm': 'Everyone:(OI)(CI)(M)' },
      { '': 'Everyone:(OI)(CI)(M)' },
    ] as Record<string, string>[]) {
      const root = tmp();
      assert.equal(await ensureAgentNode(root, fake(zip).d), 'installed');
      // The same bytes and a record that matches them: only the labels differ.
      const f = fake(zip, { own });
      assert.equal(await ensureAgentNode(root, f.d), 'installed', JSON.stringify(own));
      assert.ok(f.said.at(-1)!.startsWith('Agent node: node reinstalled (its labels let a Low worker write it: '), f.said.at(-1)!);
      assert.ok(f.said.at(-1)!.includes(Object.values(own)[0]!), f.said.at(-1)!);
      assert.equal(await ensureAgentNode(root, f.d), 'current');
      assert.match(f.said.at(-1)!, /^Agent node: node verified, not swapped: .*no Low label/);
    }
  });
});

test('w5986 (N4): a node whose labels let Low write it still has its Low writers named, for the stage that ends them (w5952)', async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    assert.equal(await ensureAgentNode(root, fake(zip).d), 'installed');
    const f = fake(zip, { own: { 'node.exe': 'Mandatory Label\Low Mandatory Level:(NW)' }, held: [[{ pid: 4242, name: 'claude', path: agentNodeExe(root) }]] });
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(f.reads.length, 1, 'the holder read ran after the label read failed');
    assert.ok(f.said.some((l) => /^WARNING: Agent node: processes below Medium integrity hold write access .*claude [(]4242[)]/.test(l)), f.said.join('\n'));
    assert.ok(f.said.at(-1)!.startsWith('Agent node: node reinstalled (its labels let a Low worker write it: '), f.said.at(-1)!);
  });
});

test('w5839: icacls output that cannot be read, or that names a failure, counts against the folder; with no node yet the line says so', async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    assert.equal(await ensureAgentNode(root, fake(zip).d), 'installed');
    const one = `${agentNodeDir(root)} BEAST\\rydin:(I)(F)\r\n${' '.repeat(agentNodeDir(root).length + 1)}BUILTIN\\Users:(I)(RX)\r\n\r\n`;
    for (const readOut of ['', 'something else\r\n', `${one}Successfully processed 1 files; Failed processing 1 files\r\n`, `${one.replace('(I)(RX)', 'RX')}Successfully processed 1 files; Failed processing 0 files\r\n`]) {
      const f = fake(zip, { readOut });
      assert.equal(await ensureAgentNode(root, f.d), 'installed', readOut);
      assert.match(f.said.at(-1)!, /its labels let a Low worker write it/);
    }
  });
  // No node at all and the download is not the pinned one: the line does not say a node stays.
  const bad = fake(Buffer.from('not the pinned zip'));
  assert.equal(await ensureAgentNode(tmp(), bad.d), 'failed');
  assert.match(bad.said.at(-1)!, /has no node yet; the next rollout tries again\.$/);
});

test("w5839: labelProblem reads icacls's layout: paths and accounts with spaces, the folder's own Medium label, a Low one", () => {
  const dir = 'F:\\ffw\\tools\\node';
  const e = (p: string, ...aces: string[]) => [`${p} ${aces[0]}`, ...aces.slice(1).map((a) => `${' '.repeat(p.length + 1)}${a}`), ''].join('\r\n');
  const sum = (n: number) => `Successfully processed ${n} files; Failed processing 0 files\r\n`;
  const top = e(dir, 'BEAST\\rydin:(I)(OI)(CI)(F)', 'NT AUTHORITY\\Authenticated Users:(I)(M)', 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)');
  const file = (p: string, label = 'Mandatory Label\\Medium Mandatory Level:(I)(NW)') => e(`${dir}\\${p}`, 'NT AUTHORITY\\SYSTEM:(I)(F)', 'BUILTIN\\Users:(I)(RX)', label);
  assert.equal(labelProblem([top, file('a b\\c d.txt'), sum(2)].join('\r\n'), dir), undefined);
  assert.equal(labelProblem([top, file('a b\\c d.txt', 'Mandatory Label\\Low Mandatory Level:(NW)'), sum(2)].join('\r\n'), dir), `${dir}\\a b\\c d.txt is labelled Mandatory Label\\Low Mandatory Level:(NW)`);
  // Only the folder itself may hold a label of its own: a file's explicit Medium one is still an entry of its own.
  assert.match(labelProblem([top, file('x.js', 'Mandatory Label\\Medium Mandatory Level:(NW)'), sum(2)].join('\r\n'), dir)!, /x\.js holds an access entry of its own/);
  assert.match(labelProblem([file('x.js'), sum(1)].join('\r\n'), 'F:\\other')!, /outside/);
  assert.equal(labelProblem(sum(0), dir), 'icacls named nothing');
});

// What icacls printed on BEAST on 2026-12-24: `tools` had lost Windows' auto-inherit flag, so the copy's entries carry no "(I)".
const BEAST_TOOLS = [
  'F:\\ffw\\tools S-1-15-3-1024-132000074-4282653157:(S,X)',
  '             BEAST\\rydin:(OI)(CI)(F)',
  '             BUILTIN\\Administrators:(I)(OI)(CI)(F)',
  '             NT AUTHORITY\\SYSTEM:(I)(F)',
  '             NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(IO)(F)',
  '             NT AUTHORITY\\Authenticated Users:(I)(M)',
  '             NT AUTHORITY\\Authenticated Users:(I)(OI)(CI)(IO)(M)',
  '             BUILTIN\\Users:(I)(RX)',
  '             BUILTIN\\Users:(I)(OI)(CI)(IO)(GR,GE)',
  '             Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)',
  '',
  'Successfully processed 1 files; Failed processing 0 files',
  '',
].join('\r\n');
const beastRust = (...extra: string[]) => {
  const e = (p: string, aces: string[]) => [`${p} ${aces[0]}`, ...aces.slice(1).map((a) => `${' '.repeat(p.length + 1)}${a}`), ''];
  return [
    ...e('F:\\ffw\\tools\\rust', ['BEAST\\rydin:(OI)(CI)(F)', 'BUILTIN\\Administrators:(OI)(CI)(F)', 'NT AUTHORITY\\SYSTEM:(F)', 'NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(IO)(F)', 'NT AUTHORITY\\Authenticated Users:(M)', 'NT AUTHORITY\\Authenticated Users:(I)(OI)(CI)(IO)(M)', 'BUILTIN\\Users:(RX)', 'BUILTIN\\Users:(I)(OI)(CI)(IO)(GR,GE)', 'Mandatory Label\\Medium Mandatory Level:(I)(OI)(CI)(NW)']),
    ...e('F:\\ffw\\tools\\rust\\rustup.exe', ['BEAST\\rydin:(F)', 'BUILTIN\\Administrators:(F)', 'NT AUTHORITY\\SYSTEM:(F)', 'NT AUTHORITY\\Authenticated Users:(M)', 'BUILTIN\\Users:(RX)', ...extra, 'Mandatory Label\\Medium Mandatory Level:(I)(NW)']),
    'Successfully processed 2 files; Failed processing 0 files',
    '',
  ].join('\r\n');
};

test('w11165: entries the folder above hands down without the "(I)" mark are not the copy\'s own; anything beyond them still is', () => {
  const dir = 'F:\\ffw\\tools\\rust';
  const handed = handedDown(BEAST_TOOLS, 'F:\\ffw\\tools');
  assert.match(labelProblem(beastRust(), dir)!, /holds an access entry of its own: BEAST\\rydin/, 'what every update on BEAST said');
  assert.equal(labelProblem(beastRust(), dir, handed), undefined);
  assert.equal(labelProblem(beastRust('S-1-15-3-1024-132000074-4282653157:(S,X)'), dir, handed), undefined, 'an entry that only lets it be read');
  for (const own of ['BUILTIN\\Users:(M)', 'Everyone:(F)', 'BUILTIN\\Users:(RX,W)', 'BUILTIN\\Users:(DENY)(RX)', 'BEAST\\rydin:(DENY)(F)', 'BUILTIN\\Users:(N)', 'Mandatory Label\\Medium Mandatory Level:(NW)'])
    assert.match(labelProblem(beastRust(own), dir, handed)!, /rustup\.exe holds an access entry of its own/, own);
  // A file that lost what gives the agents access is not healthy because what is left is harmless.
  for (const gone of ['BUILTIN\\Users:(RX)', 'NT AUTHORITY\\Authenticated Users:(M)']) {
    const cut = beastRust().split('\r\n');
    cut.splice(cut.findLastIndex((l) => l.trim() === gone), 1);
    assert.match(labelProblem(cut.join('\r\n'), dir, handed)!, /rustup\.exe holds .* not all that the folder above hands down/, gone);
  }
  // The folder's own entry gone, with only the one for what is made inside it left: the agents cannot open the folder.
  const shut = beastRust().split('\r\n').filter((l, i) => i > 9 || l.trim() !== 'BUILTIN\\Users:(RX)');
  assert.match(labelProblem(shut.join('\r\n'), dir, handed)!, /tools\\rust holds .* not all that the folder above hands down/);
  assert.match(labelProblem(beastRust('Mandatory Label\\Low Mandatory Level:(I)(NW)'), dir, handed)!, /is labelled/);
});

test('w11165: only what a folder hands to files and folders alike counts, and nothing from a read that failed or is of another folder', () => {
  const read = (...aces: string[]) => ['C:\\t X:(I)(F)', ...aces.map((a) => `     ${a}`), '', 'Successfully processed 1 files; Failed processing 0 files'].join('\r\n');
  assert.deepEqual([...handedDown(read('A:(OI)(CI)(F)', 'B:(F)', 'C:(CI)(F)', 'D:(OI)(F)', 'E:(OI)(CI)(NP)(F)', 'G H:(I)(OI)(CI)(IO)(GR,GE)'), 'C:\\t')], ['a:F', 'g h:RX']);
  assert.equal(handedDown(BEAST_TOOLS, 'F:\\other').size, 0);
  assert.equal(handedDown(BEAST_TOOLS.replace('processing 0', 'processing 1'), 'F:\\ffw\\tools').size, 0);
});

test('w11165: the folder above is read only when the copy looks wrong, and one that cannot be read excuses nothing', async () => {
  const ran: string[] = [];
  const dir = path.join(path.sep, 'r', 'tools', 'rust');
  const as = (s: string) => s.replaceAll('F:\\ffw\\tools\\rust', dir).replaceAll('F:\\ffw\\tools', path.dirname(dir));
  // The indents follow the longer or shorter paths of this computer, as icacls prints them.
  const fit = (s: string) => {
    let pad = 0;
    return as(s).split('\r\n').map((l) => {
      if (/^\s+\S/.test(l)) return ' '.repeat(pad) + l.trim();
      const m = /^(\S+) /.exec(l);
      if (m) pad = m[1]!.length + 1;
      return l;
    }).join('\r\n');
  };
  const d = (code: number) => ({ exec: async (cmd: string, args: string[]) => (ran.push([cmd, ...args].join(' ')), { code, stdout: fit(BEAST_TOOLS), stderr: '' }) });
  assert.equal(await labelProblemOf(fit(beastRust()), dir, d(0)), undefined);
  assert.deepEqual(ran, [`icacls ${path.dirname(dir)}`]);
  assert.match((await labelProblemOf(fit(beastRust()), dir, d(5)))!, /access entry of its own/);
  ran.length = 0;
  assert.match((await labelProblemOf(fit(beastRust('Mandatory Label\\Low Mandatory Level:(NW)')).replace(/BEAST.rydin:(\(OI\)\(CI\))?\(F\)/g, 'BEAST\\rydin:(I)(F)').replace(/^(.*?)(Administrators|SYSTEM|Users):(?!\(I\))/gm, '$1$2:(I)'), dir, d(0)))!, /is labelled/);
  assert.deepEqual(ran, []);
});

test("w5839: another folder with the pinned bytes, inherited Medium labels and a copy of the record is put there again (w5868's review)", async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    // Unpacked in daemon\agent-node, where no Low worker holds a handle, and the record kept there too.
    assert.ok(f.tarInto.every((p) => p.startsWith(agentNodeHome(root) + path.sep)), f.tarInto.join(', '));
    assert.equal(path.dirname(agentNodeStamp(root)), path.join(root, 'daemon', 'agent-node'));
    // A Low worker's copy, byte for byte, in a folder of its own put at tools\node (its handles survive a relabel).
    const copy = path.join(root, 'tools', 'copy');
    fs.cpSync(agentNodeDir(root), copy, { recursive: true });
    fs.renameSync(agentNodeDir(root), path.join(root, 'tools', 'aside'));
    fs.renameSync(copy, agentNodeDir(root));
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(its record is of another folder /);
    assert.equal(await ensureAgentNode(root, f.d), 'current');
    // Ours, moved aside and back, is still ours.
    fs.renameSync(agentNodeDir(root), path.join(root, 'tools', 'away'));
    fs.renameSync(path.join(root, 'tools', 'away'), agentNodeDir(root));
    assert.equal(await ensureAgentNode(root, f.d), 'current');
  });
});

test('w5839: the records in tools (before w5868) and tools-medium (before w5876) are never read, and go once the record is in daemon\\agent-node', async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    const rec = fs.readFileSync(agentNodeStamp(root), 'utf8');
    fs.rmSync(agentNodeStamp(root));
    fs.writeFileSync(path.join(root, 'tools', 'node.json'), rec);
    fs.mkdirSync(path.join(root, 'tools-medium'));
    fs.writeFileSync(path.join(root, 'tools-medium', 'agent-node.json'), rec);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(no record of its install/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), ['node']);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools-medium')), []);
  });
});

test("w5839: a record in a folder a Low worker could write is not read: the folder goes aside for a new one (w5876's review)", async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    for (const [what, homeOwn] of [
      ["an old daemon's Low label", { '': 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)' }],
      ['a Low label on the record', { 'record.json': 'Mandatory Label\\Low Mandatory Level:(NW)' }],
      ['an access entry of its own', { 'record.json': 'Everyone:(F)' }],
    ] as const) {
      const root = tmp();
      const f = fake(zip);
      assert.equal(await ensureAgentNode(root, f.d), 'installed');
      const mark = path.join(agentNodeHome(root), 'mark');
      fs.writeFileSync(mark, 'the old folder');
      f.o.homeOwn = homeOwn;
      assert.equal(await ensureAgentNode(root, f.d), 'installed', what);
      assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(its record's folder has labels that let a Low worker write it: /, what);
      assert.ok(!fs.existsSync(mark), `${what}: the folder was put aside, not reused`);
      assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')), ['agent-node'], what);
      assert.equal(await ensureAgentNode(root, f.d), 'current', what);
    }
  });
});

test("w5839: a record folder that cannot be put aside keeps the node there and says so (lothsahn's lockout rule)", async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    const exe = fs.readFileSync(agentNodeExe(root));
    f.o.homeOwn = { '': 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)' };
    // A file held open in it: Windows refuses the rename. Elsewhere a read-only daemon folder does.
    const held = fs.openSync(agentNodeStamp(root), 'r');
    if (process.platform !== 'win32') fs.chmodSync(path.join(root, 'daemon'), 0o500);
    try {
      assert.equal(await ensureAgentNode(root, f.d), 'failed');
    } finally {
      fs.closeSync(held);
      if (process.platform !== 'win32') fs.chmodSync(path.join(root, 'daemon'), 0o700);
    }
    assert.match(f.said.at(-1)!, /^WARNING: Agent node: node not checked: its record's folder .* could not be put aside .*the node there stays/);
    assert.deepEqual(fs.readFileSync(agentNodeExe(root)), exe);
  });
});

test("w5839: a Low process with write access to the recorded node, with labels and hashes right, is named, not ended, and the node swapped (w5882's review, B2; w5926's review, B2)", async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    for (const where of ['node', 'record'] as const) {
      const root = tmp();
      const f = fake(zip);
      assert.equal(await ensureAgentNode(root, f.d), 'installed');
      assert.equal(await ensureAgentNode(root, f.d), 'current');
      assert.deepEqual(f.reads.at(-1), [agentNodeDir(root), agentNodeHome(root)], 'both folders are read');
      assert.equal(f.modes.at(-1), true, 'only write access counts before the node is trusted');
      // Two rollbacks gave it a write handle on the real folder; the relabel since left labels, hashes and identity right.
      const at = where === 'node' ? agentNodeExe(root) : agentNodeStamp(root);
      f.o.held = [[{ pid: 4242, name: 'powershell', path: at }]];
      assert.equal(await ensureAgentNode(root, f.d), 'installed', where);
      assert.match(f.said.at(-2)!, new RegExp(`^WARNING: Agent node: processes below Medium integrity hold write access to the node's folders.*powershell \\(4242\\) ${at.replaceAll('\\', '\\\\')}; the node is not trusted, and they are not ended\\.$`));
      assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(Low processes held write access to it: powershell \(4242\)\)/);
      assert.equal(await ensureAgentNode(root, f.d), 'current');
    }
  });
});

test('w5839: when the processes holding the node cannot be read, the node is not called verified', async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    f.o.held = [new Error('the read of the processes holding them failed (1: Add-Type refused)')];
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(could not tell which processes hold it open: .*Add-Type refused/);
    assert.equal(await ensureAgentNode(root, f.d), 'current');
  });
});

test("w5839: a planted node a Low process holds open is named once the rename is refused, nothing is ended, and the node stays until the next rollout (w5882's review, B1; w5926's review, B2)", { skip: process.platform !== 'win32' && 'a file held open refuses a rename only on Windows' }, async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    fs.mkdirSync(agentNodeDir(root), { recursive: true });
    fs.writeFileSync(agentNodeExe(root), 'planted');
    const fd = fs.openSync(agentNodeExe(root), 'r');
    // Not seen before the check (it opened the file just after), seen once the rename is refused.
    const f = fake(zip, { held: [[], [{ pid: 777, name: 'claude', path: agentNodeExe(root) }]] });
    try {
      assert.equal(await ensureAgentNode(root, f.d), 'busy');
      assert.deepEqual(f.modes, [true, false], 'any handle counts once the swap was refused, read once');
      assert.match(f.said.at(-2)!, /^WARNING: Agent node: processes below Medium integrity hold the node's folder open, so the swap cannot pass: .*claude \(777\).*; they are not ended\.$/);
      assert.match(f.said.at(-1)!, /^WARNING: Agent node: node not reinstalled \(no record of its install.*is still in use \((EBUSY|EPERM).*Low processes held it open: claude \(777\)\); nothing is ended, and the node there stays until the next rollout; Low agents run it.$/);
      assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), 'planted');
    } finally {
      fs.closeSync(fd);
    }
    // Once it lets go, the next rollout swaps it.
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), AGENT_NODE.version);
  });
});

test("w5839: a planted node held open by no process below Medium stays, nothing is ended, and the line says so (lothsahn's lockout rule)", { skip: process.platform !== 'win32' && 'a file held open refuses a rename only on Windows' }, async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    fs.mkdirSync(agentNodeDir(root), { recursive: true });
    fs.writeFileSync(agentNodeExe(root), 'planted');
    const fd = fs.openSync(agentNodeExe(root), 'r');
    const f = fake(zip);
    try {
      assert.equal(await ensureAgentNode(root, f.d), 'busy');
    } finally {
      fs.closeSync(fd);
    }
    assert.match(f.said.at(-1)!, /^WARNING: Agent node: node not reinstalled \(no record of its install.*is still in use \((EBUSY|EPERM)[^;]*\); nothing is ended, and the node there stays/);
    assert.equal(fs.readFileSync(agentNodeExe(root), 'utf8'), 'planted');
    assert.deepEqual(fs.readdirSync(agentNodeHome(root)), [AGENT_NODE.zip], 'no stage left, only the kept zip');
  });
});

/** Refuse the move of an unpacked node into `dir` with each of `codes` in turn; every other rename runs. */
function refuseMoves(t: TestContext, dir: string, codes: string[]) {
  const real = fs.renameSync;
  const tried = { n: 0 };
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === dir && String(from).includes('.part')) {
      tried.n++;
      const code = codes.shift();
      if (code) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    }
    real(from, to);
  });
  return tried;
}

test('w11578: a move of a fresh node refused for a moment (EPERM, EACCES, EBUSY) is tried again and succeeds, for the daemon node and the agent node', async (t) => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    for (const [install, dirOf] of [[ensureDaemonNode, daemonNodeDir], [ensureAgentNode, agentNodeDir]] as const) {
      const root = tmp();
      const f = fake(zip);
      const tried = refuseMoves(t, dirOf(root), ['EPERM', 'EACCES', 'EBUSY']);
      await install(root, f.d);
      t.mock.restoreAll();
      assert.equal(tried.n, 4);
      assert.equal(fs.readFileSync(path.join(dirOf(root), 'node.exe'), 'utf8'), AGENT_NODE.version);
      assert.ok(!f.said.some((l) => l.startsWith('WARNING')), f.said.join('\n'));
    }
  });
});

test('w11578: a move of a fresh node refused every time gives up after five tries with the same warning; another error is not retried', async (t) => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    for (const [codes, tries] of [[Array(9).fill('EPERM'), 5], [['ENOSPC'], 1]] as const) {
      const root = tmp();
      const f = fake(zip);
      const tried = refuseMoves(t, daemonNodeDir(root), [...codes]);
      assert.equal(await ensureDaemonNode(root, f.d), undefined);
      t.mock.restoreAll();
      assert.equal(tried.n, tries);
      assert.match(f.said.at(-1)!, /^WARNING: Daemon node: could not put .*E(PERM|NOSPC).*the daemon keeps the node it had, and the next update tries again\.$/);
      assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).filter((n) => n.startsWith('node-')), [], 'no stage left');
    }
    const root = tmp();
    const f = fake(zip);
    const tried = refuseMoves(t, agentNodeDir(root), Array(9).fill('EBUSY'));
    assert.equal(await ensureAgentNode(root, f.d), 'failed');
    t.mock.restoreAll();
    assert.equal(tried.n, 5);
    assert.match(f.said.at(-1)!, /^WARNING: Agent node: node not reinstalled .* is MISSING: there was none and the new one could not be moved in \(EBUSY/);
  });
});

test('w5839: the holder read prints its count line and each holder; a run cut short reads as unknown', () => {
  assert.deepEqual(parseHolders('read low=3 handles=900 unread=1\r\nholder 4242 powershell F:\\ffw\\tools\\node\\node.exe\r\n'), [
    { pid: 4242, name: 'powershell', path: 'F:\\ffw\\tools\\node\\node.exe' },
  ]);
  assert.deepEqual(parseHolders('read low=0 handles=0 unread=0\r\n'), []);
  assert.equal(parseHolders('read low=0 handles=0\r\n'), undefined, 'an older script');
  assert.equal(parseHolders('holder 4242 powershell F:\\x'), undefined);
  const sc = holdersScript(["F:\\ffw\\it's\\tools\\node"], [12]);
  assert.match(sc, /\[FfHolders\]::Find\(\[string\[\]\]@\('F:\\ffw\\it''s\\tools\\node'\), \[int\[\]\]@\(12, \$PID\), \$true\)\)/);
  assert.match(holdersScript(['F:\\x'], [], false), /\$PID\), \$false\)\)/);
});

test("w5839: the holder read, run: before trust it names only a Low process that can write there; once a swap was refused, any that holds a file or the folder (w5886's review)", { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'f.js'), 'x');
  fs.writeFileSync(path.join(dir, 'g.js'), 'y');
  // g.js labelled Low, as files were while an old daemon had `tools` Low, so a Low process may open it for writing.
  assert.equal(spawnSync('icacls', [path.join(dir, 'g.js'), '/setintegritylevel', 'low'], { encoding: 'utf8' }).status, 0);
  const read = (writesOnly: boolean, at = dir) => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(holdersScript([at], [process.pid], writesOnly), 'utf16le').toString('base64')], { encoding: 'utf8', maxBuffer: 1 << 26 });
    last = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().slice(0, 2000);
    return parseHolders(r.stdout ?? '');
  };
  let last = '';
  // Nothing of ours yet; a process whose handles cannot be read (Windows' own sandboxed services, as on the CI runner)
  // is never named.
  assert.deepEqual(read(false), [], `the read finishes and names nothing: ${last}`);
  // A process started from an exe labelled Low runs Low, whatever starts it (machine/lowIntegrity.ts, tools\low).
  const exe = path.join(dir, 'lownode', 'node.exe');
  fs.mkdirSync(path.dirname(exe));
  fs.copyFileSync(process.execPath, exe);
  assert.equal(spawnSync('icacls', [exe, '/setintegritylevel', 'low'], { encoding: 'utf8' }).status, 0);
  const { spawn } = await import('node:child_process');
  // Started, and answered only once its file is open: a fresh copy of node.exe can take seconds to start on the CI runner
  // while it is scanned, and a fixed wait read the folder before the reader held it (w5839, CI at 5d3003b0).
  const run = async (what: string, code: string) => {
    const p = spawn(exe, ['-e', `${code}; console.log('ready'); setTimeout(() => {}, 120000)`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let out = '';
    p.stderr!.on('data', (b) => (err += b));
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error(`the Low node did not ${what} in 60 s: ${err}`)), 60000);
      p.stdout!.on('data', (b) => ((out += b), out.includes('ready') && (clearTimeout(t), res())));
      p.on('exit', (c) => (clearTimeout(t), rej(new Error(`the Low node exited ${c}: ${err}`))));
    });
    return Object.assign(p, { out: () => out });
  };
  // w6476: the folder is removed at exit; a killed node.exe still holds its file until it has ended.
  const stop = (p: ReturnType<typeof run> extends Promise<infer P> ? P : never) => new Promise<void>((res) => (p.exitCode !== null || p.signalCode ? res() : (p.once('exit', () => res()), p.kill())));
  const hold = (file: string, flags: string) => run(`open ${file}`, `require('fs').openSync(${JSON.stringify(path.join(dir, file))}, '${flags}')`);
  // A legitimate Low worker: its working folder there and a file open for reading.
  const reader = await hold('f.js', 'r');
  try {
    assert.deepEqual(read(true), [], `a reader is never ended on a check: ${last}`);
    const any = read(false);
    assert.deepEqual(any?.map((h) => h.pid), [reader.pid], `once a swap was refused it is: ${last}`);
    // The folder as given need not be the form Windows names open files by: os.tmpdir() is a short 8.3 name on the CI
    // runner (C:\\Users\\RUNNER~1\\...), and a root may sit behind a junction. Each is resolved first (w5926's review, B1).
    const link = path.join(tmp(), 'through');
    fs.symlinkSync(dir, link, 'junction');
    assert.deepEqual(read(false, link)?.map((h) => h.pid), [reader.pid], `through a junction: ${last}`);
    assert.deepEqual(read(false, fs.realpathSync.native(dir))?.map((h) => h.pid), [reader.pid], `in its final form: ${last}`);
    // Named in the final long form, which os.tmpdir() need not be (w5951's review, N1: C:\Users\RUNNER~1 on the CI runner).
    const real = fs.realpathSync.native(dir);
    assert.ok(any![0].path.toLowerCase().startsWith(real.toLowerCase()), `${any![0].path} under ${real}`);
    const writer = await hold('g.js', 'r+');
    try {
      const w = read(true);
      assert.deepEqual(w?.map((h) => h.pid), [writer.pid], `a writer is named on a check: ${last}`);
      assert.equal(w![0].path.toLowerCase(), path.join(real, 'g.js').toLowerCase());
    } finally {
      await stop(writer);
    }
    // A write handle opened through a second hard link that was deleted since (w5951's review, B1): the file is back to one
    // name, so the nlink check passes, and Windows gives no path for the handle. It is matched by its file id. Write-only
    // too, so the id is read with no read right on the handle. The link's folder is labelled Low, as a Low worker's are.
    const side = tmp();
    assert.equal(spawnSync('icacls', [side, '/setintegritylevel', '(OI)(CI)low'], { encoding: 'utf8' }).status, 0);
    const lk = JSON.stringify(path.join(side, 'x.js'));
    const sneak = await run('open g.js through a deleted link', `const fs = require('fs'); fs.linkSync(${JSON.stringify(path.join(dir, 'g.js'))}, ${lk}); globalThis.fd = fs.openSync(${lk}, fs.constants.O_WRONLY); fs.unlinkSync(${lk}); console.log('nlink=' + fs.statSync(${JSON.stringify(path.join(dir, 'g.js'))}).nlink)`);
    try {
      assert.match(sneak.out(), /nlink=1/, 'the second name is gone');
      assert.ok(!fs.existsSync(path.join(side, 'x.js')));
      assert.deepEqual(read(true)?.map((h) => h.pid), [sneak.pid], `a writer through a deleted link is named on a check: ${last}`);
    } finally {
      await stop(sneak);
    }
  } finally {
    await stop(reader);
  }
});

test("w5839: a file of the node with another hard link is never trusted: a handle opened through that name is not under the folder (w5886's review, M2)", async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const root = tmp();
    const f = fake(zip);
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.equal(await ensureAgentNode(root, f.d), 'current');
    const other = path.join(root, 'elsewhere');
    fs.mkdirSync(other);
    fs.linkSync(agentNodeExe(root), path.join(other, 'n.exe'));
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled \(1 of its files has another hard link \(node\.exe\)\)/);
    assert.equal(fs.statSync(agentNodeExe(root)).nlink, 1, 'the fresh copy has one name');
    assert.equal(await ensureAgentNode(root, f.d), 'current');
  });
});

test('not Windows: nothing to place, and nothing goes on PATH; Windows: the folder once node.exe is there (w1742)', async () => {
  const root = tmp();
  const f = fake(Buffer.from('x'));
  assert.equal(await ensureAgentNode(root, { ...f.d, platform: 'linux' }), 'skipped');
  assert.ok(!fs.existsSync(path.join(root, 'tools')));
  assert.equal(agentNodePathDir(root, 'darwin', () => true), undefined);
  assert.equal(agentNodePathDir(undefined, 'win32', () => true), undefined);
  assert.equal(agentNodePathDir(root, 'win32', () => false), undefined);
  assert.equal(agentNodePathDir(root, 'win32', () => true), agentNodeDir(root));
});

test('w1742: the firewall read names each path, quoted, and the temp folder in lower case with one trailing backslash', () => {
  const s = firewallCheckScript(["V:\\ffw\\tools\\node\\node.exe", "C:\\it's\\player.exe"], 'V:\\ffw\\TMP\\');
  assert.ok(s.includes("@('V:\\ffw\\tools\\node\\node.exe', 'C:\\it''s\\player.exe')"), s);
  assert.ok(s.includes("$p.StartsWith('v:\\ffw\\tmp\\')"), s);
  assert.ok(s.includes("-notlike 'Final Factory*'"), 'the install\'s own groups (a test install\'s too) are never stale');
});

test('w1742: the firewall answer (as lothdesktop gave it after #517: node and a tenth slot missing, six temp-node rules)', () => {
  const out = 'ok V:\\ffw\\players\\slot1-0\\player\\finalfactory.exe\r\nmissing V:\\ffw\\tools\\node\\node.exe\r\nmissing V:\\ffw\\players\\slot9-0\\player\\finalfactory.exe\r\nstale=6\r\n';
  assert.deepEqual(parseFirewallCheck(out), { wide: [], missing: ['V:\\ffw\\tools\\node\\node.exe', 'V:\\ffw\\players\\slot9-0\\player\\finalfactory.exe'], stale: 6, from: [], peers: [], peersUnknown: [], public: [], half: [], blocked: [], absent: [] });
  assert.deepEqual(parseFirewallCheck('ok A\nstale=0'), { missing: [], wide: [], stale: 0, from: [], peers: [], peersUnknown: [], public: [], half: [], blocked: [], absent: [] });
  assert.equal(parseFirewallCheck('reading the firewall rules failed: Access is denied'), undefined, 'an unreadable answer is not "all there"');
});

test('w5581: the firewall read lists the tailnet-only paths an allow rule does not keep to the tailnet', () => {
  const node = 'F:\\ffw\\tools\\node\\node.exe';
  const s = firewallCheckScript([node], 'F:\\ffw\\tmp', [node]);
  assert.ok(s.includes('Get-NetFirewallAddressFilter'), 'reads every address filter in one bulk read');
  assert.ok(s.includes("$tailnet = @('100.64.0.0/255.192.0.0', '100.64.0.0/10', 'fd7a:115c:a1e0::/48')"), s);
  assert.ok(s.includes("foreach ($e in @('F:\\ffw\\tools\\node\\node.exe')) {"), s);
  assert.ok(firewallCheckScript([node], 'F:\\ffw\\tmp').includes('foreach ($e in @()) {'), 'no tailnet-only paths: nothing is wide');
  // BEAST before w5581 (the ops worker's read, 2026-11-25): the node's rule allowed every address.
  const out = `read apps=858 addrs=858 inbound=549\r\nok ${node}\r\nfrom ${node} Any\r\nwide ${node}\r\npeer ${node} 192.168.1.20:8891\r\nstale=0\r\n`;
  assert.deepEqual(parseFirewallCheck(out), { missing: [], wide: [node], stale: 0, from: [`${node} Any`], peers: [`${node} 192.168.1.20:8891`], peersUnknown: [], public: [], half: [], blocked: [], absent: [], read: 'apps=858 addrs=858 inbound=549' });
  assert.deepEqual(parseFirewallCheck(`ok ${node}\nstale=0`), { missing: [], wide: [], stale: 0, from: [], peers: [], peersUnknown: [], public: [], half: [], blocked: [], absent: [] });
});

/**
 * Runs firewallCheckScript in Windows PowerShell against stand-ins for the NetSecurity and network cmdlets, returning the
 * values BEAST's real ones gave (the ops worker's elevated read, 2026-11-25: RemoteAddress the string 'Any'). The earlier
 * tests only matched the script's text, and the check it held said "tailnet only" for BEAST's wide rule on every run.
 */
function runCheck(node: string, remote: string[], opts: { inBulk?: boolean; peers?: string[]; running?: boolean; procsThrow?: boolean; reReadThrows?: boolean; home?: boolean; profile?: string; pair?: { remote: string[]; profile: string }; more?: { remote: string[]; profile: string }[]; editor?: boolean; absent?: boolean; block?: string; tailnet?: string } = {}): string {
  const rule = '{a7aa1dbe-357d-42e0-9480-e0ae525264e7}';
  // w8276: a second rule for the same program (firewall.ps1's pair), in every bulk read.
  const two = '{b8bb2ecf-468e-53f1-a591-f1bf636375f8}';
  // More rules for the same program (an editor's second pair, TCP and UDP), after the pair.
  const more = [...(opts.pair ? [{ id: two, ...opts.pair }] : []), ...(opts.more ?? []).map((r, i) => ({ id: `{c9cc3fd0-579f-64a2-b6a2-0${i}c0a74748609}`, ...r }))];
  const ra = (xs: string[]) => (xs.length === 1 ? `'${xs[0]}'` : arr(xs));
  const arr = (xs: string[]) => `@(${xs.map((x) => `'${x}'`).join(',')})`;
  const mocks = `
function Test-Path { param($LiteralPath) ${opts.absent ? '$false' : '$true'} }
function Get-NetConnectionProfile { param($ErrorAction) ${opts.tailnet === 'throw' ? "throw 'no access'" : `[pscustomobject]@{ InterfaceAlias = 'Wi-Fi'; NetworkCategory = 'Public' }; ${opts.tailnet === 'none' ? '' : `[pscustomobject]@{ InterfaceAlias = 'Tailscale'; NetworkCategory = '${opts.tailnet ?? 'Private'}' }`}`} }
function Get-NetFirewallApplicationFilter { @([pscustomobject]@{ InstanceID = '${rule}'; Program = '${node}' }, ${opts.block !== undefined ? `[pscustomobject]@{ InstanceID = 'blk'; Program = '${node.toLowerCase()}' }, ` : ''}${more.map((r) => `[pscustomobject]@{ InstanceID = '${r.id}'; Program = '${node}' }, `).join('')}[pscustomobject]@{ InstanceID = 'other'; Program = 'C:/other.exe' }) }
function Get-NetFirewallAddressFilter { param([Parameter(ValueFromPipeline = $true)] $InputObject) process { if ($InputObject) { [pscustomobject]@{ InstanceID = '${rule}'; RemoteAddress = ${remote.length === 1 ? `'${remote[0]}'` : arr(remote)} } } } end { if (-not $InputObject) { ${opts.inBulk === false ? '' : `[pscustomobject]@{ InstanceID = '${rule}'; RemoteAddress = ${remote.length === 1 ? `'${remote[0]}'` : arr(remote)} };`} ${more.map((r) => `[pscustomobject]@{ InstanceID = '${r.id}'; RemoteAddress = ${ra(r.remote)} };`).join(' ')} [pscustomobject]@{ InstanceID = 'other'; RemoteAddress = 'Any' } } } }
function Get-NetFirewallRule { param($Direction, $Name) [pscustomobject]@{ Name = '${rule}'; Enabled = 'True'; Action = 'Allow'; Group = 'Final Factory agent node'; Profile = '${opts.profile ?? 'Any'}' }${opts.block !== undefined ? `; if (-not $Name) { [pscustomobject]@{ Name = 'blk'; Enabled = 'True'; Action = 'Block'; Group = ''; Profile = '${opts.block}' } }` : ''}${more.length ? `; if (-not $Name) { ${more.map((r) => `[pscustomobject]@{ Name = '${r.id}'; Enabled = 'True'; Action = 'Allow'; Group = 'Final Factory player slots'; Profile = '${r.profile}' }`).join('; ')} }` : ''} }
function Get-Process { param($ErrorAction) ${opts.procsThrow ? "throw 'Access is denied';" : ''} ${opts.running === false ? '' : `[pscustomobject]@{ Id = 42; Path = '${node}' };`} [pscustomobject]@{ Id = 4; Path = $null } }
function Get-NetTCPConnection { param($State, $OwningProcess, $ErrorAction) if ($State -eq 'Listen') { [pscustomobject]@{ LocalPort = 8891 } } else { foreach ($p in ${arr(opts.peers ?? ['127.0.0.1', '100.86.157.116'])}) { [pscustomobject]@{ LocalPort = 8891; RemoteAddress = $p } }; [pscustomobject]@{ LocalPort = 50000; RemoteAddress = '8.8.8.8' } } }
`;
  const file = path.join(tmpDir('fwcheck-'), 'check.ps1');
  fs.writeFileSync(file, mocks + (opts.home ? firewallCheckScript([node], 'F:\\ffw\\tmp', [], [node], opts.editor ? [node] : []) : firewallCheckScript([node], 'F:\\ffw\\tmp', [node])));
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('w5581: the firewall read, run, finds BEAST\'s wide node rule and passes a tailnet one', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const node = 'F:\\ffw\\tools\\node\\node.exe';
  const wide = parseFirewallCheck(runCheck(node, ['Any']));
  assert.deepEqual(wide?.wide, [node], 'BEAST: RemoteAddress Any is wide');
  assert.deepEqual(wide?.missing, []);
  assert.deepEqual(wide?.peers, [], 'loopback and tailnet peers, and connections to other ports, are not counted');
  assert.equal(wide?.read, 'apps=2 addrs=2 inbound=1 via=cim');
  assert.deepEqual(parseFirewallCheck(runCheck(node, ['100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48']))?.wide, [], 'tailnet only');
  assert.deepEqual(parseFirewallCheck(runCheck(node, ['100.64.0.0/255.192.0.0', 'LocalSubnet']))?.wide, [node], 'anything beside the tailnet is wide');
  assert.deepEqual(parseFirewallCheck(runCheck(node, ['Any'], { inBulk: false }))?.wide, [node], 'a rule missing from the bulk read is read on its own');
  assert.deepEqual(parseFirewallCheck(runCheck(node, ['Any'], { peers: ['192.168.1.20', '::ffff:100.70.1.1', '::1'] }))?.peers, [`${node} 192.168.1.20:8891`], 'a LAN peer is one narrowing would cut off');
  assert.deepEqual(parseFirewallCheck(runCheck(node, ['Any'], { peers: ['::ffff:1.2.3.4.5', '2001:db8::1', '10.0.0.9'] }))?.peers, [`${node} ::ffff:1.2.3.4.5:8891`, `${node} 2001:db8::1:8891`, `${node} 10.0.0.9:8891`], 'an odd address is counted, and the rest after it still are');
  const off = parseFirewallCheck(runCheck(node, ['Any'], { running: false }));
  assert.deepEqual([off?.peers, off?.peersUnknown], [[], [`notrunning ${node}`]], 'a node not seen running is "could not see", never "none" (review of #1265)');
  // w5581, after the merge: BEAST's daemon logged "could not read the rules" with no reason. A failing process list is
  // "peers unread", and the read still ends with its stale= line, so the rest of the answer is kept.
  const noProcs = parseFirewallCheck(runCheck(node, ['Any'], { procsThrow: true }));
  assert.deepEqual([noProcs?.wide, noProcs?.peersUnknown], [[node], [`unread ${node}`]]);
});

test('w8386: the firewall read, run, skips a program not on disk and says a Block rule that beats the allow apart', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const ffu = 'F:\\ffw\\ffu-slots\\slot3\\target\\release\\ffu-server.exe';
  const tail = ['100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48'];
  // BEAST's "ffuRules missing 8 of 12": an ffu slot's cargo profile never built is absent, never missing.
  const gone = parseFirewallCheck(runCheck(ffu, tail, { absent: true }));
  assert.deepEqual([gone?.absent, gone?.missing, gone?.blocked], [[ffu], [], []]);
  assert.ok(/^ok /m.test(runCheck(ffu, tail, { absent: true })), 'its usual line is still said (helperFlags leaves it out of the count)');
  // Windows' allow-access prompt on a Public network leaves a Block on the profile left unticked. On the Public profile
  // alone it stops nothing the pair lets in while the tailnet's adapter is Private (BEAST: Wi-Fi Public, Tailscale Private).
  const pubOnly = runCheck(ffu, tail, { block: 'Public' });
  assert.match(pubOnly, /^tailnet private$/m);
  assert.deepEqual([parseFirewallCheck(pubOnly)?.missing, parseFirewallCheck(pubOnly)?.blocked], [[], []]);
  assert.ok(pubOnly.replace(/\r/g, '').split('\n').includes(`ok ${ffu}`), 'a Public-only Block leaves it ok');
  for (const [block, tailnet, why] of [
    ['Private', 'Private', 'a Block on Private beats the tailnet half there'],
    ['Domain, Public', 'Private', 'a Block on Domain beats the home-network half there'],
    ['Any', 'Private', 'a Block on Any beats every allow'],
    ['2', 'Private', 'a numeric Private profile (the bulk read without names)'],
    ['Public', 'Public', 'a Public Block beats the tailnet half when the tailnet adapter is Public'],
    ['Public', 'none', 'no tailnet adapter read: counted'],
    ['Public', 'throw', 'the profiles unread: counted'],
  ] as const) {
    const r = parseFirewallCheck(runCheck(ffu, tail, { block, tailnet }));
    assert.deepEqual([r?.missing, r?.blocked], [[ffu], [ffu]], why);
  }
  // A Block on a program not on disk is said too; helperFlags leaves the absent program out of the count.
  const both = parseFirewallCheck(runCheck(ffu, tail, { block: 'Any', absent: true }));
  assert.deepEqual([both?.absent, both?.blocked], [[ffu], [ffu]]);
});

test('w6948: the firewall read, run, passes a slot rule from the tailnet and LocalSubnet and finds a wider one', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const slot = 'F:\\ffw\\players\\slot1-0\\player\\finalfactory.exe';
  // As a hosted runner read the narrowed rule back (w6948 leg 1): LocalSubnet first, the tailnet's mask form.
  const home = parseFirewallCheck(runCheck(slot, ['LocalSubnet', '100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48'], { home: true }));
  assert.deepEqual([home?.missing, home?.wide, home?.from], [[], [], [`${slot} LocalSubnet,100.64.0.0/255.192.0.0,fd7a:115c:a1e0::/48`]]);
  assert.deepEqual([home?.peers, home?.peersUnknown], [[], []], 'no peers read for the slots and editors');
  assert.deepEqual(parseFirewallCheck(runCheck(slot, ['Any'], { home: true }))?.wide, [slot], 'every Windows worker today: from any address');
  assert.deepEqual(parseFirewallCheck(runCheck(slot, ['192.168.1.0/255.255.255.0', '100.64.0.0/255.192.0.0'], { home: true }))?.wide, [slot], 'a LAN range is not LocalSubnet');
  assert.deepEqual(parseFirewallCheck(runCheck(slot, ['Any'], { home: true, inBulk: false }))?.wide, [slot], 'a rule missing from the bulk read is read on its own');
});

test('w8248: the firewall read says a slot or editor rule that takes the home network on a Public network', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const slot = 'F:\\ffw\\players\\slot1-0\\player\\finalfactory.exe';
  const home = ['LocalSubnet', '100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48'];
  // Every Windows worker before w8248: one rule, the tailnet and LocalSubnet, Profile Any.
  const before = parseFirewallCheck(runCheck(slot, home, { home: true }));
  assert.deepEqual([before?.wide, before?.public], [[], [slot]], 'LocalSubnet on every profile is said, and is not "wide"');
  for (const profile of ['Public', 'Domain, Public', 'Private, Public', '4', '0', '']) assert.deepEqual(parseFirewallCheck(runCheck(slot, ['LocalSubnet'], { home: true, profile }))?.public, [slot], `profile "${profile}"`);
  // w8248's two rules: LocalSubnet on Private and Domain, the tailnet on every profile.
  for (const profile of ['Domain, Private', 'Private', 'Domain', '3']) assert.deepEqual(parseFirewallCheck(runCheck(slot, ['LocalSubnet'], { home: true, profile }))?.public, [], `profile "${profile}"`);
  assert.deepEqual(parseFirewallCheck(runCheck(slot, ['100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48'], { home: true }))?.public, [], 'the tailnet on every profile');
});

test('w8276: the firewall read says a slot or editor that lacks half of its pair', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const slot = 'F:\\ffw\\players\\slot1-0\\player\\finalfactory.exe';
  const tail = ['100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48'];
  // firewall.ps1's pair, as LothDesktop read it back after the elevated update (w8258): nothing said.
  for (const profile of ['Domain, Private', '3']) {
    const pair = parseFirewallCheck(runCheck(slot, tail, { home: true, pair: { remote: ['LocalSubnet'], profile } }));
    assert.deepEqual([pair?.missing, pair?.wide, pair?.public, pair?.half], [[], [], [], []], `pair with home on "${profile}"`);
  }
  assert.deepEqual(parseFirewallCheck(runCheck(slot, tail, { home: true, profile: '7', pair: { remote: ['LocalSubnet'], profile: 'Private, Domain' } }))?.half, [], 'every profile as a number');
  // One of the two: an install that failed between them.
  assert.deepEqual(parseFirewallCheck(runCheck(slot, tail, { home: true }))?.half, [slot], 'the tailnet only');
  assert.deepEqual(parseFirewallCheck(runCheck(slot, ['LocalSubnet'], { home: true, profile: 'Domain, Private' }))?.half, [slot], 'the home network only');
  // The wrong profile on either half.
  assert.deepEqual(parseFirewallCheck(runCheck(slot, tail, { home: true, profile: 'Private', pair: { remote: ['LocalSubnet'], profile: 'Domain, Private' } }))?.half, [slot], 'the tailnet on Private only');
  assert.deepEqual(parseFirewallCheck(runCheck(slot, tail, { home: true, pair: { remote: ['LocalSubnet'], profile: 'Domain' } }))?.half, [slot], 'the home network on Domain only');
  // The pre-w8248 combined rule: public, and half (no tailnet-only rule).
  const before = parseFirewallCheck(runCheck(slot, ['LocalSubnet', ...tail], { home: true }));
  assert.deepEqual([before?.public, before?.half], [[slot], [slot]]);
  // An editor's two pairs (TCP and UDP) are pooled per program: a UDP home rule missing is half (review of #1989).
  const ed = 'F:\\Unity\\Editor\\Unity.exe';
  const lan = { remote: ['LocalSubnet'], profile: 'Domain, Private' };
  const tcpPlusUdpTail = { home: true, editor: true, pair: lan, more: [{ remote: tail, profile: 'Any' }] };
  assert.deepEqual(parseFirewallCheck(runCheck(ed, tail, tcpPlusUdpTail))?.half, [ed], 'a TCP pair and a UDP tailnet rule');
  assert.deepEqual(parseFirewallCheck(runCheck(ed, tail, { ...tcpPlusUdpTail, more: [...tcpPlusUdpTail.more, lan] }))?.half, [], 'both pairs');
  // The TCP pair alone (firewall.ps1 makes it first, so a run that stopped there leaves it), and one rule of each pair.
  assert.deepEqual(parseFirewallCheck(runCheck(ed, tail, { home: true, editor: true, pair: lan }))?.half, [ed], 'the TCP pair alone');
  assert.deepEqual(parseFirewallCheck(runCheck(ed, tail, { home: true, pair: lan }))?.half, [], 'a slot needs one pair');
  // The node's check (tailnet only) never says half.
  assert.deepEqual(parseFirewallCheck(runCheck('F:\\ffw\\tools\\node\\node.exe', tail))?.half, []);
});

test('w6948: firewall.ps1 makes the slot and editor rules inbound from the tailnet and the home network, the editors\' outbound from any address', () => {
  const ps = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'firewall.ps1'), 'utf8');
  const forms = /\$Tailnet = @\(([^)]*)\)/.exec(ps)![1].split(',').map((x) => x.trim().replace(/'/g, ''));
  assert.deepEqual([...forms, 'LocalSubnet'].every((f) => HOME_FORMS.includes(f)), true, "firewall.ps1's home network is what the check passes (agentNode.ts HOME_FORMS)");
  assert.match(ps, /Add-Allow \(Join-Path \$Root "slot\$k-\$p\\player\\finalfactory\.exe"\) [^\n]* -One -HomeNet/, 'every slot');
  assert.match(ps, /Add-Allow \$exe "Unity editor [^\n]* -HomeNet/, 'every editor');
  // w8248: each narrowed inbound rule is two: the tailnet on every profile, LocalSubnet on Private and Domain only.
  assert.match(ps, /\$HomeProfiles = 'Private,Domain'/);
  assert.match(ps, /New-HomeNetPair \$exe \$name \$group \$why 'Any'\s+return 2/, "the slot's two inbound rules, any protocol");
  assert.match(ps, /if \(\$HomeNet -and \$dir -eq 'Inbound'\) \{\s+New-HomeNetPair \$exe "\$name \(\$dir \$proto\)" \$group \$why \$proto/, "the editor's inbound split");
  assert.match(ps, /-Protocol \$proto -RemoteAddress Any -Action Allow -Profile Any/, "the editor's outbound from any address");
  const pair = /function New-HomeNetPair[\s\S]*?\r?\n\}/.exec(ps)![0];
  assert.match(pair, /-RemoteAddress \$script:Tailnet -Action Allow -Profile Any /, 'the tailnet on every profile');
  assert.match(pair, /-RemoteAddress LocalSubnet -Action Allow -Profile \$script:HomeProfiles\.Split\(','\) /, 'the home network on Private and Domain only');
  assert.doesNotMatch(ps, /LocalSubnet[^\r\n]*-Profile Any/, 'LocalSubnet never on every profile');
  // A rerun (an update) deletes every rule of the install's groups before it makes them: no duplicate, no old editor's rule left.
  assert.match(ps, /\$old = @\(Get-NetFirewallRule -Group \$SlotGroup [^\n]*\$UnityGroup[^\n]*\r?\n\s+if \(\$old\.Count\) \{ \$old \| Remove-NetFirewallRule \}/);
  assert.match(ps, /\(\(\$Tailnet -or \$HomeNet\) -and \$_\.Action -eq 'Allow' -and \[string\]\$_\.Direction -eq 'Inbound'\)/, "a prompt's inbound allow for those paths goes");
});

test('w5581, w6913: firewall.ps1 makes the agent node\'s rule from the tailnet only, any protocol, always, and firewallRepair makes a wide one again', () => {
  const ps = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'firewall.ps1'), 'utf8');
  assert.match(ps, /Add-Allow \$AgentNode 'Final Factory agent node' \$NodeGroup "[^"]*" -Tailnet -Protocol Any/, 'the node: tailnet only, any protocol');
  assert.match(ps, /-Program \$exe -Protocol \$Protocol `\s*-RemoteAddress \$script:Tailnet /, 'the tailnet branch passes the protocol and the tailnet only');
  // w6913 (lothsahn: "Close it to tailscale on all workers now. Do not wait"): no flag keeps it from any address any more,
  // so every install, update and repair makes it tailnet only, and nothing reads the old rule to keep it wide.
  assert.doesNotMatch(ps, /AgentNodeAnyAddress|Test-NodeRuleWide|nodeWasWide|AnyAddress/);
  assert.doesNotMatch(ps, /'Final Factory agent node' \| Set-NetFirewallRule -RemoteAddress Any/, "no node revert the next update would undo is documented (w6948's slot and editor one says to revert the PR first)");
  const worker = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'worker.ts'), 'utf8');
  assert.doesNotMatch(worker, /agentNodeRuleWide|nodeAnyAddress|AgentNodeAnyAddress/);
  assert.match(worker, /firewallArgs\('add', l, o\.maxSandboxes, editors, o\.firewallSuffix\)/, 'install and update: the node rule tailnet only');
  assert.match(worker, /firewallArgs\('add', l, m\.slots, editors, m\.firewallSuffix\)/, 'the repair too');
  // The repair counts a wide node rule as drift to make again, and names the connections from outside the tailnet it cuts.
  assert.match(worker, /reachable from outside the tailnet \(connections from outside it now: /);
  assert.match(worker, /could not read the rules, so they were not checked \(\$\{raw\.trim\(\)/, 'a failed read says why (the error or its last lines)');
  assert.match(worker, /seen\.peersUnknown\.filter\(\(p\) => wide\.some/, 'only the wide paths\' unseen peers are listed, not every idle ffu-server');
});

test("w6603: the daemon's node goes to <root>/daemon/node-<version> from the agents' kept zip, and a pinned copy there is kept as it is", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    const exe = await ensureDaemonNode(root, f.d);
    assert.equal(exe, daemonNodeExe(root));
    assert.equal(exe, path.join(root, 'daemon', `node-${AGENT_NODE.version}`, 'node.exe'));
    assert.equal(fs.readFileSync(exe!, 'utf8'), AGENT_NODE.version);
    assert.match(f.said.at(-1)!, /^Daemon node: v[\d.]+ put at .* \(none there yet\)\.$/);
    assert.ok(fs.existsSync(path.join(agentNodeHome(root), AGENT_NODE.zip)), "the zip is kept where the agents' node finds it");
    // A second run (the next update) keeps the folder the running daemon holds: no unpack, no line.
    const again = fake(zip);
    assert.equal(await ensureDaemonNode(root, again.d), exe);
    assert.deepEqual(again.tarInto, []);
    assert.deepEqual(again.said, []);
    assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).filter((n) => n.startsWith('node-')), [`node-${AGENT_NODE.version}`]);
  });
});

test("w6603: a daemon node changed, added to or of another version is replaced; folders of other versions go unless a supervisor names them", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    const exe = (await ensureDaemonNode(root, f.d))!;
    fs.writeFileSync(path.join(path.dirname(exe), 'evil.dll'), 'x');
    assert.equal(await ensureDaemonNode(root, f.d), exe);
    assert.match(f.said.at(-1)!, /^Daemon node: .* \(its 4 files are not the pinned download's/);
    assert.ok(!fs.existsSync(path.join(path.dirname(exe), 'evil.dll')));
    fs.writeFileSync(exe, 'v1.0.0');
    assert.equal(await ensureDaemonNode(root, f.d), exe);
    assert.match(f.said.at(-1)!, /its node\.exe has SHA-256/);
    assert.equal(fs.readFileSync(exe, 'utf8'), AGENT_NODE.version);
    // An older pin's folder: kept while the rollback's supervisor names it, gone once nothing does.
    const daemon = path.join(root, 'daemon');
    const older = path.join(daemon, 'node-v22.17.0');
    fs.mkdirSync(older);
    fs.writeFileSync(path.join(older, 'node.exe'), 'v22.17.0');
    fs.mkdirSync(path.join(daemon, 'node-v24.22.1-1.part'));
    fs.writeFileSync(path.join(daemon, 'run-daemon.ps1.old'), `$node = '${path.join(older, 'node.exe').toUpperCase()}'\n`);
    await ensureDaemonNode(root, f.d);
    assert.ok(fs.existsSync(older), 'run-daemon.ps1.old still names it');
    assert.ok(!fs.existsSync(path.join(daemon, 'node-v24.22.1-1.part')), "an old stage goes");
    fs.rmSync(path.join(daemon, 'run-daemon.ps1.old'));
    await ensureDaemonNode(root, f.d);
    assert.ok(!fs.existsSync(older));
    assert.ok(fs.existsSync(path.join(daemon, 'agent-node')), "the agents' record folder is not a node folder");
  });
});

test("w6603: when the daemon's node cannot be placed the answer is none, the caller keeps the node it had, and no stage is left (lothsahn's lockout rule)", async () => {
  const root = tmp();
  const bad = fake(Buffer.from('not the pinned zip'));
  assert.equal(await ensureDaemonNode(root, bad.d), undefined);
  assert.match(bad.said.at(-1)!, /^WARNING: Daemon node: could not put .*SHA-256.*the daemon keeps the node it had, and the next update tries again\.$/);
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    assert.equal(await ensureDaemonNode(root, fake(zip, { tarFails: true }).d), undefined);
    const wrong = fake(zip, { version: 'v1.0.0' });
    assert.equal(await ensureDaemonNode(root, wrong.d), undefined);
    assert.match(wrong.said.at(-1)!, /not the pinned download: its node\.exe has SHA-256/);
    assert.equal(await ensureDaemonNode(root, fake(zip, { version: 'v1.0.0', pinVersion: 'v1.0.0' }).d), undefined, 'its hash is right but it says another version');
  });
  assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).filter((n) => n.startsWith('node-')), []);
  const f = fake(Buffer.from('x'));
  assert.equal(await ensureDaemonNode(root, { ...f.d, platform: 'darwin' }), undefined, 'Windows only for now');
  assert.deepEqual(f.said, []);
});

test("w6603 (w6655's review): the daemon's node gets its own plain Medium label before it is moved into place, so Low workers' shims can start it before the daemon's label pass; a refused label keeps the node it had", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip);
    const calls: string[][] = [];
    const exec = f.d.exec;
    const d: AgentNodeDeps = { ...f.d, exec: async (cmd, args, o) => (cmd === 'icacls' && calls.push(args), exec(cmd, args, o)) };
    const exe = (await ensureDaemonNode(root, d))!;
    const grant = calls.findIndex((a) => a[1] === '/grant');
    const label = calls.findIndex((a) => a[1] === '/setintegritylevel');
    assert.ok(grant >= 0 && label > grant, 'the account gets Full (WRITE_OWNER) before the label is set');
    assert.equal(calls[grant][2], 'TEST\\worker:(OI)(CI)F');
    assert.deepEqual(calls[label].slice(1), ['/setintegritylevel', '(OI)(CI)medium']);
    assert.equal(path.basename(calls[label][0]), unpackedName, 'set on the unpacked folder, which the rename carries into place');
    assert.equal(path.dirname(exe), daemonNodeDir(root));
    const other = tmp();
    const refused = fake(zip, { icaclsFails: true });
    assert.equal(await ensureDaemonNode(other, refused.d), undefined);
    assert.match(refused.said.at(-1)!, /^WARNING: Daemon node: .*could not label .* readable to Low workers: Access is denied\..*the daemon keeps the node it had/);
    assert.deepEqual(fs.readdirSync(path.join(other, 'daemon')).filter((n) => n.startsWith('node-')), [], 'nothing unlabelled is left in place');
  });
});

test("w6865: a node the daemon's walk left No-Read-Up on (BEAST, 2026-11-28) is labelled plain Medium again after the swap, and the line says Low agents now run it", async () => {
  const root = tmp();
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const f = fake(zip, { nr: 1 });
    assert.equal(await ensureAgentNode(root, f.d), 'installed');
    assert.match(f.said.at(-1)!, /^Agent node: node reinstalled .*; Low agents could not read it \(a label keeps Low agents from reading or running it: .*\(NW,NR\)\; labelled plain Medium again\), and now run it/);
    const healthy = fake(zip);
    assert.equal(await ensureAgentNode(root, healthy.d), 'current');
    assert.match(healthy.said.at(-1)!, /; Low agents run it/);
    assert.doesNotMatch(healthy.said.at(-1)!, /WARNING/);
    // w7898: a verified node the walk left No-Read-Up on again is not swapped, and still labelled plain Medium again.
    const walked = fake(zip, { nr: 2 });   // read by the check before trust, then by the Low-run check
    assert.equal(await ensureAgentNode(root, walked.d), 'current');
    assert.equal(walked.tarInto.length, 0);
    assert.match(walked.said.at(-1)!, /^Agent node: node verified, not swapped: .*; Low agents could not read it \(.*\(NW,NR\)\; labelled plain Medium again\), and now run it\.$/);
  });
});

test('w6865: a No-Read-Up label that will not clear, or a node a Low token cannot run, is a WARNING naming the shims', async () => {
  const zip = Buffer.from('a zip');
  await pinned(zip, async () => {
    const stuck = fake(zip, { nr: 99 });
    await ensureAgentNode(tmp(), stuck.d);
    assert.match(stuck.said.at(-1)!, /; WARNING: Low agents \(and the gh and ff-pr shims\) cannot run it: .*\(NW,NR\).*labelling it plain Medium did not clear it/);
    const refused = fake(zip, { lowFails: 'run at Low it answered 0: CreateProcessAsUser failed: 5' });
    await ensureAgentNode(tmp(), refused.d);
    assert.match(refused.said.at(-1)!, /; WARNING: Low agents \(and the gh and ff-pr shims\) cannot run it: run at Low it answered 0: CreateProcessAsUser failed: 5/);
  });
});

test("w6865: readProblem finds No-Read-Up or No-Execute-Up in any of icacls's label layouts, and an unread entry", () => {
  const line = (dir: string, label: string, failed = 0) => `${dir} BEAST\\rydin:(OI)(CI)(F)\r\n${' '.repeat(dir.length + 1)}Mandatory Label\\Medium Mandatory Level:${label}\r\n\r\nSuccessfully processed 1 files; Failed processing ${failed} files\r\n`;
  assert.equal(readProblem(line('F:\\ffw\\tools\\node', '(OI)(CI)(NW)')), undefined);
  assert.equal(readProblem(line('F:\\ffw\\tools\\node', '(I)(NW)')), undefined);
  assert.match(readProblem(line('F:\\ffw\\tools\\node', '(OI)(CI)(NW,NR)'))!, /a label keeps Low agents from reading or running it: .*\(NW,NR\)/);
  assert.match(readProblem(line('F:\\ffw\\tools\\node\\node.exe', '(I)(NW,NR)'))!, /\(I\)\(NW,NR\)/);
  assert.match(readProblem(line('F:\\ffw\\tools\\node', '(OI)(CI)(NW,NX)'))!, /NX/);
  assert.match(readProblem(line('F:\\ffw\\tools\\node', '(OI)(CI)(NR)'))!, /\(NR\)/);
  assert.ok(readProblem(line('F:\\ffw\\tools\\node', '(OI)(CI)(NW)', 1)));
});
