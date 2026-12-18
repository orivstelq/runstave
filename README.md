# Runstave

Runstave runs bounded WebAssembly data transformations from the command line. A manifest declares each plugin’s byte contracts, capabilities, memory size, and execution budget. A successful run publishes its complete output and audit receipt together. Failed runs retain a receipt with their outcome.

## Run the examples

Use Node.js 24 or newer on macOS or Linux. Runstave has no runtime package dependencies.

```sh
git clone https://github.com/orivstelq/runstave.git
cd runstave
npm run examples
node bin/runstave.js run --manifest examples/uppercase.json --input examples/sample.txt
```

The example changes ASCII lowercase letters and preserves other UTF-8 bytes. Copy the ID from its successful receipt, then retrieve the result.

```sh
node bin/runstave.js result --id YOUR_RUN_ID
node bin/runstave.js inspect --id YOUR_RUN_ID
node bin/runstave.js list
```

The constant example produces JSON without input access. The failure example writes five bytes to the staging buffer and then runs until its deadline.

```sh
node bin/runstave.js run --manifest examples/constant.json
node bin/runstave.js run --manifest examples/partial-loop.json
```

The second command exits with status 1 and logs `budget_exceeded`, `stagedBytes: 5`, and `outputBytes: null`. Running `result` with its ID fails and emits zero bytes on stdout. The test suite verifies that the SQLite output column stays empty after reopening the workspace.

Find failed runs by their exact receipt status, even if newer successes have pushed them out of the default list.

```sh
node bin/runstave.js list --status budget_exceeded
```

The filter runs before the 100-row limit. Results are newest first. An unmatched status returns an empty array. Use `--status running` to find runs with no final receipt.

Use Ctrl-C or send SIGTERM to cancel a running plugin. Use `--budget-ms` to reduce the manifest’s budget and `--workspace` to use a different private directory. The default is `.runstave` under the current directory.

Read the [plugin author and operating guide](docs/plugins.md) for the ABI, runtime bounds, and recovery behavior.

## Test and package

```sh
npm test
npm pack
```

The tarball contains the CLI, author guide, reproducible example sources, and ready-to-run example modules. Run `node package/bin/runstave.js --help` after extracting it. The test suite covers accepted transforms, cancellation, capability enforcement, invalid ranges, contracts, workspace protection, and failed publication after partial output.

## License

[MIT](LICENSE)
