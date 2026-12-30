import { Prisma } from '../../../generated/prisma/client.js';
import { PERM } from '../../../rbac/permission-keys.js';
import type { Labels } from '../../reports/report-types.js';
import { col, type FieldDef, type FieldType, type Sensitivity, type SourceContext } from '../builder-types.js';

/** Small helpers to write the datasets of the platform (catalogue of §5.2). */
export const L = (en: string, hi: string, mr: string): Labels => ({ en, hi, mr });

type Extra = Partial<Omit<FieldDef, 'key' | 'labels' | 'type' | 'sql' | 'sensitivity'>>;

/** A field read from a column of the source with the same name. */
export function field(
  key: string,
  labels: Labels,
  type: FieldType,
  column: string = key,
  sensitivity: Sensitivity = 'NONE',
  extra: Extra = {},
): FieldDef {
  return { key, labels, type, sql: col(column), sensitivity, ...extra };
}

/** A field with an expression of its own (written here, never from a request). */
export function expr(
  key: string,
  labels: Labels,
  type: FieldType,
  sql: (s: Prisma.Sql, ctx: SourceContext) => Prisma.Sql,
  sensitivity: Sensitivity = 'NONE',
  extra: Extra = {},
): FieldDef {
  return { key, labels, type, sql, sensitivity, ...extra };
}

/** Positions, distances and the like: gps.timeline.view and the GPS module, and every answer is logged (§5.2). */
export const LOCATION: Extra = { requires: [PERM.gpsTimelineView], module: 'gps_tracking' };
/** Phone and e-mail: the view key of the record's own module (§5.2) */
export const contact = (key: string, module: string | null): Extra => ({
  requires: [key],
  ...(module ? { module } : {}),
  personal: true,
});

/** Minutes between two moments, whole. */
export const minutesBetween = (a: Prisma.Sql, b: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`(EXTRACT(EPOCH FROM (${b} - ${a})) / 60)::int`;

export const COMMON = {
  created: L('Created at', 'बनाया गया', 'तयार केले'),
  updated: L('Last changed', 'अंतिम बदलाव', 'शेवटचा बदल'),
  status: L('Status', 'स्थिति', 'स्थिती'),
  employee: L('Employee', 'कर्मचारी', 'कर्मचारी'),
  customer: L('Customer', 'ग्राहक', 'ग्राहक'),
  date: L('Date', 'तारीख', 'तारीख'),
  remark: L('Remark', 'टिप्पणी', 'शेरा'),
  decidedAt: L('Decided at', 'निर्णय का समय', 'निर्णयाची वेळ'),
  decidedBy: L('Decided by', 'निर्णय लेने वाले', 'निर्णय घेणारे'),
  territory: L('Territory', 'क्षेत्र', 'क्षेत्र'),
  title: L('Title', 'शीर्षक', 'शीर्षक'),
  type: L('Type', 'प्रकार', 'प्रकार'),
  amount: L('Amount', 'राशि', 'रक्कम'),
};
