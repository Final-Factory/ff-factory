import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectSlug } from '../server/claudeHome.ts';
import { moveSandboxSidecars } from './sandboxRename.ts';

function touch(p: string, content = 'x') {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

test('w9596: moveSandboxSidecars moves all per-sandbox folders and merges Claude project transcripts without copying', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-sb-rename-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const workerRoot = path.join(root, 'ffw');
  const appDir = path.join(workerRoot, 'daemon');
  const homeDir = path.join(root, 'home');
  const oldPath = path.join(workerRoot, 'sandboxes', 'slot5');
  const newPath = path.join(workerRoot, 'sandboxes', 'slot2');

  // Seed slot5 sidecars
  touch(path.join(workerRoot, 'cache', 'slots', 'slot5', 'uv', 'cache.dat'), 'slot5-uv');
  touch(path.join(workerRoot, 'players', 'slot5-0', 'slot.json'), '{"slot":"slot5-0"}');
  touch(path.join(workerRoot, 'players', 'slot5-1', 'slot.json'), '{"slot":"slot5-1"}');
  touch(path.join(workerRoot, 'gamedata', 'sandboxes', 'slot5', 'save.bin'), 'save5');
  touch(path.join(workerRoot, 'home', 'workers', 'slot5', '.gitconfig'), 'git5');
  touch(path.join(workerRoot, 'home', 'workers', 'slot5', '.claude', 'projects', projectSlug(oldPath), 'sessA.jsonl'), '{"a":1}');
  touch(path.join(workerRoot, 'home', 'editors', 'slot5', '.unity-mcp', 'status.json'), '{}');
  touch(path.join(workerRoot, 'claude', 'ff-slots', 'slot5', 'settings.json'), '{}');
  touch(path.join(workerRoot, 'test-history', 'slot5', 'run1.json'), '{}');
  touch(path.join(appDir, 'unity-mcp', 'slot5', 'port.json'), '{}');
  // Shared Claude projects dir already has an older slot2 transcript, plus slot5's transcript
  touch(path.join(workerRoot, 'claude', 'projects', projectSlug(newPath), 'old-slot2.jsonl'), '{"old":1}');
  touch(path.join(workerRoot, 'claude', 'projects', projectSlug(oldPath), 'sessB.jsonl'), '{"b":2}');
  // Stale dead slot2 cache and unleased stale player folder from deleted slot2
  touch(path.join(workerRoot, 'cache', 'slots', 'slot2', 'stale.dat'), 'stale');
  touch(path.join(workerRoot, 'players', 'slot2-0', 'slot.json'), '{"stale":true}');
  // Leased slot2-1 player folder must NOT be clobbered
  touch(path.join(workerRoot, 'players', 'slot2-1', 'leases', 'host.json'), '{"pid":999}');

  const res = moveSandboxSidecars({ fromId: 'slot5', toId: 'slot2', oldPath, newPath, workerRoot, appDir, homeDir });

  // Stale cache/slots/slot2 replaced by slot5's
  assert.equal(fs.readFileSync(path.join(workerRoot, 'cache', 'slots', 'slot2', 'uv', 'cache.dat'), 'utf8'), 'slot5-uv');
  assert.equal(fs.existsSync(path.join(workerRoot, 'cache', 'slots', 'slot5')), false);

  // Stale unleased players/slot2-0 replaced by slot5-0; leased players/slot2-1 preserved with warning
  assert.equal(fs.readFileSync(path.join(workerRoot, 'players', 'slot2-0', 'slot.json'), 'utf8'), '{"slot":"slot5-0"}');
  assert.equal(fs.existsSync(path.join(workerRoot, 'players', 'slot5-0')), false);
  assert.equal(fs.existsSync(path.join(workerRoot, 'players', 'slot2-1', 'leases', 'host.json')), true);
  assert.equal(fs.existsSync(path.join(workerRoot, 'players', 'slot5-1')), true);
  assert.ok(res.warnings.some((w) => w.includes('players/slot5-1 -> slot2-1')));

  // Other sidecars moved cleanly
  assert.equal(fs.readFileSync(path.join(workerRoot, 'gamedata', 'sandboxes', 'slot2', 'save.bin'), 'utf8'), 'save5');
  assert.equal(fs.readFileSync(path.join(workerRoot, 'home', 'workers', 'slot2', '.gitconfig'), 'utf8'), 'git5');
  assert.equal(fs.readFileSync(path.join(workerRoot, 'home', 'workers', 'slot2', '.claude', 'projects', projectSlug(newPath), 'sessA.jsonl'), 'utf8'), '{"a":1}');
  assert.equal(fs.existsSync(path.join(workerRoot, 'home', 'editors', 'slot2', '.unity-mcp', 'status.json')), true);
  assert.equal(fs.existsSync(path.join(workerRoot, 'claude', 'ff-slots', 'slot2', 'settings.json')), true);
  assert.equal(fs.existsSync(path.join(workerRoot, 'test-history', 'slot2', 'run1.json')), true);
  assert.equal(fs.existsSync(path.join(appDir, 'unity-mcp', 'slot2', 'port.json')), true);

  // Shared Claude projects merged: both old-slot2.jsonl and sessB.jsonl present under new slug, old slug gone
  assert.equal(fs.readFileSync(path.join(workerRoot, 'claude', 'projects', projectSlug(newPath), 'old-slot2.jsonl'), 'utf8'), '{"old":1}');
  assert.equal(fs.readFileSync(path.join(workerRoot, 'claude', 'projects', projectSlug(newPath), 'sessB.jsonl'), 'utf8'), '{"b":2}');
  assert.equal(fs.existsSync(path.join(workerRoot, 'claude', 'projects', projectSlug(oldPath))), false);
});
