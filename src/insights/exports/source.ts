import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import type { DataScope, ExportJob, Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import type { ExportCell, ExportColumn } from './table.js';

/** The person of a job as the database knows them at this moment (never the state at the request, never a token). */
export type ExportViewer = {
  auth: AuthContext;
  authz: EffectiveAuthz;
  /** Modules in effect for the organization */
  modules: ReadonlySet<string>;
};
export type ExportOrder = 'REQUESTED' | 'DEFAULT';
/** Whose records are in the file: collected from the batches, stored with the job, given to the access checks. */
export type ExportSubjects = { userIds: string[]; customerIds: string[]; nodeIds: string[] };
/**
 * `subjects` is no option: a file whose people nobody noted down could never be checked at the download. `located`:
 * people whose location data the rows show (other than the person who asked); the frame writes the location log for
 * them in a step of its own (the batch is read-only) before the rows go into the file.
 */
export type ExportBatch<C> = {
  rows: ExportCell[][];
  next: C | null;
  subjects: ExportSubjects;
  located?: string[];
  /**
   * Columns that are open for fewer of the file's records than its rows (a key of their own with a narrower scope): for
   * each, the ids of this batch's records it was open for. Collected with the subjects and checked one by one later.
   */
  columnSubjects?: ColumnSubjects;
};
/** Column key → ids of the file's records the column was open for */
export type ColumnSubjects = Record<string, string[]>;
export type ExportLine = { label: string; value: string };
/** What a source says once all rows are read (`ExportSource.finish`). */
export type ExportFinish = {
  /** Lines that only the whole file can say (data still being prepared, a corrected structure): file and job list */
  info?: ExportLine[];
  /** The totals of the file's records, as label and value: in the file only (XLSX information sheet, end of a PDF) */
  totals?: ExportLine[];
  /** People whose location data the totals show (as `ExportBatch.located`) */
  located?: string[];
  /** Records behind the totals that no row names (as `ExportBatch.subjects`) */
  subjects?: ExportSubjects;
};

/** Collects ids up to `max`; above it, it lets go of them all, so its memory has a limit whatever a source returns. */
export class SubjectSet {
  private readonly sets = { userIds: new Set<string>(), customerIds: new Set<string>(), nodeIds: new Set<string>() };
  private readonly cols = new Map<string, Set<string>>();
  private size = 0;
  private full = false;
  constructor(private readonly max: number) {}

  /** false = there are more than `max`, and nothing is collected any more */
  add(s: ExportSubjects, columns: ColumnSubjects = {}): boolean {
    const lists: [Set<string>, readonly string[]][] = [
      ...(['userIds', 'customerIds', 'nodeIds'] as const).map((k) => [this.sets[k], s[k]] as [Set<string>, string[]]),
      ...Object.entries(columns).map(([key, ids]) => {
        const set = this.cols.get(key) ?? new Set<string>();
        this.cols.set(key, set);
        return [set, ids] as [Set<string>, string[]];
      }),
    ];
    for (const [set, ids] of lists)
      for (const id of ids) {
        if (this.full) return false;
        const before = set.size;
        set.add(id);
        this.size += set.size - before;
        if (this.size > this.max) {
          this.full = true;
          for (const x of Object.values(this.sets)) x.clear();
          this.cols.clear();
        }
      }
    return !this.full;
  }
  /** Ids per narrower column (`ExportBatch.columnSubjects`); empty once there were too many */
  columns(): ColumnSubjects {
    return Object.fromEntries([...this.cols].map(([k, ids]) => [k, [...ids]]));
  }
  view(): ExportSubjects {
    const { userIds, customerIds, nodeIds } = this.sets;
    return { userIds: [...userIds], customerIds: [...customerIds], nodeIds: [...nodeIds] };
  }
}

export type ExportJobRef<D> = { id: string; attempt: number; definition: D; locale: string };
/**
 * What is known about a finished file: whose records are in it, and the scope it was made with. `hashed`: there were
 * more people than are stored one by one, so the lists are empty; the frame has already compared the hash of the scope.
 */
export type ExportFileRef<D> = ExportJobRef<D> & {
  subjects: ExportSubjects;
  hashed: boolean;
  scopeType: string;
  /** `ExportBatch.columnSubjects` of the whole file; null when there were too many (then `hashed`) or none */
  columnSubjects: ColumnSubjects | null;
  /** Start of the attempt that made the file */
  startedAt: Date;
};

/**
 * Who may have the rows of a source. All of it is needed: a source without it cannot be registered (checked when the
 * server starts, not only by the compiler), and `batch` can only be called with the grant that `grant` gave out in the
 * same transaction. The key `report.export.run`, the feature `data_export`, an active person and a usable organization
 * are checked by the frame for every source.
 */
export type ExportAccess<D, G> = {
  /** Permission keys the content needs, all of them. An empty list is refused, not allowed. */
  requires(definition: D): readonly string[];
  /** Entitlement modules the content needs, all of them. An empty list is refused, not allowed. */
  modules(definition: D): readonly string[];
  /** The person's scope now, for the SQL of the rows; null = nothing may be read. Asked before every batch. */
  grant(tx: Tx, viewer: ExportViewer, definition: D): Promise<G | null>;
  /** Widest scope the rows were read with (audit, download check). */
  scopeType(grant: G): DataScope;
  /**
   * Everything the person may see now, as one value that changes when it changes: used instead of the ids when a file is
   * about more people than are stored one by one (`exports/subjects.ts` has it for the usual scopes).
   */
  scopeHash(tx: Tx, viewer: ExportViewer, definition: D, grant: G): Promise<string>;
  /** After the last batch: is everything that went into the file still in the scope? false = the job runs again once. */
  stillValid(tx: Tx, viewer: ExportViewer, file: ExportFileRef<D>, grant: G): Promise<boolean>;
  /** At every download, after keys and modules were checked again: may the person still have this file? */
  mayDownload(tx: Tx, viewer: ExportViewer, file: ExportFileRef<D>, grant: G): Promise<boolean>;
};

export type ExportSource<D = unknown, G = unknown, C extends Prisma.JsonValue = Prisma.JsonValue> = {
  /** Stable key, stored with the job */
  key: string;
  access: ExportAccess<D, G>;
  /**
   * Checks the request and answers what is stored with the job, so that a later change of a report, a label or a term
   * does not alter an export that is running.
   */
  prepare(
    tx: Tx,
    viewer: ExportViewer,
    input: unknown,
    locale: string,
  ): Promise<{
    definition: D;
    /** Name of the report: file name, sheet name */
    title: string;
    columns: ExportColumn[];
    filters?: Prisma.InputJsonObject;
    /** Readable filters for the file (label and value) */
    info?: { label: string; value: string }[];
  }>;
  /**
   * Can a file hold fewer records than the screen shows, because the scope of the export keys is narrower than that of
   * the view keys (P11-C84)? Decided by scopes, never by rows. Called with the person's scopes in effect, when the file
   * is asked for and again when it is made; the frame writes the sentence (§6.1). Required, so that no source can
   * forget it: a source whose keys are those of its screen answers false. `tx` for sources whose screen is data of the
   * organization (a report's definition).
   */
  narrower(tx: Tx, viewer: ExportViewer, definition: D): boolean | Promise<boolean>;
  /**
   * A batch that ran out of time is read again (with the database's patience of the frame) instead of failing the
   * attempt: for sources whose batches can be slow for a moment under load (reports, §6.2).
   */
  repeatsOverTime?: boolean;
  /**
   * After the last batch, in a read-only step with a fresh grant like a batch: totals and the lines that only the whole
   * file can say. A CSV has no place for them (§6.1, §6.3).
   */
  finish?(tx: Tx, o: { grant: G; job: ExportJobRef<D> }): Promise<ExportFinish>;
  /**
   * Writes the location log for people of `located` (`location_access_audit`, §6.8) in a write step of its own, before
   * the rows that show them go into the file. Needed by every source whose batches can name located people.
   */
  logLocation?(tx: Tx, viewer: ExportViewer, job: ExportJobRef<D>, people: readonly string[]): Promise<void>;
  /** A query with one row per row of the file; the frame counts it, or asks the planner when counting takes too long. */
  countQuery(grant: G, definition: D): Prisma.Sql;
  /**
   * At most `limit` rows after `after`, by keyset (order columns and id). `next` = where the next batch starts, null =
   * this was the last one. With `order: 'DEFAULT'` the standard order of the report is used (large exports).
   * The transaction is read-only (PostgreSQL refuses a write), so a long query does not hold back the phones' sync.
   */
  batch(
    tx: Tx,
    o: { grant: G; job: ExportJobRef<D>; after: C | null; limit: number; order: ExportOrder },
  ): Promise<ExportBatch<C>>;
};

export type ExportClosed = (tx: Tx, job: ExportJob) => Promise<void>;
const ACCESS = ['requires', 'modules', 'grant', 'scopeType', 'scopeHash', 'stillValid', 'mayDownload'] as const;

/** Sources of exports, registered by their modules when the server starts (B7b: reports). */
@Injectable()
export class ExportSources {
  private readonly sources = new Map<string, ExportSource>();
  private readonly listeners: ExportClosed[] = [];

  register<D, G, C extends Prisma.JsonValue>(source: ExportSource<D, G, C>): void {
    const s = source as unknown as ExportSource;
    const access = s.access as Partial<ExportSource['access']> | undefined;
    const missing = ACCESS.filter((k) => typeof access?.[k] !== 'function');
    if (missing.length)
      throw new Error(`Export source ${s.key} has no access check (${missing.join(', ')}): it is not registered`);
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(s.key)) throw new Error(`Export source key ${s.key} is not valid`);
    if (this.sources.has(s.key)) throw new Error(`Export source ${s.key} is registered twice`);
    this.sources.set(s.key, s);
  }

  get(key: string): ExportSource | undefined {
    return this.sources.get(key);
  }

  /** Called in the transaction that ends a job (READY, FAILED, CANCELLED): notification and audit (B7b). */
  onClosed(fn: ExportClosed): void {
    this.listeners.push(fn);
  }

  async closed(tx: Tx, job: ExportJob): Promise<void> {
    for (const fn of this.listeners) await fn(tx, job);
  }
}
