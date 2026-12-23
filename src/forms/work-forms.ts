import { GATE } from '../rbac/permission-keys.js';

/**
 * Work forms (form_definitions.purpose): the module that uses each purpose and the sync gate of that work (gate →
 * permissions is data, permission_gates). Shared by the bootstrap's form list and GET /mobile/work-forms/:key.
 */
export const WORK_FORM_PURPOSES: Readonly<Record<string, { module: string; gate: string }>> = {
  visit: { module: 'visits', gate: GATE.visitEdit },
  task: { module: 'tasks', gate: GATE.taskExecute },
  claim: { module: 'expenses', gate: GATE.expenseSubmit },
};
