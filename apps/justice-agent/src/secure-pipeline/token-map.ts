// ─── Token Map (A6) — encrypted on-Mini pseudonym store ─────────────────────
//
// Maps raw identifying values ↔ stable pseudonyms (CLAIMANT_001, ADDR_002, …)
// for one case. The map is the re-identification capability, so it is treated
// like the raw documents themselves:
//
//   - Stored ONLY on this machine, AES-256-GCM encrypted at rest.
//   - The encryption key lives ONLY in the macOS Keychain (A6). It is created
//     there if absent. It must NEVER appear in Doppler, .env files, code,
//     logs, error messages, or commits.
//   - Raw values never appear in exceptions or console output from this module.
//
// Token assignment is deterministic: the Nth distinct value of a category gets
// suffix N, in first-appearance order, and assignments persist across runs —
// so a pseudonym is stable within a case (A3 determinism depends on this).

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TokenCategory, TokenMapEntry } from '@justice/shared-types';

// ─── Key custody ─────────────────────────────────────────────────────────────

export const KEYCHAIN_SERVICE = 'wronged.secure-pipeline.pii-key';
export const KEYCHAIN_ACCOUNT = 'wronged-pilot';

/** Provides the 32-byte AES-256 key. Injectable so tests never touch the real Keychain. */
export interface KeyProvider {
  getKey(): Promise<Buffer>;
  /** Where the key lives, for audit output. Never the key itself. */
  describe(): string;
}

class KeychainError extends Error {
  constructor(message: string) {
    super(message); // message must never contain key material
    this.name = 'KeychainError';
  }
}

/**
 * Runs `security -i` with commands fed via stdin so key material never
 * appears in process arguments (argv is world-readable via ps).
 */
function runSecurityStdin(commands: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.write(commands);
    child.stdin.end();
  });
}

/** Reads the key from the Keychain. `security find-generic-password -w` prints hex to stdout. */
async function keychainRead(service: string, account: string): Promise<Buffer | null> {
  const { code, stdout } = await runSecurityStdin(
    `find-generic-password -s "${service}" -a "${account}" -w\n`
  );
  if (code !== 0) return null;
  const hex = stdout.trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    throw new KeychainError(
      `Keychain item ${service} exists but does not hold a valid AES-256 key (expected 64 hex chars).`
    );
  }
  return Buffer.from(hex, 'hex');
}

async function keychainCreate(service: string, account: string): Promise<Buffer> {
  const key = randomBytes(32);
  // -U updates if the item already exists (races resolve to a single item).
  const { code, stderr } = await runSecurityStdin(
    `add-generic-password -s "${service}" -a "${account}" -w "${key.toString('hex')}" -U\n`
  );
  if (code !== 0) {
    throw new KeychainError(
      `Failed to create Keychain item ${service} (security exited ${code}: ${stderr.trim().slice(0, 200)}).`
    );
  }
  // Read back through the normal path to prove the round trip works now,
  // not at first decrypt.
  const readBack = await keychainRead(service, account);
  if (!readBack || !readBack.equals(key)) {
    throw new KeychainError(`Keychain item ${service} was created but could not be read back.`);
  }
  return key;
}

/**
 * Default provider: macOS Keychain via the `security` CLI, creating the key on
 * first use. HARD RULE (A6): if this fails, the pipeline halts — the key is
 * never sourced from or written to env vars, Doppler, or disk.
 */
export function keychainKeyProvider(
  service: string = KEYCHAIN_SERVICE,
  account: string = KEYCHAIN_ACCOUNT
): KeyProvider {
  let cached: Buffer | null = null;
  return {
    async getKey() {
      if (cached) return cached;
      cached = (await keychainRead(service, account)) ?? (await keychainCreate(service, account));
      return cached;
    },
    describe: () => `macos-keychain:${service}`,
  };
}

/** Test-only provider. Never use outside tests. */
export function staticKeyProvider(key: Buffer): KeyProvider {
  if (key.length !== 32) throw new Error('staticKeyProvider requires a 32-byte key');
  return { getKey: async () => key, describe: () => 'static:test-only' };
}

// ─── Encrypted flat-file store ───────────────────────────────────────────────
//
// Binary layout: "WSP1" magic (4) | IV (12) | GCM tag (16) | ciphertext.
// Plaintext is a JSON document (see PersistedMap). Writes are atomic
// (tmp + rename) with mode 0600.

const MAGIC = Buffer.from('WSP1');
const IV_LEN = 12;
const TAG_LEN = 16;

interface PersistedMap {
  version: 1;
  case_id: string;
  counters: Partial<Record<TokenCategory, number>>;
  entries: TokenMapEntry[];
}

function encrypt(plaintext: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ct]);
}

function decrypt(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < MAGIC.length + IV_LEN + TAG_LEN || !blob.subarray(0, 4).equals(MAGIC)) {
    throw new Error('Token map file is not a valid WSP1 container.');
  }
  const iv = blob.subarray(4, 4 + IV_LEN);
  const tag = blob.subarray(4 + IV_LEN, 4 + IV_LEN + TAG_LEN);
  const ct = blob.subarray(4 + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// ─── Value canonicalization ──────────────────────────────────────────────────
//
// Two surface forms of the same identifier must map to one token. Digit-bearing
// categories are keyed on their digits; names are keyed case-insensitively on
// collapsed whitespace.

export const DIGIT_KEYED: ReadonlySet<TokenCategory> = new Set(['SSN', 'EIN', 'PHONE', 'ACCT', 'DOB']);

export function canonicalValue(category: TokenCategory, value: string): string {
  if (DIGIT_KEYED.has(category)) return value.replace(/\D+/g, '');
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

// ─── TokenMap ────────────────────────────────────────────────────────────────

export interface TokenMapOptions {
  /** Directory holding encrypted map files. Created if absent (0700). */
  dataDir: string;
  keyProvider?: KeyProvider;
  /** Injectable clock so acceptance tests are deterministic (A3). */
  now?: () => Date;
}

export class TokenMap {
  private readonly filePath: string;
  private readonly keyProvider: KeyProvider;
  private readonly now: () => Date;
  private key: Buffer | null = null;
  private state: PersistedMap;
  /** canonical value → entry, per category. */
  private byValue = new Map<string, TokenMapEntry>();
  private byToken = new Map<string, TokenMapEntry>();
  private dirty = false;

  private constructor(caseId: string, opts: TokenMapOptions) {
    this.filePath = join(opts.dataDir, `token-map.${caseId}.wsp1`);
    this.keyProvider = opts.keyProvider ?? keychainKeyProvider();
    this.now = opts.now ?? (() => new Date());
    this.state = { version: 1, case_id: caseId, counters: {}, entries: [] };
  }

  static async open(caseId: string, opts: TokenMapOptions): Promise<TokenMap> {
    const map = new TokenMap(caseId, opts);
    map.key = await map.keyProvider.getKey();
    mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
    if (existsSync(map.filePath)) {
      const plaintext = decrypt(readFileSync(map.filePath), map.key);
      map.state = JSON.parse(plaintext.toString('utf8')) as PersistedMap;
      if (map.state.case_id !== caseId) {
        throw new Error(`Token map file case mismatch (expected ${caseId}).`);
      }
      for (const e of map.state.entries) {
        map.byValue.set(`${e.category} ${canonicalValue(e.category, e.value)}`, e);
        map.byToken.set(e.token, e);
      }
    }
    return map;
  }

  get caseId(): string {
    return this.state.case_id;
  }

  get storagePath(): string {
    return this.filePath;
  }

  keySource(): string {
    return this.keyProvider.describe();
  }

  /**
   * Returns the stable token for a raw value, assigning the next pseudonym in
   * first-appearance order on first sight.
   */
  tokenFor(category: TokenCategory, value: string): string {
    const k = `${category} ${canonicalValue(category, value)}`;
    const existing = this.byValue.get(k);
    if (existing) return existing.token;

    const n = (this.state.counters[category] ?? 0) + 1;
    this.state.counters[category] = n;
    const entry: TokenMapEntry = {
      token: `${category}_${String(n).padStart(3, '0')}`,
      category,
      value,
      created_at: this.now().toISOString(),
    };
    this.state.entries.push(entry);
    this.byValue.set(k, entry);
    this.byToken.set(entry.token, entry);
    this.dirty = true;
    return entry.token;
  }

  /** True if the value already has a token (does not assign). */
  has(category: TokenCategory, value: string): boolean {
    return this.byValue.has(`${category} ${canonicalValue(category, value)}`);
  }

  /** Re-identification (on-Mini only): token → raw value. */
  lookupValue(token: string): string | undefined {
    return this.byToken.get(token)?.value;
  }

  /** All raw values (for the D3 gateway's fail-closed payload scan). On-Mini use only. */
  rawValues(): string[] {
    return this.state.entries.map((e) => e.value);
  }

  /**
   * Entries for the D3 gateway scan: raw value plus its pseudonym/category so
   * alerts and logs can reference the TOKEN, never the value. On-Mini use only.
   */
  scanEntries(): ReadonlyArray<Pick<TokenMapEntry, 'token' | 'category' | 'value'>> {
    return this.state.entries.map(({ token, category, value }) => ({ token, category, value }));
  }

  entryCount(): number {
    return this.state.entries.length;
  }

  /** Encrypts and atomically persists the map (0600). No-op when unchanged. */
  async save(): Promise<void> {
    if (!this.dirty) return;
    if (!this.key) this.key = await this.keyProvider.getKey();
    const blob = encrypt(Buffer.from(JSON.stringify(this.state), 'utf8'), this.key);
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, blob, { mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.dirty = false;
  }
}
