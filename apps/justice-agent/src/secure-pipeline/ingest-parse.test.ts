// ─── Ingest format handling (md + extension-less sniffing) ───────────────────

import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectFormat, ingestFile } from './ingest-parse';

const CLOCK = () => new Date('2026-07-10T00:00:00.000Z');
const dir = mkdtempSync(join(tmpdir(), 'wsp-ingest-'));

describe('format detection for real-world case folders', () => {
  it('markdown ingests as plain text', () => {
    const p = join(dir, 'chronology.md');
    writeFileSync(p, '# Timeline\n\nOn a Tuesday the meeting happened.\n');
    expect(detectFormat(p)).toBe('txt');
    const doc = ingestFile(p, { now: CLOCK });
    expect(doc.custody.format).toBe('txt');
    expect(doc.text).toContain('the meeting happened');
    expect(doc.pages.length).toBe(1);
  });

  it('extension-less plain-text files are sniffed and ingested as text', () => {
    const p = join(dir, 'Contents of email sent on 11_25');
    writeFileSync(p, 'Subject line here\n\nBody of the note, plain text.\n');
    expect(detectFormat(p)).toBe('txt');
    const doc = ingestFile(p, { now: CLOCK });
    expect(doc.text).toContain('Body of the note');
  });

  it('extension-less binary files still fail loudly', () => {
    const p = join(dir, 'mystery-blob');
    writeFileSync(p, Buffer.from([0x89, 0x50, 0x00, 0x47, 0x0d, 0x0a, 0x00, 0x00]));
    expect(() => detectFormat(p)).toThrow(/Unsupported document format/);
  });

  it('empty extension-less files still fail loudly', () => {
    const p = join(dir, 'empty-file');
    writeFileSync(p, '');
    expect(() => detectFormat(p)).toThrow(/Unsupported document format/);
  });
});
