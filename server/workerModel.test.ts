import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_REASON_HELP, MODEL_REASON_MAX, agentsOnLine, keptModel, modelAllowed, modelChoices, modelFamily, sameModel, startedAsked, startedOnDefault, unversioned, unversionSessions, workerModelChoice, workerModelWant } from './workerModel.ts';
import { DEFAULT_CONFIG_MODELS, DEFAULT_WORKER_EFFORT, DEFAULT_WORKER_MODEL } from './config.ts';

const cfg = { models: ['opus', 'sonnet', 'haiku'], defaultModel: 'opus' };

test('w2010: a worker starts on the default model unless one is named, and the default needs no reason', () => {
  assert.deepEqual(workerModelChoice(cfg, {}, 'orchestrator'), { model: undefined, note: ' on opus (default list: opus; Auto)' });
  assert.deepEqual(workerModelChoice(cfg, { model: ' Opus ' }, 'orchestrator'), { model: 'opus', note: ' on opus (default list: opus; Auto)' });
});

test('w2010: an orchestrator naming another model says why, and the reason is what the log carries', () => {
  assert.throws(() => workerModelChoice(cfg, { model: 'sonnet' }, 'orchestrator'), { message: MODEL_REASON_HELP });
  assert.throws(() => workerModelChoice(cfg, { model: 'sonnet', model_reason: '   ' }, 'orchestrator'), { message: MODEL_REASON_HELP });
  assert.deepEqual(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'small: one doc\n file, done-criteria in the brief' }, 'orchestrator'), {
    model: 'sonnet',
    note: ' on sonnet (small: one doc file, done-criteria in the brief)',
  });
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: `small: ${'x'.repeat(500)}` }, 'orchestrator').note.length, ' on sonnet ()'.length + MODEL_REASON_MAX);
});

test('w8744: under Auto an orchestrator\'s other model needs small: (sonnet, haiku) or asked:; "auto" is no model', () => {
  const withFable = { models: ['opus', 'sonnet', 'haiku', 'fable'], defaultModel: 'auto' };
  assert.throws(() => workerModelChoice(withFable, { model: 'fable', model_reason: 'a hard bug' }, 'orchestrator', undefined, 'Lothsahn'), /Lothsahn's default model is Auto now .*asked: <the person's words naming fable/);
  assert.equal(workerModelChoice(withFable, { model: 'fable', model_reason: "lothsahn's default model" }, 'orchestrator').note, " on opus (not fable: the person's default is Auto now)", 'w8742: a stale copy of the default starts on Auto');
  assert.throws(() => workerModelChoice(withFable, { model: 'fable', model_reason: 'small: one file' }, 'orchestrator'), /default model is Auto now/);
  assert.throws(() => workerModelChoice(withFable, { model: 'sonnet', model_reason: 'cheaper' }, 'orchestrator'), /or "small: <why/);
  assert.equal(workerModelChoice(withFable, { model: 'fable', model_reason: 'asked: "fable please"' }, 'orchestrator').model, 'fable');
  assert.equal(workerModelChoice(withFable, { model: 'haiku', model_reason: 'small: a lookup' }, 'orchestrator').model, 'haiku');
  assert.deepEqual(workerModelChoice(withFable, { model: 'opus', model_reason: 'anything' }, 'orchestrator'), { model: 'opus', note: ' on opus (default list: opus; Auto)' });
  assert.deepEqual(workerModelChoice(withFable, { model: 'auto' }, 'orchestrator'), { model: undefined, note: ' on opus (default list: opus; Auto)' });
  assert.equal(workerModelChoice(withFable, { model: 'fable' }, 'human').model, 'fable', "a person's own start needs no reason");
});

test("w2010: a person's own start names the model with no reason; an unknown model is refused for anyone", () => {
  assert.deepEqual(workerModelChoice(cfg, { model: 'sonnet' }, 'human'), { model: 'sonnet', note: ' on sonnet', asked: true });
  assert.throws(() => workerModelChoice(cfg, { model: 'gpt', model_reason: 'small: x' }, 'orchestrator'), /model must be one of opus, sonnet, haiku or a full id of one of those families \(default opus\)/);
});

test('w2010: with nothing configured, workers start on Opus at medium effort', () => {
  assert.equal(DEFAULT_WORKER_EFFORT, 'medium');
  assert.equal(DEFAULT_WORKER_MODEL, 'opus');
});

test('w5: a full model id of a listed family is taken by its id; another family, an alias not listed or a malformed id is not', () => {
  const withFable = { models: ['opus', 'sonnet', 'haiku', 'fable'], defaultModel: 'opus' };
  assert.deepEqual(workerModelChoice(withFable, { model: 'claude-fable-5-2' }, 'human'), { model: 'claude-fable-5-2', note: ' on claude-fable-5-2', asked: true });
  assert.equal(workerModelChoice(withFable, { model: 'Claude-Opus-5-5[1m]', model_reason: 'asked: "opus 1m"' }, 'orchestrator').model, 'claude-opus-5-5[1m]');
  assert.throws(() => workerModelChoice(cfg, { model: 'claude-fable-5-2' }, 'human'), /model must be one of opus, sonnet, haiku or a full id/);
  assert.throws(() => workerModelChoice(withFable, { model: 'claude-mythos-5-2' }, 'human'), /model must be one of/);
  assert.throws(() => workerModelChoice(withFable, { model: 'claude-fable-5-2; rm' }, 'human'), /model must be one of/);
  assert.equal(modelAllowed(['claude-fable-5-2'], 'claude-fable-5-2'), true);
  assert.equal(modelAllowed(['opus'], 'claude-opus'), false);
  // w8946: a Gemini model is allowed (the worker runs on the Antigravity CLI); a made-up name is not
  assert.equal(modelAllowed(['opus'], 'gemini-4-neon'), true);
  assert.equal(modelAllowed(['opus'], 'gemini 4 neon'), false);
  assert.match(modelChoices(withFable), /^One of opus, sonnet, haiku, fable or their full ids, or a Gemini model such as gemini-4-neon or gemini-helium \(runs on agy\)\. Omit it: .*else Auto \(opus\)/);
});

test('w5: Fable 5.2 is offered by its id with nothing configured', () => {
  assert.ok(DEFAULT_CONFIG_MODELS.includes('claude-fable-5-2'));
});

test('w8703: a start whose model a person named says so (asked), for the pin on its session; a small: pick and the default do not', () => {
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'asked: "use Sonnet"' }, 'orchestrator').asked, true);
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'asked: "use Sonnet"' }, 'orchestrator', 'fable').asked, true);
  assert.equal(workerModelChoice(cfg, { model: 'sonnet' }, 'human').asked, true, "a person's own start naming another model");
  assert.equal(workerModelChoice(cfg, { model: 'opus' }, 'human').asked, undefined, 'the default model named: no pin');
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'small: one doc file' }, 'orchestrator').asked, undefined);
  assert.equal(workerModelChoice(cfg, { model: 'sonnet', model_reason: 'small: one doc file' }, 'orchestrator', 'fable').asked, undefined);
  assert.equal(workerModelChoice(cfg, {}, 'orchestrator', 'fable').asked, undefined);
});

test('w8703: models compare by family, so an alias and the full id a process reports are the same model', () => {
  assert.equal(modelFamily('claude-opus-5-5'), 'opus');
  assert.equal(modelFamily('Claude-Fable-5-2[1m]'), 'fable');
  assert.equal(modelFamily('opus[1m]'), 'opus');
  assert.equal(modelFamily(undefined), '');
  assert.equal(sameModel('fable', 'claude-fable-5-2'), true);
  assert.equal(sameModel('fable', 'claude-opus-5-5'), false);
  assert.equal(sameModel(undefined, 'opus'), false);
  assert.equal(sameModel(undefined, undefined), false);
});

test("w8703: the model a worker's next process starts on: its person's default when it differs, Auto's model on the way back, never for a pinned worker", () => {
  assert.deepEqual(workerModelWant({ model: 'claude-opus-5-5' }, 'fable'), { model: 'fable', auto: false });
  assert.equal(workerModelWant({ model: 'claude-fable-5-2' }, 'fable'), undefined, 'on it already');
  assert.equal(workerModelWant({ model: 'fable', modelAuto: 'opus' }, 'fable'), undefined);
  assert.equal(workerModelWant({ model: 'claude-opus-5-5' }, undefined), undefined, 'Auto, and nothing forced it before: it keeps its model');
  assert.deepEqual(workerModelWant({ model: 'claude-fable-5-2', modelAuto: 'opus' }, undefined), { model: 'opus', auto: true }, 'back on Auto');
  assert.equal(workerModelWant({ model: 'opus', modelAuto: 'opus' }, undefined), undefined);
  assert.deepEqual(workerModelWant({ model: 'claude-fable-5-2', modelAuto: 'opus' }, 'sonnet'), { model: 'sonnet', auto: false }, 'another default: the Auto model stays kept');
  assert.equal(workerModelWant({ model: 'claude-opus-5-5', modelPinned: 'asked' }, 'fable'), undefined, 'a person named its model');
  assert.equal(workerModelWant({ model: 'claude-opus-5-5', modelPinned: 'auto' }, 'fable'), undefined, "the dispatcher's start for nobody");
  assert.equal(workerModelWant({}, 'fable')?.model, 'fable', 'no model on its record: the default');
});

test('w8703: a worker from before the pin was recorded keeps a model a person asked for, read from its start line', () => {
  const log = ['2026-12-01 started worker 967f62fb "w1: a look" in biscuit/sb1 on sonnet (asked: "use Sonnet")', '2026-12-01 started worker ed29a090 "w1: more" in biscuit/sb2 on sonnet (small: one doc file)'];
  assert.equal(startedAsked(log, '967f62fb'), true);
  assert.equal(startedAsked(log, 'ed29a090'), false, 'the dispatcher picked it: it follows the default');
  assert.equal(startedAsked(log, '967f'), false, 'the whole id');
  assert.equal(startedAsked(undefined, '967f62fb'), false);
});

test('w8703: system_status lists the agents on a token with their models, and which move at their next turn', () => {
  assert.equal(agentsOnLine([]), '');
  assert.equal(
    agentsOnLine([
      { title: 'w1: a', model: 'claude-opus-5-5', next: 'fable' },
      { title: 'w2: b', model: 'claude-fable-5-2' },
      { title: 'w3: c', model: 'fable' },
      { title: 'w4: d' },
    ]),
    '4 running (2 on fable, 1 on model unknown, 1 on opus; 1 move at their next turn, w8703): w1: a [opus, fable from its next turn], w2: b [fable], w3: c [fable], …',
  );
  assert.equal(agentsOnLine([{ title: 'w2: b', model: 'claude-fable-5-2' }]), '1 running (1 on fable): w2: b [fable]');
});

test("w8742: a worker its start put on a default model follows a return to Auto; one a person asked for does not", () => {
  const log = [
    '2026-12-06 started worker 3e22c2ad "w8697: map work" in m5/sb2 on fable (the person\'s default model)',
    '2026-12-06 started worker 0b50a9e8 "w8736: VFX readback crash" in beast/slot3 on fable (lothsahn\'s default model)',
    '2026-12-06 started worker 967f62fb "w1: a look" in biscuit/sb1 on fable (asked: "use the default model Fable for this")',
    '2026-12-06 started worker ed29a090 "w1: more on fable (the person\'s default model)" in biscuit/sb2 on sonnet (small: one doc file)',
    '2026-12-06 started worker 4aefc811 "w1: one more" in biscuit/sb3',
    '2027-01-02 started worker 5bd0a1c2 "w1: since w11877" in biscuit/sb3 on fable (default list: fable; lothsahn\'s default model)',
  ];
  assert.equal(startedOnDefault(log, '5bd0a1c2'), true, 'the start line names its list since w11877');
  assert.equal(startedOnDefault(log, '3e22c2ad'), true, 'started on the forced default before modelAuto was kept');
  assert.equal(startedOnDefault(log, '0b50a9e8'), true, "a dispatcher's start naming the default as its reason");
  assert.equal(startedOnDefault(log, '967f62fb'), false, 'a person asked for it');
  assert.equal(startedOnDefault(log, 'ed29a090'), true, 'words in a title count only with a model before them; harmless: Auto gives the default');
  assert.equal(startedOnDefault(log, '4aefc811'), false, 'on the default with no note');
  assert.equal(startedOnDefault(undefined, '3e22c2ad'), false);
});

test("w8742: on Auto, an orchestrator naming a model as the person's default starts the worker on the default instead", () => {
  const fable = { models: ['opus', 'sonnet', 'fable'], defaultModel: 'opus' };
  assert.deepEqual(workerModelChoice(fable, { model: 'fable', model_reason: "lothsahn's default model" }, 'orchestrator'), {
    model: undefined,
    note: " on opus (not fable: the person's default is Auto now)",
  });
  assert.equal(workerModelChoice(fable, { model: 'fable', model_reason: 'asked: "Fable, my default model"' }, 'orchestrator').model, 'fable', 'asked: kept');
  assert.equal(workerModelChoice(fable, { model: 'sonnet', model_reason: 'small: one doc file' }, 'orchestrator').model, 'sonnet');
  assert.equal(workerModelChoice(fable, { model: 'fable', model_reason: "lothsahn's default model" }, 'orchestrator', 'fable').model, undefined, 'a forced default: started on it, as before');
});

test('w11694: a session keeps the name it was asked for, not the version its process reports', () => {
  assert.equal(keptModel('opus', 'claude-opus-5-5'), 'opus');
  assert.equal(keptModel('opus[1m]', 'claude-opus-5-5[1m]'), 'opus[1m]');
  assert.equal(keptModel('claude-opus-5-5', 'claude-opus-5-5'), 'claude-opus-5-5', 'an id someone named');
  assert.equal(keptModel('fable', 'claude-opus-5-5'), 'opus', 'a process on another model: that model, by its alias');
  assert.equal(keptModel(undefined, 'claude-sonnet-5-6'), 'sonnet');
  assert.equal(keptModel('gemini-4-neon', 'gemini-4-neon'), 'gemini-4-neon');
  assert.equal(keptModel('opus', undefined), 'opus');
  assert.equal(unversioned('claude-haiku-4-5-20251001'), 'haiku');
  assert.equal(unversioned('opus'), 'opus');
});

test('w11694: the ids saved before go back to aliases once, except the ones someone named', () => {
  const s = [
    { id: 'plain', model: 'claude-opus-5-5', modelAuto: 'claude-opus-5-5' },
    { id: 'long', model: 'claude-opus-5-5[1m]' },
    { id: 'askedAlias', model: 'claude-fable-5-2', modelPinned: 'asked' as const },
    { id: 'askedId', model: 'claude-opus-5-5', modelPinned: 'asked' as const },
    { id: 'noLine', model: 'claude-opus-5-5', modelPinned: 'asked' as const },
    { id: 'standing', model: 'claude-sonnet-5-5' },
    { id: 'gemini', model: 'gemini-4-neon' },
    { id: 'alias', model: 'opus' },
  ];
  const logs = [
    ['10:00 started worker plain in pc/alpha'],
    ['10:00 started worker long in pc/alpha on claude-opus-5-5 (asked: "that one")'],
    ['10:00 started worker askedAlias in pc/alpha on fable (asked: "use fable")', '10:01 started worker askedId in pc/beta on claude-opus-5-5 (asked: "5.5")'],
    undefined,
  ];
  const { moved, kept } = unversionSessions(s, logs, (id) => (id === 'standing' ? 'claude-sonnet-5-5' : undefined));
  assert.deepEqual(s.map((x) => x.model), ['opus', 'opus[1m]', 'fable', 'claude-opus-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-4-neon', 'opus']);
  assert.equal(s[0].modelAuto, 'opus');
  assert.deepEqual(moved.map((m) => m.split(' ')[0]), ['plain', 'long', 'askedAlias']);
  assert.deepEqual(kept.map((m) => m.split(' ')[0]), ['askedId', 'noLine', 'standing']);
});

test('w11825: MODEL_REASON_HELP names Sonnet-class categories and Opus guardrails, and small: without model routes to Small tasks', () => {
  assert.match(MODEL_REASON_HELP, /read-only\/post-deploy log checks/);
  assert.match(MODEL_REASON_HELP, /contained single-subsystem bug\/test\/tooling fixes/);
  assert.match(MODEL_REASON_HELP, /security fences\/guards\/redaction/);
  assert.match(MODEL_REASON_HELP, /cleanup data-loss safety/);
  assert.match(MODEL_REASON_HELP, /open-ended root-cause hunts/);
  const autoCfg = { models: ['opus', 'sonnet', 'haiku'], defaultModel: 'auto' };
  assert.deepEqual(workerModelChoice(autoCfg, { model_reason: 'small: read-only 24h daemon log check' }, 'orchestrator', undefined, 'Lothsahn'), {
    model: 'sonnet',
    note: " on sonnet (small list: sonnet; small: read-only 24h daemon log check; Lothsahn's Small tasks list is Auto)",
  });
  assert.deepEqual(workerModelChoice(autoCfg, { model_reason: 'small: contained unit test fix' }, 'orchestrator', 'sonnet', 'Lothsahn'), {
    model: undefined,
    note: " on sonnet (small list: sonnet; small: contained unit test fix; Lothsahn's Small tasks list)",
  });
});
