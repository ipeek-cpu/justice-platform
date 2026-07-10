// CLI wrapper for the secure pipeline (on-Mini use).
//
//   pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/run-pipeline.ts \
//     --case CASE-001 --in /path/to/raw-docs --seed /path/to/case-seed.json \
//     [--out /path/to/output] [--data /path/to/data-dir]
//
// Defaults: data dir ~/Library/Application Support/WrongedSecurePipeline,
// output <data>/cases/<case_id>/output. Console output carries doc ids and
// counts only — never document content or file names.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CaseSeed } from '@justice/shared-types';
import { runSecurePipeline } from '../pipeline';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const SUPPORTED = /\.(pdf|png|jpe?g|heic|eml|txt|docx)$/i;

async function main() {
  const caseId = arg('case');
  const inDir = arg('in');
  const seedPath = arg('seed');
  if (!inDir || (!seedPath && !caseId)) {
    console.error('usage: run-pipeline.ts --in <folder> --seed <case-seed.json> [--case <id>] [--out <dir>] [--data <dir>]');
    process.exit(2);
  }

  const seed: CaseSeed = seedPath
    ? (JSON.parse(readFileSync(seedPath, 'utf8')) as CaseSeed)
    : { case_id: caseId!, claimant_names: [], employer_names: [], witness_names: [] };
  if (caseId) seed.case_id = caseId;

  const dataDir = arg('data') ?? join(homedir(), 'Library/Application Support/WrongedSecurePipeline');
  const outDir = arg('out') ?? join(dataDir, 'cases', seed.case_id, 'output');

  const files = readdirSync(inDir)
    .filter((f) => SUPPORTED.test(f))
    .map((f) => resolve(inDir, f))
    .filter((f) => statSync(f).isFile());
  if (files.length === 0) {
    console.error('no supported documents found in input folder');
    process.exit(2);
  }

  console.log(`case ${seed.case_id}: ${files.length} document(s)`);
  const result = await runSecurePipeline({
    caseSeed: seed,
    files,
    dataDir,
    outDir,
    onProgress: (m) => console.log(`  ${m}`),
  });

  console.log(`\noutput → ${outDir}`);
  console.log(`documents: ${result.documents.length}`);
}

main().catch((e: Error) => {
  // Error surface: message only (module errors never carry content).
  console.error(`pipeline failed: ${e.message}`);
  process.exit(1);
});
