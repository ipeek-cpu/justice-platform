# OCR Bake-off (A7) — macOS Vision vs. tesseract

**Decision: macOS Vision framework (via the local `dockit` Swift CLI). Winner on accuracy.**

Date: 2026-07-10 · Machine: Mac Mini (Apple Silicon), macOS 26 · tesseract 5.x
(Homebrew, eng) · Vision `VNRecognizeTextRequest` rev 3, accurate mode, en-US.

## Method

No real pilot documents had arrived yet (per design: "the pipeline does not
wait on them"), so the bench is synthetic: `test-docs/fixtures/scan-groundtruth.txt`
(a termination-letter fixture containing 4 unique dates and 4 unique dollar
amounts) rendered to three PNG "scans" by `dockit makescan`:

- **clean** — 200 dpi, straight, white paper
- **medium** — 0.6° skew, 80% scale, JPEG q0.7 roundtrip
- **ugly** — 1.8° skew, 55% scale (~110 dpi), gray paper, 4% salt-and-pepper
  noise, JPEG q0.35 roundtrip — a deliberate worst-case proxy for a bad phone
  photo, at the edge of human readability

Scoring (see `scripts/ocr-bakeoff.ts`): character similarity = normalized
Levenshtein; date/dollar recall = exact-value recovery (a garbled digit is a
**miss** — amounts are merit). Each engine run twice per sample to check
determinism. Report contains metrics only, never extracted text.

## Results

| sample | engine | char sim | date recall | dollar recall | deterministic | ms |
| --- | --- | --- | --- | --- | --- | --- |
| scan-clean.png | vision | 100.0% | 4/4 | 4/4 | yes | 355 |
| scan-clean.png | tesseract psm3 | 100.0% | 4/4 | 4/4 | yes | 396 |
| scan-clean.png | tesseract psm6 | 100.0% | 4/4 | 4/4 | yes | 376 |
| scan-medium.png | vision | 100.0% | 4/4 | 4/4 | yes | 339 |
| scan-medium.png | tesseract psm3 | 100.0% | 4/4 | 4/4 | yes | 381 |
| scan-medium.png | tesseract psm6 | 100.0% | 4/4 | 4/4 | yes | 341 |
| scan-ugly.png | vision | **86.3%** | **3/4** | **1/4** | yes | 353 |
| scan-ugly.png | tesseract psm3 | 0.0% (no text found) | 0/4 | 0/4 | yes | 95 |
| scan-ugly.png | tesseract psm6 | 32.6% | 0/4 | 0/4 | yes | 835 |

## Why Vision

1. **Accuracy on degraded input is the whole game** (real evidence = scans +
   phone screenshots). On the worst-case sample Vision keeps 86% of characters
   and 3 of 4 dates; tesseract's best configuration keeps a third of the
   characters and zero exact dates/amounts. tesseract's auto page segmentation
   (psm3) finds no text at all on the noisy image — it needs per-document
   tuning we don't want in a deterministic pipeline.
2. **Native formats.** Vision reads HEIC (phone photos) directly; tesseract
   requires a conversion step.
3. **Zero third-party surface.** Vision is a system framework — no external
   code touches raw privileged documents. tesseract would add a Homebrew
   dependency inside the trust boundary.
4. **Determinism (A3):** both engines were byte-identical across repeat runs;
   dockit pins Vision to model revision 3 so OS updates don't silently change
   extraction.

## Caveats recorded

- **Vision's per-page confidence is optimistic** (0.96 on the ugly sample
  despite digit errors). Confidence is used only to *flag* pages for human
  review (`ocr_confidence` in provenance + a warning below 0.85 — see
  ingest-parse); it must never be treated as a redaction guarantee.
- On the ugly sample Vision recovered 1/4 dollar amounts *exactly* (digit
  substitutions in three). Consequence for the pilot: documents that scan this
  badly get flagged for re-photograph/re-scan rather than silently ingested —
  the OCR-sanity acceptance test encodes "dates and dollar amounts are
  recognizable," and per-page confidence + warnings surface quality to the
  operator. **A7 gate on real documents still applies:** when Scott's ugliest
  real document arrives, run `dockit ocr` on it and compare before relying on
  extraction quality (drop it in `test-docs/local/`).
- Re-run the bench any time with:
  `pnpm --filter @justice/justice-agent exec tsx src/secure-pipeline/scripts/ocr-bakeoff.ts`

## Consequence

`ingest-parse.ts` uses `dockit ocr` (Vision) for all image OCR and for PDF
pages with no usable text layer. tesseract is **not** a pipeline dependency
(installed on this machine only as a bake-off comparator).
