import { maskEmail } from './platform-tenant-views.service.js';

describe('maskEmail (close-out E5)', () => {
  it('keeps the first character and the domain only', () => {
    expect(maskEmail('level.two@example.com')).toBe('l***@example.com');
    expect(maskEmail(null)).toBeNull();
    expect(maskEmail('broken')).toBe('***');
  });
});
