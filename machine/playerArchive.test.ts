import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { checkPlayerArchive } from './playerArchive.ts';
import { cacheTarget, installPlayer, packPlayer } from './playerCache.ts';

// w10944: a packed player's archive is refused before tar runs unless every member and link stays inside its entry. The
// archives are made here byte by byte, so each case is the same on Windows, macOS and Linux.

const SHA = '670a034960aa11bb22cc33dd44ee55ff66778899';
const here = cacheTarget()!;

function tmp(t: { after: (f: () => void) => void }): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w10944-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

interface M {
  name: string;
  type?: string;
  link?: string;
  data?: string;
}

function member(m: M): Buffer {
  const data = Buffer.from(m.data ?? '');
  const h = Buffer.alloc(512);
  h.write(m.name, 0, 100);
  h.write('0000755\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(m.type ?? '0', 156);
  h.write(m.link ?? '', 157, 100);
  h.write('ustar\x0000', 257, 'latin1');
  h.write(`${h.reduce((a, x) => a + x, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
const pax = (key: string, value: string): M => {
  const body = ` ${key}=${value}\n`;
  let n = Buffer.byteLength(body);
  while (String(n).length + Buffer.byteLength(body) !== n) n = String(n).length + Buffer.byteLength(body);
  return { name: 'PaxHeader', type: 'x', data: `${n}${body}` };
};
const END = Buffer.alloc(1024);
const manifest: M = { name: 'build-manifest.json', data: JSON.stringify({ status: 'ok', sha: SHA, target: here }) };
const good: M[] = [manifest, { name: 'player/', type: '5' }, { name: 'player/game.txt', data: 'game data' }];

const BAD: [string, M[], RegExp][] = [
  ['a parent path', [{ name: '../escaped.txt', data: 'x' }], /has a parent path/],
  ['a parent path inside player', [{ name: 'player/../../escaped.txt', data: 'x' }], /has a parent path/],
  ['an absolute path', [{ name: '/tmp/escaped.txt', data: 'x' }], /is an absolute path/],
  ['a drive path', [{ name: 'C:/escaped.txt', data: 'x' }], /is an absolute path/],
  ['a backslash path', [{ name: 'player\\..\\..\\escaped.txt', data: 'x' }], /has a backslash or a colon/],
  ['a Windows spelling of a parent path', [{ name: 'player/.. /x', data: 'x' }], /dots and spaces only/],
  ['a parent path in a pax header', [pax('path', '../escaped.txt'), { name: 'player/ok', data: 'x' }], /has a parent path/],
  ['a parent path in a GNU long name', [{ name: '././@LongLink', type: 'L', data: '../escaped.txt\0' }, { name: 'player/ok', data: 'x' }], /has a parent path/],
  ['a file beside the entry\'s own two', [{ name: 'last-used', data: 'x' }], /not build-manifest\.json or in player/],
  ['a link out', [{ name: 'player/l', type: '2', link: '../../outside' }], /leaves the entry/],
  ['an absolute link', [{ name: 'player/l', type: '2', link: '/etc' }], /is an absolute path/],
  ['a link with a parent path inside it', [{ name: 'player/l', type: '2', link: 'd/../../../outside' }], /has a parent path inside it/],
  ['a file under a link', [{ name: 'player/l', type: '2', link: '.' }, { name: 'player/l/x', data: 'x' }], /is under a symlink/],
  ['a file under a link in another case', [{ name: 'player/Link', type: '2', link: '.' }, { name: 'player/link/x', data: 'x' }], /is under a symlink/],
  ['a file before the link it is under', [{ name: 'player/l/x', data: 'x' }, { name: 'player/l', type: '2', link: '.' }], /is under a symlink/],
  ['a hard link out', [{ name: 'player/h', type: '1', link: '../outside' }], /is not to a file of the archive/],
  ['a hard link to a link', [{ name: 'player/l', type: '2', link: 'game.txt' }, { name: 'player/h', type: '1', link: 'player/l' }], /is not to a file of the archive/],
  ['a file twice', [{ name: 'player/game.txt', data: 'y' }], /is there twice/],
  ['a device', [{ name: 'player/dev', type: '3' }], /not a file, folder or link/],
];

for (const [what, extra, why] of BAD) {
  test(`w10944: a packed player with ${what} is refused before anything is unpacked`, async (t) => {
    const dir = tmp(t);
    const cache = path.join(dir, 'cache');
    fs.mkdirSync(cache);
    const name = `player-${SHA}-${here}.tar.gz`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, gzipSync(Buffer.concat([...good, ...extra].map(member).concat(END))));
    let ran = 0;
    await assert.rejects(installPlayer(cache, file, name, { tar: async () => void ran++ }), (e: Error) => /the packed player was refused/.test(e.message) && why.test(e.message));
    assert.equal(ran, 0, 'tar never ran');
    assert.deepEqual(fs.readdirSync(cache), [], 'nothing in the cache');
  });
}

test('w10944: members after the end mark, a damaged header, a cut archive and a file that is no gzip are refused', async (t) => {
  const file = path.join(tmp(t), 'p.tar.gz');
  const body = Buffer.concat(good.map(member));
  const refused = async (b: Buffer, why: RegExp) => {
    fs.writeFileSync(file, b);
    await assert.rejects(checkPlayerArchive(file), why);
  };
  await refused(gzipSync(Buffer.concat([body, END, member({ name: '../x', data: 'x' }), END])), /members after its end/);
  const broken = Buffer.from(body);
  broken[0] ^= 1;
  await refused(gzipSync(Buffer.concat([broken, END])), /is damaged/);
  await refused(gzipSync(body), /cut off/);
  await refused(Buffer.from('not an archive'), /cannot be read/);
});

test('w10944: links that stay inside player/ and a long path are taken, as a Mac player holds them', async (t) => {
  const file = path.join(tmp(t), 'p.tar.gz');
  const long = `player/${'a'.repeat(120)}.txt`;
  const members: M[] = [
    ...good,
    { name: 'player/F', type: '5' },
    { name: 'player/F/Versions', type: '5' },
    { name: 'player/F/Versions/A', type: '5' },
    { name: 'player/F/Versions/A/lib', data: 'x' },
    { name: 'player/F/Versions/Current', type: '2', link: 'A' },
    { name: 'player/F/lib', type: '2', link: 'Versions/Current/lib' },
    { name: 'player/up', type: '2', link: '../player/game.txt' },
    { name: 'player/hard', type: '1', link: 'player/game.txt' },
    pax('path', long),
    { name: 'player/cut', data: 'x' },
  ];
  fs.writeFileSync(file, gzipSync(Buffer.concat(members.map(member).concat(END))));
  await checkPlayerArchive(file);
});

test('w10944: what this computer\'s own tar packs passes the check and installs, long and non-ASCII names and a link included', async (t) => {
  const a = path.join(tmp(t), 'a');
  const b = path.join(tmp(t), 'b');
  const entry = path.join(a, `${SHA}-${here}`);
  const deep = path.join(entry, 'player', 'd'.repeat(60), 'e'.repeat(60));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'long.txt'), 'deep');
  fs.writeFileSync(path.join(entry, 'player', 'été.txt'), 'summer');
  fs.writeFileSync(path.join(entry, 'build-manifest.json'), manifest.data!);
  // Windows lets only an administrator (or developer mode) make a link.
  if (process.platform !== 'win32') fs.symlinkSync('été.txt', path.join(entry, 'player', 'link.txt'));
  const packed = await packPlayer(a, SHA, path.join(a, 'out'));
  const got = await installPlayer(b, packed.file, path.basename(packed.file));
  assert.equal(got.fresh, true);
  assert.equal(fs.readFileSync(path.join(got.player, 'd'.repeat(60), 'e'.repeat(60), 'long.txt'), 'utf8'), 'deep');
  assert.equal(fs.readFileSync(path.join(got.player, process.platform === 'win32' ? 'été.txt' : 'link.txt'), 'utf8'), 'summer');
});
