import path from 'node:path';
import { readFile, realpath, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AweError, assertAwe } from './errors.js';
import { flatten } from './discover.js';
import { renderTemplate, templateReferences, validateTemplate } from './template.js';
import { readJsonOutput, buildFormatPrompt, FORMAT_PROMPT_VERSION } from './json-output.js';
import { executePrompt, needsPromptFile } from './executor.js';
import { RunStore } from './storage.js';
import { buildPrompt, gateValue } from './runtime.js';
import { digestOf, secretDigest, sha256 } from './digest.js';
import { assertJsonFileConflicts, assertOutputLocations, declaredOutputs, snapshotOutputs, captureOutputs, filePaths, verifyStoredFile, writeJsonFile } from './outputs.js';
import { openSession, workspaceSalt } from './cache.js';

// Bump when the parts of a fingerprint change, so records written by an older awe are recognised.
const FINGERPRINT_VERSION = 5;

// ── Addresses ───────────────────────────────────────────────────────────────
// A step ID names the prompt; an *occurrence* names which pass through enclosing UNTIL groups
// it belongs to; an *attempt* is one execution of an occurrence. Cache slots are per
// occurrence ("1.2" or "1.2@stage-2/2.1-loop=3"); attempts only ever accumulate.
export const loopKey = loops => loops.map(loop => `${loop.rel}=${loop.iter}`).join(',');
export const addressOf = (stepId, loops) => (loops.length ? `${stepId}@${loopKey(loops)}` : stepId);

// What people type and read: "2.1.1" or "2.1.1@2.1" (iteration of each enclosing UNTIL group, outer to inner).
// The internal cache key keeps the "loop" wording (loop:<path>#<n>) on purpose: renaming it would make every
// cached result look stale. People never see it.
// The formatter of a step that declares "json" is its own cached unit, addressed like the step plus this suffix.
// People never type it: `awe run 1.1` runs both, and --retry 1.1 covers both.
export const FORMAT_SUFFIX = '~json';
export const isFormatAddress = address => address.endsWith(FORMAT_SUFFIX);

// A step that runs from unsaved text, or that can see the result of one, keeps its own cache record next to the saved
// one, so trying a draft never retires a saved result. People see the plain step address.
const DRAFT_SUFFIX = '~draft';
const isDraftAddress = address => address.endsWith(DRAFT_SUFFIX);

export function displayAddress(address) {
  if (isDraftAddress(address)) return displayAddress(address.slice(0, -DRAFT_SUFFIX.length));
  if (isFormatAddress(address)) return displayAddress(address.slice(0, -FORMAT_SUFFIX.length));
  const at = address.indexOf('@');
  if (at < 0) return address;
  return `${address.slice(0, at)}@${[...address.slice(at + 1).matchAll(/=(\d+)/g)].map(m => m[1]).join('.')}`;
}

// state.error.step says "1.1 json" for a formatter failure (the CLI's next-step hint reads that). Callers of the API
// get the plain step address and `kind` instead, as in the events.
export function publicError(error) {
  if (!error?.step?.endsWith(' json')) return error;
  return { ...error, step: error.step.slice(0, -' json'.length), kind: 'format' };
}

export function parseStepArg(text) {
  const match = /^(\d+(?:\.\d+)+)(?:@(\d+(?:\.\d+)*))?$/.exec(text);
  if (!match) throw new AweError('CLI_USAGE', `"${text}" is not a step address. Expected something like 1.2 or 2.1.1@2 (see: awe check)`);
  return { step: match[1], iterations: match[2] ? match[2].split('.').map(Number) : undefined };
}

function knownOccurrences(session, stepId) {
  return session.records()
    .filter(record => record.stepId === stepId && !isFormatAddress(record.address) && record.address.includes('@') && (record.latest || record.pending || record.unknown || record.lastFailure || record.history.length))
    .map(record => record.address);
}

function resolveLoops(target, session) {
  const { stepId, loopNodes, iterations } = target;
  if (!loopNodes.length) {
    assertAwe(iterations === undefined, 'ITERATION_INVALID', `Step ${stepId} is not inside an UNTIL group, so "@" does not apply. Run: awe run ${stepId}`);
    return [];
  }
  const format = `${stepId}@${loopNodes.map(loop => `<1-${loop.config.maxIterations}>`).join('.')}`;
  if (iterations) {
    assertAwe(iterations.length === loopNodes.length, 'ITERATION_INVALID', `Step ${stepId} is inside ${loopNodes.length} UNTIL group${loopNodes.length > 1 ? 's (outer to inner)' : ''}. Write it as ${format}`);
    return loopNodes.map((loop, index) => {
      assertAwe(iterations[index] >= 1 && iterations[index] <= loop.config.maxIterations, 'ITERATION_INVALID', `Iteration ${iterations[index]} is outside 1-${loop.config.maxIterations} for the until group ${loop.relative}. Write it as ${format}`);
      return { rel: loop.relative, iter: iterations[index] };
    });
  }
  const known = knownOccurrences(session, stepId);
  if (known.length > 1) {
    throw new AweError('ITERATION_REQUIRED', `Step ${stepId} runs inside an UNTIL group and has several occurrences. Say which: ${format}\nKnown occurrences: ${known.map(displayAddress).sort().join(', ')}`);
  }
  // First time (or a single known occurrence): there is nothing to disambiguate.
  if (known.length === 1) {
    const iters = [...known[0].slice(known[0].indexOf('@') + 1).matchAll(/=(\d+)/g)].map(m => Number(m[1]));
    return loopNodes.map((loop, index) => ({ rel: loop.relative, iter: iters[index] }));
  }
  return loopNodes.map(loop => ({ rel: loop.relative, iter: 1 }));
}

// ── Context ─────────────────────────────────────────────────────────────────
// What a step may legitimately depend on: results of steps that come earlier in
// workflow order. Never the step's own earlier occurrences or later steps, which a
// UNTIL group can leave in the shared context from a previous pass.
export function precontext(context, ord) {
  return Object.entries(context.steps).filter(([, result]) => result.ord < ord).sort(([a], [b]) => a.localeCompare(b));
}

function indexTree(tree) {
  const info = new Map();
  let ord = 0;
  (function visit(node, loops) {
    info.set(node, { ord: ord++, loops });
    const inner = node.type === 'until' ? [...loops, node] : loops;
    for (const child of node.children ?? []) visit(child, inner);
  })(tree, []);
  return info;
}

const frameDigest = frame => digestOf([...frame.entries()].sort(([a], [b]) => a.localeCompare(b)));

function event(sh, type, node, extra = {}) {
  sh.state.events.push({ at: new Date().toISOString(), type, node: node?.id ?? node?.relative ?? '', ...extra });
}

// Live events for a caller of the API. Unlike state.events they are sent only once the fact they report is durable
// (intent saved, result committed, failure recorded). A listener gets a copy and can never affect the run.
function notify(sh, type, info = {}) {
  if (!sh.onEvent) return;
  try {
    const result = sh.onEvent(structuredClone({ schema: 1, runId: sh.state.runId, seq: ++sh.seq, at: new Date().toISOString(), type, ...info }));
    if (typeof result?.catch === 'function') result.catch(() => {});
  } catch { /* the listener's problem */ }
}

// For facts that only the run state holds so far (a reuse, a step that never started): save it, then tell.
async function saveAndNotify(sh, type, info) {
  if (!sh.onEvent) return;
  await sh.store.save(sh.state);
  notify(sh, type, info);
}

const hook = (sh, stage, info) => sh.hooks?.[stage]?.(info);

// ── Entry point ─────────────────────────────────────────────────────────────
// options: {
//   resolveExecutor(stepId) -> { name, argv, display, timeoutMs }   (required)
//   resolveFormatter(stepId) -> the same, for the command that turns a "json" step's text into JSON
//                         (default: the step's own executor)
//   input, signal, hooks,
//   step, iterations      the step to (re)run; omit both for the whole workflow
//   cache                 true: reuse valid results; false: rerun everything. Default: on when a step
//                         is named (you are iterating), off for a whole run (a clean pass)
//   reuseTarget           true: the named step is reused too when its result is still valid. Default: it always runs
//   drafted               ids of the steps whose text in `sources` is unsaved (see DRAFT_SUFFIX)
//   onEvent               called with live events (see notify and docs/api.md)
//   retry                 step addresses whose unknown outcome the user has checked
// }
export async function runWorkflow(entry, tree, options = {}) {
  assertAwe(typeof options.resolveExecutor === 'function', 'INVALID_EXECUTOR', 'runWorkflow needs resolveExecutor');
  // The CLI has already validated the declarations; library callers get them validated here.
  let outputs = options.outputs;
  if (!outputs) {
    outputs = declaredOutputs(entry.config, tree);
    await assertOutputLocations(entry.root, tree, outputs);
    assertJsonFileConflicts(entry.settings, outputs);
  }
  const info = indexTree(tree);
  const nodes = flatten(tree);
  const prompts = nodes.filter(node => node.type === 'prompt');
  // Fail before any state is created if some step has no usable executor.
  for (const node of prompts) options.resolveExecutor(node.id);
  const resolveFormatter = options.resolveFormatter ?? (id => ({ ...options.resolveExecutor(id), name: 'formatter' }));
  for (const node of prompts) if (entry.settings.steps[node.id]?.json) resolveFormatter(node.id);

  let targetNode = null;
  if (options.step !== undefined) {
    targetNode = prompts.find(node => node.id === options.step);
    if (!targetNode) {
      const group = nodes.find(node => node.type !== 'prompt' && node.id === options.step);
      if (group) {
        const inner = flatten(group).filter(node => node.type === 'prompt').map(node => node.id);
        throw new AweError('STEP_NOT_FOUND', `${options.step} is a ${group.type.toUpperCase()} group, not a step. Run one of its steps, e.g. awe run ${inner[0]}  (steps: ${inner.join(', ')})`);
      }
      const shown = prompts.slice(0, 20).map(node => node.id).join('  ');
      throw new AweError('STEP_NOT_FOUND', `No step "${options.step}". Steps: ${shown}${prompts.length > 20 ? '  ...' : ''}   (see: awe check)`);
    }
  }

  const input = { ...(entry.config.input ?? {}), ...(options.input ?? {}) };
  const salt = await workspaceSalt(entry.root);
  const compat = { root: await realpath(entry.root), input: secretDigest(salt, input) };
  const session = await openSession(entry.root, compat);
  try {
    return await runInSession(entry, tree, { options, outputs, info, targetNode, input, session, salt, resolveFormatter });
  } finally {
    await session.release();
  }
}

async function runInSession(entry, tree, { options, outputs, info, targetNode, input, session, salt, resolveFormatter }) {
  // We hold the session lock, so an intent left behind by a dead process is now known to be orphaned.
  await session.reconcile(entry.root);
  // A step and its formatter share a name for --retry: acknowledging 1.1 covers whichever of them is unknown.
  const unknown = new Map();
  for (const address of session.unknownAddresses()) unknown.set(displayAddress(address), [...(unknown.get(displayAddress(address)) ?? []), address]);
  const acknowledged = new Set();
  for (const wanted of options.retry ?? []) {
    assertAwe(unknown.has(wanted), 'RETRY_UNKNOWN',
      `--retry ${wanted} does not match a step with an unknown outcome.${unknown.size ? ` Unknown: ${[...unknown.keys()].join(', ')}` : ' No step needs it.'}`);
    for (const address of unknown.get(wanted)) acknowledged.add(address);
  }

  let target = null;
  if (targetNode) {
    const loops = resolveLoops({ stepId: targetNode.id, loopNodes: info.get(targetNode).loops, iterations: options.iterations }, session);
    const address = addressOf(targetNode.id, loops);
    target = { node: targetNode, stepId: targetNode.id, loops, address, display: displayAddress(address) };
  }
  const readCache = options.cache ?? Boolean(targetNode);

  // Every command pins its own view of the sources; edits made while it runs apply to the next command.
  const sources = new Map();
  for (const node of flatten(tree)) {
    if (node.type !== 'prompt') continue;
    if (options.sources?.has(node.file)) { sources.set(node.file, options.sources.get(node.file)); continue; }
    const text = await readFile(node.file, 'utf8');
    validateTemplate(text, node.relative);
    sources.set(node.file, text);
  }

  const store = new RunStore(entry.root);
  const state = {
    version: 2, runId: store.runId, workflow: entry.root, status: 'RUNNING',
    startedAt: new Date().toISOString(), finishedAt: null,
    cache: readCache, target: target ? { step: target.stepId, address: target.display } : null, stoppedAfter: null,
    ...(target && readCache && options.reuseTarget ? { reuseTarget: true } : {}),
    executed: 0, reused: 0, session: session.id,
    input, steps: {}, events: [], invocations: [], error: null,
  };
  const sh = {
    state, store, session, entry, outputs, info, target, sources, readCache, salt,
    signal: options.signal, hooks: options.hooks, acknowledged, onEvent: options.onEvent, seq: 0,
    reuseTarget: Boolean(options.reuseTarget), drafted: options.drafted ?? new Set(),
    resolveExecutor: options.resolveExecutor, resolveFormatter,
    commonDigest: sha256(entry.common ?? ''),
    inputDigest: session.data.compat.input,
    subtrees: new Map(),
    // Per-run attempt numbers for formatters, so their artifacts never collide across UNTIL iterations.
    formatAttempts: new Map(),
  };
  await store.initialize(state);
  notify(sh, 'RUN_STARTED', { target: target?.display ?? null, ...(sh.drafted.size ? { drafts: [...sh.drafted] } : {}) });
  const context = { input, steps: {} };
  try {
    await walk(tree, context, sh, { loops: [], control: [], frames: [] });
    if (sh.signal?.aborted) throw new AweError('RUN_INTERRUPTED', 'Run interrupted');
    if (target && !state.stoppedAfter) throw new AweError('TARGET_UNREACHABLE', `Step ${target.display} was not reached by this workflow`);
    state.status = 'COMPLETED';
  } catch (error) {
    state.status = error.code === 'RUN_INTERRUPTED' ? 'INTERRUPTED' : 'FAILED';
    state.error = { code: error.code ?? 'UNEXPECTED', message: error.message, ...(error.step ? { step: error.step } : {}), ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}) };
    state.events.push({ at: new Date().toISOString(), type: state.status === 'INTERRUPTED' ? 'RUN_INTERRUPTED' : 'RUN_FAILED', detail: state.error });
  } finally {
    state.finishedAt = new Date().toISOString();
    await store.save(state);
    await session.finish(state.runId);
    notify(sh, 'RUN_FINISHED', { status: state.status, executed: state.executed, reused: state.reused, ...(state.error ? { error: publicError(state.error) } : {}) });
  }
  return state;
}

// ── Walk ────────────────────────────────────────────────────────────────────
function containsTarget(sh, node) {
  if (!sh.target) return false;
  if (!sh.subtrees.has(node)) sh.subtrees.set(node, new Set(flatten(node).filter(n => n.type === 'prompt').map(n => n.id)));
  return sh.subtrees.get(node).has(sh.target.stepId);
}

// The target is "active" for a group when the group contains it AND every UNTIL group entered so
// far is on the target's own path (same loop, same iteration).
function active(sh, node, scope) {
  return containsTarget(sh, node) && scope.loops.length <= sh.target.loops.length
    && scope.loops.every((loop, i) => loop.rel === sh.target.loops[i].rel && loop.iter === sh.target.loops[i].iter);
}

const extend = (scope, segment) => ({ ...scope, control: [...scope.control, segment] });

// Returns true when the target has just finished and the command must stop.
async function walk(node, context, sh, scope) {
  if (sh.signal?.aborted) throw new AweError('RUN_INTERRUPTED', 'Run interrupted');
  if (node.type === 'prompt') return walkPrompt(node, context, sh, scope);
  if (node.type === 'sequence') {
    for (const child of node.children) if (await walk(child, context, sh, scope)) return true;
    return false;
  }
  if (node.type === 'parallel') {
    if (active(sh, node, scope)) {
      // Branches are isolated from each other: only the target's own branch can matter.
      const index = node.children.findIndex(child => containsTarget(sh, child));
      const local = { input: context.input, steps: { ...context.steps } };
      return walk(node.children[index], local, sh, extend(scope, `par:${node.relative}[${index}]`));
    }
    const snapshot = { ...context.steps };
    const branches = node.children.map((child, index) => {
      const local = { input: context.input, steps: { ...snapshot } };
      return { local, promise: walk(child, local, sh, extend(scope, `par:${node.relative}[${index}]`)) };
    });
    const results = await Promise.allSettled(branches.map(branch => branch.promise));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    const writes = new Map();
    for (const branch of branches) {
      for (const [id, result] of Object.entries(branch.local.steps)) {
        if (snapshot[id] === result) continue;
        if (writes.has(id)) throw new AweError('PARALLEL_COLLISION', `Parallel branches both write step ${id}`);
        writes.set(id, result);
      }
    }
    for (const [id, result] of writes) context.steps[id] = result;
    event(sh, 'PARALLEL_JOIN', node, { branches: branches.length });
    return false;
  }
  if (node.type === 'if') {
    const actual = gateValue(renderTemplate(node.config.test, context, `${node.relative}/FLOW.json (test)`), node.config);
    const matches = actual === gateValue(node.config.equals, node.config, true);
    if (!matches && node.config.elseEquals !== undefined && actual !== gateValue(node.config.elseEquals, node.config, true)) {
      throw new AweError('IF_NO_MATCH', `IF ${node.relative} matched neither equals nor elseEquals`);
    }
    const branch = matches ? node.config.then : node.config.else;
    event(sh, 'IF_BRANCH', node, { actual, expected: node.config.equals, branch });
    const chosen = node.children.find(child => child.branch === branch);
    assertAwe(chosen, 'INVALID_FLOW', `Missing branch ${branch} in ${node.relative}`);
    if (active(sh, node, scope) && !containsTarget(sh, chosen)) {
      throw new AweError('TARGET_UNREACHABLE', `Step ${sh.target.display} is in a branch of ${node.relative} that is not selected (the gate chose "${branch}"). It was not executed.`);
    }
    return walk(chosen, context, sh, extend(scope, `if:${node.relative}=${branch}`));
  }
  if (node.type === 'until') {
    let previous = null;
    for (let i = 1; i <= node.config.maxIterations; i++) {
      event(sh, 'UNTIL_ITERATION', node, { iteration: i });
      const frame = new Map();
      // Iteration i is only reached because iteration i-1 did not satisfy the gate, so it
      // depends on everything iteration i-1 produced (even when the values look the same).
      const inner = {
        loops: [...scope.loops, { rel: node.relative, iter: i }],
        control: [...scope.control, `loop:${node.relative}#${i}:${previous ?? '-'}`],
        frames: [...scope.frames, frame],
      };
      for (const child of node.children) if (await walk(child, context, sh, inner)) return true;
      const actual = gateValue(renderTemplate(node.config.test, context, `${node.relative}/FLOW.json (test)`), node.config);
      if (actual === gateValue(node.config.equals, node.config, true)) {
        event(sh, 'UNTIL_COMPLETED', node, { iteration: i });
        if (active(sh, node, scope)) {
          throw new AweError('TARGET_UNREACHABLE', `Step ${sh.target.display} is not reached: until group ${node.relative} finished after iteration ${i}. It was not executed.`);
        }
        return false;
      }
      previous = frameDigest(frame);
    }
    throw new AweError('UNTIL_EXHAUSTED', `Until group ${node.relative} did not match its exit condition after ${node.config.maxIterations} iterations`);
  }
  throw new AweError('INVALID_FLOW', `Unsupported flow type ${node.type}`);
}

// ── Why a step runs again ───────────────────────────────────────────────────
// Ordered by what a person can act on. `prompt` is derived from the others, so it is only named when
// nothing else explains the change.
const REASONS = [
  ['common', 'the common text changed'],
  ['source', 'its prompt file changed'],
  ['executor', 'its command changed'],
  ['outputs', 'its output declarations changed'],
  ['control', 'its place in the workflow changed (IF branch or UNTIL pass)'],
  ['upstream', 'an earlier step ran again'],
  ['plan', 'the workflow layout changed'],
  ['address', 'the workflow layout changed'],
  ['v', 'awe was upgraded'],
];

// The formatter step of a "json" step: why it runs again although a cache is in use.
const FORMAT_REASONS = [
  ['source', "the step's text changed"],
  ['schema', 'its JSON declaration changed'],
  ['formatter', 'its formatter command changed'],
  ['promptVersion', 'awe was upgraded'],
  ['plan', 'the workflow layout changed'],
  ['address', 'the workflow layout changed'],
  ['v', 'awe was upgraded'],
];

function whyRan(record, now, table = REASONS) {
  if (!record.latest) return record.lastFailure ? 'its previous attempt failed' : 'not cached yet';
  const before = record.latest.parts;
  // A guard for the next fingerprint change: today's older records live in sessions that are no longer opened.
  if (!before) return 'written by an older awe';
  const reasons = [...new Set(table.filter(([key]) => before[key] !== now[key]).map(([, text]) => text))];
  if (!reasons.length && table === REASONS && before.prompt !== now.prompt) reasons.push('its rendered prompt changed');
  return reasons.slice(0, 2).join(', ') || undefined;
}

// ── Prompt steps ────────────────────────────────────────────────────────────
function resultEntry(record, loaded, ord, draft) {
  return { output: loaded.output, artifact: loaded.artifact, ...(loaded.files ? { files: loaded.files } : {}), resultId: record.resultId, ord, ...(draft ? { draft } : {}) };
}

// Load a cached result only if everything it points at is intact.
async function loadCached(sh, latest, jsonDecl, stepId) {
  if (!/^[\w-]+$/.test(latest.runId)) return { reason: 'invalid run reference' };
  const runDir = path.join(sh.entry.root, '.awe', 'runs', latest.runId);
  const inside = relative => {
    const resolved = path.resolve(runDir, relative);
    return path.relative(runDir, resolved).startsWith('..') ? null : resolved;
  };
  const artifact = typeof latest.artifact?.path === 'string' ? inside(latest.artifact.path) : null;
  if (!artifact) return { reason: 'invalid artifact reference' };
  let bytes;
  try { bytes = await readFile(artifact); }
  catch { return { reason: 'artifact missing' }; }
  if (bytes.length !== latest.artifact.size || sha256(bytes) !== latest.artifact.sha256) return { reason: 'artifact digest mismatch' };
  let files;
  let details;
  if (latest.files && Object.keys(latest.files).length) {
    files = {};
    details = {};
    for (const [name, file] of Object.entries(latest.files)) {
      const saved = typeof file.path === 'string' ? inside(file.path) : null;
      if (!saved) return { reason: `invalid reference for file ${name}` };
      const problem = await verifyStoredFile(saved, file);
      if (problem) return { reason: `file ${name}: ${problem}` };
      files[name] = saved;
      details[name] = { ...file, path: saved };
    }
  }
  const output = bytes.toString('utf8');
  // A step that declares JSON must still hand its readers the parsed value, and it must still be valid.
  if (!jsonDecl) return { output, artifact, files, details };
  try {
    return { output, artifact, files, details, json: readJsonOutput(output, jsonDecl, stepId) };
  } catch {
    return { reason: 'stored output is no longer valid JSON for its declaration' };
  }
}

async function walkPrompt(node, context, sh, scope) {
  const { state, session, target } = sh;
  const id = node.id;
  const { ord } = sh.info.get(node);
  const address = addressOf(id, scope.loops);
  const invocation = loopKey(scope.loops);
  const isTarget = Boolean(target) && id === target.stepId && scope.loops.length === target.loops.length
    && scope.loops.every((loop, i) => loop.rel === target.loops[i].rel && loop.iter === target.loops[i].iter);
  const register = resultId => { for (const frame of scope.frames) frame.set(address, resultId); };

  // The run records the drafts it actually got to, not every draft it was given.
  if (sh.drafted.has(id) && !state.drafts?.includes(id)) (state.drafts ??= []).push(id);

  const upstream = precontext(context, ord);
  const draft = sh.drafted.has(id) || upstream.some(([, result]) => result.draft);
  const source = sh.sources.get(node.file);
  let prompt;
  try {
    prompt = buildPrompt(sh.entry, source, context, node);
  } catch (error) {
    // Nothing ran, so the cache is untouched; the step still shows up as failed in this run.
    const failure = { code: error.code ?? 'UNEXPECTED', message: error.message };
    state.invocations.push({ address, step: id, invocation, action: 'EXECUTED', status: 'FAILED', ...(draft ? { draft } : {}), error: failure });
    state.steps[id] = { ...(state.steps[id] ?? { attempts: 0 }), status: 'FAILED', source: node.relative, error: failure };
    event(sh, 'STEP_FAILED', node, { address, code: failure.code, message: failure.message });
    await saveAndNotify(sh, 'STEP_FAILED', { step: id, address: displayAddress(address), ...(draft ? { draft } : {}), error: failure });
    error.step ??= displayAddress(address);
    throw error;
  }
  const decls = sh.outputs.get(id) ?? [];
  const jsonDecl = sh.entry.settings.steps[id]?.json;
  // The command line (not its timeout) is part of the identity: another --model is another result.
  const executor = sh.resolveExecutor(id);
  const executorDigest = secretDigest(sh.salt, { argv: executor.argv });
  const sourceReferences = templateReferences(source);
  const usesCommon = sourceReferences.some(ref => ref.isCommon);
  const references = sourceReferences.filter(ref => ref.stepId);
  const inputs = [...new Map(references.map(ref => [ref.expression, { step: ref.stepId, field: ref.fileName ? `files.${ref.fileName}` : ref.field, resultId: context.steps[ref.stepId]?.resultId ?? null }])).values()];
  const parts = {
    v: FINGERPRINT_VERSION, plan: node.relative, address, control: scope.control,
    // Only the steps that write {{ common }} depend on it; editing it must not rerun the others.
    common: usesCommon ? sh.commonDigest : null, source: sha256(source), input: sh.inputDigest, executor: executorDigest,
    outputs: decls, upstream: upstream.map(([step, result]) => [step, result.resultId]), prompt: sha256(prompt),
  };
  const fingerprint = digestOf(parts);
  // Keyed digests of each part, kept next to the result so a later run can say *what* changed.
  const partDigests = Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, secretDigest(sh.salt, value)]));
  const upstreamDigest = digestOf(upstream.map(([step, result]) => [step, result.resultId]));

  const slot = draft ? `${address}${DRAFT_SUFFIX}` : address;
  const twin = draft ? address : `${address}${DRAFT_SUFFIX}`;
  const about = { step: id, address: displayAddress(address), ...(draft ? { draft } : {}) };
  // Called once the target has a result: the command stops here.
  const stopHere = () => {
    state.stoppedAfter = displayAddress(address);
    event(sh, 'TARGET_DONE', node, { address });
    return true;
  };

  const record = session.ensure(slot, id);
  const mayReuse = sh.readCache && (!isTarget || sh.reuseTarget);
  // A draft that has since been saved: same text, same upstream results, so the result already exists.
  const tried = session.record(twin)?.latest;
  if (mayReuse && !draft && record.latest?.fingerprint !== fingerprint && tried?.fingerprint === fingerprint && !(await loadCached(sh, tried, undefined, id)).reason) {
    await session.adopt(slot, id, tried);
  }
  let cacheProblem = null;
  // The target is the thing being tested, so it always runs unless the caller asked to reuse it; everything else is reused when still valid
  // (unless the caller asked for no cache at all).
  if (mayReuse && record.latest?.fingerprint === fingerprint) {
    const cached = await loadCached(sh, record.latest, undefined, id);
    if (cached.reason) {
      event(sh, 'CACHE_INVALID', node, { address, reason: cached.reason });
      cacheProblem = cached.reason;
      await session.invalidate(slot, cached.reason);
    } else {
      context.steps[id] = resultEntry(record.latest, cached, ord, draft);
      register(record.latest.resultId);
      const reused = { runId: record.latest.runId, attempt: record.latest.attempt, resultId: record.latest.resultId, at: record.latest.completedAt };
      const sourcePrompt = typeof record.latest.prompt === 'string' ? path.join(sh.entry.root, '.awe', 'runs', record.latest.runId, record.latest.prompt) : undefined;
      state.invocations.push({ address, step: id, invocation, action: 'REUSED', status: 'COMPLETED', ...(draft ? { draft } : {}), fingerprint, upstreamDigest, inputs, from: reused, resultId: record.latest.resultId, artifact: cached.artifact });
      state.steps[id] = { attempts: state.steps[id]?.attempts ?? 0, status: 'COMPLETED', source: node.relative, reused, ...(record.latest.executor ? { executor: record.latest.executor } : {}), ...(sourcePrompt ? { prompt: sourcePrompt } : {}), artifact: cached.artifact, outputPreview: cached.output.slice(0, 200), ...(cached.details ? { files: cached.details } : {}) };
      state.reused++;
      event(sh, 'STEP_REUSED', node, { address, ...reused });
      await saveAndNotify(sh, 'STEP_REUSED', { ...about, resultId: reused.resultId, artifact: cached.artifact, from: reused });
      if (jsonDecl) await convertStep(node, context, sh, scope, { id, address, ord, jsonDecl, register });
      return isTarget ? stopHere() : false;
    }
  }

  // Saved or draft, it is the same command with the same external effects: an unknown outcome of either blocks both.
  const unsure = [slot, twin].find(key => session.record(key)?.unknown && !sh.acknowledged.has(key));
  if (unsure) {
    const unknown = session.record(unsure).unknown;
    event(sh, 'UNKNOWN_EFFECT', node, { address, ...unknown });
    const blocked = new AweError('UNKNOWN_EFFECT', `Step ${displayAddress(address)} has an unknown outcome: its previous attempt (run ${unknown.runId}, attempt ${unknown.attempt}) ended with ${unknown.reason} after the command may have started, and its external effects cannot be known. AWE will not resend it on its own. Check what it may have changed, then run the same command again with --retry ${displayAddress(address)}`);
    blocked.step = displayAddress(address);
    const failure = { code: blocked.code, message: blocked.message };
    state.invocations.push({ address, step: id, invocation, action: 'EXECUTED', status: 'FAILED', blocked: true, unknownOutcome: true, ...(draft ? { draft } : {}), error: failure });
    state.steps[id] = { attempts: state.steps[id]?.attempts ?? 0, status: 'FAILED', blocked: true, source: node.relative, error: failure };
    await saveAndNotify(sh, 'STEP_FAILED', { ...about, error: failure, unknownOutcome: true });
    throw blocked;
  }

  const attempt = (state.steps[id]?.attempts ?? 0) + 1;
  const startedAt = new Date().toISOString();
  // Why this step runs although a cache is in use: the one thing a person cannot see from the output.
  const reason = !mayReuse ? undefined : cacheProblem ? `its stored result is unusable: ${cacheProblem}` : whyRan(record, partDigests);
  const entryState = { address, step: id, invocation, attempt, action: 'EXECUTED', status: 'RUNNING', executor: executor.name, ...(reason ? { reason } : {}), ...(draft ? { draft } : {}), fingerprint, upstreamDigest, inputs, startedAt, isTarget };
  state.invocations.push(entryState);
  state.steps[id] = { ...(state.steps[id] ?? {}), attempts: attempt, status: 'RUNNING', source: node.relative, executor: executor.name };
  delete state.steps[id].error;
  delete state.steps[id].stderrTail;
  delete state.steps[id].format;
  event(sh, 'STEP_STARTED', node, { address, attempt });
  let phase = 'prepare';
  let began = false;
  let promptFile = null;
  const keepPrompt = sh.entry.config.storePrompts !== false;
  let stderrTail = '';
  try {
    // The rendered prompt is what `awe show <step> --prompt` prints, and what {prompt_file} points at.
    // "storePrompts": false keeps it only for the moment the command needs it.
    if (keepPrompt || needsPromptFile(executor.argv, prompt)) promptFile = await sh.store.prompt(id, attempt, prompt);
    if (keepPrompt) { state.steps[id].prompt = promptFile; entryState.prompt = promptFile; }
    await session.begin(slot, id, { runId: state.runId, attempt, fingerprint, startedAt }, twin);
    began = true;
    await sh.store.save(state);
    notify(sh, 'STEP_STARTED', { ...about, attempt });
    await hook(sh, 'afterIntent', { address });
    const before = decls.length ? await snapshotOutputs(sh.entry.root, decls) : null;
    phase = 'execute';
    const output = await executePrompt(prompt, {
      argv: executor.argv, timeoutMs: executor.timeoutMs, cwd: sh.entry.root, signal: sh.signal,
      promptFile, onStderr: tail => { stderrTail = tail; },
      env: { AWE_STEP: id, AWE_ADDRESS: displayAddress(address), AWE_RUN_ID: state.runId },
    });
    phase = 'record';
    assertAwe(typeof output === 'string', 'INVALID_RESULT', `Step ${id} produced invalid output`);
    await hook(sh, 'afterExecute', { address });
    const artifact = await sh.store.artifact(id, attempt, output, { exclusive: true });
    await hook(sh, 'afterArtifact', { address });
    const files = !decls.length ? undefined
      : await captureOutputs({ root: sh.entry.root, stepId: id, decls, before, destDir: sh.store.fileDir(id, attempt) });
    await hook(sh, 'afterFiles', { address });

    const resultId = randomUUID();
    const bytes = Buffer.from(output, 'utf8');
    const finishedAt = new Date().toISOString();
    Object.assign(entryState, { status: 'COMPLETED', resultId, finishedAt, artifact, ...(stderrTail ? { stderrTail } : {}) });
    state.steps[id] = { ...state.steps[id], status: 'COMPLETED', attempts: attempt, source: node.relative, artifact, outputPreview: output.slice(0, 200), ...(files ? { files } : {}), ...(stderrTail ? { stderrTail } : {}) };
    delete state.steps[id].reused;
    state.executed++;
    event(sh, 'STEP_COMPLETED', node, { address, attempt, artifact });
    await sh.store.save(state);
    await hook(sh, 'beforeCommit', { address });
    // The commit is the only thing that makes a result reusable, and it is a single atomic file replace.
    await session.commit(slot, {
      resultId, runId: state.runId, attempt, fingerprint, parts: partDigests, completedAt: finishedAt, executor: executor.name,
      ...(keepPrompt && promptFile ? { prompt: path.relative(sh.store.dir, promptFile) } : {}),
      artifact: { path: path.relative(sh.store.dir, artifact), sha256: sha256(bytes), size: bytes.length },
      ...(files ? { files: Object.fromEntries(Object.entries(files).map(([name, file]) => [name, { ...file, path: path.relative(sh.store.dir, file.path) }])) } : {}),
    });
    notify(sh, 'STEP_COMPLETED', { ...about, attempt, resultId, artifact });
    await hook(sh, 'afterCommit', { address });
    context.steps[id] = { output, artifact, ...(files ? { files: filePaths(files) } : {}), resultId, ord, ...(draft ? { draft } : {}) };
    register(resultId);
  } catch (error) {
    const interrupted = error.code === 'RUN_INTERRUPTED';
    // After a kill or timeout the command may have done anything; a plain non-zero exit is a known failure.
    const unknownEffect = phase === 'execute' && (interrupted || error.code === 'EXECUTOR_TIMEOUT' || Boolean(error.signal));
    const tail = error.stderrTail ?? stderrTail;
    if (unknownEffect) {
      entryState.unknownOutcome = true;
      if (error.code === 'EXECUTOR_TIMEOUT') error.message += ` The command may have acted before it was stopped, so run again with --retry ${displayAddress(address)}.`;
    }
    // A declared output file is written by the step's own command; awe does not make it from the answer.
    if (error.code === 'OUTPUT_MISSING' && jsonDecl) error.message += '. awe does not create a declared output from the answer. To save this step\'s JSON as a file, write "jsonFile": "<path>" next to "json" in the same step.';
    Object.assign(entryState, { status: interrupted ? 'INTERRUPTED' : 'FAILED', finishedAt: new Date().toISOString(), error: { code: error.code ?? 'UNEXPECTED', message: error.message }, ...(tail ? { stderrTail: tail } : {}) });
    state.steps[id] = { ...state.steps[id], status: interrupted ? 'INTERRUPTED' : 'FAILED', error: entryState.error, ...(tail ? { stderrTail: tail } : {}) };
    event(sh, interrupted ? 'STEP_INTERRUPTED' : 'STEP_FAILED', node, { address, attempt, code: error.code ?? 'UNEXPECTED', message: error.message });
    if (began) await session.fail(slot, { runId: state.runId, attempt, code: error.code ?? 'UNEXPECTED', message: error.message, unknown: unknownEffect });
    await sh.store.save(state);
    notify(sh, interrupted ? 'STEP_INTERRUPTED' : 'STEP_FAILED', { ...about, attempt, error: entryState.error, ...(unknownEffect ? { unknownOutcome: true } : {}) });
    error.step ??= displayAddress(address);
    error.stderrTail ??= tail;
    throw error;
  } finally {
    if (!keepPrompt && promptFile) await rm(promptFile, { force: true });
  }
  // The step succeeded. If it declares JSON, its text now goes through the formatter; the step is only done
  // (and a --target stop only happens) once that has worked, and a failure stops everything after it.
  if (jsonDecl) await convertStep(node, context, sh, scope, { id, address, ord, jsonDecl, register });
  return isTarget ? stopHere() : false;
}

// ── The formatter of a "json" step ──────────────────────────────────────────
// A step that declares "json" answers in free text. This second, built-in step hands that text to the formatter
// command with a fixed prompt and checks what comes back against the declaration. It is cached on its own
// (keyed by the step's result, the declaration, the formatter command and the prompt wording), so:
//   - changing the declaration reruns only this step, never the (expensive) step before it;
//   - after a failure, `awe run --cache` finds the step cached and reruns only the formatter.
async function convertStep(node, context, sh, scope, main) {
  const { id, address, ord, jsonDecl, register } = main;
  const { state, session } = sh;
  const caddress = `${address}${FORMAT_SUFFIX}`;
  const invocation = loopKey(scope.loops);
  const about = { step: id, address: displayAddress(address), kind: 'format' };
  const formatter = sh.resolveFormatter(id);
  const step = context.steps[id];
  const schemaText = JSON.stringify(jsonDecl);
  const parts = {
    v: FINGERPRINT_VERSION, kind: 'format', plan: node.relative, address: caddress, source: step.resultId,
    schema: jsonDecl, formatter: secretDigest(sh.salt, { argv: formatter.argv }), promptVersion: FORMAT_PROMPT_VERSION,
  };
  const fingerprint = digestOf(parts);
  const partDigests = Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, secretDigest(sh.salt, value)]));

  // "jsonFile": awe saves the checked JSON itself, on a cached run too, so the file always matches the result in use.
  const jsonFile = sh.entry.settings.steps[id]?.jsonFile;
  const saveJson = json => (jsonFile ? writeJsonFile(sh.entry.root, jsonFile, json) : undefined);

  const record = session.ensure(caddress, id);
  let cacheProblem = null;
  if (sh.readCache && record.latest?.fingerprint === fingerprint) {
    const cached = await loadCached(sh, record.latest, jsonDecl, id);
    if (cached.reason) {
      event(sh, 'CACHE_INVALID', node, { address: caddress, reason: cached.reason });
      cacheProblem = cached.reason;
      await session.invalidate(caddress, cached.reason);
    } else {
      const reused = { runId: record.latest.runId, attempt: record.latest.attempt, resultId: record.latest.resultId, at: record.latest.completedAt };
      const sourcePrompt = typeof record.latest.prompt === 'string' ? path.join(sh.entry.root, '.awe', 'runs', record.latest.runId, record.latest.prompt) : undefined;
      try {
        await saveJson(cached.json);
      } catch (error) {
        const failure = { code: error.code ?? 'UNEXPECTED', message: error.message };
        state.invocations.push({ address: caddress, step: id, kind: 'format', invocation, action: 'EXECUTED', status: 'FAILED', error: failure });
        state.steps[id].format = { status: 'FAILED', attempts: 0, executor: 'formatter', error: failure };
        event(sh, 'STEP_FAILED', node, { address: caddress, code: failure.code, message: failure.message });
        await saveAndNotify(sh, 'STEP_FAILED', { ...about, error: failure });
        error.step ??= `${displayAddress(address)} json`;
        throw error;
      }
      state.invocations.push({ address: caddress, step: id, kind: 'format', invocation, action: 'REUSED', status: 'COMPLETED', fingerprint, from: reused, resultId: record.latest.resultId, artifact: cached.artifact, ...(jsonFile ? { file: jsonFile } : {}) });
      state.steps[id].format = { status: 'COMPLETED', attempts: 0, reused, executor: 'formatter', artifact: cached.artifact, ...(jsonFile ? { file: jsonFile } : {}), ...(sourcePrompt ? { prompt: sourcePrompt } : {}) };
      state.reused++;
      event(sh, 'STEP_REUSED', node, { address: caddress, ...reused });
      await saveAndNotify(sh, 'STEP_REUSED', { ...about, resultId: reused.resultId, artifact: cached.artifact, from: reused });
      context.steps[id] = { ...context.steps[id], json: cached.json, jsonArtifact: cached.artifact, resultId: record.latest.resultId };
      register(record.latest.resultId);
      return;
    }
  }

  if (record.unknown && !sh.acknowledged.has(caddress)) {
    event(sh, 'UNKNOWN_EFFECT', node, { address: caddress, ...record.unknown });
    const blocked = Object.assign(new AweError('UNKNOWN_EFFECT', `The formatter of step ${displayAddress(address)} has an unknown outcome: its previous attempt (run ${record.unknown.runId}, attempt ${record.unknown.attempt}) ended with ${record.unknown.reason} after the command may have started, and its external effects cannot be known. AWE will not resend it on its own. Check what it may have changed, then run the same command again with --retry ${displayAddress(address)}`), { step: `${displayAddress(address)} json` });
    const failure = { code: blocked.code, message: blocked.message };
    state.invocations.push({ address: caddress, step: id, kind: 'format', invocation, action: 'EXECUTED', status: 'FAILED', blocked: true, unknownOutcome: true, error: failure });
    state.steps[id].format = { status: 'FAILED', attempts: 0, blocked: true, executor: 'formatter', error: failure };
    await saveAndNotify(sh, 'STEP_FAILED', { ...about, error: failure, unknownOutcome: true });
    throw blocked;
  }

  // Attempts count across the run (an UNTIL group runs the formatter once per iteration), so file names never collide.
  // The counter lives on the run, not on state.steps[id], which a cache hit replaces.
  const attempt = (sh.formatAttempts.get(id) ?? 0) + 1;
  sh.formatAttempts.set(id, attempt);
  const startedAt = new Date().toISOString();
  const reason = !sh.readCache ? undefined : cacheProblem ? `its stored result is unusable: ${cacheProblem}` : whyRan(record, partDigests, FORMAT_REASONS);
  const entryState = { address: caddress, step: id, kind: 'format', invocation, attempt, action: 'EXECUTED', status: 'RUNNING', executor: 'formatter', ...(reason ? { reason } : {}), fingerprint, startedAt };
  state.invocations.push(entryState);
  state.steps[id].format = { status: 'RUNNING', attempts: attempt, executor: 'formatter' };
  event(sh, 'STEP_STARTED', node, { address: caddress, attempt });

  const prompt = buildFormatPrompt(step.output, jsonDecl);
  const keepPrompt = sh.entry.config.storePrompts !== false;
  let phase = 'prepare';
  let began = false;
  let promptFile = null;
  let stderrTail = '';
  let rejectedArtifact = null;
  try {
    if (keepPrompt || needsPromptFile(formatter.argv, prompt)) promptFile = await sh.store.prompt(id, attempt, prompt, 'json');
    if (keepPrompt) { state.steps[id].format.prompt = promptFile; entryState.prompt = promptFile; }
    const schemaFile = formatter.argv.some(token => token.includes('{schema_file}')) ? await sh.store.schema(id, attempt, schemaText) : undefined;
    await session.begin(caddress, id, { runId: state.runId, attempt, fingerprint, startedAt });
    began = true;
    await sh.store.save(state);
    notify(sh, 'STEP_STARTED', { ...about, attempt });
    await hook(sh, 'afterIntent', { address: caddress });
    phase = 'execute';
    const output = await executePrompt(prompt, {
      argv: formatter.argv, timeoutMs: formatter.timeoutMs, cwd: sh.entry.root, signal: sh.signal,
      promptFile, schema: schemaText, schemaFile, onStderr: tail => { stderrTail = tail; },
      env: { AWE_STEP: id, AWE_ADDRESS: `${displayAddress(address)} json`, AWE_RUN_ID: state.runId },
    });
    phase = 'record';
    assertAwe(typeof output === 'string', 'INVALID_RESULT', `The formatter of step ${id} produced invalid output`);
    await hook(sh, 'afterExecute', { address: caddress });
    // The formatter's answer is saved first, so a rejected one can still be read (awe show, the path in the error).
    const artifact = await sh.store.artifact(id, attempt, output, { exclusive: true, kind: 'json' });
    rejectedArtifact = artifact;
    const json = readJsonOutput(output, jsonDecl, id, `The formatter of step ${id}`);
    rejectedArtifact = null;
    // Only checked JSON is ever written; a rejected answer leaves the file as it was.
    await saveJson(json);
    await hook(sh, 'afterArtifact', { address: caddress });

    const resultId = randomUUID();
    const bytes = Buffer.from(output, 'utf8');
    const finishedAt = new Date().toISOString();
    Object.assign(entryState, { status: 'COMPLETED', resultId, finishedAt, artifact, ...(jsonFile ? { file: jsonFile } : {}), ...(stderrTail ? { stderrTail } : {}) });
    state.steps[id].format = { status: 'COMPLETED', attempts: attempt, executor: 'formatter', artifact, ...(jsonFile ? { file: jsonFile } : {}), ...(keepPrompt && promptFile ? { prompt: promptFile } : {}), ...(stderrTail ? { stderrTail } : {}) };
    state.executed++;
    event(sh, 'STEP_COMPLETED', node, { address: caddress, attempt, artifact });
    await sh.store.save(state);
    await hook(sh, 'beforeCommit', { address: caddress });
    await session.commit(caddress, {
      resultId, runId: state.runId, attempt, fingerprint, parts: partDigests, completedAt: finishedAt, executor: 'formatter',
      ...(keepPrompt && promptFile ? { prompt: path.relative(sh.store.dir, promptFile) } : {}),
      artifact: { path: path.relative(sh.store.dir, artifact), sha256: sha256(bytes), size: bytes.length },
    });
    notify(sh, 'STEP_COMPLETED', { ...about, attempt, resultId, artifact });
    await hook(sh, 'afterCommit', { address: caddress });
    context.steps[id] = { ...context.steps[id], json, jsonArtifact: artifact, resultId };
    register(resultId);
  } catch (error) {
    const interrupted = error.code === 'RUN_INTERRUPTED';
    const unknownEffect = phase === 'execute' && (interrupted || error.code === 'EXECUTOR_TIMEOUT' || Boolean(error.signal));
    const tail = error.stderrTail ?? stderrTail;
    if (unknownEffect) {
      entryState.unknownOutcome = true;
      if (error.code === 'EXECUTOR_TIMEOUT') error.message += ` The command may have acted before it was stopped, so run again with --retry ${displayAddress(address)}.`;
    }
    const failure = { code: error.code ?? 'UNEXPECTED', message: error.message };
    Object.assign(entryState, { status: interrupted ? 'INTERRUPTED' : 'FAILED', finishedAt: new Date().toISOString(), error: failure, ...(tail ? { stderrTail: tail } : {}), ...(rejectedArtifact ? { rejectedArtifact } : {}) });
    state.steps[id].format = { ...state.steps[id].format, status: interrupted ? 'INTERRUPTED' : 'FAILED', error: failure, ...(tail ? { stderrTail: tail } : {}), ...(rejectedArtifact ? { rejectedArtifact } : {}) };
    event(sh, interrupted ? 'STEP_INTERRUPTED' : 'STEP_FAILED', node, { address: caddress, attempt, code: failure.code, message: failure.message });
    if (began) await session.fail(caddress, { runId: state.runId, attempt, code: failure.code, message: failure.message, unknown: unknownEffect });
    await sh.store.save(state);
    notify(sh, interrupted ? 'STEP_INTERRUPTED' : 'STEP_FAILED', { ...about, attempt, error: failure, ...(unknownEffect ? { unknownOutcome: true } : {}) });
    error.step ??= `${displayAddress(address)} json`;
    error.stderrTail ??= tail;
    throw error;
  } finally {
    if (!keepPrompt && promptFile) await rm(promptFile, { force: true });
  }
}
