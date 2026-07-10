# Secure Document Pipeline (Phase 0 — D1–D2)

On-Mini pipeline that turns raw uploaded documents into de-identified text a
frontier model is allowed to see. Governing design: Notion **"🔒 Secure Pilot —
Document Handling Architecture"** + Pre-Build Design Review amendments A3–A7
(2026-06-30).

**Phase 0 invariant: raw document content and PII never leave this machine.**
D1–D2 contains no cloud inference and no network egress of document content at
all — the egress gateway is a stub that throws until D3.

## Flow

```
raw file ──► ingest-parse ──► redact-tokenize ──► de-identified text + redaction report
                │                   │
                │                   └──► token-map (AES-256-GCM, key in macOS Keychain)
                └──► custody record (SHA-256 at ingest, per-page provenance)

egress-gateway (D3, stub): the ONLY door out. Fails closed (A5).
```

- `pipeline.ts` — plain, deterministic, sequential orchestrator (no agent harness; A1).
- `ingest-parse.ts` — PDF / PNG / JPG / HEIC / EML / TXT / DOCX → normalized text
  + per-page provenance (doc id, page, char offsets) + SHA-256 chain of custody.
  Text-layer PDFs are extracted directly; scans/images go through OCR (see
  `OCR-BAKEOFF.md` for the tesseract vs. macOS Vision decision).
- `redact-tokenize.ts` — redact identity, preserve merit. Deterministic regex +
  validators (SSN, EIN, DOB, phone, email, street address, account numbers,
  URLs with identifiers) + case-seeded name dictionary. Dates, dollar amounts,
  job titles and the event sequence are PRESERVED — they are the case.
  Ambiguous spans are tokenized (over-redact, never under-redact).
- `token-map.ts` — encrypted pseudonym store (CLAIMANT_001, EMPLOYER_001, …),
  stable within a case. Key custody: macOS Keychain only (A6).
- `egress-gateway.ts` — D3 stub. Throws `NOT_IMPLEMENTED`.
- `dockit/` — small Swift CLI wrapping macOS PDFKit (text layer) and the Vision
  framework (OCR); also renders synthetic test fixtures. No third-party code.

## Hard rules (enforced by tests)

1. No network calls carrying document content anywhere in D1–D2. No model calls.
2. No PII, document content, or fixture values in logs, error messages, commit
   messages, or test snapshots. Test assertions compare hashes/counts/booleans.
3. The token-map encryption key exists ONLY in the macOS Keychain
   (`wronged.secure-pipeline.pii-key`). Never in Doppler, .env, code, logs, or
   commits.
4. Raw documents, token maps, custody logs and pipeline outputs live under the
   data dir (default `~/Library/Application Support/WrongedSecurePipeline`),
   never inside the repo. `secure-pipeline-data/` and `test-docs/local/` are
   gitignored as a backstop.

## Commands

```bash
# Build the Swift helper (required once per machine / after dockit changes)
bash scripts/build-dockit.sh

# Run the full local pipeline on a folder of documents
pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/run-pipeline.ts \
  --case <case-id> --in <folder> [--out <dir>] [--seed <case-seed.json>]

# Acceptance tests (A3/A4 groundwork: zero-leak, round-trip, 3x determinism, OCR sanity)
pnpm --filter @justice/justice-agent exec vitest run src/secure-pipeline

# Encrypted backup to an external volume (refuses the boot disk)
bash scripts/backup-secure.sh /Volumes/<ExternalDisk>
```
