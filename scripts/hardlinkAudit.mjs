// w8365: a read-only audit of hard links across an ffw worker install (docs/ffu-sandboxes.md "The compile cache").
// It walks the folders given (never following links or junctions), finds regular files with more than one name, and
// groups the names by file and by area (a worker's sandbox, temp folder, slot ...). On Windows a file whose other names lie
// outside the walk is resolved with `fsutil hardlink list`; on macOS and Linux they show as UNSEEN (find <root> -samefile).
// Writes nothing but <out.json>.
// Usage: node scripts/hardlinkAudit.mjs <root> <out.json> <dir>...
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const [root, out, ...roots] = process.argv.slice(2);
const win = process.platform === 'win32';
const norm = (p) => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
const R = norm(root);
const groups = new Map();
let files = 0, errs = 0;
const t0 = Date.now();
const stack = [...roots];
while (stack.length) {
  const d = stack.pop();
  let ents;
  try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { errs++; continue; }
  for (const e of ents) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { stack.push(p); continue; }
    if (!e.isFile()) continue;
    files++;
    let st;
    try { st = fs.lstatSync(p, { bigint: true }); } catch { errs++; continue; }
    if (st.nlink < 2n) continue;
    const k = `${st.dev}:${st.ino}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { nlink: Number(st.nlink), mode: Number(st.mode), uid: Number(st.uid), names: [] }));
    g.names.push(p);
  }
}
// The area a name is in: two levels under the root for the folders that hold one folder per worker, one level otherwise.
const PER = new Set(['sandboxes', 'tmp', 'ffu-sandboxes', 'unity-slots', 'claude', 'ffu-runners', 'players', 'agents']);
function area(p) {
  const n = norm(p);
  if (!(n + path.sep).startsWith(R + path.sep)) return `OUTSIDE-ROOT:${p.split(/[\\/]/).slice(0, 3).join('/')}`;
  const parts = path.relative(R, n).split(path.sep);
  if (parts[0] === 'sandboxes' && parts[1] === 'agent-work') return parts.slice(0, 3).join('/');
  return PER.has(parts[0]) ? parts.slice(0, 2).join('/') : parts[0];
}
const drive = win ? path.parse(path.resolve(root)).root.slice(0, 2) : '';
let resolved = 0;
const rows = [];
for (const g of groups.values()) {
  let names = g.names;
  if (names.length < g.nlink && win) {
    const r = spawnSync('fsutil', ['hardlink', 'list', names[0]], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) { names = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => drive + l.trim()); resolved++; }
  }
  const areas = [...new Set(names.map(area))].sort();
  const unresolved = g.nlink - names.length;
  if (unresolved > 0) areas.push(`UNSEEN x${unresolved}`);
  rows.push({ areas, nlink: g.nlink, names: names.slice(0, 4), mode: g.mode, uid: g.uid });
}
const by = new Map();
for (const r of rows) {
  const k = r.areas.join(' | ');
  const b = by.get(k) ?? { files: 0, example: r.names, nlink: r.nlink };
  b.files++;
  by.set(k, b);
}
const summary = [...by.entries()].map(([areas, b]) => ({ areas, ...b })).sort((a, b) => b.files - a.files);
const res = { host: process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? '', root, roots, files, multiLinkFiles: rows.length, resolvedWithFsutil: resolved, errs, seconds: Math.round((Date.now() - t0) / 1000), summary };
fs.writeFileSync(out, JSON.stringify(res, null, 1));
console.log(JSON.stringify({ files, multiLinkFiles: rows.length, groups: summary.length, cross: summary.filter((s) => s.areas.includes('|') || s.areas.includes('UNSEEN') || s.areas.includes('OUTSIDE')).length, errs, seconds: res.seconds }));
