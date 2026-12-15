import { describe, it, expect } from 'vitest';
import { auditResultBadge } from './auditResult';

describe('audit result wording', () => {
  it('a partly failed action is Partial, not Success', () => {
    expect(auditResultBadge('partial')).toEqual({ kind: 'partial', label: 'Partial', className: 'result-partial' });
  });

  it('words core\'s other outcomes', () => {
    expect(auditResultBadge('success').label).toBe('Success');
    expect(auditResultBadge('failure').label).toBe('Failed');
    expect(auditResultBadge('blocked').label).toBe('Blocked');
  });

  it('a row with no result reads Success, as before', () => {
    expect(auditResultBadge(undefined).kind).toBe('success');
    expect(auditResultBadge(null).kind).toBe('success');
  });
});
