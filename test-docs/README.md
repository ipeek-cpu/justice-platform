# test-docs — designated sample-document folder (secure pipeline)

This is the designated test-document folder for the secure pipeline (A7).

## Layout

- `fixtures/` — **committed, 100% synthetic.** Every name, SSN, address, phone,
  email, account number, and EIN is fake (SSNs are canonical specimen values;
  phones are 555-01xx fictional range; emails use example.com/example.org).
  These seed the acceptance tests: the pipeline output must contain ZERO of the
  seeded values. Do not put anything real in here, ever.
- `generated/` — **gitignored.** Derived binary fixtures (PDFs, PNG "scans",
  HEIC, DOCX) rebuilt from `fixtures/` by `generate-fixtures.sh`.
- `local/` — **gitignored.** Drop real/pilot sample documents here to exercise
  the pipeline manually (e.g. the "ugliest real document" check, A7). Nothing
  in this folder is ever committed; raw pilot documents still belong in the
  pipeline data dir, not the repo — this folder is a scratch input area only.

## Regenerating derived fixtures

```bash
bash test-docs/generate-fixtures.sh
```

Produces in `generated/`:

| file | what it exercises |
| --- | --- |
| `seeded-pii.pdf` | text-layer PDF extraction (no OCR) |
| `scan-clean.png` / `scan-medium.png` / `scan-ugly.png` | Vision/tesseract OCR at three degradation levels |
| `scan-ugly-imageonly.pdf` | scanned PDF with NO text layer (forces OCR path) |
| `sample-photo.heic` | HEIC phone-photo ingestion |
| `sample-memo.docx` | DOCX ingestion (textutil) |

`fixtures/scan-groundtruth.txt` is the exact text rendered into the scan
images — the OCR bake-off scores engines against it (character similarity +
date/dollar recall).
