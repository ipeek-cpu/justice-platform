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
