import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import type { FileParentType } from '../contracts/files.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { Visible } from '../rbac/scope.service.js';

/**
 * How a record type owns files (PHASE9_CONTRACT §1): access to a file follows its parent record. Each module that has
 * evidence registers one resolver (attendance, visits, tasks, expenses, customers, forms, exports, …).
 */
export type FileParentResolver = {
  type: FileParentType;
  /**
   * Module the record belongs to (SEC9-L9): while it is switched off, the files of these records can be neither
   * attached nor read by anyone but their uploader (MODULE_NOT_ENABLED). Absent = core record (customers, forms, …).
   */
  module?: string;
  /** Parent ids among `ids` the caller may see (its view permission + data scope). */
  visible(tx: Tx, auth: AuthContext, ids: string[]): Promise<Set<string>>;
  /** May the caller attach evidence to the record (owner / assignee)? Default: the record is visible. */
  canAttach?(tx: Tx, auth: AuthContext, id: string): Promise<boolean>;
  /**
   * P11-C49: the record keeps files that were taken for `target` (refused work of a visit): their owner still uploads
   * them with that record as parent, although it is not theirs any more.
   */
  keptFor?(tx: Tx, parentId: string, target: { type: string; id: string }): Promise<boolean>;
  /**
   * Files that the server made from other records (a CSV): owning such a file is not enough, the person must still be
   * allowed to have what is in it. Asked at every download; `false` deletes the file (403 EXPORT_SCOPE_CHANGED).
   */
  stillOpen?(tx: Tx, auth: AuthContext, id: string): Promise<boolean>;
  /** Position of the record (EXIF location comparison), e.g. the customer of a visit. */
  position?(tx: Tx, id: string): Promise<{ lat: number; lng: number } | null>;
  /** A referenced file became READY (clear EVIDENCE_PENDING_UPLOAD when nothing else is pending). */
  onReady?(tx: Tx, parentId: string): Promise<void>;
  /** A reference was not uploaded in time (flag EVIDENCE_MISSING). */
  onMissing?(tx: Tx, parentId: string): Promise<void>;
  /** P10-BF65: clear EVIDENCE_PENDING_UPLOAD left on records whose files all arrived (repeatable). Returns rows fixed. */
  repairPending?(tx: Tx): Promise<number>;
};

/** Who may still have the file of a synchronous export (`export_jobs.kind`). */
export type ExportFileRule = {
  /** Must be enabled, beside the feature for exports */
  module: string;
  /** The key that the request of the file needs */
  permission: string;
  /** Is everybody whose records are in the file in this scope? */
  covers(tx: Tx, v: Visible, jobId: string): Promise<boolean>;
};

@Injectable()
export class FileParents {
  private readonly map = new Map<string, FileParentResolver>();
  /** By the kind of the export; a kind without a rule is never delivered */
  readonly exports = new Map<string, ExportFileRule>();

  register(r: FileParentResolver): void {
    this.map.set(r.type, r);
  }

  get(type: string): FileParentResolver | undefined {
    return this.map.get(type);
  }

  all(): FileParentResolver[] {
    return [...this.map.values()];
  }
}
