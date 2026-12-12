import { describe, it, expect } from 'vitest';
import { selectedInView } from './selectedInView';

const rows = [{ id: 'a' }, { id: 'b' }];

describe('selectedInView', () => {
  it('returns ticked rows that are in the list', () => {
    expect(selectedInView({ a: true, b: false }, rows)).toEqual([{ id: 'a' }]);
  });

  it('ignores ticks on rows that are not in the list', () => {
    expect(selectedInView({ hidden: true }, rows)).toEqual([]);
    expect(selectedInView({ hidden: true }, [])).toEqual([]);
  });
});
