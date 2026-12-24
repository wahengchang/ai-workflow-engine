import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { loadEntry } from './entry.js';
import { discoverWorkflow, flatten, outputLocations } from './discover.js';
import { AweError, assertAwe } from './errors.js';
import { validateTemplate, templateReferences } from './template.js';
import { validateReferences } from './preflight.js';

function draftEntries(drafts, nodes) {
  const entries = new Map(drafts instanceof Map ? drafts : Object.entries(drafts ?? {}));
  const known = new Set(nodes.filter(node => node.type === 'prompt').map(node => node.id));
  for (const [id, text] of entries) {
    assertAwe(known.has(id), 'STEP_NOT_FOUND', `The draft is for step "${id}", which this workflow does not have`);
    assertAwe(typeof text === 'string', 'INVALID_DRAFT', `The draft of step ${id} must be text`);
  }
  return entries;
}

// A draft must leave saved results and workspace files alone. Gates, JSON files and declared outputs are not isolated
// yet, so refuse them instead of leaking a draft into them.
function assertDraftable(entry, tree, outputs) {
  const group = flatten(tree).find(node => node.type === 'if' || node.type === 'until');
  const step = Object.keys(entry.settings.steps).find(id => entry.settings.steps[id].json) ?? [...outputs].find(([, list]) => list.length)?.[0];
  const cause = group ? `${group.relative} is an ${group.type.toUpperCase()} group` : step ? `step ${step} declares json or output files` : null;
  if (cause) throw new AweError('DRAFT_UNSUPPORTED', `An unsaved draft cannot run in this workflow: ${cause}. Save the prompt first, then run it.`);
}

// Everything that can be checked without calling an executor. The CLI and the API both load a workflow this way.
//
// `drafts` (step id -> unsaved prompt text) replaces those prompts in memory only. A draft goes through the same
// checks as a saved prompt, and text identical to the saved file is not a draft.
export async function prepare(root, { drafts } = {}) {
  const entry = await loadEntry(root);
  const tree = await discoverWorkflow(entry.root, { outputs: outputLocations(entry.config) });
  // Check author-written syntax before any executor (and any paid calls) runs.
  validateTemplate(entry.common ?? '', entry.commonLabel);
  const sources = new Map();
  const saved = new Map();
  const drafted = new Set();
  const wanted = draftEntries(drafts, flatten(tree));
  for (const node of flatten(tree)) {
    if (node.type === 'prompt') {
      const text = await readFile(node.file, 'utf8');
      saved.set(node.file, text);
      if (wanted.has(node.id) && wanted.get(node.id) !== text) {
        drafted.add(node.id);
        validateTemplate(wanted.get(node.id), node.relative);
        sources.set(node.file, wanted.get(node.id));
        continue;
      }
      validateTemplate(text, node.relative);
      sources.set(node.file, text);
    }
    if (node.type === 'if') validateTemplate(node.config.test, `${node.relative}/FLOW.json (test)`);
    if (node.type === 'until') validateTemplate(node.config.test, `${node.relative}/FLOW.json (test)`);
  }
  const outputs = await validateReferences(entry, tree, sources);
  if (drafted.size) assertDraftable(entry, tree, outputs);
  const promptNodes = flatten(tree).filter(node => node.type === 'prompt');
  const promptIds = promptNodes.map(node => node.id);
  // The steps whose prompt writes {{ common }}: only they get the shared text, and only they pay for it.
  const commonUsers = promptNodes.filter(node => templateReferences(sources.get(node.file) ?? '').some(reference => reference.isCommon)).map(node => node.id);
  const unused = entry.common !== undefined && entry.common.trim() && !commonUsers.length
    ? ['awe.json has "common", but no prompt writes {{ common }}, so it is not sent to any step. Put {{ common }} in the prompts that need it.']
    : [];
  const jsonSteps = promptIds.filter(id => entry.settings.steps[id]?.json);
  const idleFormatter = entry.settings.formatter && !jsonSteps.length
    ? ['awe.json has "formatter", but no step declares "json", so it is never used.']
    : [];
  const legacy = (tree.legacyLoops ?? []).map(file => `${file} uses the old \"type\": \"loop\" with \"until\". It still runs, but write \"type\": \"until\" and name the checked value \"test\" instead (the same word an IF uses).`);
  const warnings = [...entry.settings.warnings, ...legacy, ...unused, ...idleFormatter, ...tree.promptNameWarnings, ...(tree.ignoredEntries ?? []).map(file => `${file} is ignored: only the awe.json at the workflow root is used (its "common" text, inputs and executors). Move what you need into the root awe.json or into that folder's step prompts. (Running awe from inside ${path.dirname(file)} would treat that folder as a separate workflow.)`)];
  return { entry, tree, promptIds, sources, saved, drafted, outputs, warnings, commonUsers, jsonSteps };
}
