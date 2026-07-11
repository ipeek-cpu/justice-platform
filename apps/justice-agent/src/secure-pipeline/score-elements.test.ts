// ─── Deterministic scorer tests (offline, no network) ────────────────────────

import { describe, expect, it } from 'vitest';
import type {
  DeidentifiedDocument,
  ElementKey,
  ExtractionArtifact,
  FactDirectness,
  VerifiedFact,
} from '@justice/shared-types';
import { scoreElements, serializeDeterminations, type DocProvenance } from './score-elements';

const DOC_1 = 'aaaa000011112222';
const DOC_2 = 'bbbb000011112222';
const DOC_3 = 'cccc000011112222';

// Synthetic deid text on a fixed 100-char PAGE grid ('\f'-separated): page k
// spans [100k, 100k+99) — page-granular citations are exactly
// [floor(start/100)*100, floor(start/100)*100 + 99) and 100-spaced facts land
// on distinct pages.
const GRID_TEXT = Array.from({ length: 1100 }, () => 'x'.repeat(99)).join('\f');
const DOCS3: DeidentifiedDocument[] = [DOC_1, DOC_2, DOC_3].map((doc_id) => ({
  doc_id,
  case_id: 'TEST-0001',
  text: GRID_TEXT,
  report: {
    doc_id,
    case_id: 'TEST-0001',
    policy_version: 'v1.0.0-d2',
    replacements: [],
    counts_by_category: {},
    ambiguous_notes: [],
    redacted_at: '2026-07-10T00:00:00.000Z',
  },
}));
const snapOf = (start: number) => ({
  char_start: Math.floor(start / 100) * 100,
  char_end: Math.floor(start / 100) * 100 + 99,
});
const pageOf = (start: number) => Math.floor(start / 100) + 1;

let offsetSeq = 0;

function fact(
  element: ElementKey,
  directness: FactDirectness,
  doc_id: string = DOC_1,
  char_start?: number
): VerifiedFact {
  const start = char_start ?? (offsetSeq += 100);
  return {
    element,
    statement: `A ${directness} ${element} fact.`,
    quote: `quote for ${element} at ${start}`,
    directness,
    // page mirrors what the validator would have computed locally.
    citation: { doc_id, page: pageOf(start), char_start: start, char_end: start + 10 },
  };
}

function artifact(
  facts: VerifiedFact[],
  over: Partial<Pick<ExtractionArtifact, 'dropped' | 'validation_notes'>> = {}
): ExtractionArtifact {
  return {
    schema_version: 'extraction@1',
    case_id: 'TEST-0001',
    model_id: 'test-model-pin',
    prompt_ref: 'six-element-extraction@1.0.0',
    input_docs: [{ doc_id: DOC_1, deid_sha256: '0'.repeat(64), pages: 2 }],
    payload_sha256: 'f'.repeat(64),
    facts,
    dropped: over.dropped ?? [],
    validation_notes: over.validation_notes ?? [],
    usage: { input_tokens: 1000, output_tokens: 200 },
    stop_reason: 'tool_use',
    created_at: '2026-07-10T00:00:00.000Z',
  };
}

const NO_OCR: DocProvenance[] = [
  { doc_id: DOC_1, pages: [{ doc_id: DOC_1, page: 1, char_start: 0, char_end: 5000, extraction: 'text-layer' }] },
];

// A full board: every merit element direct across 3 docs → all true, eq high.
function strongFacts(): VerifiedFact[] {
  return [
    fact('protected_activity', 'direct', DOC_1),
    fact('employer_knowledge', 'direct', DOC_2),
    fact('adverse_action', 'direct', DOC_1),
    fact('causal_connection', 'direct', DOC_3),
    fact('calculable_damages', 'direct', DOC_2),
  ];
}

describe('merit elements: existence, not count (never-inflate)', () => {
  it('direct → true, circumstantial-only → partial, none → false', () => {
    const d = scoreElements(
      artifact([
        fact('protected_activity', 'direct'),
        fact('employer_knowledge', 'circumstantial'),
      ]),
      NO_OCR,
      DOCS3
    );
    expect(d.elements.protected_activity.score).toBe('true');
    expect(d.elements.employer_knowledge.score).toBe('partial');
    expect(d.elements.adverse_action.score).toBe('false');
    expect(d.elements.adverse_action.citation).toBeNull();
    expect(d.elements.adverse_action.basis).toBe('no qualifying facts extracted');
  });

  it('adding same-directness facts NEVER changes any merit score (property)', () => {
    const base = scoreElements(artifact(strongFacts()), NO_OCR, DOCS3);
    const padded = scoreElements(
      artifact([
        ...strongFacts(),
        // Pile on: more direct and circumstantial facts for already-true elements.
        fact('protected_activity', 'direct', DOC_2),
        fact('protected_activity', 'circumstantial', DOC_3),
        fact('adverse_action', 'direct', DOC_3),
        fact('adverse_action', 'circumstantial', DOC_1),
        fact('calculable_damages', 'direct', DOC_1),
      ]),
      NO_OCR,
      DOCS3
    );
    for (const key of Object.keys(base.elements) as ElementKey[]) {
      if (key === 'evidence_quality') continue;
      expect(padded.elements[key].score, key).toBe(base.elements[key].score);
    }
    expect(padded.tier).toBe(base.tier);
  });

  it('citation anchors to the EARLIEST evidence page; score to strongest directness present', () => {
    const circFirst = fact('causal_connection', 'circumstantial', DOC_1, 100);
    const directLater = fact('causal_connection', 'direct', DOC_1, 900);
    const d = scoreElements(artifact([circFirst, directLater]), NO_OCR, DOCS3);
    expect(d.elements.causal_connection.score).toBe('true'); // direct exists
    // Citation is PAGE-GRANULAR and directness-agnostic: the earliest evidence
    // page for the element (directness labels and borderline lines jitter;
    // the page the evidence starts on doesn't).
    expect(d.elements.causal_connection.citation).toEqual({
      doc_id: DOC_1,
      page: 2,
      ...snapOf(100),
    });
    expect(d.elements.causal_connection.basis).toBe(
      `direct evidence; earliest evidence: ${DOC_1} p2 100-199`
    );

    const partialOnly = scoreElements(artifact([circFirst]), NO_OCR, DOCS3);
    expect(partialOnly.elements.causal_connection.basis).toBe(
      `circumstantial evidence only; earliest evidence: ${DOC_1} p2 100-199`
    );
  });

  it('basis strings are count-free: extra same-directness facts leave every basis byte-identical', () => {
    const shared = strongFacts(); // one fact set — the helper mints fresh offsets per call
    const base = scoreElements(artifact(shared), NO_OCR, DOCS3);
    const padded = scoreElements(
      artifact([
        ...shared,
        // Later-offset extras must not perturb any basis or citation.
        { ...fact('protected_activity', 'direct', DOC_1), citation: { doc_id: DOC_1, page: 1000, char_start: 99990, char_end: 99999 } },
        { ...fact('employer_knowledge', 'circumstantial', DOC_2), citation: { doc_id: DOC_2, page: 1000, char_start: 99990, char_end: 99999 } },
      ]),
      NO_OCR,
      DOCS3
    );
    expect(JSON.stringify(padded.elements)).toBe(JSON.stringify(base.elements));
  });
});

describe('evidence_quality point table (0–7, determination-level signals only)', () => {
  it('A corroboration counts distinct docs among merit PRIMARIES: 3 → 3, 2 → 2, 1 → 1', () => {
    const three = scoreElements(artifact(strongFacts()), NO_OCR, DOCS3); // primaries on docs 1,2,3
    expect(three.elements.evidence_quality.basis).toContain('corroboration 3/3');

    const two = scoreElements(
      artifact([fact('protected_activity', 'direct', DOC_1), fact('adverse_action', 'direct', DOC_2)]),
      NO_OCR,
      DOCS3
    );
    expect(two.elements.evidence_quality.basis).toContain('corroboration 2/3');

    const one = scoreElements(artifact([fact('protected_activity', 'direct', DOC_1)]), NO_OCR, DOCS3);
    expect(one.elements.evidence_quality.basis).toContain('corroboration 1/3');
  });

  it('B directness coverage = merit elements scored true: 5 → 3, 3 → 2, 1 → 1, 0 → 0', () => {
    expect(
      scoreElements(artifact(strongFacts()), NO_OCR, DOCS3).elements.evidence_quality.basis
    ).toContain('directness 3/3');

    const threeDirect = scoreElements(
      artifact([
        fact('protected_activity', 'direct'),
        fact('employer_knowledge', 'direct'),
        fact('adverse_action', 'direct'),
      ]),
      NO_OCR,
      DOCS3
    );
    expect(threeDirect.elements.evidence_quality.basis).toContain('directness 2/3');

    const oneDirect = scoreElements(artifact([fact('adverse_action', 'direct')]), NO_OCR, DOCS3);
    expect(oneDirect.elements.evidence_quality.basis).toContain('directness 1/3');

    const zeroDirect = scoreElements(artifact([fact('adverse_action', 'circumstantial')]), NO_OCR, DOCS3);
    expect(zeroDirect.elements.evidence_quality.basis).toContain('directness 0/3');
  });

  it('extraction hygiene (drops, page corrections) is reported, NOT scored — eq bytes unchanged', () => {
    const shared = strongFacts(); // one fact set — the helper mints fresh offsets per call
    const clean = scoreElements(artifact(shared), NO_OCR, DOCS3);
    const noisy = scoreElements(
      artifact(shared, {
        dropped: [{ reason: 'quote_not_found', detail: 'fact[9]' }],
        validation_notes: ['fact[2]: page corrected 1→2', 'fact[3]: whitespace-normalized match'],
      }),
      NO_OCR,
      DOCS3
    );
    expect(JSON.stringify(noisy.elements.evidence_quality)).toBe(
      JSON.stringify(clean.elements.evidence_quality)
    );
  });

  it('D fidelity: a PRIMARY on a low-confidence OCR page forfeits the point; high-confidence keeps it', () => {
    const ocrProv: DocProvenance[] = [
      {
        doc_id: DOC_1,
        pages: [
          { doc_id: DOC_1, page: 2, char_start: 100, char_end: 199, extraction: 'ocr', ocr_confidence: 0.55 },
          { doc_id: DOC_1, page: 3, char_start: 200, char_end: 299, extraction: 'ocr', ocr_confidence: 0.97 },
        ],
      },
    ];
    // Primary on page 2 (start 150) → confidence 0.55 → point forfeited.
    const citesLowConf = scoreElements(
      artifact([fact('adverse_action', 'direct', DOC_1, 150)]),
      ocrProv,
      DOCS3
    );
    expect(citesLowConf.elements.evidence_quality.basis).toContain('fidelity 0/1');

    // Primary on page 3 (start 250) → confidence 0.97 → point kept.
    const citesHighConf = scoreElements(
      artifact([fact('adverse_action', 'direct', DOC_1, 250)]),
      ocrProv,
      DOCS3
    );
    expect(citesHighConf.elements.evidence_quality.basis).toContain('fidelity 1/1');
  });

  it('thresholds: ≥5 → true, 3–4 → partial, ≤2 → false; eq facts add no points and no citation', () => {
    // 3+3+1 = 7 → true.
    const full = scoreElements(artifact(strongFacts()), NO_OCR, DOCS3);
    expect(full.elements.evidence_quality.basis).toContain('points 7/7');
    expect(full.elements.evidence_quality.score).toBe('true');
    expect(full.elements.evidence_quality.citation).toEqual(
      full.elements.protected_activity.citation
    );

    // One doc, one direct element: 1+1+1 = 3 → partial.
    const mid = scoreElements(artifact([fact('adverse_action', 'direct', DOC_1)]), NO_OCR, DOCS3);
    expect(mid.elements.evidence_quality.basis).toContain('points 3/7');
    expect(mid.elements.evidence_quality.score).toBe('partial');

    // No facts at all: 0+0+1 = 1 → false, no citation.
    const empty = scoreElements(artifact([]), NO_OCR, DOCS3);
    expect(empty.elements.evidence_quality.basis).toContain('points 1/7');
    expect(empty.elements.evidence_quality.score).toBe('false');
    expect(empty.elements.evidence_quality.citation).toBeNull();

    // eq FACTS alone: no merit primaries → no points beyond D, citation null.
    const eqStacked = scoreElements(
      artifact([fact('evidence_quality', 'direct', DOC_1), fact('evidence_quality', 'direct', DOC_2)]),
      NO_OCR,
      DOCS3
    );
    expect(eqStacked.elements.evidence_quality.basis).toContain('points 1/7');
    expect(eqStacked.elements.evidence_quality.score).toBe('false');
    expect(eqStacked.elements.evidence_quality.citation).toBeNull();
  });
});

describe('tier and score (WS7-aligned)', () => {
  it('5–6 true → strong; exactly 3 → solid; <3 → long_shot', () => {
    const strong = scoreElements(artifact(strongFacts()), NO_OCR, DOCS3);
    expect(strong.true_count).toBe(6); // 5 merit + evidence_quality at 7/7
    expect(strong.tier).toBe('strong');
    expect(strong.viability_score).toBe(100);

    const solid = scoreElements(
      artifact([
        fact('protected_activity', 'direct', DOC_1),
        fact('employer_knowledge', 'direct', DOC_1),
        fact('adverse_action', 'direct', DOC_1),
        fact('causal_connection', 'circumstantial', DOC_1),
      ]),
      NO_OCR,
      DOCS3
    );
    // 3 true merit + eq(a1+b2+d1=4→partial) → trueCount 3 → solid.
    expect(solid.true_count).toBe(3);
    expect(solid.partial_count).toBe(2);
    expect(solid.tier).toBe('solid');
    expect(solid.viability_score).toBe(Math.min(Math.round(((3 * 15 + 2 * 8) / 90) * 100), 100));

    const longShot = scoreElements(artifact([fact('adverse_action', 'circumstantial')]), NO_OCR, DOCS3);
    expect(longShot.tier).toBe('long_shot');
  });
});

describe('byte determinism', () => {
  it('independently-built equal inputs serialize to identical bytes, with no timestamps', () => {
    offsetSeq = 0;
    const first = serializeDeterminations(scoreElements(artifact(strongFacts()), NO_OCR, DOCS3));
    offsetSeq = 0;
    const second = serializeDeterminations(scoreElements(artifact(strongFacts()), NO_OCR, DOCS3));
    expect(second).toBe(first);
    expect(first.endsWith('\n')).toBe(true);
    expect(first).not.toContain('created_at');
    expect(first).not.toContain('2026-07-10T'); // no clock leakage

    // Key order is the fixed element order.
    const keys = Object.keys(JSON.parse(first).elements);
    expect(keys).toEqual([
      'protected_activity',
      'employer_knowledge',
      'adverse_action',
      'causal_connection',
      'calculable_damages',
      'evidence_quality',
    ]);
  });

  it('carries only the stable INPUT hash — no raw-fact-set hash (that lives in run-meta)', () => {
    const d = scoreElements(artifact(strongFacts()), NO_OCR, DOCS3);
    expect(d.extraction_payload_sha256).toBe('f'.repeat(64));
    expect('facts_sha256' in d).toBe(false);
  });

  it('same-page quote and borderline-line jitter yields byte-identical determinations', () => {
    // Two "runs" quoting different spans/lines of the SAME evidence pages.
    const runA = [
      { ...fact('protected_activity', 'direct', DOC_1, 300), citation: { doc_id: DOC_1, page: 4, char_start: 302, char_end: 315 } },
      { ...fact('adverse_action', 'direct', DOC_2, 500), citation: { doc_id: DOC_2, page: 6, char_start: 505, char_end: 520 } },
    ];
    const runB = [
      { ...fact('protected_activity', 'direct', DOC_1, 300), citation: { doc_id: DOC_1, page: 4, char_start: 310, char_end: 340 } },
      { ...fact('adverse_action', 'direct', DOC_2, 500), citation: { doc_id: DOC_2, page: 6, char_start: 500, char_end: 511 } },
    ];
    const a = serializeDeterminations(scoreElements(artifact(runA), NO_OCR, DOCS3));
    const b = serializeDeterminations(scoreElements(artifact(runB), NO_OCR, DOCS3));
    expect(b).toBe(a);
  });
});
