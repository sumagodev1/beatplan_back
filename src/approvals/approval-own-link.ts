/**
 * Simulator part 2 N3: where a decided (or stuck) request takes its requester — their own item, never the approval
 * inbox (a requester without approval.inbox.view would see "No access"). Deep links use the catalogue's route names;
 * `requestId` rides along so a client may still open the request.
 */
export type DeepLink = { route: string; params: Record<string, string> };

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Route + params of the record a request is about (core objects by key; any dynamic entity → record). */
export function approvalOwnLink(
  entityKey: string,
  recordId: string,
  requestId: string,
  data: Record<string, unknown>,
): DeepLink {
  const p = (params: Record<string, string | null>): Record<string, string> => {
    const out: Record<string, string> = { requestId };
    for (const [k, v] of Object.entries(params)) if (v) out[k] = v;
    return out;
  };
  switch (entityKey) {
    case 'leave_request':
      return { route: 'leave', params: p({ id: recordId }) };
    case 'expense_claim':
      return { route: 'expenses', params: p({ id: recordId }) };
    case 'attendance_correction':
      return { route: 'attendance', params: p({ date: str(data.date) }) };
    case 'plan':
      return { route: 'plans', params: p({ id: recordId, date: str(data.periodStart) }) };
    case 'plan_change':
      return { route: 'plans', params: p({ id: str(data.planId), date: str(data.periodStart) }) };
    case 'visit':
      return { route: 'visit', params: p({ id: recordId }) };
    case 'task':
      return { route: 'tasks', params: p({ id: recordId }) };
    case 'carry_forward':
      return { route: 'exceptions', params: p({ id: recordId }) };
    case 'target':
      return { route: 'targets', params: p({}) };
    case 'customer_verification':
      return { route: 'customer', params: p({ id: recordId }) };
    default:
      return { route: 'record', params: p({ entityKey, id: recordId }) };
  }
}

/** The period a request covers ({ from, to } ISO days; rendered by the notification formats), or null. */
export function approvalPeriod(data: Record<string, unknown>): { from: string; to: string } | null {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const pick = (...k: string[]) => k.map((x) => str(data[x])).find((v): v is string => !!v && day.test(v)) ?? null;
  const from = pick('fromDate', 'periodStart', 'periodFrom', 'date', 'fromDay');
  if (!from) return null;
  return { from, to: pick('toDate', 'periodEnd', 'periodTo', 'date', 'toDay') ?? from };
}
