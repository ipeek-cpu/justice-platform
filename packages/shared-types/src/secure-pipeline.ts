// ─── Secure Pipeline Types (Phase 0 — Secure Pilot, D1–D2) ──────────────────
//
// Governing design: Notion "🔒 Secure Pilot — Document Handling Architecture",
// Pre-Build Design Review amendments A3–A7 (2026-06-30).
//
// Phase 0 invariant: raw document content and PII never leave the Mini.
// Everything in this file describes ON-MINI data. The only shape that will
// ever cross the egress gateway (D3) is a de-identified extract that has
// passed the gateway's fail-closed verification (A5).

// ─── Ingest ──────────────────────────────────────────────────────────────────

export type SecureDocFormat = 'pdf' | 'png' | 'jpg' | 'heic' | 'eml' | 'txt' | 'docx';

export type ExtractionMethod = 'text-layer' | 'ocr' | 'native';

/** Chain-of-custody record — one per raw file, written at ingest. */
export interface CustodyRecord {
  /** Stable document id: first 16 hex chars of the raw file's SHA-256. */
  doc_id: string;
  file_name: string;
  format: SecureDocFormat;
  /** SHA-256 (hex) of the raw file bytes at ingest. */
  sha256: string;
  byte_size: number;
  ingested_at: string;
  /** How text was obtained, per document ('text-layer' | 'ocr' | 'native', or 'mixed' per-page). */
  extraction: ExtractionMethod | 'mixed';
}

/**
 * Per-page provenance: maps a char range of the normalized document text back
 * to (doc, page), so every downstream claim can cite its source location.
 */
export interface PageProvenance {
  doc_id: string;
  /** 1-based page number (always 1 for single-body formats: eml/txt/docx). */
  page: number;
  /** Inclusive start offset into the normalized document text. */
  char_start: number;
  /** Exclusive end offset into the normalized document text. */
  char_end: number;
  extraction: ExtractionMethod;
  /** Mean OCR recognition confidence 0–1 for the page, when OCR was used. */
  ocr_confidence?: number;
}

export interface IngestedDocument {
  custody: CustodyRecord;
  /** Normalized text of the whole document (pages joined with form feeds). */
  text: string;
  pages: PageProvenance[];
  /** Non-sensitive warnings (e.g. "page 3: low OCR confidence"). Never contains document content. */
  warnings: string[];
}

// ─── Tokenization ────────────────────────────────────────────────────────────

export type TokenCategory =
  | 'CLAIMANT'   // claimant name (case-seeded)
  | 'EMPLOYER'   // employer name (case-seeded; tokenized by default — counsel decision pending)
  | 'WITNESS'    // witness name (case-seeded)
  | 'SSN'
  | 'EIN'
  | 'DOB'        // date of birth (dates in a birth context; other dates are preserved)
  | 'PHONE'
  | 'EMAIL'
  | 'ADDR'       // street address
  | 'ACCT'       // account / routing / card numbers
  | 'URL'        // URLs carrying identifiers
  | 'AMBIG';     // ambiguous but possibly identifying — over-redact, never under-redact

/** One raw-value → token assignment. Raw value exists ONLY inside the encrypted token map. */
export interface TokenMapEntry {
  token: string;          // e.g. "CLAIMANT_001"
  category: TokenCategory;
  /** The raw value. This field never leaves the encrypted on-Mini store. */
  value: string;
  created_at: string;
}

/** Case metadata seeding the name dictionary. Supplied at intake. */
export interface CaseSeed {
  case_id: string;
  claimant_names: string[];
  employer_names: string[];
  witness_names: string[];
}

// ─── Redaction ───────────────────────────────────────────────────────────────

/**
 * Redaction report — safe to store/display: contains tokens, categories and
 * counts, NEVER raw values.
 */
export interface RedactionReport {
  doc_id: string;
  case_id: string;
  policy_version: string;
  /** Every replacement made: which token, its category, how many occurrences. */
  replacements: { token: string; category: TokenCategory; count: number }[];
  counts_by_category: Partial<Record<TokenCategory, number>>;
  /**
   * Confidence notes for ambiguous spans (tokenized per over-redaction rule).
   * Notes reference tokens/positions, never raw values.
   */
  ambiguous_notes: string[];
  redacted_at: string;
}

export interface DeidentifiedDocument {
  doc_id: string;
  case_id: string;
  /** De-identified text. This is the ONLY document-derived text eligible for egress (D3). */
  text: string;
  report: RedactionReport;
}

// ─── Pipeline output ─────────────────────────────────────────────────────────

export interface SecurePipelineResult {
  case_id: string;
  documents: {
    custody: CustodyRecord;
    pages: PageProvenance[];
    deidentified: DeidentifiedDocument;
    warnings: string[];
  }[];
}

// ─── D3: Egress (A5) ─────────────────────────────────────────────────────────

export type EgressOutcome = 'sent' | 'blocked' | 'transport_error';

/**
 * One line per gateway ATTEMPT, appended to
 * <dataDir>/cases/<case_id>/egress-log.jsonl. Hashes and metadata only —
 * never payload content, never raw values.
 */
export interface EgressLogEntry {
  ts: string;
  case_id: string;
  /** Which egress door: Bedrock converse (default when absent) or an HTTPS GET
   *  to an allowlisted research host (D5: CourtListener). */
  kind?: 'converse' | 'http_get';
  /** 1-based attempt number within one gateway call. */
  attempt: number;
  /** SHA-256 (hex) of the exact outbound Converse JSON string. */
  payload_sha256: string;
  model_id: string;
  prompt_ref: string;
  outcome: EgressOutcome;
  /** Blocked only: compact hit summary, e.g. ["token-map:CLAIMANT", "detector:SSN"]. */
  block_categories?: string[];
  error_class?: 'throttle' | 'server' | 'timeout' | 'auth' | 'client' | 'response_shape' | 'unknown';
  /** Sent only: token accounting from the Converse usage block. */
  input_tokens?: number;
  output_tokens?: number;
  stop_reason?: string;
  latency_ms?: number;
}

/** A fail-closed scan hit. NEVER carries the matched text — token/category/counts only. */
export interface ScanHit {
  source: 'token-map' | 'detector';
  category: TokenCategory;
  /** Token-map hits: the pseudonym (e.g. "CLAIMANT_001"), never the value. */
  token?: string;
  /** Detector hits: detector note/name only. */
  detector_note?: string;
  /** Which scanned surface matched. */
  surface: 'payload-json' | 'system' | 'user';
  count: number;
}

/** Written to <dataDir>/cases/<case_id>/alerts/<ts>-egress-block.json (0600). */
export interface EgressBlockAlert {
  ts: string;
  case_id: string;
  prompt_ref: string;
  payload_sha256: string;
  hits: ScanHit[];
  action: 'blocked';
  note: string;
}

// ─── D3: Extraction artifact ─────────────────────────────────────────────────

export type MeritElement =
  | 'protected_activity'
  | 'employer_knowledge'
  | 'adverse_action'
  | 'causal_connection'
  | 'calculable_damages';

export type ElementKey = MeritElement | 'evidence_quality';

export type FactDirectness = 'direct' | 'circumstantial';

/**
 * Where a fact comes from. char offsets are into the DE-IDENTIFIED text
 * (<doc_id>.deid.txt), not the original — the deid text is the only surface
 * the model ever saw and the only one we can verify against. Page numbers
 * align 1:1 with original pages (redaction is per-page; form feeds preserved).
 */
export interface FactCitation {
  doc_id: string;
  /** 1-based, derived locally from '\f' positions — never trusted from the model. */
  page: number;
  /** Inclusive start offset into the deid document text. */
  char_start: number;
  /** Exclusive end offset into the deid document text. */
  char_end: number;
}

/** A model-extracted fact whose quote was located verbatim in the deid text. */
export interface VerifiedFact {
  element: ElementKey;
  /** Model's one-line paraphrase. Never used for scoring decisions. */
  statement: string;
  /** Verbatim substring of the deid text at the citation offsets. */
  quote: string;
  directness: FactDirectness;
  citation: FactCitation;
}

/** A model-returned fact rejected by the validator (fail-conservative). */
export interface DroppedFact {
  element?: string;
  reason:
    | 'schema_violation'
    | 'unknown_doc_id'
    | 'quote_not_found'
    | 'quote_too_long'
    | 'statement_too_long'
    | 'duplicate';
  /** Indexes/lengths only — never document content. */
  detail: string;
}

/** Full per-run extraction record. Stored OUTSIDE the repo, in the run dir. */
export interface ExtractionArtifact {
  schema_version: 'extraction@1';
  case_id: string;
  model_id: string;
  prompt_ref: string;
  input_docs: { doc_id: string; deid_sha256: string; pages: number }[];
  payload_sha256: string;
  facts: VerifiedFact[];
  dropped: DroppedFact[];
  validation_notes: string[];
  usage: { input_tokens: number; output_tokens: number };
  stop_reason: string;
  /** Volatile — the artifact is NOT the determinism-compared file. */
  created_at: string;
}

// ─── D4: Determinations ──────────────────────────────────────────────────────

export interface ElementDetermination {
  score: 'true' | 'partial' | 'false';
  /** One-line deterministic template — no counts, no free prose. */
  basis: string;
  /**
   * LINE-SNAPPED bounds of the primary evidence (the full line(s) of the deid
   * text containing the primary fact's quote) — line bounds are a document
   * property, so same-evidence citations are stable even when quote spans
   * jitter between temperature-0 runs.
   */
  citation: FactCitation | null;
}

/**
 * The determinism-compared output: byte-identical across runs of the same doc
 * set. NO timestamps, and no raw-fact-set hashes (fact sets jitter benignly
 * between temperature-0 runs; the artifact and run-meta carry that linkage);
 * key order is construction order (fixed ELEMENT_ORDER).
 */
export interface CaseDeterminations {
  schema_version: 'determinations@1';
  rubric_version: string;
  case_id: string;
  /** Hash of the INPUT payload (stable across runs of the same doc set). */
  extraction_payload_sha256: string;
  elements: Record<ElementKey, ElementDetermination>;
  true_count: number;
  partial_count: number;
  /** round(min((true*15+partial*8)/90*100, 100)) — mirrors WS7 computeViability. */
  viability_score: number;
  tier: 'strong' | 'solid' | 'long_shot';
}
