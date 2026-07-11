// Full-case CLI: ingest → redact → extract (through the gateway) → score →
// cold-record stamp. On-Mini use.
//
//   doppler run -p justice-platform -c dev -- \
//     pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/run-case.ts \
//     --case CASE-001 (--in /path/to/raw-docs | --manifest /path/to/manifest.json) \
//     --seed /path/to/case-seed.json [--out <dir>] [--data <dir>] [--local-only]
//
// --manifest: JSON {"files": ["/abs/path", ...]} — the explicit input list for
//   real case runs (built and human-confirmed before the run). --in remains
//   the simple non-recursive folder mode used for fixtures.
// --local-only: stop after redaction (the airplane-test path) — no model id
//   needed, nothing leaves the machine.
//
// Cold-record discipline: every input file is hashed BEFORE ingest; every run
// output is hashed as the FINAL step, before any reporting. Console output
// carries doc ids, counts, hashes and the tier only — never document content
// or file names (file names live only inside the on-Mini record files).

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { CaseSeed } from '@justice/shared-types';
import { runSecurePipeline } from '../pipeline';
import { TokenMap } from '../token-map';
import { resolveModelId, sendThroughGateway } from '../egress-gateway';
import {
  buildEgressRequest,
  buildExtractionSpec,
  buildArtifact,
  canonicalFactsSha256,
  extractionToolInputWellFormed,
  validateExtraction,
} from '../extraction';
import { RUBRIC_VERSION, scoreElements, serializeDeterminations } from '../score-elements';

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const SUPPORTED = /\.(pdf|png|jpe?g|heic|eml|txt|md|docx)$/i;
const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function collectInputs(): string[] {
  const inDir = arg('in');
  const manifestPath = arg('manifest');
  let files: string[] = [];

  if (manifestPath) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files?: string[] };
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw new Error('manifest has no files[]');
    }
    files = manifest.files.map((f) => resolve(f));
  } else if (inDir) {
    files = readdirSync(inDir)
      .filter((f) => SUPPORTED.test(f))
      .map((f) => resolve(inDir, f));
  } else {
    throw new Error('provide --in <folder> or --manifest <json>');
  }

  // Defense in depth: the sealed pre-registration record must NEVER be
  // ingested, whatever an input list says.
  const prereg = files.filter((f) => /prereg/i.test(f));
  if (prereg.length > 0) {
    throw new Error(`refusing to run: ${prereg.length} input path(s) match the sealed prereg pattern`);
  }

  // Junk is always dropped; the extension filter applies only to folder mode —
  // a manifest is an explicit, human-confirmed list (extension-less text files
  // are sniffed by ingest and binary ones fail loudly there).
  files = files.filter((f) => {
    const name = basename(f);
    if (name.startsWith('~$') || name === '.DS_Store') return false;
    return manifestPath ? true : SUPPORTED.test(name);
  });
  const missing = files.filter((f) => !existsSync(f) || !statSync(f).isFile());
  if (missing.length > 0) throw new Error(`${missing.length} manifest path(s) missing or not files`);
  if (files.length === 0) throw new Error('no supported documents in input set');
  return files;
}

async function main() {
  const caseId = arg('case');
  const seedPath = arg('seed');
  if (!seedPath && !caseId) {
    console.error(
      'usage: run-case.ts --case <id> (--in <folder> | --manifest <json>) --seed <case-seed.json> [--out <dir>] [--data <dir>] [--local-only]'
    );
    process.exit(2);
  }

  const seed: CaseSeed = seedPath
    ? (JSON.parse(readFileSync(seedPath, 'utf8')) as CaseSeed)
    : { case_id: caseId!, claimant_names: [], employer_names: [], witness_names: [] };
  if (caseId) seed.case_id = caseId;

  const dataDir = arg('data') ?? join(homedir(), 'Library/Application Support/WrongedSecurePipeline');
  const outDir = arg('out') ?? join(dataDir, 'cases', seed.case_id, 'output');

  const files = collectInputs();

  // ── 1. cold record: inputs stamped BEFORE anything else happens ──
  const startedAt = new Date().toISOString();
  const inputStamps = files.map((f) => ({
    path: f,
    sha256: sha256File(f),
    bytes: statSync(f).size,
  }));
  console.log(`case ${seed.case_id}: ${files.length} input file(s) stamped at ${startedAt}`);

  // ── 2. local pipeline (D1–D2): ingest → redact → tokenize ──
  const result = await runSecurePipeline({
    caseSeed: seed,
    files,
    dataDir,
    outDir,
    onProgress: (m) => console.log(`  ${m}`),
  });
  const docs = result.documents.map((d) => d.deidentified);
  const provenance = result.documents.map((d) => ({ doc_id: d.custody.doc_id, pages: d.pages }));

  if (flag('local-only')) {
    console.log(`\nlocal-only run complete: ${result.documents.length} document(s) de-identified`);
    console.log(`output → ${outDir}`);
    return;
  }

  // ── 3. extraction through the gateway (the only door out, A5) ──
  const modelId = resolveModelId();
  const tokenMap = await TokenMap.open(seed.case_id, { dataDir });
  const request = buildEgressRequest(seed.case_id, docs);
  const spec = buildExtractionSpec(docs);
  console.log(`\negress: ${docs.length} de-identified doc(s), prompt ${request.prompt_ref}, model pinned`);
  const response = await sendThroughGateway(request, spec, {
    dataDir,
    tokenMap,
    caseSeed: seed,
    modelId,
    validateToolInput: extractionToolInputWellFormed,
  });
  console.log(
    `egress: sent ok (attempts ${response.attempts}, input_tokens ${response.usage.input_tokens}, output_tokens ${response.usage.output_tokens})`
  );

  // ── 4. validate + artifact + score ──
  const validation = validateExtraction(response.tool_input, docs);
  const artifact = buildArtifact({
    caseId: seed.case_id,
    response,
    docs,
    validation,
    now: () => new Date(),
  });
  const determinations = scoreElements(artifact, provenance, docs);

  // ── 5. run dir (all artifacts OUTSIDE the repo) ──
  const stampBase = startedAt.replace(/[:.]/g, '-');
  let runDir = join(dataDir, 'cases', seed.case_id, 'runs', stampBase);
  for (let n = 2; existsSync(runDir); n++) runDir = join(dataDir, 'cases', seed.case_id, 'runs', `${stampBase}-${n}`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });

  writeFileSync(join(runDir, 'extraction.json'), JSON.stringify(artifact, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(runDir, 'determinations.json'), serializeDeterminations(determinations), { mode: 0o600 });
  for (const name of readdirSync(outDir).sort()) {
    if (name.endsWith('.report.json') || name === 'custody.json') {
      copyFileSync(join(outDir, name), join(runDir, name));
    }
  }
  writeFileSync(
    join(runDir, 'run-meta.json'),
    JSON.stringify(
      {
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        model_id: modelId,
        prompt_ref: request.prompt_ref,
        rubric_version: RUBRIC_VERSION,
        gateway_attempts: response.attempts,
        usage: response.usage,
        node_version: process.version,
        facts: artifact.facts.length,
        facts_sha256: canonicalFactsSha256(artifact.facts),
        dropped: artifact.dropped.length,
        validation_notes: artifact.validation_notes.length,
      },
      null,
      2
    ) + '\n',
    { mode: 0o600 }
  );

  // ── 6. cold-record stamp: hash every run output, THEN report ──
  const outputs = readdirSync(runDir)
    .sort()
    .map((name) => ({
      file: name,
      sha256: sha256File(join(runDir, name)),
      bytes: statSync(join(runDir, name)).size,
    }));
  const coldRecord = {
    case_id: seed.case_id,
    created_at_start: startedAt,
    created_at_end: new Date().toISOString(),
    inputs: inputStamps,
    outputs,
    total_input_files: inputStamps.length,
    total_output_files: outputs.length,
  };
  const coldRecordJson = JSON.stringify(coldRecord, null, 2) + '\n';
  writeFileSync(join(runDir, 'cold-record.json'), coldRecordJson, { mode: 0o600 });
  const coldRecordSha = createHash('sha256').update(coldRecordJson).digest('hex');

  console.log(`\nrun dir → ${runDir}`);
  console.log(`inputs stamped: ${inputStamps.length} file(s)`);
  for (const o of outputs) console.log(`  ${o.sha256}  ${o.file}`);
  console.log(`cold-record sha256: ${coldRecordSha}`);
  console.log(`cold-record stamped: ${coldRecord.created_at_end}`);
  console.log(
    `\nfacts: ${artifact.facts.length} verified, ${artifact.dropped.length} dropped | ` +
      `elements true/partial: ${determinations.true_count}/${determinations.partial_count} | tier: ${determinations.tier}`
  );
}

main().catch((e: Error) => {
  // Error surface: message only (module errors never carry content).
  console.error(`run-case failed: ${e.message}`);
  process.exit(1);
});
