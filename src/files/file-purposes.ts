/**
 * Upload purposes (platform data, PHASE9_CONTRACT §1): seeded into `file_purposes` by migration
 * 20270114100000_phase9_files (and prisma/seed upsert). Sumago maintains them; the code only names the keys it uses.
 */
const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
const DOCS = [...IMAGES, 'application/pdf'];
const MB = 1024 * 1024;

export type FilePurposeSeed = {
  key: string;
  allowedMime: string[];
  maxBytes: number;
  parentTypes: string[];
  sensitive: boolean;
  systemOnly?: boolean;
  retentionDays?: number | null;
  label: string;
};

export const FILE_PURPOSES: FilePurposeSeed[] = [
  {
    key: 'ATTENDANCE_SELFIE',
    allowedMime: IMAGES,
    maxBytes: 5 * MB,
    parentTypes: ['attendance_day'],
    sensitive: true,
    label: 'Attendance selfie',
  },
  {
    key: 'VISIT_PHOTO',
    allowedMime: IMAGES,
    maxBytes: 10 * MB,
    parentTypes: ['visit'],
    sensitive: false,
    label: 'Visit photo',
  },
  {
    key: 'VISIT_SIGNATURE',
    allowedMime: ['image/png', 'image/jpeg', 'image/webp'],
    maxBytes: 2 * MB,
    parentTypes: ['visit'],
    sensitive: false,
    label: 'Customer signature',
  },
  {
    key: 'VISIT_DOCUMENT',
    allowedMime: DOCS,
    maxBytes: 20 * MB,
    parentTypes: ['visit'],
    sensitive: false,
    label: 'Visit document',
  },
  {
    key: 'TASK_EVIDENCE',
    allowedMime: DOCS,
    maxBytes: 10 * MB,
    parentTypes: ['task'],
    sensitive: false,
    label: 'Task evidence',
  },
  {
    key: 'EXPENSE_RECEIPT',
    allowedMime: DOCS,
    maxBytes: 10 * MB,
    parentTypes: ['expense_item'],
    sensitive: false,
    label: 'Expense receipt',
  },
  {
    key: 'CUSTOMER_PHOTO',
    allowedMime: IMAGES,
    maxBytes: 10 * MB,
    parentTypes: ['customer'],
    sensitive: false,
    label: 'Customer photo',
  },
  {
    key: 'FORM_FILE',
    allowedMime: [...DOCS, 'text/csv', 'text/plain'],
    maxBytes: 20 * MB,
    parentTypes: ['form_submission', 'entity_record', 'visit'],
    sensitive: false,
    label: 'Form file',
  },
  {
    key: 'LEAVE_DOCUMENT',
    allowedMime: DOCS,
    maxBytes: 10 * MB,
    parentTypes: ['leave_request'],
    sensitive: true,
    label: 'Leave document',
  },
  {
    key: 'CORRECTION_EVIDENCE',
    allowedMime: DOCS,
    maxBytes: 10 * MB,
    parentTypes: ['attendance_correction'],
    sensitive: false,
    label: 'Attendance correction evidence',
  },
  {
    key: 'ENTITY_ATTACHMENT',
    allowedMime: [...DOCS, 'text/csv', 'text/plain'],
    maxBytes: 20 * MB,
    parentTypes: ['entity_record', 'customer'],
    sensitive: false,
    label: 'Attachment',
  },
  {
    key: 'EXPORT',
    allowedMime: ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/pdf'],
    maxBytes: 1024 * MB,
    parentTypes: ['export_job'],
    sensitive: true,
    systemOnly: true,
    retentionDays: 7,
    label: 'Export file',
  },
];
