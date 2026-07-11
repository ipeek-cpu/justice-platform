// ─── Outreach drafter tests (D5, offline) ────────────────────────────────────

import { describe, expect, it } from 'vitest';
import type { CasePackageV2 } from '@justice/shared-types';
import {
  buildDraft,
  buildOutreachSpec,
  buildPersonalization,
  outreachToolInputWellFormed,
  sweepProhibited,
  OutreachDraftError,
  type AttorneyRecord,
} from './outreach-drafter';

const pkg: CasePackageV2 = {
  schema_version: 'package@1',
  template_version: 'case-package@1.0.0',
  case_id: 'TEST-0001',
  source_run: {
    cold_record_sha256: 'c'.repeat(64),
    extraction_payload_sha256: 'f'.repeat(64),
    model_id: 'test-model',
    prompt_ref: 'six-element-extraction@1.4.0',
    rubric_version: 'r1.5.0-d4',
  },
  tier: 'strong',
  viability_score: 92,
  risk_banner: 'Strong, with a causation gap requiring discovery. Merit gaps: causal connection is only partially supported.',
  situation_summary: 'The client reported violations to HR. The client was later terminated.',
  scorecard: [
    { element: 'protected_activity', score: 'true', basis: 'direct evidence', citation: { doc_id: 'a', page: 1, char_start: 0, char_end: 9 }, is_merit: true },
    { element: 'employer_knowledge', score: 'true', basis: 'HR acknowledged', citation: { doc_id: 'a', page: 2, char_start: 0, char_end: 9 }, is_merit: true },
    { element: 'adverse_action', score: 'true', basis: 'termination on record', citation: { doc_id: 'b', page: 1, char_start: 0, char_end: 9 }, is_merit: true },
    { element: 'causal_connection', score: 'partial', basis: 'circumstantial timing', citation: { doc_id: 'b', page: 1, char_start: 0, char_end: 9 }, is_merit: true },
    { element: 'calculable_damages', score: 'true', basis: 'W-2 basis', citation: { doc_id: 'b', page: 1, char_start: 0, char_end: 9 }, is_merit: true },
    { element: 'evidence_quality', score: 'true', basis: 'corroborated', citation: null, is_merit: false },
  ],
  statutes: [
    { id: 'illinois-whistleblower-act', name: 'Illinois Whistleblower Act', citation: '740 ILCS 174', tier: 'primary', score: 70, applicability: [], fee_shifting: true, precedents: [] },
    { id: 'dodd-frank-922', name: 'Dodd-Frank §922', citation: '15 U.S.C. § 78u-6(h)', tier: 'possible', score: 10, applicability: [], fee_shifting: true, attorney_review_pending: true, precedents: [] },
  ],
  context_assumptions: [],
  damages: { calculable: 'true', basis: 'W-2 basis', figures_on_record: ['$4,810', '$14,870.28'], fee_shifting_statutes: ['740 ILCS 174'], note: 'figures on record' },
  arguing_points: [],
  risk_flags: [],
  evidence_inventory: { have: [], missing: [], obtainable: [] },
  recommended_options: [],
  disclaimer: 'educational only',
  generated_at: '2026-07-11T12:00:00.000Z',
};

const attorney: AttorneyRecord = {
  id: 'att-123',
  firstName: 'Jordan',
  lastName: 'Rivera',
  firmName: 'Rivera Employment Law',
  state: 'IL',
  practiceAreas: ['employment', 'whistleblower retaliation'],
  statutesReferenced: ['740 ILCS 174'],
  contingencyFee: true,
  federalCourtExp: true,
  seventhCircuitExp: true,
  whistleblowerScore: 88,
};

describe('prohibited-content sweep', () => {
  it('flags outcome guarantees', () => {
    for (const bad of ['We will win this case', 'a total slam dunk', 'victory is guaranteed', "they can't lose"]) {
      expect(sweepProhibited(bad).clean).toBe(false);
    }
  });

  it('flags fee terms but NOT the damages range', () => {
    expect(sweepProhibited('our fee split would be standard').clean).toBe(false);
    expect(sweepProhibited('a 40% contingency fee').clean).toBe(false);
    expect(sweepProhibited('proposed retainer of $5,000').clean).toBe(false);
    // Damages figures and the attorney's own contingency practice are allowed.
    expect(sweepProhibited('documented losses of $4,810–$14,870.28').clean).toBe(true);
    expect(sweepProhibited('your contingency-based practice fits this matter').clean).toBe(true);
  });

  it('flags pressure language', () => {
    for (const bad of ['please act now', 'this is a limited-time opportunity', 'respond immediately']) {
      expect(sweepProhibited(bad).clean).toBe(false);
    }
  });

  it('passes a clean firm-to-firm paragraph', () => {
    const good =
      'I am referring an Illinois whistleblower matter with strong documentary support. ' +
      'Protected activity, employer knowledge, and termination are all established on the record; ' +
      'causation is currently circumstantial and would need development in discovery. ' +
      'Documented losses run $4,810–$14,870.28. Your practice references 740 ILCS 174, which is in play here. ' +
      'The full de-identified package is available on your acceptance.';
    expect(sweepProhibited(good).clean).toBe(true);
  });
});

describe('personalization (factual, from CRM)', () => {
  it('prefers a statute match when present', () => {
    expect(buildPersonalization(pkg, attorney)).toContain('740 ILCS 174');
  });

  it('falls back to Seventh Circuit experience for federal posture', () => {
    const fed = { ...pkg, statutes: [{ ...pkg.statutes[1], tier: 'primary' as const }] };
    const att = { ...attorney, statutesReferenced: [] };
    expect(buildPersonalization(fed, att)).toMatch(/Seventh Circuit/);
  });

  it('never contains flattery adjectives', () => {
    const p = buildPersonalization(pkg, attorney);
    expect(p).not.toMatch(/\b(excellent|amazing|renowned|best|premier|outstanding)\b/i);
  });
});

describe('spec building', () => {
  it('embeds constraints and the damages range; forces the draft tool', () => {
    const spec = buildOutreachSpec(pkg, attorney);
    expect(spec.system).toMatch(/UNDER 250 words/);
    expect(spec.system).toMatch(/PROHIBITED/);
    expect(spec.user).toContain('$4,810');
    expect(spec.tool.name).toBe('record_outreach_draft');
  });
});

describe('buildDraft validation + sweep enforcement', () => {
  const base = { caseId: 'TEST-0001', attorneyId: 'att-123', modelId: 'm', generatedAt: 'T' };

  it('builds a clean draft record', () => {
    const d = buildDraft({
      ...base,
      toolInput: { subject: 'Referral: IL whistleblower matter', body: 'Established elements on record. Losses $4,810–$14,870.28. Package available on acceptance.' },
    });
    expect(d.sweep.clean).toBe(true);
    expect(d.watermark).toMatch(/NOT FOR SENDING/);
    expect(d.prompt_ref).toBe('attorney-outreach@1.0.0');
  });

  it('rejects a draft that contains a guarantee', () => {
    expect(() =>
      buildDraft({ ...base, toolInput: { subject: 'We will win', body: 'guaranteed recovery' } })
    ).toThrow(OutreachDraftError);
  });

  it('rejects a draft that mentions a fee split', () => {
    expect(() =>
      buildDraft({ ...base, toolInput: { subject: 'Referral', body: 'our fee split is 40%' } })
    ).toThrow(/sweep failed/);
  });

  it('rejects an over-length body', () => {
    const long = Array.from({ length: 300 }, () => 'word').join(' ');
    expect(() => buildDraft({ ...base, toolInput: { subject: 'x', body: long } })).toThrow(/250 words/);
  });

  it('rejects malformed tool input', () => {
    expect(outreachToolInputWellFormed({ subject: '', body: 'x' })).toBe(false);
    expect(outreachToolInputWellFormed({ body: 'x' })).toBe(false);
    expect(() => buildDraft({ ...base, toolInput: null })).toThrow();
  });
});
