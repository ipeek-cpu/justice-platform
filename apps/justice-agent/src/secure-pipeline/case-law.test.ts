// ─── Case-law verification tests (D5, offline) ───────────────────────────────

import { describe, expect, it } from 'vitest';
import type { StatuteRanking } from '@justice/shared-types';
import { buildStatuteQuery, verifyCourtListenerResults, fallbackPrecedents } from './case-law';

const statute = (over: Partial<StatuteRanking> = {}): StatuteRanking => ({
  id: 'illinois-whistleblower-act',
  name: 'Illinois Whistleblower Act',
  citation: '740 ILCS 174',
  tier: 'primary',
  score: 70,
  applicability: [],
  fee_shifting: true,
  precedents: [],
  ...over,
});

describe('query building (statute/doctrine terms only)', () => {
  it('produces a citation+doctrine query with no case facts', () => {
    const q = buildStatuteQuery(statute());
    expect(q.q).toBe('740 ILCS 174 retaliation employee');
    expect(q.type).toBe('o');
  });
});

describe('CourtListener cite verification (reject dead/mismatched)', () => {
  it('keeps results with a citation AND a case name', () => {
    const body = {
      results: [
        { caseName: 'Doe v. Roe', citation: ['2020 IL 123456'], court: 'Illinois Supreme Court', cluster_id: 42 },
        { caseName: 'Smith v. Co', citation: [{ cite: '123 F.3d 45' }], court: '7th Cir.' },
      ],
    };
    const out = verifyCourtListenerResults(body);
    expect(out.length).toBe(2);
    expect(out[0]).toMatchObject({ case_name: 'Doe v. Roe', citation: '2020 IL 123456', cluster_id: 42, source: 'courtlistener' });
  });

  it('rejects results missing a citation or a case name', () => {
    const body = {
      results: [
        { caseName: 'No Cite Case', citation: [] },
        { caseName: '', citation: ['2020 IL 1'] },
        { citation: ['2019 IL 9'] },
        { caseName: 'Good v. Case', citation: ['548 U.S. 53'], court: 'SCOTUS' },
      ],
    };
    const out = verifyCourtListenerResults(body);
    expect(out.length).toBe(1);
    expect(out[0].case_name).toBe('Good v. Case');
  });

  it('caps at two precedents per statute', () => {
    const body = { results: Array.from({ length: 5 }, (_, i) => ({ caseName: `C${i}`, citation: [`cite${i}`] })) };
    expect(verifyCourtListenerResults(body).length).toBe(2);
  });

  it('empty / malformed bodies yield no precedents (never invents a cite)', () => {
    expect(verifyCourtListenerResults(null)).toEqual([]);
    expect(verifyCourtListenerResults({})).toEqual([]);
    expect(verifyCourtListenerResults({ results: 'nope' })).toEqual([]);
  });
});

describe('fallback precedents (real KB citations)', () => {
  it('returns verified real cites tagged source:fallback', () => {
    const fb = fallbackPrecedents(statute());
    expect(fb.length).toBeGreaterThan(0);
    for (const p of fb) {
      expect(p.source).toBe('fallback');
      expect(p.citation.length).toBeGreaterThan(3);
      expect(p.case_name.length).toBeGreaterThan(0);
    }
  });
});
