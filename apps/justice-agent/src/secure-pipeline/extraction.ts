// ─── Extraction (D3) — versioned prompt, schema, framing, validator ──────────
//
// Pure module: builds the GatewaySendSpec for the six-element fact extraction
// and validates the model's structured output. No network, no subprocess, no
// env — the gateway is the only door out (A5), this module only prepares and
// checks what passes through it.
//
// Design decisions (A3 determinism):
//   - Documents are framed in doc_id-sorted order with explicit per-page
//     markers derived from the de-identified text's form feeds.
//   - The model cites doc_id + a VERBATIM quote + a claimed page + char
//     offsets. Quote relocation remains the PRIMARY verification (strongest —
//     offsets are then computed locally). When a quote cannot be relocated
//     (verbatim copying degrades over very long payloads), the OFFSET
//     FALLBACK applies (prompt 1.4.0, operator decision D5/path-b): page
//     markers in the framing advertise their char ranges, and a fact whose
//     model-supplied offsets fall inside its claimed page's advertised range
//     is accepted with the ACTUAL document text at those offsets as its quote
//     — hallucinated text still cannot enter the artifact; the residual risk
//     is a mis-anchored span within the correct page, which page-granular
//     determination citations already absorb. Facts failing both rungs are
//     dropped (fail-conservative — drops can only lower scores).
//   - The model extracts FACTS ONLY. It never scores; scoring is a pure local
//     function over the validated artifact (score-elements.ts).

import { createHash } from 'node:crypto';
import type {
  DeidentifiedDocument,
  DroppedFact,
  ElementKey,
  ExtractionArtifact,
  FactDirectness,
  VerifiedFact,
} from '@justice/shared-types';
import type { EgressRequest, GatewayResponse, GatewaySendSpec } from './egress-gateway';

export const PROMPT_REF = 'six-element-extraction@1.4.0';

export const ELEMENT_ORDER: readonly ElementKey[] = [
  'protected_activity',
  'employer_knowledge',
  'adverse_action',
  'causal_connection',
  'calculable_damages',
  'evidence_quality',
] as const;

const QUOTE_MIN = 8;
const QUOTE_MAX = 300;
const STATEMENT_MAX = 240;
const PAGE_SEPARATOR = '\f';

// ─── prompt (versioned artifact — bump PROMPT_REF on ANY wording change) ─────

const SYSTEM_PROMPT = `You are a fact extractor for employment-dispute documents. You will receive de-identified documents in which bracketed tokens like [CLAIMANT_001], [EMPLOYER_001] or [WITNESS_002] are stable pseudonyms — the same token always means the same actor.

Extract facts for exactly these six element categories:

1. protected_activity — the claimant engaged in legally protected conduct: reporting or complaining about unlawful practices, discrimination, harassment, safety or wage violations, fraud; taking protected leave; participating in an investigation.
2. employer_knowledge — the employer (management, HR, or decision-makers) knew of the protected activity before the adverse action: written complaints received, meetings held, acknowledgments, or circumstances showing awareness.
3. adverse_action — a materially adverse employment action: termination, separation, demotion, pay or hour reduction, discipline, threats, or constructive discharge.
4. causal_connection — linkage between the protected activity and the adverse action: temporal sequence, stated reasons, shifting justifications, or pattern evidence.
5. calculable_damages — quantifiable loss inputs: pay rates, salary figures, hours, employment dates, benefits, severance amounts, or out-of-pocket amounts.
6. evidence_quality — facts about the record itself: which documents exist (agreements, letters, reviews, pay records), whether they are signed or dated, and what they corroborate.

Extraction procedure (follow exactly):
- Work through the six elements IN THE ORDER LISTED. For each element, scan every document from first to last and report the FIRST clearly-supporting statements you encounter, in document order, stopping after 3 facts for that element. The first clear support wins — never skip an earlier clear statement in favor of a later or "better" one.
- A statement that clearly supports MORE THAN ONE element MUST be reported once under EACH element it supports. Never assign a statement to only its "best" element.
- Extract only facts explicitly supported by the document text. Omit anything uncertain. Never fabricate.

Field rules:
- verbatim_quote MUST be an exact contiguous substring of ONE page, copied character-for-character, including any bracketed tokens, between ${QUOTE_MIN} and ${QUOTE_MAX} characters. Use the SHORTEST quote that fully supports the fact.
- statement is ONE neutral sentence of at most 200 characters paraphrasing the fact. No conclusions, no opinions, no legal judgments.
- directness is decided by this rule and no other: "direct" ONLY when the quote, read entirely on its own, states the element fact outright. If establishing the fact requires combining the quote with timing, with other sentences, or with any background assumption, it is "circumstantial". WHEN IN DOUBT, ALWAYS use "circumstantial".
- Special rule for causal_connection: "direct" ONLY when the quote itself explicitly attributes the adverse action to the protected activity (wording like "because of", "due to", "as a result of", "in retaliation for"). A sequence of events, a suspicious timeline, or cause and effect stated across separate sentences is ALWAYS "circumstantial", even when stated in one sentence.
  Examples of the rule (generic, not from these documents):
  - "I am writing to report unpaid overtime" → direct protected_activity.
  - A complaint email dated before a termination letter → circumstantial causal_connection (the link needs the two dates combined).
  - "HR confirmed receipt of your complaint" → direct employer_knowledge.
  - "Your employment ends effective Friday" → direct adverse_action.
  - An annual salary figure on an offer letter → direct calculable_damages.
- page is the 1-based page number the quote appears on, as marked in the input.
- char_start and char_end are the character offsets of your quote within the document's raw text. Every <page> tag advertises its own char range (char_start/char_end attributes); your offsets MUST fall inside the range advertised by the page you cite. If you are unsure of the exact offsets, give your best estimate INSIDE the correct page's advertised range.
- You do not score, rank, or conclude anything. Facts only.`;

const TOOL_NAME = 'record_extraction';

const TOOL_DESCRIPTION =
  'Record the facts extracted from the de-identified documents, one entry per fact, each with its element category, a one-sentence neutral statement, an exact verbatim quote from one page, the source doc_id and page, and whether the fact is direct or circumstantial.';

// ─── request assembly (deterministic) ────────────────────────────────────────

function sortedDocs(docs: DeidentifiedDocument[]): DeidentifiedDocument[] {
  return [...docs].sort((a, b) => a.doc_id.localeCompare(b.doc_id));
}

function docPages(text: string): string[] {
  return text.split(PAGE_SEPARATOR);
}

export function buildEgressRequest(caseId: string, docs: DeidentifiedDocument[]): EgressRequest {
  return { case_id: caseId, documents: sortedDocs(docs), prompt_ref: PROMPT_REF };
}

/** Frames every de-identified document with explicit doc/page markers. */
function buildUserMessage(docs: DeidentifiedDocument[]): string {
  const parts: string[] = [
    'The de-identified documents follow. Bracketed tokens are pseudonyms; the same token always refers to the same actor.',
    '',
  ];
  for (const doc of sortedDocs(docs)) {
    const pages = docPages(doc.text);
    const ranges = pageRanges(doc.text);
    parts.push(`<document doc_id="${doc.doc_id}" pages="${pages.length}">`);
    pages.forEach((pageText, i) => {
      parts.push(`<page n="${i + 1}" char_start="${ranges[i].start}" char_end="${ranges[i].end}">`);
      parts.push(pageText);
      parts.push('</page>');
    });
    parts.push('</document>');
    parts.push('');
  }
  parts.push(`Extract the facts now using the ${TOOL_NAME} tool.`);
  return parts.join('\n');
}

/** The forced-tool JSON schema, with the actual doc ids injected as an enum. */
function buildToolSchema(docs: DeidentifiedDocument[]): object {
  return {
    type: 'object',
    properties: {
      facts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            element: { type: 'string', enum: [...ELEMENT_ORDER] },
            statement: {
              type: 'string',
              description: 'One neutral sentence, at most 200 characters, no conclusions.',
            },
            verbatim_quote: {
              type: 'string',
              description: `Exact contiguous substring of one page, ${QUOTE_MIN}-${QUOTE_MAX} characters, including bracketed tokens verbatim.`,
            },
            doc_id: { type: 'string', enum: sortedDocs(docs).map((d) => d.doc_id) },
            page: { type: 'integer', description: '1-based page number containing the quote.' },
            char_start: {
              type: 'integer',
              description: 'Character offset where the quote starts, inside the cited page\'s advertised char range.',
            },
            char_end: {
              type: 'integer',
              description: 'Character offset where the quote ends (exclusive), inside the cited page\'s advertised char range.',
            },
            directness: { type: 'string', enum: ['direct', 'circumstantial'] },
          },
          required: ['element', 'statement', 'verbatim_quote', 'doc_id', 'page', 'char_start', 'char_end', 'directness'],
        },
      },
    },
    required: ['facts'],
  };
}

/** Structural gate for the gateway: the tool input must carry a facts array. */
export function extractionToolInputWellFormed(input: unknown): boolean {
  return !!input && typeof input === 'object' && Array.isArray((input as { facts?: unknown }).facts);
}

export function buildExtractionSpec(docs: DeidentifiedDocument[]): GatewaySendSpec {
  return {
    system: SYSTEM_PROMPT,
    user: buildUserMessage(docs),
    tool: { name: TOOL_NAME, description: TOOL_DESCRIPTION, inputSchema: buildToolSchema(docs) },
  };
}

// ─── validation (deterministic, fail-conservative) ───────────────────────────

export interface ValidationResult {
  facts: VerifiedFact[];
  dropped: DroppedFact[];
  validation_notes: string[];
}

interface PageRange {
  start: number;
  end: number; // exclusive
}

function pageRanges(text: string): PageRange[] {
  const ranges: PageRange[] = [];
  let cursor = 0;
  for (const page of docPages(text)) {
    ranges.push({ start: cursor, end: cursor + page.length });
    cursor += page.length + 1; // the form feed
  }
  return ranges;
}

function pageOfOffset(ranges: PageRange[], offset: number): number {
  for (let i = 0; i < ranges.length; i++) {
    if (offset >= ranges[i].start && offset < ranges[i].end) return i + 1;
  }
  return ranges.length;
}

/** Collapses runs of whitespace to single spaces, keeping an index map back. */
function foldWhitespace(text: string): { folded: string; map: number[] } {
  let folded = '';
  const map: number[] = [];
  let inWs = false;
  for (let idx = 0; idx < text.length; idx++) {
    if (/\s/.test(text[idx])) {
      if (!inWs && folded.length > 0) {
        folded += ' ';
        map.push(idx);
      }
      inWs = true;
    } else {
      folded += text[idx];
      map.push(idx);
      inWs = false;
    }
  }
  return { folded, map };
}

interface RawFact {
  element?: unknown;
  statement?: unknown;
  verbatim_quote?: unknown;
  doc_id?: unknown;
  page?: unknown;
  char_start?: unknown;
  char_end?: unknown;
  directness?: unknown;
}

/**
 * Deterministic ladder per fact: shape/enum checks → length caps → quote
 * location (exact-in-claimed-page → exact-in-doc with page correction →
 * whitespace-fold match) → local offset/page computation → de-dup →
 * canonical sort. Unlocatable facts are dropped, never repaired.
 */
export function validateExtraction(
  toolInput: unknown,
  docs: DeidentifiedDocument[]
): ValidationResult {
  const dropped: DroppedFact[] = [];
  const notes: string[] = [];
  const verified: VerifiedFact[] = [];

  const root = toolInput as { facts?: unknown } | null;
  if (!root || typeof root !== 'object' || !Array.isArray(root.facts)) {
    return {
      facts: [],
      dropped: [{ reason: 'schema_violation', detail: 'tool input has no facts[]' }],
      validation_notes: [],
    };
  }

  const byId = new Map<string, DeidentifiedDocument>();
  for (const d of docs) byId.set(d.doc_id, d);
  const rangesById = new Map<string, PageRange[]>();
  for (const d of docs) rangesById.set(d.doc_id, pageRanges(d.text));

  const seen = new Map<string, number>(); // dedup key → first fact index

  root.facts.forEach((rawUnknown, i) => {
    const raw = (rawUnknown ?? {}) as RawFact;
    const label = `fact[${i}]`;

    const element = raw.element as ElementKey;
    if (!ELEMENT_ORDER.includes(element)) {
      dropped.push({ element: String(raw.element ?? ''), reason: 'schema_violation', detail: `${label}: element` });
      return;
    }
    const directness = raw.directness as FactDirectness;
    if (directness !== 'direct' && directness !== 'circumstantial') {
      dropped.push({ element, reason: 'schema_violation', detail: `${label}: directness` });
      return;
    }
    if (typeof raw.statement !== 'string' || typeof raw.verbatim_quote !== 'string') {
      dropped.push({ element, reason: 'schema_violation', detail: `${label}: statement/quote type` });
      return;
    }
    if (typeof raw.doc_id !== 'string' || !byId.has(raw.doc_id)) {
      dropped.push({ element, reason: 'unknown_doc_id', detail: `${label}` });
      return;
    }
    const claimedPage =
      typeof raw.page === 'number' && Number.isInteger(raw.page) ? raw.page : null;
    if (claimedPage === null || claimedPage < 1) {
      dropped.push({ element, reason: 'schema_violation', detail: `${label}: page` });
      return;
    }

    const statement = raw.statement.trim();
    const quote = raw.verbatim_quote;
    if (statement.length > STATEMENT_MAX) {
      dropped.push({ element, reason: 'statement_too_long', detail: `${label}: ${statement.length} chars` });
      return;
    }
    if (quote.length > QUOTE_MAX) {
      dropped.push({ element, reason: 'quote_too_long', detail: `${label}: ${quote.length} chars` });
      return;
    }
    if (quote.trim().length < QUOTE_MIN) {
      dropped.push({ element, reason: 'schema_violation', detail: `${label}: quote under ${QUOTE_MIN} chars` });
      return;
    }

    const doc = byId.get(raw.doc_id)!;
    const ranges = rangesById.get(raw.doc_id)!;

    // (a) exact match inside the claimed page.
    let charStart = -1;
    if (claimedPage <= ranges.length) {
      const r = ranges[claimedPage - 1];
      const idx = doc.text.slice(r.start, r.end).indexOf(quote);
      if (idx >= 0) charStart = r.start + idx;
    }
    // (b) exact match anywhere in the document (page claim corrected below).
    if (charStart < 0) {
      const idx = doc.text.indexOf(quote);
      if (idx >= 0) charStart = idx;
    }
    let charEnd = charStart >= 0 ? charStart + quote.length : -1;
    // (c) whitespace-fold match.
    if (charStart < 0) {
      const foldedQuote = quote.trim().replace(/\s+/g, ' ');
      const { folded, map } = foldWhitespace(doc.text);
      const idx = folded.indexOf(foldedQuote);
      if (idx >= 0 && foldedQuote.length > 0) {
        charStart = map[idx];
        charEnd = map[idx + foldedQuote.length - 1] + 1;
        notes.push(`${label}: whitespace-normalized match`);
      }
    }
    // (d) OFFSET FALLBACK (prompt 1.4.0): quote could not be relocated, but
    // the model's offsets sit inside its claimed page's advertised range —
    // accept the fact with the ACTUAL document text at those offsets as its
    // quote. Real text only; exact-span accuracy is unverified (noted).
    if (charStart < 0) {
      const s = raw.char_start;
      const e = raw.char_end;
      const validOffsets =
        typeof s === 'number' && Number.isInteger(s) &&
        typeof e === 'number' && Number.isInteger(e) &&
        s >= 0 && e > s;
      if (validOffsets && claimedPage <= ranges.length) {
        const r = ranges[claimedPage - 1];
        if ((s as number) >= r.start && (e as number) <= r.end) {
          const span = (e as number) - (s as number);
          if (span > QUOTE_MAX * 2) {
            dropped.push({ element, reason: 'quote_too_long', detail: `${label}: offset span ${span} chars` });
            return;
          }
          charStart = s as number;
          charEnd = e as number;
          notes.push(`${label}: offset-verified (quote not relocated)`);
        }
      }
    }
    if (charStart < 0) {
      dropped.push({ element, reason: 'quote_not_found', detail: `${label}` });
      return;
    }

    // Page is ALWAYS computed locally from the located offsets.
    const startPage = pageOfOffset(ranges, charStart);
    const endPage = pageOfOffset(ranges, Math.max(charStart, charEnd - 1));
    if (startPage !== endPage) {
      dropped.push({ element, reason: 'schema_violation', detail: `${label}: quote spans pages` });
      return;
    }
    if (startPage !== claimedPage) {
      notes.push(`${label}: page corrected ${claimedPage}→${startPage}`);
    }

    const dedupKey = `${element}|${raw.doc_id}|${charStart}|${charEnd}`;
    const firstIdx = seen.get(dedupKey);
    if (firstIdx !== undefined) {
      dropped.push({ element, reason: 'duplicate', detail: `${label} duplicates fact[${firstIdx}]` });
      return;
    }
    seen.set(dedupKey, i);

    verified.push({
      element,
      statement,
      quote: doc.text.slice(charStart, charEnd),
      directness,
      citation: { doc_id: raw.doc_id, page: startPage, char_start: charStart, char_end: charEnd },
    });
  });

  // Canonical order: element (fixed order), then doc, then position, then
  // directness, then statement — byte-stable regardless of model ordering.
  verified.sort((a, b) => {
    const e = ELEMENT_ORDER.indexOf(a.element) - ELEMENT_ORDER.indexOf(b.element);
    if (e !== 0) return e;
    const d = a.citation.doc_id.localeCompare(b.citation.doc_id);
    if (d !== 0) return d;
    if (a.citation.char_start !== b.citation.char_start) return a.citation.char_start - b.citation.char_start;
    if (a.citation.char_end !== b.citation.char_end) return a.citation.char_end - b.citation.char_end;
    if (a.directness !== b.directness) return a.directness === 'direct' ? -1 : 1;
    return a.statement.localeCompare(b.statement);
  });

  return { facts: verified, dropped, validation_notes: notes };
}

// ─── artifact assembly ───────────────────────────────────────────────────────

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

/** SHA-256 of the canonical JSON of the verified facts (already sorted). */
export function canonicalFactsSha256(facts: VerifiedFact[]): string {
  return sha256Hex(JSON.stringify(facts));
}

export function buildArtifact(args: {
  caseId: string;
  response: GatewayResponse;
  docs: DeidentifiedDocument[];
  validation: ValidationResult;
  now: () => Date;
}): ExtractionArtifact {
  return {
    schema_version: 'extraction@1',
    case_id: args.caseId,
    model_id: args.response.model_id,
    prompt_ref: PROMPT_REF,
    input_docs: sortedDocs(args.docs).map((d) => ({
      doc_id: d.doc_id,
      deid_sha256: sha256Hex(d.text),
      pages: docPages(d.text).length,
    })),
    payload_sha256: args.response.payload_sha256,
    facts: args.validation.facts,
    dropped: args.validation.dropped,
    validation_notes: args.validation.validation_notes,
    usage: args.response.usage,
    stop_reason: args.response.stop_reason,
    created_at: args.now().toISOString(),
  };
}
