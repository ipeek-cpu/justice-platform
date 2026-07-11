// CloudWatch reconciliation for the secure pipeline's egress log (D3).
//
// Counts Bedrock model-invocation log events in a time window and compares
// them with what the local egress log claims. Used two ways:
//   - Canary absence: a blocked payload must produce ZERO invocations
//     (--expect 0 over the canary window).
//   - Cold-run reconciliation: egress-log `sent` count must equal the
//     CloudWatch invocation count over the run window.
//
// Lives OUTSIDE src/secure-pipeline/ on purpose: it execs `aws logs`, and the
// chokepoint scan confines aws usage inside the pipeline tree to the gateway.
// This is an ops audit tool, not pipeline code. Requires the narrow read-only
// grant on the invocation log group (logs:FilterLogEvents etc.) for the
// justice-bedrock profile.
//
//   pnpm --filter @justice/justice-agent exec tsx scripts/verify-bedrock-cloudwatch.ts \
//     --since 2026-07-10T20:00:00Z --until 2026-07-10T21:00:00Z [--expect 3] \
//     [--profile justice-bedrock] [--log-group <name>]

import { execFileSync } from 'node:child_process';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const PROFILE = arg('profile') ?? 'justice-bedrock';
const REGION = 'us-east-1';
const AWS = process.env.SECURE_PIPELINE_AWS_CLI ?? '/opt/homebrew/bin/aws';

function aws(args: string[]): string {
  return execFileSync(AWS, [...args, '--region', REGION, '--profile', PROFILE, '--output', 'json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function main() {
  const since = arg('since');
  const until = arg('until');
  if (!since || !until) {
    console.error(
      'usage: verify-bedrock-cloudwatch.ts --since <ISO> --until <ISO> [--expect <n>] [--profile <name>] [--log-group <name>]'
    );
    process.exit(2);
  }
  const startMs = Date.parse(since);
  const endMs = Date.parse(until);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    console.error('invalid --since/--until window');
    process.exit(2);
  }

  let logGroup = arg('log-group');
  if (!logGroup) {
    const cfg = JSON.parse(aws(['bedrock', 'get-model-invocation-logging-configuration'])) as {
      loggingConfig?: { cloudWatchConfig?: { logGroupName?: string } };
    };
    logGroup = cfg.loggingConfig?.cloudWatchConfig?.logGroupName;
    if (!logGroup) {
      console.error(
        'model-invocation logging has no CloudWatch log group configured — pass --log-group explicitly'
      );
      process.exit(2);
    }
  }

  const out = JSON.parse(
    aws([
      'logs',
      'filter-log-events',
      '--log-group-name',
      logGroup,
      '--start-time',
      String(startMs),
      '--end-time',
      String(endMs),
    ])
  ) as { events?: { message?: string }[] };

  const events = out.events ?? [];
  const byModel = new Map<string, number>();
  for (const e of events) {
    let model = 'unparsed';
    try {
      model = (JSON.parse(e.message ?? '{}') as { modelId?: string }).modelId ?? 'unknown';
    } catch {
      /* count it anyway */
    }
    byModel.set(model, (byModel.get(model) ?? 0) + 1);
  }

  console.log(`log group: ${logGroup}`);
  console.log(`window: ${since} → ${until}`);
  console.log(`invocation events: ${events.length}`);
  for (const [model, n] of [...byModel.entries()].sort()) console.log(`  ${model}: ${n}`);

  const expect = arg('expect');
  if (expect !== undefined) {
    const want = Number(expect);
    if (events.length !== want) {
      console.error(`MISMATCH: expected ${want}, found ${events.length}`);
      process.exit(1);
    }
    console.log(`MATCH: expected ${want}, found ${events.length}`);
  }
}

main();
