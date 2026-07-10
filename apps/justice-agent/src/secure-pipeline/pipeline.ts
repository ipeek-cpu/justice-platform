// ─── Secure Pipeline Orchestrator (D1–D2) ────────────────────────────────────
//
// Plain, deterministic, sequential — intentionally NOT an agent harness (A1).
// ingest → redact/tokenize → write de-identified outputs + reports + custody.
//
// Everything happens on this machine. The only door out is the egress gateway
// (D3), which this phase stubs to NOT_IMPLEMENTED.
//
// Determinism (A3): files are processed in sorted order; token numbering is
// seeded + first-appearance; de-identified .txt outputs contain no timestamps,
// so repeat runs over the same input are byte-identical. Console output and
// warnings reference doc ids, never file names or content (file names can
// themselves carry PII — they live only in custody.json on-Mini).

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CaseSeed, SecurePipelineResult } from '@justice/shared-types';
import { ingestFile } from './ingest-parse';
import { Redactor } from './redact-tokenize';
import { TokenMap, type KeyProvider } from './token-map';

export interface PipelineInput {
  caseSeed: CaseSeed;
  /** Raw document paths. Processed in basename-sorted order (deterministic). */
  files: string[];
  /** Holds the encrypted token map. Created 0700 if absent. */
  dataDir: string;
  /** De-identified text, redaction reports, custody log. Created if absent. */
  outDir: string;
  keyProvider?: KeyProvider;
  /** Injectable clock so acceptance tests are deterministic (A3). */
  now?: () => Date;
  /** Progress callback (doc ids + counts only — never content). */
  onProgress?: (message: string) => void;
}

export async function runSecurePipeline(input: PipelineInput): Promise<SecurePipelineResult> {
  const { caseSeed, dataDir, outDir } = input;
  const now = input.now ?? (() => new Date());
  const progress = input.onProgress ?? (() => {});

  const files = [...input.files].sort((a, b) => basename(a).localeCompare(basename(b)));
  mkdirSync(outDir, { recursive: true });

  const tokenMap = await TokenMap.open(caseSeed.case_id, {
    dataDir,
    keyProvider: input.keyProvider,
    now,
  });
  const redactor = new Redactor(caseSeed, tokenMap, { now });

  const result: SecurePipelineResult = { case_id: caseSeed.case_id, documents: [] };

  for (const file of files) {
    const ingested = ingestFile(file, { now });
    const { custody, pages, warnings } = ingested;
    progress(`ingested ${custody.doc_id} (${custody.format}, ${pages.length}p, ${custody.extraction})`);

    const deidentified = redactor.redactDocument(custody.doc_id, ingested.text);
    const replaced = deidentified.report.replacements.reduce((n, r) => n + r.count, 0);
    progress(`redacted ${custody.doc_id}: ${replaced} replacements, ${deidentified.report.ambiguous_notes.length} ambiguous`);

    writeFileSync(join(outDir, `${custody.doc_id}.deid.txt`), deidentified.text, 'utf8');
    writeFileSync(
      join(outDir, `${custody.doc_id}.report.json`),
      JSON.stringify(deidentified.report, null, 2) + '\n',
      'utf8'
    );

    result.documents.push({ custody, pages, deidentified, warnings });
    for (const w of warnings) progress(`⚠ ${custody.doc_id}: ${w}`);
  }

  // Persist pseudonym assignments BEFORE reporting success (stable within case).
  await tokenMap.save();

  writeFileSync(
    join(outDir, 'custody.json'),
    JSON.stringify(
      {
        case_id: caseSeed.case_id,
        token_map: { path: tokenMap.storagePath, key_source: tokenMap.keySource(), entries: tokenMap.entryCount() },
        documents: result.documents.map((d) => ({ custody: d.custody, pages: d.pages, warnings: d.warnings })),
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  progress(`done: ${result.documents.length} documents, ${tokenMap.entryCount()} token-map entries`);
  return result;
}
