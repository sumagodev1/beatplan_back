import { describe, expect, it } from 'vitest';
import { MASTER_DEFAULTS } from '../../prisma/seed-masters.js';
import {
  CATALOGUE_BY_KEY,
  maskRecipient,
  NOTIFICATION_CATALOGUE,
  NOTIFICATION_ROUTES,
  quietUntil,
  renderText,
  resolveTemplateKey,
  textVariables,
} from './catalogue.js';

const events = new Set(MASTER_DEFAULTS.find((m) => m.key === 'notification_event')!.values.map((v) => v.code));

describe('notification catalogue (PHASE9 §2)', () => {
  it('every entry: known event, texts use only declared variables, push variables ⊆ variables, known route', () => {
    for (const c of NOTIFICATION_CATALOGUE) {
      expect(events.has(c.event), `${c.key} → ${c.event}`).toBe(true);
      for (const l of ['en', 'hi', 'mr'] as const)
        for (const v of [...textVariables(c.title[l]), ...textVariables(c.body[l])])
          expect(c.variables, `${c.key}.${l} uses ${v}`).toContain(v);
      for (const v of c.pushVariables) expect(c.variables).toContain(v);
      if (c.link) expect(NOTIFICATION_ROUTES).toContain(c.link.route);
    }
    expect(CATALOGUE_BY_KEY.size).toBe(NOTIFICATION_CATALOGUE.length);
  });

  it('P9-B2: every notification_event code has at least one catalogue template', () => {
    const covered = new Set(NOTIFICATION_CATALOGUE.map((c) => c.event));
    for (const code of events) expect(covered.has(code), code).toBe(true);
  });

  it('every Phase 8 producer key resolves (exceptions, planning moves, issues incl. any workflow action)', () => {
    const p8 = [
      ...['missed', 'pending', 'absence', 'present_no_visit', 'planned_move', 'escalated'].map((k) => `exception.${k}`),
      ...['reschedule', 'reassign', 'carry_forward', 'absence_replanning'].map((k) => `planning.${k}`),
      ...['raised', 'comment', 'escalated', 'sla_reminder', 'start', 'resolve', 'reopen', 'close', 'custom_x'].map(
        (k) => `issue.${k}`,
      ),
    ];
    for (const k of p8) expect(resolveTemplateKey(k), k).not.toBeNull();
    expect(resolveTemplateKey('nope.unknown')).toBeNull();
  });

  it('renders variables and tenant terminology; unknown names render empty', () => {
    expect(
      renderText(
        '{{userName}} missed {{term.visit}} on {{date}} {{x}}',
        { userName: 'Rahul', date: '2026-12-21' },
        { visit: 'Call' },
      ),
    ).toBe('Rahul missed Call on 2026-12-21');
    expect(renderText('{{term.beat_plan}}', {}, {})).toBe('beat plan');
  });

  it('quiet hours: overnight window, same-day window, off', () => {
    const tz = 'Asia/Kolkata';
    // 22:30 IST = 17:00Z → quiet until 07:00 IST (01:30Z next day)
    expect(quietUntil(new Date('2026-12-21T17:00:00Z'), tz, '21:00', '07:00')?.toISOString()).toBe(
      '2026-12-22T01:30:00.000Z',
    );
    // 06:00 IST → until 07:00 IST
    expect(quietUntil(new Date('2026-12-21T00:30:00Z'), tz, '21:00', '07:00')?.toISOString()).toBe(
      '2026-12-21T01:30:00.000Z',
    );
    // 12:00 IST → not quiet
    expect(quietUntil(new Date('2026-12-21T06:30:00Z'), tz, '21:00', '07:00')).toBeNull();
    expect(quietUntil(new Date('2026-12-21T06:30:00Z'), tz, '11:00', '13:00')?.toISOString()).toBe(
      '2026-12-21T07:30:00.000Z',
    );
    expect(quietUntil(new Date(), tz, '10:00', '10:00')).toBeNull();
    expect(quietUntil(new Date(), tz, null, '07:00')).toBeNull();
  });

  it('masks addresses', () => {
    expect(maskRecipient('9876543210')).toBe('98******10');
    expect(maskRecipient('rahul@example.com')).toBe('ra***@example.com');
    expect(maskRecipient('ExponentPushToken[abc]')).toBe('Expone…');
    expect(maskRecipient(null)).toBeNull();
  });
});
