// ─── Egress Gateway (A5) — the single fail-closed chokepoint ─────────────────
//
// The single egress chokepoint (design doc + amendment A5): the ONE place a
// de-identified extract may leave the Mini for Claude on Bedrock. Implemented
// in D3; the contract below is locked by A5 — do not weaken:
//   1. FAIL CLOSED. Before any call: scan the outbound payload against every
//      raw value in the case's token map AND the PII detectors from
//      redact-tokenize. Any hit → halt + alert. NEVER strip-and-forward.
//   2. Log every call with a payload hash (never the payload itself).
//   3. Bedrock only (A2): pinned model ID, temperature 0, structured outputs.
//
// Transport is the first-party AWS CLI (`aws bedrock-runtime converse`) spawned
// as a subprocess — the same trust pattern as `security` (Keychain) and
// `textutil`: zero third-party code inside this boundary, no in-process
// network API anywhere in the secure-pipeline tree. The payload travels via a
// 0600 temp file inside the 0700 case dir, written only AFTER the fail-closed
// scan passes and force-deleted in `finally` (macOS denies the CLI's re-open
// of /dev/stdin under spawn — validated live — so at-rest exposure is bounded
// and access-controlled instead of zero).
//
// Retries are OURS alone (AWS_MAX_ATTEMPTS=1): bounded, fixed backoff, and the
// identical payload is RE-SCANNED before every attempt (A5).
//
// Model pinning (A2): the model id comes only from BEDROCK_MODEL_ID (Doppler).
// No fallback ids, no dynamic selection — a missing id is a hard error, and a
// model that rejects `temperature` (newer Anthropic models return a 400
// ValidationException) is a hard `client` error: halt and let a human re-pin
// deliberately; never drop temperature or swap models to make a call succeed.
//
// This module never logs, throws, or reports raw values or payload content —
// hashes, token pseudonyms, categories, and counts only.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CaseSeed,
  DeidentifiedDocument,
  EgressBlockAlert,
  EgressLogEntry,
  ScanHit,
  TokenCategory,
} from '@justice/shared-types';
import { canonicalValue, DIGIT_KEYED, type TokenMap } from './token-map';
import { detectPii } from './redact-tokenize';

// ─── errors ──────────────────────────────────────────────────────────────────

/** The scan found PII in the outbound payload. Nothing was sent. */
export class EgressBlockedError extends Error {
  readonly code = 'EGRESS_BLOCKED';
  constructor(
    readonly hits: ScanHit[],
    readonly alertPath: string
  ) {
    super(`egress blocked fail-closed: ${hits.length} scan hit(s); zero bytes sent; alert written`);
    this.name = 'EgressBlockedError';
  }
}

/** Missing/invalid local configuration (model id, aws binary). Nothing was sent. */
export class EgressConfigError extends Error {
  readonly code = 'EGRESS_CONFIG';
  constructor(message: string) {
    super(message);
    this.name = 'EgressConfigError';
  }
}

/** The transport failed (throttle/server/timeout/auth/client). */
export class EgressTransportError extends Error {
  readonly code = 'EGRESS_TRANSPORT';
  constructor(
    readonly errorClass: NonNullable<EgressLogEntry['error_class']>,
    message: string
  ) {
    super(message);
    this.name = 'EgressTransportError';
  }
}

/** The model responded, but not with exactly one forced tool call. */
export class EgressResponseError extends Error {
  readonly code = 'EGRESS_RESPONSE';
  constructor(message: string) {
    super(message);
    this.name = 'EgressResponseError';
  }
}

/** Payload exceeds the hard size guard. Split the doc set manually — never auto-chunk. */
export class EgressPayloadTooLargeError extends Error {
  readonly code = 'EGRESS_TOO_LARGE';
  constructor(readonly payloadChars: number) {
    super(`payload is ${payloadChars} chars (limit ${MAX_PAYLOAD_CHARS}); split the document set deliberately`);
    this.name = 'EgressPayloadTooLargeError';
  }
}

// ─── configuration (A2 — all env reads for egress live HERE) ─────────────────

const AWS_PROFILE = 'justice-bedrock';
const AWS_REGION = 'us-east-1';
const DEFAULT_AWS_CLI = '/opt/homebrew/bin/aws';
const MAX_ATTEMPTS = 3;
/** Fixed backoff (no jitter) so egress logs are reproducible. */
const BACKOFF_MS = [2000, 8000] as const;
const MAX_TOKENS = 8192;
const MAX_PAYLOAD_CHARS = 600_000;

/**
 * The pinned model id, from BEDROCK_MODEL_ID only (Doppler-injected). Missing
 * or empty is a hard error: model changes are config changes humans make.
 */
export function resolveModelId(env: NodeJS.ProcessEnv = process.env): string {
  const id = env.BEDROCK_MODEL_ID?.trim();
  if (!id) {
    throw new EgressConfigError(
      'BEDROCK_MODEL_ID is not set. It is injected via doppler run (project justice-platform); there is no fallback model.'
    );
  }
  return id;
}

function resolveAwsCli(env: NodeJS.ProcessEnv = process.env): string {
  return env.SECURE_PIPELINE_AWS_CLI?.trim() || DEFAULT_AWS_CLI;
}

const CONVERSE_ARGS = [
  'bedrock-runtime',
  'converse',
  '--cli-input-json',
  'file:///dev/stdin',
  '--output',
  'json',
  '--no-cli-pager',
  '--no-cli-auto-prompt',
  '--region',
  AWS_REGION,
  '--profile',
  AWS_PROFILE,
  '--cli-connect-timeout',
  '10',
  '--cli-read-timeout',
  '120',
] as const;

/**
 * Environment whitelist for the aws subprocess. Deliberately excludes any
 * ambient AWS_ACCESS_KEY_ID/AWS_SECRET_* so ONLY the named profile can
 * authenticate, and pins AWS_MAX_ATTEMPTS=1 so our loop is the only retry.
 */
function execEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    HOME: env.HOME ?? '',
    PATH: '/usr/bin:/bin',
    AWS_PROFILE,
    AWS_REGION,
    AWS_MAX_ATTEMPTS: '1',
    AWS_RETRY_MODE: 'standard',
    AWS_PAGER: '',
    AWS_EC2_METADATA_DISABLED: 'true',
    LC_ALL: 'C',
  };
}

// ─── request/response shapes ─────────────────────────────────────────────────

export interface EgressRequest {
  case_id: string;
  documents: DeidentifiedDocument[];
  /** Prompt template id + version — prompts are versioned artifacts (A3). */
  prompt_ref: string;
}

/** What to say and which structured-output tool to force. Built by extraction.ts. */
export interface GatewaySendSpec {
  system: string;
  user: string;
  tool: { name: string; description: string; inputSchema: object };
  maxTokens?: number;
}

/** Subprocess runner, injectable so tests (and the canary) never spawn anything. */
export type ExecLike = (
  bin: string,
  args: readonly string[],
  stdin: string,
  env: Record<string, string>
) => Promise<{ stdout: string; stderr: string; code: number }>;

export interface GatewayOptions {
  dataDir: string;
  tokenMap: TokenMap;
  /** Arms the CLAIMANT/EMPLOYER/WITNESS detectors — seed aliases that never
   *  appeared in any document have no token-map entry, so the map alone is
   *  not a complete scan surface. */
  caseSeed: CaseSeed;
  /** From resolveModelId(). Passed explicitly so callers cannot bypass the pin. */
  modelId: string;
  now?: () => Date;
  exec?: ExecLike;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

export interface GatewayResponse {
  /** The forced tool call's input — the structured extraction, unvalidated. */
  tool_input: unknown;
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
  payload_sha256: string;
  model_id: string;
  attempts: number;
}

// ─── fail-closed payload scan (A5 rule 1) ────────────────────────────────────

export interface ScanSurface {
  name: ScanHit['surface'];
  text: string;
}

/**
 * Scans every surface against (a) every raw value in the case token map and
 * (b) the policy-v1 PII detectors. Returns hits that reference tokens,
 * categories and counts ONLY — never the matched text. Over-blocking is the
 * intended failure mode; there is no "strip and forward".
 */
export function verifyPayloadClean(
  surfaces: ScanSurface[],
  tokenMap: TokenMap,
  caseSeed?: CaseSeed
): { clean: boolean; hits: ScanHit[] } {
  const hits: ScanHit[] = [];
  const entries = tokenMap.scanEntries();

  for (const surface of surfaces) {
    const lower = surface.text.toLowerCase();
    const collapsed = surface.text.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
    // Maximal digit runs (digits plus common separators), reduced to digits.
    const digitRuns = (surface.text.match(/\d[\d\s().\-]*\d|\d/g) ?? []).map((r) =>
      r.replace(/\D+/g, '')
    );

    // (a) token-map pass — every known raw value, in any common re-formatting.
    for (const entry of entries) {
      let count = 0;

      // Exact surface form (any category).
      if (entry.value.length >= 4 && lower.includes(entry.value.toLowerCase())) count += 1;

      // Whitespace/unicode-normalized form (names, addresses, emails, urls).
      if (!DIGIT_KEYED.has(entry.category)) {
        const vCanon = canonicalValue(entry.category, entry.value);
        if (vCanon.length >= 3 && collapsed.includes(vCanon)) count += 1;
      }

      // Digit identity, tolerant of separators ("219 09 9999" ≡ "219-09-9999").
      const digits = entry.value.replace(/\D+/g, '');
      if (digits.length >= 6) {
        count += digitRuns.filter((run) => run.includes(digits)).length;
        if (entry.category === 'PHONE') {
          const local7 = digits.slice(-7);
          count += digitRuns.filter((run) => run === local7).length;
        }
      }

      if (count > 0) {
        hits.push({
          source: 'token-map',
          category: entry.category,
          token: entry.token,
          surface: surface.name,
          count,
        });
      }
    }

    // (b) detector pass — the exact redact-tokenize detector set, seed-armed.
    const byDetector = new Map<string, { category: TokenCategory; note?: string; count: number }>();
    for (const m of detectPii(surface.text, caseSeed)) {
      const key = `${m.category}|${m.note ?? ''}`;
      const agg = byDetector.get(key) ?? { category: m.category, note: m.note, count: 0 };
      agg.count += 1;
      byDetector.set(key, agg);
    }
    for (const agg of byDetector.values()) {
      hits.push({
        source: 'detector',
        category: agg.category,
        detector_note: agg.note ?? 'detector pattern match',
        surface: surface.name,
        count: agg.count,
      });
    }
  }

  return { clean: hits.length === 0, hits };
}

// ─── append-only egress log + block alerts (A5 rule 2) ───────────────────────

function caseDir(dataDir: string, caseId: string): string {
  return join(dataDir, 'cases', caseId);
}

/** One JSONL line per attempt. Hashes/metadata only — never payload content. */
function appendEgressLog(dataDir: string, entry: EgressLogEntry): void {
  const dir = caseDir(dataDir, entry.case_id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, 'egress-log.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
}

function writeBlockAlert(dataDir: string, alert: EgressBlockAlert): string {
  const dir = join(caseDir(dataDir, alert.case_id), 'alerts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${alert.ts.replace(/[:.]/g, '-')}-egress-block.json`);
  writeFileSync(path, JSON.stringify(alert, null, 2) + '\n', { mode: 0o600 });
  return path;
}

function summarizeHits(hits: ScanHit[]): string[] {
  return [...new Set(hits.map((h) => `${h.source}:${h.category}`))].sort();
}

// ─── transport ───────────────────────────────────────────────────────────────

/** Monotonic suffix so concurrent attempts can never collide on a temp path. */
let tmpCounter = 0;

/**
 * Spawns the aws CLI. The payload (already scanned) is handed over via a 0600
 * temp file inside the given 0700 dir and force-deleted when the call ends —
 * macOS returns EPERM when the CLI re-opens /dev/stdin under spawn, so a
 * bounded, access-controlled at-rest window replaces the zero-at-rest ideal.
 * The canonical 'file:///dev/stdin' placeholder in args is swapped for the
 * real temp path here, so injected test fakes always see identical args.
 */
function makeDefaultExec(tmpDir: string): ExecLike {
  return (bin, args, stdin, env) =>
    new Promise((resolve, reject) => {
      if (!existsSync(bin)) {
        reject(
          new EgressConfigError(`aws CLI not found at ${bin} (override with SECURE_PIPELINE_AWS_CLI)`)
        );
        return;
      }
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const tmpFile = join(tmpDir, `payload-${process.pid}-${tmpCounter++}.json`);
      writeFileSync(tmpFile, stdin, { mode: 0o600 });
      const cleanup = () => rmSync(tmpFile, { force: true });

      const finalArgs = args.map((a) => (a === 'file:///dev/stdin' ? `file://${tmpFile}` : a));
      const child = spawn(bin, finalArgs, { stdio: ['ignore', 'pipe', 'pipe'], env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', (err) => {
        cleanup();
        reject(err);
      });
      child.on('close', (code) => {
        cleanup();
        resolve({ stdout, stderr, code: code ?? 1 });
      });
    });
}

function classifyStderr(stderr: string): NonNullable<EgressLogEntry['error_class']> {
  if (/Throttling|TooManyRequests|Rate exceeded/i.test(stderr)) return 'throttle';
  if (/ServiceUnavailable|InternalServer|ModelError|ModelNotReady|ServiceQuota/i.test(stderr)) return 'server';
  if (/timed?[ -]?out|timeout/i.test(stderr)) return 'timeout';
  if (/ExpiredToken|AccessDenied|UnrecognizedClient|InvalidSignature|NoCredential|could not be found/i.test(stderr)) return 'auth';
  if (/ValidationException|ResourceNotFound|BadRequest|invalid/i.test(stderr)) return 'client';
  return 'unknown';
}

const RETRYABLE: ReadonlySet<string> = new Set(['throttle', 'server', 'timeout']);

interface ConverseStdout {
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  output?: { message?: { content?: Array<{ toolUse?: { name?: string; input?: unknown } }> } };
}

// ─── the gateway ─────────────────────────────────────────────────────────────

/**
 * A5 sequence, per attempt: RE-SCAN the identical payload → blocked: alert +
 * log + throw (nothing sent) → clean: one `aws bedrock-runtime converse` call
 * (temperature 0, forced tool choice) → log outcome. Bounded fixed-backoff
 * retries for throttle/server/timeout only.
 */
export async function sendThroughGateway(
  request: EgressRequest,
  spec: GatewaySendSpec,
  opts: GatewayOptions
): Promise<GatewayResponse> {
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const exec =
    opts.exec ?? makeDefaultExec(join(caseDir(opts.dataDir, request.case_id), 'tmp'));
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;

  // Assembled ONCE, fixed key order; this exact string is hashed, scanned and
  // sent. It is never re-serialized between scan and send.
  const body = {
    modelId: opts.modelId,
    system: [{ text: spec.system }],
    messages: [{ role: 'user', content: [{ text: spec.user }] }],
    toolConfig: {
      tools: [
        {
          toolSpec: {
            name: spec.tool.name,
            description: spec.tool.description,
            inputSchema: { json: spec.tool.inputSchema },
          },
        },
      ],
      toolChoice: { tool: { name: spec.tool.name } },
    },
    inferenceConfig: { temperature: 0, maxTokens: spec.maxTokens ?? MAX_TOKENS },
  };
  const payload = JSON.stringify(body);
  if (payload.length > MAX_PAYLOAD_CHARS) throw new EgressPayloadTooLargeError(payload.length);
  const payloadSha256 = createHash('sha256').update(payload).digest('hex');

  const logBase = {
    case_id: request.case_id,
    payload_sha256: payloadSha256,
    model_id: opts.modelId,
    prompt_ref: request.prompt_ref,
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // A5 rule 1: fail closed. Identical payload, re-scanned on EVERY attempt.
    const scan = verifyPayloadClean(
      [
        { name: 'payload-json', text: payload },
        { name: 'system', text: spec.system },
        { name: 'user', text: spec.user },
      ],
      opts.tokenMap,
      opts.caseSeed
    );
    if (!scan.clean) {
      const ts = now().toISOString();
      const alertPath = writeBlockAlert(opts.dataDir, {
        ts,
        case_id: request.case_id,
        prompt_ref: request.prompt_ref,
        payload_sha256: payloadSha256,
        hits: scan.hits,
        action: 'blocked',
        note: 'zero bytes egressed; investigate before retrying',
      });
      appendEgressLog(opts.dataDir, {
        ts,
        ...logBase,
        attempt,
        outcome: 'blocked',
        block_categories: summarizeHits(scan.hits),
      });
      throw new EgressBlockedError(scan.hits, alertPath);
    }

    const started = now().getTime();
    const res = await exec(resolveAwsCli(), CONVERSE_ARGS, payload, execEnv());
    const latency_ms = now().getTime() - started;

    if (res.code !== 0) {
      const error_class = classifyStderr(res.stderr);
      appendEgressLog(opts.dataDir, {
        ts: now().toISOString(),
        ...logBase,
        attempt,
        outcome: 'transport_error',
        error_class,
        latency_ms,
      });
      if (RETRYABLE.has(error_class) && attempt < maxAttempts) {
        await sleep(BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]);
        continue;
      }
      throw new EgressTransportError(
        error_class,
        `bedrock converse failed (exit ${res.code}, class ${error_class}); ${attempt} attempt(s), payload sha256 ${payloadSha256.slice(0, 16)}…`
      );
    }

    let parsed: ConverseStdout;
    try {
      parsed = JSON.parse(res.stdout) as ConverseStdout;
    } catch {
      appendEgressLog(opts.dataDir, {
        ts: now().toISOString(),
        ...logBase,
        attempt,
        outcome: 'transport_error',
        error_class: 'response_shape',
        latency_ms,
      });
      throw new EgressResponseError('converse stdout was not valid JSON');
    }

    const stop_reason = parsed.stopReason ?? 'unknown';
    const content = parsed.output?.message?.content ?? [];
    const toolUses = content.filter((c) => c.toolUse !== undefined);
    if (stop_reason !== 'tool_use' || toolUses.length !== 1) {
      appendEgressLog(opts.dataDir, {
        ts: now().toISOString(),
        ...logBase,
        attempt,
        outcome: 'transport_error',
        error_class: 'response_shape',
        stop_reason,
        latency_ms,
      });
      throw new EgressResponseError(
        `expected stop_reason "tool_use" with exactly one tool call, got "${stop_reason}" with ${toolUses.length}`
      );
    }

    const usage = {
      input_tokens: parsed.usage?.inputTokens ?? 0,
      output_tokens: parsed.usage?.outputTokens ?? 0,
    };
    appendEgressLog(opts.dataDir, {
      ts: now().toISOString(),
      ...logBase,
      attempt,
      outcome: 'sent',
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      stop_reason,
      latency_ms,
    });

    return {
      tool_input: toolUses[0].toolUse!.input,
      stop_reason,
      usage,
      payload_sha256: payloadSha256,
      model_id: opts.modelId,
      attempts: attempt,
    };
  }

  // Unreachable: every path above returns or throws.
  throw new EgressTransportError('unknown', 'retry loop exhausted unexpectedly');
}
