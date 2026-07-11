// ─── CourtListener egress tests (A5, D5) — offline, injected transport ───────
//
// Case-law search is the second egress door. It obeys the SAME fail-closed
// rules as Bedrock: every URL + param value is scanned per attempt against the
// token map and the seed-armed detectors, and any hit blocks with zero bytes
// sent. Queries are built by callers from statute/doctrine terms only — and
// scanned anyway (belt-and-suspenders). Transport is the first-party curl
// binary; here it is injected so nothing is spawned.

import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaseSeed } from '@justice/shared-types';
import { FIXTURES, loadCaseSeed } from './test-support';
import { staticKeyProvider, TokenMap } from './token-map';
import { Redactor } from './redact-tokenize';
import {
  EgressBlockedError,
  searchCaseLaw,
  type CaseLawFetchOptions,
  type ExecLike,
} from './egress-gateway';

const KEY = staticKeyProvider(Buffer.alloc(32, 13));
const CLOCK = () => new Date('2026-07-10T00:00:00.000Z');

let dataDir: string;
let seed: CaseSeed;
let tokenMap: TokenMap;

function opts(over: Partial<CaseLawFetchOptions> = {}): CaseLawFetchOptions {
  return { dataDir, caseId: seed.case_id, tokenMap, caseSeed: seed, now: CLOCK, ...over };
}

function spyExec(results: { stdout?: string; stderr?: string; code: number }[]) {
  const calls: { bin: string; args: readonly string[] }[] = [];
  const fn: ExecLike = async (bin, args) => {
    calls.push({ bin, args });
    const r = results[Math.min(calls.length - 1, results.length - 1)];
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.code };
  };
  return { fn, calls };
}

const okBody = (n: number) =>
  JSON.stringify({ count: n, results: Array.from({ length: n }, (_, i) => ({ id: i })) }) + '\n200';

function egressLog(): Record<string, unknown>[] {
  const p = join(dataDir, 'cases', seed.case_id, 'egress-log.jsonl');
  return existsSync(p)
    ? readFileSync(p, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l))
    : [];
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'wsp-caselaw-'));
  seed = loadCaseSeed();
  tokenMap = await TokenMap.open(seed.case_id, { dataDir, keyProvider: KEY, now: CLOCK });
  // Populate the map with real seeded values (as redaction would).
  const redactor = new Redactor(seed, tokenMap, { now: CLOCK });
  redactor.redactDocument('feedfacecafebeef', readFileSync(join(FIXTURES, 'seeded-pii.txt'), 'utf8'));
});

describe('case-law egress: clean statute/doctrine queries', () => {
  it('scans, sends via curl once, parses JSON, logs kind=http_get outcome=sent', async () => {
    const { fn, calls } = spyExec([{ stdout: okBody(2), code: 0 }]);
    const res = await searchCaseLaw(
      { q: '740 ILCS 174 retaliation whistleblower', type: 'o', court: 'illappct' },
      opts({ exec: fn })
    );

    expect(calls.length).toBe(1);
    expect(calls[0].bin).toBe('/usr/bin/curl');
    const url = calls[0].args[calls[0].args.length - 1];
    expect(url.startsWith('https://www.courtlistener.com/api/rest/v4/search/?')).toBe(true);
    expect(calls[0].args).toContain('--proto');
    expect(calls[0].args).toContain('=https');

    expect(res.http_status).toBe(200);
    expect((res.body as { count: number }).count).toBe(2);

    const last = egressLog().at(-1)!;
    expect(last.kind).toBe('http_get');
    expect(last.outcome).toBe('sent');
    expect(last.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    // The URL hash is over the exact sent URL.
    expect(last.model_id).toBe('courtlistener/rest-v4');
  });

  it('builds a deterministic URL (sorted params) regardless of input key order', async () => {
    const a = spyExec([{ stdout: okBody(1), code: 0 }]);
    const b = spyExec([{ stdout: okBody(1), code: 0 }]);
    await searchCaseLaw({ q: 'sox 806', type: 'o', court: 'ca7' }, opts({ exec: a.fn }));
    await searchCaseLaw({ court: 'ca7', type: 'o', q: 'sox 806' }, opts({ exec: b.fn }));
    expect(a.calls[0].args.at(-1)).toBe(b.calls[0].args.at(-1));
  });
});

describe('case-law egress: fail-closed canary', () => {
  it('a query seeded with a token-map value is BLOCKED before curl runs', async () => {
    const rawValues = tokenMap.rawValues();
    expect(rawValues.length).toBeGreaterThan(5);

    // Simulate an operator error: a case fact (a real seeded value) leaks into
    // the query. It must be blocked before any transport.
    const { fn, calls } = spyExec([{ stdout: okBody(1), code: 0 }]);
    await expect(
      searchCaseLaw({ q: `retaliation ${rawValues[0]}` }, opts({ exec: fn }))
    ).rejects.toBeInstanceOf(EgressBlockedError);
    expect(calls.length).toBe(0);

    const last = egressLog().at(-1)!;
    expect(last.kind).toBe('http_get');
    expect(last.outcome).toBe('blocked');
  });

  it('detector-shaped values in a query (e.g. an email) are blocked too', async () => {
    const { fn, calls } = spyExec([{ stdout: okBody(1), code: 0 }]);
    await expect(
      searchCaseLaw({ q: 'whistleblower contact me@example.com' }, opts({ exec: fn }))
    ).rejects.toBeInstanceOf(EgressBlockedError);
    expect(calls.length).toBe(0);
  });
});

describe('case-law egress: transport error handling', () => {
  it('retries on HTTP 429/5xx then succeeds, one log line per attempt', async () => {
    const { fn, calls } = spyExec([
      { stdout: '\n429', code: 0 },
      { stdout: '\n503', code: 0 },
      { stdout: okBody(1), code: 0 },
    ]);
    const slept: number[] = [];
    const res = await searchCaseLaw(
      { q: 'flsa retaliation' },
      opts({ exec: fn, sleep: async (ms) => void slept.push(ms) })
    );
    expect(calls.length).toBe(3);
    expect(slept).toEqual([2000, 8000]);
    expect(res.attempts).toBe(3);
    const tail = egressLog().slice(-3);
    expect(tail.map((e) => e.outcome)).toEqual(['transport_error', 'transport_error', 'sent']);
    expect(tail[0].error_class).toBe('throttle');
    expect(tail[1].error_class).toBe('server');
  });

  it('a 4xx client error is terminal (no retry)', async () => {
    const { fn, calls } = spyExec([{ stdout: '\n404', code: 0 }]);
    await expect(searchCaseLaw({ q: 'x' }, opts({ exec: fn }))).rejects.toMatchObject({
      code: 'EGRESS_TRANSPORT',
      errorClass: 'client',
    });
    expect(calls.length).toBe(1);
  });

  it('the egress log never contains a raw token-map value', async () => {
    const logText = JSON.stringify(egressLog()).toLowerCase();
    const leaked = tokenMap
      .rawValues()
      .map((v, i) => (logText.includes(v.toLowerCase()) ? `value[${i}]` : null))
      .filter((x): x is string => x !== null);
    expect(leaked).toEqual([]);
  });
});
