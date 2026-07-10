// Shared support for the secure-pipeline acceptance tests (A3/A4 groundwork).
//
// RULE: tests never print, snapshot, or embed pipeline output containing
// fixture values in assertion diffs. Assertions compare counts, booleans,
// hashes, and index labels ("seeded[4]") — this file is the only place the
// seeded values themselves appear, as test INPUT definitions.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CaseSeed } from '@justice/shared-types';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../../..');
export const FIXTURES = join(REPO_ROOT, 'test-docs/fixtures');
export const GENERATED = join(REPO_ROOT, 'test-docs/generated');

/** Regenerates derived binary fixtures if any are missing (fresh clone). */
export function ensureGeneratedFixtures(): void {
  const expected = [
    'seeded-pii.pdf',
    'scan-clean.png',
    'scan-medium.png',
    'scan-ugly.png',
    'scan-ugly-imageonly.pdf',
    'sample-photo.heic',
    'sample-memo.docx',
  ];
  if (expected.every((f) => existsSync(join(GENERATED, f)))) return;
  execFileSync('bash', [join(REPO_ROOT, 'test-docs/generate-fixtures.sh')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

export function loadCaseSeed(): CaseSeed {
  return JSON.parse(readFileSync(join(FIXTURES, 'case-seed.json'), 'utf8')) as CaseSeed;
}

/**
 * Every seeded PII value planted in the fixture documents. The zero-leak test
 * asserts NONE of these survives into de-identified output (case-insensitive).
 */
export const SEEDED_PII_VALUES: string[] = [
  // SSNs (all surface forms)
  '219-09-9999',
  '219 09 9999',
  '078-05-1120',
  // DOB forms
  'March 14, 1985',
  '3/14/1985',
  // phones
  '(312) 555-0147',
  '312-555-0186',
  '(312) 555-0199',
  '555-0147',
  '555-0186',
  '555-0199',
  // emails
  'marcus.delgado@example.com',
  'scheduling@veridian-example.com',
  'hrintake@veridian-example.com',
  'p.raghunathan@example.org',
  // addresses (distinct fragments)
  '4821 West Belmont',
  '60641',
  '200 South Wacker',
  '60606',
  // account / EIN / employee id / URL
  '883449201127',
  '36-4218890',
  'VD-84421',
  'portal.veridian-example.com',
  // names (any fragment must be gone)
  'Marcus',
  'Delgado',
  'Veridian',
  'Priya',
  'Raghunathan',
  "O'Leary",
  'Kowalski',
];

/**
 * Merit facts that MUST survive redaction of the seeded-pii narrative
 * (dates, amounts, job title, quantities — they ARE the case).
 * Note: probes must not span the fixture's hard line breaks.
 */
export const MERIT_VALUES_NARRATIVE: string[] = [
  'January 12, 2026',
  'February 3,',
  'January 15,',
  'January 22, 2026',
  'February 6, 2026',
  'June 2019',
  'December 2025',
  'April 2, 2020',
  '$87,500',
  '$4,250.00',
  '$3,365.38',
  'Senior Compliance Analyst',
  '2,400',
  'twenty-two days',
  '6.5 years',
];
