import { contactWarnings, lastDayBefore, type PhoneContact, unsentAfter } from './phone-contact.js';

type Device = PhoneContact['devices'][number];
const device = (status: string, unsent: Device['unsent']): Device => ({
  id: status,
  platform: 'ANDROID',
  model: null,
  status,
  lastSeenAt: null,
  unsent,
});
const contact = (over: Partial<PhoneContact>) => ({
  lastContactAt: '2026-12-29T05:00:00.000Z',
  lastWorkReceivedAt: null,
  lastWorkingDay: '2026-12-28',
  devices: [device('ACTIVE', null)],
  ...over,
});
const at = (h: number) => `2026-12-29T0${h}:00:00.000Z`;

describe('contact of the phone before an exit or transfer (P11-C51)', () => {
  it('unsent work of several phones is added up, with the oldest report; ended access does not count', () => {
    const devices = [
      device('ACTIVE', { operations: 2, files: 1, oldestAt: at(3), reportedAt: at(8) }),
      device('ACTIVE', { operations: 0, files: 4, oldestAt: at(2), reportedAt: at(6) }),
      device('ACTIVE', { operations: 0, files: 0, oldestAt: null, reportedAt: at(1) }),
      device('REVOKED', { operations: 50, files: 50, oldestAt: at(1), reportedAt: at(1) }),
    ];
    expect(contactWarnings(contact({ devices }), 'Asia/Kolkata')).toEqual([
      { code: 'UNSENT_WORK', params: { operations: 2, files: 5, oldestAt: at(2), reportedAt: at(6) } },
    ]);
  });

  it('not known is no warning about unsent work, and never 0', () => {
    expect(contactWarnings(contact({}), 'Asia/Kolkata')).toEqual([]);
  });

  it("no contact since the last working day, by the organization's day", () => {
    const code = (over: Partial<PhoneContact>, tz = 'Asia/Kolkata') =>
      contactWarnings(contact(over), tz).map((w) => w.code);
    // 18:29 UTC is still the 27th in India, 18:30 is the 28th
    expect(code({ lastContactAt: '2026-12-27T18:29:59.000Z' })).toEqual(['NO_CONTACT_SINCE_WORKING_DAY']);
    expect(code({ lastContactAt: '2026-12-27T18:30:00.000Z' })).toEqual([]);
    expect(code({ lastContactAt: '2026-12-27T18:30:00.000Z' }, 'UTC')).toEqual(['NO_CONTACT_SINCE_WORKING_DAY']);
    expect(code({ lastContactAt: null })).toEqual(['NO_CONTACT_SINCE_WORKING_DAY']);
    expect(code({ lastContactAt: null, lastWorkingDay: null })).toEqual([]);
    // somebody who never had a phone
    expect(code({ lastContactAt: null, devices: [] })).toEqual([]);
  });

  it('the newest working day before today; whether the account still works afterwards', () => {
    expect(lastDayBefore(new Set(['2026-12-26', '2026-12-24', '2026-12-29']), '2026-12-29')).toBe('2026-12-26');
    expect(lastDayBefore(new Set(), '2026-12-29')).toBeNull();
    expect(['ACTIVE', 'INACTIVE', 'EXITED'].map(unsentAfter)).toEqual([
      'STILL_ACCEPTED',
      'CANNOT_BE_SENT',
      'CANNOT_BE_SENT',
    ]);
  });
});
