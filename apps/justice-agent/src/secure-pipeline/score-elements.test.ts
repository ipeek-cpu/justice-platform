// ─── Deterministic scorer tests (offline, no network) ────────────────────────

import { describe, expect, it } from 'vitest';
import type {
  ElementKey,
  ExtractionArtifact,
  FactDirectness,
  VerifiedFact,
} from '@justice/shared-types';
import { canonicalFactsSha256 } from './extraction';
import { scoreElements, serializeDeterminations, type DocProvenance } from './score-elements';

const DOC_1 = 'aaaa000011112222';
const DOC_2 = 'bbbb000011112222';
const DOC_3 = 'cccc000011112222';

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
    citation: { doc_id, page: 1, char_start: start, char_end: start + 10 },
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
      NO_OCR
    );
    expect(d.elements.protected_activity.score).toBe('true');
    expect(d.elements.employer_knowledge.score).toBe('partial');
    expect(d.elements.adverse_action.score).toBe('false');
    expect(d.elements.adverse_action.citation).toBeNull();
    expect(d.elements.adverse_action.basis).toBe('no qualifying facts extracted');
  });

  it('adding same-directness facts NEVER changes any merit score (property)', () => {
    const base = scoreElements(artifact(strongFacts()), NO_OCR);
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
      NO_OCR
    );
    for (const key of Object.keys(base.elements) as ElementKey[]) {
      if (key === 'evidence_quality') continue;
      expect(padded.elements[key].score, key).toBe(base.elements[key].score);
    }
    expect(padded.tier).toBe(base.tier);
  });

  it('primary citation prefers the first DIRECT fact in canonical order', () => {
    const circFirst = fact('causal_connection', 'circumstantial', DOC_1, 100);
    const directLater = fact('causal_connection', 'direct', DOC_1, 900);
    const d = scoreElements(artifact([circFirst, directLater]), NO_OCR);
    expect(d.elements.causal_connection.score).toBe('true');
    expect(d.elements.causal_connection.citation).toEqual(directLater.citation);
    expect(d.elements.causal_connection.basis).toContain('1 direct, 1 circumstantial');
    expect(d.elements.causal_connection.basis).toContain(`${DOC_1} p1 900-910`);
  });
});

describe('evidence_quality point table (0–8)', () => {
  it('A corroboration: 3 docs → 3, 2 → 2, 1 → 1 points', () => {
    const three = scoreElements(artifact(strongFacts()), NO_OCR); // docs 1,2,3
    expect(three.elements.evidence_quality.basis).toContain('corroboration 3/3');

    const two = scoreElements(
      artifact([fact('protected_activity', 'direct', DOC_1), fact('adverse_action', 'direct', DOC_2)]),
      NO_OCR
    );
    expect(two.elements.evidence_quality.basis).toContain('corroboration 2/3');

    const one = scoreElements(artifact([fact('protected_activity', 'direct', DOC_1)]), NO_OCR);
    expect(one.elements.evidence_quality.basis).toContain('corroboration 1/3');
  });

  it('B directness coverage: 5 elements → 3, exactly 3 → 2, 1 → 1, 0 → 0 points', () => {
    expect(
      scoreElements(artifact(strongFacts()), NO_OCR).elements.evidence_quality.basis
    ).toContain('directness 3/3');

    const threeDirect = scoreElements(
      artifact([
        fact('protected_activity', 'direct'),
        fact('employer_knowledge', 'direct'),
        fact('adverse_action', 'direct'),
      ]),
      NO_OCR
    );
    expect(threeDirect.elements.evidence_quality.basis).toContain('directness 2/3');

    const oneDirect = scoreElements(artifact([fact('adverse_action', 'direct')]), NO_OCR);
    expect(oneDirect.elements.evidence_quality.basis).toContain('directness 1/3');

    const zeroDirect = scoreElements(
      artifact([fact('adverse_action', 'circumstantial')]),
      NO_OCR
    );
    expect(zeroDirect.elements.evidence_quality.basis).toContain('directness 0/3');
  });

  it('C hygiene: dropped facts or page corrections forfeit the point; whitespace notes do not', () => {
    const clean = scoreElements(artifact(strongFacts()), NO_OCR);
    expect(clean.elements.evidence_quality.basis).toContain('hygiene 1/1');

    const withDrop = scoreElements(
      artifact(strongFacts(), { dropped: [{ reason: 'quote_not_found', detail: 'fact[9]' }] }),
      NO_OCR
    );
    expect(withDrop.elements.evidence_quality.basis).toContain('hygiene 0/1');

    const withPageFix = scoreElements(
      artifact(strongFacts(), { validation_notes: ['fact[2]: page corrected 1→2'] }),
      NO_OCR
    );
    expect(withPageFix.elements.evidence_quality.basis).toContain('hygiene 0/1');

    const withWsNote = scoreElements(
      artifact(strongFacts(), { validation_notes: ['fact[2]: whitespace-normalized match'] }),
      NO_OCR
    );
    expect(withWsNote.elements.evidence_quality.basis).toContain('hygiene 1/1');
  });

  it('D fidelity: a CITED low-confidence OCR page forfeits the point; uncited ones do not', () => {
    const ocrProv: DocProvenance[] = [
      {
        doc_id: DOC_1,
        pages: [
          { doc_id: DOC_1, page: 1, char_start: 0, char_end: 5000, extraction: 'ocr', ocr_confidence: 0.55 },
          { doc_id: DOC_1, page: 2, char_start: 5001, char_end: 9000, extraction: 'ocr', ocr_confidence: 0.97 },
        ],
      },
    ];
    const citesLowConf = scoreElements(artifact([fact('adverse_action', 'direct', DOC_1)]), ocrProv);
    expect(citesLowConf.elements.evidence_quality.basis).toContain('fidelity 0/1');

    const highConfFact: VerifiedFact = {
      ...fact('adverse_action', 'direct', DOC_1),
      citation: { doc_id: DOC_1, page: 2, char_start: 6000, char_end: 6010 },
    };
    const citesHighConf = scoreElements(artifact([highConfFact]), ocrProv);
    expect(citesHighConf.elements.evidence_quality.basis).toContain('fidelity 1/1');
  });

  it('thresholds: ≥6 → true, 3–5 → partial, ≤2 → false; eq facts add no points', () => {
    // 3+3+1+1 = 8 → true.
    const full = scoreElements(artifact(strongFacts()), NO_OCR);
    expect(full.elements.evidence_quality.basis).toContain('points 8/8');
    expect(full.elements.evidence_quality.score).toBe('true');

    // One doc, one direct element: 1+1+1+1 = 4 → partial.
    const mid = scoreElements(artifact([fact('adverse_action', 'direct', DOC_1)]), NO_OCR);
    expect(mid.elements.evidence_quality.basis).toContain('points 4/8');
    expect(mid.elements.evidence_quality.score).toBe('partial');

    // No facts at all: 0+0+1+1 = 2 → false.
    const empty = scoreElements(artifact([]), NO_OCR);
    expect(empty.elements.evidence_quality.basis).toContain('points 2/8');
    expect(empty.elements.evidence_quality.score).toBe('false');

    // Stacking eq FACTS changes nothing but the citation.
    const eqStacked = scoreElements(
      artifact([fact('evidence_quality', 'direct', DOC_1), fact('evidence_quality', 'direct', DOC_2)]),
      NO_OCR
    );
    expect(eqStacked.elements.evidence_quality.basis).toContain('points 2/8');
    expect(eqStacked.elements.evidence_quality.score).toBe('false');
    expect(eqStacked.elements.evidence_quality.citation).not.toBeNull();
  });
});

describe('tier and score (WS7-aligned)', () => {
  it('5–6 true → strong; exactly 3 → solid; <3 → long_shot', () => {
    const strong = scoreElements(artifact(strongFacts()), NO_OCR);
    expect(strong.true_count).toBe(6); // 5 merit + evidence_quality at 8/8
    expect(strong.tier).toBe('strong');
    expect(strong.viability_score).toBe(100);

    const solid = scoreElements(
      artifact([
        fact('protected_activity', 'direct', DOC_1),
        fact('employer_knowledge', 'direct', DOC_1),
        fact('adverse_action', 'direct', DOC_1),
        fact('causal_connection', 'circumstantial', DOC_1),
      ]),
      NO_OCR
    );
    // 3 true merit + eq(1+2+1+1=5→partial) → trueCount 3 → solid.
    expect(solid.true_count).toBe(3);
    expect(solid.partial_count).toBe(2);
    expect(solid.tier).toBe('solid');
    expect(solid.viability_score).toBe(Math.min(Math.round(((3 * 15 + 2 * 8) / 90) * 100), 100));

    const longShot = scoreElements(artifact([fact('adverse_action', 'circumstantial')]), NO_OCR);
    expect(longShot.tier).toBe('long_shot');
  });
});

describe('byte determinism', () => {
  it('independently-built equal inputs serialize to identical bytes, with no timestamps', () => {
    offsetSeq = 0;
    const first = serializeDeterminations(scoreElements(artifact(strongFacts()), NO_OCR));
    offsetSeq = 0;
    const second = serializeDeterminations(scoreElements(artifact(strongFacts()), NO_OCR));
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

  it('facts_sha256 ties determinations to the artifact facts', () => {
    const facts = strongFacts();
    const d = scoreElements(artifact(facts), NO_OCR);
    expect(d.facts_sha256).toBe(canonicalFactsSha256(facts));
    expect(d.extraction_payload_sha256).toBe('f'.repeat(64));
  });
});
