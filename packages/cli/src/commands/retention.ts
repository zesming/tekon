import { parseArgs } from 'node:util';

import {
  applyRetentionPolicyWithLock,
  evaluateRetentionPlanWithLock,
  migrateDatabase,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';
import { ensureInitialized, openProjectDb } from '../lib/context.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';

export async function commandRetention(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const effectiveSub = subcommand || 'status';
  const parseInput = subcommand ? rest : argv;

  if (effectiveSub === 'status' || effectiveSub === 'plan') {
    const args = parseArgs({
      args: parseInput,
      options: {
        repo: { type: 'string' },
        days: { type: 'string', default: '30' },
        keep: { type: 'string', default: '10' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const repoPath = resolveProjectRepoPath(args.values.repo);
    await ensureInitialized(repoPath, io);
    const db = openProjectDb(repoPath);
    migrateDatabase(db);
    try {
      const plan = await evaluateRetentionPlanWithLock(db, repoPath, {
        maxAgeDays: Number(args.values.days),
        keepMinRuns: Number(args.values.keep),
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ plan }, null, 2)}\n`);
      } else {
        io.stdout.write(
          `eligible=${plan.eligibleRuns.length} protected=${plan.protectedRuns.length} reclaimBytes=${plan.estimatedReclaimBytes} maxAgeDays=${plan.policy.maxAgeDays} keepMinRuns=${plan.policy.keepMinRuns}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (effectiveSub === 'apply') {
    const args = parseArgs({
      args: parseInput,
      options: {
        repo: { type: 'string' },
        days: { type: 'string', default: '30' },
        keep: { type: 'string', default: '10' },
        apply: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const repoPath = resolveProjectRepoPath(args.values.repo);
    await ensureInitialized(repoPath, io);
    const db = openProjectDb(repoPath);
    migrateDatabase(db);
    try {
      const result = await applyRetentionPolicyWithLock(db, repoPath, {
        policy: {
          maxAgeDays: Number(args.values.days),
          keepMinRuns: Number(args.values.keep),
        },
        apply: args.values.apply,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `dryRun=${result.dryRun} purged=${result.purgedRunIds.length} reclaimedBytes=${result.reclaimedBytes} auditEventsPreserved=${result.auditEventsPreserved}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  throw new Error(`未知 retention 子命令: ${effectiveSub}。支持: status, plan, apply`);
}
