// ─── Case law (D5) — CourtListener light, verified, via the gateway ──────────
//
// Builds statute/doctrine-only queries (NEVER case facts, NEVER tokens), runs
// them through the gateway's fail-closed searchCaseLaw door, and verifies each
// returned precedent programmatically — a result with no citation or no case
// name is a dead/mismatched cite and is rejected. When the live door is
// unavailable, falls back to the repo's hand-verified real-citation set
// (source: 'fallback') so we never hallucinate a citation. This module has no
// network of its own; it only calls the gateway.

import type { StatuteRanking, VerifiedPrecedent } from '@justice/shared-types';
import { FALLBACK_CASES } from '@justice/knowledge-base';
import { searchCaseLaw, type CaseLawFetchOptions } from './egress-gateway';

const MAX_PER_STATUTE = 2;
/** Rank tiers we bother fetching case law for (primary + secondary). */
const FETCH_TIERS: ReadonlySet<StatuteRanking['tier']> = new Set(['primary', 'secondary']);

/** Doctrine query for a statute — citation + category term only. Deterministic. */
export function buildStatuteQuery(statute: StatuteRanking): Record<string, string> {
  return {
    q: `${statute.citation} retaliation employee`.replace(/\s+/g, ' ').trim(),
    type: 'o', // opinions
    order_by: 'score desc',
  };
}

interface CourtListenerResult {
  caseName?: string;
  citation?: unknown; // v4: string[] or objects
  court?: string;
  cluster_id?: number;
}

function firstCitationString(citation: unknown): string | null {
  if (typeof citation === 'string' && citation.trim()) return citation.trim();
  if (Array.isArray(citation)) {
    for (const c of citation) {
      if (typeof c === 'string' && c.trim()) return c.trim();
      if (c && typeof c === 'object' && typeof (c as { cite?: unknown }).cite === 'string') {
        const cite = (c as { cite: string }).cite.trim();
        if (cite) return cite;
      }
    }
  }
  return null;
}

/**
 * Programmatic cite verification: keep only results that carry BOTH a
 * non-empty citation and a case name (reject dead/mismatched cites). Returns
 * up to MAX_PER_STATUTE, in the order CourtListener ranked them.
 */
export function verifyCourtListenerResults(body: unknown): VerifiedPrecedent[] {
  const results = (body as { results?: CourtListenerResult[] })?.results ?? [];
  const out: VerifiedPrecedent[] = [];
  for (const r of results) {
    const citation = firstCitationString(r.citation);
    const caseName = typeof r.caseName === 'string' ? r.caseName.trim() : '';
    if (!citation || !caseName) continue; // dead / mismatched → reject
    out.push({
      case_name: caseName,
      citation,
      court: typeof r.court === 'string' && r.court ? r.court : 'court unspecified',
      relevance: 'Programmatically-verified CourtListener opinion responsive to the statute query.',
      ...(typeof r.cluster_id === 'number' ? { cluster_id: r.cluster_id } : {}),
      source: 'courtlistener',
    });
    if (out.length >= MAX_PER_STATUTE) break;
  }
  return out;
}

/** Real-citation fallback from the KB, tagged by statute citation/category. */
export function fallbackPrecedents(statute: StatuteRanking): VerifiedPrecedent[] {
  const needle = [statute.citation.toLowerCase(), statute.id.replace(/-/g, ' ')];
  return FALLBACK_CASES.filter((c) =>
    c.tags.some((tag) => needle.some((n) => n.includes(tag) || tag.includes(n)))
  )
    .slice(0, MAX_PER_STATUTE)
    .map((c) => ({
      case_name: c.caseName,
      citation: c.citation,
      court: c.court,
      relevance: c.holding.length > 140 ? c.holding.slice(0, 137) + '…' : c.holding,
      source: 'fallback' as const,
    }));
}

export interface FetchPrecedentsResult {
  byStatuteId: Record<string, VerifiedPrecedent[]>;
  /** Provenance counts for the report. */
  stats: { queried: number; live_cites: number; fallback_cites: number; blocked: number };
}

/**
 * Fetch + verify precedents for the primary/secondary statutes. Each query
 * goes through the gateway (scanned fail-closed). On a transport failure the
 * statute falls back to the verified KB set; a BLOCK propagates (a blocked
 * case-law query is an operator error worth surfacing, not swallowing).
 */
export async function fetchPrecedents(
  statutes: StatuteRanking[],
  fetchOpts: CaseLawFetchOptions
): Promise<FetchPrecedentsResult> {
  const byStatuteId: Record<string, VerifiedPrecedent[]> = {};
  const stats = { queried: 0, live_cites: 0, fallback_cites: 0, blocked: 0 };

  for (const s of statutes) {
    if (!FETCH_TIERS.has(s.tier)) continue;
    stats.queried += 1;
    try {
      const res = await searchCaseLaw(buildStatuteQuery(s), fetchOpts);
      const verified = verifyCourtListenerResults(res.body);
      if (verified.length > 0) {
        byStatuteId[s.id] = verified;
        stats.live_cites += verified.length;
        continue;
      }
      const fb = fallbackPrecedents(s);
      byStatuteId[s.id] = fb;
      stats.fallback_cites += fb.length;
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: string }).code === 'EGRESS_BLOCKED') {
        stats.blocked += 1;
        throw err; // a blocked doctrine query means a leak was attempted — do not swallow
      }
      const fb = fallbackPrecedents(s);
      byStatuteId[s.id] = fb;
      stats.fallback_cites += fb.length;
    }
  }
  return { byStatuteId, stats };
}
