// The public programming interface (docs/api.md). Everything else under src/ is internal.
import { readFile } from 'node:fs/promises';
import { AweError, assertAwe } from './errors.js';
import { prepare } from './prepare.js';
import { runWorkflow as runEngine, parseStepArg, displayAddress, publicError } from './engine.js';
import { resolveExecutor, resolveFormatter } from './config.js';
import { flatten } from './discover.js';
import { templateReferences } from './template.js';
import { digestOf, sha256 } from './digest.js';
import { loadEntry } from './entry.js';
import { loadRun, listRuns, show } from './show.js';

// Bump when a caller written for the previous version could misread this one.
export const API_VERSION = 1;
export { AweError } from './errors.js';

const isObject = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const isText = value => typeof value === 'string' && value !== '';
const argument = (ok, message) => assertAwe(ok, 'INVALID_ARGUMENT', message);
const optional = (value, ok, message) => argument(value === undefined || ok(value), message);

function checkCall(dir, options) {
  argument(isText(dir), 'The first argument must be the workflow folder, a non-empty string');
  argument(isObject(options), 'The options must be an object');
}
const checkDrafts = drafts => assertAwe(drafts === undefined || drafts instanceof Map || isObject(drafts), 'INVALID_DRAFT', 'drafts must be an object of step id -> prompt text');

function parseStep(step) {
  argument(isText(step), 'step must be a step address such as "1.2" or "2.1.1@2"');
  try { return parseStepArg(step); }
  catch (error) { throw new AweError('INVALID_ARGUMENT', error.message); }
}

// Stored records address a step by its cache key (loop:<path>#<n>, a ~json suffix). Callers only ever see what the
// events use and readRun accepts: "2.1.1@2", with `kind: "format"` marking the formatter.
function publicRecord({ invocation, ...record }) {
  return record.address === undefined ? record : { ...record, address: displayAddress(record.address) };
}
const publicState = state => ({
  ...state,
  error: publicError(state.error),
  invocations: (state.invocations ?? []).map(publicRecord),
  events: (state.events ?? []).map(item => (item.address === undefined ? item : { ...item, address: displayAddress(item.address) })),
});

const describe = node => ({
  type: node.type, id: node.id ?? null, path: node.relative,
  ...(node.children ? { children: node.children.map(describe) } : {}),
});

// Loads and checks a workflow; calls nothing and writes nothing. `revision` changes when awe.json, a FLOW.json or a
// saved prompt changes, so an editor can tell that the files moved under it. Drafts do not change it.
export async function loadWorkflow(dir, options = {}) {
  checkCall(dir, options);
  const { drafts } = options;
  checkDrafts(drafts);
  const { entry, tree, sources, saved, drafted, warnings, outputs } = await prepare(dir, { drafts });
  const nodes = flatten(tree);
  const steps = nodes.filter(node => node.type === 'prompt').map(node => ({
    id: node.id, path: node.relative, source: sources.get(node.file), draft: drafted.has(node.id),
    references: [...new Set(templateReferences(sources.get(node.file)).filter(ref => ref.stepId).map(ref => ref.stepId))],
    json: Boolean(entry.settings.steps[node.id]?.json), outputs: (outputs.get(node.id) ?? []).map(item => item.name),
  }));
  const revision = digestOf({
    config: entry.config,
    nodes: nodes.map(node => [node.type, node.relative, node.config ?? null]),
    prompts: nodes.filter(node => node.type === 'prompt').map(node => [node.relative, sha256(saved.get(node.file))]),
  });
  return { root: entry.root, revision, tree: describe(tree), steps, warnings };
}

// Runs the workflow, or up to one step ("1.2", "2.1.1@2"). Rejects when nothing could start (invalid workflow or
// draft, CACHE_BUSY, ...), always before the first event. Once started it resolves with the run state, whose `status`
// is COMPLETED, FAILED or INTERRUPTED.
export async function runWorkflow(dir, options = {}) {
  checkCall(dir, options);
  const { step, cache, reuseTarget = false, drafts, input, retry = [], signal, onEvent } = options;
  checkDrafts(drafts);
  optional(cache, value => typeof value === 'boolean', 'cache must be true or false');
  argument(typeof reuseTarget === 'boolean', 'reuseTarget must be true or false');
  optional(input, isObject, 'input must be an object of name -> value');
  argument(Array.isArray(retry) && retry.every(isText), 'retry must be an array of step addresses');
  optional(signal, value => value instanceof AbortSignal, 'signal must be an AbortSignal');
  optional(onEvent, value => typeof value === 'function', 'onEvent must be a function');
  const target = step === undefined ? undefined : parseStep(step);
  const { entry, tree, sources, drafted, outputs } = await prepare(dir, { drafts });
  // A whole run normally starts over, but with drafts that would redo the saved steps before them and leave the saved
  // results after them stale. Trying a prompt must not do that unless it is asked for.
  const trying = drafts !== undefined && (drafts instanceof Map ? drafts.size : Object.keys(drafts).length) > 0;
  const state = await runEngine(entry, tree, {
    resolveExecutor: id => resolveExecutor(entry.settings, id),
    resolveFormatter: id => resolveFormatter(entry.settings, id, {}, entry.root),
    step: target?.step, iterations: target?.iterations,
    cache: cache ?? (trying ? true : undefined), reuseTarget, input, retry, signal, onEvent, sources, drafted, outputs,
  });
  return publicState(state);
}

const text = async file => (file ? readFile(file, 'utf8').catch(() => null) : null);

// What a run recorded. Without runId: the newest run (null when nothing has run yet). With `step`, also that step's
// full output and the prompt that was really sent, as of that run. A step inside an UNTIL group may name one pass
// ("2.1.1@2", as events do); without "@" it is the last one.
export async function readRun(dir, options = {}) {
  checkCall(dir, options);
  const { runId, step } = options;
  optional(runId, isText, 'runId must be a non-empty string');
  const parsed = step === undefined ? undefined : parseStep(step);
  const { root } = await loadEntry(dir);
  let id = runId;
  let state = id ? await loadRun(root, id) : null;
  // The newest folder may belong to a run that is only just being created: take the newest readable one.
  if (!id) {
    for (const candidate of await listRuns(root)) {
      state = await loadRun(root, candidate).catch(() => null);
      if (state) { id = candidate; break; }
    }
  }
  if (!state) return null;
  if (!parsed) return { runId: id, state: publicState(state) };
  const { step: stepId, iterations } = parsed;
  const occurrence = iterations ? `${stepId}@${iterations.join('.')}` : undefined;
  const found = publicRecord(JSON.parse((await show(root, { step: stepId, occurrence, runId: id, json: true, blocked: true })).output));
  const record = found.format ? { ...found, format: publicRecord(found.format) } : found;
  return { runId: id, state: publicState(state), record, output: record.status === 'COMPLETED' ? await text(record.artifact) : null, prompt: await text(record.prompt) };
}
