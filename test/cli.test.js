import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { workspace, put, run, calls, countByStep, agentCommand } from '../fixtures/helpers.mjs';
import { cli } from '../src/cli.js';
import { normalizeConfig, resolveExecutor } from '../src/config.js';

const steps = {
  '1.1-a.md': 'OUTPUT::a#{n}',
  '1.2-b.md': 'A={{ steps["1.1"].output }}\nOUTPUT::b#{n}',
  '1.3-c.md': 'OUTPUT::c#{n}',
};

test('run prints the cache mode, one line per step, the counts and a next step', async t => {
  const ws = await workspace(t, steps);
  const first = (await cli(['run', ws.dir, '1.1'], ws.dir)).output;
  assert.match(first, /^Workflow {2}\S+ \(3 steps in plan\) {4}Executor {2}\S*node\S* … …$/m, 'arguments other than plain flags are hidden');
  assert.match(first, /^Cache {5}on — upstream reused, 1\.1 always runs \(--no-cache reruns everything\)$/m);
  assert.match(first, /^ {2}1\.1 +ran +\S+ +-> \.awe[\\/]runs[\\/]/m);
  assert.match(first, /Reused 0 steps · Ran 1 step/);
  assert.match(first, /^Next {2}awe show 1\.1 {3}· {3}awe run 1\.2$/m);

  const second = (await cli(['run', ws.dir, '1.2'], ws.dir)).output;
  assert.match(second, /^ {2}1\.1 +cached +\d\d:\d\d$/m);
  assert.match(second, /^ {2}1\.2 +ran /m);
  assert.match(second, /Reused 1 step · Ran 1 step/);

  const full = (await cli(['run', ws.dir], ws.dir)).output;
  assert.match(full, /^Cache {5}off — full run from the first step \(--cache reuses valid steps\)$/m);
  assert.match(full, /Reused 0 steps · Ran 3 steps/);
  assert.match(full, /^Next {2}awe show {3}· {3}awe show <step>$/m);

  const resumed = (await cli(['run', ws.dir, '--cache'], ws.dir)).output;
  assert.match(resumed, /Cache {5}on — valid steps are reused/);
  assert.match(resumed, /Reused 3 steps · Ran 0 steps/);
  assert.match((await cli(['run', ws.dir, '1.3', '--no-cache'], ws.dir)).output, /Cache {5}off — everything up to 1\.3 reruns \(--cache reuses valid upstream\)/);
  assert.match((await cli(['run', ws.dir, '1.3'], ws.dir)).output, /^Next {2}awe show 1\.3$/m, 'no next step after the last one');
});

test('a failing step shows the reason, the last stderr lines and the command to look closer', async t => {
  const ws = await workspace(t, { 'block.flag': 'x', '1.1-a.md': 'OUTPUT::a', '1.2-b.md': 'FAIL_IF_EXISTS::block.flag\nOUTPUT::b' });
  const result = await cli(['run', ws.dir], ws.dir);
  assert.equal(result.code, 1);
  assert.match(result.output, /^ {2}1\.2 +FAILED +Command exited 3: blocked by block\.flag$/m);
  assert.equal(result.output.match(/blocked by block\.flag/g).length, 1, 'a one-line stderr is not printed twice');
  assert.match(result.output, /^Next {2}awe show 1\.2 --err {3}· {3}awe run 1\.2$/m);
  assert.equal((await cli(['show', ws.dir, '1.2', '--err'])).output, 'blocked by block.flag');
  assert.match((await cli(['show', ws.dir])).output, /Status {2}FAILED — EXECUTOR_FAILED: Command exited 3/);
  assert.match((await cli(['show', ws.dir])).output, /stderr \(last lines of 1\.2\):/);
});

test('a timeout names the limit, keeps stderr and suggests a longer --timeout', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'SLEEP::3000\nOUTPUT::a' }, { timeout: 0.3 });
  const result = await cli(['run', ws.dir], ws.dir);
  assert.equal(result.code, 1);
  assert.match(result.output, /Command timed out after 0\.3s\. Raise it with --timeout <seconds> or "timeout" in awe\.json\./);
  assert.match(result.output, /run again with --retry 1\.1\./, 'the message itself says how to continue');
  assert.match(result.output, /^Next {2}awe run 1\.1 --timeout 1 --retry 1\.1 {4}\(limit now 0\.3s\) {3}· {3}awe show 1\.1 --err$/m);
  // The suggested command really works (no UNKNOWN_EFFECT dead end).
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: (await import('../fixtures/helpers.mjs')).agentCommand(ws.log), timeout: 0.3 }));
  await put(ws.dir, '1.1-a.md', 'OUTPUT::a');
  const followed = await cli(['run', ws.dir, '1.1', '--timeout', '1', '--retry', '1.1'], ws.dir);
  assert.equal(followed.code, 0, followed.output);
  // --timeout beats awe.json
  const slow = await workspace(t, { '1.1-a.md': 'SLEEP::600\nOUTPUT::a' }, { timeout: 60 });
  const cut = await run(slow, ['--timeout', '0.2']);
  assert.equal(cut.error.code, 'EXECUTOR_TIMEOUT');
  // A timed-out command may have acted before it was killed, so awe will not resend it on its own.
  const refused = await run(slow);
  assert.equal(refused.error.code, 'UNKNOWN_EFFECT');
  assert.match(refused.error.message, /run the same command again with --retry 1\.1/);
  assert.equal((await run(slow, ['--retry', '1.1'])).status, 'COMPLETED');
});

test('named executors: default, per step, per-step timeout, and the --executor override', async t => {
  const main = await workspace(t, steps);
  const other = path.join(os.tmpdir(), `${path.basename(main.dir)}.other.jsonl`);
  t.after(() => rm(other, { force: true }));
  await put(main.dir, 'awe.json', JSON.stringify({
    version: 2, run: agentCommand(main.log), timeout: 30,
    executors: { search: { run: agentCommand(other), timeout: 90 } },
    steps: { '1.2': { executor: 'search', timeout: 5 } },
  }));
  const state = await run(main);
  assert.equal(state.status, 'COMPLETED', JSON.stringify(state.error));
  assert.deepEqual(await countByStep(main.log), { '1.1': 1, '1.3': 1 });
  assert.deepEqual(await countByStep(other), { '1.2': 1 });
  assert.deepEqual(state.invocations.map(item => item.executor), ['run', 'search', 'run']);

  // The CLI flag wins over the per-step setting.
  const forced = await run(main, ['--executor', 'search']);
  assert.deepEqual(forced.invocations.map(item => item.executor), ['search', 'search', 'search']);
  await assert.rejects(run(main, ['--executor', 'nope']), { code: 'UNKNOWN_EXECUTOR', message: /Unknown executor "nope"\. Available: run, search/ });
  await assert.rejects(cli(['run', main.dir, '--executor'], main.dir), { code: 'CLI_USAGE', message: /--executor needs a value.*Available: run, search/s });

  // A changed command line for one step only invalidates that step (and what follows it).
  const base = { version: 2, run: agentCommand(main.log), executors: { search: { run: agentCommand(other) } }, steps: { '1.2': { executor: 'search' } } };
  await put(main.dir, 'awe.json', JSON.stringify(base));
  assert.equal((await run(main)).status, 'COMPLETED');
  await put(main.dir, 'awe.json', JSON.stringify({
    version: 2, run: agentCommand(main.log),
    executors: { search: { run: agentCommand(other, ['--model', 'bigger']) } },
    steps: { '1.2': { executor: 'search' } },
  }));
  const next = await run(main, ['--cache']);
  assert.deepEqual([next.executed, next.reused], [2, 1]);
});

test('executor settings are validated with messages that say what to write', () => {
  const settings = config => normalizeConfig({ version: 2, ...config });
  const settingsError = (config, pattern) => assert.throws(() => settings(config), error => error.code === 'INVALID_CONFIG' && pattern.test(error.message), JSON.stringify(config));
  settingsError({ run: '' }, /empty.*claude -p \{prompt\}/);
  settingsError({ run: 5 }, /command string/);
  settingsError({ timeout: 0 }, /positive number of seconds/);
  settingsError({ executors: { run: 'x' } }, /may not be "run"/);
  settingsError({ executors: { a: { run: 'x', model: 'y' } } }, /unsupported key "model"\. Supported: run, timeout/);
  settingsError({ steps: { '1.1': { executor: 'ghost' } } }, /"ghost" is not defined\. Available: run/);
  settingsError({ steps: { '1.1': { timeout: -1 } } }, /steps\["1\.1"\]\.timeout/);

  const full = settings({ run: 'a -p {prompt}', timeout: 10, executors: { b: { run: 'b {prompt_file}', timeout: 20 } }, steps: { '1.2': { executor: 'b' }, '1.3': { timeout: 99 } } });
  assert.equal(resolveExecutor(full, '1.1').display, 'a -p {prompt}');
  assert.equal(resolveExecutor(full, '1.1').timeoutMs, 10000);
  assert.deepEqual([resolveExecutor(full, '1.2').name, resolveExecutor(full, '1.2').timeoutMs], ['b', 20000]);
  assert.equal(resolveExecutor(full, '1.3').timeoutMs, 99000);
  assert.equal(resolveExecutor(full, '1.3', { timeoutSeconds: 1.5 }).timeoutMs, 1500);
  assert.equal(resolveExecutor(full, '1.1', { executor: 'b' }).name, 'b');
  assert.equal(resolveExecutor(settings({ run: 'x' }), '1.1').timeoutMs, 300000, 'default limit is 5 minutes');
  assert.throws(() => resolveExecutor(settings({}), '1.1'), { code: 'NO_EXECUTOR', message: /awe run --dry[\s\S]*codex exec/ });
});

test('the legacy executor block still works, warns once, and never silently falls back to echo', async t => {
  const ws = await workspace(t, steps);
  await writeFile(path.join(ws.dir, 'awe.json'), JSON.stringify({ executor: { type: 'command', argv: [process.execPath, path.join(path.dirname(ws.dir), '..', 'nowhere.js')], timeoutMs: 4000 } }));
  const legacy = normalizeConfig({ executor: { type: 'command', argv: ['claude', '-p', 'x y'], timeoutMs: 4000 } });
  assert.equal(legacy.timeoutMs, 4000);
  assert.deepEqual(legacy.run.argv, ['claude', '-p', 'x y']);
  assert.match(legacy.warnings[0], /deprecated "executor" block\. Replace it with: "run": "claude -p \\"x y\\"", "timeout": 4/);

  const withLegacy = await workspace(t, steps, { run: undefined, executor: { type: 'command', argv: [process.execPath, path.join(process.cwd(), 'fixtures', 'agent.cjs')], timeoutMs: 4000 } });
  const result = await cli(['run', withLegacy.dir, '1.1'], withLegacy.dir);
  assert.equal(result.code, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /deprecated/);

  const echo = await workspace(t, steps, { run: undefined, executor: { type: 'echo' } });
  await assert.rejects(cli(['run', echo.dir], echo.dir), { code: 'NO_EXECUTOR', message: /removed echo executor.*awe run --dry/s });
  assert.equal((await cli(['run', echo.dir, '--dry'], echo.dir)).code, 0, 'a workflow that used echo can still be previewed');
});

test('--dry renders every prompt, calls nothing and writes nothing', async t => {
  const ws = await workspace(t, steps);
  const dry = await cli(['run', ws.dir, '--dry'], ws.dir);
  assert.equal(dry.code, 0);
  assert.match(dry.output, /^DRY RUN — 3 prompts rendered; nothing was executed, no AI calls, no cache written\./);
  assert.match(dry.output, /──── 1\.2 {2}1\.2-b\.md ────[\s\S]*A=\[output of 1\.1\]/);
  const one = await cli(['run', ws.dir, '1.3', '--dry'], ws.dir);
  assert.match(one.output, /DRY RUN — 1 prompt rendered/);
  assert.ok(!one.output.includes('──── 1.1'));
  await assert.rejects(cli(['run', ws.dir, '9.9', '--dry'], ws.dir), { code: 'STEP_NOT_FOUND' });
  assert.deepEqual(await calls(ws.log), []);
  const state = (await cli(['show', ws.dir]).catch(error => error));
  assert.equal(state.code, 'RUN_NOT_FOUND');
});

test('show: summary, a step output, prompt, errors and runs from other folders', async t => {
  const ws = await workspace(t, steps);
  await assert.rejects(cli(['show', ws.dir], ws.dir), { code: 'RUN_NOT_FOUND', message: /Nothing has run yet.*awe run --dry/s });
  await cli(['run', ws.dir, '1.2'], ws.dir);
  assert.equal((await cli(['show', ws.dir, '1.1'])).output, 'a#1', 'a step reused by the latest run is found in the earlier run');
  assert.equal((await cli(['show', ws.dir, '1.2'])).output, 'b#1');
  assert.match((await cli(['show', ws.dir, '1.2', '--prompt'])).output, /^A=a#1\nOUTPUT::b#\{n\}$/);
  assert.equal((await cli(['show', ws.dir, '1.2', '--err'])).output, '');
  assert.match((await cli(['show', ws.dir])).output, /^Run {5}\S+\nStatus {2}COMPLETED\nCache {3}on — upstream reused, 1\.2 always runs/);
  assert.equal(JSON.parse((await cli(['show', ws.dir, '1.2', '--json'])).output).step, '1.2');
  await assert.rejects(cli(['show', ws.dir, '1.3']), { code: 'STEP_NOT_FOUND', message: /no result yet.*Next: awe run 1\.3/s });
  await assert.rejects(cli(['show', ws.dir, '--run', 'nope']), { code: 'RUN_NOT_FOUND', message: /No run "nope"/ });
  await assert.rejects(cli(['show', ws.dir, '--prompt']), { code: 'CLI_USAGE', message: /needs a step/ });
  await assert.rejects(cli(['show', ws.dir, '1.2', '--prompt', '--err']), { code: 'CLI_USAGE' });

  const outside = await mkdtemp(path.join(os.tmpdir(), 'awe-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await assert.rejects(cli(['show'], outside), { code: 'WORKFLOW_NOT_FOUND', message: /Not inside a workflow.*awe init <dir>/s });
  await assert.rejects(cli(['run', '1.1'], outside), { code: 'WORKFLOW_NOT_FOUND' });
});

test('check lists the plan and reports whether each executor exists', async t => {
  const ws = await workspace(t, steps);
  const ok = await cli(['check', ws.dir], ws.dir);
  assert.equal(ok.code, 0);
  assert.match(ok.output, /^VALID .* \(3 prompt steps\)/);
  assert.match(ok.output, /prompt +1\.2 +1\.2-b\.md/);
  assert.match(ok.output, /^Executor {2}run: \S+ … …   \(found: \S+\)$/m, 'the executable path appears once');
  assert.match(ok.output, /Next {2}awe run --dry {3}· {3}awe run 1\.1/);

  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: 'awe-no-such-command-xyz -p {prompt}', executors: { other: 'ghost-cmd' }, steps: { '1.3': { executor: 'other' } } }));
  const bad = await cli(['check', ws.dir], ws.dir);
  assert.equal(bad.code, 0, 'a valid workflow passes; the executor problem is reported');
  assert.match(bad.output, /NOT READY — "awe-no-such-command-xyz" was not found on PATH/);
  assert.match(bad.output, /other: ghost-cmd {3}NOT READY/);
  assert.match(bad.output, /You can still preview prompts with: awe run --dry/);
  const json = JSON.parse((await cli(['check', ws.dir, '--json'], ws.dir)).output);
  assert.deepEqual(json.executors.map(item => [item.name, item.found]), [['run', null], ['other', null]]);
  assert.equal(json.ready, false);
  assert.equal(JSON.parse((await cli(['check', ws.dir, '--json'], ws.dir)).output).valid, true);
});

test('removed commands say what replaced them; help is available everywhere', async () => {
  for (const [old, replacement] of [['simulate', 'awe run --dry'], ['dev', 'awe run <step>'], ['validate', 'awe check'], ['plan', 'awe check'], ['status', 'awe show'], ['inspect', 'awe show <step>'], ['explain', 'awe show <step> --prompt']]) {
    await assert.rejects(cli([old, '.']), { code: 'CLI_USAGE', message: new RegExp(`awe ${old} was replaced by: ${replacement.replace(/[<>]/g, '.')}`) });
  }
  await assert.rejects(cli(['frobnicate']), { code: 'CLI_USAGE', message: /Unknown command "frobnicate"\. Commands: init, run, show, check/ });
  assert.match((await cli([])).output, /^awe — filesystem-first AI workflow engine/);
  assert.match((await cli(['run', '--help'])).output, /^Usage: awe run \[dir\] \[step\] \[flags\]/);
  assert.match((await cli(['show', '-h'])).output, /^Usage: awe show/);
  assert.match((await cli(['help', 'init'])).output, /^Usage: awe init <dir>/);
  for (const text of [(await cli(['--help'])).output]) {
    for (const flag of ['--var', '--cache', '--no-cache', '--dry', '--executor', '--timeout', '--retry', '--json']) assert.ok(text.includes(flag), `help documents ${flag}`);
  }
});

test('version reports the package version without loading a workflow', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'awe-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const flag of ['--version', '-v']) {
    assert.deepEqual(await cli([flag], dir), { output: `awe ${version}`, code: 0, warnings: [] });
  }
  await assert.rejects(cli(['--version', 'extra'], dir), { code: 'CLI_USAGE' });
});

test('check identifies a step filename with leading whitespace', async t => {
  const ws = await workspace(t, { 'stage-1/ 1.1-research.md': 'x' });
  await assert.rejects(cli(['check', ws.dir], ws.dir), {
    code: 'INVALID_STEP',
    message: /"stage-1\/ 1\.1-research\.md".*Rename it to "stage-1\/1\.1-research\.md"/,
  });
});

test('check reports trailing whitespace in a step filename', {
  skip: process.platform === 'win32' && 'Windows normalizes trailing spaces when creating files',
}, async t => {
  const ws = await workspace(t, { '1.1-research.md ': 'x' });
  await assert.rejects(cli(['check', ws.dir], ws.dir), {
    code: 'EMPTY_WORKFLOW',
    message: /"1\.1-research\.md ".*Rename it to "1\.1-research\.md"/,
  });
  await put(ws.dir, '1.2-valid.md', 'x');
  const result = await cli(['check', ws.dir], ws.dir);
  assert.equal(result.code, 0);
  assert.match(result.warnings.join('\n'), /"1\.1-research\.md ".*Rename it to "1\.1-research\.md"/);
});

test('show follows a reused step to the run that produced it, and resolves UNTIL occurrences', async t => {
  const ws = await workspace(t, steps);
  await cli(['run', ws.dir, '1.1'], ws.dir);
  await cli(['run', ws.dir, '1.2'], ws.dir); // 1.1 is only referenced here
  assert.match((await cli(['show', ws.dir, '1.1', '--prompt'])).output, /^OUTPUT::a#\{n\}$/, 'the prompt of a cached step is found in the run that executed it');
  const json = JSON.parse((await cli(['show', ws.dir, '1.1', '--json'])).output);
  assert.equal(json.executor, 'run');
  assert.ok(json.prompt && json.reused);

  const loop = await workspace(t, {
    '1.1-loop/FLOW.json': JSON.stringify({ type: 'until', test: '{{ steps["1.1.2"].output }}', equals: 'PASS', maxIterations: 3 }),
    '1.1-loop/1.1.1-draft.md': 'OUTPUT::draft#{n}',
    '1.1-loop/1.1.2-gate.md': 'PASS_IF_NUM_GTE::3::{{ steps["1.1.1"].output }}',
  });
  assert.equal((await run(loop)).status, 'COMPLETED');
  for (const n of [1, 2, 3]) assert.equal((await cli(['show', loop.dir, `1.1.1@${n}`])).output, `draft#${n}`);
  assert.equal((await cli(['show', loop.dir, '1.1.1'])).output, 'draft#3', 'without @ it is the latest occurrence');
  assert.match((await cli(['show', loop.dir, '1.1.1@2', '--prompt'])).output, /^OUTPUT::draft#\{n\}$/);
  await assert.rejects(cli(['show', loop.dir, '1.1.1@9']), { code: 'STEP_NOT_FOUND', message: /No recorded occurrence 1\.1\.1@9\. Occurrences seen: 1\.1\.1@1, 1\.1\.1@2, 1\.1\.1@3/ });
});

test('a failing step with a prompt over 32 KB reports EXECUTOR_FAILED instead of crashing', async t => {
  const big = 'word '.repeat(9000);
  const ws = await workspace(t, { '1.1-big.md': `${big}\nFAIL_IF_EXISTS::block.flag\nOUTPUT::ok`, 'block.flag': 'x' });
  // Pass the prompt as an argument (the inline path), to a command that fails.
  await put(ws.dir, 'fail.cjs', "process.stderr.write('quota exceeded\\n'); process.exit(3);");
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: `${JSON.stringify(process.execPath)} fail.cjs {prompt}` }));
  const result = await cli(['run', ws.dir, '--json'], ws.dir);
  assert.equal(result.code, 1);
  const state = JSON.parse(result.output);
  assert.equal(state.error.code, 'EXECUTOR_FAILED');
  assert.match(state.error.message, /quota exceeded/);
  assert.ok(!state.error.message.includes('word word'), 'the prompt is still redacted from the message');
  // A plain non-zero exit is a known failure: the next run needs no --retry.
  await rm(path.join(ws.dir, 'block.flag'));
  const again = JSON.parse((await cli(['run', ws.dir, '--json'], ws.dir)).output);
  assert.equal(again.error.code, 'EXECUTOR_FAILED');
});

test('stderr lines that the failure message does not already quote are printed under the step', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'OUTPUT::a' });
  await put(ws.dir, 'noisy.cjs', "for (let i = 1; i <= 3; i++) console.error('line ' + i); process.exit(3);");
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: `${JSON.stringify(process.execPath)} noisy.cjs` }));
  const out = (await cli(['run', ws.dir], ws.dir)).output;
  assert.match(out, /^ {2}1\.1 +FAILED +Command exited 3: line 1$/m);
  assert.match(out, /^ {10}line 2\n {10}line 3$/m);
  assert.equal(out.match(/line 1/g).length, 1);
});

test('an old "type": "loop" with "until" still runs, with a warning; "until" in the new shape says to use "test"', async t => {
  const old = await workspace(t, {
    '1.1-loop/FLOW.json': JSON.stringify({ type: 'loop', until: '{{ steps["1.1.2"].output }}', equals: 'PASS', maxIterations: 3 }),
    '1.1-loop/1.1.1-draft.md': 'OUTPUT::draft#{n}',
    '1.1-loop/1.1.2-gate.md': 'PASS_IF_NUM_GTE::2::{{ steps["1.1.1"].output }}',
  });
  const checked = await cli(['check', old.dir], old.dir);
  assert.equal(checked.warnings.length, 1);
  assert.match(checked.warnings[0], /1\.1-loop\/FLOW\.json uses the old "type": "loop" with "until"\..*"type": "until".*"test"/);
  assert.equal((await run(old)).status, 'COMPLETED');

  const mixed = await workspace(t, {
    '1.1-loop/FLOW.json': JSON.stringify({ type: 'until', until: '{{ steps["1.1.1"].output }}', equals: 'PASS', maxIterations: 3 }),
    '1.1-loop/1.1.1-draft.md': 'OUTPUT::PASS',
  });
  await assert.rejects(cli(['check', mixed.dir], mixed.dir), { code: 'INVALID_FLOW', message: /UNTIL group at 1\.1-loop: the value to check is called "test"/ });
});

test('the summary uses one vocabulary: steps in the plan, step runs when a loop repeats', async t => {
  const loop = await workspace(t, {
    '1.1-loop/FLOW.json': JSON.stringify({ type: 'until', test: '{{ steps["1.1.2"].output }}', equals: 'PASS', maxIterations: 3 }),
    '1.1-loop/1.1.1-draft.md': 'OUTPUT::draft#{n}',
    '1.1-loop/1.1.2-gate.md': 'PASS_IF_NUM_GTE::2::{{ steps["1.1.1"].output }}',
    '1.2-after.md': 'OUTPUT::done',
  });
  const out = (await cli(['run', loop.dir], loop.dir)).output;
  assert.match(out, /\(3 steps in plan\)/);
  assert.match(out, /^Reused 0 step runs · Ran 5 step runs {3}\(a step inside an until group counts once per iteration\)$/m);
  const plain = await workspace(t, steps);
  assert.match((await cli(['run', plain.dir], plain.dir)).output, /^Reused 0 steps · Ran 3 steps$/m, 'no loop, no parenthetical');
});

test('check and the run header show the script a command runs when it lives in the workflow', async t => {
  const ws = await workspace(t, steps);
  await put(ws.dir, 'agent.cjs', 'process.stdin.pipe(process.stdout);');
  await put(ws.dir, 'other-agent.cjs', 'process.stdin.pipe(process.stdout);');
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: `${JSON.stringify(process.execPath)} agent.cjs --api-key=sk-secret-123 {prompt}` }));
  const checked = (await cli(['check', ws.dir], ws.dir)).output;
  assert.match(checked, /^Executor {2}run: \S+ agent\.cjs … {prompt} {3}\(found: /m);
  assert.ok(!checked.includes('sk-secret-123'));
  assert.match((await cli(['run', ws.dir, '1.1'], ws.dir)).output, /Executor {2}\S+ agent\.cjs … \{prompt\}/);
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: `${JSON.stringify(process.execPath)} other-agent.cjs {prompt}` }));
  assert.match((await cli(['check', ws.dir], ws.dir)).output, /run: \S+ other-agent\.cjs \{prompt\}/, 'two agents no longer look the same');
  // A path outside the workflow, or one that does not exist, stays hidden.
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: `${JSON.stringify(process.execPath)} ../outside.cjs missing.cjs {prompt}` }));
  assert.match((await cli(['check', ws.dir], ws.dir)).output, /run: \S+ … … \{prompt\}/);
});

test('a reused step keeps its executor and prompt in the run state and in show --json', async t => {
  const ws = await workspace(t, steps);
  await cli(['run', ws.dir, '1.1'], ws.dir);
  const state = JSON.parse((await cli(['run', ws.dir, '1.2', '--json'], ws.dir)).output);
  assert.equal(state.steps['1.1'].reused.attempt, 1);
  assert.equal(state.steps['1.1'].executor, 'run');
  assert.match(await readFile(state.steps['1.1'].prompt, 'utf8'), /^OUTPUT::a#\{n\}$/);
  const shown = JSON.parse((await cli(['show', ws.dir, '1.1', '--json'], ws.dir)).output);
  assert.equal(shown.attempts, 1);
  assert.equal(shown.executor, 'run');
});

test('a folder a step creates as scratch space does not break later commands', async t => {
  const ws = await workspace(t, steps);
  for (const [name, text] of [['out/report.pdf', 'x'], ['state/revision.md', '# notes'], ['notes/todo.md', 'x'], ['data/deep/er/file.txt', 'x']]) await put(ws.dir, name, text);
  assert.match((await cli(['check', ws.dir], ws.dir)).output, /VALID .*\(3 prompt steps\)/);
  assert.equal((await cli(['run', ws.dir, '1.1'], ws.dir)).code, 0);
  // A folder that holds numbered prompts or a FLOW.json is workflow content, and keeps failing loudly.
  await put(ws.dir, 'drafts/1.9-x.md', 'x');
  await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'INVALID_STEP', message: /drafts\. It contains workflow files, so rename it \(for example stage-1-drafts\)/ });
  await rm(path.join(ws.dir, 'drafts'), { recursive: true });
  await put(ws.dir, 'extra/FLOW.json', '{"type":"parallel"}');
  await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'INVALID_STEP' });
});

const withCommon = (ws, extra = {}) => put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: agentCommand(ws.log), ...extra }));

test('a step that reruns although the cache is on says why; common only matters to the steps that write it', async t => {
  const ws = await workspace(t, {
    '1.1-a.md': 'OUTPUT::a#{n}',
    '1.2-b.md': '{{ common }}\nA={{ steps["1.1"].output }}\nOUTPUT::b#{n}',
    '1.3-c.md': 'OUTPUT::c#{n}',
  });
  await withCommon(ws, { common: 'Be concise.' });
  const reasons = out => Object.fromEntries([...out.matchAll(/^ {2}(\d\.\d) +ran +\S+(?: +\((.+?)\))? +->/gm)].map(match => [match[1], match[2] ?? null]));
  assert.deepEqual(reasons((await cli(['run', ws.dir, '1.2'], ws.dir)).output), { '1.1': 'not cached yet', '1.2': null }, 'a named step needs no reason');
  assert.deepEqual(reasons((await cli(['run', ws.dir, '1.3'], ws.dir)).output), { '1.3': null });

  // 1.1 does not write {{ common }}, so editing it leaves 1.1 cached; 1.2 does, so 1.2 reruns.
  await withCommon(ws, { common: 'Be VERY concise.' });
  const afterCommon = (await cli(['run', ws.dir, '1.3'], ws.dir)).output;
  assert.match(afterCommon, /^ {2}1\.1 +cached/m);
  assert.deepEqual(reasons(afterCommon), { '1.2': 'the common text changed', '1.3': null });

  await put(ws.dir, '1.1-a.md', 'OUTPUT::a edited#{n}');
  assert.deepEqual(reasons((await cli(['run', ws.dir, '1.3'], ws.dir)).output), { '1.1': 'its prompt file changed', '1.2': 'an earlier step ran again', '1.3': null });

  await withCommon(ws, { common: 'Be VERY concise.', run: agentCommand(ws.log, ['--x']) });
  assert.match((await cli(['run', ws.dir, '1.2'], ws.dir)).output, /^ {2}1\.1 +ran +\S+ +\(its command changed\)/m);
  assert.deepEqual(reasons((await cli(['run', ws.dir, '--no-cache'], ws.dir)).output), { '1.1': null, '1.2': null, '1.3': null }, 'no reason when you asked for a rerun');
});

test('{{ common }} puts the shared text where a prompt wants it, and nowhere else', async t => {
  const ws = await workspace(t, {
    '1.1-a.md': 'OUTPUT::a#{n}',
    '1.2-b.md': 'Rules:\n{{ common }}\nA={{ steps["1.1"].output }}\nOUTPUT::b#{n}',
    '1.3-c.md': '{{common}}',
  });
  const dryOf = async step => JSON.parse((await cli(['run', ws.dir, step, '--dry', '--json'], ws.dir)).output).steps[0].prompt;
  // lines, with an input variable
  await withCommon(ws, { input: { topic: 'tea' }, common: ['You write about {{ input.topic }}.', 'Be brief.'] });
  assert.equal(await dryOf('1.2'), 'Rules:\nYou write about tea.\nBe brief.\nA=[output of 1.1]\nOUTPUT::b#{n}');
  assert.equal(await dryOf('1.1'), 'OUTPUT::a#{n}', 'a prompt that does not write {{ common }} gets nothing: no header, no preamble');
  assert.equal(await dryOf('1.3'), 'You write about tea.\nBe brief.', '{{common}} without spaces is the same placeholder');
  // trailing whitespace of the text is trimmed
  await withCommon(ws, { common: 'Rules.\n\n' });
  assert.equal(await dryOf('1.3'), 'Rules.');
  // check says which steps use it
  await withCommon(ws, { common: 'x'.repeat(50) });
  const out = (await cli(['check', ws.dir], ws.dir)).output;
  assert.match(out, /^Common {4}50 characters, written into 2 of 3 steps by \{\{ common \}\} \(1\.2, 1\.3\)$/m);
  assert.deepEqual(JSON.parse((await cli(['check', ws.dir, '--json'], ws.dir)).output).common, { characters: 50, usedBySteps: ['1.2', '1.3'] });
  await withCommon(ws, { common: 'x'.repeat(4500) });
  assert.match((await cli(['check', ws.dir], ws.dir)).output, /4500 characters.*That is large: each of those steps pays for it, and any edit reruns them/);
  // an empty or absent common is fine when no prompt uses it ...
  await withCommon(ws, { common: '' });
  assert.equal(await dryOf('1.3'), '');
  // ... defined but used nowhere is reported ...
  const lone = await workspace(t, steps);
  await withCommon(lone, { common: 'Be brief.' });
  assert.deepEqual((await cli(['check', lone.dir], lone.dir)).warnings, ['awe.json has "common", but no prompt writes {{ common }}, so it is not sent to any step. Put {{ common }} in the prompts that need it.']);
  // ... and used but never defined is an error that says what to add.
  await withCommon(ws, {});
  await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'MISSING_REFERENCE', message: /\{\{ common \}\} is used, but awe\.json has no "common"\. Add one, e\.g\. "common": "only reply in zh-tw"/ });
  // not step outputs, and not itself
  await withCommon(ws, { common: 'See {{ steps["1.1"].output }}' });
  await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'MISSING_REFERENCE', message: /^"common" in awe\.json: Step 1\.1 is not guaranteed.*can only use \{\{ input\.\* \}\}.*step's own prompt/s });
  await withCommon(ws, { common: 'loop {{ common }}' });
  await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'MISSING_REFERENCE', message: /cannot include itself/ });
  // the spelling is fixed
  await withCommon(ws, { common: 'x' });
  await put(ws.dir, '1.3-c.md', '{{ COMMON }}');
  await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'INVALID_TEMPLATE' });
  // invalid types
  await put(ws.dir, '1.3-c.md', '{{ common }}');
  for (const common of [5, ['ok', 3], { a: 1 }]) {
    await withCommon(ws, { common });
    await assert.rejects(cli(['check', ws.dir], ws.dir), { code: 'INVALID_CONFIG', message: /"common" must be a string, or an array of lines/ });
  }
});

test('the command knows which step it runs: AWE_STEP, AWE_ADDRESS and AWE_RUN_ID', async t => {
  const ws = await workspace(t, { '1.1-a.md': 'x' });
  await put(ws.dir, 'env.cjs', "process.stdout.write([process.env.AWE_STEP, process.env.AWE_ADDRESS, /^[\\w-]+$/.test(process.env.AWE_RUN_ID ?? '')].join(' '));");
  await put(ws.dir, 'awe.json', JSON.stringify({ version: 2, run: `${JSON.stringify(process.execPath)} env.cjs` }));
  assert.equal((await cli(['run', ws.dir, '1.1'], ws.dir)).code, 0);
  assert.equal((await cli(['show', ws.dir, '1.1'], ws.dir)).output, '1.1 1.1 true');
});

test('awe.json marks the workflow root; a leftover ENTRY.md is reported, never used or ignored silently', async t => {
  const bare = await mkdtemp(path.join(os.tmpdir(), 'awe-bare-'));
  t.after(() => rm(bare, { recursive: true, force: true }));
  await put(bare, '1.1-a.md', 'x');
  await assert.rejects(cli(['check', bare]), { code: 'WORKFLOW_NOT_FOUND', message: /Not inside a workflow \(no awe\.json in .*awe init <dir>.*\{"version": 2\}/s });
  await put(bare, 'awe.json', '{"version": 2}');
  assert.match((await cli(['check', bare])).output, new RegExp(`^VALID ${path.basename(bare)} \\(1 prompt steps\\)`), 'the workflow is named, not "."');

  // A v0.1 workflow: ENTRY.md and no awe.json. Through the CLI (not just loadEntry), from the folder, by path and from below it.
  const v01 = await mkdtemp(path.join(os.tmpdir(), 'awe-v01-'));
  t.after(() => rm(v01, { recursive: true, force: true }));
  await put(v01, 'ENTRY.md', 'You are a "careful" writer.\nBe brief.\n');
  await put(v01, '1.1-a.md', 'x');
  await put(v01, 'sub/placeholder.txt', 'x');
  const migration = {
    code: 'WORKFLOW_NOT_FOUND',
    message: /has an ENTRY\.md but no awe\.json\. awe no longer uses ENTRY\.md\.\nCreate awe\.json with its text as "common", then delete ENTRY\.md:\n\{\n {2}"version": 2,\n {2}"common": \[\n {4}"You are a \\"careful\\" writer\.",\n {4}"Be brief\."\n {2}\]\n\}/,
  };
  await assert.rejects(cli(['check'], v01), migration);
  await assert.rejects(cli(['check', v01]), migration);
  await assert.rejects(cli(['run', '--dry'], path.join(v01, 'sub')), migration);
  await assert.rejects(cli(['show'], v01), migration);

  // With awe.json present, a leftover ENTRY.md is warned about (with the JSON to paste); its text is not sent.
  const ws = await workspace(t, steps);
  await put(ws.dir, 'ENTRY.md', 'Old rules.\nSecond line.');
  const checked = await cli(['check', ws.dir], ws.dir);
  assert.equal(checked.warnings.length, 1);
  assert.match(checked.warnings[0], /^ENTRY\.md is no longer used, so its text is not sent to any step\. Add it to awe\.json as shown, then delete the file:\n {2}"common": \[\n {4}"Old rules\.",\n {4}"Second line\."\n {2}\]$/);
  assert.match(checked.output, /VALID .*\(3 prompt steps\)/, 'the leftover file is not mistaken for a prompt');
  assert.ok(!(await cli(['run', ws.dir, '1.1', '--dry'], ws.dir)).output.includes('Old rules.'));
  // The same signal is in the JSON document, where CI reads it.
  for (const args of [['check', '--json'], ['run', '--dry', '--json']]) {
    const json = JSON.parse((await cli([args[0], ws.dir, ...args.slice(1)], ws.dir)).output);
    assert.equal(json.warnings.length, 1, args.join(' '));
    assert.match(json.warnings[0], /^ENTRY\.md is no longer used/);
  }
  assert.equal(JSON.parse((await cli(['run', ws.dir, '1.1', '--json'], ws.dir)).output).warnings.length, 1);
  // awe.json that already has "common": just delete the file.
  await put(ws.dir, '1.1-a.md', '{{ common }}\nOUTPUT::a#{n}');
  await withCommon(ws, { common: 'New rules.' });
  assert.deepEqual((await cli(['check', ws.dir], ws.dir)).warnings, ['ENTRY.md is no longer used and is ignored: awe.json already has "common". Delete the file.']);
  // No warning, no "warnings" key.
  await rm(path.join(ws.dir, 'ENTRY.md'));
  assert.equal(JSON.parse((await cli(['check', ws.dir, '--json'], ws.dir)).output).warnings, undefined);
});

test('a nested awe.json is reported and ignored; no step is dropped silently', async t => {
  const ws = await workspace(t, {
    '1.1.md': 'one', '1.2.md': 'two',
    'stage-2/awe.json': '{"version": 2, "common": "NESTED RULES"}', 'stage-2/2.1.md': '{{ common }}\ntwo-one', 'stage-2/2.2.md': 'two-two',
  });
  await withCommon(ws, { common: 'ROOT RULES' });
  const checked = await cli(['check', ws.dir], ws.dir);
  assert.match(checked.output, /VALID .*\(4 prompt steps\)/);
  assert.equal(checked.warnings.length, 1);
  assert.match(checked.warnings[0], /^stage-2[\\/]awe\.json is ignored: only the awe\.json at the workflow root is used/);
  const dry = await cli(['run', ws.dir, '2.1', '--dry'], ws.dir);
  assert.match(dry.output, /──── 2\.1 {2}stage-2[\\/]2\.1\.md ────\nROOT RULES\ntwo-one\n/);
  assert.ok(!dry.output.includes('NESTED RULES'));
  const order = JSON.parse((await cli(['run', ws.dir, '--dry', '--json'], ws.dir)).output).steps.map(step => step.id);
  assert.deepEqual(order, ['1.1', '1.2', '2.1', '2.2']);

  // A folder called just "2" holding prompts must be rejected, never skipped.
  const bare = await workspace(t, { '1.1.md': 'one', '2/2.1.md': 'two-one' });
  await assert.rejects(cli(['check', bare.dir], bare.dir), { code: 'INVALID_STEP', message: /Directory needs a numeric prefix or stage-N name: 2\. .*for example stage-2\)/ });
});

test('a result written by an older awe is rerun with an honest reason', async t => {
  const ws = await workspace(t, steps);
  await cli(['run', ws.dir, '1.1'], ws.dir);
  // Simulate a record from an older awe: an old-style fingerprint and no per-part digests.
  const cacheDir = path.join(ws.dir, '.awe', 'cache');
  const [session] = (await readdir(cacheDir)).filter(name => name.startsWith('cache-'));
  const file = path.join(cacheDir, session, 'session.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  for (const record of Object.values(data.records)) if (record.latest) { delete record.latest.parts; record.latest.fingerprint = 'written-by-an-older-awe'; }
  await writeFile(file, JSON.stringify(data));
  assert.match((await cli(['run', ws.dir, '1.2'], ws.dir)).output, /^ {2}1\.1 +ran +\S+ +\(written by an older awe\)/m);
});
