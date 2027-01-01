import { randomUUID } from 'node:crypto';
import { renamedTitle, type Terms, type TermText } from '../../masters/term-text.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { Labels } from '../reports/report-types.js';
import { L } from './datasets/fields.js';

/** Prefix of the stored name of a system view: its key; the name shown comes from `labels` in the person's language */
export const SYSTEM_PREFIX = 'system:';

type SystemView = { key: string; labels: Labels; term?: TermText; query: Record<string, unknown> };

/**
 * The seeded system views (PHASE11_CONTRACT §1.3, §5.4): builder views that every holder of report.standard.view (and the
 * keys of their dataset) can open, also without the builder module. They can be hidden or copied, not changed.
 */
export const SYSTEM_VIEWS: readonly SystemView[] = [
  {
    key: 'corrections',
    labels: L('Missed-punch corrections', 'छूटे पंच के सुधार', 'राहिलेल्या पंचच्या दुरुस्त्या'),
    query: {
      dataset: 'attendance_correction',
      columns: ['date', 'employee', 'kind', 'reason', 'status', 'created_at', 'decided_at', 'decided_by'].map(
        (field) => ({ field }),
      ),
      sort: [{ by: 'created_at', dir: 'DESC' }],
    },
  },
  {
    key: 'plan_approvals',
    labels: L('Plan approval status', 'योजना स्वीकृति की स्थिति', 'नियोजन मान्यतेची स्थिती'),
    query: {
      dataset: 'plan',
      columns: ['title', 'period_start', 'kind', 'owner', 'node', 'status', 'submitted_at', 'approved_at'].map(
        (field) => ({ field }),
      ),
      sort: [{ by: 'period_start', dir: 'DESC' }],
    },
  },
  {
    key: 'customer_onboarding',
    labels: L('Customer onboarding and verification', 'ग्राहक जोड़ना और सत्यापन', 'ग्राहक नोंदणी व पडताळणी'),
    term: {
      en: '{{term.customer}} onboarding and verification',
      hi: '{{term.customer}} जोड़ना और सत्यापन',
      mr: '{{term.customer}} नोंदणी व पडताळणी',
    },
    query: {
      dataset: 'customer',
      columns: ['code', 'name', 'type', 'territory', 'assigned', 'status', 'verification', 'created_at'].map(
        (field) => ({ field }),
      ),
      sort: [{ by: 'created_at', dir: 'DESC' }],
    },
  },
  {
    key: 'geofence_events',
    labels: L('Geofence events', 'जियोफ़ेंस घटनाएँ', 'जिओफेन्स घटना'),
    query: {
      dataset: 'geofence_event',
      columns: ['at', 'employee', 'name', 'kind', 'customer'].map((field) => ({ field })),
      sort: [{ by: 'at', dir: 'DESC' }],
    },
  },
  {
    key: 'policy_violations',
    labels: L('Policy violations', 'नीति उल्लंघन', 'धोरण उल्लंघने'),
    query: {
      dataset: 'expense_claim',
      columns: ['number', 'employee', 'period_from', 'total_amount', 'violation_count', 'status'].map((field) => ({
        field,
      })),
      filters: [{ field: 'violation_count', op: 'gt', value: 0 }],
      sort: [{ by: 'violation_count', dir: 'DESC' }],
    },
  },
];

const byName = new Map(SYSTEM_VIEWS.map((v) => [`${SYSTEM_PREFIX}${v.key}`, v]));

/** The name of a view for the person: a system view's label in their language with the organization's words, any other view its own name */
export function viewName(row: { name: string; isSystem: boolean }, language: string, terms: Terms): string {
  const v = row.isSystem ? byName.get(row.name) : undefined;
  if (!v) return row.name;
  const renamed = v.term ? renamedTitle([v.term], language, terms) : null;
  return renamed ?? (v.labels[language as keyof Labels] || v.labels.en);
}

/**
 * The system views of an organization, added when missing (P11-B151). A view hidden by the organization stays hidden
 * (its row is kept with `deleted_at`). Parallel requests are harmless: an existing name is skipped.
 */
export async function ensureSystemViews(tx: Tx, tenantId: string): Promise<void> {
  const have = await tx.savedReportView.findMany({
    where: { tenantId, isSystem: true },
    select: { name: true },
  });
  const known = new Set(have.map((r) => r.name));
  const missing = SYSTEM_VIEWS.filter((v) => !known.has(`${SYSTEM_PREFIX}${v.key}`));
  for (const v of missing)
    await tx.$executeRaw`
      INSERT INTO saved_report_views (id, tenant_id, owner_user_id, name, source, report_code, query, visibility, is_system)
      VALUES (${randomUUID()}::uuid, ${tenantId}::uuid, NULL, ${`${SYSTEM_PREFIX}${v.key}`}, 'BUILDER', NULL,
              ${JSON.stringify(v.query)}::jsonb, 'SHARED', TRUE)
      ON CONFLICT DO NOTHING`;
}
