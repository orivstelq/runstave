#!/usr/bin/env node
import {resolve} from 'node:path';
import {Audit} from '../lib/audit.js';
import {boundedFile, integer, loadPlugin, RunError} from '../lib/contract.js';
import {execute} from '../lib/execute.js';

const USAGE = `Runstave

  runstave run --manifest FILE [--input FILE] [--budget-ms N] [--workspace DIR]
  runstave inspect --id UUID [--workspace DIR]
  runstave list [--status STATUS] [--workspace DIR]
  runstave result --id UUID [--workspace DIR]

Run prints an audit receipt as JSON. Result writes only published bytes.
Default workspace: .runstave in the current directory.
`;
const fields = {
  run: ['manifest', 'input', 'budget-ms', 'workspace'],
  inspect: ['id', 'workspace'],
  list: ['workspace', 'status'],
  result: ['id', 'workspace'],
};

function parse(args) {
  const [command, ...rest] = args;
  if (!command || command === '--help') return {command: 'help'};
  if (!Object.hasOwn(fields, command)) throw new RunError('usage', 'Unknown command. Use --help.');
  const input = Object.create(null);
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const key = flag.slice(2);
    const value = rest[i + 1];
    if (!flag.startsWith('--') || !fields[command].includes(key) || Object.hasOwn(input, key) || !value || value.startsWith('--')) {
      throw new RunError('usage', 'Use the supported flags with one value each. See --help.');
    }
    input[key] = value;
  }
  if (command === 'run' && !input.manifest) throw new RunError('usage', 'Supply --manifest.');
  if ((command === 'inspect' || command === 'result') && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(input.id ?? '')) {
    throw new RunError('usage', 'Supply a run UUID with --id.');
  }
  if (input.status !== undefined && !/^[a-z][a-z0-9_]{0,63}$/.test(input.status)) {
    throw new RunError('usage', 'Use a lowercase receipt status such as budget_exceeded.');
  }
  return {command, input};
}

async function main() {
  const {command, input} = parse(process.argv.slice(2));
  if (command === 'help') {
    process.stdout.write(USAGE);
    return;
  }
  const work = resolve(input.workspace ?? '.runstave');
  if (command !== 'run') {
    const audit = new Audit(work);
    try {
      if (command === 'result') process.stdout.write(audit.output(input.id));
      else console.log(JSON.stringify(command === 'inspect' ? audit.inspect(input.id) : audit.list(input.status), null, 2));
    } finally {
      audit.close();
    }
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const plugin = loadPlugin(resolve(input.manifest));
    const budgetMs = input['budget-ms'] === undefined ? plugin.manifest.limits.budgetMs :
      integer(/^\d+$/.test(input['budget-ms']) ? Number(input['budget-ms']) : NaN, 25, plugin.manifest.limits.budgetMs, 'Budget');
    if (input.input === undefined && plugin.manifest.input.maxBytes > 0) {
      throw new RunError('usage', 'This plugin accepts input. Supply --input, using an empty file when appropriate.');
    }
    const bytes = input.input === undefined ? Buffer.alloc(0) : boundedFile(resolve(input.input), plugin.manifest.input.maxBytes);
    const job = {...plugin, input: bytes, budgetMs, signal: controller.signal};
    const audit = new Audit(work);
    try {
      const id = audit.begin(job);
      const result = await execute(job);
      const receipt = audit.finish(id, result, controller.signal);
      console.log(JSON.stringify(receipt, null, 2));
      if (receipt.status === 'cancelled') process.exitCode = 130;
      else if (receipt.status !== 'success') process.exitCode = 1;
    } finally {
      audit.close();
    }
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

try {
  await main();
} catch (error) {
  console.error(`runstave: ${error.message}`);
  process.exitCode = 1;
}
