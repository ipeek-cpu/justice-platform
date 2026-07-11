// ─── Package assembler tests (D5, offline) ───────────────────────────────────

import { describe, expect, it } from 'vitest';
import type {
  CaseDeterminations,
  ElementKey,
  ExtractionArtifact,
  VerifiedFact,
  VerifiedPrecedent,
} from '@justice/shared-types';
import {
  assemblePackage,
  serializePackage,
  PackageAssemblyError,
  type AssembleInput,
  type DocMeta,
} from './package-assembler';
import { renderMarkdown, renderHtml } from './package-render';
import { FEDERAL_WHISTLEBLOWER_STATUTES, ALL_STATUTES, ILLINOIS_STATUTES } from '@justice/knowledge-base';

const DOC = 'aaaa000011112222';
const DOC2 = 'bbbb000011112222';

function fact(element: ElementKey, over: Partial<VerifiedFact> = {}): VerifiedFact {
  return {
    element,
    statement: `A ${element} fact about [CLAIMANT_001].`,
    quote: `verbatim about [CLAIMANT_001]`,
    directness: 'direct',
    citation: { doc_id: DOC, page: 1, char_start: 0, char_end: 40 },
    ...over,
  };
}

function artifact(facts: VerifiedFact[], over: Partial<ExtractionArtifact> = {}): ExtractionArtifact {
  return {
    schema_version: 'extraction@1',
    case_id: 'TEST-0001',
    model_id: 'test-model',
    prompt_ref: 'six-element-extraction@1.4.0',
    input_docs: [
      { doc_id: DOC, deid_sha256: '0'.repeat(64), pages: 2 },
      { doc_id: DOC2, deid_sha256: '1'.repeat(64), pages: 1 },
    ],
    payload_sha256: 'f'.repeat(64),
    facts,
    dropped: [],
    validation_notes: [],
    usage: { input_tokens: 100, output_tokens: 50 },
    stop_reason: 'tool_use',
    created_at: '2026-07-11T00:00:00.000Z',
    ...over,
  };
}

const chip = (doc_id: string, page: number) => ({ doc_id, page, char_start: 0, char_end: 40 });

function determinations(
  scores: Partial<Record<ElementKey, 'true' | 'partial' | 'false'>>,
  over: Partial<CaseDeterminations> = {}
): CaseDeterminations {
  const el = (e: ElementKey, cite = chip(DOC, 1)) => {
    const score = scores[e] ?? 'false';
    return { score, basis: `${e} basis`, citation: score === 'false' ? null : cite };
  };
  const elements = {
    protected_activity: el('protected_activity'),
    employer_knowledge: el('employer_knowledge'),
    adverse_action: el('adverse_action'),
    causal_connection: el('causal_connection'),
    calculable_damages: el('calculable_damages'),
    evidence_quality: el('evidence_quality'),
  };
  const values = Object.values(elements);
  const true_count = values.filter((v) => v.score === 'true').length;
  const partial_count = values.filter((v) => v.score === 'partial').length;
  return {
    schema_version: 'determinations@1',
    rubric_version: 'r1.5.0-d4',
    case_id: 'TEST-0001',
    extraction_payload_sha256: 'f'.repeat(64),
    elements,
    true_count,
    partial_count,
    viability_score: Math.min(Math.round(((true_count * 15 + partial_count * 8) / 90) * 100), 100),
    tier: true_count >= 5 ? 'strong' : true_count >= 3 ? 'solid' : 'long_shot',
    ...over,
  };
}

const docMeta: DocMeta[] = [
  { doc_id: DOC, pages: [{ page: 1 }, { page: 2 }] },
  { doc_id: DOC2, pages: [{ page: 1 }] },
];

// A whistleblower/retaliation fact set that will match KB statutes.
function retaliationFacts(): VerifiedFact[] {
  return [
    fact('protected_activity', { statement: 'On the record, [CLAIMANT_001] reported violations to HR documenting racially charged remarks.' }),
    fact('employer_knowledge', { statement: 'HR acknowledged receipt of the complaint.', citation: chip(DOC, 2) }),
    fact('adverse_action', { statement: '[CLAIMANT_001] was terminated; the separation agreement issued.', citation: chip(DOC2, 1) }),
    fact('causal_connection', { statement: 'Termination followed the complaint by three weeks.', directness: 'circumstantial' }),
    fact('calculable_damages', { statement: 'Severance figures are on record.', quote: 'severance of $14,870.28 and $4,810 unpaid', citation: chip(DOC2, 1) }),
    fact('evidence_quality', { statement: 'Multiple corroborating documents exist.' }),
  ];
}

function input(over: Partial<AssembleInput> = {}): AssembleInput {
  return {
    determinations: determinations({
      protected_activity: 'true',
      employer_knowledge: 'true',
      adverse_action: 'true',
      causal_connection: 'partial',
      calculable_damages: 'true',
      evidence_quality: 'true',
    }, { elements: undefined } as Partial<CaseDeterminations>),
    artifact: artifact(retaliationFacts()),
    docMeta,
    precedentsByStatuteId: {},
    coldRecordSha256: 'c'.repeat(64),
    generatedAt: '2026-07-11T12:00:00.000Z',
    ...over,
  };
}

// Rebuild determinations with citations matching the retaliation facts.
function retaliationInput(over: Partial<AssembleInput> = {}): AssembleInput {
  const det = determinations({
    protected_activity: 'true',
    employer_knowledge: 'true',
    adverse_action: 'true',
    causal_connection: 'partial',
    calculable_damages: 'true',
    evidence_quality: 'true',
  });
  det.elements.employer_knowledge.citation = chip(DOC, 2);
  det.elements.adverse_action.citation = chip(DOC2, 1);
  det.elements.calculable_damages.citation = chip(DOC2, 1);
  return {
    determinations: det,
    artifact: artifact(retaliationFacts()),
    docMeta,
    precedentsByStatuteId: {},
    coldRecordSha256: 'c'.repeat(64),
    generatedAt: '2026-07-11T12:00:00.000Z',
    ...over,
  };
}

describe('citation resolution (build fails on unresolvable citation)', () => {
  it('assembles when every element citation traces to a verified fact', () => {
    const pkg = assemblePackage(retaliationInput());
    expect(pkg.scorecard.length).toBe(6);
    expect(pkg.tier).toBe('strong');
  });

  it('throws when a determination cites a doc absent from the artifact', () => {
    const inp = retaliationInput();
    inp.determinations.elements.protected_activity.citation = chip('ffffffffffffffff', 1);
    expect(() => assemblePackage(inp)).toThrow(PackageAssemblyError);
  });

  it('throws when a citation resolves to no verified fact of that element', () => {
    const inp = retaliationInput();
    // Cite a real doc, but a page with no protected_activity fact.
    inp.determinations.elements.protected_activity.citation = chip(DOC2, 1);
    expect(() => assemblePackage(inp)).toThrow(/no verified fact/);
  });
});

describe('honest-presentation risk banner (§3)', () => {
  it('a strong tier with a partial causation element reads as a causation gap, above the fold', () => {
    const pkg = assemblePackage(retaliationInput());
    expect(pkg.risk_banner).toContain('causation gap requiring discovery');
    const md = renderMarkdown(pkg);
    // Banner must appear before the situation summary heading (above the fold).
    const bannerIdx = md.indexOf('causation gap requiring discovery');
    const summaryIdx = md.indexOf('## 1. Situation summary');
    expect(bannerIdx).toBeGreaterThan(-1);
    expect(bannerIdx).toBeLessThan(summaryIdx);
    // ...and directly under the tier line.
    const tierIdx = md.indexOf('**Tier: STRONG**');
    expect(tierIdx).toBeLessThan(bannerIdx);
  });

  it('a false merit element is surfaced as unproven in the banner', () => {
    const inp = retaliationInput();
    inp.determinations = determinations({
      protected_activity: 'true',
      employer_knowledge: 'true',
      adverse_action: 'true',
      causal_connection: 'false',
      calculable_damages: 'true',
      evidence_quality: 'true',
    });
    inp.determinations.elements.employer_knowledge.citation = chip(DOC, 2);
    inp.determinations.elements.adverse_action.citation = chip(DOC2, 1);
    inp.determinations.elements.calculable_damages.citation = chip(DOC2, 1);
    const pkg = assemblePackage(inp);
    expect(pkg.risk_banner).toMatch(/causal connection is unproven/i);
    // Risk flags put the false merit element first, at high severity.
    expect(pkg.risk_flags[0].severity).toBe('high');
    expect(pkg.risk_flags[0].text).toMatch(/Causal connection is UNPROVEN/);
  });

  it('an all-true board has no banner', () => {
    const inp = retaliationInput();
    inp.determinations = determinations({
      protected_activity: 'true',
      employer_knowledge: 'true',
      adverse_action: 'true',
      causal_connection: 'true',
      calculable_damages: 'true',
      evidence_quality: 'true',
    });
    inp.determinations.elements.employer_knowledge.citation = chip(DOC, 2);
    inp.determinations.elements.adverse_action.citation = chip(DOC2, 1);
    inp.determinations.elements.calculable_damages.citation = chip(DOC2, 1);
    inp.determinations.elements.causal_connection.citation = chip(DOC, 1);
    expect(assemblePackage(inp).risk_banner).toBeNull();
  });
});

describe('assembler determinism (snapshot 3x)', () => {
  it('same artifacts in → byte-identical package (modulo generated_at)', () => {
    const a = serializePackage(assemblePackage(retaliationInput()));
    const b = serializePackage(assemblePackage(retaliationInput()));
    const c = serializePackage(assemblePackage(retaliationInput()));
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('markdown render is byte-stable 3x', () => {
    const a = renderMarkdown(assemblePackage(retaliationInput()));
    const b = renderMarkdown(assemblePackage(retaliationInput()));
    const c = renderMarkdown(assemblePackage(retaliationInput()));
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(renderHtml(assemblePackage(retaliationInput()))).toBe(
      renderHtml(assemblePackage(retaliationInput()))
    );
  });

  it('only generated_at varies with time', () => {
    const p1 = serializePackage(assemblePackage(retaliationInput({ generatedAt: 'A' })));
    const p2 = serializePackage(assemblePackage(retaliationInput({ generatedAt: 'B' })));
    expect(p1.replace('"generated_at": "A"', 'X')).toBe(p2.replace('"generated_at": "B"', 'X'));
  });
});

describe('statutes, damages, provenance', () => {
  it('matches whistleblower/discrimination statutes and surfaces fee-shifting', () => {
    const pkg = assemblePackage(retaliationInput());
    expect(pkg.statutes.length).toBeGreaterThan(0);
    expect(pkg.damages.fee_shifting_statutes.length).toBeGreaterThan(0);
  });

  it('SOX §806 is capped to possible (unconfirmed public employer) and flagged', () => {
    // Force securities tags so SOX enters the ranking.
    const inp = retaliationInput();
    inp.artifact.facts.push(fact('protected_activity', { statement: 'Reported securities fraud to the SEC.', quote: 'securities fraud reported' }));
    const pkg = assemblePackage(inp);
    const sox = pkg.statutes.find((s) => s.id === 'sox-806');
    if (sox) {
      expect(sox.tier).toBe('possible');
      expect(sox.attorney_review_pending).toBe(true);
    }
  });

  it('carries damages figures from the record without inventing a model', () => {
    const pkg = assemblePackage(retaliationInput());
    expect(pkg.damages.figures_on_record).toContain('$14,870.28');
    expect(pkg.damages.note).toMatch(/not a computed damages model/i);
  });

  it('provenance ties the package to the stamped record', () => {
    const pkg = assemblePackage(retaliationInput());
    expect(pkg.source_run.cold_record_sha256).toBe('c'.repeat(64));
    expect(pkg.source_run.prompt_ref).toBe('six-element-extraction@1.4.0');
  });

  it('references documents by doc_id only — never a raw file name', () => {
    const md = renderMarkdown(assemblePackage(retaliationInput()));
    expect(md).not.toMatch(/\.pdf|\.docx|\.eml|file_name/i);
  });
});

describe('KB: SOX §806 + Dodd-Frank §922 (attorney-review-pending)', () => {
  it('adds exactly the two federal whistleblower statutes with citations', () => {
    const byId = new Map(FEDERAL_WHISTLEBLOWER_STATUTES.map((s) => [s.id, s]));
    expect(byId.get('sox-806')?.citation).toBe('18 U.S.C. § 1514A');
    expect(byId.get('dodd-frank-922')?.citation).toBe('15 U.S.C. § 78u-6(h)');
    expect(FEDERAL_WHISTLEBLOWER_STATUTES.length).toBe(2);
  });

  it('every new entry is flagged attorney-review-pending with structured elements', () => {
    for (const s of FEDERAL_WHISTLEBLOWER_STATUTES) {
      expect(s.reviewStatus).toBe('attorney-review-pending');
      expect(s.antiRetaliationElements!.length).toBeGreaterThanOrEqual(4);
      for (const el of s.antiRetaliationElements!) {
        expect(el.citation.length).toBeGreaterThan(5);
      }
    }
  });

  it('legacy IL statutes stay verified (unflagged); ALL_STATUTES is the union', () => {
    for (const s of ILLINOIS_STATUTES) expect(s.reviewStatus).toBeUndefined();
    expect(ALL_STATUTES.length).toBe(ILLINOIS_STATUTES.length + FEDERAL_WHISTLEBLOWER_STATUTES.length);
  });
});
