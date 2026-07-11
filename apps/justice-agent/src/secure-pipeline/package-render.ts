// ─── Case Package renderers (D5) — markdown + minimal HTML, pure ─────────────
//
// Deterministic given a package (modulo the package's own generated_at). The
// markdown is the canonical human render; HTML is a trivial, dependency-free
// wrapper (no new deps). The honest-presentation risk banner renders directly
// under the tier line — above the fold — by construction.

import type { CasePackageV2, ElementKey, ScorecardRow } from '@justice/shared-types';

const ELEMENT_LABELS: Record<ElementKey, string> = {
  protected_activity: 'Protected activity',
  employer_knowledge: 'Employer knowledge',
  adverse_action: 'Adverse action',
  causal_connection: 'Causal connection',
  calculable_damages: 'Calculable damages',
  evidence_quality: 'Evidence quality',
};

const SCORE_MARK: Record<'true' | 'partial' | 'false', string> = {
  true: '✓ established',
  partial: '~ partial',
  false: '✗ unproven',
};

function citeChip(row: ScorecardRow): string {
  if (!row.citation) return '—';
  const c = row.citation;
  return `\`${c.doc_id} · p${c.page} · ${c.char_start}–${c.char_end}\``;
}

export function renderMarkdown(pkg: CasePackageV2): string {
  const L: string[] = [];
  const tierLabel = pkg.tier === 'strong' ? 'STRONG' : pkg.tier === 'solid' ? 'SOLID' : 'LONG-SHOT';

  L.push(`# Case Package — ${pkg.case_id}`);
  L.push('');
  L.push(`**Tier: ${tierLabel}** · Viability ${pkg.viability_score}/100`);
  L.push('');

  // §3 honest-presentation banner — immediately under the tier line.
  if (pkg.risk_banner) {
    L.push(`> ⚠️ **${pkg.risk_banner}**`);
    L.push('');
  }

  // §1 situation summary
  L.push('## 1. Situation summary');
  L.push('');
  L.push(pkg.situation_summary);
  L.push('');

  // §2 scorecard
  L.push('## 2. Six-element scorecard');
  L.push('');
  L.push('| Element | Determination | Basis | Citation |');
  L.push('| --- | --- | --- | --- |');
  for (const row of pkg.scorecard) {
    L.push(
      `| ${ELEMENT_LABELS[row.element]}${row.is_merit ? '' : ' *(support)*'} | ${SCORE_MARK[row.score]} | ${row.basis} | ${citeChip(row)} |`
    );
  }
  L.push('');

  // §4 statutes
  L.push('## 3. Statutes (ranked, with applicability gates)');
  L.push('');
  if (pkg.statutes.length === 0) {
    L.push('_No statutes matched the conduct tags on the current record._');
  } else {
    for (const s of pkg.statutes) {
      const flag = s.attorney_review_pending ? ' — **ATTORNEY-REVIEW-PENDING**' : '';
      L.push(`### ${s.name} (${s.citation}) — ${s.tier}${flag}`);
      for (const a of s.applicability) L.push(`- ${a}`);
      if (s.precedents.length > 0) {
        L.push('- Case law:');
        for (const p of s.precedents) {
          L.push(`  - *${p.case_name}*, ${p.citation} (${p.court}) — ${p.relevance} _[${p.source}]_`);
        }
      }
      L.push('');
    }
  }

  // context assumptions
  L.push('### Context assumptions (attorney to confirm)');
  for (const a of pkg.context_assumptions) L.push(`- ${a}`);
  L.push('');

  // §5 case law appears inline under statutes above (per-statute).
  L.push('## 4. Case law');
  L.push('');
  const anyCites = pkg.statutes.some((s) => s.precedents.length > 0);
  L.push(
    anyCites
      ? '_Precedents are listed under each statute above; all citations were programmatically verified via CourtListener (or the verified fallback set)._'
      : '_No verified precedents were returned for the matched statutes; the attorney should run targeted case-law research._'
  );
  L.push('');

  // §6 damages
  L.push('## 5. Damages / economic viability');
  L.push('');
  L.push(`- Calculable damages: **${SCORE_MARK[pkg.damages.calculable]}** — ${pkg.damages.basis}`);
  if (pkg.damages.figures_on_record.length > 0) {
    L.push(`- Figures on the record: ${pkg.damages.figures_on_record.join(', ')}`);
  }
  if (pkg.damages.fee_shifting_statutes.length > 0) {
    L.push(`- Fee-shifting available under: ${pkg.damages.fee_shifting_statutes.join(', ')}`);
  }
  L.push(`- ${pkg.damages.note}`);
  L.push('');

  // §7 arguing points
  L.push('## 6. Arguing points');
  L.push('');
  if (pkg.arguing_points.length === 0) L.push('_None with direct support yet._');
  for (const p of pkg.arguing_points) L.push(`- ${p}`);
  L.push('');

  // §8 risk flags (false elements first, by construction)
  L.push('## 7. Risk flags');
  L.push('');
  if (pkg.risk_flags.length === 0) L.push('_No flags._');
  for (const f of pkg.risk_flags) L.push(`- **[${f.severity.toUpperCase()}]** ${f.text}`);
  L.push('');

  // §9 evidence inventory
  L.push('## 8. Evidence inventory');
  L.push('');
  L.push('**Have:**');
  for (const h of pkg.evidence_inventory.have) L.push(`- ${h}`);
  L.push('');
  L.push('**Missing:**');
  if (pkg.evidence_inventory.missing.length === 0) L.push('- _None identified._');
  for (const m of pkg.evidence_inventory.missing) L.push(`- ${m}`);
  L.push('');
  L.push('**Obtainable in discovery:**');
  if (pkg.evidence_inventory.obtainable.length === 0) L.push('- _None identified._');
  for (const o of pkg.evidence_inventory.obtainable) L.push(`- ${o}`);
  L.push('');

  // §10 recommended options
  L.push('## 9. Recommended options');
  L.push('');
  for (const o of pkg.recommended_options) L.push(`- **${o.label}** — ${o.description}`);
  L.push('');

  // provenance + disclaimer
  L.push('## 10. Provenance & disclaimer');
  L.push('');
  L.push(`- Assembled from cold record \`${pkg.source_run.cold_record_sha256}\``);
  L.push(`- Extraction payload \`${pkg.source_run.extraction_payload_sha256}\``);
  L.push(`- Model \`${pkg.source_run.model_id}\` · prompt \`${pkg.source_run.prompt_ref}\` · rubric \`${pkg.source_run.rubric_version}\``);
  L.push(`- Template \`${pkg.template_version}\` · generated ${pkg.generated_at}`);
  L.push('');
  L.push(`> ${pkg.disclaimer}`);
  L.push('');

  return L.join('\n');
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Minimal self-contained HTML — the markdown wrapped in a <pre>, zero deps. */
export function renderHtml(pkg: CasePackageV2): string {
  const md = renderMarkdown(pkg);
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>Case Package — ${esc(pkg.case_id)}</title>`,
    '<style>body{font:14px/1.5 -apple-system,system-ui,sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;color:#111}pre{white-space:pre-wrap;word-wrap:break-word}</style>',
    '</head><body><pre>',
    esc(md),
    '</pre></body></html>',
    '',
  ].join('\n');
}
