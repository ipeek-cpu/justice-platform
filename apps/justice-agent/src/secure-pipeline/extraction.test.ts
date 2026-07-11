// ─── Extraction module tests (offline, no network) ───────────────────────────

import { describe, expect, it } from 'vitest';
import type { DeidentifiedDocument, RedactionReport } from '@justice/shared-types';
import {
  buildEgressRequest,
  buildExtractionSpec,
  canonicalFactsSha256,
  validateExtraction,
} from './extraction';

const report = (doc_id: string): RedactionReport => ({
  doc_id,
  case_id: 'TEST-0001',
  policy_version: 'v1.0.0-d2',
  replacements: [],
  counts_by_category: {},
  ambiguous_notes: [],
  redacted_at: '2026-07-10T00:00:00.000Z',
});

const doc = (doc_id: string, text: string): DeidentifiedDocument => ({
  doc_id,
  case_id: 'TEST-0001',
  text,
  report: report(doc_id),
});

// Two synthetic de-identified docs; bravo has two pages (form feed).
const DOC_A = doc(
  'aaaa000011112222',
  'On January 12, 2026 [CLAIMANT_001] reported the billing concern to [WITNESS_001].\fThe follow-up meeting confirmed receipt of the written complaint.'
);
const DOC_B = doc(
  'bbbb000011112222',
  '[EMPLOYER_001] ended the assignment on February 6, 2026 citing restructuring.'
);
const DOCS = [DOC_B, DOC_A]; // deliberately unsorted

const fact = (over: Record<string, unknown> = {}) => ({
  element: 'protected_activity',
  statement: 'The claimant reported a billing concern.',
  verbatim_quote: 'reported the billing concern',
  doc_id: 'aaaa000011112222',
  page: 1,
  char_start: 36,
  char_end: 64,
  directness: 'direct',
  ...over,
});

// Page 2 of DOC_A starts just past the form feed.
const P2_START = DOC_A.text.indexOf('\f') + 1;

describe('extraction spec assembly (deterministic)', () => {
  it('frames documents in doc_id order with page markers, byte-identically', () => {
    const a = buildExtractionSpec([DOC_B, DOC_A]);
    const b = buildExtractionSpec([DOC_A, DOC_B]);
    expect(a.user).toBe(b.user);
    expect(a.system).toBe(b.system);
    expect(JSON.stringify(a.tool)).toBe(JSON.stringify(b.tool));

    // Sorted order: aaaa… before bbbb…; page markers for the two-page doc.
    expect(a.user.indexOf('doc_id="aaaa000011112222"')).toBeLessThan(
      a.user.indexOf('doc_id="bbbb000011112222"')
    );
    expect(a.user).toContain('pages="2"');
    // Page markers advertise their char ranges (offset-fallback anchoring).
    expect(a.user).toContain('<page n="1" char_start="0"');
    expect(a.user).toContain(`<page n="2" char_start="${P2_START}"`);
  });

  it('injects the actual doc ids into the tool schema enum', () => {
    const spec = buildExtractionSpec(DOCS);
    const schema = JSON.stringify(spec.tool.inputSchema);
    expect(schema).toContain('aaaa000011112222');
    expect(schema).toContain('bbbb000011112222');
    expect(spec.tool.name).toBe('record_extraction');
  });

  it('buildEgressRequest carries the versioned prompt_ref and sorted docs', () => {
    const req = buildEgressRequest('TEST-0001', DOCS);
    expect(req.prompt_ref).toBe('six-element-extraction@1.4.0');
    expect(req.documents.map((d) => d.doc_id)).toEqual(['aaaa000011112222', 'bbbb000011112222']);
  });
});

describe('validator ladder', () => {
  it('locates an exact quote in the claimed page and computes offsets locally', () => {
    const { facts, dropped } = validateExtraction({ facts: [fact()] }, DOCS);
    expect(dropped).toEqual([]);
    expect(facts.length).toBe(1);
    const f = facts[0];
    expect(f.citation.page).toBe(1);
    expect(DOC_A.text.slice(f.citation.char_start, f.citation.char_end)).toBe(f.quote);
    expect(f.quote).toBe('reported the billing concern');
  });

  it('corrects a wrong page claim when the quote is found elsewhere in the doc', () => {
    const wrongPage = fact({
      verbatim_quote: 'confirmed receipt of the written complaint',
      page: 1, // actually on page 2
      element: 'employer_knowledge',
    });
    const { facts, dropped, validation_notes } = validateExtraction({ facts: [wrongPage] }, DOCS);
    expect(dropped).toEqual([]);
    expect(facts[0].citation.page).toBe(2);
    expect(validation_notes.some((n) => n.includes('page corrected 1→2'))).toBe(true);
  });

  it('recovers whitespace-mangled quotes and stores the ACTUAL document text', () => {
    const mangled = fact({ verbatim_quote: 'reported  the   billing\nconcern' });
    const { facts, dropped, validation_notes } = validateExtraction({ facts: [mangled] }, DOCS);
    expect(dropped).toEqual([]);
    expect(facts[0].quote).toBe('reported the billing concern');
    expect(DOC_A.text.slice(facts[0].citation.char_start, facts[0].citation.char_end)).toBe(
      facts[0].quote
    );
    expect(validation_notes.some((n) => n.includes('whitespace-normalized'))).toBe(true);
  });

  it('drops unlocatable quotes, unknown doc ids, bad enums, and oversize fields', () => {
    const { facts, dropped } = validateExtraction(
      {
        facts: [
          fact({ verbatim_quote: 'this text appears nowhere in any document', char_start: -1, char_end: -1 }),
          fact({ doc_id: 'ffff000000000000' }),
          fact({ element: 'vibes' }),
          fact({ directness: 'somewhat' }),
          fact({ statement: 'x'.repeat(500) }),
          fact({ verbatim_quote: 'x'.repeat(400) }),
          fact({ verbatim_quote: 'shor' }),
          fact({ page: 0 }),
        ],
      },
      DOCS
    );
    expect(facts).toEqual([]);
    expect(dropped.map((d) => d.reason)).toEqual([
      'quote_not_found',
      'unknown_doc_id',
      'schema_violation',
      'schema_violation',
      'statement_too_long',
      'quote_too_long',
      'schema_violation',
      'schema_violation',
    ]);
    // Drop details carry indexes/lengths only — never document text.
    for (const d of dropped) expect(d.detail).not.toContain('billing');
  });

  it('offset fallback: unlocatable quote with in-page offsets is accepted with the ACTUAL text', () => {
    const gibberish = fact({
      element: 'employer_knowledge',
      verbatim_quote: 'paraphrased text that never matches the page verbatim',
      page: 2,
      char_start: P2_START + 4,
      char_end: P2_START + 30,
    });
    const { facts, dropped, validation_notes } = validateExtraction({ facts: [gibberish] }, DOCS);
    expect(dropped).toEqual([]);
    expect(facts.length).toBe(1);
    // The stored quote is the real document text at the model's offsets —
    // hallucinated wording cannot enter the artifact.
    expect(facts[0].quote).toBe(DOC_A.text.slice(P2_START + 4, P2_START + 30));
    expect(facts[0].citation).toMatchObject({ page: 2, char_start: P2_START + 4, char_end: P2_START + 30 });
    expect(validation_notes.some((n) => n.includes('offset-verified'))).toBe(true);
  });

  it('offset fallback: offsets outside the claimed page are still dropped', () => {
    const wrongPage = fact({
      verbatim_quote: 'paraphrased text that never matches the page verbatim',
      page: 2,
      char_start: 4, // page 1 territory, page 2 claimed
      char_end: 30,
    });
    const { facts, dropped } = validateExtraction({ facts: [wrongPage] }, DOCS);
    expect(facts).toEqual([]);
    expect(dropped[0].reason).toBe('quote_not_found');
  });

  it('offset fallback: absurdly wide offset spans are rejected', () => {
    const wide = fact({
      verbatim_quote: 'paraphrased text that never matches the page verbatim',
      page: 1,
      char_start: 0,
      char_end: 700, // > QUOTE_MAX * 2 — but also beyond page 1; use in-page doc
      doc_id: 'bbbb000011112222',
    });
    const { dropped } = validateExtraction({ facts: [wide] }, [DOC_B]);
    expect(['quote_too_long', 'quote_not_found']).toContain(dropped[0].reason);
  });

  it('rejects quotes that span a page boundary', () => {
    const spanning = fact({
      // Substring crossing the form feed between DOC_A pages.
      verbatim_quote: '[WITNESS_001].\fThe follow-up meeting',
    });
    const { facts, dropped } = validateExtraction({ facts: [spanning] }, DOCS);
    expect(facts).toEqual([]);
    expect(dropped[0].reason).toBe('schema_violation');
    expect(dropped[0].detail).toContain('spans pages');
  });

  it('de-duplicates identical (element, doc, offsets) facts', () => {
    const { facts, dropped } = validateExtraction({ facts: [fact(), fact()] }, DOCS);
    expect(facts.length).toBe(1);
    expect(dropped.length).toBe(1);
    expect(dropped[0].reason).toBe('duplicate');
  });

  it('produces canonical order regardless of model ordering (byte-stable)', () => {
    const factsIn = [
      fact({
        element: 'adverse_action',
        doc_id: 'bbbb000011112222',
        verbatim_quote: 'ended the assignment on February 6, 2026',
        statement: 'The assignment ended.',
      }),
      fact({
        element: 'employer_knowledge',
        verbatim_quote: 'confirmed receipt of the written complaint',
        page: 2,
        statement: 'Receipt of the complaint was confirmed.',
      }),
      fact(),
    ];
    const forward = validateExtraction({ facts: factsIn }, DOCS);
    const backward = validateExtraction({ facts: [...factsIn].reverse() }, DOCS);
    expect(JSON.stringify(forward.facts)).toBe(JSON.stringify(backward.facts));
    expect(canonicalFactsSha256(forward.facts)).toBe(canonicalFactsSha256(backward.facts));
    expect(forward.facts.map((f) => f.element)).toEqual([
      'protected_activity',
      'employer_knowledge',
      'adverse_action',
    ]);
  });

  it('fails conservatively when the tool input has no facts array', () => {
    const out = validateExtraction({ answer: 42 }, DOCS);
    expect(out.facts).toEqual([]);
    expect(out.dropped[0].reason).toBe('schema_violation');
  });
});
