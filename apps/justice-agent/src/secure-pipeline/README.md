# Secure Document Pipeline (Phase 0 — D1–D4)

On-Mini pipeline that turns raw uploaded documents into de-identified text a
frontier model is allowed to see, extracts six-element facts through a
fail-closed egress gateway, and scores them with a pure deterministic rubric.
Governing design: Notion **"🔒 Secure Pilot — Document Handling Architecture"**
+ Pre-Build Design Review amendments A1–A7 (2026-06-30).

**Phase 0 invariant: raw document content and PII never leave this machine.**
The only thing that ever leaves is a de-identified extract that passed the
gateway's fail-closed scan (A5), bound for the pinned Bedrock model (A2).

## Flow

```
raw file ──► ingest-parse ──► redact-tokenize ──► de-identified text + redaction report
                │                   │
                │                   └──► token-map (AES-256-GCM, key in macOS Keychain)
                └──► custody record (SHA-256 at ingest, per-page provenance)

de-identified docs ──► extraction.ts (versioned prompt + forced tool schema)
        ──► egress-gateway.ts — the ONLY door out (A5):
              per-attempt fail-closed scan (token-map raw values + PII detectors)
              → blocked: alert + log, NOTHING sent  |  clean: aws CLI converse
                (pinned model, temperature 0), append-only egress-log.jsonl
        ──► validator (quotes located locally → char offsets/pages) ──► extraction.json
        ──► score-elements.ts (pure rubric r1.0.0-d4) ──► determinations.json + tier
        ──► cold-record stamp (SHA-256 manifest of inputs + every run output)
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
- `egress-gateway.ts` — the single egress chokepoint (A5). Fail-closed scan of
  the exact outbound payload against every token-map raw value AND the
  policy-v1 detectors; append-only `egress-log.jsonl` (hashes/metadata only);
  block alerts under `alerts/`; transport = first-party `aws` CLI
  (`bedrock-runtime converse`, profile `justice-bedrock`, region `us-east-1`),
  model pinned via `BEDROCK_MODEL_ID` (Doppler, no fallback), temperature 0,
  forced tool-use, bounded fixed-backoff retries with per-attempt re-scan.
- `extraction.ts` — versioned prompt/schema (`six-element-extraction@1.0.0`):
  the model returns FACTS only (element, statement, verbatim quote, doc, page,
  directness); the validator locates quotes deterministically and computes
  char offsets/pages locally; unlocatable facts are dropped, never repaired.
- `score-elements.ts` — pure deterministic rubric (`r1.1.0-d4`): merit elements
  score on fact EXISTENCE (never counts — more documents can never inflate
  merit); every determination surface (score, basis, citation) depends only on
  stable features (existence + primary citations, never raw fact counts);
  evidence_quality from determination-level signals (corroboration/
  directness-coverage/fidelity, 0–7 points; extraction hygiene is reported,
  not scored); tier thresholds mirror WS7 (`trueCount ≥5 strong / ≥3 solid /
  else long_shot`). `determinations.json` carries no timestamps — determinism
  (A3) is a byte comparison of that file.
- `dockit/` — small Swift CLI wrapping macOS PDFKit (text layer) and the Vision
  framework (OCR); also renders synthetic test fixtures. No third-party code.

## Hard rules (enforced by tests)

1. The egress gateway is the ONLY module with egress capability, and its only
   transport is the `aws` CLI subprocess — a recursive static scan bans
   in-process network APIs tree-wide and confines every Bedrock/AWS reference
   to `egress-gateway.ts`. Blocked payloads send ZERO bytes (never
   strip-and-forward).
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

# Run the LOCAL pipeline only (ingest → redact; nothing leaves the machine)
pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/run-pipeline.ts \
  --case <case-id> --in <folder> [--out <dir>] [--seed <case-seed.json>]

# Full case run: ingest → redact → extract (gateway) → score → cold-record stamp
doppler run -p justice-platform -c dev -- \
  pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/run-case.ts \
  --case <case-id> (--in <folder> | --manifest <manifest.json>) --seed <case-seed.json> \
  [--out <dir>] [--data <dir>] [--local-only]
# --manifest: JSON {"files": [...]} — explicit, human-confirmed input list for real cases.
# Any input path matching /prereg/i is refused (the sealed record is never ingested).

# Offline acceptance tests (zero-leak, determinism, OCR sanity, chokepoint scan,
# gateway canary/retries, validator, scorer) — makes zero network calls
pnpm --filter @justice/justice-agent exec vitest run src/secure-pipeline

# LIVE acceptance tests (real Bedrock, fixtures only): smoke, live canary,
# determinism 3x — requires doppler for BEDROCK_MODEL_ID
SECURE_PIPELINE_LIVE=1 doppler run -p justice-platform -c dev -- \
  pnpm --filter @justice/justice-agent exec vitest run src/secure-pipeline/live.acceptance.test.ts

# Airplane test: local-only path under an OS-level deny-network sandbox
bash apps/justice-agent/src/secure-pipeline/scripts/airplane-test.sh   # from repo root

# CloudWatch reconciliation (egress-log counts vs model-invocation logs)
pnpm --filter @justice/justice-agent exec tsx scripts/verify-bedrock-cloudwatch.ts \
  --since <ISO> --until <ISO> [--expect <n>]

# Encrypted backup to an external volume (refuses the boot disk)
bash scripts/backup-secure.sh /Volumes/<ExternalDisk>
```
