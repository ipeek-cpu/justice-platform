// ─── Acceptance tests (A3/A4 groundwork) ─────────────────────────────────────
//
//   1. Zero-leak: pipeline output contains ZERO seeded PII values (programmatic).
//   2. Merit preservation: dates / amounts / job title survive redaction.
//   3. Determinism (A3): 3 runs → byte-identical de-identified output —
//      both re-using the token map and from a cold start.
//   4. OCR sanity (A7): the ugliest sample still yields recognizable dates
//      and dollar amounts.
//   5. No-network guard: the local pipeline makes zero network calls
//      (in-process trap), and a RECURSIVE static scan proves the egress
//      gateway is the only module in the tree with any egress capability
//      (single chokepoint, A5) — no in-process network API exists anywhere;
//      the only transport is the aws CLI subprocess inside egress-gateway.ts.
//      (Gateway behavior itself — fail-closed scan, logging, retries — is
//      covered offline in egress-gateway.test.ts.)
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
import { buildArtifact, validateExtraction } from './extraction';
import { scoreElements } from './score-elements';
import type { GatewayResponse } from './egress-gateway';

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
    globalThis.fetch = trap('fetch') as never;
    http.request = trap('http.request') as never;
    http.get = trap('http.get') as never;
    https.request = trap('https.request') as never;
    https.get = trap('https.get') as never;
    try {
      const dataDir = mkdtempSync(join(tmpdir(), 'wsp-data-'));
      const { result } = await runOnce(allFiles(), dataDir);

      // The whole LOCAL path stays offline — extraction validation and
      // scoring too (the gateway is the only door out, and it is not called).
      const docs = result.documents.map((d) => d.deidentified);
      const offlineResponse: GatewayResponse = {
        tool_input: { facts: [] },
        stop_reason: 'tool_use',
        usage: { input_tokens: 0, output_tokens: 0 },
        payload_sha256: '0'.repeat(64),
        model_id: 'offline-trap',
        attempts: 1,
      };
      const validation = validateExtraction(offlineResponse.tool_input, docs);
      const determinations = scoreElements(
        buildArtifact({
          caseId: result.case_id,
          response: offlineResponse,
          docs,
          validation,
          now: CLOCK,
        }),
        result.documents.map((d) => ({ doc_id: d.custody.doc_id, pages: d.pages })),
        docs
      );
      expect(determinations.tier).toBe('long_shot'); // empty extraction scores nothing
    } finally {
      globalThis.fetch = savedFetch;
      http.request = savedHttp.request;
      http.get = savedHttp.get;
      https.request = savedHttps.request;
      https.get = savedHttps.get;
    }
    expect(attempts).toEqual([]);
  }, 240_000);

  it('single egress chokepoint: only the gateway has egress capability (recursive scan)', () => {
    const moduleDir = join(REPO_ROOT, 'apps/justice-agent/src/secure-pipeline');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) => {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) return walk(full);
          return entry.name.endsWith('.ts') &&
            !entry.name.endsWith('.test.ts') &&
            entry.name !== 'test-support.ts'
            ? [full]
            : [];
        });

    // R1: no in-process network import anywhere — not even the gateway
    // (its only transport is the aws CLI subprocess).
    const bannedImport =
      /from\s+['"](?:node:)?(?:https?|http2|net|tls|dgram|dns|undici|axios|got|node-fetch|ws)['"]|require\(\s*['"](?:node:)?(?:https?|http2|net|tls|dgram|dns|undici|axios|got|node-fetch|ws)['"]\s*\)/;
    // R2: no network-client strings anywhere.
    const bannedString = /fetch\s*\(|@anthropic-ai|XMLHttpRequest|WebSocket/;
    // R3 + R6: every Bedrock/AWS/CourtListener reference lives ONLY in
    // egress-gateway.ts (the single external-egress module — Bedrock AND
    // case-law now leave only through it).
    const gatewayOnlyWord = /bedrock/i;
    // The egress ENDPOINT + transport binary are gateway-only. The
    // provenance literal 'courtlistener' (VerifiedPrecedent.source) is a data
    // value, not egress capability, so we confine the host + curl, not the
    // bare word.
    const gatewayOnlyStrings = /AWS_|justice-bedrock|bedrock-runtime|courtlistener\.com|\/usr\/bin\/curl/;
    // R4 + R5: subprocess capability allowlist — dockit/textutil (ingest),
    // Keychain `security` (token map), aws CLI (gateway), bake-off bench.
    const subprocessAllow = new Set([
      'ingest-parse.ts',
      'token-map.ts',
      'egress-gateway.ts',
      join('scripts', 'ocr-bakeoff.ts'),
    ]);
    const childProcImport =
      /from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\)/;
    // Bare call sites only — `(?<!\.)` keeps RegExp.prototype.exec() out of scope.
    const execCall = /(?<!\.)\b(?:spawn|execFile|execFileSync|execSync|exec|fork)\s*\(/;

    const offenders: string[] = [];
    for (const file of walk(moduleDir)) {
      const src = readFileSync(file, 'utf8');
      const rel = file.slice(moduleDir.length + 1);
      const isGateway = rel === 'egress-gateway.ts';
      if (bannedImport.test(src)) offenders.push(`${rel}: in-process network import`);
      if (bannedString.test(src)) offenders.push(`${rel}: banned network-client string`);
      if (!isGateway && (gatewayOnlyWord.test(src) || gatewayOnlyStrings.test(src))) {
        offenders.push(`${rel}: bedrock/aws reference outside the gateway`);
      }
      if (!subprocessAllow.has(rel)) {
        if (childProcImport.test(src)) offenders.push(`${rel}: child_process import`);
        if (execCall.test(src)) offenders.push(`${rel}: subprocess call site`);
      }
    }
    expect(offenders).toEqual([]);

    // Non-vacuous: the gateway really is the (only) Bedrock + case-law module.
    const gatewaySrc = readFileSync(join(moduleDir, 'egress-gateway.ts'), 'utf8');
    expect(gatewayOnlyWord.test(gatewaySrc)).toBe(true);
    expect(gatewaySrc.includes('courtlistener.com')).toBe(true);
    expect(gatewaySrc.includes("'/usr/bin/curl'")).toBe(true);
    expect(gatewaySrc.includes('bedrock-runtime')).toBe(true);
    expect(gatewaySrc.includes("'justice-bedrock'")).toBe(true);
  });
});
