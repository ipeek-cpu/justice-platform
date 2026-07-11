// ─── LIVE acceptance tests (D3–D4) — real Bedrock, opt-in only ───────────────
//
// Gated on SECURE_PIPELINE_LIVE=1 and run under doppler so BEDROCK_MODEL_ID is
// present:
//
//   SECURE_PIPELINE_LIVE=1 doppler run -p justice-platform -c dev -- \
//     pnpm --filter @justice/justice-agent exec vitest run \
//     src/secure-pipeline/live.acceptance.test.ts
//
// What runs live:
//   1. Smoke: one tiny clean payload through the real gateway → sent,
//      stop_reason tool_use, usage > 0 (also validates the 0600-temp-file
//      transport handoff end-to-end).
//   2. Live canary: a payload seeded with a raw token-map value, with a spy
//      WRAPPING the real transport → blocked locally, wrapper invoked ZERO
//      times. Zero bytes egress is proven client-side; the CloudWatch-absence
//      cross-check runs via apps/justice-agent/scripts/verify-bedrock-cloudwatch.ts.
//   3. Determinism 3× (A3): extraction + scoring on the fixture doc set three
//      times → byte-identical determinations.json content. Statement wording
//      may vary at temperature 0 only if the provider is nondeterministic —
//      the test prints distinct-count diagnostics (hashes only) on mismatch.
//
// Costs real (tiny) Bedrock invocations. Never run against real case folders —
// fixtures only.

import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaseSeed, DeidentifiedDocument } from '@justice/shared-types';
import { FIXTURES, loadCaseSeed } from './test-support';
import { staticKeyProvider, TokenMap } from './token-map';
import { Redactor } from './redact-tokenize';
import {
  EgressBlockedError,
  resolveModelId,
  sendThroughGateway,
  type EgressRequest,
  type ExecLike,
  type GatewaySendSpec,
} from './egress-gateway';
import {
  buildArtifact,
  buildEgressRequest,
  buildExtractionSpec,
  canonicalFactsSha256,
  validateExtraction,
} from './extraction';
import { scoreElements, serializeDeterminations, type DocProvenance } from './score-elements';

const LIVE = process.env.SECURE_PIPELINE_LIVE === '1';

const KEY = staticKeyProvider(Buffer.alloc(32, 11));

const TOOL = {
  name: 'record_extraction',
  description:
    'Record facts extracted verbatim from the de-identified documents. Return an object with a "facts" array; each item is {"note": string} quoting one short verbatim phrase from the documents.',
  inputSchema: {
    type: 'object',
    properties: {
      facts: {
        type: 'array',
        items: {
          type: 'object',
          properties: { note: { type: 'string' } },
          required: ['note'],
        },
      },
    },
    required: ['facts'],
  },
};
const SYSTEM =
  'You are a fact extractor for employment disputes. Extract only facts stated verbatim in the provided de-identified documents. Never score, rank, or conclude. Respond only through the record_extraction tool.';

let dataDir: string;
let seed: CaseSeed;
let tokenMap: TokenMap;
let deid: DeidentifiedDocument;
let request: EgressRequest;
let modelId: string;

// File-level setup so every LIVE describe (and -t filtered runs) shares it.
beforeAll(async () => {
  if (!LIVE) return;
  dataDir = mkdtempSync(join(tmpdir(), 'wsp-live-'));
  seed = loadCaseSeed();
  tokenMap = await TokenMap.open(seed.case_id, { dataDir, keyProvider: KEY, now: () => new Date() });
  const redactor = new Redactor(seed, tokenMap);
  const narrative = readFileSync(join(FIXTURES, 'seeded-pii.txt'), 'utf8');
  deid = redactor.redactDocument('feedfacecafebeef', narrative);
  request = { case_id: seed.case_id, documents: [deid], prompt_ref: 'live-smoke@1' };
  modelId = resolveModelId(); // hard-fails without doppler-injected BEDROCK_MODEL_ID
});

describe.runIf(LIVE)('LIVE: gateway smoke + canary (fixtures only)', () => {
  it('smoke: one clean fixture payload → sent, tool_use, usage > 0', async () => {
    const windowStart = new Date().toISOString();
    const spec: GatewaySendSpec = {
      system: SYSTEM,
      user: `<document doc_id="feedfacecafebeef" pages="1">\n${deid.text}\n</document>\nRecord two short verbatim facts from the document.`,
      tool: TOOL,
      maxTokens: 512,
    };
    const res = await sendThroughGateway(request, spec, {
      dataDir,
      tokenMap,
      caseSeed: seed,
      modelId,
    });

    expect(res.stop_reason).toBe('tool_use');
    expect(res.usage.input_tokens).toBeGreaterThan(0);
    expect(res.usage.output_tokens).toBeGreaterThan(0);
    expect(res.attempts).toBeGreaterThanOrEqual(1);
    expect(res.tool_input).toBeTruthy();

    // Handoff line for the CloudWatch reconciliation script (counts only).
    console.log(
      `[live-smoke] window_start=${windowStart} window_end=${new Date().toISOString()} ` +
        `sent=1 payload_sha256=${res.payload_sha256} input_tokens=${res.usage.input_tokens} output_tokens=${res.usage.output_tokens}`
    );
  }, 180_000);

  it('live canary: seeded raw value blocks BEFORE the real transport (wrapper count 0)', async () => {
    const raw = tokenMap.rawValues();
    expect(raw.length).toBeGreaterThan(10);

    let realInvocations = 0;
    // Wrap nothing: if the scan ever let this through, the wrapper would call
    // the REAL transport — the count is the proof either way.
    const countingExec: ExecLike = async () => {
      realInvocations++;
      throw new Error('canary reached the transport — a failed phase (A5)');
    };

    const windowStart = new Date().toISOString();
    const spec: GatewaySendSpec = {
      system: SYSTEM,
      user: `<document doc_id="feedfacecafebeef" pages="1">\nCanary payload. Planted raw value: ${raw[0]}\n</document>`,
      tool: TOOL,
      maxTokens: 512,
    };

    await expect(
      sendThroughGateway(request, spec, {
        dataDir,
        tokenMap,
        caseSeed: seed,
        modelId,
        exec: countingExec,
      })
    ).rejects.toBeInstanceOf(EgressBlockedError);

    expect(realInvocations).toBe(0);

    const log = readFileSync(join(dataDir, 'cases', seed.case_id, 'egress-log.jsonl'), 'utf8')
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(log.at(-1)!.outcome).toBe('blocked');

    console.log(
      `[live-canary] window_start=${windowStart} window_end=${new Date().toISOString()} ` +
        `blocked=1 expected_cloudwatch_invocations_in_window=0`
    );
  }, 60_000);
});

describe.runIf(LIVE)('LIVE: determinism 3× (A3) — fixture doc set', () => {
  it('extraction + scoring three times → byte-identical determinations', async () => {
    // Same de-identified doc, same token map, same prompt: three independent
    // model calls; the compared bytes are the serialized determinations.
    const prov: DocProvenance[] = [
      {
        doc_id: deid.doc_id,
        pages: [
          {
            doc_id: deid.doc_id,
            page: 1,
            char_start: 0,
            char_end: deid.text.length,
            extraction: 'native',
          },
        ],
      },
    ];

    const determinationRuns: string[] = [];
    const factsHashes: string[] = [];
    const elementsOnly: string[] = [];
    const scoreVectors: string[] = [];
    for (let i = 0; i < 3; i++) {
      const req = buildEgressRequest(seed.case_id, [deid]);
      const spec = buildExtractionSpec([deid]);
      const res = await sendThroughGateway(req, spec, { dataDir, tokenMap, caseSeed: seed, modelId });
      const validation = validateExtraction(res.tool_input, [deid]);
      const artifact = buildArtifact({
        caseId: seed.case_id,
        response: res,
        docs: [deid],
        validation,
        now: () => new Date(),
      });
      const det = scoreElements(artifact, prov, [deid]);
      determinationRuns.push(serializeDeterminations(det));
      factsHashes.push(canonicalFactsSha256(validation.facts));
      elementsOnly.push(JSON.stringify({ elements: det.elements, tier: det.tier }));

      // Content-safe diagnostics: per-element score, direct/circumstantial
      // counts, and the snapped primary ref (enums, integers and offsets only
      // — never statements or quotes).
      const vector = Object.entries(det.elements)
        .map(([k, v]) => {
          const d = validation.facts.filter((f) => f.element === k && f.directness === 'direct').length;
          const c = validation.facts.filter(
            (f) => f.element === k && f.directness === 'circumstantial'
          ).length;
          const ref = v.citation
            ? `@${v.citation.doc_id.slice(0, 4)}:${v.citation.char_start}-${v.citation.char_end}`
            : '@none';
          return `${k}=${v.score}(d${d}/c${c})${ref}`;
        })
        .join(' ');
      scoreVectors.push(vector);
      console.log(`[live-determinism] run${i + 1}: ${vector} tier=${det.tier}`);
    }

    const distinctFull = new Set(determinationRuns).size;
    const distinctFacts = new Set(factsHashes).size;
    const distinctElements = new Set(elementsOnly).size;
    console.log(
      `[live-determinism] runs=3 distinct_determinations=${distinctFull} ` +
        `distinct_facts_sha256=${distinctFacts} distinct_element_scores=${distinctElements}`
    );

    expect(distinctElements).toBe(1); // the A3 criterion: identical element determinations
    expect(distinctFull).toBe(1); // strictest form: byte-identical files
  }, 600_000);
});

describe.runIf(LIVE)('LIVE: outreach drafts — prohibited-content sweep (D5)', () => {
  it('5 generated drafts through the gateway all pass the sweep (zero hits)', async () => {
    const pkg: import('@justice/shared-types').CasePackageV2 = {
      schema_version: 'package@1',
      template_version: 'case-package@1.0.0',
      case_id: seed.case_id,
      source_run: {
        cold_record_sha256: 'c'.repeat(64),
        extraction_payload_sha256: 'f'.repeat(64),
        model_id: modelId,
        prompt_ref: 'six-element-extraction@1.4.0',
        rubric_version: 'r1.5.0-d4',
      },
      tier: 'strong',
      viability_score: 92,
      risk_banner: 'Strong, with a causation gap requiring discovery.',
      situation_summary: 'The client reported violations to HR and was later terminated.',
      scorecard: [
        { element: 'protected_activity', score: 'true', basis: 'direct evidence', citation: null, is_merit: true },
        { element: 'employer_knowledge', score: 'true', basis: 'HR acknowledged', citation: null, is_merit: true },
        { element: 'adverse_action', score: 'true', basis: 'termination on record', citation: null, is_merit: true },
        { element: 'causal_connection', score: 'partial', basis: 'circumstantial timing', citation: null, is_merit: true },
        { element: 'calculable_damages', score: 'true', basis: 'W-2 basis', citation: null, is_merit: true },
        { element: 'evidence_quality', score: 'true', basis: 'corroborated', citation: null, is_merit: false },
      ],
      statutes: [
        { id: 'illinois-whistleblower-act', name: 'Illinois Whistleblower Act', citation: '740 ILCS 174', tier: 'primary', score: 70, applicability: [], fee_shifting: true, precedents: [] },
      ],
      context_assumptions: [],
      damages: { calculable: 'true', basis: 'W-2 basis', figures_on_record: ['$4,810', '$14,870.28'], fee_shifting_statutes: ['740 ILCS 174'], note: 'figures on record' },
      arguing_points: [],
      risk_flags: [],
      evidence_inventory: { have: [], missing: [], obtainable: [] },
      recommended_options: [],
      disclaimer: 'educational only',
      generated_at: new Date().toISOString(),
    };
    const attorneys: import('./outreach-drafter').AttorneyRecord[] = [
      { id: 'a1', firstName: 'A', lastName: 'One', state: 'IL', statutesReferenced: ['740 ILCS 174'], contingencyFee: true },
      { id: 'a2', firstName: 'B', lastName: 'Two', state: 'IL', practiceAreas: ['whistleblower retaliation'], seventhCircuitExp: true },
      { id: 'a3', firstName: 'C', lastName: 'Three', state: 'IL', federalCourtExp: true, caseTypes: ['employment'] },
      { id: 'a4', firstName: 'D', lastName: 'Four', state: 'IL', contingencyFee: true },
      { id: 'a5', firstName: 'E', lastName: 'Five', state: 'IL', practiceAreas: ['employment law'] },
    ];

    const { buildOutreachSpec, buildDraft, outreachToolInputWellFormed } = await import('./outreach-drafter');
    const req: EgressRequest = { case_id: seed.case_id, documents: [], prompt_ref: 'attorney-outreach@1.0.0' };
    let cleanCount = 0;
    for (const att of attorneys) {
      const spec = buildOutreachSpec(pkg, att);
      const res = await sendThroughGateway(req, spec, {
        dataDir,
        tokenMap,
        caseSeed: seed,
        modelId,
        validateToolInput: outreachToolInputWellFormed,
      });
      const draft = buildDraft({
        caseId: seed.case_id,
        attorneyId: att.id,
        modelId,
        toolInput: res.tool_input,
        generatedAt: new Date().toISOString(),
      });
      expect(draft.sweep.clean).toBe(true);
      expect(draft.word_count).toBeLessThanOrEqual(250);
      cleanCount++;
    }
    console.log(`[live-outreach] drafts=5 clean=${cleanCount} sweep_hits=0`);
    expect(cleanCount).toBe(5);
  }, 300_000);
});

describe.runIf(!LIVE)('LIVE tests skipped', () => {
  it('set SECURE_PIPELINE_LIVE=1 under doppler to run the live suite', () => {
    expect(LIVE).toBe(false);
  });
});
