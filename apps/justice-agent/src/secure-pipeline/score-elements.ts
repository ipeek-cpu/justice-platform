// ─── Deterministic six-element scoring (D4) ──────────────────────────────────
//
// A pure function from a validated extraction artifact to element
// determinations and a case tier. No I/O, no clock, no model — running it
// twice on the same artifact yields byte-identical output, and the
// determinism acceptance test (A3) compares exactly these bytes.
//
// Rubric r1.1.0-d4 (bump RUBRIC_VERSION on ANY behavioral change):
//
//   Merit elements (5): scored on the EXISTENCE of qualifying facts, never on
//   their count — ≥1 verified direct fact → 'true'; else ≥1 circumstantial →
//   'partial'; else 'false'. Adding more facts of a directness that is
//   already present can never change a merit score (the never-inflate rule:
//   more/better documents may raise evidence quality and substantiation, but
//   never the merit elements themselves).
//
//   Every determination surface (score, basis, citation) is a function of
//   STABLE features only — existence and primary citations — never of raw
//   fact counts, which jitter benignly between temperature-0 runs (r1.1.0
//   change: count-bearing basis strings and raw-fact-set signals broke the
//   A3 byte comparison while scores were already stable).
//
//   Determination citations are PAGE-GRANULAR (r1.5.0): the primary evidence
//   is cited as the earliest PAGE carrying qualifying facts for the element
//   (char offsets = that page's bounds in the deid text). Page bounds are a
//   property of the document; empirically, temperature-0 runs disagree only
//   about which of two adjacent borderline LINES qualifies — never about the
//   page the element's evidence starts on — so page granularity absorbs the
//   residual provider jitter that line-level citations could not (r1.2.0 line
//   snapping was tried first and still flapped). Exact quote-level pinpoints
//   remain in the artifact's facts for every extracted fact.
//
//   evidence_quality: computed locally from determination-level signals,
//   0–7 points:
//     A. corroboration — distinct docs among the merit PRIMARY citations
//        (≥3→3, 2→2, 1→1, 0→0)
//     B. directness coverage — merit elements scored 'true' (i.e. with a
//        direct primary) (4–5→3, 3→2, 1–2→1, 0→0)
//     D. source fidelity — no merit primary citation sits on a page with
//        OCR confidence < 0.80 (+1)
//   ≥5 → 'true'; 3–4 → 'partial'; ≤2 → 'false'.
//   Model-asserted evidence_quality FACTS score zero points and supply no
//   citation (the eq citation is the first merit primary) — model judgment
//   can never leak into scoring. Extraction hygiene (dropped facts, page
//   corrections) is reported in the artifact and run-meta, not scored: it
//   measures provider noise, not case evidence.
//
//   Tier (mirrors WS7 computeViability, case-package-engine.ts): trueCount
//   across all six elements ≥5 → 'strong'; ≥3 → 'solid'; else 'long_shot'.
//   viability_score = min(round((true*15 + partial*8) / 90 * 100), 100).

import type {
  CaseDeterminations,
  DeidentifiedDocument,
  ElementDetermination,
  ElementKey,
  ExtractionArtifact,
  FactCitation,
  MeritElement,
  PageProvenance,
  VerifiedFact,
} from '@justice/shared-types';
import { ELEMENT_ORDER } from './extraction';

export const RUBRIC_VERSION = 'r1.5.0-d4';

const MERIT_ELEMENTS = ELEMENT_ORDER.filter((e): e is MeritElement => e !== 'evidence_quality');

const OCR_FIDELITY_MIN = 0.8;

export interface DocProvenance {
  doc_id: string;
  pages: PageProvenance[];
}

function citationRef(c: FactCitation): string {
  return `${c.doc_id} p${c.page} ${c.char_start}-${c.char_end}`;
}

/**
 * Page-granular citation for a fact: the bounds of the deid-text page the
 * fact's quote sits on (pages are '\f'-separated; the fact's page number was
 * computed locally by the validator). Page bounds belong to the DOCUMENT, not
 * to the run — the A3 stability anchor for citations.
 */
function pageCitation(fact: VerifiedFact, docText: string): FactCitation {
  const pages = docText.split('\f');
  const idx = Math.min(Math.max(fact.citation.page - 1, 0), pages.length - 1);
  let start = 0;
  for (let k = 0; k < idx; k++) start += pages[k].length + 1; // +1 for the form feed
  return {
    doc_id: fact.citation.doc_id,
    page: idx + 1,
    char_start: start,
    char_end: start + pages[idx].length,
  };
}

interface SnappedFact {
  fact: VerifiedFact;
  snapped: FactCitation;
}

function snapAll(facts: VerifiedFact[], docsById: Map<string, string>): SnappedFact[] {
  return facts.map((fact) => ({
    fact,
    snapped: pageCitation(fact, docsById.get(fact.citation.doc_id) ?? ''),
  }));
}

/** Earliest by (doc, page) — stable under same-page borderline-line jitter. */
function bySnappedPosition(a: SnappedFact, b: SnappedFact): number {
  return a.snapped.doc_id.localeCompare(b.snapped.doc_id) || a.snapped.page - b.snapped.page;
}

function scoreMeritElement(snapped: SnappedFact[], element: MeritElement): ElementDetermination {
  const qualifying = snapped.filter((s) => s.fact.element === element).sort(bySnappedPosition);
  const hasDirect = qualifying.some((s) => s.fact.directness === 'direct');

  if (qualifying.length === 0) {
    return { score: 'false', basis: 'no qualifying facts extracted', citation: null };
  }
  // Existence of DIRECT support sets the score (stable), while the citation
  // anchors to the element's EARLIEST evidence line regardless of directness
  // label — directness labels on borderline facts jitter between runs (A3),
  // where-the-evidence-starts does not.
  const primary = qualifying[0].snapped;
  return hasDirect
    ? {
        score: 'true',
        basis: `direct evidence; earliest evidence: ${citationRef(primary)}`,
        citation: primary,
      }
    : {
        score: 'partial',
        basis: `circumstantial evidence only; earliest evidence: ${citationRef(primary)}`,
        citation: primary,
      };
}

function scoreEvidenceQuality(
  provenance: DocProvenance[],
  meritDeterminations: Record<MeritElement, ElementDetermination>
): ElementDetermination {
  const primaries = MERIT_ELEMENTS.map((e) => meritDeterminations[e].citation).filter(
    (c): c is NonNullable<typeof c> => c !== null
  );

  // A. corroboration — distinct documents among the merit primary citations.
  const citedDocs = new Set(primaries.map((c) => c.doc_id)).size;
  const a = citedDocs >= 3 ? 3 : citedDocs;

  // B. directness coverage — merit elements whose primary is direct (score true).
  const directElements = MERIT_ELEMENTS.filter(
    (e) => meritDeterminations[e].score === 'true'
  ).length;
  const b = directElements >= 4 ? 3 : directElements === 3 ? 2 : directElements >= 1 ? 1 : 0;

  // D. source fidelity — no merit primary sits on a low-confidence OCR page.
  const confidenceByPage = new Map<string, number>();
  for (const doc of provenance) {
    for (const page of doc.pages) {
      if (page.ocr_confidence !== undefined) {
        confidenceByPage.set(`${doc.doc_id}|${page.page}`, page.ocr_confidence);
      }
    }
  }
  const lowConfCited = primaries.some((c) => {
    const conf = confidenceByPage.get(`${c.doc_id}|${c.page}`);
    return conf !== undefined && conf < OCR_FIDELITY_MIN;
  });
  const d = lowConfCited ? 0 : 1;

  const points = a + b + d;
  const score = points >= 5 ? 'true' : points >= 3 ? 'partial' : 'false';

  return {
    score,
    basis: `points ${points}/7 (corroboration ${a}/3, directness ${b}/3, fidelity ${d}/1)`,
    citation: primaries[0] ?? null,
  };
}

/**
 * artifact + per-page provenance + deid docs in → determinations + tier out.
 * Pure (the docs supply the line structure for citation snapping).
 */
export function scoreElements(
  artifact: ExtractionArtifact,
  provenance: DocProvenance[],
  docs: DeidentifiedDocument[]
): CaseDeterminations {
  const docsById = new Map(docs.map((d) => [d.doc_id, d.text]));
  const snapped = snapAll(artifact.facts, docsById);

  const merit = {} as Record<MeritElement, ElementDetermination>;
  for (const element of MERIT_ELEMENTS) {
    merit[element] = scoreMeritElement(snapped, element);
  }

  // Elements assembled in ELEMENT_ORDER — insertion order IS the byte order.
  const elements = {} as Record<ElementKey, ElementDetermination>;
  for (const element of MERIT_ELEMENTS) elements[element] = merit[element];
  elements.evidence_quality = scoreEvidenceQuality(provenance, merit);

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
