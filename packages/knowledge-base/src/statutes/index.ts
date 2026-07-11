import { ILLINOIS_STATUTES } from './illinois-statutes';
import { FEDERAL_WHISTLEBLOWER_STATUTES } from './federal-whistleblower';
import type { Statute } from './types';

export { ILLINOIS_STATUTES } from './illinois-statutes';
export { FEDERAL_WHISTLEBLOWER_STATUTES } from './federal-whistleblower';
export type { Statute, AntiRetaliationElement, ReviewStatus } from './types';

/** Full matchable statute set: legacy IL/federal entries + D5 SOX/Dodd-Frank. */
export const ALL_STATUTES: Statute[] = [...ILLINOIS_STATUTES, ...FEDERAL_WHISTLEBLOWER_STATUTES];
