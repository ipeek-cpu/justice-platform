// ─── Ingest + Parse (A7) ─────────────────────────────────────────────────────
//
// Raw file → normalized text + per-page provenance + chain-of-custody record.
// Accepts PDF, PNG/JPG/HEIC, EML, TXT, DOCX. Everything runs locally:
//
//   - PDF text layers: PDFKit via dockit. Pages without a usable text layer
//     are OCR'd (scanned PDFs).
//   - Images (incl. HEIC phone photos): macOS Vision OCR via dockit — the
//     bake-off winner (see OCR-BAKEOFF.md).
//   - DOCX: macOS textutil (system binary).
//   - EML: minimal MIME parse below (headers + best text part). No attachment
//     extraction in D1–D2; attachments are surfaced as warnings so the
//     operator ingests them as separate files.
//
// A SHA-256 of the raw bytes is computed at ingest (chain of custody) and the
// doc_id is derived from it, so the same file always gets the same id.
// Warnings never contain document content.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CustodyRecord,
  ExtractionMethod,
  IngestedDocument,
  PageProvenance,
  SecureDocFormat,
} from '@justice/shared-types';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const DOCKIT = join(REPO_ROOT, 'apps/justice-agent/bin/dockit');
const BUILD_SCRIPT = join(REPO_ROOT, 'scripts/build-dockit.sh');

/** Pages whose text layer has fewer non-whitespace chars than this are OCR'd. */
const TEXT_LAYER_MIN_CHARS = 25;
/** OCR pages below this mean confidence get a review warning (see OCR-BAKEOFF.md). */
const OCR_CONFIDENCE_WARN = 0.85;
/** Separator between pages in the normalized document text. */
export const PAGE_SEPARATOR = '\f';

export interface IngestOptions {
  /** Injectable clock so acceptance tests are deterministic (A3). */
  now?: () => Date;
}

// ─── dockit bridge ───────────────────────────────────────────────────────────

interface DockitPage {
  page: number;
  text: string;
  confidence: number | null;
  source: string;
}

function ensureDockit(): void {
  if (existsSync(DOCKIT)) return;
  execFileSync('bash', [BUILD_SCRIPT], { stdio: ['ignore', 'ignore', 'pipe'] });
  if (!existsSync(DOCKIT)) {
    throw new Error(`dockit binary missing after build — run: bash ${BUILD_SCRIPT}`);
  }
}

function dockit(args: string[]): DockitPage[] {
  ensureDockit();
  const out = execFileSync(DOCKIT, args, { maxBuffer: 256 * 1024 * 1024 });
  return (JSON.parse(out.toString('utf8')) as { pages: DockitPage[] }).pages;
}

// ─── format detection ────────────────────────────────────────────────────────

const EXT_TO_FORMAT: Record<string, SecureDocFormat> = {
  '.pdf': 'pdf',
  '.png': 'png',
  '.jpg': 'jpg',
  '.jpeg': 'jpg',
  '.heic': 'heic',
  '.eml': 'eml',
  '.txt': 'txt',
  '.md': 'txt', // markdown ingests as plain text
  '.docx': 'docx',
};

/**
 * Extension-less/unknown files (real case folders contain them) are sniffed:
 * plain UTF-8 text with no NUL bytes ingests as 'txt'; anything binary still
 * throws. Deterministic — a pure function of the file bytes.
 */
function sniffText(filePath: string): SecureDocFormat | null {
  const head = readFileSync(filePath).subarray(0, 4096);
  if (head.length === 0) return null;
  if (head.includes(0)) return null; // NUL byte → binary
  return 'txt';
}

export function detectFormat(filePath: string): SecureDocFormat {
  const format = EXT_TO_FORMAT[extname(filePath).toLowerCase()] ?? sniffText(filePath);
  if (!format) {
    throw new Error(`Unsupported document format: "${extname(filePath)}" (${basename(filePath)})`);
  }
  return format;
}

// ─── text normalization ──────────────────────────────────────────────────────

/** CRLF/CR → LF, NFC unicode normalization, strip BOM. Deterministic. */
export function normalizeText(raw: string): string {
  return raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n').normalize('NFC');
}

// ─── EML (minimal MIME) ──────────────────────────────────────────────────────

interface MimePart {
  headers: Map<string, string>;
  body: string; // raw (still transfer-encoded)
}

function parseHeaders(block: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
  }
  return headers;
}

function splitMessage(raw: string): MimePart {
  const sep = raw.search(/\r?\n\r?\n/);
  if (sep === -1) return { headers: parseHeaders(raw), body: '' };
  const headerBlock = raw.slice(0, sep);
  const body = raw.slice(sep).replace(/^\r?\n\r?\n/, '');
  return { headers: parseHeaders(headerBlock), body };
}

function decodeBody(part: MimePart): string {
  const cte = (part.headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  const charset = /charset="?([\w-]+)"?/i.exec(part.headers.get('content-type') ?? '')?.[1]?.toLowerCase();
  let bytes: Buffer;
  if (cte === 'base64') {
    bytes = Buffer.from(part.body.replace(/\s+/g, ''), 'base64');
  } else if (cte === 'quoted-printable') {
    const dequoted = part.body
      .replace(/=\r?\n/g, '') // soft line breaks
      .replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    bytes = Buffer.from(dequoted, 'latin1'); // =XX escapes are raw bytes
  } else {
    bytes = Buffer.from(part.body, 'latin1');
  }
  const enc: BufferEncoding = charset === 'iso-8859-1' || charset === 'latin1' ? 'latin1' : 'utf8';
  return bytes.toString(enc);
}

function stripHtml(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'");
}

/** Depth-first best text part: text/plain > text/html. Notes attachments as warnings. */
function extractEmlText(raw: string, warnings: string[]): string {
  const message = splitMessage(raw);

  function walk(part: MimePart): { plain?: string; html?: string } {
    const ctype = (part.headers.get('content-type') ?? 'text/plain').toLowerCase();
    if (ctype.startsWith('multipart/')) {
      const boundary = /boundary="?([^";]+)"?/i.exec(ctype)?.[1];
      if (!boundary) return {};
      const found: { plain?: string; html?: string } = {};
      for (const chunk of part.body.split(`--${boundary}`).slice(1)) {
        if (chunk.startsWith('--')) break; // closing marker
        const sub = splitMessage(chunk.replace(/^\r?\n/, ''));
        const disposition = (sub.headers.get('content-disposition') ?? '').toLowerCase();
        if (disposition.startsWith('attachment')) {
          warnings.push('eml: attachment present — ingest it as a separate file (not extracted in D1-D2)');
          continue;
        }
        const result = walk(sub);
        found.plain = found.plain ?? result.plain;
        found.html = found.html ?? result.html;
      }
      return found;
    }
    if (ctype.startsWith('text/plain')) return { plain: decodeBody(part) };
    if (ctype.startsWith('text/html')) return { html: decodeBody(part) };
    return {};
  }

  const { plain, html } = walk(message);
  const body = plain ?? (html !== undefined ? stripHtml(html) : undefined);
  if (body === undefined) warnings.push('eml: no text part found — headers only');

  const headerLines: string[] = [];
  for (const name of ['from', 'to', 'cc', 'subject', 'date']) {
    const value = message.headers.get(name);
    if (value) headerLines.push(`${name[0].toUpperCase()}${name.slice(1)}: ${value}`);
  }
  return `${headerLines.join('\n')}\n\n${body ?? ''}`;
}

// ─── per-format extraction ───────────────────────────────────────────────────

interface ExtractedPage {
  text: string;
  extraction: ExtractionMethod;
  ocr_confidence?: number;
}

function extractPages(filePath: string, format: SecureDocFormat, warnings: string[]): ExtractedPage[] {
  switch (format) {
    case 'txt':
      return [{ text: readFileSync(filePath, 'utf8'), extraction: 'native' }];

    case 'docx': {
      const out = execFileSync('/usr/bin/textutil', ['-convert', 'txt', '-stdout', filePath], {
        maxBuffer: 256 * 1024 * 1024,
      });
      return [{ text: out.toString('utf8'), extraction: 'native' }];
    }

    case 'eml':
      return [{ text: extractEmlText(readFileSync(filePath, 'utf8'), warnings), extraction: 'native' }];

    case 'png':
    case 'jpg':
    case 'heic': {
      const [page] = dockit(['ocr', filePath]);
      return [{ text: page?.text ?? '', extraction: 'ocr', ocr_confidence: page?.confidence ?? undefined }];
    }

    case 'pdf': {
      const textPages = dockit(['pdftext', filePath]);
      const needsOcr = textPages.some(
        (p) => p.text.replace(/\s+/g, '').length < TEXT_LAYER_MIN_CHARS
      );
      const ocrPages = needsOcr ? dockit(['ocr', filePath]) : [];
      return textPages.map((p, i) => {
        if (p.text.replace(/\s+/g, '').length >= TEXT_LAYER_MIN_CHARS) {
          return { text: p.text, extraction: 'text-layer' as const };
        }
        const ocr = ocrPages[i];
        return {
          text: ocr?.text ?? '',
          extraction: 'ocr' as const,
          ocr_confidence: ocr?.confidence ?? undefined,
        };
      });
    }
  }
}

// ─── public API ──────────────────────────────────────────────────────────────

export function ingestFile(filePath: string, opts: IngestOptions = {}): IngestedDocument {
  if (!existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const now = opts.now ?? (() => new Date());
  const format = detectFormat(filePath);
  const rawBytes = readFileSync(filePath);
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');
  const docId = sha256.slice(0, 16);

  const warnings: string[] = [];
  const extracted = extractPages(filePath, format, warnings);

  const pages: PageProvenance[] = [];
  let text = '';
  extracted.forEach((page, i) => {
    const pageText = normalizeText(page.text);
    if (i > 0) text += PAGE_SEPARATOR;
    const char_start = text.length;
    text += pageText;
    pages.push({
      doc_id: docId,
      page: i + 1,
      char_start,
      char_end: text.length,
      extraction: page.extraction,
      ...(page.ocr_confidence !== undefined ? { ocr_confidence: page.ocr_confidence } : {}),
    });
    if (pageText.replace(/\s+/g, '').length === 0) {
      warnings.push(`page ${i + 1}: no text extracted`);
    } else if (page.extraction === 'ocr' && (page.ocr_confidence ?? 1) < OCR_CONFIDENCE_WARN) {
      warnings.push(
        `page ${i + 1}: low OCR confidence (${(page.ocr_confidence ?? 0).toFixed(2)}) — review scan quality`
      );
    }
  });

  const methods = new Set(pages.map((p) => p.extraction));
  const custody: CustodyRecord = {
    doc_id: docId,
    file_name: basename(filePath),
    format,
    sha256,
    byte_size: rawBytes.length,
    ingested_at: now().toISOString(),
    extraction: methods.size === 1 ? [...methods][0] : 'mixed',
  };

  return { custody, text, pages, warnings };
}
