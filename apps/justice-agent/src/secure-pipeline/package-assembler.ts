// ─── Case Package Assembler (D5) — deterministic, from stamped artifacts ─────
//
// Pure module. Same stamped-run artifacts in → byte-identical package out
// (modulo the injected generated_at). No network, no env, no clock of its own.
// Case law is fetched through the gateway by the RUNNER and passed in already
// verified; the assembler never touches the network.
//
// Custody guarantees enforced here:
//   - Documents are referenced by doc_id (16-hex) ONLY. Raw file names (which
//     can carry PII — e.g. an employer name) are never copied into a package.
//   - The package is de-identified: it carries [CLAIMANT_001]-style tokens and
//     merit content (dates, amounts) only. The runner re-scans the render.
//
// Honest-presentation rule (§3): any FALSE or PARTIAL merit element produces a
// prominent risk_banner that renders directly under the tier line — a Strong
// tier with a causation gap must read as "Strong, with a causation gap
// requiring discovery," never as an unqualified Strong.

import type {
  CaseDeterminations,
  CasePackageV2,
  CitationChip,
  ElementKey,
  ExtractionArtifact,
  ScorecardRow,
  StatuteRanking,
  VerifiedFact,
  VerifiedPrecedent,
} from '@justice/shared-types';
import { ALL_STATUTES, type Statute } from '@justice/knowledge-base';

export const TEMPLATE_VERSION = 'case-package@1.0.0';

const MERIT_ELEMENTS: readonly ElementKey[] = [
  'protected_activity',
  'employer_knowledge',
  'adverse_action',
  'causal_connection',
  'calculable_damages',
] as const;

const ELEMENT_LABELS: Record<ElementKey, string> = {
  protected_activity: 'Protected activity',
  employer_knowledge: 'Employer knowledge',
  adverse_action: 'Adverse action',
  causal_connection: 'Causal connection',
  calculable_damages: 'Calculable damages',
  evidence_quality: 'Evidence quality',
};

export class PackageAssemblyError extends Error {
  readonly code = 'PACKAGE_ASSEMBLY';
  constructor(message: string) {
    super(message);
    this.name = 'PackageAssemblyError';
  }
}

/** Per-document metadata carried in from custody.json — NO file names. */
export interface DocMeta {
  doc_id: string;
  pages: { page: number; ocr_confidence?: number }[];
}

export interface AssembleInput {
  determinations: CaseDeterminations;
  artifact: ExtractionArtifact;
  docMeta: DocMeta[];
  /** Verified precedents keyed by statute id (fetched via the gateway upstream). */
  precedentsByStatuteId: Record<string, VerifiedPrecedent[]>;
  coldRecordSha256: string;
  /** The ONLY volatile field — injected so the rest is byte-stable. */
  generatedAt: string;
}

// ─── §2 citation resolution (build fails on an unresolvable citation) ────────

function resolveCitations(det: CaseDeterminations, artifact: ExtractionArtifact): void {
  const inputDocIds = new Set(artifact.input_docs.map((d) => d.doc_id));
  const factsByElement = new Map<string, VerifiedFact[]>();
  for (const f of artifact.facts) {
    (factsByElement.get(f.element) ?? factsByElement.set(f.element, []).get(f.element)!).push(f);
  }

  for (const [element, d] of Object.entries(det.elements)) {
    if (d.citation === null) continue;
    const c = d.citation;
    if (!inputDocIds.has(c.doc_id)) {
      throw new PackageAssemblyError(
        `element "${element}" cites doc ${c.doc_id}, absent from the extraction artifact`
      );
    }
    // Merit-element citations must trace to a verified fact OF THAT ELEMENT on
    // the same document and page (page-granular by rubric). evidence_quality's
    // citation is deliberately borrowed from the first merit primary (eq facts
    // score zero), so it only needs to trace to SOME verified fact at that
    // location — which is exactly the corroborating primary it points to.
    const isMerit = MERIT_ELEMENTS.includes(element as ElementKey);
    const pool = isMerit ? (factsByElement.get(element) ?? []) : artifact.facts;
    const supporting = pool.some((f) => f.citation.doc_id === c.doc_id && f.citation.page === c.page);
    if (!supporting) {
      throw new PackageAssemblyError(
        `element "${element}" citation (${c.doc_id} p${c.page}) resolves to no verified fact in the artifact`
      );
    }
  }
}

// ─── §1 situation summary (plain language, de-identified facts only) ─────────

function firstStatement(artifact: ExtractionArtifact, element: ElementKey): string | null {
  const f = artifact.facts.find((x) => x.element === element);
  return f ? f.statement.replace(/\s+/g, ' ').trim() : null;
}

function buildSituationSummary(artifact: ExtractionArtifact, det: CaseDeterminations): string {
  const pa = firstStatement(artifact, 'protected_activity');
  const aa = firstStatement(artifact, 'adverse_action');
  const cc = firstStatement(artifact, 'causal_connection');
  const parts: string[] = [];
  if (pa) parts.push(pa.replace(/\.$/, '') + '.');
  if (aa) parts.push(aa.replace(/\.$/, '') + '.');
  if (cc && det.elements.causal_connection.score !== 'false') {
    parts.push(cc.replace(/\.$/, '') + '.');
  }
  if (parts.length === 0) {
    return 'No merit facts were verified from the document set; see the scorecard and risk flags below.';
  }
  return parts.slice(0, 3).join(' ');
}

// ─── §3 honest-presentation banner ───────────────────────────────────────────

function buildRiskBanner(det: CaseDeterminations): string | null {
  const weak = MERIT_ELEMENTS.filter((e) => det.elements[e].score !== 'true');
  if (weak.length === 0) return null;
  const tierWord = det.tier === 'strong' ? 'Strong' : det.tier === 'solid' ? 'Solid' : 'Long-shot';
  const gaps = weak
    .map((e) => {
      const s = det.elements[e].score;
      const label = ELEMENT_LABELS[e].toLowerCase();
      return `${label} is ${s === 'false' ? 'unproven' : 'only partially supported'}`;
    })
    .join('; ');
  const lead =
    weak.includes('causal_connection') && det.elements.causal_connection.score !== 'true'
      ? `${tierWord}, with a causation gap requiring discovery`
      : `${tierWord}, with gaps requiring discovery`;
  return `${lead}. Merit gaps: ${gaps}. These must be developed before the case is presented as settled.`;
}

// ─── §4 statutes (KB match with applicability gates + assumptions) ───────────

interface DerivedContext {
  situationTags: string[];
  protectedCharacteristics: string[];
  assumptions: string[];
}

// Fixed, deterministic keyword → (tag | characteristic) dictionary. Scanning
// de-identified fact text; conservative, attorney-reviewable.
const TAG_KEYWORDS: [RegExp, string][] = [
  [/\bhr\b|human resources|complaint|report(ed|ing)?|documenting|raised concerns/i, 'internal_complaint'],
  [/retaliat|because of|in response to|after (?:the|my) (?:complaint|report)/i, 'retaliation_for_reporting'],
  [/whistle|violation|fraud|falsif|unlawful|illegal/i, 'whistleblower'],
  [/discriminat|racially|race|hostile|harass|demeaning|stereotyp/i, 'discrimination'],
  [/harass|hostile work|demeaning/i, 'harassment'],
  [/terminat|fired|separation|discharge|let go|end(?:ed|ing)? (?:my )?employ/i, 'wrongful_termination'],
  [/wage|unpaid|overtime|paycheck|severance|compensation/i, 'unpaid_wages'],
  [/securit(?:y|ies)|sec |shareholder|investor/i, 'securities'],
];
const CHARACTERISTIC_KEYWORDS: [RegExp, string][] = [
  [/racially|race|racial/i, 'race'],
  [/national origin|ancestry/i, 'national_origin'],
  [/\bage\b|older|younger/i, 'age'],
  [/disab/i, 'disability'],
  [/pregnan/i, 'pregnancy'],
  [/religio/i, 'religion'],
  [/\bsex\b|gender|sexual/i, 'sex'],
];

function deriveContext(artifact: ExtractionArtifact, det: CaseDeterminations): DerivedContext {
  const corpus = artifact.facts.map((f) => `${f.statement} ${f.quote}`).join(' ').toLowerCase();
  const tags = new Set<string>();
  for (const [re, tag] of TAG_KEYWORDS) if (re.test(corpus)) tags.add(tag);
  // Element-driven tags (deterministic from scores).
  if (det.elements.protected_activity.score !== 'false') tags.add('internal_complaint');
  if (det.elements.adverse_action.score !== 'false') tags.add('wrongful_termination');
  const chars = new Set<string>();
  for (const [re, ch] of CHARACTERISTIC_KEYWORDS) if (re.test(corpus)) chars.add(ch);

  const assumptions = [
    'Employer size assumed ≥100 for statutory-threshold gating — confirm actual headcount.',
    'Employer treated as a private (non-public) entity — SOX §806 applicability is gated on public-company status; confirm before relying on it.',
    'Jurisdiction assumed Illinois + federal — confirm the operative venue.',
    'Worker classified as employee — confirm no independent-contractor issue.',
    'Timeline assumed within all limitations periods — confirm each statute’s clock against the actual dates on record.',
  ];
  return { situationTags: [...tags].sort(), protectedCharacteristics: [...chars].sort(), assumptions };
}

function rankStatutes(ctx: DerivedContext, precedents: Record<string, VerifiedPrecedent[]>): StatuteRanking[] {
  // Deterministic, conservative gating over the full KB. We DON'T reuse the
  // scoring-engine's TriageContext scorer here (it needs intake fields the
  // de-identified artifact lacks); instead we gate on employer type +
  // geography + tag overlap, which is all the artifact can honestly support.
  const rankings: StatuteRanking[] = [];
  for (const s of ALL_STATUTES as Statute[]) {
    // Hard gate: SOX needs a public employer, which we cannot confirm → it is
    // surfaced only as 'possible' with the review flag, never primary.
    const tagOverlap = s.triggerTags.filter((t) => ctx.situationTags.includes(t)).length;
    const charMatch =
      s.protectedCharacteristics?.some((c) => ctx.protectedCharacteristics.includes(c)) ?? false;
    if (tagOverlap === 0 && !charMatch) continue;

    const geoOk = s.geographies.includes('federal') || s.geographies.includes('illinois');
    if (!geoOk) continue;

    const publicOnly = s.employerTypes.length === 1 && s.employerTypes[0] === 'public';
    const raw = tagOverlap * 20 + (charMatch ? 15 : 0) + (s.feeShifting ? 10 : 0);
    // A statute whose applicability turns on an un-confirmable threshold (SOX
    // §806 requires a public-company employer, which the de-identified artifact
    // cannot establish) is never elevated above 'possible'.
    const capped = publicOnly ? Math.min(raw, 19) : raw;
    const tier: StatuteRanking['tier'] = capped >= 40 ? 'primary' : capped >= 20 ? 'secondary' : 'possible';

    const applicability: string[] = [];
    if (tagOverlap > 0) {
      applicability.push(
        `Matched conduct tags: ${s.triggerTags.filter((t) => ctx.situationTags.includes(t)).join(', ')}`
      );
    }
    if (charMatch) applicability.push('Protected-characteristic match on the record');
    if (s.feeShifting) applicability.push('Fee-shifting available — supports contingency economics');
    if (publicOnly) applicability.push('GATE: requires a public-company employer — unconfirmed, capped to possible');
    if (s.reviewStatus === 'attorney-review-pending') applicability.push('KB entry ATTORNEY-REVIEW-PENDING');

    rankings.push({
      id: s.id,
      name: s.name,
      citation: s.citation,
      tier,
      score: capped,
      applicability,
      fee_shifting: s.feeShifting,
      ...(s.reviewStatus === 'attorney-review-pending' ? { attorney_review_pending: true } : {}),
      precedents: precedents[s.id] ?? [],
    });
  }
  // Deterministic order: score desc, then citation asc.
  rankings.sort((a, b) => b.score - a.score || a.citation.localeCompare(b.citation));
  return rankings;
}

// ─── §6 damages ───────────────────────────────────────────────────────────────

const DOLLAR_RE = /\$\s?\d[\d,]*(?:\.\d{2})?/g;

function buildDamages(artifact: ExtractionArtifact, det: CaseDeterminations, statutes: StatuteRanking[]) {
  const figures = new Set<string>();
  for (const f of artifact.facts) {
    if (f.element !== 'calculable_damages') continue;
    for (const m of f.quote.match(DOLLAR_RE) ?? []) figures.add(m.replace(/\s/g, ''));
  }
  const feeShifting = statutes.filter((s) => s.fee_shifting).map((s) => s.citation);
  return {
    calculable: det.elements.calculable_damages.score,
    basis: det.elements.calculable_damages.basis,
    figures_on_record: [...figures].sort(),
    fee_shifting_statutes: [...new Set(feeShifting)].sort(),
    note:
      'Figures are amounts appearing on the de-identified record, not a computed damages model. ' +
      'Back-pay, front-pay, and any statutory multipliers are for attorney calculation. Ranges over false precision.',
  };
}

// ─── §7–§10 ───────────────────────────────────────────────────────────────────

function buildArguingPoints(det: CaseDeterminations, statutes: StatuteRanking[]): string[] {
  const points: string[] = [];
  for (const e of MERIT_ELEMENTS) {
    if (det.elements[e].score === 'true') {
      points.push(`${ELEMENT_LABELS[e]} is directly supported on the record — ${det.elements[e].basis}.`);
    }
  }
  if (det.elements.evidence_quality.score === 'true') {
    points.push(`Corroboration across multiple documents — ${det.elements.evidence_quality.basis}.`);
  }
  const fee = statutes.filter((s) => s.fee_shifting && s.tier !== 'possible');
  if (fee.length > 0) {
    points.push(
      `Fee-shifting available under ${fee.map((s) => s.name).join(', ')} — attorney fees recoverable on success.`
    );
  }
  return points;
}

function buildRiskFlags(det: CaseDeterminations, artifact: ExtractionArtifact, docMeta: DocMeta[]) {
  const flags: { text: string; severity: 'high' | 'medium' | 'low' }[] = [];
  // False/partial MERIT elements first (highest severity).
  for (const e of MERIT_ELEMENTS) {
    const s = det.elements[e].score;
    if (s === 'false') {
      flags.push({ text: `${ELEMENT_LABELS[e]} is UNPROVEN on the current record — a threshold gap.`, severity: 'high' });
    } else if (s === 'partial') {
      flags.push({
        text: `${ELEMENT_LABELS[e]} is only circumstantially supported — must be developed in discovery.`,
        severity: 'medium',
      });
    }
  }
  // Evidence-quality weaknesses.
  if (artifact.dropped.length > 0) {
    flags.push({
      text: `${artifact.dropped.length} model-proposed fact(s) could not be verified against the source and were dropped — extraction is conservative, not exhaustive.`,
      severity: 'low',
    });
  }
  const lowOcr = docMeta.filter((d) => d.pages.some((p) => (p.ocr_confidence ?? 1) < 0.8));
  if (lowOcr.length > 0) {
    flags.push({
      text: `${lowOcr.length} document(s) rely on low-confidence OCR — verify those pages against the originals.`,
      severity: 'low',
    });
  }
  return flags;
}

function buildEvidenceInventory(det: CaseDeterminations, artifact: ExtractionArtifact) {
  const have = [
    ...new Set(artifact.facts.map((f) => `Document ${f.citation.doc_id} (cited for ${ELEMENT_LABELS[f.element]})`)),
  ].sort();
  const missing: string[] = [];
  const obtainable: string[] = [];
  for (const e of MERIT_ELEMENTS) {
    const s = det.elements[e].score;
    if (s === 'false') missing.push(`Evidence establishing ${ELEMENT_LABELS[e].toLowerCase()}.`);
    if (s !== 'true') {
      obtainable.push(
        `Discovery to strengthen ${ELEMENT_LABELS[e].toLowerCase()} (e.g. internal communications, personnel records, decision-maker testimony).`
      );
    }
  }
  return { have, missing, obtainable };
}

const RECOMMENDED_OPTIONS = [
  { label: 'Option A — Full evaluation', description: 'Attorney reviews the complete package and evidence for a representation decision.' },
  { label: 'Option B — Targeted discovery first', description: 'Pursue the identified discovery items to close the merit gaps before committing.' },
  { label: 'Option C — Pre-suit demand', description: 'Open with a demand leveraging the directly-supported elements while preserving deadlines.' },
];

const DISCLAIMER =
  'This package is an educational, automated case assessment — not legal advice and not a legal conclusion about any ' +
  'individual’s situation. Statute applicability, limitations periods, and case-law citations are attorney-review items. ' +
  'No attorney-client relationship is created. The reviewing attorney renders all legal judgment.';

// ─── assemble ─────────────────────────────────────────────────────────────────

export function assemblePackage(input: AssembleInput): CasePackageV2 {
  const { determinations: det, artifact } = input;

  // §2 — hard fail on any unresolvable citation.
  resolveCitations(det, artifact);

  const scorecard: ScorecardRow[] = (Object.keys(det.elements) as ElementKey[]).map((element) => ({
    element,
    score: det.elements[element].score,
    basis: det.elements[element].basis,
    citation: det.elements[element].citation as CitationChip | null,
    is_merit: MERIT_ELEMENTS.includes(element),
  }));

  const ctx = deriveContext(artifact, det);
  const statutes = rankStatutes(ctx, input.precedentsByStatuteId);

  return {
    schema_version: 'package@1',
    template_version: TEMPLATE_VERSION,
    case_id: det.case_id,
    source_run: {
      cold_record_sha256: input.coldRecordSha256,
      extraction_payload_sha256: det.extraction_payload_sha256,
      model_id: artifact.model_id,
      prompt_ref: artifact.prompt_ref,
      rubric_version: det.rubric_version,
    },
    tier: det.tier,
    viability_score: det.viability_score,
    risk_banner: buildRiskBanner(det),
    situation_summary: buildSituationSummary(artifact, det),
    scorecard,
    statutes,
    context_assumptions: ctx.assumptions,
    damages: buildDamages(artifact, det, statutes),
    arguing_points: buildArguingPoints(det, statutes),
    risk_flags: buildRiskFlags(det, artifact, input.docMeta),
    evidence_inventory: buildEvidenceInventory(det, artifact),
    recommended_options: RECOMMENDED_OPTIONS,
    disclaimer: DISCLAIMER,
    generated_at: input.generatedAt,
  };
}

/** Canonical JSON — stable key order, trailing newline. */
export function serializePackage(pkg: CasePackageV2): string {
  return JSON.stringify(pkg, null, 2) + '\n';
}

/**
 * The DOCUMENT-DERIVED text of a package, for the belt-and-suspenders
 * de-identification re-scan. Excludes fixed system metadata (the case_id
 * label, model/prompt/template/rubric ids, the constant disclaimer / options /
 * assumptions) — those are operator/system strings we control, and scanning
 * them only yields false positives (a version string like `x@1.4.0` looks like
 * an email; a case_id that embeds an operator-chosen label). A real PII or
 * token-map leak would surface in this fact-derived content.
 */
export function documentDerivedSurface(pkg: CasePackageV2): string {
  const parts: string[] = [pkg.situation_summary];
  if (pkg.risk_banner) parts.push(pkg.risk_banner);
  for (const r of pkg.scorecard) parts.push(r.basis);
  // Statute applicability lines are fact-derived (matched conduct tags); case
  // law + statute NAMES are public Tier-1 data (excluded — their structure
  // trips redaction detectors on public strings, e.g. "138 S. Ct. 767").
  for (const s of pkg.statutes) parts.push(...s.applicability);
  parts.push(pkg.damages.basis, ...pkg.damages.figures_on_record);
  parts.push(...pkg.arguing_points);
  for (const f of pkg.risk_flags) parts.push(f.text);
  parts.push(...pkg.evidence_inventory.have, ...pkg.evidence_inventory.missing, ...pkg.evidence_inventory.obtainable);
  return parts.join('\n');
}
