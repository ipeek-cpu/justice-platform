import type { Statute } from './types';
import { AGENCY_OSHA, AGENCY_SEC } from '../agency-filings';

// ─── Federal securities whistleblower anti-retaliation statutes ──────────────
//
// Encoded for D5 so the assembler and (in D6) Scott's SEC-whistleblower fact
// pattern have structured elements + citations to map facts onto. Every entry
// here is reviewStatus: 'attorney-review-pending' — the structure and citations
// were assembled by the pipeline, NOT cleared by counsel. Do not present these
// as settled law in any caller- or attorney-facing artifact without the
// review flag surfaced.
//
// Element framings track the SOX §806 / Dodd-Frank §922 case law at a summary
// level; exact contours (e.g. "reasonable belief" standard, covered-employer
// scope, Digital Realty's holding that Dodd-Frank §922 protects only those who
// report to the SEC) are attorney-review items noted inline.

export const FEDERAL_WHISTLEBLOWER_STATUTES: Statute[] = [
  {
    id: 'sox-806',
    name: 'Sarbanes-Oxley Act §806 (Corporate Whistleblower Protection)',
    citation: '18 U.S.C. § 1514A',
    category: 'whistleblower',
    triggerTags: [
      'whistleblower',
      'securities',
      'securities_fraud',
      'shareholder_fraud',
      'sec_reporting',
      'financial_fraud',
      'retaliation_for_reporting',
      'publicly_traded',
    ],
    employerSizeMin: 0,
    employerTypes: ['public'],
    geographies: ['federal'],
    workerTypes: ['employee', 'contractor'],
    feeShifting: true, // §1514A(c)(2)(C) — reasonable attorney fees to a prevailing employee
    solDays: 180, // §1514A(b)(2)(D) — 180 days from the violation / discovery, OSHA-filed
    agencyFiling: AGENCY_OSHA,
    docBonus: 10,
    reviewStatus: 'attorney-review-pending',
    antiRetaliationElements: [
      {
        key: 'protected_activity',
        label: 'Protected activity',
        description:
          'Employee provided information about, or assisted in an investigation of, conduct the employee reasonably believed violated an enumerated category (mail/wire/bank/securities fraud, SEC rule, or a federal law relating to shareholder fraud). "Reasonable belief" has an objective and subjective component. ATTORNEY-REVIEW-PENDING: confirm the reported conduct falls within an enumerated category.',
        citation: '18 U.S.C. § 1514A(a)(1)',
      },
      {
        key: 'employer_knowledge',
        label: 'Employer awareness',
        description:
          'The person(s) taking the adverse action knew or suspected the employee engaged in the protected activity.',
        citation: '18 U.S.C. § 1514A(a); Bechtel v. Admin. Review Bd. (contributing-factor framework)',
      },
      {
        key: 'adverse_action',
        label: 'Unfavorable personnel action',
        description:
          'Employee suffered discharge, demotion, suspension, threats, harassment, or any other discrimination in the terms and conditions of employment.',
        citation: '18 U.S.C. § 1514A(a)',
      },
      {
        key: 'causal_connection',
        label: 'Contributing-factor causation',
        description:
          'The protected activity was a "contributing factor" in the adverse action — a lower bar than but-for cause. Burden then shifts to the employer to prove by clear and convincing evidence it would have acted the same absent the activity.',
        citation: '49 U.S.C. § 42121(b)(2)(B) (incorporated by 18 U.S.C. § 1514A(b)(2)(C))',
      },
      {
        key: 'covered_employer',
        label: 'Covered employer (threshold)',
        description:
          'Respondent is a public company (or its officer, employee, contractor, subcontractor, or agent), or a nationally recognized statistical rating organization. ATTORNEY-REVIEW-PENDING: confirm covered-employer status and Lawson contractor scope.',
        citation: '18 U.S.C. § 1514A(a); Lawson v. FMR LLC, 571 U.S. 429 (2014)',
      },
    ],
  },
  {
    id: 'dodd-frank-922',
    name: 'Dodd-Frank Act §922 (Securities Whistleblower Anti-Retaliation)',
    citation: '15 U.S.C. § 78u-6(h)',
    category: 'whistleblower',
    triggerTags: [
      'whistleblower',
      'securities',
      'securities_fraud',
      'sec_reporting',
      'sec_tip',
      'financial_fraud',
      'retaliation_for_reporting',
    ],
    employerSizeMin: 0,
    employerTypes: ['public', 'private'],
    geographies: ['federal'],
    workerTypes: ['employee'],
    feeShifting: true, // §78u-6(h)(1)(C)(iii) — litigation costs and reasonable attorney fees
    solDays: 2190, // outer window analyzed up to 6 yrs; ATTORNEY-REVIEW-PENDING on accrual
    agencyFiling: AGENCY_SEC,
    docBonus: 10,
    reviewStatus: 'attorney-review-pending',
    antiRetaliationElements: [
      {
        key: 'protected_activity',
        label: 'Protected activity (report TO the SEC)',
        description:
          'Whistleblower provided information relating to a securities-law violation to the SEC in the manner required. ATTORNEY-REVIEW-PENDING: Digital Realty Trust v. Somers, 138 S. Ct. 767 (2018) limits §922 anti-retaliation to individuals who report to the SEC — internal-only reporting may fall under SOX §806 instead.',
        citation: '15 U.S.C. § 78u-6(h)(1)(A); Digital Realty Trust, Inc. v. Somers, 138 S. Ct. 767 (2018)',
      },
      {
        key: 'employer_knowledge',
        label: 'Employer awareness',
        description:
          'The employer knew or was aware of the whistleblower’s report to the SEC or protected disclosure.',
        citation: '15 U.S.C. § 78u-6(h)(1)(A)',
      },
      {
        key: 'adverse_action',
        label: 'Retaliatory action',
        description:
          'Employer discharged, demoted, suspended, threatened, harassed, or in any other manner discriminated against the whistleblower because of the protected activity.',
        citation: '15 U.S.C. § 78u-6(h)(1)(A)(iii)',
      },
      {
        key: 'causal_connection',
        label: 'Causation ("because of")',
        description:
          'The adverse action was taken "because of" the protected activity. ATTORNEY-REVIEW-PENDING: circuits differ on the causation standard (contributing-factor vs. but-for); confirm the controlling standard in the operative circuit.',
        citation: '15 U.S.C. § 78u-6(h)(1)(A)',
      },
      {
        key: 'remedies',
        label: 'Remedies (no admin exhaustion)',
        description:
          'Private right of action directly in federal court (no OSHA/administrative exhaustion), with reinstatement, 2x back pay with interest, and litigation costs including expert and attorney fees.',
        citation: '15 U.S.C. § 78u-6(h)(1)(B)-(C)',
      },
    ],
  },
];
