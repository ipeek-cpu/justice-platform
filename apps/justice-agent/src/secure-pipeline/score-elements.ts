// ─── Deterministic six-element scoring (D4) ──────────────────────────────────
//
// A pure function from a validated extraction artifact to element
// determinations and a case tier. No I/O, no clock, no model — running it
// twice on the same artifact yields byte-identical output, and the
// determinism acceptance test (A3) compares exactly these bytes.
//
// Rubric r1.0.0-d4 (bump RUBRIC_VERSION on ANY behavioral change):
//
//   Merit elements (5): scored on the EXISTENCE of qualifying facts, never on
//   their count — ≥1 verified direct fact → 'true'; else ≥1 circumstantial →
//   'partial'; else 'false'. Adding more facts of a directness that is
//   already present can never change a merit score (the never-inflate rule:
//   more/better documents may raise evidence quality and substantiation, but
//   never the merit elements themselves).
//
//   evidence_quality: computed locally from record-level signals, 0–8 points:
//     A. corroboration — distinct docs cited by merit facts (≥3→3, 2→2, 1→1)
//     B. directness coverage — merit elements with ≥1 direct fact
//        (4–5→3, 3→2, 1–2→1)
//     C. extraction hygiene — zero dropped facts and zero page corrections (+1)
//     D. source fidelity — no cited page has OCR confidence < 0.80 (+1)
//   ≥6 → 'true'; 3–5 → 'partial'; ≤2 → 'false'.
//   Model-asserted evidence_quality FACTS score zero points — they only
//   supply the citation — so model judgment can never leak into scoring.
//
//   Tier (mirrors WS7 computeViability, case-package-engine.ts): trueCount
//   across all six elements ≥5 → 'strong'; ≥3 → 'solid'; else 'long_shot'.
//   viability_score = min(round((true*15 + partial*8) / 90 * 100), 100).

import type {
  CaseDeterminations,
  ElementDetermination,
  ElementKey,
  ExtractionArtifact,
  FactCitation,
  MeritElement,
  PageProvenance,
  VerifiedFact,
} from '@justice/shared-types';
import { canonicalFactsSha256, ELEMENT_ORDER } from './extraction';

export const RUBRIC_VERSION = 'r1.0.0-d4';

const MERIT_ELEMENTS = ELEMENT_ORDER.filter((e): e is MeritElement => e !== 'evidence_quality');

const OCR_FIDELITY_MIN = 0.8;

export interface DocProvenance {
  doc_id: string;
  pages: PageProvenance[];
}

function citationRef(c: FactCitation): string {
  return `${c.doc_id} p${c.page} ${c.char_start}-${c.char_end}`;
}

function scoreMeritElement(facts: VerifiedFact[], element: MeritElement): ElementDetermination {
  const qualifying = facts.filter((f) => f.element === element);
  const direct = qualifying.filter((f) => f.directness === 'direct');
  const circumstantial = qualifying.filter((f) => f.directness === 'circumstantial');

  if (qualifying.length === 0) {
    return { score: 'false', basis: 'no qualifying facts extracted', citation: null };
  }
  // Facts arrive in canonical order; the primary citation is the first fact
  // of the strongest directness present — existence, not count, sets the score.
  const primary = direct[0] ?? circumstantial[0];
  return {
    score: direct.length > 0 ? 'true' : 'partial',
    basis: `${direct.length} direct, ${circumstantial.length} circumstantial fact(s); primary: ${citationRef(primary.citation)}`,
    citation: primary.citation,
  };
}

function scoreEvidenceQuality(
  artifact: ExtractionArtifact,
  provenance: DocProvenance[],
  meritDeterminations: Record<MeritElement, ElementDetermination>
): ElementDetermination {
  const meritFacts = artifact.facts.filter((f) => f.element !== 'evidence_quality');

  // A. corroboration — distinct documents cited by merit facts.
  const citedDocs = new Set(meritFacts.map((f) => f.citation.doc_id)).size;
  const a = citedDocs >= 3 ? 3 : citedDocs;

  // B. directness coverage — merit elements with at least one direct fact.
  const directElements = new Set(
    meritFacts.filter((f) => f.directness === 'direct').map((f) => f.element)
  ).size;
  const b = directElements >= 4 ? 3 : directElements === 3 ? 2 : directElements >= 1 ? 1 : 0;

  // C. extraction hygiene — clean structured output, no relocated citations.
  const pageCorrections = artifact.validation_notes.filter((n) => n.includes('page corrected'));
  const c = artifact.dropped.length === 0 && pageCorrections.length === 0 ? 1 : 0;

  // D. source fidelity — no verified fact cites a low-confidence OCR page.
  const confidenceByPage = new Map<string, number>();
  for (const doc of provenance) {
    for (const page of doc.pages) {
      if (page.ocr_confidence !== undefined) {
        confidenceByPage.set(`${doc.doc_id}|${page.page}`, page.ocr_confidence);
      }
    }
  }
  const lowConfCited = artifact.facts.some((f) => {
    const conf = confidenceByPage.get(`${f.citation.doc_id}|${f.citation.page}`);
    return conf !== undefined && conf < OCR_FIDELITY_MIN;
  });
  const d = lowConfCited ? 0 : 1;

  const points = a + b + c + d;
  const score = points >= 6 ? 'true' : points >= 3 ? 'partial' : 'false';

  // Citation: the first model-cited evidence_quality fact if any; else the
  // first merit citation; else none. (eq facts carry no points either way.)
  const eqFact = artifact.facts.find((f) => f.element === 'evidence_quality');
  const meritCitation =
    MERIT_ELEMENTS.map((e) => meritDeterminations[e].citation).find((x) => x !== null) ?? null;
  const citation = eqFact?.citation ?? meritCitation;

  return {
    score,
    basis: `points ${points}/8 (corroboration ${a}/3, directness ${b}/3, hygiene ${c}/1, fidelity ${d}/1)`,
    citation,
  };
}

/**
 * artifact + per-page provenance in → determinations + tier out. Pure.
 */
export function scoreElements(
  artifact: ExtractionArtifact,
  provenance: DocProvenance[]
): CaseDeterminations {
  const merit = {} as Record<MeritElement, ElementDetermination>;
  for (const element of MERIT_ELEMENTS) {
    merit[element] = scoreMeritElement(artifact.facts, element);
  }

  // Elements assembled in ELEMENT_ORDER — insertion order IS the byte order.
  const elements = {} as Record<ElementKey, ElementDetermination>;
  for (const element of MERIT_ELEMENTS) elements[element] = merit[element];
  elements.evidence_quality = scoreEvidenceQuality(artifact, provenance, merit);

  const values = Object.values(elements);
  const true_count = values.filter((e) => e.score === 'true').length;
  const partial_count = values.filter((e) => e.score === 'partial').length;
  const viability_score = Math.min(
    Math.round(((true_count * 15 + partial_count * 8) / 90) * 100),
    100
  );
  const tier = true_count >= 5 ? 'strong' : true_count >= 3 ? 'solid' : 'long_shot';

  return {
    schema_version: 'determinations@1',
    rubric_version: RUBRIC_VERSION,
    case_id: artifact.case_id,
    extraction_payload_sha256: artifact.payload_sha256,
    facts_sha256: canonicalFactsSha256(artifact.facts),
    elements,
    true_count,
    partial_count,
    viability_score,
    tier,
  };
}

/**
 * The determinism-compared bytes: construction-order keys, two-space indent,
 * trailing newline, and — by construction — no timestamps anywhere.
 */
export function serializeDeterminations(d: CaseDeterminations): string {
  return JSON.stringify(d, null, 2) + '\n';
}
