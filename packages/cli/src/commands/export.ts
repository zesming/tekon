import { parseArgs } from 'node:util';

import {
  exportReadOnlyRunBundle,
  migrateDatabase,
  verifyExportedRunBundle,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';
import { ensureInitialized, openProjectDb } from '../lib/context.js';
import { selectLatestRunId } from '../lib/db-helpers.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';

export async function commandExport(argv: string[], io: CliIO): Promise<number> {
  if (argv[0] === 'verify') {
    const args = parseArgs({
      args: argv.slice(1),
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const bundleDir = args.positionals[0]?.trim() ?? '';
    if (!bundleDir) throw new Error('用法：`tekon export verify <bundleDir>`');
    const verification = verifyExportedRunBundle(bundleDir);
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify(verification, null, 2)}\n`);
    } else {
      io.stdout.write(
        `valid=${verification.valid} runId=${verification.runId ?? ''} checkedFiles=${verification.checkedFiles}` +
          (verification.errors.length ? ` errors=${verification.errors.join('; ')}` : '') +
          '\n',
      );
    }
    return verification.valid ? 0 : 1;
  }

  const args = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      out: { type: 'string' },
      verify: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  if (args.values.verify) {
    const verification = verifyExportedRunBundle(args.values.verify);
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify(verification, null, 2)}\n`);
    } else {
      io.stdout.write(
        `valid=${verification.valid} runId=${verification.runId ?? ''} checkedFiles=${verification.checkedFiles}\n`,
      );
    }
    return verification.valid ? 0 : 1;
  }

  const outDir = args.values.out?.trim() ?? '';
  if (!outDir) {
    throw new Error('用法：`tekon export <runId> --out <dir> [--repo <path>] [--json]` 或 `tekon export verify <bundleDir>`');
  }
  const repoPath = resolveProjectRepoPath(args.values.repo);
  await ensureInitialized(repoPath, io);
  const db = openProjectDb(repoPath);
  migrateDatabase(db);
  try {
    const runId = args.positionals[0]?.trim() || selectLatestRunId(db);
    if (!runId) {
      throw new Error('RUN_ID_REQUIRED: 未找到可导出的运行记录，请显式指定 <runId>。');
    }
    const result = exportReadOnlyRunBundle(db, {
      runId,
      outDir,
      repoPath,
    });
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(
        `exported=true runId=${result.manifest.runId} files=${result.manifest.files.length} redactions=${result.redactionCount} outDir=${result.outDir}\n`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}
