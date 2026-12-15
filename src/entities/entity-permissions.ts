import type { LanguageLabels } from '../contracts/common.js';

/**
 * Generated permissions of an organization entity (PHASE6_CONTRACT §2): `entity.<key>.<action>`. view / create / update
 * work on web and mobile (BOTH); delete / export / import are web only. Module dynamic_entities, group `records`.
 */
export const ENTITY_ACTIONS = ['view', 'create', 'update', 'delete', 'export', 'import'] as const;
export type EntityAction = (typeof ENTITY_ACTIONS)[number];
export const ENTITY_ACTION_CHANNEL: Record<EntityAction, 'BOTH' | 'WEB'> = {
  view: 'BOTH',
  create: 'BOTH',
  update: 'BOTH',
  delete: 'WEB',
  export: 'WEB',
  import: 'WEB',
};
export const ENTITY_MODULE = 'dynamic_entities';
export const ENTITY_PERMISSION_GROUP = 'records';

export const entityPermissionKey = (entityKey: string, action: EntityAction) => `entity.${entityKey}.${action}`;

const VERB: Record<EntityAction, { en: string; hi: string; mr: string }> = {
  view: { en: 'View {x}', hi: '{x} देखें', mr: '{x} पाहणे' },
  create: { en: 'Create {x}', hi: '{x} बनाएँ', mr: '{x} तयार करणे' },
  update: { en: 'Edit {x}', hi: '{x} संपादित करें', mr: '{x} संपादित करणे' },
  delete: { en: 'Delete {x}', hi: '{x} हटाएँ', mr: '{x} हटवणे' },
  export: { en: 'Export {x}', hi: '{x} निर्यात करें', mr: '{x} निर्यात करणे' },
  import: { en: 'Import {x}', hi: '{x} आयात करें', mr: '{x} आयात करणे' },
};

export function entityPermissionRows(entityKey: string, plural: LanguageLabels) {
  return ENTITY_ACTIONS.map((action, i) => {
    const labels: Record<string, string> = {};
    for (const lang of ['en', 'hi', 'mr'] as const) {
      const name = plural[lang] ?? plural.en ?? entityKey;
      labels[lang] = VERB[action][lang].replace('{x}', name);
    }
    return {
      key: entityPermissionKey(entityKey, action),
      entityKey,
      action,
      channel: ENTITY_ACTION_CHANNEL[action],
      sensitive: action === 'delete' || action === 'import',
      labels,
      sortOrder: (i + 1) * 10,
    };
  });
}
