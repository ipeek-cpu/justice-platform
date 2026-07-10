// OCR bake-off (A7): tesseract vs. macOS Vision on the synthetic scan set.
//
// Scores each engine against test-docs/fixtures/scan-groundtruth.txt:
//   - character similarity (normalized Levenshtein, lowercased, collapsed ws)
//   - date recall     — % of ground-truth dates present in OCR output
//   - dollar recall   — % of ground-truth $amounts present EXACTLY (a garbled
//                       amount is a miss: amounts are merit, close ≠ correct)
//   - determinism     — two runs must produce identical output
//   - wall time
//
// Prints a metrics-only report (never OCR text — no fixture values in output)
// suitable for pasting into OCR-BAKEOFF.md.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '../../../../..');
const DOCKIT = join(REPO, 'apps/justice-agent/bin/dockit');
const GEN = join(REPO, 'test-docs/generated');
const TRUTH_PATH = join(REPO, 'test-docs/fixtures/scan-groundtruth.txt');

const SAMPLES = ['scan-clean.png', 'scan-medium.png', 'scan-ugly.png'];

// ─── text normalization + metrics ────────────────────────────────────────────

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i, ...new Array<number>(n)];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

const charSimilarity = (truth: string, ocr: string) => {
  const a = norm(truth), b = norm(ocr);
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
};

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const dateRe = new RegExp(`(?:${MONTHS})\\s+\\d{1,2}(?:\\s*[,:.]\\s*|\\s+)\\d{4}`, 'gi');
const dollarRe = /\$\s?\d{1,3}(?:[,.]\d{3})*(?:\.\d{2})?/g;

/** "February 3, 2026" / "February 3: 2026" → "february 3 2026" */
const normDate = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** "$3,365.38" → "336538" (digit identity — any digit error is a miss) */
const normDollar = (s: string) => s.replace(/\D+/g, '');

function recall(truthMatches: string[], ocrText: string, re: RegExp, normFn: (s: string) => string) {
  const ocrSet = new Set((ocrText.match(re) ?? []).map(normFn));
  const truthSet = [...new Set(truthMatches.map(normFn))];
  const hit = truthSet.filter((t) => ocrSet.has(t)).length;
  return { hit, total: truthSet.length };
}

// ─── engines ─────────────────────────────────────────────────────────────────

function runVision(image: string): string {
  const out = execFileSync(DOCKIT, ['ocr', image], { maxBuffer: 64 * 1024 * 1024 });
  const doc = JSON.parse(out.toString('utf8')) as { pages: { text: string }[] };
  return doc.pages.map((p) => p.text).join('\n');
}

const runTesseract = (psm: string) => (image: string): string =>
  execFileSync('tesseract', [image, 'stdout', '--psm', psm], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], // tesseract chatters on stderr
  }).toString('utf8');

// ─── run ─────────────────────────────────────────────────────────────────────

const truth = readFileSync(TRUTH_PATH, 'utf8');
const truthDates = truth.match(dateRe) ?? [];
const truthDollars = truth.match(dollarRe) ?? [];

console.log(`ground truth: ${new Set(truthDates.map(normDate)).size} unique dates, ${new Set(truthDollars.map(normDollar)).size} unique dollar amounts\n`);
console.log('| sample | engine | char sim | date recall | dollar recall | deterministic | ms |');
console.log('| --- | --- | --- | --- | --- | --- | --- |');

const engines: [string, (img: string) => string][] = [
  ['vision', runVision],
  ['tesseract psm3', runTesseract('3')],
  ['tesseract psm6', runTesseract('6')],
];

for (const sample of SAMPLES) {
  const img = join(GEN, sample);
  if (!existsSync(img)) throw new Error(`missing ${img} — run test-docs/generate-fixtures.sh`);
  for (const [name, run] of engines) {
    const t0 = Date.now();
    const text1 = run(img);
    const ms = Date.now() - t0;
    const text2 = run(img);
    const deterministic = text1 === text2;
    const sim = charSimilarity(truth, text1);
    const d = recall(truthDates, text1, dateRe, normDate);
    const $ = recall(truthDollars, text1, dollarRe, normDollar);
    console.log(
      `| ${sample} | ${name} | ${(sim * 100).toFixed(1)}% | ${d.hit}/${d.total} | ${$.hit}/${$.total} | ${deterministic ? 'yes' : 'NO'} | ${ms} |`
    );
  }
}
