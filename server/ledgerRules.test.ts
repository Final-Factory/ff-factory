import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterMergeReason, cameOutOf, investigationOnly, sameWorkKeys, pairDelivers, cleanupSettings, cutOffOf, deployStep, doneProblem, isRelease, mergedMentionsIn, mergePrs, pausedIn, ownerAt, partOfIdsIn, partOfReason, postDeployStep, prsOf, prUrlsIn, readyForIn, reportDelivers, reportVerdict, reportWaitsOn, requestIdsIn, stallCandidate, statusLinesIn, stillOpenIn, supersededBy, supersededIn, titleIdsIn, type PrRecord } from './ledgerRules.ts';
import { reportClip } from './sessions.ts';
import type { WorkItem } from '../shared/types.ts';
import { requestWaitOf } from '../shared/workState.ts';

const T = '2026-10-03T10:00:00.000Z';
const item = (o: Partial<WorkItem> & { id: string }): WorkItem =>
  ({ title: 'Fix the belts', brief: 'Make belts keep items.', priority: 'normal', keys: [], requestedBy: { userId: 'ben', displayName: 'Ben' }, requesters: [{ userId: 'ben', displayName: 'Ben' }], humanAsked: true, status: 'active', createdAt: T, updatedAt: T, sessionIds: [], overlaps: [], asks: 0, log: [], ...o }) as WorkItem;
const pr = (o: Partial<PrRecord> & { number: number }): PrRecord => ({ repo: 'Final-Factory/FinalFactory', url: `https://github.com/Final-Factory/FinalFactory/pull/${o.number}`, title: 'A fix', body: '', head: 'sandbox/x', base: 'develop', state: 'merged', createdAt: '2026-10-03T11:00:00Z', mergedAt: '2026-10-03T12:00:00Z', ...o });

test('settings: on every 4 hours by default, clamped, repos validated', () => {
  assert.deepEqual(cleanupSettings({}), { enabled: true, everyHours: 4 });
  assert.deepEqual(cleanupSettings({ ledger: { cleanup: { enabled: false, everyHours: 0.2, repos: ['a/b', 'bad'] } } }), { enabled: false, everyHours: 4, repos: ['a/b'] });
  assert.equal(cleanupSettings({ ledger: { cleanup: { everyHours: 1000 } } }).everyHours, 168);
  assert.equal(cleanupSettings({ ledger: { cleanup: { everyHours: 6 } } }).everyHours, 6);
});

test('a PR is a request’s only on strong evidence: its Request line, its own worker opened it after filing, or its head is the request’s branch (w340)', () => {
  assert.deepEqual(requestIdsIn('Fix\n\nRequest: w293\nrequest: W5 and more'), ['w293', 'w5']);
  assert.deepEqual(prUrlsIn('opened https://github.com/Final-Factory/ff-factory/pull/66 ok'), [{ repo: 'Final-Factory/ff-factory', number: 66 }]);
  const w = item({ id: 'w10', createdAt: '2026-10-03T10:00:00Z' });
  const none = { opened: [] };
  const all = [pr({ number: 1, body: 'Request: w10' }), pr({ number: 2, body: 'Request: w11', head: 'sandbox/x' }), pr({ number: 3, head: 'sandbox/x' }), pr({ number: 6, head: 'other' })];
  assert.deepEqual(prsOf(w, all, none).map((p) => [p.number, p.via]), [[1, 'line']], 'by line only; a shared branch, a worker’s sandbox or another request’s line do not link');
  assert.deepEqual(prsOf(w, all, { opened: [{ repo: 'Final-Factory/FinalFactory', number: 6, at: '2026-10-03T11:30:00Z' }] }).map((p) => [p.number, p.via]), [[1, 'line'], [6, 'worker']]);
  assert.deepEqual(prsOf(w, [pr({ number: 7, createdAt: '2026-10-03T09:00:00Z', mergedAt: undefined, state: 'open' })], { opened: [{ repo: 'Final-Factory/FinalFactory', number: 7, at: '2026-10-03T09:00:01Z' }] }), [], 'opened before the request was filed');
  const intake = item({ id: 'w11', source: { kind: 'ffbox-branch', untrusted: false, branch: 'ffbox/x' } });
  assert.deepEqual(prsOf(intake, [pr({ number: 8, head: 'ffbox/x' }), pr({ number: 9, head: 'develop' })], none).map((p) => [p.number, p.via]), [[8, 'branch']]);
});

test('never from related ids, a PR number in the brief or a report, or a merge from before the request was filed (w340)', () => {
  const w = item({ id: 'w339', createdAt: '2026-10-03T18:00:00Z', keys: ['pr:988'], relatedIds: ['PR 988', 'w292'], brief: 'Follow-up to #988 (the earlier bay tier).' });
  const early = pr({ number: 988, head: 'sandbox/bay', createdAt: '2026-10-03T12:00:00Z', mergedAt: '2026-10-03T14:00:00Z' });
  assert.deepEqual(prsOf(w, [early], { opened: [] }), [], 'related, in the brief, and merged before filing');
  assert.deepEqual(prsOf(w, [early], { opened: [{ repo: early.repo, number: 988, at: '2026-10-03T19:00:00Z' }] }), [], 'even if a worker’s report mentions it: it merged before the request was filed');
  assert.deepEqual(prsOf(w, [{ ...early, body: 'Request: w339' }], { opened: [] }), [], 'nor does a Request line revive a merge from before filing');
});

test('a worker that does requests one after another opens each one’s PRs for the request it was on', () => {
  const a = { id: 'w314', createdAt: '2026-10-03T10:00:00Z' };
  const b = { id: 'w324', createdAt: '2026-10-03T16:00:00Z' };
  assert.equal(ownerAt([a, b], '2026-10-03T12:00:00Z')?.id, 'w314');
  assert.equal(ownerAt([a, b], '2026-10-03T17:00:00Z')?.id, 'w324');
  assert.equal(ownerAt([a, b], '2026-10-03T09:00:00Z'), undefined, 'before either was filed');
});

test('stored PRs keep their note while the state holds, and take gh’s state when it moves', () => {
  const stored = [{ repo: 'a/b', number: 7, state: 'open' as const, noted: 'x', via: 'line' as const }];
  assert.equal(mergePrs(stored, [pr({ repo: 'a/b', number: 7, state: 'open' })])[0].noted, 'x');
  const moved = mergePrs(stored, [pr({ repo: 'a/b', number: 7, state: 'merged', sha: 'c'.repeat(40) })])[0];
  assert.deepEqual([moved.state, moved.noted, moved.sha, moved.via], ['merged', undefined, 'c'.repeat(40), 'line']);
  assert.deepEqual(mergePrs([{ repo: 'a/b', number: 8, state: 'merged' }], []), [], 'a link from before w340 has no evidence and goes');
});

test('a PR that says Part of: wNNN is linked, but its merge leaves the request open; a Request line wins (w424)', () => {
  const w = item({ id: 'w424', createdAt: '2026-10-03T10:00:00Z' });
  assert.deepEqual(requestIdsIn('Fix\n\nPart of: w424\nRequest: w9'), ['w424', 'w9']);
  assert.deepEqual(partOfIdsIn('Fix\n\npart of: W424\n'), ['w424']);
  assert.deepEqual(partOfIdsIn('Part of: w424\nRequest: w424'), [], 'a Request line for the same request wins');
  const linked = prsOf(w, [pr({ number: 99, body: 'Part of: w424' }), pr({ number: 100, body: 'Request: w424' })], { opened: [] });
  assert.deepEqual(linked.map((p) => [p.number, p.via, p.partOf]), [[99, 'line', true], [100, 'line', false]]);
  // Stored: the flag stays while a later lookup by number (no link evidence of its own) refreshes the PR's state.
  const stored = mergePrs([], linked.slice(0, 1));
  assert.equal(stored[0].partOf, true);
  assert.equal(mergePrs(stored, [pr({ number: 99, state: 'merged' })])[0].partOf, true);
  assert.equal(mergePrs(stored, [{ ...pr({ number: 99, body: 'Request: w424' }), via: 'line', partOf: false }])[0].partOf, undefined, 'its description now says Request');
  assert.match(partOfReason('w424', stored)!, /PR #99 is one step of it \(its description says Part of: w424\); more follows/);
  assert.equal(partOfReason('w424', mergePrs([], linked)), undefined, 'the last to merge (#100, same time, higher number last) is a Request PR');
  const later = mergePrs([], [{ ...linked[1], mergedAt: '2026-10-03T11:00:00Z' }, { ...linked[0], mergedAt: '2026-10-03T13:00:00Z' }]);
  assert.match(partOfReason('w424', later)!, /PR #99/, 'a Part of PR that merged last keeps it open');
});

test('a long final report is kept by its start and its end, so "still open" at the end is seen (w424, closed twice)', () => {
  // w424's worker ended long reports with "w424: still open: …"; lastResult kept only the first 1200 characters.
  const report = `**TL;DR:** The crash-safety fix is merged: PR #100. ${'Details of the change and the tests. '.repeat(60)}\n\nw424: still open: lothsahn's deploy, then add_machine, the migration and the restart test`;
  const oldClip = report.slice(0, 1200) + `\n… (${report.length - 1200} more chars)`;
  const base = { title: 'FF Factory: workers keep running through portal restarts', brief: 'Migrate the sandboxes.' };
  assert.equal(afterMergeReason(base, [oldClip]), undefined, 'the old clip lost the line: the merge closed the request');
  const kept = reportClip(report);
  assert.ok(kept.length < report.length && kept.startsWith('**TL;DR:** The crash-safety fix is merged'));
  assert.ok(kept.endsWith('the migration and the restart test'));
  assert.match(afterMergeReason(base, [kept])!, /more is coming.*still open/);
  assert.equal(reportClip('short'), 'short');
});

test('what is left after a merge: a release, a check, several PRs, a worker saying more, a question', () => {
  const base = { title: 'Fix the belts', brief: 'Make belts keep items.' };
  assert.equal(afterMergeReason(base, ['Done, merged as #5.']), undefined);
  assert.match(afterMergeReason({ title: 'Release 0.50.0.60', brief: 'Cut it.' }, [])!, /patch notes are posted/);
  assert.ok(isRelease({ title: 'x', brief: 'Use /ff-agents:ci-release and post the patch notes.' }));
  assert.match(afterMergeReason({ ...base, brief: 'Then run a 2-peer check after the merge.' }, [])!, /after the merge/);
  assert.match(afterMergeReason({ ...base, brief: 'Run the paired determinism audit when it lands.' }, [])!, /after the merge/);
  assert.match(afterMergeReason({ ...base, brief: 'Plan: PR1 data, PR2 presentation.' }, [])!, /more than one PR/);
  assert.match(afterMergeReason(base, ['PR 1 is merged. The second PR is next.'])!, /more is coming/);
  assert.match(afterMergeReason({ ...base, question: { text: 'Co-op?', at: T } }, [])!, /question/);
});

test('a final report counts only when it says plainly that the work is done and nothing is left or asked', () => {
  assert.equal(reportVerdict('All done. The belts keep their items now.'), 'delivered');
  assert.equal(reportVerdict('Delivered: the copy is in the Screenshots folder.'), 'delivered');
  assert.equal(reportVerdict('The research is complete, nothing more to do.'), 'delivered');
  assert.equal(reportVerdict('Done with step one. Next steps: open the second PR.'), 'more');
  assert.equal(reportVerdict('It is finished. Should I also tidy the logs?'), 'more');
  assert.equal(reportVerdict('Blocked: the editor will not start. Done otherwise.'), 'more');
  assert.equal(reportVerdict('I looked at the belts and found three causes.'), 'unsure');
  assert.equal(reportVerdict(undefined), 'unsure');
  assert.equal(reportVerdict('The release is live and the notes are posted.', true), 'unsure', 'a release must link its notes');
  assert.equal(reportVerdict('Release 0.50.0.60 is live on development. Notes posted: https://discord.com/channels/530867164866150410/1069745561672106015/1290000000000000001. Done.', true), 'delivered');
});

test('a stop is cut off by a limit, a restart or a refused tool; anything else is not', () => {
  const s = (o: object) => ({ status: 'stopped' as const, ...o });
  assert.equal(cutOffOf({ status: 'running' }, ['usage limit']), undefined, 'running is not cut off');
  assert.equal(cutOffOf(s({ statusDetail: 'You hit your limit · resets 3pm' }), [])?.kind, 'limit');
  assert.equal(cutOffOf(s({}), ['Claude AI usage limit reached|1759500000'])?.kind, 'limit');
  assert.equal(cutOffOf({ status: 'error', statusDetail: 'Permission denied by the guard: a push to master' }, [])?.kind, 'refused');
  assert.equal(cutOffOf(s({ turnOpenSince: T }), [])?.kind, 'restart');
  assert.equal(cutOffOf(s({ statusDetail: 'stopped by app restart' }), [])?.kind, 'restart');
  assert.equal(cutOffOf(s({}), ['all good']), undefined);
});

test('stalling: waiting requests are not candidates; a newer finished release or strong overlap supersedes', () => {
  assert.equal(stallCandidate(item({ id: 'w1' })), true);
  assert.equal(stallCandidate(item({ id: 'w1', status: 'question' })), false);
  assert.equal(stallCandidate(item({ id: 'w1', status: 'done' })), false);
  assert.equal(stallCandidate(item({ id: 'w1', approval: { state: 'pending' } })), false);
  const old = item({ id: 'w1', title: 'Release 0.50.0.50', brief: 'ci-release', createdAt: '2026-09-20T00:00:00Z' });
  const newer = item({ id: 'w9', title: 'Release 0.50.0.58', brief: 'ci-release', status: 'done', createdAt: '2026-09-29T00:00:00Z', updatedAt: '2026-09-30T00:00:00Z' });
  assert.equal(supersededBy(old, [newer], [])?.id, 'w9');
  assert.equal(supersededBy(old, [{ ...newer, createdAt: '2026-09-10T00:00:00Z', updatedAt: '2026-09-11T00:00:00Z' }], []), undefined, 'older than the request');
  const plain = item({ id: 'w2', createdAt: '2026-09-20T00:00:00Z' });
  const covers = item({ id: 'w8', status: 'done', updatedAt: '2026-09-25T00:00:00Z' });
  assert.equal(supersededBy(plain, [covers], [{ ref: 'w8' }])?.id, 'w8');
  assert.equal(supersededBy(plain, [covers], []), undefined);
});

test('w11219: a request never counts as superseded by the one it came out of, nor a fix by an investigation', () => {
  const audit = item({ id: 'w10349', title: "w10328 audit, combat and enemies: check FF1's fixed bugs against FFU (investigation only)", status: 'done', createdAt: '2026-12-23T08:33:00Z', updatedAt: '2026-12-24T09:35:00Z' });
  const fix = item({ id: 'w10681', title: "FFU: the Spawner Chest's item picker does not list the enemy ships", brief: 'Found by w10349, row CB-0032.', createdAt: '2026-12-23T18:01:00Z' });
  const strong = [{ ref: 'w10349' }];
  assert.equal(supersededBy(fix, [audit], strong), undefined);
  assert.equal(investigationOnly(audit), true);
  assert.equal(investigationOnly(item({ id: 'w9312', title: 'FFU vs FF1 bug pass, area: power and heat (investigate only; hand up each bug)' })), true);
  assert.equal(investigationOnly(item({ id: 'w1', title: 'Fix the read-only audit log' })), false);
  // Each half alone: named by the fix but not an investigation, and an investigation the fix does not name.
  const work = { ...audit, title: 'FFU combat pass', brief: 'Fix what is broken.' };
  assert.equal(supersededBy(fix, [work], strong), undefined, 'named in the brief');
  assert.equal(supersededBy({ ...fix, brief: 'A picker bug.', relatedIds: ['w10349'] }, [work], strong), undefined, 'a related id');
  const handed = { ...work, handedUp: { worker: 's1', at: T, count: 1, items: [], to: ['ben'], filed: ['w10681'] } };
  assert.equal(supersededBy({ ...fix, brief: 'A picker bug.' }, [handed], strong), undefined, 'handed up');
  assert.equal(supersededBy({ ...fix, brief: 'A picker bug.' }, [audit], strong), undefined, 'an investigation');
  assert.equal(supersededBy({ ...fix, title: 'Look again (investigation only)', brief: '' }, [audit], strong)?.id, 'w10349', 'an investigation can cover another');
  // An id is matched whole, and a later request that did the work still supersedes, one the old request names too.
  assert.equal(cameOutOf(item({ id: 'w5', brief: 'See w103490.', createdAt: '2026-12-25T00:00:00Z' }), audit), false);
  const later = { ...work, id: 'w10900', createdAt: '2026-12-24T00:00:00Z' };
  assert.equal(supersededBy({ ...fix, relatedIds: ['w10900'] }, [later], [{ ref: 'w10900' }])?.id, 'w10900');
  assert.deepEqual(sameWorkKeys(['work:w10349', 'pr:12', 'spec:098']), ['pr:12', 'spec:098']);
});

test('w419: DONE lines, what a DONE still misses, and when the follow-up is due', async () => {
  const { doneIdsIn, doneProblem, followUpDue, FOLLOW_UP_QUIET_MS, FOLLOW_UP_EVERY_MS } = await import('./ledgerRules.ts');
  assert.deepEqual(doneIdsIn('Merged.\n\nDONE: w342\n- **DONE: W12**\n> DONE w7.'), ['w342', 'w12', 'w7']);
  // w2614: the w2555 worker's report (a parenthesised title, then bold text) and other forms with text after the id.
  assert.deepEqual(doneIdsIn("DONE: w2555 (make it obvious when the player's Von Neumann probe takes damage) **TL;DR:** the hit glow merged."), ['w2555']);
  assert.deepEqual(doneIdsIn('**DONE: w12** (title)\nDONE: w7 — merged\nDONE: w8: merged\nDONE: w9 - merged'), ['w12', 'w7', 'w8', 'w9']);
  assert.deepEqual(doneIdsIn('DONE: w12 (the other one is w13)\nDONE: w130 and w131\nDONE: w14x'), ['w12'], 'only the line\'s first id; prose after it is no DONE');
  assert.deepEqual(doneIdsIn('Reply DONE: w342 when sure.\nDONE: w342 and more text\nDONE: wNNN'), [], 'only a line of its own counts');
  // w4968: a full stop or semicolon, then prose (cf9dfb2f's w4964 line); "w4.5" is no sentence end.
  assert.deepEqual(doneIdsIn('DONE: w4964. ffu PR #924 merged as ad75b93d.\nDONE: w20; merged\nDONE: w4.5 x\nw4963: still open: CI'), ['w4964', 'w20']);
  const base = { title: 'Fix it', brief: 'Make it work.', prs: [{ repo: 'r/r', number: 1, state: 'merged' as const }] };
  assert.equal(doneProblem(base, 'Done.'), undefined);
  assert.match(doneProblem({ ...base, prs: [...base.prs, { repo: 'r/r', number: 2, state: 'open' as const }] }, 'Done.')!, /PR #2 is still open/);
  assert.match(doneProblem({ ...base, title: 'Release 0.50.0.77' }, 'It is live.')!, /link the posted notes/);
  assert.equal(doneProblem({ ...base, title: 'Release 0.50.0.77' }, 'Live on development. Notes: https://discord.com/channels/1/2/3'), undefined);
  assert.match(doneProblem({ ...base, brief: 'Plan: PR1 data, PR2 presentation.' }, 'Merged.')!, /plans more than one PR/);
  assert.equal(doneProblem({ ...base, brief: 'Plan: PR1 data, PR2 presentation.' }, 'Both PRs merged.'), undefined);
  const T = Date.parse('2026-10-05T01:43:00Z');
  const merged = { prs: [{ repo: 'r/r', number: 1024, state: 'merged' as const, at: new Date(T).toISOString() }] };
  assert.equal(followUpDue(merged, [], () => false), T + FOLLOW_UP_QUIET_MS);
  assert.equal(followUpDue({ ...merged, followUp: { at: new Date(T + 7 * 3_600_000).toISOString(), sessionId: 's' } }, [], () => false), T + 7 * 3_600_000 + FOLLOW_UP_EVERY_MS, 'once a day after a question');
});

test('w515: a release is a title that cuts, ships, names or posts one; "release" in passing, or a patch notes line, is not one', () => {
  const brief = 'Fix it.';
  // Real release requests' titles in the ledger (2026-09-29 to 2026-10-06).
  for (const title of [
    'Shepherd all of Lothsahn\'s open FinalFactory PRs to merge (fix conflicts, wait for CI), then cut release 0.50.0.53',
    'Post the 0.50.0.53 patch notes as Max in #dev-patch-notes from LothDesktop once the release is live',
    'Release 0.50.0.54 to multiplayer-beta tonight once the current fixes land (after .53)',
    'Hotfix release 0.50.0.55 to multiplayer-beta as soon as the mega-wave cap (w92) merges',
    'Write the 0.50.0.58 release notes (build cut from master by lothsahn) and post them on Discord once live',
    'Merge #997, #1018 and #1021, then cut a develop release (0.50.0.73) with patch notes',
    'Cut 0.50.0.75 right after 0.50.0.74 is live, to ship blueprint folders (#1047)',
    'Release Build 79 from develop now (FFBox lane), then post patch notes in #dev-patch-notes',
  ])
    assert.ok(isRelease({ title, brief }), title);
  // Not releases: w395, w216, the demo check, the VM update, and w487 (its brief adds a patch notes line).
  for (const title of [
    'Switch versioning to a single build number ("Build 576"), without breaking saves, MP or the release pipeline',
    'Make the release flow unambiguous: one documented, checked truth of what FFBox uploads and sets live',
    'Release-readiness check: the DEMO build for tomorrow (the demo toggle, demo builds, restricted techs)',
    'Portal VM: make "fffctl update" blocking, streaming progress until the new release is verified',
  ])
    assert.ok(!isRelease({ title, brief }), title);
  const w487 = { title: 'Connector merge: two belts feeding one at equal rates should alternate items fairly (like Factorio); fix carefully', brief: 'Done when all of the above holds and the PR is merged once it\'s green and verified. Add a patch notes line.' };
  assert.ok(!isRelease(w487));
  assert.equal(afterMergeReason(w487, []), undefined);
  assert.ok(isRelease({ title: 'Ship it', brief: 'Bump the version, then post the patch notes as Max.' }));
});

test('w515: a 2-peer check or a paired audit is a step after the merge only where the brief puts it after the merge', () => {
  const title = 'Fix it';
  // Before the merge: the briefs of w408, w411, w449, w454 and w484 (their "Done when" ends in the merge).
  for (const brief of [
    'Failing-first test; paired audit and a 2-peer built run deleting a full connector (host and client). Merge when verified and green.',
    'Built players, host plus 2 clients: the fingerprints match for several minutes after. Measured, in built players with 2 peers. Fast suite and CI green; a clip of the switch from a client\'s view; then merge (don\'t hold the PR).',
    'single player and a 2-peer multiplayer check. 5. Merge the PR once it\'s green and verified (merge by default).',
    'it\'s checked against Ben\'s words, plus single player and a 2-peer check; the PR is merged once it\'s green and visually verified.',
    'a 2-peer check passes;\n- the PR is merged once it\'s green and verified.',
  ])
    assert.equal(afterMergeReason({ title, brief }, []), undefined, brief);
  // After the merge, said so.
  for (const brief of [
    'Then run a 2-peer check after the merge.',
    'Run the paired determinism audit when it lands.',
    'Do a post-merge soak on develop.',
    'Once merged, watch the nightly.',
    'Merge with tests green, then deploy the usual way.',
  ])
    assert.match(afterMergeReason({ title, brief }, [])!, /after the merge/, brief);
});

test('w515: an open PR gh could not read is "couldn\'t verify", not "still open"; a report saying a linked PR merged is found', () => {
  const w = { title: 'Fix it', brief: 'Make it work.', prs: [{ repo: 'o/r', number: 7, state: 'open' as const }] };
  assert.match(doneProblem(w, 'DONE: w1')!, /^PR #7 is still open/);
  assert.match(doneProblem(w, 'DONE: w1', [7])!, /^couldn't verify PR #7 on GitHub just now/);
  const prs = [{ repo: 'o/r', number: 1089, state: 'open' as const }, { repo: 'o/r', number: 12, state: 'merged' as const }];
  assert.deepEqual(mergedMentionsIn('PR #1089 (w454) was merged into develop at 01:32 UTC.', prs).map((p) => p.number), [1089]);
  assert.deepEqual(mergedMentionsIn('https://github.com/o/r/pull/1089 merged', prs).map((p) => p.number), [1089]);
  assert.deepEqual(mergedMentionsIn('PR #1089 is open, waiting on CI.', prs), []);
  assert.deepEqual(mergedMentionsIn('PR #10890 merged.', prs), []);
});

test('w631: a status line says what is left ("w12: still open: …", "NOT DONE: w12 …"); a mention in a sentence or a DONE line is not one', () => {
  const lines = stillOpenIn('Merged #12.\nw12: still open: the 2-peer check\n- **w13: still open** — the notes\nNOT DONE: w14: the deploy\nI said w15: still open earlier.\nDONE: w16');
  assert.deepEqual([...lines.keys()], ['w12', 'w13', 'w14']);
  assert.equal(lines.get('w12'), 'w12: still open: the 2-peer check');
  assert.equal(lines.get('w14'), 'NOT DONE: w14: the deploy');
});

test('w631: a deploy is the only step left when nothing else after the merge is: the portal, the machines, or neither', () => {
  const w = item({ id: 'w1' });
  assert.equal(deployStep(w, ['Merged as #193.']), undefined, 'nothing is left at all');
  assert.deepEqual(deployStep(w, ["Merged as #193. Waiting on the portal deploy, which needs lothsahn's own words."]), { portal: true, machines: false });
  assert.deepEqual(deployStep(w, ['Merged. Still to do: update the worker machines (beast, lothdesktop).']), { portal: false, machines: true });
  assert.deepEqual(deployStep(item({ id: 'w2', brief: 'Fix the daemon. Merge, then deploy the portal and update the machines.' }), ['Merged.']), { portal: true, machines: true });
  // Something besides the deploy is left: an audit, a release, a question, a plan of PRs, or more work in the report.
  assert.equal(deployStep(item({ id: 'w3', brief: 'Fix it, then run the paired determinism audit after the merge.' }), ['Merged. Waiting on the portal deploy.']), undefined);
  assert.equal(deployStep(item({ id: 'w4', title: 'Release 0.50.0.80' }), ['Merged. Waiting on the deploy.']), undefined);
  assert.equal(deployStep(item({ id: 'w5', question: { text: 'which one?', at: T } }), ['Waiting on the deploy.']), undefined);
  assert.equal(deployStep(w, ['Merged. Waiting on the portal deploy. The second PR is next.']), undefined);
  assert.equal(deployStep(w, ['Merged. After the deploy, run the nightly soak.']), undefined, 'a sentence naming another step is never set aside');
});

test('w631: a PR title names its request at its start or as its trailing ids only; a step is a part', () => {
  assert.deepEqual(titleIdsIn('w604/w556: warm the shader variants at boot on Windows too'), { ids: ['w604', 'w556'], part: false });
  assert.deepEqual(titleIdsIn('w605 (1): a portal update no longer blocks the workers'), { ids: ['w605'], part: true });
  assert.deepEqual(titleIdsIn('Mass driver link highlight: 40% brighter (w184)'), { ids: ['w184'], part: false });
  assert.deepEqual(titleIdsIn('KNN: a ship holds no neighbours (w197/w214)'), { ids: ['w197', 'w214'], part: false });
  assert.deepEqual(titleIdsIn('w186: smooth-motion architecture, research and plan (docs only, do not merge yet)'), { ids: ['w186'], part: true });
  for (const t of ['Desync report: a bot\'s cargo (w170 diagnostics)', 'Construction bots (deconstruction 15% slower since w170)', 'Load: remap item ids; w292 index-shift regression', 'Station ships change frame (w165 follow-up)', 'Revert "w551: Ringed Gas Giant" (#1161)']) assert.deepEqual(titleIdsIn(t).ids, [], t);
  // prsOf links by the title, also when the description says it is another request's (a takeover).
  const w = item({ id: 'w556', createdAt: '2026-10-01T00:00:00Z' });
  const linked = prsOf(w, [pr({ number: 1196, title: 'w604/w556: warm the variants', body: 'Request: w604' }), pr({ number: 900, title: 'Desync report (w556 diagnostics)' })], { opened: [] });
  assert.deepEqual(linked.map((p) => [p.number, p.via, p.partOf]), [[1196, 'title', false]]);
});

test('w741: the Learned: line of a DONE report', async () => {
  const { learnedIn, learnedProblem } = await import('./ledgerRules.ts');
  assert.equal(learnedIn('Merged.\nDONE: w1\nLearned: nothing new'), 'nothing new');
  assert.equal(learnedIn('- **Learned:** `unity-ui/ugui-pitfalls.md` (a layout rect is not what is drawn)'), '`unity-ui/ugui-pitfalls.md` (a layout rect is not what is drawn)');
  assert.equal(learnedIn('What I learned: a lot.\nDONE: w1'), undefined, 'only a line that starts with it');
  assert.equal(learnedIn('Done. And I learned: a lot.\nDONE: w1'), undefined, 'mid-line only as its own sentence, capital L');
  assert.equal(learnedIn('DONE: w4964. pre-1.0: no. Learned: nothing new; the skip is in ci.yml.'), 'nothing new; the skip is in ci.yml.', 'w4968');
  assert.equal(learnedIn('Learned:'), undefined, 'and says something');
  assert.match(learnedProblem({}, 'DONE: w1')!, /add a line `Learned:/);
  assert.equal(learnedProblem({}, 'DONE: w1\nLearned: nothing new'), undefined);
  assert.match(learnedProblem({ reopenedAt: '2026-10-08T23:20:00Z' }, 'Learned: Nothing new.')!, /a person reopened it/);
  assert.equal(learnedProblem({ reopenedAt: '2026-10-08T23:20:00Z' }, 'Learned: no check possible: the bug was in the Steam client'), undefined);
  assert.equal(learnedProblem({ reopenedAt: '2026-10-08T23:20:00Z' }, 'Learned: done.md item 2 (final-factory-agents #19)'), undefined);
  // w8978 (lothsahn for Ben, 2026-12-22): a task may report the problem instead of adding a rule, except on a reopen.
  assert.equal(learnedProblem({}, 'DONE: w1\nLearned: problem: the bench ticket queued 40 min behind a soak, bench_queue.py'), undefined);
  assert.match(learnedProblem({}, 'DONE: w1')!, /`Learned: problem: <what got in the way, where>`/);
  assert.match(learnedProblem({ reopenedAt: '2026-10-08T23:20:00Z' }, 'Learned: problem: the still was stale')!, /a person reopened it/);
});

test('w890: postDeployStep finds the check a worker puts after a deploy, and nothing in a report that only waits for the deploy', () => {
  const w889 = `w889: still open: waiting on Ben to give the go-ahead for the portal deploy of 65b1d27 and to add "Actions: Read-only" to the portal's D7 token; then I verify a live PR read and the health check`;
  assert.equal(postDeployStep([w889]), 'then I verify a live PR read and the health check');
  assert.equal(postDeployStep(['Merged. Once the portal is deployed, I verify the live read.']), 'Once the portal is deployed, I verify the live read');
  assert.equal(postDeployStep(['Merged as #193. After the deploy I will check the health endpoint.']), 'After the deploy I will check the health endpoint');
  // Only the deploy is waited for (w631's reports): nothing is left for the worker.
  assert.equal(postDeployStep(["Merged as #193. Waiting on the portal deploy, which needs lothsahn's own words."]), undefined);
  assert.equal(postDeployStep(['Merged. Waiting on the portal deploy.']), undefined);
  // A check that is not about a deploy.
  assert.equal(postDeployStep(['Then I verify the build. The deploy is lothsahn\'s.']), undefined);
  assert.equal(postDeployStep([]), undefined);
});

test('w915: pausedIn reads a worker\'s set-aside lines, by request, as written; a sentence that only mentions one is not a line', () => {
  const text = 'On w911 now.\n\n**w909**: paused: the runner group needs an admin\n- w910 - set aside until w911 lands\nIt says w912: paused somewhere in a sentence.\nw913: still open: the audit';
  assert.deepEqual([...pausedIn(text)], [['w909', 'w909**: paused: the runner group needs an admin'], ['w910', 'w910 - set aside until w911 lands']]);
  assert.equal(pausedIn('').size, 0);
});

test('w1869, w2426: a report delivers what a request blocked on it waits for only with DONE, a "For <waiter>:" line, or a wait on it', () => {
  // w1820 waited on w1785's timing; this progress line cleared it.
  assert.equal(reportDelivers('B building.\n\nw1785: still open: the LothDesktop A/B is running…', 'w1785', 'w1820'), false);
  assert.equal(reportDelivers('**w1785: paused:** w1790 first', 'w1785', 'w1820'), false);
  assert.equal(reportDelivers('NOT DONE: w1785 the A/B', 'w1785', 'w1820'), false);
  assert.equal(reportDelivers('Timing: 41 ms.\n\n**For w1820:** A 41.2 ms, A 41.0 ms\n\nw1785: still open: the PR', 'w1785', 'w1820'), true);
  assert.equal(reportDelivers('For w1821: something else\n\nw1785: still open: the PR', 'w1785', 'w1820'), false, 'addressed to another request');
  assert.equal(reportDelivers('Learned: nothing new\nDONE: w1785', 'w1785', 'w1820'), true);
  assert.equal(reportDelivers('Timing table in specs/633/timing.md.', 'w1785', 'w1820'), false, 'no status line at all: no longer (w2426)');
  assert.equal(reportDelivers('w1790: still open: the clips', 'w1785', 'w1820'), false, "only another request's progress");
  assert.equal(reportDelivers('w1785 timing is in timing.md.\nw1790: still open: the clips', 'w1785', 'w1820'), false, 'naming it is no result (w2426)');
  assert.equal(reportDelivers(undefined, 'w1785', 'w1820'), false);
});

test('w2357: a report that says it waits on the waiter delivers to it (w2338 waited on w2335\'s commit while w2335 waited on its report)', () => {
  const r = "Master side: 41.2 ms.\n\nw2338: still open: waiting for w2335's worker 9524a4bc to send its fix commit on sandbox/slot3-w2335, then the fix-side legs on biscuit";
  assert.equal(reportWaitsOn(r, 'w2338', 'w2335'), true);
  assert.equal(reportDelivers(r, 'w2338', 'w2335'), true);
  assert.equal(reportWaitsOn(r, 'w2338', 'w2320'), false, 'another waiter');
  assert.equal(reportDelivers(r, 'w2338', 'w2320'), false);
  assert.equal(reportWaitsOn("**w2338: paused:** waiting on w2335's commit", 'w2338', 'w2335'), true);
  assert.equal(reportWaitsOn('w2338: still open: the A/B is running', 'w2338', 'w2335'), false);
  assert.equal(reportWaitsOn("w2335: still open: w2338's numbers", 'w2338', 'w2335'), false, 'a line about another request');
});
test("w2377: a timed leg's turn delivers to its parent only with a For line, DONE or a wait on it; a status-only turn or \"understood\" does not", () => {
  const status = "Still queued.\n\nw2338: still open: fix-side legs at e947f566c4 on sandbox/slot3-w2335 queued for biscuit's bench ticket";
  assert.equal(reportWaitsOn(status, 'w2338', 'w2335'), false, 'a branch named after the parent is no wait on it');
  assert.equal(reportDelivers(status, 'w2338', 'w2335'), false);
  assert.equal(reportDelivers('Understood: I will wait for the bench ticket.', 'w2338', 'w2335'), false, 'a reply with no still-open line');
  assert.equal(reportDelivers('Understood: I will wait for the bench ticket.', 'w2338', 'w2320'), false, 'any other waiter too (w2426)');
  assert.equal(reportDelivers(`${status}\n\nFor w2335: master 41.2 ms, fix 30.1 ms (specs/w2338/ab.md).`, 'w2338', 'w2335'), true, 'a partial result with a For line');
  assert.equal(reportDelivers('Both sides timed.\n\nDONE: w2338', 'w2338', 'w2335'), true);
  assert.equal(reportDelivers("w2338: still open: waiting for w2335's worker to push its fix commit", 'w2338', 'w2335'), true, 'a wait on the parent (w2357)');
});

test("w2426: a pair run delivers to its asker only by the host leg's For line with DONE, or every leg's DONE; a client leg's turn end never does", () => {
  // w2425's client leg f4e9f56c, 2026-10-27 21:00 and 21:01 UTC, while the host leg was still building: w2419 resumed on both.
  const client1 = 'My client player of 7dd91b2c6c is built (manifest confirms the commit). I\'ve told the host I\'m ready and am now waiting for its "listening" message with the port and seed.';
  const client2 = 'Nothing has changed: my client player of 7dd91b2c6c is built and I\'m still waiting for the host leg (beast/slot4) to say it is listening. The "For w2419:" result line will come from the host leg\'s report once the run is over.';
  for (const c of [client1, client2]) {
    assert.equal(reportDelivers(c, 'w2425', 'w2419'), false, 'no status line: no delivery');
    assert.equal(pairDelivers([undefined, c], 'w2425', 'w2419'), false, 'the host has not reported');
  }
  assert.equal(pairDelivers([undefined, 'For w2419: PASS\n\nDONE: w2425'], 'w2425', 'w2419'), false, "a client leg's For line and DONE: the host has not reported");
  assert.equal(pairDelivers(['Host built.\n\nw2425: still open: running the game', client2], 'w2425', 'w2419'), false, 'host mid-run');
  assert.equal(pairDelivers(['For w2419: PASS, 4800 heartbeats, hashes match\n\nw2425: still open: waiting for the client to end', client2], 'w2425', 'w2419'), false, 'the host result without its DONE');
  assert.equal(pairDelivers(['For w2419: PASS, 4800 heartbeats, hashes match\n\nDONE: w2425', client2], 'w2425', 'w2419'), true, "the host's result and DONE");
  assert.equal(pairDelivers(['Run over (result in my earlier report).\nDONE: w2425', 'Client side clean.\nDONE: w2425'], 'w2425', 'w2419'), true, 'every leg ended');
  assert.equal(pairDelivers(["w2425: still open: waiting for w2419's worker to push a fix commit", client2], 'w2425', 'w2419'), true, 'the host waits on the asker (w2357)');
  assert.equal(pairDelivers([undefined, "w2425: still open: waiting for w2419's worker to push a fix commit"], 'w2425', 'w2419'), false, "a client's wait line is no result");
  assert.equal(pairDelivers([], 'w2425', 'w2419'), false, 'not started');
});

test('w2446: a release is what the request did: a bump PR is one; PRs only in the harness repos are not, whatever the title says', () => {
  // w2444 as filed (2026-10-28): harness work on the release skill; its DONE was refused for patch notes it never had to post
  const w2444 = {
    title: 'Release harness: post patch notes once live on development; never gate them on a Steam branch choice',
    brief: 'Goal: release workers post a release\'s patch notes as Max in #dev-patch-notes as soon as the build is live on the Steam development branch.',
    constraints: '',
  };
  const harness = [{ repo: 'Final-Factory/ff-factory', number: 740, state: 'merged' as const, head: 'w2444-release-notes-live' }];
  assert.ok(isRelease(w2444), 'no PR yet: its words are all the ledger has');
  assert.equal(isRelease({ ...w2444, prs: harness }), false);
  assert.equal(doneProblem({ ...w2444, prs: harness }, 'Done: both PRs are merged on green CI.'), undefined);
  assert.equal(afterMergeReason({ ...w2444, prs: harness }, ['Done.']), undefined);
  const skills = [...harness, { repo: 'Final-Factory/final-factory-agents', number: 445, state: 'merged' as const }];
  assert.equal(isRelease({ ...w2444, prs: skills }), false);
  // a game PR next to them: the words count again
  assert.ok(isRelease({ ...w2444, prs: [...skills, { repo: 'Final-Factory/FinalFactory', number: 2750, state: 'merged' as const }] }));
  // a version bump PR (trigger-ci-release.sh pushes release/<version>, the urgent lane urgent/<version>) is a release run
  const bump = (head: string) => ({ title: 'Push a new dev build for the testers', brief: 'Do it.', prs: [{ repo: 'Final-Factory/FinalFactory', number: 2751, state: 'merged' as const, head }] });
  assert.ok(isRelease(bump('release/1.0.0.23')));
  assert.ok(isRelease(bump('urgent/1.0.0.24')));
  assert.equal(isRelease(bump('w2440-notes')), false);
  assert.match(doneProblem(bump('release/1.0.0.23'), 'Merged.')!, /link the posted notes/);
});

test('w3248: SUPERSEDED lines name the request and what covers it, markdown allowed; a mention in a sentence is not one', () => {
  assert.deepEqual(supersededIn('Done.\n**SUPERSEDED: w3254 by #3244, merged on master**\n- SUPERSEDED: W7 by w3245\nSUPERSEDED: w7 by w1\nI would write SUPERSEDED: w9 by w1 here.\nSUPERSEDED: w10'), [
    { id: 'w3254', by: '#3244, merged on master' },
    { id: 'w7', by: 'w3245' },
  ]);
});

test("w3294: a leg's still-open line that names its waiter as whom the work is for is no wait on it, and delivers nothing", () => {
  // w3252's worker 25e6bb06, 2026-11-07 02:09 and 02:11 UTC: w3241 (Blocked on w3252 reporting) resumed on each of these.
  const lines = [
    'w3252: still open: waiting on timed run tr_d4822d1546 (lothdesktop timing base vs fix for w3241), queued for the exclusive bench ticket',
    'w3252: still open: waiting on timed run tr_d4822d1546 (lothdesktop timing base vs fix for w3241), first in line for the exclusive bench ticket',
  ];
  for (const l of lines) {
    const r = `Nothing new for w3241. The bench lock is still held.\n\n${l}`;
    assert.equal(requestWaitOf(l, 'w3252'), undefined, 'work done for w3241 is no wait on it');
    assert.equal(reportWaitsOn(r, 'w3252', 'w3241'), false);
    assert.equal(reportDelivers(r, 'w3252', 'w3241'), false, 'a status-only turn end');
    assert.equal(pairDelivers([r], 'w3252', 'w3241'), false, 'a pair host leg saying the same');
  }
  assert.equal(reportDelivers(`For w3241: base 0.52 ms, fix 0.03 ms (lothdesktop).\n\n${lines[1]}`, 'w3252', 'w3241'), true, 'a For line still delivers');
  assert.equal(reportDelivers('Both sides timed.\n\nDONE: w3252', 'w3252', 'w3241'), true, 'DONE still delivers');
  assert.equal(pairDelivers(['For w3241: PASS\n\nDONE: w3252'], 'w3252', 'w3241'), true, "a host leg's For line with DONE");
  // A wait on the waiter itself still breaks the w2357 cycle, "for" or not.
  assert.equal(reportDelivers("w3252: still open: waiting for w3241's worker to push the fix commit", 'w3252', 'w3241'), true);
  assert.equal(reportDelivers('w3252: still open: waiting on w3241, then the timed run for w3241', 'w3252', 'w3241'), true);
});

test('w4225: "ready for" lines are read beside the still-open line, one list per request', () => {
  const report = 'Pushed.\n\nw4207: still open: pair run, stills and CI on PR #3628 before the merge\n- **w4207: ready for stills, needs a non-m3 computer**\nw4207 — ready to merge after CI\nI was ready for w9: nothing\nw8: still open: notes';
  assert.deepEqual([...readyForIn(report)], [['w4207', ['w4207: ready for stills, needs a non-m3 computer', 'w4207 — ready to merge after CI']]]);
  const all = statusLinesIn(report);
  assert.equal(all.get('w4207')![0], 'w4207: still open: pair run, stills and CI on PR #3628 before the merge');
  assert.equal(all.get('w4207')!.length, 3);
  assert.deepEqual(all.get('w8'), ['w8: still open: notes']);
});

test('w4565: a fix whose title cuts by a count ("Net row cut 11 px") and whose report ships in the next Steam build is not a release', () => {
  // w4487 as filed, and the "Ships in" line of its worker's first DONE, refused twice on 2026-11-17.
  const w4487 = {
    title: 'w4438 follow-up: French Station Grid Net row cut 11 px at 1280x720 classic',
    brief: 'Found by the w4438 regression check (Station Grid PRs #3665/#3676/#3690), measured in built Windows players on lothdesktop. Done when: an EditMode test with wrapped (two-line) row names fails first on the fitted height, then passes.',
    prs: [{ repo: 'Final-Factory/FinalFactory', number: 3771, state: 'merged' as const, head: 'sandbox/slot5-w4487' }],
  };
  const report = 'DONE: w4487 (French Station Grid Net row cut at 1280x720 classic)\n\nMerged as PR #3771 on green CI.\n\nShips in: master; the next development Steam build cut from master after PR #3771 (the build number is not known yet).\npre-1.0: no cherry-pick needed.\n\nLearned: final-factory-agents PR #925';
  assert.ok(!isRelease(w4487));
  assert.equal(doneProblem(w4487, report), undefined);
  assert.equal(afterMergeReason(w4487, [report]), undefined);
  // A release still is one: by version, by build number, by its brief, or by its bump PR, and its DONE needs live + notes.
  for (const title of ['Cut 0.50.0.75 now', 'Ship build 81 to development', 'Tag v1.0.0.24'])
    assert.ok(isRelease({ title, brief: 'Fix it.' }), title);
  const release = { title: 'Release 1.0.0.31 to development', brief: 'Use /ff-agents:ci-release and post the patch notes.', prs: [{ repo: 'Final-Factory/FinalFactory', number: 3800, state: 'merged' as const, head: 'release/1.0.0.31' }] };
  assert.match(doneProblem(release, report)!, /live and its patch notes are posted/);
  assert.match(doneProblem({ ...w4487, prs: release.prs }, report)!, /live and its patch notes are posted/, 'a version bump PR makes it a release whatever its title');
  assert.equal(doneProblem(release, 'DONE: 1.0.0.31 is live on development; notes https://discord.com/channels/1/2/3'), undefined);
});
