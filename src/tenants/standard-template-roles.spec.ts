import { describe, expect, it } from 'vitest';
import { STANDARD_TEMPLATE_BUNDLE, syncTemplateRoles } from '../../prisma/seed-catalogue.js';

const current = () => STANDARD_TEMPLATE_BUNDLE.roles.map((r) => ({ ...r, permissionKeys: [...r.permissionKeys] }));

describe('STANDARD template roles on an upgraded database', () => {
  it('an unedited template gets the current permissions of every system role', () => {
    const stale = current().map((r) => ({ ...r, permissionKeys: r.permissionKeys.slice(0, 2) }));
    expect(syncTemplateRoles(stale, 1)).toEqual(current());
  });

  it('nothing changes when the roles are current, whatever the order of the keys', () => {
    expect(syncTemplateRoles(current(), 1)).toBeNull();
    expect(
      syncTemplateRoles(
        current().map((r) => ({ ...r, permissionKeys: r.permissionKeys.reverse() })),
        1,
      ),
    ).toBeNull();
  });

  it('a template edited by a Super Admin is left alone', () => {
    const edited = current().map((r) => ({ ...r, permissionKeys: r.permissionKeys.slice(1) }));
    expect(syncTemplateRoles(edited, 2)).toBeNull();
  });

  it('other roles are kept and missing system roles are added', () => {
    const custom = { key: 'CUSTOM', name: 'Custom', permissionKeys: ['visit.record.view'] };
    const out = syncTemplateRoles([custom], 1);
    expect(out?.[0]).toBe(custom);
    expect(out?.slice(1)).toEqual(current());
  });
});
