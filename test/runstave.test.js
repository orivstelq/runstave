import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Worker} from 'node:worker_threads';
import test from 'node:test';
import {Audit, sha256} from '../lib/audit.js';
import {loadPlugin, parseManifest} from '../lib/contract.js';
import {execute} from '../lib/execute.js';
import {assertProfile} from '../lib/profile.js';
import {constant, moduleBytes, outputWrite, partialLoop, uppercase} from '../examples/build.js';

function temp(t) {
  const directory = mkdtempSync(join(tmpdir(), 'runstave-tests-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

const example = (name) => loadPlugin(new URL(`../examples/${name}.json`, import.meta.url).pathname);
const task = (name, overrides = {}) => ({...example(name), input: Buffer.alloc(0), budgetMs: 1200, ...overrides});
const baseManifest = example('constant').manifest;
const run = (...args) => spawnSync(process.execPath, ['bin/runstave.js', ...args], {timeout: 6000});

test('checked example binaries are reproducible and have valid declared profiles', () => {
  for (const [name, bytes] of [['uppercase', uppercase], ['partial-loop', partialLoop], ['constant', constant]]) {
    const plugin = example(name);
    assert.deepEqual(plugin.module, bytes);
    assert.doesNotThrow(() => assertProfile(bytes, plugin.manifest));
    assert.ok(WebAssembly.validate(bytes));
  }
});

test('the data transformation and output-only example satisfy their contracts', async () => {
  const input = readFileSync('examples/sample.txt');
  const text = await execute(task('uppercase', {input}));
  assert.equal(text.code, 'success');
  assert.equal(Buffer.from(text.output).toString(), 'NORTH GATE: CAFé\n');
  assert.equal(text.hostCalls, 3);
  const json = await execute(task('constant'));
  assert.equal(json.code, 'success');
  assert.deepEqual(JSON.parse(Buffer.from(json.output)), {ready: true});
  assert.equal(json.hostCalls, 1);
});

test('the deadline after partial output leaves a durable failure receipt and no result', (t) => {
  const workspace = temp(t);
  const invocation = run('run', '--workspace', workspace, '--manifest', 'examples/partial-loop.json', '--budget-ms', '900');
  assert.ifError(invocation.error);
  assert.equal(invocation.status, 1, invocation.stderr.toString());
  const receipt = JSON.parse(invocation.stdout);
  assert.equal(receipt.status, 'budget_exceeded');
  assert.equal(receipt.stagedBytes, 5);
  assert.equal(receipt.hostCalls, 1);
  assert.equal(receipt.outputSha256, null);
  assert.equal(receipt.outputBytes, null);
  const result = run('result', '--workspace', workspace, '--id', receipt.id);
  assert.equal(result.status, 1);
  assert.equal(result.stdout.byteLength, 0);
  assert.match(result.stderr.toString(), /no published output/);
  const raw = new DatabaseSync(join(workspace, 'runs.sqlite'), {readOnly: true});
  const stored = raw.prepare('SELECT status, output IS NULL AS absent FROM runs WHERE id=?').get(receipt.id);
  assert.equal(stored.status, 'budget_exceeded');
  assert.equal(stored.absent, 1);
  raw.close();
});

test('preflight that uses the elapsed budget skips starting the worker', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => {
    const time = now;
    now = 25;
    return time;
  });
  const stop = t.mock.method(Worker.prototype, 'terminate');
  const result = await execute(task('constant', {budgetMs: 25}));
  assert.equal(result.code, 'budget_exceeded');
  assert.equal(result.stagedBytes, 0);
  assert.equal(result.hostCalls, 0);
  assert.equal(stop.mock.callCount(), 0);
});

test('worker shutdown rejection still closes the receipt without publishing', async (t) => {
  const workspace = temp(t);
  const stopWorker = Worker.prototype.terminate;
  const stop = t.mock.method(Worker.prototype, 'terminate', async function () {
    await stopWorker.call(this);
    throw new Error('Simulated termination rejection');
  });
  const job = task('constant');
  const audit = new Audit(workspace);
  try {
    const id = audit.begin(job);
    const result = await execute(job);
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(result.stagedBytes, 14);
    const receipt = audit.finish(id, result);
    assert.equal(receipt.status, 'worker_failure');
    assert.throws(() => audit.output(id), /no published output/);
  } finally {
    audit.close();
  }
});

test('cancelled executions and interrupted audit rows do not publish bytes', async (t) => {
  const workspace = temp(t);
  const abort = new AbortController();
  const job = task('partial-loop', {signal: abort.signal});
  let audit = new Audit(workspace);
  const id = audit.begin(job);
  assert.equal(audit.inspect(id).status, 'running');
  assert.throws(() => audit.output(id), /no published output/);
  const timer = setTimeout(() => abort.abort(), 80);
  try {
    const result = await execute(job);
    assert.equal(result.code, 'cancelled');
    assert.equal(audit.finish(id, result, job.signal).status, 'cancelled');
  } finally {
    clearTimeout(timer);
    audit.close();
  }
  audit = new Audit(workspace);
  assert.equal(audit.inspect(id).status, 'cancelled');
  assert.throws(() => audit.output(id), /no published output/);
  audit.close();
});

test('manifest and binary profile reject disallowed host and memory declarations', () => {
  assert.throws(() => parseManifest(Buffer.from(JSON.stringify({...baseManifest, module: '../bad.wasm'}))), /beside the manifest/);
  assert.throws(() => parseManifest(Buffer.from(JSON.stringify({...baseManifest, capabilities: ['network']}))), /capability/);
  const wasi = {module: 'wasi_snapshot_preview1', field: 'fd_read', arity: 3};
  const disallowed = [
    moduleBytes({imports: [wasi], instructions: [0x41, 0]}),
    moduleBytes({extra: [4, 4, 1, 0x70, 0, 1], instructions: [0x41, 0]}),
    moduleBytes({extra: [5, 4, 1, 1, 1, 1], instructions: [0x41, 0]}),
    moduleBytes({maximum: 2, instructions: [0x41, 0]}),
    moduleBytes({imports: [outputWrite], locals: 1025, instructions: [0x41, 0]}),
  ];
  for (const module of disallowed) assert.throws(() => assertProfile(module, baseManifest), {code: 'profile_rejected'});
  assert.throws(() => assertProfile(constant, {...baseManifest, capabilities: []}), {code: 'profile_rejected'});
  assert.throws(() => assertProfile(constant.subarray(0, constant.length - 1), baseManifest), {code: 'profile_rejected'});
});

test('host calls reject range and cumulative byte/call violations without a result', async () => {
  const badRange = moduleBytes({
    imports: [outputWrite], instructions: [0x41, 0x7f, 0x41, 1, 0x10, 0, 0x1a, 0x41, 0],
  });
  assert.equal((await execute(task('constant', {module: badRange}))).code, 'invalid_range');
  assert.equal((await execute(task('constant', {manifest: {...baseManifest, output: {format: 'json', maxBytes: 13}}}))).code, 'output_limit');
  const invalidJson = moduleBytes({imports: [outputWrite], data: 'x', instructions: [0x41, 0, 0x41, 1, 0x10, 0, 0x1a, 0x41, 0]});
  const rejected = await execute(task('constant', {module: invalidJson}));
  assert.equal(rejected.code, 'invalid_output');
  assert.equal(rejected.stagedBytes, 1);
  const input = readFileSync('examples/sample.txt');
  const {manifest} = example('uppercase');
  const limited = await execute(task('uppercase', {input, manifest: {...manifest, limits: {...manifest.limits, hostCalls: 2}}}));
  assert.equal(limited.code, 'host_call_limit');
  assert.equal(limited.hostCalls, 3);
});

test('a guest nonzero status discards an otherwise valid staged response', async (t) => {
  const workspace = temp(t);
  const module = moduleBytes({
    imports: [outputWrite], data: 'true',
    instructions: [0x41, 0, 0x41, 4, 0x10, 0, 0x1a, 0x41, 1],
  });
  const job = task('constant', {module});
  const audit = new Audit(workspace);
  try {
    const id = audit.begin(job);
    const outcome = await execute(job);
    const receipt = audit.finish(id, outcome);
    assert.equal(receipt.status, 'plugin_error');
    assert.equal(receipt.stagedBytes, 4);
    assert.equal(receipt.outputBytes, null);
    assert.throws(() => audit.output(id), /no published output/);
  } finally {
    audit.close();
  }
});

test('a successful receipt and exact result survive reopen while an unfinished row remains unpublishable', async (t) => {
  const workspace = temp(t);
  const job = task('constant');
  let audit = new Audit(workspace);
  const id = audit.begin(job);
  const pending = audit.begin(job);
  const staged = await execute(job);
  const committed = audit.finish(id, staged);
  assert.equal(committed.status, 'success');
  assert.equal(committed.outputSha256, sha256(staged.output));
  audit.close();
  audit = new Audit(workspace);
  assert.deepEqual(audit.inspect(id), committed);
  assert.deepEqual(audit.output(id), staged.output);
  assert.equal(audit.inspect(pending).status, 'running');
  assert.throws(() => audit.output(pending), /no published output/);
  assert.throws(() => audit.finish(id, staged), /not awaiting completion/);
  audit.close();
});

test('workspace storage refuses shared directories and linked SQLite paths', (t) => {
  const workspace = temp(t);
  chmodSync(workspace, 0o755);
  assert.throws(() => new Audit(workspace), {code: 'unsafe_workspace'});
  chmodSync(workspace, 0o700);
  symlinkSync(join(workspace, 'different-target'), join(workspace, 'runs.sqlite'));
  assert.throws(() => new Audit(workspace), {code: 'unsafe_workspace'});
});

test('list filters by status before limiting history to 100 rows', async (t) => {
  const workspace = temp(t);
  const job = task('constant');
  const audit = new Audit(workspace);
  const id = audit.begin(job);
  try {
    audit.finish(id, await execute(job));
    for (let i = 0; i < 101; i++) audit.begin(job);
    assert.equal(audit.list().length, 100);
    assert.equal(audit.list().some(row => row.id === id), false);
    assert.deepEqual(audit.list('no_such_status'), []);
  } finally {
    audit.close();
  }
  const list = run('list', '--workspace', workspace, '--status', 'success');
  assert.equal(list.status, 0);
  assert.deepEqual(JSON.parse(list.stdout).map(row => row.id), [id]);
  assert.equal(run('list', '--workspace', workspace, '--status', 'bad status').status, 1);
});
