import { z } from 'zod';
import { LanguageLabels } from './common.js';

export const WORKFLOW_STATE_CATEGORIES = ['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;

export const WorkflowState = z
  .object({ code: z.string(), category: z.enum(WORKFLOW_STATE_CATEGORIES), labels: LanguageLabels })
  .meta({ id: 'WorkflowState' });
export const WorkflowTransition = z
  .object({ from: z.string(), to: z.string(), action: z.string() })
  .meta({ id: 'WorkflowTransition' });
export const WorkflowDefinition = z
  .object({ states: z.array(WorkflowState).min(1), transitions: z.array(WorkflowTransition) })
  .meta({ id: 'WorkflowDefinition' });
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

export const TenantPolicies = z
  .object({ allowOfflineAttendance: z.boolean(), visitRadiusMeters: z.number().int().positive() })
  .meta({ id: 'TenantPolicies' });
export type TenantPolicies = z.infer<typeof TenantPolicies>;

export const BootstrapResponse = z
  .object({
    user: z.object({ id: z.uuid(), name: z.string(), mobile: z.string(), employeeCode: z.string() }),
    tenant: z.object({
      id: z.uuid(),
      name: z.string(),
      code: z.string(),
      branding: z.object({ primaryColor: z.string() }),
    }),
    permissions: z.array(z.string()),
    policies: TenantPolicies,
    workflows: z.object({ visit: WorkflowDefinition }),
  })
  .meta({ id: 'BootstrapResponse' });
export type BootstrapResponse = z.infer<typeof BootstrapResponse>;
