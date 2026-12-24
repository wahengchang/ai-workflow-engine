// The public programming interface (docs/api.md). Everything else under src/ is internal.
import { readFile } from 'node:fs/promises';
import { prepare } from './prepare.js';
import { runWorkflow as runEngine, parseStepArg } from './engine.js';
import { resolveExecutor, resolveFormatter } from './config.js';
import { flatten } from './discover.js';
import { templateReferences } from './template.js';
import { digestOf, sha256 } from './digest.js';
import { loadEntry } from './entry.js';
import { loadRun, listRuns, show } from './show.js';

// Bump when a caller written for the previous version could misread this one.
export const API_VERSION = 1;
export { AweError } from './errors.js';

const describe = node => ({
  type: node.type, id: node.id ?? null, path: node.relative,
  ...(node.children ? { children: node.children.map(describe) } : {}),
});

// Loads and checks a workflow; calls nothing and writes nothing. `revision` changes when awe.json, a FLOW.json or a
// saved prompt changes, so an editor can tell that the files moved under it. Drafts do not change it.
export async function loadWorkflow(dir, { drafts } = {}) {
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
export async function runWorkflow(dir, { step, cache, reuseTarget = false, drafts, input, retry = [], signal, onEvent } = {}) {
  const { entry, tree, sources, drafted, outputs } = await prepare(dir, { drafts });
  const target = step === undefined ? undefined : parseStepArg(step);
  return runEngine(entry, tree, {
    resolveExecutor: id => resolveExecutor(entry.settings, id),
    resolveFormatter: id => resolveFormatter(entry.settings, id, {}, entry.root),
    step: target?.step, iterations: target?.iterations,
    cache, reuseTarget, input, retry, signal, onEvent, sources, drafted, outputs,
  });
}

const text = async file => (file ? readFile(file, 'utf8').catch(() => null) : null);

// What a run recorded. Without runId: the newest run (null when nothing has run yet). With `step`, also that step's
// full output and the prompt that was really sent, as of that run. A step inside an UNTIL group may name one pass
// ("2.1.1@2", as events do); without "@" it is the last one.
export async function readRun(dir, { runId, step } = {}) {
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
  if (step === undefined) return { runId: id, state };
  const { step: stepId, iterations } = parseStepArg(step);
  const occurrence = iterations ? `${stepId}@${iterations.join('.')}` : undefined;
  const record = JSON.parse((await show(root, { step: stepId, occurrence, runId: id, json: true })).output);
  return { runId: id, state, record, output: record.status === 'COMPLETED' ? await text(record.artifact) : null, prompt: await text(record.prompt) };
}
