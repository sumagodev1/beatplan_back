import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { parseOrThrow } from '../common/validation/parse.js';
import { CustomerExportFilters } from '../contracts/insights.js';
import { Prisma } from '../generated/prisma/client.js';
import { wordOf } from '../masters/term-text.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { type ExportSource, ExportSources, type ExportViewer } from '../insights/exports/source.js';
import { narrowerThan } from '../insights/exports/narrower.js';
import { customersStillVisible, scopeHashOf } from '../insights/exports/subjects.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import type { Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { storedScope, ScopeService, type Visible } from '../rbac/scope.service.js';
import { SYNC_ENTITY_MODULE } from '../saas/module-keys.js';
import { CUSTOMER_EXPORT_COLUMNS, type CustomerExportCursor, customerExportRows } from './customer-export.js';
import { CustomersService } from './customers.service.js';

type Filters = z.output<typeof CustomerExportFilters>;
type Definition = { filters: Filters };
type Lang = 'en' | 'hi' | 'mr';
type Labels = { [L in Lang]?: string };
const L = (en: string, hi: string, mr: string): Labels => ({ en, hi, mr });
/** The direct export (`GET /admin/customers/export`) and its rule stay as they are: view ∩ export (§6.9). */
const KEYS = [PERM.customerView, PERM.customerExport];
/**
 * A file of the export center also needs `report.export.run`, with its scope: a customer is in it only when the scope of
 * every one of the three keys covers them (P11-C84). The frame only checks that the key is held.
 */
const FILE_KEYS = [...KEYS, PERM.reportExport];

const TEXTS = {
  search: L('Search', 'खोज', 'शोध'),
  active: L('Active customers', 'सक्रिय ग्राहक', 'सक्रिय ग्राहक'),
  unassigned: L('Without an employee', 'बिना कर्मचारी के', 'कर्मचारी नसलेले'),
  yes: L('Yes', 'हाँ', 'हो'),
  no: L('No', 'नहीं', 'नाही'),
  notRequired: L('Not required', 'आवश्यक नहीं', 'आवश्यक नाही'),
};
const CATEGORY: Record<NonNullable<Filters['verificationCategory']>, Labels> = {
  OPEN: L('Open', 'खुला', 'खुले'),
  IN_PROGRESS: L('In progress', 'प्रगति में', 'प्रगतीत'),
  DONE: L('Done', 'पूर्ण', 'पूर्ण'),
  CANCELLED: L('Cancelled', 'रद्द', 'रद्द'),
};
/** Filters whose value is a code of a master list, with the column whose label they carry. */
const CODED = [
  ['status', 'customer_status', 'status'],
  ['type', 'customer_type', 'type'],
  ['category', 'customer_category', 'category'],
  ['customerClass', 'customer_class', 'class'],
  ['priority', 'priority', 'priority'],
] as const;

/** The customer list as a background export (PHASE11_CONTRACT §6.9): the first real source of the export frame. */
@Injectable()
export class CustomerExportSource implements ExportSource<Definition, Visible, CustomerExportCursor>, OnModuleInit {
  readonly key = 'list.customers';

  constructor(
    private readonly sources: ExportSources,
    private readonly customers: CustomersService,
    private readonly scope: ScopeService,
  ) {}

  onModuleInit(): void {
    this.sources.register(this);
  }

  readonly access: ExportSource<Definition, Visible, CustomerExportCursor>['access'] = {
    requires: () => KEYS,
    modules: () => [SYNC_ENTITY_MODULE.customer],
    // what the person may see, export, and export from the export center (Security M4, P11-C84)
    grant: (_tx, viewer) => Promise.resolve(this.scope.visible(viewer.auth, FILE_KEYS, 'all')),
    scopeType: (v) => storedScope(v),
    scopeHash: (tx, _viewer, _definition, v) => scopeHashOf(this.scope, tx, v),
    stillValid: (tx, _viewer, file, v) => customersStillVisible(this.scope, tx, v, file),
    mayDownload: (tx, _viewer, file, v) => customersStillVisible(this.scope, tx, v, file),
  };

  /** Can the file hold fewer customers than the list on the screen (`customer.record.view`)? By scopes, not by rows. */
  narrower(_tx: Tx, viewer: ExportViewer): boolean {
    return narrowerThan(
      [this.scope.visible(viewer.auth, [PERM.customerView], 'all')],
      [this.scope.visible(viewer.auth, FILE_KEYS, 'all')],
    );
  }

  async prepare(tx: Tx, viewer: ExportViewer, input: unknown, locale: string) {
    // a stored request comes back here ("Create it again"), so it is checked like a new one
    const filters = parseOrThrow(CustomerExportFilters, (input as { filters?: unknown }).filters ?? {});
    const text = (l: Labels | undefined) => l?.[locale as Lang] ?? l?.en ?? '';
    const term = await this.terms(tx, locale as Lang);
    const label = new Map(CUSTOMER_EXPORT_COLUMNS.map((c) => [c.key, (c.term && term(c.term)) || text(c.labels)]));
    return {
      definition: { filters },
      title: term('customers') || 'Customers',
      columns: CUSTOMER_EXPORT_COLUMNS.map((c) => ({
        key: c.key,
        label: label.get(c.key)!,
        type: c.type ?? ('TEXT' as const),
        ...(c.decimals === undefined ? {} : { decimals: c.decimals }),
      })),
      filters: filters as Prisma.InputJsonObject,
      // the sentence about a narrower file is written by the frame, at the request and again when the file is made
      info: await this.info(tx, viewer, filters, text, (key) => label.get(key)!, term),
    };
  }

  countQuery(v: Visible, d: Definition) {
    return this.customers.idsQuery(v, d.filters);
  }

  async batch(
    tx: Tx,
    o: Parameters<ExportSource<Definition, Visible, CustomerExportCursor>['batch']>[1],
  ): ReturnType<ExportSource<Definition, Visible, CustomerExportCursor>['batch']> {
    const where = this.customers.where(o.grant, o.job.definition.filters);
    const { rows, next } = await customerExportRows(tx, where, o.after, o.limit);
    return {
      rows: rows.map((r) => CUSTOMER_EXPORT_COLUMNS.map((c) => c.of(r))),
      next,
      // the employee's name is a second column (§6.6): not collected
      subjects: { userIds: [], customerIds: rows.map((r) => r.id), nodeIds: [] },
    };
  }

  /** The organization's words (in the language of the job, else its English one), else the platform's. */
  private async terms(tx: Tx, lang: Lang): Promise<(key: string) => string> {
    const key = { in: ['customers', 'beat', ...CUSTOMER_EXPORT_COLUMNS.flatMap((c) => c.term ?? [])] };
    const [base, own] = [
      await tx.terminologyTerm.findMany({ where: { key }, select: { key: true, labels: true } }),
      await tx.tenantTerminology.findMany({ where: { key, deletedAt: null }, select: { key: true, labels: true } }),
    ];
    const of = (rows: typeof base) => new Map(rows.map((r) => [r.key, r.labels as Labels]));
    const [b, o] = [of(base), of(own)];
    return (k) => wordOf(o.get(k), b.get(k), lang) ?? '';
  }

  /** The filters as a person reads them. A name outside the person's scope is not given away. */
  private async info(
    tx: Tx,
    viewer: ExportViewer,
    f: Filters,
    text: (l: Labels | undefined) => string,
    column: (key: string) => string,
    term: (key: string) => string,
  ): Promise<{ label: string; value: string }[]> {
    const out: { label: string; value: string }[] = [];
    const add = (label: string, value: string) => out.push({ label, value });
    const search = f.search ?? f.q;
    if (search) add(text(TEXTS.search), search);
    const asked = CODED.flatMap(([k, list, col]) => (f[k] ? [{ list, col, code: f[k] }] : []));
    const values = asked.length
      ? await tx.masterValue.findMany({
          where: { code: { in: asked.map((a) => a.code) }, list: { key: { in: asked.map((a) => a.list) } } },
          select: { code: true, labels: true, list: { select: { key: true } } },
        })
      : [];
    for (const a of asked) {
      const v = values.find((x) => x.code === a.code && x.list.key === a.list);
      add(column(a.col), text(v?.labels as Labels | undefined) || a.code);
    }
    const yes = (v: 'true' | 'false') => text(v === 'true' ? TEXTS.yes : TEXTS.no);
    if (f.active) add(text(TEXTS.active), yes(f.active));
    if (f.verificationStatus) {
      const states = (await loadPublishedWorkflow(tx, 'customer_verification'))?.definition.states ?? [];
      const state = states.find((s) => s.code === f.verificationStatus);
      add(
        column('verification_status'),
        f.verificationStatus === 'NONE' ? text(TEXTS.notRequired) : text(state?.labels) || f.verificationStatus,
      );
    }
    if (f.verificationCategory) add(column('verification_status'), text(CATEGORY[f.verificationCategory]));
    const v = this.scope.visible(viewer.auth, FILE_KEYS, 'all');
    if (f.territoryNodeId) {
      const seen = await this.scope.isNodeVisible(tx, v, TERRITORY_TREE, f.territoryNodeId);
      const n = seen && (await tx.hierarchyNode.findUnique({ where: { id: f.territoryNodeId } }));
      add(column('territory'), n ? n.name : '–');
    }
    if (f.assignedUserId) {
      const seen = await this.scope.isVisible(tx, v, f.assignedUserId);
      const u = seen && (await tx.user.findUnique({ where: { id: f.assignedUserId }, select: { name: true } }));
      add(column('assigned_employee'), u ? u.name : '–');
    }
    if (f.unassigned) add(text(TEXTS.unassigned), yes(f.unassigned));
    if (f.beatId) {
      const [b] = await tx.$queryRaw<{ name: string }[]>`
        SELECT b.name FROM beats b
         WHERE b.id = ${f.beatId}::uuid AND ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`b.territory_node_id`)}`;
      add(term('beat'), b?.name ?? '–');
    }
    return out;
  }
}
