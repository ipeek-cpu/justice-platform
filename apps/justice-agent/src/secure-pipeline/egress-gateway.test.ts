// ─── Egress gateway offline tests (A5) ───────────────────────────────────────
//
// Everything here runs with an injected ExecLike — no subprocess is ever
// spawned, no byte can leave the machine. The offline canary is the heart:
// for EVERY raw value in the case token map (the literal A5 wording), a
// payload seeded with that value must be blocked BEFORE the transport is
// invoked, with an alert written and a `blocked` log line appended.
//
// RULE (same as acceptance.test.ts): assertions compare counts, booleans,
// hashes and index labels — never fixture values.

import { beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaseSeed, DeidentifiedDocument } from '@justice/shared-types';
import { FIXTURES, loadCaseSeed, SEEDED_PII_VALUES } from './test-support';
import { staticKeyProvider, TokenMap } from './token-map';
import { Redactor } from './redact-tokenize';
import {
  EgressBlockedError,
  EgressConfigError,
  EgressPayloadTooLargeError,
  EgressResponseError,
  EgressTransportError,
  resolveModelId,
  sendThroughGateway,
  verifyPayloadClean,
  type EgressRequest,
  type ExecLike,
  type GatewayOptions,
  type GatewaySendSpec,
} from './egress-gateway';

const KEY = staticKeyProvider(Buffer.alloc(32, 9));
const CLOCK = () => new Date('2026-07-10T00:00:00.000Z');
const MODEL = 'test-model-pin';

const TOOL = {
  name: 'record_extraction',
  description: 'Record extracted facts as structured data.',
  inputSchema: { type: 'object', properties: { facts: { type: 'array' } }, required: ['facts'] },
};
const SYSTEM =
  'You are a fact extractor for employment disputes. Extract only facts stated verbatim in the provided de-identified documents. Never score, rank, or conclude.';

const specWith = (user: string): GatewaySendSpec => ({ system: SYSTEM, user, tool: TOOL });

const okStdout = (input: unknown) =>
  JSON.stringify({
    output: {
      message: {
        role: 'assistant',
        content: [{ toolUse: { toolUseId: 't1', name: 'record_extraction', input } }],
      },
    },
    stopReason: 'tool_use',
    usage: { inputTokens: 1200, outputTokens: 340, totalTokens: 1540 },
  });

interface ExecResult {
  stdout?: string;
  stderr?: string;
  code: number;
}

function spyExec(results: ExecResult[]) {
  const calls: { bin: string; args: readonly string[]; stdin: string; env: Record<string, string> }[] = [];
  const fn: ExecLike = async (bin, args, stdin, env) => {
    calls.push({ bin, args, stdin, env });
    const r = results[Math.min(calls.length - 1, results.length - 1)];
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.code };
  };
  return { fn, calls };
}

// Shared fixture context: a real token map populated by really redacting the
// seeded-PII fixture narrative, exactly as the pipeline would.
let dataDir: string;
let seed: CaseSeed;
let tokenMap: TokenMap;
let deid: DeidentifiedDocument;
let request: EgressRequest;

function gatewayOpts(overrides: Partial<GatewayOptions> = {}): GatewayOptions {
  return { dataDir, tokenMap, caseSeed: seed, modelId: MODEL, now: CLOCK, ...overrides };
}

function readLog(): string[] {
  const p = join(dataDir, 'cases', seed.case_id, 'egress-log.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8').trimEnd().split('\n') : [];
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'wsp-egress-'));
  seed = loadCaseSeed();
  tokenMap = await TokenMap.open(seed.case_id, { dataDir, keyProvider: KEY, now: CLOCK });
  const redactor = new Redactor(seed, tokenMap, { now: CLOCK });
  const narrative = readFileSync(join(FIXTURES, 'seeded-pii.txt'), 'utf8');
  deid = redactor.redactDocument('feedfacecafebeef', narrative);
  request = { case_id: seed.case_id, documents: [deid], prompt_ref: 'gateway-test@0' };
});

describe('gateway canary: fail closed on every raw token-map value (A5)', () => {
  it('blocks a payload seeded with ANY raw map value, before the transport is invoked', async () => {
    const rawValues = tokenMap.rawValues();
    expect(rawValues.length).toBeGreaterThan(10); // fixture corpus really populated the map

    const notBlocked: string[] = [];
    let alerts = 0;
    for (let i = 0; i < rawValues.length; i++) {
      const { fn, calls } = spyExec([{ stdout: okStdout({ facts: [] }), code: 0 }]);
      const spec = specWith(
        `<document doc_id="feedfacecafebeef" pages="1">\nOne planted value follows: ${rawValues[i]}\n</document>`
      );
      try {
        await sendThroughGateway(request, spec, gatewayOpts({ exec: fn }));
        notBlocked.push(`raw[${i}]`);
      } catch (err) {
        if (!(err instanceof EgressBlockedError)) throw err;
        alerts++;
        expect(calls.length, `raw[${i}] must block before exec`).toBe(0);
        expect(err.hits.length).toBeGreaterThan(0);
        expect(existsSync(err.alertPath)).toBe(true);
      }
    }
    expect(notBlocked).toEqual([]);
    expect(alerts).toBe(rawValues.length);

    const blockedLines = readLog().filter((l) => JSON.parse(l).outcome === 'blocked');
    expect(blockedLines.length).toBeGreaterThanOrEqual(rawValues.length);
  }, 120_000);

  it('blocks common re-formattings of digit-keyed values (separator/space variants)', async () => {
    // Surface variants of seeded fixture values: spaced SSN, bare 7-digit phone
    // local part, packed phone. Indexes into SEEDED_PII_VALUES, never echoed.
    const variants = ['219 09 9999', '555-0147', '(312)555-0186', '3/14/1985'];
    for (let i = 0; i < variants.length; i++) {
      const { fn, calls } = spyExec([{ stdout: okStdout({ facts: [] }), code: 0 }]);
      await expect(
        sendThroughGateway(request, specWith(`Narrative digit variant: ${variants[i]}.`), gatewayOpts({ exec: fn })),
        `variant[${i}] must be blocked`
      ).rejects.toBeInstanceOf(EgressBlockedError);
      expect(calls.length, `variant[${i}] must block before exec`).toBe(0);
    }
  });

  it('alert records carry tokens/categories only — never raw values', async () => {
    const { fn } = spyExec([{ stdout: okStdout({ facts: [] }), code: 0 }]);
    let alertPath = '';
    try {
      await sendThroughGateway(request, specWith(`Contains ${SEEDED_PII_VALUES[0]}.`), gatewayOpts({ exec: fn }));
    } catch (err) {
      alertPath = (err as EgressBlockedError).alertPath;
    }
    expect(alertPath).not.toBe('');
    const alertText = readFileSync(alertPath, 'utf8').toLowerCase();
    const leaked = [...tokenMap.rawValues(), ...SEEDED_PII_VALUES]
      .map((v, i) => (alertText.includes(v.toLowerCase()) ? `value[${i}]` : null))
      .filter((x): x is string => x !== null);
    expect(leaked).toEqual([]);
    expect(alertText).toContain('"blocked"');
    expect(alertText).toContain('token');
  });
});

describe('gateway clean path (offline transport fake)', () => {
  const cleanUser = () =>
    `<document doc_id="feedfacecafebeef" pages="1">\n${deid.text}\n</document>`;

  it('a de-identified fixture payload passes the scan and is sent exactly once', async () => {
    const { fn, calls } = spyExec([{ stdout: okStdout({ facts: [{ ok: true }] }), code: 0 }]);
    const res = await sendThroughGateway(request, specWith(cleanUser()), gatewayOpts({ exec: fn }));

    expect(calls.length).toBe(1);
    const call = calls[0];

    // Pinned transport invocation (A2).
    expect(call.args).toContain('bedrock-runtime');
    expect(call.args).toContain('converse');
    expect(call.args).toContain('--profile');
    expect(call.args).toContain('justice-bedrock');
    expect(call.args).toContain('--region');
    expect(call.args).toContain('us-east-1');
    expect(call.args).toContain('file:///dev/stdin');

    // Env whitelist: profile-only auth, our retries only, no ambient creds.
    expect(call.env.AWS_PROFILE).toBe('justice-bedrock');
    expect(call.env.AWS_MAX_ATTEMPTS).toBe('1');
    expect(call.env.AWS_EC2_METADATA_DISABLED).toBe('true');
    expect('AWS_ACCESS_KEY_ID' in call.env).toBe(false);
    expect('AWS_SECRET_ACCESS_KEY' in call.env).toBe(false);
    expect('AWS_SESSION_TOKEN' in call.env).toBe(false);

    // The exact scanned string is the exact sent string.
    const sentSha = createHash('sha256').update(call.stdin).digest('hex');
    expect(sentSha).toBe(res.payload_sha256);

    // Structured-output discipline: temp 0, pinned model, forced tool choice.
    const body = JSON.parse(call.stdin);
    expect(body.inferenceConfig.temperature).toBe(0);
    expect(body.modelId).toBe(MODEL);
    expect(body.toolConfig.toolChoice).toEqual({ tool: { name: 'record_extraction' } });

    expect(res.stop_reason).toBe('tool_use');
    expect(res.usage).toEqual({ input_tokens: 1200, output_tokens: 340 });
    expect(res.tool_input).toEqual({ facts: [{ ok: true }] });
    expect(res.attempts).toBe(1);

    const last = JSON.parse(readLog().at(-1)!);
    expect(last.outcome).toBe('sent');
    expect(last.input_tokens).toBe(1200);
    expect(last.output_tokens).toBe(340);
    expect(last.model_id).toBe(MODEL);
    expect(last.payload_sha256).toBe(res.payload_sha256);
  });

  it('re-scans the identical payload on every attempt (map growth between attempts blocks the retry)', async () => {
    const marker = 'zebra quill canary';
    const scratchData = mkdtempSync(join(tmpdir(), 'wsp-rescan-'));
    const scratchMap = await TokenMap.open('RESCAN-0001', {
      dataDir: scratchData,
      keyProvider: KEY,
      now: CLOCK,
    });
    const scratchSeed: CaseSeed = {
      case_id: 'RESCAN-0001',
      claimant_names: ['Testcase Claimantname'],
      employer_names: ['Testcase Employer LLC'],
      witness_names: [],
    };
    new Redactor(scratchSeed, scratchMap, { now: CLOCK }); // pre-registers seed tokens

    const { fn, calls } = spyExec([
      { stderr: 'An error occurred (ThrottlingException): Rate exceeded', code: 254 },
      { stdout: okStdout({ facts: [] }), code: 0 },
    ]);
    // Between attempt 1 and 2 the map learns a value that IS in the payload.
    const sleep = async () => {
      scratchMap.tokenFor('WITNESS', marker);
    };

    await expect(
      sendThroughGateway(
        { case_id: 'RESCAN-0001', documents: [], prompt_ref: 'gateway-test@0' },
        specWith(`Benign text mentioning a ${marker} for the re-scan proof.`),
        gatewayOpts({ exec: fn, sleep, tokenMap: scratchMap, caseSeed: scratchSeed, dataDir: scratchData })
      )
    ).rejects.toBeInstanceOf(EgressBlockedError);

    expect(calls.length).toBe(1); // attempt 1 reached transport; attempt 2 was blocked by the fresh scan
    const outcomes = readFileSync(
      join(scratchData, 'cases', 'RESCAN-0001', 'egress-log.jsonl'),
      'utf8'
    )
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l).outcome);
    expect(outcomes).toEqual(['transport_error', 'blocked']);
  });

  it('bounded retries with fixed backoff on throttle/server, then success', async () => {
    const { fn, calls } = spyExec([
      { stderr: 'An error occurred (ThrottlingException): Rate exceeded', code: 254 },
      { stderr: 'An error occurred (InternalServerException): try again', code: 254 },
      { stdout: okStdout({ facts: [] }), code: 0 },
    ]);
    const slept: number[] = [];
    const res = await sendThroughGateway(
      request,
      specWith(cleanUser()),
      gatewayOpts({ exec: fn, sleep: async (ms) => void slept.push(ms) })
    );
    expect(calls.length).toBe(3);
    expect(slept).toEqual([2000, 8000]);
    expect(res.attempts).toBe(3);
    const tail = readLog().slice(-3).map((l) => JSON.parse(l));
    expect(tail.map((e) => e.outcome)).toEqual(['transport_error', 'transport_error', 'sent']);
    expect(tail.map((e) => e.attempt)).toEqual([1, 2, 3]);
    expect(tail[0].error_class).toBe('throttle');
    expect(tail[1].error_class).toBe('server');
  });

  it('auth errors are terminal: one attempt, no retry', async () => {
    const { fn, calls } = spyExec([
      { stderr: 'An error occurred (AccessDeniedException) when calling the Converse operation', code: 254 },
    ]);
    await expect(
      sendThroughGateway(request, specWith(cleanUser()), gatewayOpts({ exec: fn }))
    ).rejects.toMatchObject({ code: 'EGRESS_TRANSPORT', errorClass: 'auth' });
    expect(calls.length).toBe(1);
  });

  it('temperature-rejection (ValidationException) is a terminal client error — never adapted around', async () => {
    const { fn, calls } = spyExec([
      {
        stderr:
          'An error occurred (ValidationException) when calling the Converse operation: temperature is not supported by this model',
        code: 254,
      },
    ]);
    await expect(
      sendThroughGateway(request, specWith(cleanUser()), gatewayOpts({ exec: fn }))
    ).rejects.toMatchObject({ code: 'EGRESS_TRANSPORT', errorClass: 'client' });
    expect(calls.length).toBe(1);
  });

  it('a response without exactly one forced tool call is a terminal response_shape error', async () => {
    const { fn, calls } = spyExec([
      {
        stdout: JSON.stringify({
          output: { message: { role: 'assistant', content: [{ text: 'chatty answer' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
        code: 0,
      },
    ]);
    await expect(
      sendThroughGateway(request, specWith(cleanUser()), gatewayOpts({ exec: fn }))
    ).rejects.toBeInstanceOf(EgressResponseError);
    expect(calls.length).toBe(1);
    const last = JSON.parse(readLog().at(-1)!);
    expect(last.outcome).toBe('transport_error');
    expect(last.error_class).toBe('response_shape');
    expect(last.stop_reason).toBe('end_turn');
  });

  it('oversize payloads are a hard error before scan or transport', async () => {
    const { fn, calls } = spyExec([{ stdout: okStdout({ facts: [] }), code: 0 }]);
    await expect(
      sendThroughGateway(request, specWith('x'.repeat(700_000)), gatewayOpts({ exec: fn }))
    ).rejects.toBeInstanceOf(EgressPayloadTooLargeError);
    expect(calls.length).toBe(0);
  });

  it('egress log is append-only JSONL with hash/metadata fields only', async () => {
    const before = readLog();
    const { fn } = spyExec([{ stdout: okStdout({ facts: [] }), code: 0 }]);
    await sendThroughGateway(request, specWith(cleanUser()), gatewayOpts({ exec: fn }));
    const after = readLog();

    expect(after.length).toBe(before.length + 1);
    expect(after.slice(0, before.length)).toEqual(before); // strict append

    for (const line of after) {
      const e = JSON.parse(line);
      expect(typeof e.ts).toBe('string');
      expect(e.case_id).toBe(seed.case_id);
      expect(e.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(['sent', 'blocked', 'transport_error']).toContain(e.outcome);
    }
    // The log itself must never contain a raw value.
    const logText = after.join('\n').toLowerCase();
    const leaked = tokenMap
      .rawValues()
      .map((v, i) => (logText.includes(v.toLowerCase()) ? `value[${i}]` : null))
      .filter((x): x is string => x !== null);
    expect(leaked).toEqual([]);
  });
});

describe('gateway configuration pins (A2)', () => {
  it('resolveModelId hard-fails without BEDROCK_MODEL_ID and never falls back', () => {
    expect(() => resolveModelId({} as NodeJS.ProcessEnv)).toThrow(EgressConfigError);
    expect(() => resolveModelId({ BEDROCK_MODEL_ID: '   ' } as NodeJS.ProcessEnv)).toThrow(
      EgressConfigError
    );
    expect(resolveModelId({ BEDROCK_MODEL_ID: ' pinned-id ' } as NodeJS.ProcessEnv)).toBe('pinned-id');
  });

  it('verifyPayloadClean flags detector hits even for values absent from the token map', () => {
    // A fresh, empty map: only the seed-armed detectors can catch this.
    const { clean, hits } = verifyPayloadClean(
      [{ name: 'user', text: 'Reach me at nobody.new@example.net about the case.' }],
      tokenMap,
      seed
    );
    expect(clean).toBe(false);
    expect(hits.some((h) => h.source === 'detector' && h.category === 'EMAIL')).toBe(true);
  });
});
