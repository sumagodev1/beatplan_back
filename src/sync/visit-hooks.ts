import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import type { SyncOperation, SyncPushResult } from '../contracts/sync.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { VisitPatch, VisitRow } from './sync.types.js';

/** Context of one visit operation inside the push transaction. */
export type VisitHookCtx = {
  tx: Tx;
  tenantId: string;
  actor: { userId: string; permissions: ReadonlySet<string> | null };
  op: SyncOperation;
  now: Date;
  skewMs: number | null;
  /** keyed hash of what the phone sent */
  contentHash?: string | null;
};
export type StoredConflict = { submittedBy: string; contentHash: string | null; result: SyncPushResult };
export type VisitTransitionRef = {
  from: string;
  to: string;
  action: string;
  /** P9-B4: the transition's photo / signature / form evidence (gps / comment are checked by the push engine) */
  evidence?: { photo?: boolean; signature?: boolean; form?: string };
  /** P9-B4: onExit → transition side effects → onEnter of this move (workflow-spec orderedEffects), unvalidated */
  effects?: { trigger: 'EXIT' | 'TRANSITION' | 'ENTER'; state: string | null; raw: unknown }[];
};

/** P11-C49: how a visit left the caller (a hand-over, or its return to the first person) and who has it now. */
export type VisitHandOver = {
  /** the moment it was recorded on the server */
  at: Date;
  byUserId: string | null;
  holderId: string;
  /** the visit as the caller had it */
  version: number;
  plannedDate: string;
  planItemId: string | null;
};
export type HandOverCause = 'STARTED' | 'AFTER_HANDOVER' | 'TIME_REFUSED' | 'NOT_ACCEPTED';
/** P11-C49: work on a visit that belongs to someone else by now and stays there; kept as a conflict record. */
export class HandedOverOutcome extends Error {
  constructor(
    readonly handOver: VisitHandOver,
    readonly reason: HandOverCause,
    /** recorded time of the work; null = the time was refused */
    readonly workedAt: Date | null,
    readonly refusal: { code: string; reason: string | null } | null = null,
  ) {
    super(reason);
  }
}

/**
 * Phase 9 visit execution rules (PHASE9_CONTRACT §6.2), plugged into the generic visit path of the push engine by the
 * visits module: evidence, radius, attendance, duration, form, outcomes, unplanned approval, joint visits, follow-ups,
 * the visit trail. Absent (unit tests, older wiring) → the Phase 7 behaviour.
 */
export type VisitRules = {
  /** after the row is created: purpose, source, plan item, custom data, unplanned approval, CREATED event */
  created(c: VisitHookCtx, row: VisitRow, payload: Record<string, unknown>, unplannedEntry: boolean): Promise<VisitRow>;
  /** ACTION without a workflow transition (join / leave_joint); null = not a technical action */
  technical(c: VisitHookCtx): Promise<VisitRow | null>;
  /** extra columns of a transition (may throw reject / blocked) */
  beforeTransition(
    c: VisitHookCtx,
    before: VisitRow,
    t: VisitTransitionRef,
    category: string | null,
    payload: Record<string, unknown>,
  ): Promise<VisitPatch & Record<string, unknown>>;
  /** after the transition is stored: outcomes, files, participants, follow-ups, events */
  afterTransition(
    c: VisitHookCtx,
    before: VisitRow,
    after: VisitRow,
    t: VisitTransitionRef,
    category: string | null,
    payload: Record<string, unknown>,
  ): Promise<VisitRow>;
  /** P11-C49: one after the other for the same person and visit, also when the operation's writes roll back */
  serialize?(c: VisitHookCtx): Promise<void>;
  /** P11-C49: the hand-over that took this visit from the caller; null = none (it never was theirs), or a joint action */
  handedOver?(c: VisitHookCtx, visit: VisitRow): Promise<VisitHandOver | null>;
  /**
   * P11-C49: work done before the hand-over on a visit nobody has started since: the visit goes back to the caller
   * (planned work, records, trail, notices). Otherwise HandedOverOutcome.
   */
  takeBack?(
    c: VisitHookCtx,
    h: VisitHandOver,
    workflow: WorkflowDefinition,
  ): Promise<{ row: VisitRow; workedAt: Date }>;
  /** P11-C49: keeps the refused work (record, files, trail, notices) and gives the answer to the phone */
  keepConflict?(c: VisitHookCtx, o: HandedOverOutcome): Promise<SyncPushResult>;
  /** P11-C49: the answer already given to this operation */
  storedConflict?(tx: Tx, operationId: string): Promise<StoredConflict | null>;
  /** phone view of visits: outcomes, evidence file ids, participants, my role */
  enrich(tx: Tx, rows: VisitRow[], viewerId: string): Promise<VisitRow[]>;
};
