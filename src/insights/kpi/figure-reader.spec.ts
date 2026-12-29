import { together } from './figure-reader.js';

describe('who is behind several cells together (§2.8b "Log")', () => {
  const A = { one: 'a' };
  const several = { several: true as const };
  it('nobody changes nothing; one person stays one; two people, or a cell with several, are several', () => {
    expect(together([])).toEqual({});
    expect(together([{}, undefined])).toEqual({});
    expect(together([A, {}, undefined])).toEqual(A);
    expect(together([A, A])).toEqual(A);
    expect(together([A, { one: 'b' }])).toEqual(several);
    expect(together([A, several])).toEqual(several);
    expect(together([several, {}])).toEqual(several);
  });
  it('the marks of the people left out are kept, in the order of the cells', () => {
    expect(together([{ ...A, left: 'x' }, {}])).toEqual({ ...A, left: 'x ' });
    expect(together([{ left: 'x' }, { left: 'y' }])).toEqual({ left: 'x y' });
  });
});
