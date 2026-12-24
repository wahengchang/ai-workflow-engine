import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as awe from '@wahengchang/ai-workflow-engine';
import { workspace, put, run, resume, calls, flow, formatterCommand } from '../fixtures/helpers.mjs';
import { cli } from '../src/cli.js';

// The day-trip case: two branches, one merge, and a later step that a run up to the merge must never touch.
const FOOD = '1.1-parallel/1.1.1-food.md';
const itinerary = (version, extra = '') => `[${version}]${extra}\nFood={{ steps["1.1.1"].output }} Spots={{ steps["1.1.2"].output }}\nOUTPUT::itinerary-${version}#{n}\n`;
const daytrip = {
  '1.1-parallel/FLOW.json': flow({ type: 'parallel' }),
  [FOOD]: 'OUTPUT::food-F#{n}',
  '1.1-parallel/1.1.2-spots.md': 'OUTPUT::spots#{n}',
  '1.2-itinerary.md': itinerary('S'),
  '1.3-tweet.md': 'Trip={{ steps["1.2"].output }}\nOUTPUT::tweet#{n}',
};
const drafts = { 1.2: itinerary('D') };
const FORMAT_LOG = path.join(os.tmpdir(), `awe-api-format-${process.pid}.jsonl`);
after(() => rm(FORMAT_LOG, { force: true }));
const press = (ws, options = {}) => awe.runWorkflow(ws.dir, { step: '1.2', reuseTarget: true, ...options });
const all = (ws, options = {}) => awe.runWorkflow(ws.dir, { cache: true, ...options });

// Runs fn and returns its state plus the steps the agent was really called for.
async function called(ws, fn) {
  const before = (await calls(ws.log)).length;
  const state = await fn();
  return { state, steps: (await calls(ws.log)).slice(before).map(call => call.step).sort() };
}
async function until(check) {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(done => setTimeout(done, 10)); }
  assert.fail('timed out');
}
const runs = ws => readdir(path.join(ws.dir, '.awe', 'runs')).catch(() => []);

test('day trip P0-P3: repeating a request reuses the target; unrelated steps stay untouched', async t => {
  const ws = await workspace(t, daytrip);
  const p0 = await called(ws, () => press(ws, { drafts }));
  assert.deepEqual(p0.steps, ['1.1.1', '1.1.2', '1.2']);

  const p1 = await called(ws, () => press(ws, { drafts }));
  assert.deepEqual(p1.steps, []);
  assert.equal(p1.state.status, 'COMPLETED');
  assert.equal(p1.state.stoppedAfter, '1.2');
  assert.equal(p1.state.steps['1.2'].reused.runId, p0.state.runId);

  await put(ws.dir, FOOD, 'OUTPUT::food-F2#{n}');
  const p2 = await called(ws, () => press(ws, { drafts }));
  assert.deepEqual(p2.steps, ['1.1.1', '1.2']);
  assert.match((await calls(ws.log)).at(-1).prompt, /\[D\][^]*Food=food-F2#2 Spots=spots#1/);

  const p3 = await called(ws, () => press(ws, { drafts, cache: false }));
  assert.deepEqual(p3.steps, ['1.1.1', '1.1.2', '1.2']);
  for (const { state } of [p0, p1, p2, p3]) assert.equal(state.steps['1.3'], undefined, 'the tweet is never visited');
});

test('one branch as the target leaves its sibling and the merge untouched, cold and reused', async t => {
  const ws = await workspace(t, daytrip);
  for (const expected of [['1.1.1'], []]) {
    const { state, steps } = await called(ws, () => press(ws, { step: '1.1.1' }));
    assert.deepEqual(steps, expected);
    assert.deepEqual(Object.keys(state.steps), ['1.1.1']);
  }
});

test('reuseTarget is opt-in: a named step still runs for the CLI and for API callers by default', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  assert.deepEqual((await called(ws, () => run(ws, ['1.2']))).steps, ['1.2']);
  assert.deepEqual((await called(ws, () => press(ws, { reuseTarget: false }))).steps, ['1.2']);
  assert.deepEqual((await called(ws, () => press(ws))).steps, []);
});

test('a reused target that declares json still goes through its formatter', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'OUTPUT::[1]', '1.2-b.md': 'OUTPUT::b' }, { formatter: formatterCommand(FORMAT_LOG), steps: { 1.1: { json: true } } });
  const first = await press(ws, { step: '1.1' });
  assert.equal(first.status, 'COMPLETED', JSON.stringify(first.error));
  const again = await called(ws, () => press(ws, { step: '1.1' }));
  assert.deepEqual(again.steps, []);
  assert.equal(again.state.steps['1.1'].format.status, 'COMPLETED');
  assert.equal(again.state.steps['1.2'], undefined);
});

test('withdrawing a draft returns to the saved results, all of the same version', async t => {
  const ws = await workspace(t, daytrip);
  const saved = await all(ws);
  assert.equal(saved.executed, 4);
  assert.deepEqual((await called(ws, () => all(ws))).steps, []);
  const tried = await called(ws, () => press(ws, { drafts }));
  assert.deepEqual(tried.steps, ['1.2']);
  assert.deepEqual(tried.state.drafts, ['1.2']);

  const back = await called(ws, () => all(ws));
  assert.deepEqual(back.steps, []);
  for (const step of ['1.2', '1.3']) assert.equal(back.state.steps[step].reused.runId, saved.runId);
  assert.equal((await awe.readRun(ws.dir, { step: '1.2' })).output, 'itinerary-S#1');
  assert.equal((await awe.readRun(ws.dir, { runId: tried.state.runId, step: '1.2' })).output, 'itinerary-D#2', 'the draft run stays readable');
});

test('steps after a draft are isolated too', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  assert.deepEqual((await called(ws, () => all(ws, { drafts }))).steps, ['1.2', '1.3']);
  assert.match((await calls(ws.log)).at(-1).prompt, /Trip=itinerary-D#2/);
  assert.deepEqual((await called(ws, () => all(ws, { drafts }))).steps, []);
  assert.deepEqual((await called(ws, () => all(ws))).steps, []);
  // A draft of one branch does not move its sibling to the draft side.
  const branch = await called(ws, () => all(ws, { drafts: { '1.1.1': 'OUTPUT::food-D#{n}' } }));
  assert.deepEqual(branch.steps, ['1.1.1', '1.2', '1.3']);
  assert.equal(branch.state.invocations.find(item => item.step === '1.1.2').draft, undefined);
});

test('saving a draft that already ran adopts its result; text equal to the file is not a draft', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  const tried = await press(ws, { drafts });
  await put(ws.dir, '1.2-itinerary.md', drafts['1.2']);
  const kept = await called(ws, () => press(ws, { drafts }));
  assert.deepEqual(kept.steps, []);
  assert.equal(kept.state.drafts, undefined);
  assert.equal(kept.state.steps['1.2'].reused.runId, tried.runId);
  const rest = await called(ws, () => all(ws));
  assert.deepEqual(rest.steps, ['1.3'], 'the saved tweet was made from the old itinerary');
});

test('a failed draft leaves the saved result alone', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  await put(ws.dir, 'block.flag', 'x');
  const failed = await press(ws, { drafts: { 1.2: 'FAIL_IF_EXISTS::block.flag' } });
  assert.equal(failed.status, 'FAILED');
  assert.deepEqual((await called(ws, () => all(ws))).steps, []);
});

test('a cancelled draft blocks draft and saved text until one retry acknowledges it', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  const abort = new AbortController();
  const slow = { 1.2: 'SLEEP::20000\nOUTPUT::slow' };
  const events = [];
  const pending = press(ws, { drafts: slow, signal: abort.signal, onEvent: event => events.push(event) });
  await until(async () => (await calls(ws.log)).length === 5);
  abort.abort();
  assert.equal((await pending).status, 'INTERRUPTED');
  assert.equal(events.at(-2).type, 'STEP_INTERRUPTED');
  assert.equal(events.at(-2).unknownOutcome, true);
  assert.equal(events.at(-1).status, 'INTERRUPTED');

  assert.deepEqual((await called(ws, () => all(ws))).steps, [], 'the saved result is intact and sends nothing');
  for (const options of [{ drafts }, { cache: false }]) {
    const blocked = await press(ws, options);
    assert.equal(blocked.error.code, 'UNKNOWN_EFFECT');
    assert.equal(blocked.error.step, '1.2');
    assert.equal(blocked.invocations.at(-1).unknownOutcome, true);
  }
  const retried = await called(ws, () => press(ws, { reuseTarget: false, retry: ['1.2'] }));
  assert.equal(retried.state.status, 'COMPLETED');
  assert.deepEqual(retried.steps, ['1.2']);
  assert.equal((await press(ws, { drafts })).status, 'COMPLETED', 'the acknowledgement covered both records');
});

test('events: same run id, in order, durable when sent, and complete even when everything is reused', async t => {
  const ws = await workspace(t, daytrip);
  const collect = async options => {
    const events = [];
    const state = await all(ws, { ...options, onEvent: event => { events.push(event); } });
    assert.ok(events.every((event, index) => event.schema === 1 && event.runId === state.runId && event.seq === index + 1));
    assert.equal(events[0].type, 'RUN_STARTED');
    assert.equal(events.at(-1).type, 'RUN_FINISHED');
    return { state, events, of: type => events.filter(event => event.type === type) };
  };
  const first = await collect();
  assert.equal(first.of('STEP_STARTED').length, 4);
  for (const event of first.of('STEP_COMPLETED')) assert.equal(await readFile(event.artifact, 'utf8'), (await awe.readRun(ws.dir, { runId: first.state.runId, step: event.step })).output);
  const again = await collect();
  assert.deepEqual(again.events.map(event => event.type), ['RUN_STARTED', 'STEP_REUSED', 'STEP_REUSED', 'STEP_REUSED', 'STEP_REUSED', 'RUN_FINISHED']);
  assert.ok(again.of('STEP_REUSED').every(event => event.from.runId === first.state.runId));
});

test('events: STEP_COMPLETED is sent only after the result is committed', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'OUTPUT::a' });
  const { readFileSync, readdirSync } = await import('node:fs');
  let committed;
  await awe.runWorkflow(ws.dir, { onEvent: event => {
    if (event.type !== 'STEP_COMPLETED') return;
    const base = path.join(ws.dir, '.awe', 'cache');
    const id = readdirSync(base).find(name => name.startsWith('cache-'));
    committed = JSON.parse(readFileSync(path.join(base, id, 'session.json'), 'utf8')).records['1.1'].latest?.resultId === event.resultId;
  } });
  assert.equal(committed, true);
});

test('events: reused steps are visible while a slow target is still running', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  await put(ws.dir, 'hold', 'x');
  const events = [];
  let done = false;
  const pending = press(ws, { drafts: { 1.2: 'SLEEP_WHILE::hold::600\nOUTPUT::slow' }, onEvent: event => { events.push(event.type); } }).then(() => { done = true; });
  await until(() => events.includes('STEP_STARTED'));
  assert.equal(done, false);
  assert.deepEqual(events, ['RUN_STARTED', 'STEP_REUSED', 'STEP_REUSED', 'STEP_STARTED']);
  await pending;
});

test('events: a listener that throws or rejects cannot affect the run', async t => {
  const ws = await workspace(t, daytrip);
  assert.equal((await all(ws, { onEvent: () => { throw new Error('boom'); } })).status, 'COMPLETED');
  assert.equal((await all(ws, { onEvent: async () => { throw new Error('boom'); } })).status, 'COMPLETED');
});

test('concurrent runs: other inputs run side by side under their own ids; the same input is refused before any event', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'Topic={{ input.topic }} SLEEP::400\nOUTPUT::a' }, { input: { topic: 'x' } });
  const seen = { tea: [], coffee: [] };
  const start = topic => awe.runWorkflow(ws.dir, { input: { topic }, onEvent: event => seen[topic].push(event) });
  const both = [start('tea'), start('coffee')];
  await until(() => seen.tea.length > 1);
  const late = [];
  await assert.rejects(awe.runWorkflow(ws.dir, { input: { topic: 'tea' }, onEvent: event => late.push(event) }), { code: 'CACHE_BUSY' });
  assert.deepEqual(late, []);
  const [tea, coffee] = await Promise.all(both);
  assert.notEqual(tea.runId, coffee.runId);
  assert.deepEqual([...new Set(seen.tea.map(event => event.runId))], [tea.runId]);
  assert.deepEqual([...new Set(seen.coffee.map(event => event.runId))], [coffee.runId]);
});

test('an invalid draft is refused before anything is created or called', async t => {
  const ws = await workspace(t, daytrip);
  for (const [draft, code] of [
    [{ 1.2: '{{ steps["9.9"].output }}' }, 'MISSING_REFERENCE'], [{ 1.2: '{{ unclosed' }, 'INVALID_TEMPLATE'],
    [{ '1.1.1': '{{ steps["1.1.2"].output }}' }, 'MISSING_REFERENCE'], [{ 9.9: 'x' }, 'STEP_NOT_FOUND'], [{ 1.2: 7 }, 'INVALID_DRAFT'],
  ]) {
    await assert.rejects(press(ws, { drafts: draft }), { code });
    await assert.rejects(awe.loadWorkflow(ws.dir, { drafts: draft }), { code });
  }
  assert.deepEqual([await calls(ws.log), await runs(ws)], [[], []]);
});

test('drafts are refused where isolation is not supported; saved text still runs', async t => {
  const gate = await workspace(t, { '1.1-a.md': 'OUTPUT::PASS', '1.2-g/FLOW.json': flow({ type: 'until', test: '{{ steps["1.2.1"].output }}', equals: 'PASS', maxIterations: 2 }), '1.2-g/1.2.1-b.md': 'OUTPUT::PASS' });
  const json = await workspace(t, { '1.1-a.md': 'OUTPUT::[1]' }, { formatter: formatterCommand(FORMAT_LOG), steps: { 1.1: { json: true } } });
  const files = await workspace(t, { '1.1-a.md': 'WRITE::out.txt::x' }, { steps: { 1.1: { outputs: [{ name: 'out', path: 'out.txt' }] } } });
  for (const ws of [gate, json, files]) {
    await assert.rejects(awe.runWorkflow(ws.dir, { drafts: { 1.1: 'OUTPUT::draft' } }), { code: 'DRAFT_UNSUPPORTED' });
    assert.equal((await awe.runWorkflow(ws.dir)).status, 'COMPLETED');
  }
});

test('loadWorkflow describes the steps, and its revision follows the files but not the drafts', async t => {
  const ws = await workspace(t, daytrip);
  const loaded = await awe.loadWorkflow(ws.dir);
  assert.deepEqual(loaded.steps.map(step => [step.id, step.references]), [['1.1.1', []], ['1.1.2', []], ['1.2', ['1.1.1', '1.1.2']], ['1.3', ['1.2']]]);
  assert.deepEqual(loaded.tree.children.map(node => node.type), ['parallel', 'prompt', 'prompt']);
  assert.equal((await awe.loadWorkflow(ws.dir, { drafts })).revision, loaded.revision);
  await all(ws);
  assert.equal((await awe.loadWorkflow(ws.dir)).revision, loaded.revision, 'running does not change it');
  await put(ws.dir, FOOD, 'OUTPUT::other');
  assert.notEqual((await awe.loadWorkflow(ws.dir)).revision, loaded.revision);
});

test('readRun: null before the first run; afterwards the output and the prompt that was sent; awe show names the draft', async t => {
  const ws = await workspace(t, daytrip);
  assert.equal(await awe.readRun(ws.dir), null);
  const saved = await all(ws);
  await press(ws, { drafts });
  const old = await awe.readRun(ws.dir, { runId: saved.runId, step: '1.2' });
  assert.match(old.prompt, /^\[S\]\nFood=food-F#1 Spots=spots#1/);
  assert.match((await cli(['show', ws.dir], ws.dir)).output, /Draft {3}ran with unsaved text for 1\.2/);
  await assert.rejects(awe.readRun(ws.dir, { runId: '../x' }), { code: 'RUN_NOT_FOUND' });
  await rm(path.join(ws.dir, '.awe'), { recursive: true });
  assert.equal((await resume(ws)).executed, 4);
});

test('events are copies taken after the run state is saved', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  const { readFileSync } = await import('node:fs');
  const seen = [];
  const state = await all(ws, { onEvent: event => {
    if (event.type === 'STEP_REUSED') {
      const saved = JSON.parse(readFileSync(path.join(ws.dir, '.awe', 'runs', event.runId, 'state.json'), 'utf8'));
      seen.push(saved.invocations.some(item => item.step === event.step && item.action === 'REUSED'));
      event.from.runId = 'changed';
    }
  } });
  assert.deepEqual(seen, [true, true, true, true]);
  assert.ok(state.invocations.every(item => item.from.runId !== 'changed'));
});

test('a run records only the drafts it got to', async t => {
  const ws = await workspace(t, daytrip);
  const events = [];
  const state = await press(ws, { step: '1.1.1', drafts, onEvent: event => events.push(event) });
  assert.deepEqual(events[0].drafts, ['1.2']);
  assert.equal(state.drafts, undefined);
});

test('the run state keeps the fields docs/api.md lists', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  const state = await all(ws, { drafts });
  assert.equal(state.status, 'COMPLETED');
  assert.equal(state.error, null);
  assert.ok(state.finishedAt);
  assert.deepEqual(state.drafts, ['1.2']);
  const [reused, ran] = [state.invocations.find(item => item.step === '1.1.1'), state.invocations.find(item => item.step === '1.2')];
  assert.deepEqual([reused.address, reused.action, reused.status, typeof reused.artifact, typeof reused.from.runId], ['1.1.1', 'REUSED', 'COMPLETED', 'string', 'string']);
  assert.deepEqual([ran.action, ran.status, ran.draft], ['EXECUTED', 'COMPLETED', true]);
});

test('readRun: one pass of an UNTIL group, and a run that is still being created is skipped', async t => {
  const ws = await workspace(t, {
    '1.1-g/FLOW.json': flow({ type: 'until', test: '{{ steps["1.1.1"].output }}', equals: 'pass-2', maxIterations: 3 }),
    '1.1-g/1.1.1-a.md': 'OUTPUT::pass-{n}',
  });
  const state = await awe.runWorkflow(ws.dir);
  assert.equal(state.status, 'COMPLETED', JSON.stringify(state.error));
  assert.equal((await awe.readRun(ws.dir, { step: '1.1.1@1' })).output, 'pass-1');
  assert.equal((await awe.readRun(ws.dir, { step: '1.1.1' })).output, 'pass-2');
  await put(ws.dir, '.awe/runs/9999-new/artifacts/x', '');
  assert.equal((await awe.readRun(ws.dir)).runId, state.runId);
});

const until2 = {
  '1.1-g/FLOW.json': flow({ type: 'until', test: '{{ steps["1.1.1"].output }}', equals: 'pass-2', maxIterations: 3 }),
  '1.1-g/1.1.1-a.md': 'OUTPUT::pass-{n}',
};
const jsonStep = t => workspace(t, { '1.1-a.md': 'OUTPUT::[1]' }, { formatter: formatterCommand(FORMAT_LOG), steps: { 1.1: { json: true } } });

test('every public address has the form events use and readRun accepts', async t => {
  const loop = await workspace(t, until2);
  const json = await jsonStep(t);
  for (const [ws, expected] of [[loop, ['1.1.1@1', '1.1.1@2']], [json, ['1.1', '1.1']]]) {
    const events = [];
    const state = await awe.runWorkflow(ws.dir, { onEvent: event => events.push(event) });
    const read = await awe.readRun(ws.dir);
    for (const view of [state, read.state]) {
      assert.deepEqual(view.invocations.map(item => item.address), expected);
      assert.ok(view.invocations.every(item => !('invocation' in item)));
      assert.ok(view.events.every(item => item.address === undefined || !/[~=]/.test(item.address)));
    }
    assert.deepEqual(events.filter(event => event.type === 'STEP_COMPLETED').map(event => event.address), expected);
    for (const item of state.invocations) assert.equal((await awe.readRun(ws.dir, { step: item.address })).record.status, 'COMPLETED');
  }
  const formatted = await awe.readRun(json.dir, { step: '1.1' });
  assert.equal(formatted.state.invocations[1].kind, 'format');
  assert.equal((await awe.readRun(loop.dir, { step: '1.1.1@1' })).record.address, '1.1.1@1');
});

test('reusing an earlier UNTIL pass reads back that pass, in readRun and awe show', async t => {
  const ws = await workspace(t, until2);
  await awe.runWorkflow(ws.dir);
  const again = await awe.runWorkflow(ws.dir, { step: '1.1.1@1', reuseTarget: true });
  assert.equal(again.executed, 0);
  for (const step of ['1.1.1', '1.1.1@1']) {
    const read = await awe.readRun(ws.dir, { step });
    assert.equal(read.output, 'pass-1', step);
    assert.equal((await readFile(read.record.artifact, 'utf8')), 'pass-1');
  }
  assert.equal((await cli(['show', ws.dir, '1.1.1'], ws.dir)).output, 'pass-1');
});

test('a step refused for an unknown outcome is recorded before STEP_FAILED, and awe show looks past it', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'SLEEP::20000\nOUTPUT::a' });
  const abort = new AbortController();
  const pending = awe.runWorkflow(ws.dir, { signal: abort.signal });
  await until(async () => (await calls(ws.log)).length === 1);
  abort.abort();
  const first = await pending;
  const { readFileSync } = await import('node:fs');
  let saved;
  const blocked = await awe.runWorkflow(ws.dir, { onEvent: event => {
    if (event.type !== 'STEP_FAILED') return;
    assert.equal(event.unknownOutcome, true);
    saved = JSON.parse(readFileSync(path.join(ws.dir, '.awe', 'runs', event.runId, 'state.json'), 'utf8'));
  } });
  assert.equal(saved.invocations[0].status, 'FAILED');
  assert.equal(saved.steps['1.1'].error.code, 'UNKNOWN_EFFECT');
  assert.deepEqual([blocked.invocations[0].address, blocked.invocations[0].unknownOutcome, blocked.error.step], ['1.1', true, '1.1']);
  assert.equal((await awe.readRun(ws.dir, { step: '1.1' })).record.error.code, 'UNKNOWN_EFFECT');
  assert.equal(JSON.parse((await cli(['show', ws.dir, '1.1', '--json'], ws.dir)).output).run, first.runId);
  const printed = (await cli(['run', ws.dir], ws.dir)).output;
  assert.match(printed, /^Error {2}UNKNOWN_EFFECT/m);
  assert.doesNotMatch(printed, /FAILED/);
});

test('a refused formatter is recorded and reports its step address with kind format', async t => {
  const ws = await jsonStep(t);
  const abort = new AbortController();
  await put(ws.dir, 'formatter.slow', '');
  const pending = awe.runWorkflow(ws.dir, { signal: abort.signal, onEvent: event => { if (event.type === 'STEP_STARTED' && event.kind === 'format') setTimeout(() => abort.abort(), 200); } });
  assert.equal((await pending).status, 'INTERRUPTED');
  await rm(path.join(ws.dir, 'formatter.slow'));
  const events = [];
  const state = await awe.runWorkflow(ws.dir, { cache: true, onEvent: event => events.push(event) });
  const item = state.invocations.at(-1);
  assert.deepEqual([item.address, item.kind, item.status, item.unknownOutcome], ['1.1', 'format', 'FAILED', true]);
  assert.deepEqual([state.error.step, state.error.kind], ['1.1', 'format']);
  assert.equal(events.at(-1).error.step, '1.1');
  assert.equal((await cli(['show', ws.dir, '1.1'], ws.dir)).output, '[1]');
});

test('a whole run with drafts reuses the saved steps unless cache is false', async t => {
  const ws = await workspace(t, daytrip);
  await all(ws);
  assert.deepEqual((await called(ws, () => awe.runWorkflow(ws.dir, { drafts }))).steps, ['1.2', '1.3']);
  assert.deepEqual((await called(ws, () => all(ws))).steps, []);
  assert.equal((await awe.runWorkflow(ws.dir, { drafts, cache: false })).executed, 4);
});

test('bad arguments are AweErrors with a stable code, before anything happens', async t => {
  const ws = await workspace(t, daytrip);
  const bad = (promise, code = 'INVALID_ARGUMENT') => assert.rejects(promise, { name: 'AweError', code });
  for (const fn of [awe.loadWorkflow, awe.runWorkflow, awe.readRun]) {
    await bad(fn());
    await bad(fn(''));
    await bad(fn(ws.dir, null));
  }
  for (const drafts of ['text', ['x'], 7, null]) {
    await bad(awe.runWorkflow(ws.dir, { drafts }), 'INVALID_DRAFT');
    await bad(awe.loadWorkflow(ws.dir, { drafts }), 'INVALID_DRAFT');
  }
  for (const options of [{ input: 'x' }, { input: [1] }, { retry: '1.2' }, { retry: [1] }, { step: '' }, { step: 1.2 }, { step: 'x' }, { cache: 'no' }, { reuseTarget: 1 }, { signal: {} }, { onEvent: 'x' }]) {
    await bad(awe.runWorkflow(ws.dir, options));
  }
  for (const options of [{ runId: '' }, { runId: 1 }, { step: '' }]) await bad(awe.readRun(ws.dir, options));
  assert.deepEqual([await calls(ws.log), await runs(ws)], [[], []]);
});

test('a template failure after a draft is marked draft in the event and the record', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'OUTPUT::[1]', '1.2-b.md': 'x {{ input.missing }}' });
  const events = [];
  const state = await awe.runWorkflow(ws.dir, { drafts: { 1.1: 'OUTPUT::draft' }, onEvent: event => events.push(event) });
  assert.equal(state.status, 'FAILED');
  assert.equal(events.find(event => event.type === 'STEP_FAILED').draft, true);
  assert.equal(state.invocations.at(-1).draft, true);
});

test('adopting a draft result clears the saved record\'s last failure', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'FAIL_IF_EXISTS::block.flag' });
  await put(ws.dir, 'block.flag', 'x');
  assert.equal((await awe.runWorkflow(ws.dir)).status, 'FAILED');
  await rm(path.join(ws.dir, 'block.flag'));
  await awe.runWorkflow(ws.dir, { drafts: { 1.1: 'OUTPUT::fixed' } });
  await put(ws.dir, '1.1-a.md', 'OUTPUT::fixed');
  assert.equal((await all(ws)).executed, 0);
  const base = path.join(ws.dir, '.awe', 'cache');
  const id = (await readdir(base)).find(name => name.startsWith('cache-'));
  assert.equal(JSON.parse(await readFile(path.join(base, id, 'session.json'), 'utf8')).records['1.1'].lastFailure, null);
});

test('reusing an UNTIL pass whose source run failed on a later pass reads that pass, in readRun and awe show', async t => {
  const ws = await workspace(t, {
    ...until2,
    '1.1-g/1.1.1-a.md': 'FAIL_IF_EXISTS::block.flag\nWRITE::block.flag::x\nOUTPUT::pass-{n}',
  });
  const source = await awe.runWorkflow(ws.dir);
  assert.deepEqual(source.invocations.map(item => item.status), ['COMPLETED', 'FAILED']);
  const again = await awe.runWorkflow(ws.dir, { step: '1.1.1@1', reuseTarget: true });
  assert.deepEqual([again.status, again.executed, again.reused], ['COMPLETED', 0, 1]);
  for (const step of ['1.1.1', '1.1.1@1']) {
    const read = await awe.readRun(ws.dir, { step });
    assert.deepEqual([read.record.status, read.output], ['COMPLETED', 'pass-1'], step);
  }
  assert.equal((await cli(['show', ws.dir, '1.1.1'], ws.dir)).output, 'pass-1');
});
