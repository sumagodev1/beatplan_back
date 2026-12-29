import { Prisma } from '../generated/prisma/client.js';
import type { ExportCell, ExportColumnType } from '../insights/exports/table.js';
import type { Tx } from '../prisma/prisma.service.js';

type Labels = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): Labels => ({ en, hi, mr });

export type CustomerExportRow = {
  id: string;
  code: string | null;
  name: string;
  type: string | null;
  category: string | null;
  customerClass: string | null;
  priority: string | null;
  visitFrequency: string | null;
  visitEveryDays: number | null;
  status: string;
  verificationStatus: string | null;
  phone: string | null;
  email: string | null;
  taxId: string | null;
  address: string | null;
  addressLine2: string | null;
  city: string | null;
  district: string | null;
  state: string | null;
  pinCode: string | null;
  lat: number | null;
  lng: number | null;
  territoryCode: string | null;
  territory: string | null;
  assignedEmployee: string | null;
};
export type CustomerExportColumn = {
  key: string;
  labels: Labels;
  /** The organization's own word for it stands in place of the label */
  term?: string;
  type?: ExportColumnType;
  decimals?: number;
  of: (r: CustomerExportRow) => ExportCell;
};

/**
 * Columns of the customer export, in this order in the direct file (header = key) and in the background job (header =
 * label in the person's language): one list and one reader, so the two files cannot differ in their content.
 */
export const CUSTOMER_EXPORT_COLUMNS: readonly CustomerExportColumn[] = [
  { key: 'customer_code', labels: L('Customer code', 'ग्राहक कोड', 'ग्राहक कोड'), of: (r) => r.code },
  { key: 'name', labels: L('Name', 'नाम', 'नाव'), of: (r) => r.name },
  { key: 'type', labels: L('Type', 'प्रकार', 'प्रकार'), of: (r) => r.type },
  { key: 'category', labels: L('Category', 'श्रेणी', 'श्रेणी'), of: (r) => r.category },
  { key: 'class', labels: L('Class', 'वर्ग', 'वर्ग'), of: (r) => r.customerClass },
  { key: 'priority', labels: L('Priority', 'प्राथमिकता', 'प्राधान्य'), of: (r) => r.priority },
  {
    key: 'visit_frequency',
    labels: L('Visit frequency', 'विज़िट आवृत्ति', 'भेटीची वारंवारता'),
    of: (r) => r.visitFrequency,
  },
  {
    key: 'visit_every_days',
    labels: L('Visit every N days', 'हर N दिन विज़िट', 'दर N दिवसांनी भेट'),
    type: 'NUMBER',
    of: (r) => r.visitEveryDays,
  },
  { key: 'status', labels: L('Status', 'स्थिति', 'स्थिती'), of: (r) => r.status },
  {
    key: 'verification_status',
    labels: L('Verification status', 'सत्यापन स्थिति', 'पडताळणी स्थिती'),
    of: (r) => r.verificationStatus,
  },
  { key: 'phone', labels: L('Phone', 'फ़ोन', 'फोन'), of: (r) => r.phone },
  { key: 'email', labels: L('E-mail', 'ई-मेल', 'ई-मेल'), of: (r) => r.email },
  { key: 'tax_id', labels: L('Tax ID', 'टैक्स आईडी', 'कर क्रमांक'), term: 'tax_id', of: (r) => r.taxId },
  { key: 'address', labels: L('Address', 'पता', 'पत्ता'), of: (r) => r.address },
  { key: 'address_line2', labels: L('Address line 2', 'पता पंक्ति 2', 'पत्ता ओळ 2'), of: (r) => r.addressLine2 },
  { key: 'city', labels: L('City', 'शहर', 'शहर'), of: (r) => r.city },
  { key: 'district', labels: L('District', 'ज़िला', 'जिल्हा'), of: (r) => r.district },
  { key: 'state', labels: L('State', 'राज्य', 'राज्य'), of: (r) => r.state },
  { key: 'pin_code', labels: L('Postal code', 'पिन कोड', 'पिन कोड'), term: 'pin_code', of: (r) => r.pinCode },
  { key: 'lat', labels: L('Latitude', 'अक्षांश', 'अक्षांश'), type: 'NUMBER', decimals: 7, of: (r) => r.lat },
  { key: 'lng', labels: L('Longitude', 'देशांतर', 'रेखांश'), type: 'NUMBER', decimals: 7, of: (r) => r.lng },
  { key: 'territory_code', labels: L('Territory code', 'क्षेत्र कोड', 'क्षेत्र कोड'), of: (r) => r.territoryCode },
  { key: 'territory', labels: L('Territory', 'क्षेत्र', 'क्षेत्र'), term: 'territory', of: (r) => r.territory },
  {
    key: 'assigned_employee',
    labels: L('Assigned employee', 'सौंपा गया कर्मचारी', 'नियुक्त कर्मचारी'),
    of: (r) => r.assignedEmployee,
  },
];

/** Where the next batch starts: customers with a code in its order, after them the ones without a code. */
export type CustomerExportCursor = { code: string | null; id: string };
const FIRST_ID = '00000000-0000-0000-0000-000000000000';

/** At most `limit` customers of `where` (alias `c`) after `after`; `next` = null when these were the last ones. */
export async function customerExportRows(
  tx: Tx,
  where: Prisma.Sql,
  after: CustomerExportCursor | null,
  limit: number,
): Promise<{ rows: CustomerExportRow[]; next: CustomerExportCursor | null }> {
  const coded = after === null || after.code !== null;
  const from = !after
    ? Prisma.sql`c.code IS NOT NULL`
    : coded
      ? Prisma.sql`c.code IS NOT NULL AND (c.code, c.id) > (${after.code}, ${after.id}::uuid)`
      : Prisma.sql`c.code IS NULL AND c.id > ${after.id}::uuid`;
  const rows = await tx.$queryRaw<CustomerExportRow[]>`
    SELECT c.id::text AS id, c.code, c.name, c.customer_type AS type, c.category, c.customer_class AS "customerClass",
           c.priority, c.visit_frequency AS "visitFrequency", c.visit_every_days AS "visitEveryDays", c.status,
           c.verification_status AS "verificationStatus", c.phone, c.email, c.tax_id AS "taxId", c.address,
           c.address_line2 AS "addressLine2", c.city, c.district, c.state, c.pin_code AS "pinCode", c.lat, c.lng,
           n.code AS "territoryCode", n.name AS territory, coalesce(u.employee_code, u.full_name) AS "assignedEmployee"
      FROM (SELECT c.* FROM customers c WHERE ${where} AND ${from} ORDER BY c.code, c.id LIMIT ${limit}) c
      LEFT JOIN hierarchy_nodes n ON n.id = c.territory_node_id
      LEFT JOIN users u ON u.id = c.assigned_user_id
     ORDER BY c.code, c.id`;
  const last = rows.at(-1);
  if (rows.length === limit) return { rows, next: { code: last!.code, id: last!.id } };
  return { rows, next: coded ? { code: null, id: FIRST_ID } : null };
}
