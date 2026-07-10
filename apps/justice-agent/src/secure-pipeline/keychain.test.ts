// ─── Keychain integration (A6 hard-stop check) ───────────────────────────────
//
// Exercises the REAL `security` CLI flow on a throwaway service name:
// create-if-absent → read-back → fresh-provider read → delete. This is the
// flow the pilot key (wronged.secure-pipeline.pii-key) uses; if this test
// fails on the Mini, that is an A6 hard stop — do not fall back to storing
// the key anywhere else.
//
// The key is only ever compared, never printed.

import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { keychainKeyProvider } from './token-map';

const SERVICE = 'wronged.secure-pipeline.test-key';
const ACCOUNT = 'vitest';

function deleteTestItem(): void {
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', ACCOUNT], {
      stdio: 'ignore',
    });
  } catch {
    // absent — fine
  }
}

describe('macOS Keychain key custody (A6)', () => {
  afterAll(deleteTestItem);

  it('creates the key on first use and reads the same key back', async () => {
    deleteTestItem(); // ensure creation path runs

    const created = await keychainKeyProvider(SERVICE, ACCOUNT).getKey();
    expect(created.length).toBe(32);

    // A fresh provider must hit the find path and see the identical key.
    const found = await keychainKeyProvider(SERVICE, ACCOUNT).getKey();
    expect(found.equals(created)).toBe(true);

    expect(keychainKeyProvider(SERVICE, ACCOUNT).describe()).toContain('macos-keychain');
  }, 60_000);
});
