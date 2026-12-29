import type { z } from 'zod';
import type { LicenceUseRow, PlatformUsageDayRow } from '../contracts/platform-admin.js';
import type { ExportColumnType } from '../insights/exports/table.js';

export type ReportLang = 'en' | 'hi' | 'mr';
type Labels = Record<ReportLang, string>;
const L = (en: string, hi: string, mr: string): Labels => ({ en, hi, mr });

type Column<Row> = {
  key: keyof Row & string;
  label: Labels;
  type: ExportColumnType;
  decimals?: number;
  /** The value is a code of VALUES; other texts (names) are written as they are */
  coded?: true;
};
export type ReportFile<Row> = { title: Labels; columns: readonly Column<Row>[] };

const ORG_CODE = L('Organization code', 'संगठन कोड', 'संस्था कोड');
const ORG = L('Organization', 'संगठन', 'संस्था');
const PLAN = L('Plan', 'प्लान', 'प्लॅन');

/** Columns of the files of RPT-19 and RPT-20 (PHASE11_CONTRACT §4.4). */
export const RPT19_FILE: ReportFile<z.infer<typeof PlatformUsageDayRow>> = {
  title: L('Platform usage', 'प्लेटफ़ॉर्म उपयोग', 'प्लॅटफॉर्म वापर'),
  columns: [
    { key: 'date', label: L('Date', 'दिनांक', 'दिनांक'), type: 'DATE' },
    { key: 'orgCode', label: ORG_CODE, type: 'TEXT' },
    { key: 'name', label: ORG, type: 'TEXT' },
    { key: 'planName', label: PLAN, type: 'TEXT' },
    { key: 'activeUsers', label: L('Active users', 'सक्रिय उपयोगकर्ता', 'सक्रिय वापरकर्ते'), type: 'NUMBER' },
    { key: 'devices', label: L('Devices', 'डिवाइस', 'डिव्हाइस'), type: 'NUMBER' },
    { key: 'visits', label: L('Completed visits', 'पूर्ण विज़िट', 'पूर्ण भेटी'), type: 'NUMBER' },
    { key: 'storageGb', label: L('Storage (GB)', 'स्टोरेज (GB)', 'स्टोरेज (GB)'), type: 'NUMBER', decimals: 2 },
    { key: 'apiCalls', label: L('API calls', 'API कॉल', 'API कॉल'), type: 'NUMBER' },
  ],
};

export const RPT20_FILE: ReportFile<z.infer<typeof LicenceUseRow>> = {
  title: L('Subscription and licence use', 'सदस्यता और लाइसेंस उपयोग', 'सदस्यत्व आणि परवाना वापर'),
  columns: [
    { key: 'orgCode', label: ORG_CODE, type: 'TEXT' },
    { key: 'name', label: ORG, type: 'TEXT' },
    { key: 'planName', label: PLAN, type: 'TEXT' },
    { key: 'subscriptionStatus', label: L('Subscription', 'सदस्यता', 'सदस्यत्व'), type: 'TEXT', coded: true },
    { key: 'startDate', label: L('Start', 'आरंभ', 'सुरुवात'), type: 'DATE' },
    { key: 'endDate', label: L('End', 'समाप्ति', 'समाप्ती'), type: 'DATE' },
    { key: 'daysLeft', label: L('Days left', 'शेष दिन', 'शिल्लक दिवस'), type: 'NUMBER' },
    { key: 'usersUsed', label: L('Users', 'उपयोगकर्ता', 'वापरकर्ते'), type: 'NUMBER' },
    { key: 'usersLimit', label: L('User limit', 'उपयोगकर्ता सीमा', 'वापरकर्ता मर्यादा'), type: 'NUMBER' },
    { key: 'usersPct', label: L('Users used', 'उपयोगकर्ता उपयोग', 'वापरकर्ता वापर'), type: 'PERCENT', decimals: 1 },
    { key: 'levelsUsed', label: L('Levels', 'स्तर', 'स्तर'), type: 'NUMBER' },
    { key: 'levelsLimit', label: L('Level limit', 'स्तर सीमा', 'स्तर मर्यादा'), type: 'NUMBER' },
    { key: 'storageGbUsed', label: L('Storage (GB)', 'स्टोरेज (GB)', 'स्टोरेज (GB)'), type: 'NUMBER', decimals: 2 },
    {
      key: 'storageGbLimit',
      label: L('Storage limit (GB)', 'स्टोरेज सीमा (GB)', 'स्टोरेज मर्यादा (GB)'),
      type: 'NUMBER',
      decimals: 2,
    },
    { key: 'paymentStatus', label: L('Payment', 'भुगतान', 'पेमेंट'), type: 'TEXT', coded: true },
  ],
};

/** Codes that a person reads in the file. */
const VALUES: Record<string, Labels> = {
  TRIAL: L('Trial', 'परीक्षण', 'चाचणी'),
  ACTIVE: L('Active', 'सक्रिय', 'सक्रिय'),
  EXPIRED: L('Expired', 'समाप्त', 'संपलेले'),
  CANCELLED: L('Cancelled', 'रद्द', 'रद्द'),
  NOT_REQUIRED: L('Not required', 'आवश्यक नहीं', 'आवश्यक नाही'),
  PENDING: L('Pending', 'लंबित', 'प्रलंबित'),
  PAID: L('Paid', 'भुगतान हुआ', 'भरले'),
  OVERDUE: L('Overdue', 'अतिदेय', 'थकीत'),
  WAIVED: L('Waived', 'माफ़', 'माफ'),
  SUSPENDED: L('Suspended', 'निलंबित', 'निलंबित'),
  ARCHIVED: L('Archived', 'संग्रहित', 'संग्रहित'),
  true: L('Yes', 'हाँ', 'हो'),
  false: L('No', 'नहीं', 'नाही'),
};
export const FILTER_LABELS: Record<string, Labels> = {
  from: L('From', 'से', 'पासून'),
  to: L('To', 'तक', 'पर्यंत'),
  asOf: L('As of', 'दिनांक को', 'दिनांकास'),
  planKey: PLAN,
  status: L('Status', 'स्थिति', 'स्थिती'),
  industry: L('Industry', 'उद्योग', 'उद्योग'),
  country: L('Country', 'देश', 'देश'),
  q: L('Search', 'खोज', 'शोध'),
  over80: L('Over 80 % used', '80 % से अधिक उपयोग', '80 % पेक्षा जास्त वापर'),
};
/** Filters whose value is a code of VALUES */
export const CODED_FILTERS = new Set(['status', 'over80']);
export const valueLabel = (v: unknown, lang: ReportLang) =>
  typeof v === 'string' && VALUES[v] ? VALUES[v][lang] : (v as string | number | null);
