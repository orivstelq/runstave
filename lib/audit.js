import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {RunError} from './contract.js';

export const MAX_RUNS = 2_000;
export const MAX_OUTPUT_STORAGE = 64 * 1024 * 1024;
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SUMMARY = `id, started_at AS startedAt, finished_at AS finishedAt, status, detail, plugin,
  module_hash AS moduleSha256, input_hash AS inputSha256, input_bytes AS inputBytes,
  budget_ms AS budgetMs, elapsed_ms AS elapsedMs, staged_bytes AS stagedBytes, host_calls AS hostCalls,
  output_bytes AS outputBytes, output_hash AS outputSha256`;

function privatePath(workspace) {
  const real = resolve(workspace);
  mkdirSync(real, {recursive: true, mode: 0o700});
  const directory = lstatSync(real);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw new RunError('unsafe_workspace', 'Use a directory you own with private mode 0700.');
  }
  const path = resolve(real, 'runs.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = lstatSync(path + suffix, {throwIfNoEntry: false});
    if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid())) {
      throw new RunError('unsafe_workspace', 'The ledger and sidecars must be ordinary files owned by this user.');
    }
  }
  return path;
}

export class Audit {
  constructor(workspace) {
    this.db = new DatabaseSync(privatePath(workspace));
    try {
      this.db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL,
          detail TEXT, plugin TEXT NOT NULL, manifest TEXT NOT NULL, module_hash TEXT NOT NULL,
          input_hash TEXT NOT NULL, input_bytes INTEGER NOT NULL, budget_ms INTEGER NOT NULL,
          elapsed_ms INTEGER, staged_bytes INTEGER, host_calls INTEGER, output_bytes INTEGER, output_hash TEXT, output BLOB,
          CHECK ((status = 'success' AND output IS NOT NULL AND output_hash IS NOT NULL AND output_bytes IS NOT NULL
              AND staged_bytes IS NOT NULL AND output_bytes = staged_bytes AND output_bytes = length(output))
            OR (status <> 'success' AND output IS NULL AND output_hash IS NULL AND output_bytes IS NULL)),
          CHECK ((status = 'running') = (finished_at IS NULL))
        ) STRICT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  begin({manifest, module, input, budgetMs}) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT count(*) AS count FROM runs').get().count >= MAX_RUNS) {
        throw new RunError('storage_limit', 'Workspace has 2,000 receipts. Start a new workspace.');
      }
      const id = randomUUID();
      this.db.prepare(`INSERT INTO runs (id, started_at, status, plugin, manifest, module_hash, input_hash, input_bytes, budget_ms)
        VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?)`)
        .run(id, new Date().toISOString(), manifest.name, JSON.stringify(manifest), sha256(module), sha256(input), input.byteLength, budgetMs);
      return id;
    });
  }

  finish(id, result, signal) {
    return this.transaction(() => {
      let {code, detail, output} = result;
      if (signal?.aborted) {
        code = 'cancelled';
        detail = 'Cancelled before publication.';
        output = null;
      }
      if (code === 'success') {
        const {size} = this.db.prepare('SELECT COALESCE(SUM(output_bytes), 0) AS size FROM runs').get();
        if (size + output.byteLength > MAX_OUTPUT_STORAGE) {
          code = 'storage_limit';
          detail = 'Workspace has reached its 64 MiB successful-output quota.';
          output = null;
        }
      }
      const bytes = code === 'success' ? output : null;
      const updated = this.db.prepare(`UPDATE runs SET finished_at=?, status=?, detail=?, elapsed_ms=?, staged_bytes=?,
        host_calls=?, output_bytes=?, output_hash=?, output=? WHERE id=? AND status='running'`).run(
        new Date().toISOString(), code, detail ?? null, result.elapsedMs, result.stagedBytes, result.hostCalls,
        bytes?.byteLength ?? null, bytes === null ? null : sha256(bytes), bytes, id,
      );
      if (updated.changes !== 1) throw new RunError('invalid_run', 'Run is not awaiting completion.');
      return this.inspect(id);
    });
  }

  inspect(id) {
    const row = this.db.prepare(`SELECT ${SUMMARY}, manifest FROM runs WHERE id=?`).get(id);
    if (!row) throw new RunError('unknown_run', 'No run matches this ID.');
    return {...row, manifest: JSON.parse(row.manifest)};
  }

  list(status) {
    if (status !== undefined) {
      return this.db.prepare(`SELECT ${SUMMARY} FROM runs WHERE status=? ORDER BY rowid DESC LIMIT 100`).all(status);
    }
    return this.db.prepare(`SELECT ${SUMMARY} FROM runs ORDER BY rowid DESC LIMIT 100`).all();
  }

  output(id) {
    const row = this.db.prepare("SELECT output, output_hash AS hash FROM runs WHERE id=? AND status='success'").get(id);
    if (!row) throw new RunError('no_result', 'This run has no published output.');
    if (sha256(row.output) !== row.hash) throw new RunError('integrity_failure', 'Stored output digest does not match.');
    return row.output;
  }

  close() {
    this.db.close();
  }
}
