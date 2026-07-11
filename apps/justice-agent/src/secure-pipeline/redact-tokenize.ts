// ─── Redact + Tokenize (the linchpin) ────────────────────────────────────────
//
// Redact identity, preserve merit. Deterministic first pass (policy v1):
// regex + validators for SSN, EIN, DOB, phone, email, street address, account
// numbers, URLs; plus the case-seeded name dictionary (claimant / employer /
// witnesses). No ML/NER in this pass.
//
//   PRESERVED (they ARE the case): dates outside a birth context, dollar
//   amounts, job titles, quantities, and the event sequence.
//
//   OVER-REDACT, NEVER UNDER-REDACT: anything that looks identifying but
//   fails validation (e.g. an SSN-shaped number with an invalid area code,
//   an unlabeled long digit run, an employee-ID-shaped code) is tokenized
//   as AMBIG with a note in the report.
//
// Determinism (A3): fixed detector order, fixed overlap resolution, token
// numbers assigned in seed order (roles) then first-appearance order — the
// same input always yields byte-identical de-identified text.
//
// Known limitation (recorded in the PR + report): person names NOT supplied
// in the case seed are not detected by policy v1. Mitigations: seed names are
// collected at intake; the D3 gateway re-scans every payload fail-closed; and
// inference runs in our own cloud account as backstop.
//
// This module never logs, throws, or reports raw values. Report notes refer
// to tokens, categories, and page offsets only.

import type {
  CaseSeed,
  DeidentifiedDocument,
  RedactionReport,
  TokenCategory,
} from '@justice/shared-types';
import { TokenMap } from './token-map';
import { PAGE_SEPARATOR } from './ingest-parse';

export const REDACTION_POLICY_VERSION = 'v1.0.0-d2';

// ─── validators ──────────────────────────────────────────────────────────────

function isValidSsn(digits: string): boolean {
  if (digits.length !== 9) return false;
  const area = digits.slice(0, 3);
  const group = digits.slice(3, 5);
  const serial = digits.slice(5);
  if (area === '000' || area === '666' || area >= '900') return false;
  if (group === '00' || serial === '0000') return false;
  return true;
}

// IRS-assigned EIN campus prefixes (unassigned prefixes → AMBIG, not EIN).
const EIN_PREFIXES = new Set([
  '01','02','03','04','05','06','10','11','12','13','14','15','16','20','21','22','23','24','25','26','27',
  '30','31','32','33','34','35','36','37','38','39','40','41','42','43','44','45','46','47','48',
  '50','51','52','53','54','55','56','57','58','59','60','61','62','63','64','65','66','67','68',
  '71','72','73','74','75','76','77','80','81','82','83','84','85','86','87','88',
  '90','91','92','93','94','95','98','99',
]);

function isValidNanp(digits: string): boolean {
  const d = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (d.length !== 10) return false;
  return /[2-9]/.test(d[0]) && /[2-9]/.test(d[3]);
}

// ─── span model ──────────────────────────────────────────────────────────────

interface Span {
  start: number;
  end: number;
  category: TokenCategory;
  /** Value used to key the token map (canonical identity, not surface form). */
  keyValue: string;
  /** Why this span was tokenized, for AMBIG report notes. Never contains the value. */
  note?: string;
  /** Detector order index — lower wins ties in overlap resolution. */
  priority: number;
}

// ─── detectors (fixed order = overlap priority) ─────────────────────────────

const MONTHS = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const DATE_CORE = `(?:${MONTHS}\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4})`;
const BIRTH_CONTEXT = /\b(?:dob|date\s+of\s+birth|birth\s*date|born(?:\s+on)?)\b/i;

const STREET_TYPES =
  '(?:Street|St|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Lane|Ln|Road|Rd|Court|Ct|Place|Pl|Way|Terrace|Ter|Circle|Cir|Parkway|Pkwy|Highway|Hwy)';
const STATE =
  '(?:A[LKZR]|C[AOT]|D[EC]|FL|GA|HI|I[DLNA]|K[SY]|LA|M[EDAINSOT]|N[EVHJMYCD]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[TA]|W[AVIY]|Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|Ohio|Oklahoma|Oregon|Pennsylvania|Tennessee|Texas|Utah|Vermont|Virginia|Washington|Wisconsin|Wyoming|New\\s+(?:Hampshire|Jersey|Mexico|York)|North\\s+(?:Carolina|Dakota)|Rhode\\s+Island|South\\s+(?:Carolina|Dakota)|West\\s+Virginia)';
const ADDRESS_RE = new RegExp(
  // "4821 West Belmont Avenue" — number, optional direction, 1-4 capitalized words, street type
  `\\b\\d{1,6}\\s+(?:(?:N|S|E|W|North|South|East|West)\\.?\\s+)?(?:[A-Z][\\w'.-]*\\s+){1,4}${STREET_TYPES}\\.?` +
    // optional unit
    `(?:,?\\s+(?:Apt|Apartment|Suite|Ste|Unit|Floor|Fl|#)\\.?\\s*[\\w-]+)?` +
    // optional ", City, ST 60601" tail
    `(?:,?\\s+[A-Z][A-Za-z.'-]+(?:\\s+[A-Z][A-Za-z.'-]+)?,?\\s+${STATE}\\.?\\s+\\d{5}(?:-\\d{4})?)?`,
  'g'
);

export interface DetectorMatch {
  start: number;
  end: number;
  category: TokenCategory;
  keyValue: string;
  note?: string;
}

export type Detector = (pageText: string) => DetectorMatch[];

function scan(re: RegExp, text: string, onMatch: (m: RegExpExecArray) => DetectorMatch | null): DetectorMatch[] {
  const out: DetectorMatch[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const built = onMatch(m);
    if (built) out.push(built);
    if (m.index === re.lastIndex) re.lastIndex++; // zero-width safety
  }
  return out;
}

const detectUrl: Detector = (text) =>
  // Over-redaction rule: ALL URLs are tokenized in policy v1 (portal/paystub
  // links carry identifiers; the fact being evidenced lives in surrounding text).
  scan(/\bhttps?:\/\/[^\s<>"')\]]+/g, text, (m) => {
    const url = m[0].replace(/[.,;:!?]+$/, ''); // keep sentence punctuation out of the span
    return { start: m.index, end: m.index + url.length, category: 'URL', keyValue: url };
  });

const detectEmail: Detector = (text) =>
  scan(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, text, (m) => ({
    start: m.index,
    end: m.index + m[0].length,
    category: 'EMAIL',
    keyValue: m[0].toLowerCase(),
  }));

const detectSsn: Detector = (text) =>
  scan(/\b(\d{3})[- ](\d{2})[- ](\d{4})\b/g, text, (m) => {
    const digits = m[1] + m[2] + m[3];
    return isValidSsn(digits)
      ? { start: m.index, end: m.index + m[0].length, category: 'SSN', keyValue: digits }
      : {
          start: m.index,
          end: m.index + m[0].length,
          category: 'AMBIG',
          keyValue: m[0],
          note: 'SSN-shaped value failed SSA validation — tokenized per over-redaction rule',
        };
  });

const detectEin: Detector = (text) =>
  scan(/\b(\d{2})-(\d{7})\b/g, text, (m) =>
    EIN_PREFIXES.has(m[1])
      ? { start: m.index, end: m.index + m[0].length, category: 'EIN', keyValue: m[1] + m[2] }
      : {
          start: m.index,
          end: m.index + m[0].length,
          category: 'AMBIG',
          keyValue: m[0],
          note: 'EIN-shaped value with unassigned prefix — tokenized per over-redaction rule',
        }
  );

const detectPhone: Detector = (text) =>
  scan(/(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b|\b\d{10}\b/g, text, (m) => {
    const digits = m[0].replace(/\D+/g, '');
    if (!isValidNanp(digits)) return null; // non-NANP 10-digit runs fall through to ACCT/AMBIG
    return { start: m.index, end: m.index + m[0].length, category: 'PHONE', keyValue: digits.slice(-10) };
  });

const detectAddress: Detector = (text) =>
  scan(ADDRESS_RE, text, (m) => ({
    start: m.index,
    end: m.index + m[0].length,
    category: 'ADDR',
    keyValue: m[0].replace(/\s+/g, ' '),
  }));

const detectDob: Detector = (text) =>
  scan(new RegExp(DATE_CORE, 'g'), text, (m) => {
    const windowStart = Math.max(0, m.index - 48);
    const before = text.slice(windowStart, m.index);
    if (!BIRTH_CONTEXT.test(before)) return null; // ordinary date → PRESERVE (merit)
    return { start: m.index, end: m.index + m[0].length, category: 'DOB', keyValue: m[0] };
  });

const detectAccount: Detector = (text) => {
  const out: DetectorMatch[] = [];
  // Labeled: "account number 883449201127", "routing no. 071000013", "card ending 4429"
  out.push(
    ...scan(
      /\b(?:account|acct|routing|card|iban)\b(?:\s+(?:number|no\.?|#|ending(?:\s+in)?))?[:\s]{1,6}(\d[\d\- ]{4,22}\d)/gi,
      text,
      (m) => {
        const start = m.index + m[0].length - m[1].length;
        return { start, end: start + m[1].length, category: 'ACCT', keyValue: m[1].replace(/\D+/g, '') };
      }
    )
  );
  // Unlabeled long digit runs (8–17 digits, no commas → not a quantity/amount).
  out.push(
    ...scan(/(?<![\d,.$-])\b\d{8,17}\b(?![\d,.]\d)/g, text, (m) => ({
      start: m.index,
      end: m.index + m[0].length,
      category: 'AMBIG',
      keyValue: m[0],
      note: 'unlabeled 8-17 digit run — tokenized per over-redaction rule',
    }))
  );
  // Employee-ID-shaped codes ("VD-84421").
  out.push(
    ...scan(/\b[A-Z]{1,4}-\d{4,8}\b/g, text, (m) => ({
      start: m.index,
      end: m.index + m[0].length,
      category: 'AMBIG',
      keyValue: m[0],
      note: 'employee-ID-shaped code — tokenized per over-redaction rule',
    }))
  );
  return out;
};

// ─── case-seeded name dictionary ─────────────────────────────────────────────
//
// Seed semantics: claimant_names = aliases of THE claimant (one person);
// employer_names = aliases of THE employer; witness_names = one entry per
// distinct witness (variants derived). Tokens are pre-registered in seed
// order so numbering is stable regardless of where names appear (A3).

interface NameEntry {
  variant: string;
  category: TokenCategory;
  keyValue: string; // canonical name — all variants of a person share it
}

function deriveVariants(fullName: string): string[] {
  const clean = fullName.replace(/\s+/g, ' ').trim();
  const parts = clean.split(' ');
  const variants = new Set<string>([clean]);
  if (parts.length >= 2) {
    const first = parts[0];
    const last = parts[parts.length - 1];
    variants.add(`${first} ${last}`);
    variants.add(`${last}, ${first}`);
    for (const honorific of ['Mr.', 'Ms.', 'Mrs.', 'Dr.', 'Mx.']) variants.add(`${honorific} ${last}`);
    if (last.length >= 3) variants.add(last);
    if (first.length >= 3) variants.add(first);
  }
  return [...variants];
}

function buildNameDictionary(seed: CaseSeed): NameEntry[] {
  const entries: NameEntry[] = [];
  const add = (variant: string, category: TokenCategory, keyValue: string) => {
    if (variant.trim().length >= 3) entries.push({ variant, category, keyValue });
  };

  const claimantCanonical = seed.claimant_names[0];
  for (const alias of seed.claimant_names) {
    for (const v of deriveVariants(alias)) add(v, 'CLAIMANT', claimantCanonical);
  }
  const employerCanonical = seed.employer_names[0];
  for (const alias of seed.employer_names) {
    // Employers get exact aliases + possessives only (no first/last splitting).
    add(alias, 'EMPLOYER', employerCanonical);
  }
  for (const witness of seed.witness_names) {
    for (const v of deriveVariants(witness)) add(v, 'WITNESS', witness);
  }
  return entries;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function detectNames(dictionary: NameEntry[]): Detector {
  // Longest variant first so "Marcus T. Delgado" beats "Delgado".
  const sorted = [...dictionary].sort((a, b) => b.variant.length - a.variant.length);
  return (text) => {
    const out: DetectorMatch[] = [];
    for (const entry of sorted) {
      // Word-bounded, case-insensitive, tolerant of collapsed whitespace; "'s" possessive absorbed.
      const re = new RegExp(`(?<![\\w])${escapeRe(entry.variant).replace(/\\?\s+/g, '\\s+')}(?:'s)?(?![\\w])`, 'gi');
      out.push(
        ...scan(re, text, (m) => ({
          start: m.index,
          end: m.index + m[0].length,
          category: entry.category,
          keyValue: entry.keyValue,
        }))
      );
    }
    return out;
  };
}

// ─── pure detector API (D3) ──────────────────────────────────────────────────
//
// The egress gateway re-scans every outbound payload with the exact policy-v1
// detector set (A5). These entry points are pure and never touch a TokenMap.

/**
 * The fixed, ordered policy-v1 detector set. With a seed, includes the
 * case-seeded name detectors (CLAIMANT/EMPLOYER/WITNESS variants); without
 * one, the eight structural detectors only. Index = overlap priority — this
 * is the SAME array the Redactor uses, so gateway scans and redaction can
 * never drift apart.
 */
export function buildDetectors(seed?: CaseSeed): { detector: Detector; priority: number }[] {
  const ordered: Detector[] = [
    detectUrl,
    detectEmail,
    detectAddress,
    detectSsn,
    detectEin,
    detectPhone,
    detectDob,
    detectAccount,
    ...(seed ? [detectNames(buildNameDictionary(seed))] : []),
  ];
  return ordered.map((detector, priority) => ({ detector, priority }));
}

/**
 * Pure, non-mutating scan: runs the policy-v1 detectors over a flat string
 * (no page splitting) and returns every match. Any match means the text is
 * not clean — callers need no overlap resolution.
 */
export function detectPii(text: string, seed?: CaseSeed): DetectorMatch[] {
  const out: DetectorMatch[] = [];
  for (const { detector } of buildDetectors(seed)) out.push(...detector(text));
  return out;
}

// ─── overlap resolution + replacement ────────────────────────────────────────

function resolveOverlaps(spans: Span[]): Span[] {
  // Start asc, then longer span wins, then detector order (fixed → deterministic).
  const sorted = [...spans].sort(
    (a, b) =>
      a.start - b.start || (b.end - b.start) - (a.end - a.start) || a.priority - b.priority
  );
  const accepted: Span[] = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.start < cursor) continue; // overlaps an accepted span → earlier/longer already won
    accepted.push(span);
    cursor = span.end;
  }
  return accepted;
}

// ─── redactor ────────────────────────────────────────────────────────────────

export interface RedactorOptions {
  policyVersion?: string;
  /** Injectable clock so acceptance tests are deterministic (A3). */
  now?: () => Date;
}

export class Redactor {
  private readonly detectors: { detector: Detector; priority: number }[];
  private readonly policyVersion: string;
  private readonly now: () => Date;

  constructor(
    private readonly seed: CaseSeed,
    private readonly tokenMap: TokenMap,
    opts: RedactorOptions = {}
  ) {
    this.policyVersion = opts.policyVersion ?? REDACTION_POLICY_VERSION;
    this.now = opts.now ?? (() => new Date());

    // Fixed detector order = deterministic overlap priority (A3).
    this.detectors = buildDetectors(seed);

    // Pre-register role tokens in seed order → stable numbering (A3).
    this.tokenMap.tokenFor('CLAIMANT', seed.claimant_names[0]);
    this.tokenMap.tokenFor('EMPLOYER', seed.employer_names[0]);
    for (const witness of seed.witness_names) this.tokenMap.tokenFor('WITNESS', witness);
  }

  /**
   * De-identifies one ingested document. Pages (form-feed separated) are
   * processed independently so page provenance survives redaction.
   */
  redactDocument(docId: string, text: string): DeidentifiedDocument {
    const pages = text.split(PAGE_SEPARATOR);
    const replacementCounts = new Map<string, { category: TokenCategory; count: number }>();
    const ambiguousNotes: string[] = [];
    const outPages: string[] = [];

    pages.forEach((pageText, pageIdx) => {
      const spans: Span[] = [];
      for (const { detector, priority } of this.detectors) {
        for (const m of detector(pageText)) spans.push({ ...m, priority });
      }
      const accepted = resolveOverlaps(spans);

      let out = '';
      let cursor = 0;
      for (const span of accepted) {
        const token = this.tokenMap.tokenFor(span.category, span.keyValue);
        out += pageText.slice(cursor, span.start) + `[${token}]`;
        cursor = span.end;
        const entry = replacementCounts.get(token) ?? { category: span.category, count: 0 };
        entry.count += 1;
        replacementCounts.set(token, entry);
        if (span.note) {
          ambiguousNotes.push(`[${token}] page ${pageIdx + 1} offset ${span.start}: ${span.note}`);
        }
      }
      out += pageText.slice(cursor);
      outPages.push(out);
    });

    const countsByCategory: Partial<Record<TokenCategory, number>> = {};
    const replacements = [...replacementCounts.entries()]
      .map(([token, { category, count }]) => ({ token, category, count }))
      .sort((a, b) => a.token.localeCompare(b.token));
    for (const r of replacements) {
      countsByCategory[r.category] = (countsByCategory[r.category] ?? 0) + r.count;
    }

    const report: RedactionReport = {
      doc_id: docId,
      case_id: this.seed.case_id,
      policy_version: this.policyVersion,
      replacements,
      counts_by_category: countsByCategory,
      ambiguous_notes: ambiguousNotes,
      redacted_at: this.now().toISOString(),
    };

    return {
      doc_id: docId,
      case_id: this.seed.case_id,
      text: outPages.join(PAGE_SEPARATOR),
      report,
    };
  }
}
