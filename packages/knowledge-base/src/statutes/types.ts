import type { StatuteCategory, EmployerType, Geography, WorkerType, AgencyOption } from '@justice/shared-types';

/** Review provenance for KB entries not yet cleared by an attorney. */
export type ReviewStatus = 'verified' | 'attorney-review-pending';

/**
 * One element of an anti-retaliation cause of action, with its citation.
 * Structured so the assembler can map extracted facts onto the legal elements
 * the case must satisfy. New entries are ATTORNEY-REVIEW-PENDING until counsel
 * signs off (D6 depends on SOX/Dodd-Frank being present but unverified).
 */
export interface AntiRetaliationElement {
  /** Stable slug, e.g. 'protected_activity'. */
  key: string;
  label: string;
  /** Plain-language statement of what the element requires. */
  description: string;
  /** Statutory subsection or controlling authority for this element. */
  citation: string;
}

export interface Statute {
  id: string;
  name: string;
  citation: string;
  category: StatuteCategory;
  triggerTags: string[];
  employerSizeMin: number;
  employerTypes: EmployerType[];
  geographies: Geography[];
  workerTypes: WorkerType[];
  protectedCharacteristics?: string[];
  feeShifting: boolean;
  solDays: number;
  agencyFiling?: AgencyOption;
  docBonus: number;
  /** Structured elements of the anti-retaliation claim (whistleblower statutes). */
  antiRetaliationElements?: AntiRetaliationElement[];
  /** Provenance; absent means 'verified' (legacy IL/federal entries). */
  reviewStatus?: ReviewStatus;
}
