import type { SyncOperation } from '../contracts/sync.js';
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
};
export type VisitTransitionRef = {
  from: string;
  to: string;
  action: string;
  /** P9-B4: the transition's photo / signature / form evidence (gps / comment are checked by the push engine) */
  evidence?: { photo?: boolean; signature?: boolean; form?: string };
  /** P9-B4: onExit → transition side effects → onEnter of this move (workflow-spec orderedEffects), unvalidated */
  effects?: { trigger: 'EXIT' | 'TRANSITION' | 'ENTER'; state: string | null; raw: unknown }[];
};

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
  /** phone view of visits: outcomes, evidence file ids, participants, my role */
  enrich(tx: Tx, rows: VisitRow[], viewerId: string): Promise<VisitRow[]>;
};
