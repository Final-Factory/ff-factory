// w8913 S4 (docs/multi-project.md §6): the machine census. Shared machine state, private content: a project's name only
// to a person with a grant to it, counts only to agents, and nothing a cell or a daemon says taken unchecked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CELL_CENSUS_FRESH_MS, CellCensusStore, OCCUPANCY_FRESH_MS, OTHER_PROJECTS, Occupancy, agentOthersLine, censusFor, checkCensus, labelOthers, occupancyOf, othersText } from './machineCensus.ts';

test("a beat's occupancy is checked, kept while fresh, and dropped when a beat says none", () => {
  assert.equal(occupancyOf(undefined), undefined);
  assert.deepEqual(
    occupancyOf([{ project: 'wingman', workers: 2, cap: 2, reserve: 1, running: true }, { project: 'Bad Id', workers: 1 }, { project: 'legal', workers: -3, cap: 1.5 }, 'junk']),
    [
      { project: 'wingman', workers: 2, cap: 2, reserve: 1, running: true },
      { project: 'legal', workers: 0, cap: 0, reserve: 0, running: false },
    ],
  );
  const o = new Occupancy();
  o.note('beast', [{ project: 'wingman', workers: 2, cap: 2, reserve: 1, running: true }, { project: 'legal', workers: 1, cap: 2, reserve: 1, running: true }], 1000);
  assert.equal(o.workersOn('beast', 1000), 3);
  assert.equal(o.workersOn('beast', 1000 + OCCUPANCY_FRESH_MS), 3);
  assert.equal(o.workersOn('beast', 1001 + OCCUPANCY_FRESH_MS), 0, 'a stale beat counts nothing');
  assert.equal(o.workersOn('m3', 1000), 0);
  o.note('beast', undefined, 2000);
  assert.deepEqual(o.listOn('beast', 2000), [], 'a beat without projects: no child runs there');
  o.note('beast', [{ project: 'wingman', workers: 1, cap: 2, reserve: 1, running: true }], 3000);
  o.clear('beast');
  assert.equal(o.workersOn('beast', 3000), 0, 'offline: nothing counts');
});

test('each person sees a project by name only with a grant to it; the rest are summed, unnamed', () => {
  const list = [
    { project: 'wingman', workers: 2, cap: 2 },
    { project: 'legal', workers: 1, cap: 2 },
    { project: 'lens-scout', workers: 1, cap: 1 },
  ];
  const names: Record<string, string> = { wingman: 'Wingman', legal: 'Legal', 'lens-scout': 'LensScout' };
  const scott = labelOthers(list, (p) => p === 'wingman', (p) => names[p]);
  assert.deepEqual(scott, [
    { name: 'Wingman', workers: 2, project: 'wingman', cap: 2 },
    { name: OTHER_PROJECTS, workers: 2 },
  ]);
  assert.equal(othersText(scott), 'Wingman 2 of 2, other projects 2');
  assert.doesNotMatch(JSON.stringify(scott), /legal|Legal|lens|Lens/);
  assert.deepEqual(labelOthers(list, () => false, (p) => names[p]), [{ name: OTHER_PROJECTS, workers: 4 }]);
  assert.deepEqual(labelOthers([{ project: 'legal', workers: 0, cap: 2 }], () => false, (p) => names[p]), [], 'an idle project nobody may see shows nothing');
  // Agents: counts only, never a name.
  const line = agentOthersLine([{ project: 'wingman', workers: 2, cap: 2, reserve: 1, running: true }])!;
  assert.match(line, /2 agents of other projects/);
  assert.doesNotMatch(line, /wingman/i);
  assert.equal(agentOthersLine([{ project: 'wingman', workers: 0, cap: 2, reserve: 1, running: true }]), undefined);
});

test("the hub's census for a cell: every machine's facts, every project's agents, and only its own people's grants", () => {
  const c = censusFor(
    'wingman',
    { id: 'final-factory', name: 'Final Factory' },
    [
      { id: 'beast', name: 'BEAST', online: true, platform: 'win32', loadPct: 40, noLoadTests: 'failing CPU', hubWorkers: 3, projects: [{ project: 'wingman', workers: 1, cap: 2, reserve: 1, running: true }, { project: 'legal', workers: 1, cap: 2, reserve: 1, running: true }] },
      { id: 'm3', name: 'M3', online: false, hubWorkers: 0, projects: [] },
    ],
    ['ben', 'Scott'],
    (u) => (u === 'ben' ? ['final-factory', 'wingman', 'legal'] : ['wingman']),
    (p) => ({ legal: 'Legal', wingman: 'Wingman' })[p],
  );
  assert.deepEqual(c.machines[0].projects, [
    { project: 'final-factory', workers: 3 },
    { project: 'wingman', workers: 1, cap: 2 },
    { project: 'legal', workers: 1, cap: 2 },
  ]);
  assert.deepEqual(c.grants, { ben: ['final-factory', 'legal'], scott: [] }, "the cell's own project is no other");
  assert.deepEqual(c.names, { 'final-factory': 'Final Factory', legal: 'Legal' }, 'names only of projects its people hold');
  assert.equal('hubWorkers' in c.machines[0], false);
  assert.deepEqual(checkCensus(JSON.parse(JSON.stringify(c))), c, 'what the hub sends passes the check as it is');
});

test("a cell checks the hub's census, counts the others on its machines, and shows the machines it is not on", () => {
  assert.equal(checkCensus(null), 'the body is an object');
  assert.equal(checkCensus({ machines: 'x' }), 'machines is a list');
  const checked = checkCensus({
    machines: [
      { id: 'beast', name: 'BEAST', online: true, loadPct: 412, projects: [{ project: 'final-factory', workers: 3 }, { project: 'wingman', workers: 1 }, { project: 'legal', workers: 2, cap: 2 }, { project: '../x', workers: 9 }] },
      { id: 'lothdesktop', name: 'LothDesktop', online: true, paused: 'activity', person: 'lothsahn', projects: [{ project: 'final-factory', workers: 2 }] },
      { id: 'NOT A MACHINE', projects: [] },
    ],
    names: { 'final-factory': 'Final Factory', 'bad name!': 'x' },
    grants: { Ben: ['final-factory', 'legal', '../x'], scott: [] },
  });
  assert.ok(typeof checked !== 'string');
  assert.deepEqual(
    checked.machines.map((m) => m.id),
    ['beast', 'lothdesktop'],
  );
  assert.equal(checked.machines[0].loadPct, undefined, 'a load over 100% is no load');
  assert.deepEqual(checked.grants, { ben: ['final-factory', 'legal'], scott: [] });
  assert.deepEqual(checked.names, { 'final-factory': 'Final Factory' });

  const occ = new Occupancy();
  const cell = new CellCensusStore('wingman', occ);
  cell.put(checked, 10_000);
  assert.equal(occ.workersOn('beast', 10_000), 5, "Final Factory's 3 and Legal's 2; Wingman's own are its own count");
  assert.deepEqual(cell.othersFor('beast', 'BEN', 10_000), [
    { name: 'Final Factory', workers: 3, project: 'final-factory' },
    { name: 'legal', workers: 2, project: 'legal', cap: 2 },
  ]);
  assert.deepEqual(cell.othersFor('beast', 'scott', 10_000), [{ name: OTHER_PROJECTS, workers: 5 }]);
  assert.deepEqual(cell.othersFor('beast', 'cassidy', 10_000), [{ name: OTHER_PROJECTS, workers: 5 }], 'nobody it was told of: no names');

  const lines = cell.elsewhereLines((id) => id === 'beast', 10_000);
  assert.equal(lines.length, 3);
  assert.match(lines[2], /"LothDesktop" \(machine lothdesktop\): paused \(activity\); lothsahn is playing there; 2 agents of other projects mid-turn/);
  assert.doesNotMatch(lines.join('\n'), /final-factory|Final Factory/);
  assert.deepEqual(cell.elsewhereLines(() => true, 10_000), []);
  // The hub stopped sending: the census is stale, and shows and labels nothing.
  assert.deepEqual(cell.elsewhereLines(() => false, 10_001 + CELL_CENSUS_FRESH_MS), []);
  assert.deepEqual(cell.othersFor('beast', 'ben', 10_001 + CELL_CENSUS_FRESH_MS), []);
});
