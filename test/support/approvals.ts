import { randomUUID } from 'node:crypto';
import type { Harness } from './harness.js';

const api = '/api/v1';
const L = (en: string) => ({ en, hi: en, mr: en });
type S = { headers: Record<string, string> };

/** The exit-criterion entity (PHASE6 §0): Asset with an amount, a form, a 3-state workflow. */
export const ASSET_WORKFLOW = {
  states: [
    { code: 'REQUESTED', category: 'OPEN', labels: L('Requested'), initial: true, color: '#64748B' },
    { code: 'ISSUED', category: 'IN_PROGRESS', labels: L('Issued'), color: '#2563EB' },
    { code: 'RETIRED', category: 'DONE', labels: L('Retired'), terminal: true, color: '#16A34A' },
  ],
  transitions: [
    { from: 'REQUESTED', to: 'ISSUED', action: 'issue', labels: L('Issue') },
    { from: 'ISSUED', to: 'RETIRED', action: 'retire', labels: L('Retire'), reasonRequired: true },
  ],
};

export const ASSET_SCHEMA = {
  schemaVersion: 1,
  fields: [
    { key: 'assetTag', type: 'text', labels: L('Asset tag'), required: true, unique: true, maxLength: 40 },
    { key: 'name', type: 'text', labels: L('Name'), required: true },
    { key: 'amount', type: 'currency', labels: L('Amount'), required: true, min: 0 },
    { key: 'purchasedOn', type: 'date', labels: L('Purchased on') },
  ],
};

export function req(h: Harness, method: 'get' | 'post' | 'patch' | 'delete', path: string, s: S, body?: object) {
  const r = h.http()[method](`${api}${path}`).set(s.headers);
  return body ? r.send(body) : r;
}

/**
 * Builds the Asset scenario through the API only (no code change): workflow `asset_flow` (3 states), entity `asset`
 * with the form, and (optionally) the amount rule `asset_high` (> threshold → manager one level up, SLA 2 h with a
 * reminder after 1 h, escalation to the next level).
 */
export async function setupAsset(h: Harness, admin: S, opts: { rule?: boolean; threshold?: number } = {}) {
  await req(h, 'post', '/admin/studio/workflows', admin, {
    key: 'asset_flow',
    labels: L('Asset flow'),
    definition: ASSET_WORKFLOW,
    reason: 'asset lifecycle',
  }).expect(201);
  await req(h, 'post', '/admin/studio/workflows/asset_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
  await req(h, 'post', '/admin/studio/entities', admin, {
    key: 'asset',
    labels: L('Asset'),
    pluralLabels: L('Assets'),
    icon: 'box',
    definition: {
      schema: ASSET_SCHEMA,
      titleTemplate: '{assetTag} – {name}',
      searchFields: ['assetTag', 'name'],
      listColumns: ['assetTag', 'name', 'amount'],
      workflowKey: 'asset_flow',
      ownerMode: 'CREATOR',
    },
    reason: 'assets',
  }).expect(201);
  await req(h, 'post', '/admin/studio/entities/asset/publish', admin, { version: 1, reason: 'go' }).expect(201);
  if (opts.rule !== false) await createRule(h, admin, 'asset_high', opts.threshold ?? 5000);
}

export async function createRule(
  h: Harness,
  admin: S,
  key: string,
  threshold: number,
  over: Record<string, unknown> = {},
) {
  await req(h, 'post', '/admin/studio/approval-rules', admin, {
    key,
    labels: L(`Rule ${key}`),
    entityKey: 'asset',
    definition: {
      triggerActions: ['issue'],
      condition: { '>': [{ var: 'amount' }, threshold] },
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY', slaHours: 2, reminderHours: [1] }],
      ...over,
    },
    reason: 'amount based approval',
  }).expect(201);
  await req(h, 'post', `/admin/studio/approval-rules/${key}/publish`, admin, { version: 1, reason: 'go' }).expect(201);
}

let tagSeq = 0;
export async function newAsset(h: Harness, s: S, amount: number) {
  tagSeq++;
  const r = await req(h, 'post', '/entities/asset/records', s, {
    data: { assetTag: `AT-${tagSeq}-${randomUUID().slice(0, 6)}`, name: `Laptop ${tagSeq}`, amount },
  }).expect(201);
  return r.body.data as { id: string; version: number; stateKey: string; pendingApprovalRequestId: string | null };
}

export function transition(h: Harness, s: S, id: string, transition: string, version: number, comment?: string) {
  return req(h, 'post', `/entities/asset/records/${id}/transitions`, s, {
    transition,
    version,
    operationId: randomUUID(),
    ...(comment ? { comment } : {}),
  });
}

export function act(
  h: Harness,
  s: S,
  id: string,
  action: string,
  version: number,
  extra: Record<string, unknown> = {},
) {
  return req(h, 'post', `/approvals/requests/${id}/actions`, s, {
    action,
    version,
    operationId: randomUUID(),
    ...extra,
  });
}
