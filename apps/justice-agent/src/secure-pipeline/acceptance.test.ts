// ─── Acceptance tests (A3/A4 groundwork) ─────────────────────────────────────
//
//   1. Zero-leak: pipeline output contains ZERO seeded PII values (programmatic).
//   2. Merit preservation: dates / amounts / job title survive redaction.
//   3. Determinism (A3): 3 runs → byte-identical de-identified output —
//      both re-using the token map and from a cold start.
//   4. OCR sanity (A7): the ugliest sample still yields recognizable dates
//      and dollar amounts.
//   5. No-network guard: nothing in the pipeline touches the network (D1–D2
//      hard rule) — in-process trap + static import scan of the module.
//   6. Egress gateway stub throws NOT_IMPLEMENTED.
//
// Assertions print counts / hashes / index labels only — never fixture values.

import { beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureGeneratedFixtures,
  loadCaseSeed,
  FIXTURES,
  GENERATED,
  REPO_ROOT,
  SEEDED_PII_VALUES,
  MERIT_VALUES_NARRATIVE,
} from './test-support';
import { runSecurePipeline } from './pipeline';
import { ingestFile } from './ingest-parse';
import { staticKeyProvider } from './token-map';
import { sendThroughGateway, EgressNotImplementedError } from './egress-gateway';

const KEY = staticKeyProvider(Buffer.alloc(32, 7));
const CLOCK = () => new Date('2026-07-10T00:00:00.000Z');

/** Exact-text documents: content is byte-exact, so zero-leak is provable. */
const exactTextFiles = () => [
  join(FIXTURES, 'seeded-pii.txt'),
  join(FIXTURES, 'sample-email.eml'),
  join(GENERATED, 'seeded-pii.pdf'),
  join(GENERATED, 'sample-memo.docx'),
];
/** OCR documents join the determinism set (Vision output is pinned + deterministic). */
const allFiles = () => [...exactTextFiles(), join(GENERATED, 'scan-medium.png')];

async function runOnce(files: string[], dataDir: string) {
  const outDir = mkdtempSync(join(tmpdir(), 'wsp-out-'));
  const result = await runSecurePipeline({
    caseSeed: loadCaseSeed(),
    files,
    dataDir,
    outDir,
    keyProvider: KEY,
    now: CLOCK,
  });
  return { result, outDir };
}

/**
 * Stable digest of the de-identified output (deid text + redaction reports).
 * custody.json is excluded: it records run metadata (token-map path,
 * ingest timestamps) that is machine/run-local by design.
 */
function digestOutputs(outDir: string): string {
  const hash = createHash('sha256');
  for (const name of readdirSync(outDir).sort()) {
    if (!name.endsWith('.deid.txt') && !name.endsWith('.report.json')) continue;
    hash.update(name).update('\0').update(readFileSync(join(outDir, name))).update('\0');
  }
  return hash.digest('hex');
}

beforeAll(() => {
  ensureGeneratedFixtures();
}, 240_000);

describe('acceptance: zero-leak (A4 groundwork)', () => {
  it('no seeded PII value survives into any pipeline output file', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wsp-data-'));
    const { outDir } = await runOnce(exactTextFiles(), dataDir);

    const haystack = readdirSync(outDir)
      .sort()
      .map((f) => readFileSync(join(outDir, f), 'utf8'))
      .join('\n')
      .toLowerCase();

    const leakedIndexes = SEEDED_PII_VALUES
      .map((value, i) => (haystack.includes(value.toLowerCase()) ? `seeded[${i}]` : null))
      .filter((x): x is string => x !== null);

    expect(leakedIndexes).toEqual([]);
  }, 240_000);

  it('merit facts survive redaction of the narrative', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wsp-data-'));
    const { result } = await runOnce([join(FIXTURES, 'seeded-pii.txt')], dataDir);

    const deidentified = result.documents[0].deidentified.text;
    const lostIndexes = MERIT_VALUES_NARRATIVE
      .map((value, i) => (deidentified.includes(value) ? null : `merit[${i}]`))
      .filter((x): x is string => x !== null);

    expect(lostIndexes).toEqual([]);
  }, 240_000);
});

describe('acceptance: determinism 3x (A3)', () => {
  it('same input → byte-identical output, warm and cold token map', async () => {
    const files = allFiles();

    // Three runs sharing one data dir (token map persists between runs)...
    const sharedData = mkdtempSync(join(tmpdir(), 'wsp-data-'));
    const digests: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { outDir } = await runOnce(files, sharedData);
      digests.push(digestOutputs(outDir));
    }
    // ...plus a cold start in a fresh data dir.
    const coldData = mkdtempSync(join(tmpdir(), 'wsp-data-'));
    const { outDir: coldOut } = await runOnce(files, coldData);
    digests.push(digestOutputs(coldOut));

    expect(new Set(digests).size).toBe(1);
  }, 600_000);
});

describe('acceptance: OCR sanity on the ugliest sample (A7)', () => {
  it('recognizable dates and dollar amounts, with confidence recorded', () => {
    const doc = ingestFile(join(GENERATED, 'scan-ugly.png'), { now: CLOCK });

    const months =
      '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
    const dates = doc.text.match(new RegExp(`${months}\\s+\\d{1,2}\\D{0,2}\\s*\\d{4}`, 'g')) ?? [];
    const dollars = doc.text.match(/\$\s?\d[\d,. ]*/g) ?? [];

    expect(dates.length).toBeGreaterThanOrEqual(3);
    expect(dollars.length).toBeGreaterThanOrEqual(3);
    expect(doc.pages[0].extraction).toBe('ocr');
    expect(doc.pages[0].ocr_confidence).toBeGreaterThan(0.5);
  }, 240_000);
});

describe('acceptance: D1-D2 hard rules', () => {
  it('the pipeline makes zero network calls (in-process trap)', async () => {
    const attempts: string[] = [];
    const trap = (what: string) => () => {
      attempts.push(what);
      throw new Error(`network call attempted: ${what}`);
    };
    const savedFetch = globalThis.fetch;
    const savedHttp = { request: http.request, get: http.get };
    const savedHttps = { request: https.request, get: https.get };
    // @ts-expect-error deliberate trap
    globalThis.fetch = trap('fetch');
    http.request = trap('http.request') as never;
    http.get = trap('http.get') as never;
    https.request = trap('https.request') as never;
    https.get = trap('https.get') as never;
    try {
      const dataDir = mkdtempSync(join(tmpdir(), 'wsp-data-'));
      await runOnce(allFiles(), dataDir);
    } finally {
      globalThis.fetch = savedFetch;
      http.request = savedHttp.request;
      http.get = savedHttp.get;
      https.request = savedHttps.request;
      https.get = savedHttps.get;
    }
    expect(attempts).toEqual([]);
  }, 240_000);

  it('secure-pipeline modules import no network-capable modules', () => {
    const moduleDir = join(REPO_ROOT, 'apps/justice-agent/src/secure-pipeline');
    const banned = /from\s+['"](?:node:)?(?:http|https|net|tls|dgram|dns)['"]|require\(['"](?:node:)?(?:http|https|net|tls|dgram|dns)['"]\)|@anthropic-ai|bedrock|fetch\(/;
    const offenders = readdirSync(moduleDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'test-support.ts')
      .filter((f) => banned.test(readFileSync(join(moduleDir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('egress gateway is a stub that fails closed', async () => {
    await expect(
      sendThroughGateway({ case_id: 'X', documents: [], prompt_ref: 'none' })
    ).rejects.toBeInstanceOf(EgressNotImplementedError);
  });
});
