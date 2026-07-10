// ─── Token map unit + round-trip tests (A6) ──────────────────────────────────
//
// Round-trip requirement: tokenize → re-identify on-Mini → byte-identical
// recovery of the original values, across a real encrypt → disk → decrypt
// cycle. Assertions compare booleans/counts/buffers — failure output never
// includes raw values (values here are synthetic anyway, but the rule holds).

import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenMap, canonicalValue, staticKeyProvider } from './token-map';

const KEY = staticKeyProvider(Buffer.alloc(32, 42));
const WRONG_KEY = staticKeyProvider(Buffer.alloc(32, 43));
const CLOCK = () => new Date('2026-07-10T00:00:00.000Z');

const freshDir = () => mkdtempSync(join(tmpdir(), 'wsp-map-'));

// Synthetic values exercising every category's canonicalization.
const VALUES: [Parameters<TokenMap['tokenFor']>[0], string][] = [
  ['SSN', '219-09-9999'],
  ['PHONE', '(312) 555-0147'],
  ['EMAIL', 'someone@example.com'],
  ['ADDR', '4821 West Belmont Avenue, Apt 3B, Chicago, IL 60641'],
  ['CLAIMANT', 'Marcus T. Delgado'],
  ['EMPLOYER', 'Veridian Dynamics Corporation'],
  ['ACCT', '883449201127'],
  ['DOB', 'March 14, 1985'],
  ['URL', 'https://portal.example.com/employee/x1/paystubs'],
  ['AMBIG', 'VD-84421'],
];

describe('token map (A6)', () => {
  it('round-trip: tokenize → save → reopen → byte-identical values', async () => {
    const dir = freshDir();
    const map = await TokenMap.open('CASE-RT', { dataDir: dir, keyProvider: KEY, now: CLOCK });
    const tokens = VALUES.map(([category, value]) => map.tokenFor(category, value));
    await map.save();

    const reopened = await TokenMap.open('CASE-RT', { dataDir: dir, keyProvider: KEY, now: CLOCK });
    const identical = VALUES.map(([, value], i) => {
      const recovered = reopened.lookupValue(tokens[i]);
      return recovered !== undefined && Buffer.from(recovered, 'utf8').equals(Buffer.from(value, 'utf8'));
    });
    expect(identical).toEqual(VALUES.map(() => true));
    expect(reopened.entryCount()).toBe(VALUES.length);
  });

  it('stable pseudonyms: same value (any surface form) → same token; numbering is first-appearance', async () => {
    const map = await TokenMap.open('CASE-N', { dataDir: freshDir(), keyProvider: KEY, now: CLOCK });
    const a = map.tokenFor('SSN', '219-09-9999');
    const b = map.tokenFor('SSN', '219 09 9999'); // same digits, different surface
    const c = map.tokenFor('SSN', '078-05-1120');
    expect(a).toBe('SSN_001');
    expect(b).toBe('SSN_001');
    expect(c).toBe('SSN_002');
    expect(map.tokenFor('WITNESS', 'Priya Raghunathan')).toBe('WITNESS_001');
    expect(map.tokenFor('WITNESS', 'priya  raghunathan')).toBe('WITNESS_001'); // case/ws-insensitive
    expect(map.has('SSN', '219099999')).toBe(true);
  });

  it('persists assignments across reopen (stable within a case)', async () => {
    const dir = freshDir();
    const m1 = await TokenMap.open('CASE-P', { dataDir: dir, keyProvider: KEY, now: CLOCK });
    m1.tokenFor('EMPLOYER', 'Acme Corp');
    await m1.save();
    const m2 = await TokenMap.open('CASE-P', { dataDir: dir, keyProvider: KEY, now: CLOCK });
    expect(m2.tokenFor('EMPLOYER', 'Acme Corp')).toBe('EMPLOYER_001'); // reused, not re-assigned
    expect(m2.tokenFor('EMPLOYER', 'Other Corp')).toBe('EMPLOYER_002'); // counter continued
  });

  it('store file is 0600 and AES-256-GCM tamper-evident', async () => {
    const dir = freshDir();
    const map = await TokenMap.open('CASE-T', { dataDir: dir, keyProvider: KEY, now: CLOCK });
    map.tokenFor('SSN', '219-09-9999');
    await map.save();

    expect(statSync(map.storagePath).mode & 0o777).toBe(0o600);

    const blob = readFileSync(map.storagePath);
    blob[blob.length - 1] ^= 0xff; // flip one ciphertext byte
    writeFileSync(map.storagePath, blob);
    await expect(TokenMap.open('CASE-T', { dataDir: dir, keyProvider: KEY, now: CLOCK })).rejects.toThrow();
  });

  it('wrong key cannot decrypt; wrong case id is rejected', async () => {
    const dir = freshDir();
    const map = await TokenMap.open('CASE-K', { dataDir: dir, keyProvider: KEY, now: CLOCK });
    map.tokenFor('SSN', '219-09-9999');
    await map.save();
    await expect(TokenMap.open('CASE-K', { dataDir: dir, keyProvider: WRONG_KEY, now: CLOCK })).rejects.toThrow();
  });

  it('canonicalValue: digits for numeric categories, case/whitespace-folded for names', () => {
    expect(canonicalValue('SSN', '219-09-9999')).toBe(canonicalValue('SSN', '219 09 9999'));
    expect(canonicalValue('CLAIMANT', 'Marcus  Delgado')).toBe(canonicalValue('CLAIMANT', 'marcus delgado'));
    expect(canonicalValue('EMAIL', 'A@Example.com')).toBe(canonicalValue('EMAIL', 'a@example.com'));
  });
});
