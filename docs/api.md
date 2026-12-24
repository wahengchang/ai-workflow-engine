# AWE programming interface

For programs that drive AWE, such as a visual editor. The `awe` command does not need it, and nothing here changes how the command behaves.

```js
import { API_VERSION, loadWorkflow, runWorkflow, readRun } from '@wahengchang/ai-workflow-engine';
```

Only this entry point is public. Check `API_VERSION` (currently `1`) before using it. Every `dir` is the folder that holds `awe.json`. Failures are `AweError` objects with a stable `code`; an argument of the wrong type or an empty string is `INVALID_ARGUMENT` (`INVALID_DRAFT` for `drafts`).

A step address is `"1.2"`, or `"2.1.1@2"` for one pass of an UNTIL group (outer to inner: `"2.1.1@1.3"`). Events, the run state and `readRun` all use this form; the formatter of a `json` step has its step's address and `kind: "format"`.

## loadWorkflow(dir, { drafts })

Loads and checks the workflow. Calls nothing, writes nothing. Returns:

| Field | Meaning |
|---|---|
| `root` | Absolute workflow folder |
| `revision` | Changes when `awe.json`, a `FLOW.json` or a saved prompt changes. Drafts do not change it |
| `tree` | Nested `{ type, id, path, children }`. It does not say which child of an IF is `then` or `else`, nor what an IF or UNTIL tests; read the group's `FLOW.json` for that |
| `steps` | `{ id, path, source, draft, references, json, outputs }` per prompt; `references` lists the step IDs its template reads |
| `warnings` | The same warnings `awe check` prints |

## runWorkflow(dir, options)

| Option | Default | Meaning |
|---|---|---|
| `step` | whole workflow | Run up to this step, e.g. `"1.2"` or `"2.1.1@2"` |
| `cache` | on with `step` or `drafts`, else off | Reuse valid results. `false` runs everything on the way again; with `drafts` that also reruns the saved steps before them, which makes the saved results after those stale |
| `reuseTarget` | `false` | Also reuse the named step when its result is still valid. Repeating an unchanged request then calls nothing |
| `drafts` | none | `{ stepId: text }`, unsaved prompts for this run only |
| `input` | from `awe.json` | Input overrides |
| `retry` | `[]` | Steps whose unknown outcome a person has checked |
| `signal` | none | `AbortSignal` that stops the run |
| `onEvent` | none | Receives live events |

If nothing could start (invalid workflow or draft, `CACHE_BUSY`, `RETRY_UNKNOWN`) the promise rejects before the first event. Otherwise it resolves with the run state; read `status` (`COMPLETED`, `FAILED`, `INTERRUPTED`), because a failed run does not reject.

### Run state

`runWorkflow` resolves with the same record that `readRun` returns as `state`. These fields are part of the interface; anything else in it may change without a new `API_VERSION`.

| Field | Meaning |
|---|---|
| `runId`, `status`, `finishedAt` | `status` is `RUNNING`, `COMPLETED`, `FAILED` or `INTERRUPTED` |
| `executed`, `reused` | Counts |
| `error` | `null`, or `{ code, message, step, kind }` (`step` when one step caused it; `kind` is `"format"` when it was its formatter) |
| `drafts` | IDs of the drafted steps this run got to; absent when none |
| `invocations` | One per step the run reached, in order: `step`, `address`, `action` (`EXECUTED` or `REUSED`), `status`, and when they apply `kind` (`"format"`), `draft`, `artifact` (path of the output), `from`, `error`, `unknownOutcome` |

### Drafts

- A draft never replaces a saved result. Drop it, and the saved results are still valid.
- A draft has a cache of its own, so running the same draft twice reuses it. Steps that come after it are kept apart as well. Each step keeps one draft result, the latest: going from draft A to B and back to A calls again.
- Save the text you tried, and the next run takes over the draft's result instead of calling again.
- Steps before the draft are ordinary steps: if they have to run, their saved results are updated.
- An unknown outcome (cancelled or timed out while running) blocks the step in both forms until `retry` names it.
- Workflows with IF, UNTIL, `json`, `jsonFile` or `outputs` refuse drafts with `DRAFT_UNSUPPORTED`.
- A draft run is an ordinary run in the history. `awe show` reads the newest one, so right after a draft run it prints the draft's result and says so in its `Draft` line.

### Events

Each event is `{ schema: 1, runId, seq, at, type, ... }`. `seq` starts at 1 and has no gaps within a run.

| Type | Extra fields |
|---|---|
| `RUN_STARTED` | `target`, `drafts` |
| `STEP_STARTED` | `step`, `address`, `attempt`, `draft` |
| `STEP_REUSED` | `step`, `address`, `resultId`, `artifact`, `draft`, `from` (`runId`, `attempt`, `at` of the run that made it) |
| `STEP_COMPLETED` | `step`, `address`, `attempt`, `resultId`, `artifact`, `draft` |
| `STEP_FAILED`, `STEP_INTERRUPTED` | `step`, `address`, `attempt`, `draft`, `error`, `unknownOutcome` |
| `RUN_FINISHED` | `status`, `executed`, `reused`, `error` |

The formatter of a `json` step sends its own step events with `kind: "format"`. A step that fails before its command starts (a template error, `UNKNOWN_EFFECT`) sends `STEP_FAILED` without `STEP_STARTED` or `attempt`, and is in `invocations` as `FAILED`. `unknownOutcome` means the step will not run again until `retry` names it. `artifact` is the path of the saved output. An event is sent only after what it reports has been saved, and the listener gets its own copy. Events are not replayed; after a lost connection, use `readRun`.

## readRun(dir, { runId, step })

Returns `{ runId, state }`, or `null` when nothing has run. Without `runId` it is the newest run, which may be a draft (`state.drafts` lists the drafted steps). With `step` it adds `record`, the full `output` (`null` unless the step completed), and the `prompt` that was really sent (`null` with `"storePrompts": false`), all as of that run. Inside an UNTIL group, `"2.1.1@2"` names one pass, as event addresses do; without `@` it is the last pass that run got to.

## Limits

There is no call that lists past runs: keep the `runId`s you need. Runs of one workflow with the same input take turns (`CACHE_BUSY`). A step depends on every step before it in the workflow order, even one its prompt does not mention, so some graphs cannot be written without extra calls.
