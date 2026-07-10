// ─── Egress Gateway (STUB — implemented in D3) ───────────────────────────────
//
// The single egress chokepoint (design doc + amendment A5): the ONE place a
// de-identified extract may leave the Mini for Claude on Bedrock. D1–D2 builds
// everything up to this boundary; there is NO network egress of document
// content in this phase, so every entry point below throws.
//
// D3 contract (locked by A5 — do not weaken when implementing):
//   1. FAIL CLOSED. Before any call: scan the outbound payload against every
//      raw value in the case's token map AND the PII detectors from
//      redact-tokenize. Any hit → halt + alert. NEVER strip-and-forward.
//   2. Log every call with a payload hash (never the payload itself).
//   3. Bedrock only (A2): pinned model ID, temperature 0, structured outputs.

import type { DeidentifiedDocument } from '@justice/shared-types';

export class EgressNotImplementedError extends Error {
  readonly code = 'NOT_IMPLEMENTED';
  constructor() {
    super(
      'Egress gateway is not implemented in D1-D2. No document-derived content may leave this machine in this phase.'
    );
    this.name = 'EgressNotImplementedError';
  }
}

export interface EgressRequest {
  case_id: string;
  documents: DeidentifiedDocument[];
  /** D3: prompt template id + version — prompts are versioned artifacts (A3). */
  prompt_ref: string;
}

/**
 * D3: verify redaction ran and the payload is clean, then (and only then)
 * forward to Claude on Bedrock. D1–D2: always throws.
 */
export async function sendThroughGateway(_request: EgressRequest): Promise<never> {
  throw new EgressNotImplementedError();
}

/**
 * D3: pre-flight payload verification (fail-closed). Exposed separately so the
 * acceptance tests of D3 can exercise it without a network path. D1–D2: throws.
 */
export function verifyPayloadClean(_payload: string, _caseId: string): never {
  throw new EgressNotImplementedError();
}
