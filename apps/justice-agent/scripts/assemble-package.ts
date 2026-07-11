// Assemble a case package + one outreach draft FROM a stamped run (D5).
//
//   doppler run -p justice-platform -c dev -- \
//     pnpm --filter @justice/justice-agent exec tsx scripts/assemble-package.ts \
//     --case ARIEL-0001 [--run <runDirName>] [--data <dir>] [--no-outreach]
//
// Lives OUTSIDE src/secure-pipeline/ on purpose: it also reads the WS14 CRM
// (Postgres) to pick an attorney, so it must not sit inside the chokepoint
// scan zone. Case-law and the outreach draft still egress ONLY through the
// gateway. Packages/drafts are written to the run dir (outside the repo) and
// are de-identified.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import type {
  CaseDeterminations,
  CaseSeed,
  ExtractionArtifact,
  VerifiedPrecedent,
} from '@justice/shared-types';
import { TokenMap } from '../src/secure-pipeline/token-map';
import {
  verifyPayloadClean,
  sendThroughGateway,
  resolveModelId,
  type CaseLawFetchOptions,
} from '../src/secure-pipeline/egress-gateway';
import {
  assemblePackage,
  serializePackage,
  documentDerivedSurface,
  type DocMeta,
} from '../src/secure-pipeline/package-assembler';
import { renderMarkdown, renderHtml } from '../src/secure-pipeline/package-render';
import { fetchPrecedents } from '../src/secure-pipeline/case-law';
import {
  buildOutreachSpec,
  buildDraft,
  renderDraft,
  outreachToolInputWellFormed,
  type AttorneyRecord,
} from '../src/secure-pipeline/outreach-drafter';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

// Identity detector categories that must NEVER survive into a de-identified
// artifact. AMBIG / ACCT / URL structural hits (e.g. a case-law cluster id, a
// statute number) are advisory only — they are public metadata, not PII.
const FATAL_CATEGORIES = new Set(['SSN', 'EIN', 'DOB', 'PHONE', 'EMAIL', 'ADDR', 'CLAIMANT', 'EMPLOYER', 'WITNESS']);

function screen(text: string, tokenMap: TokenMap, seed: CaseSeed, label: string): void {
  const { hits } = verifyPayloadClean([{ name: 'user', text }], tokenMap, seed);
  const fatal = hits.filter((h) => h.source === 'token-map' || FATAL_CATEGORIES.has(h.category));
  if (fatal.length > 0) {
    throw new Error(
      `${label} failed the de-identification re-scan: ${fatal.map((h) => `${h.source}:${h.category}`).join(', ')}`
    );
  }
  const advisory = hits.filter((h) => !fatal.includes(h));
  if (advisory.length > 0) {
    console.log(`  ${label}: re-scan clean of PII (advisory structural hits: ${advisory.map((h) => h.category).join(', ')})`);
  } else {
    console.log(`  ${label}: re-scan clean`);
  }
}

async function pickAttorney(coldRecordSha: string): Promise<AttorneyRecord | null> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.log('  DATABASE_URL not set — skipping outreach (parameterize an attorney record to draft).');
    return null;
  }
  const sql = postgres(url, { max: 1 });
  try {
    const pool = await sql`
      select id, first_name, last_name, firm_name, city, state, practice_areas,
             statutes_referenced, case_types, contingency_fee, federal_court_exp,
             seventh_circuit_exp, whistleblower_score
      from attorneys
      where whistleblower_score >= 60
      order by id`;
    if (pool.length === 0) return null;
    // Seeded pick from the Solid+ pool — deterministic from the cold record so
    // the report is reproducible (the "random" draw is documented).
    const idx = parseInt(coldRecordSha.slice(0, 8), 16) % pool.length;
    const r = pool[idx];
    return {
      id: r.id as string,
      firstName: r.first_name as string,
      lastName: r.last_name as string,
      firmName: r.firm_name as string | null,
      city: r.city as string | null,
      state: r.state as string | null,
      practiceAreas: (r.practice_areas as string[] | null) ?? [],
      statutesReferenced: (r.statutes_referenced as string[] | null) ?? [],
      caseTypes: (r.case_types as string[] | null) ?? [],
      contingencyFee: r.contingency_fee as boolean | null,
      federalCourtExp: r.federal_court_exp as boolean | null,
      seventhCircuitExp: r.seventh_circuit_exp as boolean | null,
      whistleblowerScore: r.whistleblower_score as number | null,
    };
  } finally {
    await sql.end();
  }
}

async function main() {
  const caseId = arg('case');
  if (!caseId) {
    console.error('usage: assemble-package.ts --case <id> [--run <runDirName>] [--data <dir>] [--no-outreach]');
    process.exit(2);
  }
  const dataDir = arg('data') ?? join(homedir(), 'Library/Application Support/WrongedSecurePipeline');
  const caseDir = join(dataDir, 'cases', caseId);
  const runsDir = join(caseDir, 'runs');
  const runName = arg('run') ?? readdirSync(runsDir).sort().at(-1)!;
  const runDir = join(runsDir, runName);
  if (!existsSync(join(runDir, 'determinations.json'))) {
    console.error(`no stamped determinations at ${runDir}`);
    process.exit(2);
  }

  const determinations = JSON.parse(readFileSync(join(runDir, 'determinations.json'), 'utf8')) as CaseDeterminations;
  const artifact = JSON.parse(readFileSync(join(runDir, 'extraction.json'), 'utf8')) as ExtractionArtifact;
  const custody = JSON.parse(readFileSync(join(runDir, 'custody.json'), 'utf8')) as {
    documents: { custody: { doc_id: string }; pages: { page: number; ocr_confidence?: number }[] }[];
  };
  const coldRecordSha = createHash('sha256')
    .update(readFileSync(join(runDir, 'cold-record.json')))
    .digest('hex');
  const seed = JSON.parse(readFileSync(join(caseDir, 'case-seed.json'), 'utf8')) as CaseSeed;

  const docMeta: DocMeta[] = custody.documents.map((d) => ({
    doc_id: d.custody.doc_id,
    pages: d.pages.map((p) => ({ page: p.page, ocr_confidence: p.ocr_confidence })),
  }));

  console.log(`assembling package for ${caseId} from run ${runName}`);
  console.log(`  cold record ${coldRecordSha}`);
  console.log(`  tier ${determinations.tier} · viability ${determinations.viability_score} · ${determinations.true_count}T/${determinations.partial_count}P`);

  const tokenMap = await TokenMap.open(caseId, { dataDir });

  // 1. Preliminary assembly → ranked statutes (empty precedents).
  const prelim = assemblePackage({
    determinations,
    artifact,
    docMeta,
    precedentsByStatuteId: {},
    coldRecordSha256: coldRecordSha,
    generatedAt: new Date().toISOString(),
  });

  // 2. Case law through the gateway (statute/doctrine terms only, scanned).
  const fetchOpts: CaseLawFetchOptions = { dataDir, caseId, tokenMap, caseSeed: seed };
  let precedentsByStatuteId: Record<string, VerifiedPrecedent[]> = {};
  let clStats = { queried: 0, live_cites: 0, fallback_cites: 0, blocked: 0 };
  try {
    const res = await fetchPrecedents(prelim.statutes, fetchOpts);
    precedentsByStatuteId = res.byStatuteId;
    clStats = res.stats;
  } catch (e) {
    console.log(`  case-law fetch halted: ${(e as Error).message}`);
    throw e;
  }
  console.log(
    `  case law: ${clStats.queried} statute quer${clStats.queried === 1 ? 'y' : 'ies'} · ` +
      `${clStats.live_cites} live cite(s) · ${clStats.fallback_cites} fallback cite(s)`
  );

  // 3. Final assembly with verified precedents.
  const pkg = assemblePackage({
    determinations,
    artifact,
    docMeta,
    precedentsByStatuteId,
    coldRecordSha256: coldRecordSha,
    generatedAt: new Date().toISOString(),
  });
  const pkgJson = serializePackage(pkg);
  const pkgMd = renderMarkdown(pkg);
  const pkgHtml = renderHtml(pkg);

  // 4. Detector re-scan (belt-and-suspenders) BEFORE writing anything out.
  //    Scans the DOCUMENT-DERIVED content (facts, quotes, case law) — the only
  //    surface where a real PII/token leak could appear. System metadata (the
  //    case_id label, version ids, fixed disclaimer) is excluded to avoid
  //    false positives.
  screen(documentDerivedSurface(pkg), tokenMap, seed, 'package');

  const pkgDir = join(runDir, 'package');
  mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(pkgDir, 'package.json'), pkgJson, { mode: 0o600 });
  writeFileSync(join(pkgDir, 'package.md'), pkgMd, { mode: 0o600 });
  writeFileSync(join(pkgDir, 'package.html'), pkgHtml, { mode: 0o600 });
  console.log(`  package → ${pkgDir}`);
  console.log(`  risk banner: ${pkg.risk_banner ?? '(none — all merit elements established)'}`);

  // 5. One outreach draft (unless suppressed).
  if (!flag('no-outreach')) {
    const attorney = await pickAttorney(coldRecordSha);
    if (attorney) {
      const modelId = resolveModelId();
      const spec = buildOutreachSpec(pkg, attorney);
      const res = await sendThroughGateway(
        { case_id: caseId, documents: [], prompt_ref: 'attorney-outreach@1.0.0' },
        spec,
        { dataDir, tokenMap, caseSeed: seed, modelId, validateToolInput: outreachToolInputWellFormed }
      );
      const draft = buildDraft({
        caseId,
        attorneyId: attorney.id,
        modelId,
        toolInput: res.tool_input,
        generatedAt: new Date().toISOString(),
      });
      const draftText = renderDraft(draft);
      // Re-scan the draft too.
      screen(`${draft.subject}\n${draft.body}`, tokenMap, seed, 'outreach draft');
      writeFileSync(join(pkgDir, 'outreach-draft.json'), JSON.stringify(draft, null, 2) + '\n', { mode: 0o600 });
      writeFileSync(join(pkgDir, 'outreach-draft.txt'), draftText + '\n', { mode: 0o600 });
      console.log(
        `  outreach draft → attorney ${attorney.id} (wb-score ${attorney.whistleblowerScore}) · ` +
          `${draft.word_count} words · sweep ${draft.sweep.clean ? 'clean' : 'FAILED'}`
      );
      console.log('\n──── DRAFT (de-identified, not for sending) ────');
      console.log(draftText);
    }
  }

  console.log('\nDONE. Package + draft are de-identified and live in the run dir (outside the repo).');
}

main().catch((e: Error) => {
  console.error(`assemble-package failed: ${e.message}`);
  process.exit(1);
});
